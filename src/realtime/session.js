import crypto from 'node:crypto';
import { z } from 'zod';
import { AudioBuffer, BYTES_PER_MS, pcmDurationMs, rmsLevel } from '../lib/audio.js';
import { detectLanguages, joinPieces, mergeInterim, normalizeText } from '../lib/text.js';
import { GeminiLiveClient } from '../services/gemini-live.js';
import { MIN_WORDS } from '../../public/js/fluency.js';

const BCP47 = /^[a-zA-Z]{2,3}(-[a-zA-Z0-9]{2,8}){0,3}$/;
const SPEECH_RMS = 0.012;

export const StartSchema = z
  .object({
    type: z.literal('start'),
    languages: z.array(z.string().regex(BCP47, 'invalid language code')).max(8).default([]),
    mode: z.enum(['VERBATIM', 'SMART']).default('VERBATIM'),
    vad: z.enum(['auto', 'manual']).default('auto'),
    vocabulary: z.array(z.string().trim().min(1).max(100)).max(200).default([]),
    useSavedVocabulary: z.boolean().default(true),
    save: z.boolean().default(true),
    title: z.string().max(200).optional(),
    tags: z.array(z.string().max(40)).max(20).optional(),
  })
  .strict();

const ControlSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('stop'), save: z.boolean().optional() }).passthrough(),
  z.object({ type: z.literal('cancel') }).passthrough(),
  z.object({ type: z.literal('flush') }).passthrough(),
  z.object({ type: z.literal('activity_start') }).passthrough(),
  z.object({ type: z.literal('activity_end') }).passthrough(),
  z.object({ type: z.literal('ping'), t: z.number().optional() }).passthrough(),
]);

const shortLang = (code) => (code ? String(code).split('-')[0].toLowerCase() : null);

/**
 * Bridges one browser WebSocket to Gemini Live.
 *
 *   browser ──PCM16/16k──▶ session ──base64 realtimeInput──▶ Gemini Live
 *   browser ◀──interim/final JSON── session ◀──serverContent── Gemini Live
 *
 * Responsibilities: validation, buffering while (re)connecting, seamless rotation
 * before Gemini's session cap, automatic reconnect, push-to-talk, finalisation and
 * persistence. A socket can run many start/stop cycles ("warm" mic).
 */
export class TranscriptionSession {
  constructor({ socket, ownerId, config, repos, logger, createUpstream, insights }) {
    this.insights = insights;
    this.id = crypto.randomUUID();
    this.socket = socket;
    this.ownerId = ownerId;
    this.config = config;
    this.rt = config.realtime;
    this.repos = repos;
    this.log = logger.child({ sid: this.id });
    this.createUpstream = createUpstream || ((opts) => new GeminiLiveClient(opts));
    this.state = 'idle'; // idle | starting | live | stopping | closed
    this.run = 0;
    this.ctrlWindow = { start: Date.now(), n: 0 };
    this.resetRun();
  }

  resetRun() {
    this.segments = [];
    this.interim = '';
    this.audioBytes = 0;
    this.speechMsSinceFinal = 0;
    this.speechStartMs = null;
    this.lastFinalEndMs = 0;
    this.buffer = new AudioBuffer(this.rt.maxBufferedAudioMs);
    this.replay = new AudioBuffer(this.rt.replayMs);
    this.upstream = null;
    this.draining = new Set();
    this.reconnects = 0;
    this.activityOpen = false;
    this.startCfg = null;
    this.lastAudioAt = Date.now();
    this.finalWaiters = [];
    this.readyWaiters = [];
    this.pcm = [];
    this.pcmBytes = 0;
    clearTimeout(this.rotateTimer);
    clearInterval(this.idleTimer);
  }

  get audioMs() {
    return pcmDurationMs(this.audioBytes);
  }
  get text() {
    return joinPieces(this.segments.map((s) => s.text));
  }

