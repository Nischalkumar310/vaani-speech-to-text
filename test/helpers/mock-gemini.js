// A protocol-faithful mock of Gemini Live's BidiGenerateContent transcription endpoint.
// It speaks the same JSON wire format (setup/setupComplete, realtimeInput.audio,
// activityStart/End, audioStreamEnd, serverContent.interimInputTranscription /
// inputTranscription, goAway) and simulates server-side VAD from audio energy.
import { WebSocketServer } from 'ws';

const BYTES_PER_MS = 32;

function rms(buf) {
  const n = Math.floor(buf.length / 2);
  if (!n) return 0;
  let s = 0;
  for (let i = 0; i < n; i++) {
    const v = buf.readInt16LE(i * 2) / 32768;
    s += v * v;
  }
  return Math.sqrt(s / n);
}

export class MockGemini {
  constructor({ apiKey = 'test-key', model = 'gemini-3.5-transcribe-live' } = {}) {
    this.apiKey = apiKey;
    this.model = model;
    this.connections = [];
    this.behavior = {};
    this.waiters = [];
  }

  async start({ port = 0 } = {}) {
    this.wss = new WebSocketServer({ port });
    await new Promise((r) => this.wss.on('listening', r));
    this.url = `ws://127.0.0.1:${this.wss.address().port}/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent`;
    this.wss.on('connection', (ws, req) => this.onConnection(ws, req));
    return this;
  }

  /** Behaviour applied to the next connections. Can be a function(connIndex) → object. */
  setBehavior(b) {
    this.behavior = b;
  }
  reset() {
    this.behavior = {};
    for (const c of this.connections) c.close(1000);
    this.connections = [];
  }

  waitForConnection(n = 1, timeoutMs = 5000) {
    if (this.connections.length >= n) return Promise.resolve(this.connections[n - 1]);
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`mock: expected ${n} connections, got ${this.connections.length}`)), timeoutMs);
      this.waiters.push({ n, resolve: (c) => (clearTimeout(t), resolve(c)) });
    });
  }

  onConnection(ws, req) {
    const index = this.connections.length;
    const b = typeof this.behavior === 'function' ? this.behavior(index) || {} : { ...this.behavior };
    const conn = new MockConnection(this, ws, req, b, index);
    this.connections.push(conn);
    for (const w of [...this.waiters]) {
      if (this.connections.length >= w.n) {
        this.waiters.splice(this.waiters.indexOf(w), 1);
        w.resolve(this.connections[w.n - 1]);
      }
    }
  }

  async close() {
    for (const c of this.wss.clients) c.terminate();
    await new Promise((r) => this.wss.close(() => r()));
  }
}

class MockConnection {
  constructor(mock, ws, req, behavior, index) {
    this.mock = mock;
    this.ws = ws;
    this.index = index;
    this.b = behavior;
    this.key = new URL(req.url, 'http://x').searchParams.get('key');
    this.setup = null;
    this.audioBytes = 0;
    this.audioChunks = 0;
    this.mimeTypes = new Set();
    this.events = [];
    this.closed = false;
    // transcription simulation
    this.script = (behavior.script || []).map((u) => (Array.isArray(u) ? u : String(u).split(/\s+/).filter(Boolean)));
    this.utt = 0;
    this.word = 0;
    this.speechBytes = 0;
    this.silenceBytes = 0;
    this.msPerWord = behavior.msPerWord ?? 200;
    this.activity = false;

    ws.on('message', (data) => this.onMessage(data));
    ws.on('close', () => (this.closed = true));
  }

  send(obj) {
    if (this.ws.readyState === 1) this.ws.send(JSON.stringify(obj));
  }
  close(code = 1000, reason = '') {
    if (this.ws.readyState <= 1) this.ws.close(code, reason);
  }
  sendInterim(text) {
    this.send({ serverContent: { interimInputTranscription: { text } } });
  }
  sendFinal(text, languageCode) {
    this.send({ serverContent: { inputTranscription: languageCode ? { text, languageCode } : { text } } });
  }
  goAway(timeLeft = '5s') {
    this.send({ goAway: { timeLeft } });
  }

