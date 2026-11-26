// Text-to-speech: on-device Web Speech (default, free, works offline),
// or server engines — Piper (open-source, self-hosted) / Gemini TTS.
import { api } from './api.js';
import { settings } from './settings.js';

let audio = null;
let speaking = false;
const listeners = new Set();
const notify = () => listeners.forEach((f) => f(speaking));
export const onSpeakingChange = (fn) => (listeners.add(fn), () => listeners.delete(fn));
export const isSpeaking = () => speaking;

export const GEMINI_VOICES = ['Kore', 'Puck', 'Charon', 'Aoede', 'Fenrir', 'Leda', 'Orus', 'Zephyr'];

export function browserVoices() {
  return 'speechSynthesis' in window ? speechSynthesis.getVoices() : [];
}

const DEVANAGARI = /[ऀ-ॿ]/;

/** Pick a voice that can read the text: Hindi voices handle Devanagari and Hinglish well. */
function pickVoice(text, preferred) {
  const voices = browserVoices();
  if (preferred) {
    const v = voices.find((x) => x.voiceURI === preferred || x.name === preferred);
    if (v) return v;
  }
  if (DEVANAGARI.test(text)) return voices.find((v) => /^hi/i.test(v.lang)) || voices.find((v) => /IN/.test(v.lang));
  return voices.find((v) => v.lang === 'en-IN') || voices.find((v) => /^en/i.test(v.lang) && v.default) || voices.find((v) => /^en/i.test(v.lang));
}

export function stop() {
  if ('speechSynthesis' in window) speechSynthesis.cancel();
  if (audio) {
    audio.pause();
    URL.revokeObjectURL(audio.src);
    audio = null;
  }
  speaking = false;
  notify();
}

export async function speak(text, opts = {}) {
  stop();
  const s = settings.get();
  const provider = opts.provider || s.ttsProvider;
  const rate = opts.rate || s.ttsRate || 1;
  if (!text?.trim()) return;
  speaking = true;
  notify();
  try {
    if (provider === 'browser') {
      if (!('speechSynthesis' in window)) throw new Error('Speech synthesis is not supported in this browser');
      await new Promise((resolve, reject) => {
        // Chrome cuts long utterances; speak sentence-sized chunks.
        const parts = text.match(/[^.!?।\n]+[.!?।\n]*|\s*$/g).map((p) => p.trim()).filter(Boolean);
        let i = 0;
        const next = () => {
          if (!speaking) return resolve();
          if (i >= parts.length) return resolve();
          const u = new SpeechSynthesisUtterance(parts[i++]);
          const v = pickVoice(u.text, opts.voice || s.ttsVoice);
          if (v) {
            u.voice = v;
            u.lang = v.lang;
          } else u.lang = DEVANAGARI.test(u.text) ? 'hi-IN' : 'en-IN';
          u.rate = rate;
          u.onend = next;
          u.onerror = (e) => (e.error === 'interrupted' || e.error === 'canceled' ? resolve() : reject(new Error(e.error)));
          speechSynthesis.speak(u);
        };
        next();
      });
    } else {
      const res = await api.tts({ text, provider, voice: opts.voice || s.ttsVoice || undefined });
      const blob = await res.blob();
      audio = new Audio(URL.createObjectURL(blob));
      audio.playbackRate = rate;
      await audio.play();
      await new Promise((r) => {
        audio.onended = r;
        audio.onpause = r;
      });
    }
  } finally {
    speaking = false;
    notify();
  }
}