  send(obj) {
    if (this.socket.readyState === 1) this.socket.send(JSON.stringify(obj));
  }
  error(code, message, extra = {}) {
    this.send({ type: 'error', code, message, ...extra });
  }

  // ---------------------------------------------------------------- inbound

  async onMessage(data, isBinary) {
    if (this.state === 'closed') return;
    if (isBinary) return this.onAudio(Buffer.isBuffer(data) ? data : Buffer.from(data));

    if (!this.allowControl()) {
      this.error('rate_limited', 'Too many control messages');
      return this.socket.close(1008, 'rate limited');
    }
    let msg;
    try {
      msg = JSON.parse(data.toString());
    } catch {
      return this.error('bad_message', 'Control messages must be JSON');
    }
    if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string') return this.error('bad_message', 'Missing message type');

    if (msg.type === 'start') {
      const parsed = StartSchema.safeParse(msg);
      if (!parsed.success) return this.error('invalid_config', parsed.error.issues.map((i) => `${i.path.join('.') || 'config'}: ${i.message}`).join('; '));
      return this.start(parsed.data);
    }
    const parsed = ControlSchema.safeParse(msg);
    if (!parsed.success) return this.error('bad_message', `Unknown message type "${msg.type}"`);
    const m = parsed.data;
    switch (m.type) {
      case 'ping':
        return this.send({ type: 'pong', t: m.t ?? Date.now(), state: this.state });
      case 'stop':
        return this.stop({ save: m.save, reason: 'client' });
      case 'cancel':
        return this.cancel();
      case 'flush':
        if (this.state !== 'live') return this.error('not_started', 'No active session');
        this.upstream?.audioStreamEnd();
        return;
      case 'activity_start':
      case 'activity_end':
        return this.onActivity(m.type === 'activity_start');
    }
  }

  allowControl() {
    const now = Date.now();
    if (now - this.ctrlWindow.start >= 1000) this.ctrlWindow = { start: now, n: 0 };
    return ++this.ctrlWindow.n <= this.rt.maxControlMessagesPerSec;
  }

  onActivity(open) {
    if (this.state !== 'live' && this.state !== 'starting') return this.error('not_started', 'No active session');
    if (this.startCfg.vad !== 'manual') return this.error('bad_message', 'activity_start/activity_end require vad="manual"');
    if (open === this.activityOpen) return; // idempotent
    this.activityOpen = open;
    if (open) this.upstream?.activityStart();
    else this.upstream?.activityEnd();
  }

  onAudio(buf) {
    if (this.state !== 'live' && this.state !== 'starting') {
      if (!this.warnedNotStarted) {
        this.warnedNotStarted = true;
        this.error('not_started', 'Send {"type":"start"} before streaming audio');
      }
      return;
    }
    if (buf.length === 0) return;
    if (buf.length % 2 !== 0) return this.error('bad_audio', 'Audio frames must be 16-bit PCM (even byte length)');
    if (buf.length > this.rt.maxFrameBytes) return this.error('bad_audio', `Audio frame exceeds ${this.rt.maxFrameBytes} bytes`);

    this.audioBytes += buf.length;
    this.lastAudioAt = Date.now();
    const ms = buf.length / BYTES_PER_MS;
    if (rmsLevel(buf) >= SPEECH_RMS) {
      this.speechMsSinceFinal += ms;
      if (this.speechStartMs == null) this.speechStartMs = Math.max(this.lastFinalEndMs, Math.round(this.audioMs - ms));
    }
    if (this.rt.replayMs > 0) this.replay.push(buf);
    // Keep a sample of the recording for Gemini's fluency assessment.
    if (this.insights && this.pcmBytes < this.config.insights.maxAudioMs * BYTES_PER_MS) {
      this.pcm.push(buf);
      this.pcmBytes += buf.length;
    }
    // If the upstream is not writable (connecting, rotating, just dropped) keep the audio.
    if (!(this.state === 'live' && this.upstream?.ready && this.upstream.sendAudio(buf))) this.buffer.push(buf);

    if (this.audioMs >= this.rt.maxSessionMs) {
      this.send({ type: 'notice', code: 'max_duration', message: 'Maximum session length reached; saving.' });
      this.stop({ reason: 'max_duration' });
    }
  }

