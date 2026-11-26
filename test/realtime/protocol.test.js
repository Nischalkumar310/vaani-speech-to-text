// Wire protocol, validation, auth/origin checks, config propagation, push-to-talk & hybrid VAD.
import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { startStack, stream, utterance, speech, silence, until, sleep } from '../helpers/harness.js';

let s;
before(async () => (s = await startStack()));
after(async () => s.close());
beforeEach(() => s.closeClients());

async function rawOpen() {
  const ws = s.raw(await s.workspace());
  await ws.opened;
  await ws.next('hello');
  return ws;
}

describe('handshake & security', () => {
  test('hello message announces session id, model and configuration', async () => {
    const ws = s.raw(await s.workspace());
    await ws.opened;
    const hello = await ws.next('hello');
    assert.match(hello.sessionId, /^[0-9a-f-]{36}$/);
    assert.equal(hello.model, 'gemini-3.5-transcribe-live');
    assert.equal(hello.configured, true);
  });

  test('rejects upgrade without workspace cookie (401)', async () => {
    const ws = s.raw(null);
    await assert.rejects(ws.opened, (e) => e.status === 401);
  });

  test('rejects forged workspace cookie (401)', async () => {
    const ws = s.raw('vaani_ws=11111111-1111-4111-8111-111111111111.forgedsignature');
    await assert.rejects(ws.opened, (e) => e.status === 401);
  });

  test('rejects cross-site origin (403) to prevent CSWSH', async () => {
    const ws = s.raw(await s.workspace(), { origin: 'https://evil.example' });
    await assert.rejects(ws.opened, (e) => e.status === 403);
  });

  test('accepts an explicitly allowed origin', async () => {
    const st = await startStack({ ALLOWED_ORIGINS: 'https://app.example' });
    try {
      const ws = st.raw(await st.workspace(), { origin: 'https://app.example' });
      await ws.opened;
    } finally {
      await st.close();
    }
  });

  test('unknown websocket path is rejected (404)', async () => {
    const WebSocket = (await import('ws')).default;
    const ws = new WebSocket(`${s.baseUrl.replace('http', 'ws')}/ws/other`);
    await assert.rejects(new Promise((res, rej) => {
      ws.on('open', res);
      ws.on('unexpected-response', (_q, r) => rej(Object.assign(new Error(), { status: r.statusCode })));
    }), (e) => e.status === 404);
  });

  test('production mode rejects connections with no Origin header', async () => {
    const st = await startStack({ NODE_ENV: 'production' });
    try {
      const WebSocket = (await import('ws')).default;
      const cookie = await st.workspace();
      const ws = new WebSocket(st.wsUrl, { headers: { cookie } });
      await assert.rejects(new Promise((res, rej) => {
        ws.on('open', res);
        ws.on('unexpected-response', (_q, r) => rej(Object.assign(new Error(), { status: r.statusCode })));
      }), (e) => e.status === 403);
    } finally {
      await st.close();
    }
  });

  test('the Gemini API key never reaches the browser', async () => {
    s.mock.setBehavior({ script: ['secret'] });
    const ws = await rawOpen();
    ws.send(JSON.stringify({ type: 'start' }));
    await ws.next('ready');
    ws.send(JSON.stringify({ type: 'stop' }));
    await ws.next('stopped');
    assert.ok(!JSON.stringify(ws.messages).includes('test-key'));
    assert.equal(s.mock.connections[0].key, 'test-key');
  });
});