  onMessage(data) {
    let msg;
    try {
      msg = JSON.parse(data.toString());
    } catch {
      return this.close(1007, 'Invalid JSON payload');
    }
    if (!this.setup) {
      if (!msg.setup) return this.close(1007, 'First message must be setup');
      if (this.key !== this.mock.apiKey) return this.close(1008, 'API key not valid. Please pass a valid API key.');
      if (msg.setup.model !== `models/${this.mock.model}`) return this.close(1008, `models/${msg.setup.model} is not found`);
      this.setup = msg.setup;
      this.events.push('setup');
      if (this.b.rejectSetup) return this.close(this.b.rejectSetup.code, this.b.rejectSetup.reason || '');
      if (this.b.noSetupComplete) return;
      setTimeout(() => this.send({ setupComplete: {} }), this.b.setupDelayMs ?? 0);
      return;
    }
    const ri = msg.realtimeInput;
    if (!ri) return;
    if (ri.audio) {
      const buf = Buffer.from(ri.audio.data, 'base64');
      this.mimeTypes.add(ri.audio.mimeType);
      this.audioBytes += buf.length;
      this.audioChunks++;
      this.onAudio(buf);
    }
    if (ri.activityStart) {
      this.events.push('activityStart');
      this.activity = true;
    }
    if (ri.activityEnd) {
      this.events.push('activityEnd');
      this.activity = false;
      this.finalize();
    }
    if (ri.audioStreamEnd) {
      this.events.push('audioStreamEnd');
      this.finalize();
    }
  }

  get manualVad() {
    return !!this.setup?.realtimeInputConfig?.automaticActivityDetection?.disabled;
  }

  onAudio(buf) {
    const ms = buf.length / BYTES_PER_MS;
    if (this.b.dropAfterMs != null && this.audioBytes / BYTES_PER_MS >= this.b.dropAfterMs && !this.dropped) {
      this.dropped = true;
      return this.ws.close(this.b.dropCode ?? 1011, this.b.dropReason ?? 'Internal error');
    }
    if (this.b.goAwayAfterMs != null && this.audioBytes / BYTES_PER_MS >= this.b.goAwayAfterMs && !this.sentGoAway) {
      this.sentGoAway = true;
      this.goAway('2s');
    }
    if (this.manualVad && !this.activity) return; // audio outside activity is ignored
    const speaking = rms(buf) > 0.01;
    if (speaking) {
      this.silenceBytes = 0;
      this.speechBytes += buf.length;
      const u = this.script[this.utt];
      if (!u) return;
      while (this.word < u.length && this.speechBytes >= (this.word + 1) * this.msPerWord * BYTES_PER_MS) {
        this.word++;
        this.emitInterim();
      }
    } else {
      this.silenceBytes += buf.length;
      // Simulated server VAD: 400ms of silence ends the utterance (auto mode only).
      if (!this.manualVad && this.word > 0 && this.silenceBytes >= (this.b.vadSilenceMs ?? 400) * BYTES_PER_MS) this.finalize();
    }
    void ms;
  }

  emitInterim() {
    const u = this.script[this.utt];
    if (this.b.silent) return;
    if (this.b.interimStyle === 'delta') this.sendInterim((this.word > 1 ? ' ' : '') + u[this.word - 1]);
    else this.sendInterim(u.slice(0, this.word).join(' '));
  }

  finalize() {
    const u = this.script[this.utt];
    if (!u || this.word === 0) return;
    // If the stream ends mid-utterance, Gemini finalises what it heard.
    let text = u.slice(0, this.word).join(' ');
    if (this.b.finalTransform) text = this.b.finalTransform(text, this.utt);
    const lang = Array.isArray(this.b.languageCodes) ? this.b.languageCodes[this.utt] : this.b.languageCode;
    if (!this.b.withholdFinal) this.sendFinal(this.b.finalStyle === 'delta' && this.utt > 0 ? ' ' + text : text, lang);
    if (this.b.turnComplete) this.send({ serverContent: { turnComplete: true } });
    this.utt++;
    this.word = 0;
    this.speechBytes = 0;
    this.silenceBytes = 0;
  }
}

// ---------------------------------------------------------------- audio fixtures

/** PCM16 tone (≈ speech energy) of `ms` milliseconds. */
export function speech(ms, amp = 0.3, freq = 220) {
  const n = Math.round(ms * 16);
  const b = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(Math.sin((2 * Math.PI * freq * i) / 16000) * amp * 32767), i * 2);
  return b;
}
export function silence(ms) {
  return Buffer.alloc(Math.round(ms * 16) * 2);
}
/** Split a buffer into 50ms (1600 byte) chunks. */
export function chunks(buf, size = 1600) {
  const out = [];
  for (let i = 0; i < buf.length; i += size) out.push(buf.subarray(i, i + size));
  return out;
}