  // ---------------------------------------------------------------- lifecycle

  async start(cfg) {
    if (this.state !== 'idle') return this.error('busy', `Cannot start while ${this.state}`);
    if (!this.config.gemini.apiKey) return this.error('not_configured', 'GEMINI_API_KEY is not configured on the server', { fatal: true });
    this.resetRun();
    this.warnedNotStarted = false;
    this.state = 'starting';
    const run = ++this.run;
    this.startCfg = cfg;
    this.startedAt = new Date();

    let vocab = cfg.vocabulary;
    if (cfg.useSavedVocabulary && this.repos?.vocabulary) {
      try {
        vocab = [...new Set([...(await this.repos.vocabulary.terms(this.ownerId)), ...vocab])];
      } catch (err) {
        this.log.warn({ err }, 'vocabulary lookup failed');
      }
    }
    this.vocab = vocab.slice(0, 1000);
    if (run !== this.run || this.state !== 'starting') return;

    try {
      const up = await this.connectWithRetry(run);
      if (run !== this.run || (this.state !== 'starting' && this.state !== 'stopping')) {
        up?.close();
        return;
      }
      if (this.state === 'stopping') return this.adopt(up); // stop() is waiting to flush & finalise
      this.state = 'live';
      this.adopt(up);
      this.scheduleRotation();
      this.idleTimer = setInterval(() => {
        if (this.state === 'live' && Date.now() - this.lastAudioAt > this.rt.idleTimeoutMs) {
          this.send({ type: 'notice', code: 'idle_timeout', message: 'No audio received; session stopped.' });
          this.stop({ reason: 'idle' });
        }
      }, Math.min(5000, this.rt.idleTimeoutMs));
      this.idleTimer.unref?.();
      this.send({
        type: 'ready',
        sessionId: this.id,
        model: this.config.gemini.liveModel,
        config: { languages: cfg.languages, mode: cfg.mode, vad: cfg.vad, vocabularySize: this.vocab.length },
      });
    } catch (err) {
      if (run !== this.run) return;
      const w = this.readyWaiters || [];
      this.readyWaiters = [];
      w.forEach((fn) => fn());
      if (this.state === 'stopping') return;
      this.state = 'idle';
      this.error(err.fatal ? 'upstream_rejected' : 'upstream_unavailable', err.message, { fatal: !!err.fatal });
    }
  }

  upstreamOptions() {
    const g = this.config.gemini;
    return {
      url: g.liveUrl,
      apiKey: g.apiKey,
      model: g.liveModel,
      setupTimeoutMs: this.rt.setupTimeoutMs,
      languageCodes: this.startCfg.languages,
      customVocabulary: this.vocab,
      mode: this.startCfg.mode,
      manualVad: this.startCfg.vad === 'manual',
    };
  }

  async connectWithRetry(run) {
    let attempt = 0;
    for (;;) {
      const up = this.createUpstream(this.upstreamOptions());
      this.wire(up, run);
      try {
        await up.connect();
        return up;
      } catch (err) {
        up.removeAllListeners();
        up.terminate?.();
        if (err.fatal || attempt >= this.rt.maxReconnects || run !== this.run || this.state === 'closed') throw err;
        attempt++;
        this.send({ type: 'reconnecting', attempt });
        await sleep(this.rt.reconnectBaseMs * 2 ** (attempt - 1));
        if (run !== this.run || this.state === 'closed') throw err;
      }
    }
  }

