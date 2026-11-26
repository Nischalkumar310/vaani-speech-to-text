// Isomorphic (browser + Node) client for Vaani's realtime protocol.
// The UI uses it, and the test-suite drives the exact same code against the server.

export const DEFAULTS = { silenceMs: 650, speechRms: 0.02, maxQueueBytes: 16000 * 2 * 20 };

export class LiveClient {
  constructor({ url, WebSocketImpl = globalThis.WebSocket, headers, autoReconnect = true, reconnectMaxMs = 8000 } = {}) {
    this.url = url;
    this.WS = WebSocketImpl;
    this.headers = headers;
    this.autoReconnect = autoReconnect;
    this.reconnectMaxMs = reconnectMaxMs;
    this.listeners = new Map();
    this.state = 'disconnected'; // disconnected | connecting | idle | starting | live | stopping
    this.queue = [];
    this.queueBytes = 0;
    this.retry = 0;
    this.pending = new Map();
    this.resetTranscript();
    this.vad = { speaking: false, silentMs: 0, speechMs: 0, enabled: false };
  }

  // ------------------------------------------------------------ events
  on(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type).add(fn);
    return () => this.listeners.get(type)?.delete(fn);
  }
  emit(type, data) {
    for (const fn of this.listeners.get(type) || []) {
      try {
        fn(data);
      } catch (e) {
        console.error(e);
      }
    }
    for (const fn of this.listeners.get('*') || []) fn({ type, ...(data && typeof data === 'object' ? data : { data }) });
  }
  setState(s) {
    if (this.state === s) return;
    this.state = s;
    this.emit('state', { state: s });
  }

  resetTranscript() {
    this.finalText = '';
    this.interim = '';
    this.segments = [];
  }
  get fullText() {
    return [this.finalText, this.interim].filter(Boolean).join(this.finalText && this.interim ? ' ' : '');
  }

  // ------------------------------------------------------------ socket
  connect() {
    if (this.ws && (this.state === 'idle' || this.state === 'connecting' || this.state === 'live')) return this.ready;
    this.closedByUser = false;
    this.setState('connecting');
    const ws = this.headers ? new this.WS(this.url, { headers: this.headers }) : new this.WS(this.url);
    ws.binaryType = 'arraybuffer';
    this.ws = ws;
    this.ready = new Promise((resolve, reject) => {
      let hello = false;
      ws.onmessage = (ev) => {
        let msg;
        try {
          msg = JSON.parse(typeof ev.data === 'string' ? ev.data : new TextDecoder().decode(ev.data));
        } catch {
          return;
        }
        if (msg.type === 'hello' && !hello) {
          hello = true;
          this.retry = 0;
          this.sessionId = msg.sessionId;
          this.configured = msg.configured;
          this.setState('idle');
          resolve(msg);
        }
        this.handle(msg);
      };
      ws.onerror = () => {
        if (!hello) reject(new Error('Could not connect to transcription server'));
      };
      ws.onclose = (ev) => {
        const wasLive = this.state === 'live' || this.state === 'starting' || this.state === 'stopping';
        this.ws = null;
        this.setState('disconnected');
        this.rejectAll(new Error('Connection closed'));
        if (!hello) reject(new Error(`Connection closed (${ev.code})`));
        this.emit('disconnected', { code: ev.code, reason: ev.reason, wasLive });
        if (this.autoReconnect && !this.closedByUser) this.scheduleReconnect();
      };
    });
    return this.ready;
  }

  scheduleReconnect() {
    clearTimeout(this.reconnectTimer);
    const delay = Math.min(this.reconnectMaxMs, 250 * 2 ** this.retry++);
    this.emit('reconnect_scheduled', { delay, attempt: this.retry });
    this.reconnectTimer = setTimeout(() => this.connect().catch(() => {}), delay);
  }

  close() {
    this.closedByUser = true;
    clearTimeout(this.reconnectTimer);
    this.ws?.close(1000, 'bye');
  }

  sendJson(obj) {
    if (this.ws?.readyState === 1) {
      this.ws.send(JSON.stringify(obj));
      return true;
    }
    return false;
  }

  waitFor(types, timeoutMs = 15000) {
    return new Promise((resolve, reject) => {
      const key = Symbol();
      const t = setTimeout(() => {
        this.pending.delete(key);
        reject(new Error(`Timed out waiting for ${types.join('/')}`));
      }, timeoutMs);
      this.pending.set(key, { types, resolve, reject, t });
    });
  }
  settle(msg) {
    // Non-fatal stream warnings must not fail a pending start/stop.
    if (msg.type === 'error' && (msg.code === 'bad_audio' || msg.code === 'not_started' || msg.code === 'rate_limited')) return;
    for (const [key, p] of this.pending) {
      if (p.types.includes(msg.type)) {
        clearTimeout(p.t);
        this.pending.delete(key);
        msg.type === 'error' && !p.types.includes('error!') ? p.reject(Object.assign(new Error(msg.message), msg)) : p.resolve(msg);
      }
    }
  }
  rejectAll(err) {
    for (const [, p] of this.pending) {
      clearTimeout(p.t);
      p.reject(err);
    }
    this.pending.clear();
  }

  // ------------------------------------------------------------ protocol
  handle(msg) {
    switch (msg.type) {
      case 'ready':
        this.setState('live');
        break;
      case 'interim':
        this.interim = msg.text;
        break;
      case 'final':
        this.finalText = msg.text;
        this.segments.push(msg.segment);
        this.interim = '';
        break;
      case 'stopped':
      case 'cancelled':
        this.interim = '';
        this.setState('idle');
        this.queue = [];
        this.queueBytes = 0;
        break;
      case 'error':
        if (this.state === 'starting' && msg.code !== 'bad_audio') this.setState('idle');
        break;
      case 'reconnecting':
        this.emit('upstream_reconnecting', msg);
        break;
    }
    this.emit(msg.type, msg);
    this.settle(msg);
  }

  async start(cfg = {}) {
    if (this.state === 'disconnected') await this.connect();
    if (this.state !== 'idle') throw new Error(`Cannot start while ${this.state}`);
    this.resetTranscript();
    this.vad = { speaking: false, silentMs: 0, speechMs: 0, enabled: cfg.vad !== 'manual' && cfg.autoFlush !== false, silenceMs: cfg.silenceMs ?? DEFAULTS.silenceMs };
    const { autoFlush: _a, silenceMs: _s, ...wire } = cfg;
    const waiting = this.waitFor(['ready', 'error', 'stopped', 'cancelled'], cfg.timeoutMs || 20000);
    this.setState('starting');
    this.sendJson({ type: 'start', ...wire });
    // Audio can flow immediately; the server buffers it while Gemini connects.
    this.flushQueue();
    return waiting;
  }

  /** Send a PCM16 chunk (ArrayBuffer / Int16Array / Buffer). Optional rms drives hybrid VAD. */
  sendAudio(chunk, rms) {
    const buf = chunk instanceof ArrayBuffer ? chunk : chunk.buffer ? chunk.buffer.slice(chunk.byteOffset, chunk.byteOffset + chunk.byteLength) : chunk;
    if (this.ws?.readyState === 1 && (this.state === 'live' || this.state === 'starting')) {
      this.ws.send(buf);
    } else {
      this.queue.push(buf);
      this.queueBytes += buf.byteLength;
      while (this.queueBytes > DEFAULTS.maxQueueBytes && this.queue.length) this.queueBytes -= this.queue.shift().byteLength;
    }
    if (rms != null) this.observeLevel(rms, (buf.byteLength / 2 / 16000) * 1000);
  }

  flushQueue() {
    while (this.queue.length && this.ws?.readyState === 1) this.ws.send(this.queue.shift());
    this.queueBytes = 0;
  }

  /** Client-side VAD: after speech followed by silence, ask Gemini to finalise now (lower latency). */
  observeLevel(rms, ms) {
    const v = this.vad;
    if (!v.enabled || this.state !== 'live') return;
    if (rms >= DEFAULTS.speechRms) {
      v.speechMs += ms;
      v.silentMs = 0;
      if (!v.speaking && v.speechMs >= 100) {
        v.speaking = true;
        this.emit('speech_start', {});
      }
    } else {
      v.silentMs += ms;
      if (v.speaking && v.silentMs >= v.silenceMs) {
        v.speaking = false;
        v.speechMs = 0;
        this.flush();
        this.emit('speech_end', {});
      }
      if (!v.speaking && v.silentMs > 300) v.speechMs = 0;
    }
  }

  flush() {
    return this.sendJson({ type: 'flush' });
  }
  activityStart() {
    return this.sendJson({ type: 'activity_start' });
  }
  activityEnd() {
    return this.sendJson({ type: 'activity_end' });
  }
  ping() {
    const t = Date.now();
    const w = this.waitFor(['pong'], 5000);
    this.sendJson({ type: 'ping', t });
    return w.then((m) => ({ ...m, rtt: Date.now() - t }));
  }

  async stop({ save } = {}) {
    if (this.state !== 'live' && this.state !== 'starting') return null;
    this.setState('stopping');
    const w = this.waitFor(['stopped'], 20000);
    this.sendJson(save === undefined ? { type: 'stop' } : { type: 'stop', save });
    return w;
  }

  async cancel() {
    if (this.state !== 'live' && this.state !== 'starting') return null;
    const w = this.waitFor(['cancelled'], 10000);
    this.sendJson({ type: 'cancel' });
    return w;
  }
}
