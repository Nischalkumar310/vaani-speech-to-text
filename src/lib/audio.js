// PCM helpers. Gemini Live expects 16-bit little-endian mono PCM at 16 kHz.

export const SAMPLE_RATE = 16000;
export const BYTES_PER_MS = (SAMPLE_RATE * 2) / 1000; // 32 bytes per ms

export function pcmDurationMs(byteLength, sampleRate = SAMPLE_RATE) {
  return Math.floor(byteLength / 2 / (sampleRate / 1000));
}

/** RMS level (0..1) of an Int16 PCM buffer, used for silence detection & metering. */
export function rmsLevel(buf) {
  const n = Math.floor(buf.length / 2);
  if (!n) return 0;
  let sum = 0;
  for (let i = 0; i < n; i++) {
    const v = buf.readInt16LE(i * 2) / 32768;
    sum += v * v;
  }
  return Math.sqrt(sum / n);
}

/** Bounded FIFO of audio chunks, measured in ms of audio. Drops oldest when full. */
export class AudioBuffer {
  constructor(maxMs) {
    this.maxBytes = Math.max(0, maxMs) * BYTES_PER_MS;
    this.chunks = [];
    this.bytes = 0;
    this.dropped = 0;
  }
  push(chunk) {
    this.chunks.push(chunk);
    this.bytes += chunk.length;
    while (this.bytes > this.maxBytes && this.chunks.length) {
      const c = this.chunks.shift();
      this.bytes -= c.length;
      this.dropped += c.length;
    }
  }
  drain() {
    const out = this.chunks;
    this.chunks = [];
    this.bytes = 0;
    return out;
  }
  /** Drop everything and reset the overflow counter. */
  clear() {
    this.drain();
    this.dropped = 0;
  }
  /** True when nothing has been evicted since the last clear(). */
  get complete() {
    return this.dropped === 0;
  }
  get durationMs() {
    return pcmDurationMs(this.bytes);
  }
}

/** Wrap raw PCM16 mono in a WAV container. */
export function pcmToWav(pcm, sampleRate = 24000, channels = 1) {
  const header = Buffer.alloc(44);
  const byteRate = sampleRate * channels * 2;
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(channels * 2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

/** Parse "audio/L16;codec=pcm;rate=24000" style mime types. */
export function parseRate(mime, fallback = 24000) {
  const m = /rate=(\d+)/i.exec(mime || '');
  return m ? Number(m[1]) : fallback;
}