  wire(up, run) {
    up.on('interim', (t) => run === this.run && this.onInterim(t));
    up.on('final', (f) => {
      if (run !== this.run) return;
      if (up === this.upstream) this.replay.clear(); // everything sent so far is now transcribed
      this.onFinal(f);
    });
    up.on('turnComplete', () => run === this.run && this.resolveFinalWaiters(true));
    up.on('goaway', (ms) => {
      if (run === this.run && up === this.upstream) {
        this.log.info({ ms }, 'gemini goAway, rotating');
        this.rotate();
      }
    });
    up.on('error', (err) => this.log.warn({ err: err.message }, 'upstream error'));
    up.on('close', (info) => run === this.run && this.onUpstreamClose(up, info));
  }

  onInterim(text) {
    if (this.state === 'closed') return;
    const merged = mergeInterim(this.interim, text);
    if (merged === this.interim) return;
    this.interim = merged;
    this.send({ type: 'interim', text: this.interim });
  }

  onFinal({ text, languageCode }, { provisional = false } = {}) {
    const clean = normalizeText(text);
    if (!clean) return;
    const end = Math.max(this.audioMs, this.lastFinalEndMs);
    const segment = {
      id: crypto.randomUUID(),
      text: /^\s/.test(text) && this.segments.length ? ' ' + clean : clean,
      startMs: Math.min(this.speechStartMs ?? this.lastFinalEndMs, end),
      endMs: end,
      language: shortLang(languageCode) || detectLanguages(clean)[0] || null,
      ...(provisional ? { provisional: true } : {}),
    };
    this.segments.push(segment);
    this.lastFinalEndMs = end;
    this.speechStartMs = null;
    this.speechMsSinceFinal = 0;
    this.interim = '';
    this.send({ type: 'final', segment: { ...segment, text: clean }, text: this.text });
    this.resolveFinalWaiters(false);
  }

  resolveFinalWaiters(force) {
    if (!force && this.interim) return;
    const w = this.finalWaiters;
    this.finalWaiters = [];
    w.forEach((fn) => fn());
  }

  flushBuffer() {
    const pending = this.buffer.drain();
    for (let i = 0; i < pending.length; i++) {
      if (!this.upstream?.sendAudio(pending[i])) {
        pending.slice(i).forEach((c) => this.buffer.push(c));
        return false;
      }
    }
    return true;
  }

  /** A (re)connected upstream became available. */
  adopt(up) {
    this.upstream = up;
    if (this.activityOpen) up.activityStart();
    this.flushBuffer();
    const w = this.readyWaiters || [];
    this.readyWaiters = [];
    w.forEach((fn) => fn());
  }

  waitForUpstream(timeoutMs) {
    if (this.upstream?.ready) return Promise.resolve();
    return new Promise((resolve) => {
      const t = setTimeout(resolve, timeoutMs);
      (this.readyWaiters ||= []).push(() => {
        clearTimeout(t);
        resolve();
      });
    });
  }

  scheduleRotation() {
    clearTimeout(this.rotateTimer);
    this.rotateTimer = setTimeout(() => this.rotate(), this.rt.rotateAfterMs);
    this.rotateTimer.unref?.();
  }

  /** Open a fresh upstream, switch audio over, then drain the old one. No audio is lost. */
  async rotate() {
    if (this.state !== 'live' || this.rotating) return;
    this.rotating = true;
    const run = this.run;
    const old = this.upstream;
    try {
      const fresh = this.createUpstream(this.upstreamOptions());
      this.wire(fresh, run);
      await fresh.connect();
      if (run !== this.run || this.state !== 'live') {
        fresh.close();
        return;
      }
      if (this.activityOpen) {
        old?.activityEnd();
        fresh.activityStart();
      }
      this.upstream = fresh;
      this.replay.clear(); // the old session finalises what it received
      this.flushBuffer();
      if (old) {
        this.draining.add(old);
        old.audioStreamEnd();
        setTimeout(() => {
          this.draining.delete(old);
          old.close();
        }, this.rt.finalizeTimeoutMs).unref?.();
      }
      this.send({ type: 'rotated' });
      this.scheduleRotation();
    } catch (err) {
      this.log.warn({ err: err.message }, 'rotation failed; keeping current upstream');
      if (this.state === 'live') {
        this.rotateTimer = setTimeout(() => this.rotate(), Math.max(1000, this.rt.reconnectBaseMs * 4));
        this.rotateTimer.unref?.();
      }
    } finally {
      this.rotating = false;
    }
  }

