// AudioWorklet: resample mic audio (usually 44.1/48 kHz float) to 16 kHz mono Int16,
// emit ~50ms chunks plus an RMS level for the UI meter.
class PcmCaptureProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const o = options?.processorOptions || {};
    this.target = o.targetRate || 16000;
    this.ratio = sampleRate / this.target;
    this.chunkSamples = Math.round((this.target * (o.chunkMs || 50)) / 1000);
    this.out = new Int16Array(this.chunkSamples);
    this.outIdx = 0;
    this.pos = 0; // fractional read position into the current input frame
    this.last = 0; // last sample of previous frame (for interpolation)
    this.sumSq = 0;
    this.active = true;
    this.port.onmessage = (e) => {
      if (e.data === 'stop') this.active = false;
    };
  }

  process(inputs) {
    const input = inputs[0];
    if (!this.active) return false;
    if (!input || !input[0]) return true;
    // Downmix to mono
    const ch0 = input[0];
    const n = ch0.length;
    let mono = ch0;
    if (input.length > 1) {
      mono = new Float32Array(n);
      for (let c = 0; c < input.length; c++) for (let i = 0; i < n; i++) mono[i] += input[c][i] / input.length;
    }
    // Low-pass-ish linear interpolation resampling
    while (this.pos < n) {
      const i = Math.floor(this.pos);
      const frac = this.pos - i;
      const a = i === 0 ? this.last : mono[i - 1];
      const b = mono[i];
      let s = a + (b - a) * frac;
      s = Math.max(-1, Math.min(1, s));
      this.sumSq += s * s;
      this.out[this.outIdx++] = s < 0 ? s * 0x8000 : s * 0x7fff;
      if (this.outIdx === this.chunkSamples) {
        const rms = Math.sqrt(this.sumSq / this.chunkSamples);
        this.port.postMessage({ pcm: this.out.buffer, rms }, [this.out.buffer]);
        this.out = new Int16Array(this.chunkSamples);
        this.outIdx = 0;
        this.sumSq = 0;
      }
      this.pos += this.ratio;
    }
    this.pos -= n;
    this.last = mono[n - 1];
    return true;
  }
}
registerProcessor('pcm-capture', PcmCaptureProcessor);
