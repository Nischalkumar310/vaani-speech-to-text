import { WebSocketServer } from 'ws';
import { ownerFromCookieHeader } from '../identity.js';
import { TranscriptionSession } from './session.js';

export const WS_PATH = '/ws/transcribe';

function originAllowed(req, config) {
  const origin = req.headers.origin;
  if (!origin) return !config.isProd; // non-browser clients allowed outside production
  if (config.allowedOrigins.includes(origin)) return true;
  try {
    const o = new URL(origin);
    const host = req.headers['x-forwarded-host'] || req.headers.host;
    return o.host === host;
  } catch {
    return false;
  }
}

function reject(socket, status, message) {
  socket.write(`HTTP/1.1 ${status} ${message}\r\nConnection: close\r\nContent-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(message)}\r\n\r\n${message}`);
  socket.destroy();
}

/** Attach the realtime transcription endpoint to an http.Server. */
export function attachRealtime(server, { config, repos, logger, createUpstream, insights }) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: config.realtime.maxFrameBytes * 2, perMessageDeflate: false });
  const sessions = new Set();
  const perOwner = new Map();

  server.on('upgrade', (req, socket, head) => {
    const { pathname } = new URL(req.url, 'http://x');
    if (pathname !== WS_PATH) return reject(socket, 404, 'Not Found');
    if (!originAllowed(req, config)) return reject(socket, 403, 'Forbidden origin');
    const ownerId = ownerFromCookieHeader(req.headers.cookie, config.sessionSecret);
    if (!ownerId) return reject(socket, 401, 'Missing workspace cookie; call GET /api/session first');
    if (sessions.size >= config.realtime.maxSessionsGlobal) return reject(socket, 503, 'Server busy');
    if ((perOwner.get(ownerId) || 0) >= config.realtime.maxSessionsPerOwner) return reject(socket, 429, 'Too many concurrent sessions');
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req, ownerId));
  });

  wss.on('connection', (ws, _req, ownerId) => {
    const session = new TranscriptionSession({ socket: ws, ownerId, config, repos, logger, createUpstream, insights });
    sessions.add(session);
    perOwner.set(ownerId, (perOwner.get(ownerId) || 0) + 1);
    ws.isAlive = true;
    ws.on('pong', () => (ws.isAlive = true));
    ws.on('message', (data, isBinary) => {
      session.onMessage(data, isBinary).catch?.((err) => {
        logger.error({ err }, 'session message handler failed');
        session.error('internal', 'Internal error');
      });
    });
    ws.on('error', (err) => logger.warn({ err: err.message }, 'client socket error'));
    ws.on('close', async () => {
      sessions.delete(session);
      const n = (perOwner.get(ownerId) || 1) - 1;
      if (n <= 0) perOwner.delete(ownerId);
      else perOwner.set(ownerId, n);
      await session.onSocketClose();
    });
    ws.send(JSON.stringify({ type: 'hello', sessionId: session.id, model: config.gemini.liveModel, configured: !!config.gemini.apiKey }));
  });

  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (!ws.isAlive) {
        ws.terminate();
        continue;
      }
      ws.isAlive = false;
      ws.ping();
    }
  }, 30000);
  heartbeat.unref();

  return {
    wss,
    sessions,
    get activeCount() {
      return sessions.size;
    },
    /** Gracefully stop all sessions (autosaving) then close sockets. */
    async close() {
      clearInterval(heartbeat);
      await Promise.allSettled([...sessions].map((s) => s.stop({ reason: 'shutdown' })));
      // Let in-flight assessments finish (bounded) so they are not lost on deploy.
      const jobs = [...sessions].flatMap((s) => [...(s.pendingJobs || [])]);
      await Promise.race([Promise.allSettled(jobs), new Promise((r) => setTimeout(r, 8000).unref())]);
      for (const ws of wss.clients) ws.close(1001, 'server shutting down');
      await new Promise((r) => wss.close(() => r()));
    },
  };
}