  async onUpstreamClose(up, info) {
    if (this.draining.has(up)) return this.draining.delete(up);
    if (up !== this.upstream) return;
    if (this.state === 'stopping' || this.state === 'idle' || this.state === 'closed' || info.expected) return;
    // Unexpected drop while live: keep words, buffer audio, reconnect.
    this.upstream = null;
    if (this.rt.replayMs > 0 && this.replay.complete && this.replay.bytes > 0) {
      // Re-send everything since the last final to the next session; it will be re-transcribed.
      this.buffer = new AudioBuffer(Math.max(this.rt.maxBufferedAudioMs, this.rt.replayMs));
      for (const c of this.replay.chunks) this.buffer.push(c);
      this.interim = '';
      this.send({ type: 'interim', text: '' });
    } else if (this.interim) {
      this.onFinal({ text: this.interim }, { provisional: true });
    }
    if (info.fatal) {
      this.error('upstream_rejected', info.reason || `Gemini closed the session (code ${info.code})`, { fatal: true });
      return this.stop({ reason: 'upstream_fatal' });
    }
    const run = this.run;
    this.state = 'starting';
    this.reconnects++;
    if (this.reconnects > this.rt.maxReconnects) {
      this.state = 'live';
      this.error('upstream_unavailable', 'Lost connection to Gemini Live', { fatal: true });
      return this.stop({ reason: 'upstream_lost' });
    }
    this.send({ type: 'reconnecting', attempt: this.reconnects });
    await sleep(this.rt.reconnectBaseMs * 2 ** (this.reconnects - 1));
    if (run !== this.run || (this.state !== 'starting' && this.state !== 'stopping')) return;
    try {
      const fresh = await this.connectWithRetry(run);
      if (run !== this.run || (this.state !== 'starting' && this.state !== 'stopping')) return fresh.close();
      const bufferedMs = this.buffer.durationMs;
      if (this.state === 'stopping') return this.adopt(fresh);
      this.state = 'live';
      this.adopt(fresh);
      this.scheduleRotation();
      this.send({ type: 'reconnected', bufferedMs });
    } catch (err) {
      if (run !== this.run) return;
      const w = this.readyWaiters || [];
      this.readyWaiters = [];
      w.forEach((fn) => fn());
      if (this.state === 'stopping') return;
      this.state = 'live';
      this.error('upstream_unavailable', err.message, { fatal: true });
      this.stop({ reason: 'upstream_lost' });
    }
  }

  waitForFinal() {
    // Any speech since the last final may still produce words ("OK.", "Yes.") — wait for it.
    const pending = this.interim || this.speechMsSinceFinal >= 40;
    if (!pending || !this.upstream) return Promise.resolve();
    return new Promise((resolve) => {
      const t = setTimeout(resolve, this.rt.finalizeTimeoutMs);
      this.finalWaiters.push(() => {
        clearTimeout(t);
        resolve();
      });
    });
  }

