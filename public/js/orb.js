// Audio-reactive orb drawn around the mic button. Breathes gently when idle,
// ripples with the voice's frequency spectrum while listening. Colours follow the
// current language theme (CSS variables), so it changes hue as you switch language.

export class Orb {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.analyser = null;
    this.level = 0;
    this.t = 0;
    this.live = false;
    this.data = null;
    this.reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
    this.resize();
    addEventListener('resize', () => this.resize());
    this.loop = this.loop.bind(this);
    requestAnimationFrame(this.loop);
  }

  resize() {
    const dpr = Math.min(2, devicePixelRatio || 1);
    const r = this.canvas.getBoundingClientRect();
    this.w = r.width || 260;
    this.h = r.height || 260;
    this.canvas.width = this.w * dpr;
    this.canvas.height = this.h * dpr;
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  attach(analyser) {
    this.analyser = analyser;
    this.data = analyser ? new Uint8Array(analyser.frequencyBinCount) : null;
    this.live = !!analyser;
  }

  colors() {
    const cs = getComputedStyle(document.documentElement);
    return [cs.getPropertyValue('--glow-a').trim() || '#f2a03d', cs.getPropertyValue('--glow-b').trim() || '#e7772b', cs.getPropertyValue('--glow-c').trim() || '#c2410c'];
  }

  loop() {
    requestAnimationFrame(this.loop);
    if (document.hidden) return;
    const { ctx, w, h } = this;
    this.t += this.reduced ? 0.002 : 0.012;
    let bins = null;
    if (this.analyser && this.data) {
      this.analyser.getByteFrequencyData(this.data);
      bins = this.data;
      let sum = 0;
      for (let i = 2; i < 64; i++) sum += bins[i];
      const lvl = sum / (62 * 255);
      this.level = this.level * 0.75 + lvl * 0.25;
    } else this.level *= 0.92;

    ctx.clearRect(0, 0, w, h);
    const cx = w / 2;
    const cy = h / 2;
    const base = Math.min(w, h) * 0.25;
    const [a, b, c] = this.colors();
    const layers = [
      [c, 0.18, 1.32, 2.0],
      [b, 0.28, 1.18, 1.4],
      [a, 0.5, 1.06, 1.0],
    ];
    for (const [color, alpha, scale, speed] of layers) {
      ctx.beginPath();
      const pts = 72;
      for (let i = 0; i <= pts; i++) {
        const ang = (i / pts) * Math.PI * 2;
        const bin = bins ? bins[2 + Math.floor((Math.abs(Math.sin(ang * 1.5)) * 48) | 0)] / 255 : 0;
        const wobble =
          Math.sin(ang * 3 + this.t * speed * 2) * 0.04 + Math.sin(ang * 5 - this.t * speed * 3) * 0.03 + (this.live ? bin * 0.32 * (0.6 + this.level) : 0);
        const breathe = this.live ? this.level * 0.35 : Math.sin(this.t * 1.6) * 0.025;
        const r = base * scale * (1 + wobble + breathe);
        const x = cx + Math.cos(ang) * r;
        const y = cy + Math.sin(ang) * r;
        i ? ctx.lineTo(x, y) : ctx.moveTo(x, y);
      }
      ctx.closePath();
      const g = ctx.createRadialGradient(cx, cy, base * 0.3, cx, cy, base * scale * 1.5);
      g.addColorStop(0, hexA(color, alpha * (this.live ? 1.15 : 0.7)));
      g.addColorStop(1, hexA(color, 0));
      ctx.fillStyle = g;
      ctx.fill();
    }
  }
}

/** Accepts #rgb/#rrggbb or rgb()/rgba() (registered @property colours compute to rgb()). */
export function hexA(color, alpha) {
  const a = Math.max(0, Math.min(1, alpha));
  const c = String(color).trim();
  const m = /^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)/i.exec(c);
  if (m) return `rgba(${Math.round(m[1])},${Math.round(m[2])},${Math.round(m[3])},${a})`;
  let h = c.replace('#', '');
  if (h.length === 3) h = h.replace(/./g, (x) => x + x);
  if (!/^[0-9a-f]{6}/i.test(h)) return `rgba(242,160,61,${a})`;
  const n = parseInt(h.slice(0, 6), 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
}
