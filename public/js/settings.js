// Persistent user preferences (per browser).
const KEY = 'vaani.settings.v1';
export const DEFAULT_SETTINGS = {
  theme: matchMedia?.('(prefers-color-scheme: light)').matches ? 'light' : 'dark',
  languages: [], // [] = auto-detect / code-switching
  langPreset: 'auto',
  mode: 'VERBATIM',
  input: 'toggle', // toggle | hold
  autoCopy: false,
  autoFlush: true,
  silenceMs: 650,
  autoStyle: '',
  deviceId: '',
  ttsProvider: 'browser',
  ttsVoice: '',
  ttsRate: 1,
  saveByDefault: true,
};

let state = load();
const subs = new Set();

function load() {
  try {
    return { ...DEFAULT_SETTINGS, ...JSON.parse(localStorage.getItem(KEY) || '{}') };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export const settings = {
  get: (k) => (k ? state[k] : { ...state }),
  set(patch) {
    state = { ...state, ...patch };
    try {
      localStorage.setItem(KEY, JSON.stringify(state));
    } catch {
      /* private mode */
    }
    subs.forEach((fn) => fn(state, patch));
  },
  subscribe(fn) {
    subs.add(fn);
    return () => subs.delete(fn);
  },
};

export const LANG_PRESETS = [
  { id: 'auto', label: 'Auto · code-switch', codes: [] },
  { id: 'hinglish', label: 'Hindi + English', codes: ['hi-IN', 'en-IN'] },
  { id: 'hi', label: 'हिंदी', codes: ['hi-IN'] },
  { id: 'en', label: 'English', codes: ['en-IN'] },
];
