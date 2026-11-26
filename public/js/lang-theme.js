// Language-reactive theming: the whole interface takes on the colours and script of
// the language being spoken. Colours are registered CSS custom properties (@property)
// so they interpolate smoothly instead of snapping.

export const THEMES = {
  idle: { name: 'Vaani', native: 'वाणी', glyph: 'वा', a: '#f2a03d', b: '#e7772b', c: '#c2410c', hero: ['Speak <em>naturally</em>.', '<span lang="hi">हिंदी</span>, English, <em>ya dono.</em>'] },
  hi: { name: 'Hindi', native: 'हिंदी', glyph: 'अ', a: '#ff9f1c', b: '#ff5d3a', c: '#d6336c', hero: ['बोलिए, <em>हम लिखेंगे।</em>', 'Hindi, transcribed live.'] },
  en: { name: 'English', native: 'English', glyph: 'A', a: '#6e8bff', b: '#8b5cf6', c: '#06b6d4', hero: ['Speak. <em>We’ll write.</em>', 'English, transcribed live.'] },
  mix: { name: 'Hinglish', native: 'Hinglish', glyph: 'अA', a: '#ff8a3d', b: '#8b5cf6', c: '#ec4899', hero: ['Bolo <em>naturally</em> —', '<span lang="hi">हिंदी</span>, English, <em>ya dono.</em>'] },
  mr: { name: 'Marathi', native: 'मराठी', glyph: 'म', a: '#ff7a00', b: '#e11d48', c: '#f59e0b' },
  bn: { name: 'Bengali', native: 'বাংলা', glyph: 'অ', a: '#f43f5e', b: '#fb923c', c: '#be123c', hero: ['আপনি বলুন, <em>আমরা লিখব।</em>', 'Bengali, transcribed live.'] },
  ta: { name: 'Tamil', native: 'தமிழ்', glyph: 'த', a: '#14b8a6', b: '#22c55e', c: '#0ea5e9', hero: ['நீங்கள் பேசுங்கள், <em>நாங்கள் எழுதுகிறோம்.</em>', 'Tamil, transcribed live.'] },
  te: { name: 'Telugu', native: 'తెలుగు', glyph: 'త', a: '#f472b6', b: '#a855f7', c: '#fb7185', hero: ['మీరు మాట్లాడండి, <em>మేము రాస్తాం.</em>', 'Telugu, transcribed live.'] },
  kn: { name: 'Kannada', native: 'ಕನ್ನಡ', glyph: 'ಕ', a: '#facc15', b: '#ef4444', c: '#f97316' },
  ml: { name: 'Malayalam', native: 'മലയാളം', glyph: 'മ', a: '#34d399', b: '#84cc16', c: '#10b981' },
  gu: { name: 'Gujarati', native: 'ગુજરાતી', glyph: 'ગ', a: '#fb7185', b: '#f59e0b', c: '#e879f9' },
  pa: { name: 'Punjabi', native: 'ਪੰਜਾਬੀ', glyph: 'ਪ', a: '#fbbf24', b: '#2563eb', c: '#f97316' },
  ur: { name: 'Urdu', native: 'اردو', glyph: 'ا', a: '#2dd4bf', b: '#16a34a', c: '#0891b2' },
  es: { name: 'Spanish', native: 'Español', glyph: 'Ñ', a: '#f87171', b: '#facc15', c: '#ef4444' },
  fr: { name: 'French', native: 'Français', glyph: 'É', a: '#60a5fa', b: '#f43f5e', c: '#818cf8' },
  de: { name: 'German', native: 'Deutsch', glyph: 'ß', a: '#fbbf24', b: '#ef4444', c: '#a3a3a3' },
  ja: { name: 'Japanese', native: '日本語', glyph: 'あ', a: '#fb7185', b: '#f9a8d4', c: '#e11d48' },
  zh: { name: 'Chinese', native: '中文', glyph: '中', a: '#ef4444', b: '#f59e0b', c: '#dc2626' },
  ko: { name: 'Korean', native: '한국어', glyph: '한', a: '#38bdf8', b: '#f43f5e', c: '#6366f1' },
  ru: { name: 'Russian', native: 'Русский', glyph: 'Я', a: '#60a5fa', b: '#ef4444', c: '#93c5fd' },
};

export const themeFor = (code) => THEMES[code] || THEMES[String(code || '').split('-')[0]] || THEMES.idle;
export const langColor = (code) => (code === 'idle' ? THEMES.idle.a : themeFor(code).a);
export const langName = (code) => (THEMES[code] ? THEMES[code].name : String(code || '').toUpperCase());
export const nativeName = (code) => (THEMES[code] ? THEMES[code].native : String(code || '').toUpperCase());

let current = null;
const listeners = new Set();
export const onThemeChange = (fn) => (listeners.add(fn), () => listeners.delete(fn));
export const currentTheme = () => current;

/** Pick a theme from a live language mix: one dominant language, or a blend for code-mixing. */
export function themeFromMix(mix) {
  if (!mix?.length) return null;
  const [top, second] = mix;
  if (second && second.share >= 0.3) {
    const pair = new Set([top.code, second.code]);
    if (pair.has('hi') && pair.has('en')) return 'mix';
  }
  return THEMES[top.code] ? top.code : null;
}

/** Apply a language theme to the whole document. */
export function applyTheme(code, { root = document.documentElement } = {}) {
  const key = THEMES[code] ? code : 'idle';
  if (key === current) return;
  current = key;
  const t = THEMES[key];
  root.style.setProperty('--accent', t.a);
  root.style.setProperty('--accent-2', t.b);
  root.style.setProperty('--glow-a', t.a);
  root.style.setProperty('--glow-b', t.b);
  root.style.setProperty('--glow-c', t.c);
  root.dataset.lang = key;
  const wm = document.getElementById('watermark');
  if (wm) {
    const next = document.createElement('span');
    next.textContent = t.glyph;
    next.className = 'glyph enter';
    wm.querySelectorAll('.glyph').forEach((g) => {
      g.classList.add('leave');
      setTimeout(() => g.remove(), 1200);
    });
    wm.append(next);
    requestAnimationFrame(() => requestAnimationFrame(() => next.classList.remove('enter')));
  }
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta && root.dataset.theme === 'dark') meta.content = '#0b0a09';
  listeners.forEach((fn) => fn(key, t));
}

/** Scoped colour for an element (e.g. a history card) without touching the global theme. */
export function scopeTheme(el, code) {
  const t = themeFor(code);
  el.style.setProperty('--lc', t.a);
  el.style.setProperty('--lc-2', t.b);
}
