import path from 'node:path';
import { fileURLToPath } from 'node:url';
import http from 'node:http';
import express from 'express';
import helmet from 'helmet';
import compression from 'compression';
import cookieParser from 'cookie-parser';
import rateLimit from 'express-rate-limit';
import { HttpError } from './lib/errors.js';
import { identity } from './identity.js';
import { apiRouter } from './routes/api.js';
import { createTranscriptionRepo } from './repos/transcriptions.js';
import { createVocabularyRepo } from './repos/vocabulary.js';
import { createGeminiText } from './services/gemini-text.js';
import { createTts } from './services/tts.js';
import { createInsights } from './services/insights.js';
import { attachRealtime } from './realtime/server.js';

const publicDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');

/** Build the full application (Express + realtime WebSocket) with injectable deps for testing. */
export function createServer({ config, pool, logger, fetchImpl, createUpstream }) {
  const repos = { transcriptions: createTranscriptionRepo(pool), vocabulary: createVocabularyRepo(pool) };
  const ai = createGeminiText(config, fetchImpl);
  const tts = createTts(config, ai, fetchImpl);
  const insights = createInsights(config, ai);

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', config.trustProxy);
  app.use(
    helmet({
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: ["'self'"],
          styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
          fontSrc: ["'self'", 'https://fonts.gstatic.com', 'data:'],
          connectSrc: ["'self'", 'ws:', 'wss:'],
          mediaSrc: ["'self'", 'blob:', 'data:'],
          imgSrc: ["'self'", 'data:'],
          workerSrc: ["'self'", 'blob:'],
          upgradeInsecureRequests: config.isProd ? [] : null,
        },
      },
      crossOriginEmbedderPolicy: false,
    }),
  );
  app.use(compression());
  app.use(cookieParser());

  app.get('/healthz', (req, res) => res.json({ ok: true }));
  app.get('/readyz', async (req, res) => {
    try {
      await pool.query('SELECT 1');
      res.json({ ok: true });
    } catch {
      res.status(503).json({ ok: false });
    }
  });

  const server = http.createServer(app);
  const realtime = attachRealtime(server, { config, repos, logger, createUpstream, insights });

  app.use(
    '/api',
    rateLimit({
      windowMs: 60_000,
      limit: config.limits.apiPerMinute,
      standardHeaders: 'draft-7',
      legacyHeaders: false,
      message: { error: { code: 'rate_limited', message: 'Too many requests' } },
    }),
    express.json({ limit: '2mb' }),
    identity(config),
    apiRouter({ config, repos, ai, tts, pool, realtime, insights }),
  );

  app.use(
    express.static(publicDir, {
      index: 'index.html',
      maxAge: config.isProd ? '1h' : 0,
      setHeaders: (res, file) => {
        if (file.endsWith('.html')) res.setHeader('Cache-Control', 'no-cache');
      },
    }),
  );
  // SPA fallback for client routes
  app.get(/^\/(?!api\/|ws\/).*/, (req, res) => res.sendFile(path.join(publicDir, 'index.html')));

  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, _next) => {
    if (err.type === 'entity.parse.failed') err = new HttpError(400, 'bad_json', 'Malformed JSON body');
    if (err.type === 'entity.too.large') err = new HttpError(413, 'too_large', 'Request body too large');
    if (err.code === '22P02') err = new HttpError(400, 'bad_request', 'Invalid identifier');
    const status = err.status || 500;
    if (status >= 500) logger.error({ err, url: req.originalUrl }, 'request failed');
    const known = err instanceof HttpError;
    res.status(status).json({
      error: {
        code: known ? err.code : status < 500 ? 'error' : 'internal',
        message: known || status < 500 ? err.message : 'Internal server error',
        ...(known && err.details ? { details: err.details } : {}),
      },
    });
  });

  return { app, server, realtime, repos };
}