describe('message validation', () => {
  test('ping → pong echoes timestamp and state', async () => {
    const ws = await rawOpen();
    ws.send(JSON.stringify({ type: 'ping', t: 42 }));
    const pong = await ws.next('pong');
    assert.equal(pong.t, 42);
    assert.equal(pong.state, 'idle');
  });

  test('LiveClient.ping measures round trip', async () => {
    const c = await s.client();
    const r = await c.ping();
    assert.ok(r.rtt >= 0 && r.rtt < 500);
  });

  test('non-JSON control message → bad_message', async () => {
    const ws = await rawOpen();
    ws.send('not json');
    assert.equal((await ws.next('error')).code, 'bad_message');
  });

  test('JSON without type → bad_message', async () => {
    const ws = await rawOpen();
    ws.send(JSON.stringify({ hello: 1 }));
    assert.equal((await ws.next('error')).code, 'bad_message');
  });

  test('unknown type → bad_message', async () => {
    const ws = await rawOpen();
    ws.send(JSON.stringify({ type: 'explode' }));
    const e = await ws.next('error');
    assert.equal(e.code, 'bad_message');
    assert.match(e.message, /explode/);
  });

  test('audio before start → not_started (reported once)', async () => {
    const ws = await rawOpen();
    ws.send(speech(50));
    ws.send(speech(50));
    await ws.next('error');
    await sleep(50);
    assert.equal(ws.messages.filter((m) => m.code === 'not_started').length, 1);
  });

  test('odd-length audio frame → bad_audio, session continues', async () => {
    s.mock.setBehavior({ script: ['still fine'] });
    const ws = await rawOpen();
    ws.send(JSON.stringify({ type: 'start' }));
    await ws.next('ready');
    ws.send(Buffer.alloc(101));
    assert.equal((await ws.next('error')).code, 'bad_audio');
    ws.send(utterance(2, 200, 450));
    ws.send(JSON.stringify({ type: 'stop' }));
    assert.equal((await ws.next('stopped')).transcription.text, 'still fine');
  });

  test('oversized audio frame → bad_audio', async () => {
    const ws = await rawOpen();
    ws.send(JSON.stringify({ type: 'start' }));
    await ws.next('ready');
    ws.send(Buffer.alloc(s.config.realtime.maxFrameBytes + 2));
    assert.equal((await ws.next('error')).code, 'bad_audio');
  });

  test('empty audio frame is ignored silently', async () => {
    const ws = await rawOpen();
    ws.send(JSON.stringify({ type: 'start' }));
    await ws.next('ready');
    ws.send(Buffer.alloc(0));
    await sleep(50);
    assert.ok(!ws.messages.some((m) => m.type === 'error'));
  });

  const invalidStarts = [
    ['unknown field', { type: 'start', foo: 1 }],
    ['bad mode', { type: 'start', mode: 'FAST' }],
    ['bad vad', { type: 'start', vad: 'magic' }],
    ['bad language code', { type: 'start', languages: ['hindi!!'] }],
    ['too many languages', { type: 'start', languages: Array(9).fill('en-US') }],
    ['languages not array', { type: 'start', languages: 'hi-IN' }],
    ['vocabulary entry too long', { type: 'start', vocabulary: ['x'.repeat(101)] }],
    ['vocabulary too large', { type: 'start', vocabulary: Array(201).fill('a') }],
    ['save not boolean', { type: 'start', save: 'yes' }],
    ['title too long', { type: 'start', title: 't'.repeat(201) }],
    ['too many tags', { type: 'start', tags: Array(21).fill('t') }],
  ];
  for (const [name, msg] of invalidStarts) {
    test(`start rejected: ${name} → invalid_config`, async () => {
      const ws = await rawOpen();
      ws.send(JSON.stringify(msg));
      assert.equal((await ws.next('error')).code, 'invalid_config');
      assert.equal(s.mock.connections.length, 0, 'no upstream opened for invalid config');
    });
  }

  test('double start → busy', async () => {
    s.mock.setBehavior({ script: [] });
    const ws = await rawOpen();
    ws.send(JSON.stringify({ type: 'start' }));
    await ws.next('ready');
    ws.send(JSON.stringify({ type: 'start' }));
    assert.equal((await ws.next('error')).code, 'busy');
  });

  test('stop / cancel / flush when idle → not_started', async () => {
    const ws = await rawOpen();
    for (const type of ['stop', 'cancel', 'flush']) {
      ws.send(JSON.stringify({ type }));
      assert.equal((await ws.next('error')).code, 'not_started');
    }
  });

  test('activity messages require manual VAD', async () => {
    s.mock.setBehavior({ script: [] });
    const ws = await rawOpen();
    ws.send(JSON.stringify({ type: 'start', vad: 'auto' }));
    await ws.next('ready');
    ws.send(JSON.stringify({ type: 'activity_start' }));
    const e = await ws.next('error');
    assert.equal(e.code, 'bad_message');
    assert.match(e.message, /manual/);
  });
});

