import 'dotenv/config';
import crypto from 'node:crypto';

const int = (v, d) => {
  const n = Number.parseInt(v ?? '', 10);
  return Number.isFinite(n) ? n : d;
};
const bool = (v, d) => (v == null || v === '' ? d : ['1', 'true', 'yes', 'on'].includes(String(v).toLowerCase()));
const list = (v) => (v ? String(v).split(',').map((s) => s.trim()).filter(Boolean) : []);

/**
 * Build a config object from an env map. Exported as a function so tests can
 * build isolated configs without mutating process.env.
 */
export function loadConfig(env = process.env) {
  const nodeEnv = env.NODE_ENV || 'development';
  const sessionSecret = env.SESSION_SECRET || (nodeEnv === 'production' ? '' : 'dev-insecure-secret');
  return {
    env: nodeEnv,
    isProd: nodeEnv === 'production',
    port: int(env.PORT, 3000),
    host: env.HOST || '0.0.0.0',
    databaseUrl: env.DATABASE_URL || 'postgres://app:app@localhost:5432/vaani',
    databaseSsl: bool(env.DATABASE_SSL, false),
    sessionSecret: sessionSecret || crypto.randomBytes(32).toString('hex'),
    sessionSecretEphemeral: !sessionSecret,
    trustProxy: int(env.TRUST_PROXY, 1),
    allowedOrigins: list(env.ALLOWED_ORIGINS),
    logLevel: env.LOG_LEVEL || (nodeEnv === 'test' ? 'silent' : 'info'),

    gemini: {
      apiKey: env.GEMINI_API_KEY || '',
      liveUrl:
        env.GEMINI_LIVE_URL ||
        'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent',
      apiBase: env.GEMINI_API_BASE || 'https://generativelanguage.googleapis.com/v1beta',
      liveModel: env.GEMINI_LIVE_MODEL || 'gemini-3.5-transcribe-live',
      textModel: env.GEMINI_TEXT_MODEL || 'gemini-3.5-flash',
      ttsModel: env.GEMINI_TTS_MODEL || 'gemini-3.8-flash-tts',
      requestTimeoutMs: int(env.GEMINI_TIMEOUT_MS, 30000),
    },

    realtime: {
      // Gemini Live sessions are capped (~10 min). Rotate before that, seamlessly.
      rotateAfterMs: int(env.RT_ROTATE_AFTER_MS, 9 * 60 * 1000),
      maxSessionMs: int(env.RT_MAX_SESSION_MS, 60 * 60 * 1000),
      setupTimeoutMs: int(env.RT_SETUP_TIMEOUT_MS, 10000),
      finalizeTimeoutMs: int(env.RT_FINALIZE_TIMEOUT_MS, 2500),
      idleTimeoutMs: int(env.RT_IDLE_TIMEOUT_MS, 120000),
      maxReconnects: int(env.RT_MAX_RECONNECTS, 4),
      reconnectBaseMs: int(env.RT_RECONNECT_BASE_MS, 300),
      maxBufferedAudioMs: int(env.RT_MAX_BUFFER_MS, 15000),
      // Audio since the last finalised segment, replayed to a new upstream after a drop.
      replayMs: int(env.RT_REPLAY_MS, 12000),
      maxFrameBytes: int(env.RT_MAX_FRAME_BYTES, 64 * 1024),
      maxSessionsPerOwner: int(env.RT_MAX_SESSIONS_PER_OWNER, 3),
      maxSessionsGlobal: int(env.RT_MAX_SESSIONS_GLOBAL, 200),
      maxControlMessagesPerSec: int(env.RT_MAX_CONTROL_PER_SEC, 50),
    },

    insights: {
      enabled: bool(env.INSIGHTS_ENABLED, true),
      ai: bool(env.INSIGHTS_AI, true), // Gemini listens to the recording and grades fluency
      model: env.INSIGHTS_MODEL || env.GEMINI_TEXT_MODEL || 'gemini-3.5-flash',
      maxAudioMs: int(env.INSIGHTS_MAX_AUDIO_MS, 4 * 60 * 1000),
    },

    tts: {
      piperUrl: env.PIPER_URL || '',
      geminiEnabled: bool(env.TTS_GEMINI_ENABLED, true),
      maxChars: int(env.TTS_MAX_CHARS, 3000),
    },

    limits: {
      apiPerMinute: int(env.API_RATE_PER_MIN, 300),
      aiPerMinute: int(env.AI_RATE_PER_MIN, 30),
      maxTextChars: int(env.MAX_TEXT_CHARS, 200000),
    },
  };
}

export const config = loadConfig();
