// Microphone capture → 16 kHz PCM16 chunks via AudioWorklet.
export class Recorder extends EventTarget {
  constructor({ chunkMs = 50, deviceId } = {}) {
    super();
    this.chunkMs = chunkMs;
    this.deviceId = deviceId;
    this.running = false;
  }

  static supported() {
    return !!(navigator.mediaDevices?.getUserMedia && window.AudioWorkletNode);
  }

  static async devices() {
    try {
      return (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audioinput');
    } catch {
      return [];
    }
  }

  async start() {
    if (this.running) return;
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        deviceId: this.deviceId ? { exact: this.deviceId } : undefined,
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    });
    this.ctx = new (window.AudioContext || window.webkitAudioContext)({ latencyHint: 'interactive' });
    await this.ctx.audioWorklet.addModule(new URL('./pcm-worklet.js', import.meta.url));
    this.source = this.ctx.createMediaStreamSource(this.stream);
    this.analyser = this.ctx.createAnalyser();
    this.analyser.fftSize = 512;
    this.analyser.smoothingTimeConstant = 0.7;
    this.node = new AudioWorkletNode(this.ctx, 'pcm-capture', {
      numberOfInputs: 1,
      numberOfOutputs: 0,
      processorOptions: { targetRate: 16000, chunkMs: this.chunkMs },
    });
    this.node.port.onmessage = (e) => {
      this.dispatchEvent(new CustomEvent('chunk', { detail: e.data }));
    };
    this.source.connect(this.analyser);
    this.source.connect(this.node);
    if (this.ctx.state === 'suspended') await this.ctx.resume();
    this.running = true;
    this.stream.getAudioTracks()[0]?.addEventListener('ended', () => {
      this.dispatchEvent(new CustomEvent('ended'));
      this.stop();
    });
  }

  async stop() {
    if (!this.running) return;
    this.running = false;
    try {
      this.node?.port.postMessage('stop');
      this.source?.disconnect();
      this.node?.disconnect();
    } catch {
      /* ignore */
    }
    this.stream?.getTracks().forEach((t) => t.stop());
    await this.ctx?.close().catch(() => {});
    this.ctx = this.node = this.source = this.stream = this.analyser = null;
  }
}