describe('configuration reaches Gemini', () => {
  async function setupFor(start) {
    s.mock.setBehavior({ script: [] });
    const c = await s.client();
    const ready = await c.start(start);
    const conn = s.mock.connections[0];
    await c.stop();
    return { setup: conn.setup, ready };
  }

  test('model is sent with models/ prefix and TEXT modality', async () => {
    const { setup } = await setupFor({});
    assert.equal(setup.model, 'models/gemini-3.5-transcribe-live');
    assert.deepEqual(setup.generationConfig.responseModalities, ['TEXT']);
  });

  test('auto-detect (code-switching) sends empty languageCodes', async () => {
    const { setup } = await setupFor({});
    assert.deepEqual(setup.inputAudioTranscription.languageCodes, []);
  });

  test('explicit Hindi + English bias is forwarded', async () => {
    const { setup } = await setupFor({ languages: ['hi-IN', 'en-IN'] });
    assert.deepEqual(setup.inputAudioTranscription.languageCodes, ['hi-IN', 'en-IN']);
  });

  test('SMART mode is forwarded', async () => {
    const { setup } = await setupFor({ mode: 'SMART' });
    assert.equal(setup.inputAudioTranscription.mode, 'SMART');
  });

  test('VERBATIM is the default mode', async () => {
    const { setup } = await setupFor({});
    assert.equal(setup.inputAudioTranscription.mode, 'VERBATIM');
  });

  test('manual VAD disables automatic activity detection', async () => {
    const { setup } = await setupFor({ vad: 'manual' });
    assert.equal(setup.realtimeInputConfig.automaticActivityDetection.disabled, true);
  });

  test('auto VAD leaves server detection on', async () => {
    const { setup } = await setupFor({ vad: 'auto' });
    assert.equal(setup.realtimeInputConfig, undefined);
  });

  test('inline vocabulary is sent as customVocabulary', async () => {
    const { setup } = await setupFor({ vocabulary: ['Kubernetes', 'Vaani'] });
    assert.deepEqual(setup.inputAudioTranscription.customVocabulary, ['Kubernetes', 'Vaani']);
  });

  test('saved workspace vocabulary is merged with inline terms (deduped)', async () => {
    const cookie = await s.workspace();
    await s.api(cookie, 'POST', '/api/vocabulary', { terms: ['Zomato', 'Paytm'] });
    s.mock.setBehavior({ script: [] });
    const c = await s.client(cookie);
    const ready = await c.start({ vocabulary: ['Paytm', 'UPI'] });
    await c.stop();
    assert.deepEqual(s.mock.connections[0].setup.inputAudioTranscription.customVocabulary, ['Paytm', 'Zomato', 'UPI']);
    assert.equal(ready.config.vocabularySize, 3);
  });

  test('useSavedVocabulary:false ignores the saved list', async () => {
    const cookie = await s.workspace();
    await s.api(cookie, 'POST', '/api/vocabulary', { term: 'Swiggy' });
    s.mock.setBehavior({ script: [] });
    const c = await s.client(cookie);
    await c.start({ useSavedVocabulary: false });
    await c.stop();
    assert.equal(s.mock.connections[0].setup.inputAudioTranscription.customVocabulary, undefined);
  });

  test('ready echoes the effective config', async () => {
    const { ready } = await setupFor({ languages: ['hi-IN'], mode: 'SMART', vad: 'manual' });
    assert.deepEqual(ready.config, { languages: ['hi-IN'], mode: 'SMART', vad: 'manual', vocabularySize: 0 });
  });
});

describe('push-to-talk (manual VAD)', () => {
  test('activity_start/end brackets an utterance and finalises it on release', async () => {
    s.mock.setBehavior({ script: ['push to talk works'] });
    const c = await s.client();
    await c.start({ vad: 'manual' });
    c.activityStart();
    await stream(c, speech(4 * 200 + 20));
    c.activityEnd();
    await until(() => c.segments.length === 1);
    assert.equal(c.finalText, 'push to talk works');
    const ev = s.mock.connections[0].events;
    assert.deepEqual(ev.filter((e) => e.startsWith('activity')), ['activityStart', 'activityEnd']);
    await c.stop();
  });

  test('audio outside of a held key is not transcribed', async () => {
    s.mock.setBehavior({ script: ['only held', 'never'] });
    const c = await s.client();
    await c.start({ vad: 'manual' });
    await stream(c, speech(500)); // not held
    c.activityStart();
    await stream(c, speech(420));
    c.activityEnd();
    const r = await c.stop();
    assert.equal(r.transcription.text, 'only held');
  });

  test('several press/release cycles produce several segments', async () => {
    s.mock.setBehavior({ script: ['one', 'two', 'three'] });
    const c = await s.client();
    await c.start({ vad: 'manual' });
    for (let i = 0; i < 3; i++) {
      c.activityStart();
      await stream(c, speech(220));
      c.activityEnd();
      await until(() => c.segments.length === i + 1);
    }
    const r = await c.stop();
    assert.equal(r.transcription.text, 'one two three');
  });

  test('repeated activity_start is idempotent', async () => {
    s.mock.setBehavior({ script: [] });
    const c = await s.client();
    await c.start({ vad: 'manual' });
    c.activityStart();
    c.activityStart();
    c.activityStart();
    await sleep(50);
    assert.equal(s.mock.connections[0].events.filter((e) => e === 'activityStart').length, 1);
    await c.stop();
  });

  test('stop while key is held closes the activity and saves the words', async () => {
    s.mock.setBehavior({ script: ['held until stop'] });
    const c = await s.client();
    await c.start({ vad: 'manual' });
    c.activityStart();
    await stream(c, speech(620));
    const r = await c.stop();
    assert.equal(r.transcription.text, 'held until stop');
    assert.ok(s.mock.connections[0].events.includes('activityEnd'));
  });

  test('activity pressed before Gemini is ready is replayed once ready', async () => {
    s.mock.setBehavior({ script: ['early press'], setupDelayMs: 150 });
    const c = await s.client();
    const p = c.start({ vad: 'manual' });
    await sleep(10);
    c.activityStart();
    await stream(c, speech(420));
    await p;
    c.activityEnd();
    const r = await c.stop();
    assert.equal(r.transcription.text, 'early press');
  });
});

