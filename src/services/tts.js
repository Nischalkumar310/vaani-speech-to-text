import { HttpError } from '../lib/errors.js';
import { parseRate, pcmToWav } from '../lib/audio.js';

export const GEMINI_VOICES = ['Kore', 'Puck', 'Charon', 'Aoede', 'Fenrir', 'Leda', 'Orus', 'Zephyr'];

/**
 * Server-side TTS providers. The browser's on-device Web Speech engine is the
 * default (free, offline-capable); these are optional higher-quality engines:
 *  - piper: open-source neural TTS (rhasspy/piper) self-hosted, via PIPER_URL
 *  - gemini: Gemini native TTS
 */
export function createTts(cfg, geminiText, fetchImpl = globalThis.fetch) {
  const providers = () => {
    const list = ['browser'];
    if (cfg.tts.piperUrl) list.push('piper');
    if (cfg.tts.geminiEnabled && geminiText.enabled) list.push('gemini');
    return list;
  };

  async function piper(text, voice) {
    const url = new URL(cfg.tts.piperUrl);
    if (voice) url.searchParams.set('voice', voice);
    let res;
    try {
      res = await fetchImpl(url, { method: 'POST', headers: { 'content-type': 'text/plain; charset=utf-8' }, body: text });
    } catch (err) {
      throw new HttpError(502, 'upstream_error', `Piper unreachable: ${err.message}`);
    }
    if (!res.ok) throw new HttpError(502, 'upstream_error', `Piper error ${res.status}`);
    return { audio: Buffer.from(await res.arrayBuffer()), mime: res.headers.get('content-type') || 'audio/wav' };
  }

  async function gemini(text, voice) {
    const v = GEMINI_VOICES.includes(voice) ? voice : 'Kore';
    const parts = await geminiText.generate({
      model: cfg.gemini.ttsModel,
      prompt: text,
      temperature: 1,
      responseModalities: ['AUDIO'],
      speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: v } } },
    });
    const inline = parts.find((p) => p.inlineData?.data)?.inlineData;
    if (!inline) throw new HttpError(502, 'upstream_empty', 'Gemini returned no audio');
    const pcm = Buffer.from(inline.data, 'base64');
    if (/wav/i.test(inline.mimeType || '')) return { audio: pcm, mime: 'audio/wav' };
    return { audio: pcmToWav(pcm, parseRate(inline.mimeType, 24000)), mime: 'audio/wav' };
  }

  return {
    providers,
    async synthesize({ text, provider, voice }) {
      if (!providers().includes(provider) || provider === 'browser') {
        throw new HttpError(400, 'bad_request', `TTS provider "${provider}" is not available on this server`);
      }
      if (text.length > cfg.tts.maxChars) throw new HttpError(413, 'too_large', `Text exceeds ${cfg.tts.maxChars} characters`);
      return provider === 'piper' ? piper(text, voice) : gemini(text, voice);
    },
  };
}