  async stop({ save, reason = 'client' } = {}) {
    if (this.state !== 'live' && this.state !== 'starting') {
      if (reason === 'client') this.error('not_started', 'No active session');
      return null;
    }
    const wasStarting = this.state === 'starting';
    this.state = 'stopping';
    clearTimeout(this.rotateTimer);
    clearInterval(this.idleTimer);
    const run = this.run;
    if (wasStarting && (this.buffer.bytes > 0 || this.speechMsSinceFinal > 0)) {
      // Upstream is (re)connecting: let it come up so buffered speech is transcribed.
      await this.waitForUpstream(this.rt.setupTimeoutMs * 2);
    }
    const up = this.upstream?.ready ? this.upstream : null;
    if (up) {
      if (this.activityOpen) up.activityEnd();
      up.audioStreamEnd();
      await this.waitForFinal();
    }
    if (this.interim) this.onFinal({ text: this.interim }, { provisional: true });
    this.run++; // detach listeners of this run
    up?.close();
    for (const d of this.draining) d.close();
    this.draining.clear();

    const shouldSave = (save ?? this.startCfg?.save ?? true) && this.segments.length > 0;
    let transcription = null;
    const payload = this.snapshot();
    let runAi = false;
    if (this.insights && this.config.insights.enabled && payload.text) {
      payload.insights = this.insights.heuristic({ text: payload.text, segments: payload.segments, durationMs: payload.duration_ms });
      runAi = shouldSave && this.insights.aiEnabled && payload.insights.metrics.words >= MIN_WORDS;
      if (runAi) payload.insights.status = 'pending';
    }
    const pcm = this.pcm.length ? Buffer.concat(this.pcm) : null;
    this.pcm = [];
    this.pcmBytes = 0;
    if (shouldSave) {
      try {
        transcription = await this.repos.transcriptions.create(this.ownerId, payload);
      } catch (err) {
        this.log.error({ err }, 'failed to persist transcription');
        this.error('persist_failed', 'Could not save the transcription; copy it before closing.', { transcript: payload });
      }
    }
    if (this.state !== 'closed') this.state = 'idle';
    this.send({ type: 'stopped', reason, saved: !!transcription, transcription: transcription || payload });
    if (transcription && runAi) this.assess(transcription, pcm);
    this.log.info({ run, reason, ms: payload.duration_ms, words: payload.text.split(/\s+/).length, saved: !!transcription }, 'session stopped');
    return transcription;
  }

  /** Background Gemini assessment (listens to the audio); result is persisted and pushed to the browser. */
  assess(t, pcm) {
    const job = this.insights
      .assess({ text: t.text, segments: t.segments, durationMs: t.duration_ms, pcm })
      .catch((err) => {
        this.log.warn({ err: err.message }, 'insights failed');
        return { ...t.insights, status: 'failed', error: err.code === 'rate_limited' ? 'Gemini is rate limited — try again shortly.' : 'AI assessment unavailable; showing the estimate.' };
      })
      .then(async (ins) => {
        await this.repos.transcriptions.setInsights(this.ownerId, t.id, ins).catch((err) => this.log.error({ err }, 'saving insights failed'));
        this.send({ type: 'insights', id: t.id, insights: ins });
        return ins;
      });
    this.pendingJobs = (this.pendingJobs || new Set()).add(job);
    job.finally(() => this.pendingJobs.delete(job));
    return job;
  }

  snapshot() {
    const text = this.text;
    const fromSegments = this.segments.map((s) => s.language).filter(Boolean);
    const languages = [...new Set([...detectLanguages(text), ...fromSegments])];
    return {
      title: this.startCfg?.title,
      text,
      segments: this.segments,
      languages,
      mode: this.startCfg?.mode || 'VERBATIM',
      source: 'live',
      duration_ms: this.audioMs,
      tags: this.startCfg?.tags,
    };
  }

  cancel() {
    if (this.state !== 'live' && this.state !== 'starting') return this.error('not_started', 'No active session');
    this.run++;
    this.upstream?.close();
    for (const d of this.draining) d.close();
    this.resetRun();
    this.state = 'idle';
    this.send({ type: 'cancelled' });
  }

  /** Browser went away. Autosave whatever we have so nothing is lost. */
  async onSocketClose() {
    if (this.state === 'live' || this.state === 'starting') {
      try {
        await this.stop({ reason: 'disconnect' });
      } catch (err) {
        this.log.error({ err }, 'autosave failed');
      }
    }
    this.state = 'closed';
    this.run++;
    this.upstream?.close();
    clearTimeout(this.rotateTimer);
    clearInterval(this.idleTimer);
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms).unref?.());
