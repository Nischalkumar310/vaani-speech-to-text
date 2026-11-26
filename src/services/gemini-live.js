import { EventEmitter } from 'node:events';
import WebSocket from 'ws';

// Close codes after which retrying the same request is pointless.
export const FATAL_CLOSE_CODES = new Set([1003, 1007, 1008, 1009, 4000, 4001, 4003]);

export function buildSetup({ model, languageCodes = [], customVocabulary = [], mode = 'VERBATIM', manualVad = false }) {
  const inputAudioTranscription = { languageCodes };
  if (customVocabulary.length) inputAudioTranscription.customVocabulary = customVocabulary;
  if (mode) inputAudioTranscription.mode = mode;
  const setup = {
    model: model.startsWith('models/') ? model : `models/${model}`,
    generationConfig: { responseModalities: ['TEXT'] },
    inputAudioTranscription,
  };
  if (manualVad) setup.realtimeInputConfig = { automaticActivityDetection: { disabled: true } };
  return { setup };
}

/**
 * One bidirectional Gemini Live transcription session.
 * Events: ready, interim(text), final({text, languageCode}), turnComplete, goaway(timeLeftMs), close({code, reason, fatal}), error(err)
 */
export class GeminiLiveClient extends EventEmitter {
  constructor({ url, apiKey, setupTimeoutMs = 10000, WebSocketImpl = WebSocket, ...setupOpts }) {
    super();
    this.url = url;
    this.apiKey = apiKey;
    this.setupTimeoutMs = setupTimeoutMs;
    this.WebSocketImpl = WebSocketImpl;
    this.setupOpts = setupOpts;
    this.ready = false;
    this.closed = false;
    this.closing = false;
    this.bytesSent = 0;
  }

  connect() {
    return new Promise((resolve, reject) => {
      const sep = this.url.includes('?') ? '&' : '?';
      const ws = new this.WebSocketImpl(`${this.url}${sep}key=${encodeURIComponent(this.apiKey)}`, { handshakeTimeout: this.setupTimeoutMs });
      this.ws = ws;
      let settled = false;
      const fail = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      };
      const timer = setTimeout(() => {
        fail(Object.assign(new Error('Gemini Live setup timed out'), { code: 'setup_timeout', fatal: false }));
        this.terminate();
      }, this.setupTimeoutMs);

      ws.on('open', () => ws.send(JSON.stringify(buildSetup(this.setupOpts))));
      ws.on('message', (data, isBinary) => {
        let msg;
        try {
          msg = JSON.parse(isBinary || Buffer.isBuffer(data) ? data.toString('utf8') : data);
        } catch {
          return;
        }
        if (msg.setupComplete !== undefined && !this.ready) {
          this.ready = true;
          settled = true;
          clearTimeout(timer);
          resolve(this);
          this.emit('ready');
          return;
        }
        this.handle(msg);
      });
      ws.on('error', (err) => {
        if (!settled) fail(Object.assign(err, { fatal: /40[13]/.test(err.message) }));
        else this.emit('error', err);
      });
      ws.on('unexpected-response', (_req, res) => {
        fail(Object.assign(new Error(`Gemini Live rejected connection (HTTP ${res.statusCode})`), { code: 'upstream_rejected', fatal: res.statusCode < 500 }));
        ws.terminate?.();
      });
      ws.on('close', (code, reasonBuf) => {
        const reason = reasonBuf?.toString?.() || '';
        const wasClosing = this.closing;
        this.closed = true;
        this.ready = false;
        const fatal = FATAL_CLOSE_CODES.has(code);
        if (!settled) {
          fail(Object.assign(new Error(reason || `Gemini Live closed during setup (code ${code})`), { code: 'upstream_closed', closeCode: code, fatal }));
        }
        this.emit('close', { code, reason, fatal, expected: wasClosing });
      });
    });
  }

  handle(msg) {
    const sc = msg.serverContent;
    if (sc) {
      const interim = sc.interimInputTranscription?.text;
      if (typeof interim === 'string' && interim) this.emit('interim', interim);
      const fin = sc.inputTranscription;
      if (fin && typeof fin.text === 'string' && fin.text) {
        this.emit('final', { text: fin.text, languageCode: fin.languageCode || fin.language_code || null });
      }
      if (sc.turnComplete) this.emit('turnComplete');
    }
    if (msg.goAway) this.emit('goaway', parseDuration(msg.goAway.timeLeft));
    if (msg.error) this.emit('error', Object.assign(new Error(msg.error.message || 'Gemini error'), { code: 'upstream_error' }));
  }

  send(obj) {
    if (!this.ws || this.ws.readyState !== 1) return false;
    this.ws.send(JSON.stringify(obj));
    return true;
  }

  sendAudio(buf) {
    const ok = this.send({ realtimeInput: { audio: { data: buf.toString('base64'), mimeType: 'audio/pcm;rate=16000' } } });
    if (ok) this.bytesSent += buf.length;
    return ok;
  }
  activityStart() {
    return this.send({ realtimeInput: { activityStart: {} } });
  }
  activityEnd() {
    return this.send({ realtimeInput: { activityEnd: {} } });
  }
  audioStreamEnd() {
    return this.send({ realtimeInput: { audioStreamEnd: true } });
  }
  get bufferedAmount() {
    return this.ws?.bufferedAmount ?? 0;
  }

  close() {
    this.closing = true;
    if (this.ws && this.ws.readyState <= 1) {
      try {
        this.ws.close(1000, 'client done');
      } catch {
        /* ignore */
      }
    }
  }
  terminate() {
    this.closing = true;
    try {
      this.ws?.terminate();
    } catch {
      /* ignore */
    }
  }
}

/** "12.5s" / {seconds, nanos} / number → milliseconds */
export function parseDuration(v) {
  if (v == null) return null;
  if (typeof v === 'number') return v * 1000;
  if (typeof v === 'string') {
    const m = /^([\d.]+)s?$/.exec(v.trim());
    return m ? Math.round(parseFloat(m[1]) * 1000) : null;
  }
  if (typeof v === 'object') return Math.round((Number(v.seconds) || 0) * 1000 + (Number(v.nanos) || 0) / 1e6);
  return null;
}
