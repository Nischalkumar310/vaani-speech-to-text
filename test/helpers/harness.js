import WebSocket from 'ws';
import { loadConfig } from '../../src/config.js';
import { createPool } from '../../src/db/pool.js';
import { migrate } from '../../src/db/migrate.js';
import { createServer } from '../../src/app.js';
import { logger } from '../../src/logger.js';
import { LiveClient } from '../../public/js/live-client.js';
import { MockGemini, chunks, silence, speech } from './mock-gemini.js';

export const TEST_DB = process.env.TEST_DATABASE_URL || 'postgres://app:app@localhost:5432/vaani_test';

let migrated = false;

/** Boot a full Vaani server (real Postgres, mock Gemini) on an ephemeral port. */
export async function startStack(env = {}, { fetchImpl, withMock = true } = {}) {
  const mock = withMock ? await new MockGemini().start() : null;
  const config = loadConfig({
    NODE_ENV: 'test',
    DATABASE_URL: TEST_DB,
    SESSION_SECRET: 'test-secret',
    GEMINI_API_KEY: 'test-key',
    GEMINI_LIVE_URL: mock?.url || 'ws://127.0.0.1:1/none',
    GEMINI_API_BASE: 'http://gemini.test/v1beta',
    INSIGHTS_AI: 'false', // enabled explicitly in the insights tests
    RT_FINALIZE_TIMEOUT_MS: '600',
    RT_RECONNECT_BASE_MS: '30',
    RT_SETUP_TIMEOUT_MS: '1500',
    API_RATE_PER_MIN: '100000',
    AI_RATE_PER_MIN: '100000',
    ...env,
  });
  const pool = createPool(config.databaseUrl, false);
  if (!migrated) {
    await migrate(pool, { info() {} });
    migrated = true;
  }
  const { server, realtime, app } = createServer({ config, pool, logger, fetchImpl });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;
  const wsUrl = `ws://127.0.0.1:${port}/ws/transcribe`;

  const clients = [];
  const stack = {
    config,
    pool,
    mock,
    server,
    realtime,
    app,
    baseUrl,
    wsUrl,
    /** Fresh isolated workspace → cookie header string */
    async workspace() {
      const res = await fetch(`${baseUrl}/api/session`);
      const set = res.headers.get('set-cookie');
      return set.split(';')[0];
    },
    async api(cookie, method, path, body) {
      const res = await fetch(`${baseUrl}${path}`, {
        method,
        headers: { cookie, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
        body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
      });
      const text = await res.text();
      let json = null;
      try {
        json = JSON.parse(text);
      } catch {
        /* not json */
      }
      return { status: res.status, body: json, text, headers: res.headers };
    },
    /** A LiveClient (the real frontend module) connected with a workspace cookie. */
    async client(cookie, opts = {}) {
      cookie ||= await stack.workspace();
      const c = new LiveClient({
        url: wsUrl,
        WebSocketImpl: WebSocket,
        headers: { cookie, origin: baseUrl },
        autoReconnect: false,
        ...opts,
      });
      c.cookie = cookie;
      clients.push(c);
      await c.connect();
      return c;
    },
    /** Raw ws socket for low-level protocol tests. */
    raw(cookie, headers = {}) {
      const ws = new WebSocket(wsUrl, { headers: { ...(cookie ? { cookie } : {}), origin: baseUrl, ...headers } });
      const messages = [];
      ws.messages = messages;
      ws.on('message', (d, bin) => {
        if (!bin) messages.push(JSON.parse(d.toString()));
      });
      ws.next = (type, timeout = 3000) =>
        new Promise((resolve, reject) => {
          const found = messages.find((m) => m.type === type && !m._seen);
          if (found) {
            found._seen = true;
            return resolve(found);
          }
          const t = setTimeout(() => reject(new Error(`timeout waiting for ${type}; got ${messages.map((m) => m.type).join(',')}`)), timeout);
          const h = (d, bin) => {
            if (bin) return;
            const m = messages.find((x) => x.type === type && !x._seen);
            if (m) {
              m._seen = true;
              clearTimeout(t);
              ws.off('message', h);
              resolve(m);
            }
          };
          ws.on('message', h);
        });
      ws.opened = new Promise((resolve, reject) => {
        ws.once('open', resolve);
        ws.once('error', reject);
        ws.once('unexpected-response', (_req, res) => reject(Object.assign(new Error(`HTTP ${res.statusCode}`), { status: res.statusCode })));
      });
      clients.push({ close: () => ws.terminate() });
      return ws;
    },
    /** Close every client opened so far and wait for the server to settle (test isolation). */
    async closeClients() {
      for (const c of clients.splice(0)) {
        try {
          c.close();
        } catch {
          /* ignore */
        }
      }
      await until(() => realtime.activeCount === 0, 5000);
      mock?.reset();
    },
    async close() {
      for (const c of clients) {
        try {
          c.close();
        } catch {
          /* ignore */
        }
      }
      await realtime.close();
      server.closeAllConnections?.();
      await new Promise((r) => server.close(() => r()));
      await mock?.close();
      await pool.end();
    },
  };
  return stack;
}

/** Stream audio through a LiveClient in real time-ish (paced) or as fast as possible. */
export async function stream(client, buf, { paceMs = 0, rms } = {}) {
  for (const c of chunks(buf)) {
    client.sendAudio(new Uint8Array(c), rms);
    if (paceMs) await sleep(paceMs);
  }
}

/** Speak an utterance of `words` words (msPerWord ms each), followed by `gapMs` silence. */
export function utterance(words, msPerWord = 200, gapMs = 0) {
  return Buffer.concat([speech(words * msPerWord + 20), gapMs ? silence(gapMs) : Buffer.alloc(0)]);
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function until(fn, timeout = 3000, step = 10) {
  const end = Date.now() + timeout;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('until(): condition not met in time');
    await sleep(step);
  }
}

export { speech, silence, chunks };