describe('hybrid VAD (client-side silence → flush)', () => {
  test('silence after speech triggers a flush for faster finals', async () => {
    s.mock.setBehavior({ script: ['quick final please'], vadSilenceMs: 100000 }); // server VAD effectively off
    const c = await s.client();
    await c.start({ silenceMs: 300 });
    let ends = 0;
    c.on('speech_end', () => ends++);
    await stream(c, speech(820), { rms: 0.2 });
    await stream(c, silence(400), { rms: 0 });
    await until(() => c.segments.length === 1);
    assert.equal(c.finalText, 'quick final please');
    assert.equal(ends, 1);
    assert.ok(s.mock.connections[0].events.includes('audioStreamEnd'));
    await c.stop();
  });

  test('autoFlush:false disables client-side flushing', async () => {
    s.mock.setBehavior({ script: [], vadSilenceMs: 100000 });
    const c = await s.client();
    await c.start({ autoFlush: false });
    await stream(c, speech(300), { rms: 0.2 });
    await stream(c, silence(1000), { rms: 0 });
    await sleep(50);
    assert.ok(!s.mock.connections[0].events.includes('audioStreamEnd'));
    await c.stop();
  });

  test('brief pauses shorter than the threshold do not flush', async () => {
    s.mock.setBehavior({ script: [], vadSilenceMs: 100000 });
    const c = await s.client();
    await c.start({ silenceMs: 600 });
    await stream(c, speech(300), { rms: 0.2 });
    await stream(c, silence(200), { rms: 0 });
    await stream(c, speech(300), { rms: 0.2 });
    await sleep(50);
    assert.ok(!s.mock.connections[0].events.includes('audioStreamEnd'));
    await c.stop();
  });

  test('client VAD is disabled in manual (push-to-talk) mode', async () => {
    s.mock.setBehavior({ script: [] });
    const c = await s.client();
    await c.start({ vad: 'manual', silenceMs: 100 });
    c.activityStart();
    await stream(c, speech(300), { rms: 0.2 });
    await stream(c, silence(500), { rms: 0 });
    await sleep(50);
    assert.ok(!s.mock.connections[0].events.includes('audioStreamEnd'));
    await c.stop();
  });

  test('explicit flush message sends audioStreamEnd', async () => {
    s.mock.setBehavior({ script: [] });
    const c = await s.client();
    await c.start();
    c.flush();
    await until(() => s.mock.connections[0].events.includes('audioStreamEnd'));
    await c.stop();
  });
});

describe('client-side resilience', () => {
  test('LiveClient queues audio while the socket is not yet live and flushes on start', async () => {
    s.mock.setBehavior({ script: ['queued then sent'] });
    const c = await s.client();
    await stream(c, utterance(3, 200, 450)); // before start: queued locally
    assert.ok(c.queue.length > 0);
    await c.start();
    const r = await c.stop();
    assert.equal(r.transcription.text, 'queued then sent');
  });

  test('LiveClient reconnects its socket automatically after a server-side drop', async () => {
    const WebSocket = (await import('ws')).default;
    const { LiveClient } = await import('../../public/js/live-client.js');
    const cookie = await s.workspace();
    const c = new LiveClient({ url: s.wsUrl, WebSocketImpl: WebSocket, headers: { cookie, origin: s.baseUrl } });
    await c.connect();
    const first = c.sessionId;
    for (const sess of s.realtime.sessions) sess.socket.terminate();
    await until(() => c.state === 'idle' && c.sessionId !== first, 3000);
    c.close();
  });

  test('stop during upstream setup still resolves', async () => {
    s.mock.setBehavior({ script: ['x'], setupDelayMs: 200 });
    const c = await s.client();
    const p = c.start().catch((e) => e);
    await sleep(20);
    const r = await c.stop();
    assert.equal(r.type, 'stopped');
    await p;
    assert.equal(c.state, 'idle');
  });
});
