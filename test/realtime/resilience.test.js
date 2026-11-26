// Failure handling: upstream drops, session rotation, fatal errors, timeouts, limits.
import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { startStack, stream, utterance, speech, silence, until, sleep } from '../helpers/harness.js';

let s;
before(async () => (s = await startStack()));
after(async () => s.close());
beforeEach(() => s.closeClients());

describe('upstream drop & auto-reconnect', () => {
  test('reconnects after an unexpected 1011 close and keeps transcribing', async () => {
    s.mock.setBehavior((i) => (i === 0 ? { script: ['before the drop'], dropAfterMs: 1200 } : { script: ['after the drop'] }));
    const c = await s.client();
    const events = [];
    c.on('*', (m) => events.push(m.type));
    await c.start();
    await stream(c, utterance(3, 200, 450)); // 1070ms → first final
    await stream(c, speech(400)); // crosses 1200ms → drop
    await until(() => events.includes('reconnected'), 3000);
    await stream(c, utterance(3, 200, 450));
    const r = await c.stop();
    assert.equal(r.transcription.text, 'before the drop after the drop');
    assert.ok(events.includes('reconnecting'));
  });

  test('words in flight at drop time are re-transcribed from the replay window', async () => {
    s.mock.setBehavior((i) => (i === 0 ? { script: ['half spoken sentence lost'], dropAfterMs: 520 } : { script: ['half spoken sentence lost'] }));
    const c = await s.client();
    await c.start();
    await stream(c, speech(560));
    await until(() => s.mock.connections.length === 2, 3000);
    const r = await c.stop();
    assert.equal(r.transcription.text, 'half spoken');
    assert.equal(r.transcription.segments.length, 1);
    assert.equal(r.transcription.segments[0].provisional, undefined);
  });

  test('replay re-sends exactly the unfinalised audio after a drop', async () => {
    s.mock.setBehavior((i) => (i === 0 ? { script: ['done.'], dropAfterMs: 900 } : { script: [] }));
    const c = await s.client();
    await c.start();
    await stream(c, utterance(1, 200, 450)); // 670ms → final "done." clears replay
    await until(() => c.segments.length === 1);
    await stream(c, speech(300)); // drop at 900ms
    await until(() => s.mock.connections.length === 2 && s.mock.connections[1].audioBytes > 0, 3000);
    await c.stop();
    // second session gets the audio after the final (~230ms that reached upstream 0 + what followed)
    const second = s.mock.connections[1].audioBytes;
    assert.ok(second >= 300 * 32 - 1600 && second <= 330 * 32 + 1600, String(second));
  });

  test('with replay disabled, in-flight interim is kept as a provisional segment', async () => {
    const st = await startStack({ RT_REPLAY_MS: '0' });
    try {
      st.mock.setBehavior((i) => (i === 0 ? { script: ['half spoken sentence lost'], dropAfterMs: 520 } : { script: [] }));
      const c = await st.client();
      await c.start();
      await stream(c, speech(560));
      await until(() => st.mock.connections.length === 2, 3000);
      const r = await c.stop();
      assert.equal(r.transcription.text, 'half spoken');
      assert.equal(r.transcription.segments[0].provisional, true);
    } finally {
      await st.close();
    }
  });

  test('audio sent while reconnecting is buffered and replayed', async () => {
    s.mock.setBehavior((i) => (i === 0 ? { script: [], dropAfterMs: 100 } : { script: ['replayed audio words'], setupDelayMs: 150 }));
    const c = await s.client();
    await c.start();
    await stream(c, silence(150)); // triggers drop
    await stream(c, utterance(3, 200, 450)); // sent during reconnect
    await until(() => s.mock.connections.length === 2, 3000);
    const r = await c.stop();
    assert.equal(r.transcription.text, 'replayed audio words');
  });

  test('gives up after max reconnects, reports fatal error and autosaves', async () => {
    const st = await startStack({ RT_MAX_RECONNECTS: '1' });
    try {
      st.mock.setBehavior((i) => (i === 0 ? { script: ['saved despite failure'], dropAfterMs: 1100 } : { rejectSetup: { code: 1011, reason: 'overloaded' } }));
      const cookie = await st.workspace();
      const c = await st.client(cookie);
      const errors = [];
      c.on('error', (m) => errors.push(m));
      await c.start();
      await stream(c, utterance(3, 200, 450));
      const stopped = new Promise((r) => c.on('stopped', r));
      await stream(c, speech(100));
      const r = await stopped;
      assert.equal(r.saved, true);
      assert.equal(r.transcription.text, 'saved despite failure');
      assert.ok(errors.some((e) => e.code === 'upstream_unavailable' && e.fatal));
    } finally {
      await st.close();
    }
  });

  test('fatal policy close (1008) is not retried', async () => {
    s.mock.setBehavior((i) => (i === 0 ? { script: ['policy'], dropAfterMs: 700, dropCode: 1008, dropReason: 'quota exceeded' } : {}));
    const c = await s.client();
    const errors = [];
    c.on('error', (m) => errors.push(m));
    await c.start();
    await stream(c, utterance(1, 200, 450));
    const stopped = new Promise((r) => c.on('stopped', r));
    await stream(c, speech(200));
    const r = await stopped;
    assert.equal(s.mock.connections.length, 1);
    assert.equal(errors[0].code, 'upstream_rejected');
    assert.match(errors[0].message, /quota exceeded/);
    assert.equal(r.transcription.text, 'policy');
  });
});

describe('session rotation (Gemini ~10 min cap)', () => {
  test('goAway triggers a seamless switch to a new upstream session', async () => {
    s.mock.setBehavior((i) => (i === 0 ? { script: ['old session words'], goAwayAfterMs: 1100 } : { script: ['new session words'] }));
    const c = await s.client();
    const rotated = new Promise((r) => c.on('rotated', r));
    await c.start();
    await stream(c, utterance(3, 200, 450));
    await stream(c, silence(100));
    await rotated;
    await stream(c, utterance(3, 200, 450));
    const r = await c.stop();
    assert.equal(r.transcription.text, 'old session words new session words');
    assert.equal(s.mock.connections.length, 2);
  });

  test('old upstream receives audioStreamEnd and is closed after rotation', async () => {
    s.mock.setBehavior((i) => (i === 0 ? { script: [], goAwayAfterMs: 50 } : { script: [] }));
    const c = await s.client();
    const rotated = new Promise((r) => c.on('rotated', r));
    await c.start();
    await stream(c, silence(100));
    await rotated;
    const old = s.mock.connections[0];
    assert.ok(old.events.includes('audioStreamEnd'));
    await until(() => old.closed, 2000);
    await c.stop();
  });

  test('timer-based rotation happens before the session cap', async () => {
    const st = await startStack({ RT_ROTATE_AFTER_MS: '250' });
    try {
      st.mock.setBehavior({ script: [] });
      const c = await st.client();
      let rotations = 0;
      c.on('rotated', () => rotations++);
      await c.start();
      await sleep(650);
      await c.stop();
      assert.ok(rotations >= 2, `rotations=${rotations}`);
    } finally {
      await st.close();
    }
  });

  test('no audio is lost across rotation', async () => {
    s.mock.setBehavior((i) => (i === 0 ? { script: [], goAwayAfterMs: 200 } : { script: [] }));
    const c = await s.client();
    await c.start();
    const audio = speech(1000);
    await stream(c, audio, { paceMs: 2 });
    await until(() => s.mock.connections.length === 2);
    await sleep(50);
    await c.stop();
    const total = s.mock.connections.reduce((n, x) => n + x.audioBytes, 0);
    assert.equal(total, audio.length);
  });

  test('final from draining (old) upstream after switch is still captured', async () => {
    s.mock.setBehavior((i) => (i === 0 ? { script: ['late final'], goAwayAfterMs: 300, vadSilenceMs: 100000 } : { script: [] }));
    const c = await s.client();
    await c.start();
    await stream(c, speech(420)); // 2 words, goAway at 300ms, final only on audioStreamEnd from rotation
    await until(() => c.segments.length === 1, 3000);
    const r = await c.stop();
    assert.equal(r.transcription.text, 'late final');
  });

  test('rotation with push-to-talk open re-opens activity on the new session', async () => {
    s.mock.setBehavior((i) => (i === 0 ? { script: [], goAwayAfterMs: 100 } : { script: [] }));
    const c = await s.client();
    const rotated = new Promise((r) => c.on('rotated', r));
    await c.start({ vad: 'manual' });
    c.activityStart();
    await sleep(20);
    await stream(c, speech(200));
    await rotated;
    assert.ok(s.mock.connections[0].events.includes('activityEnd'));
    assert.ok(s.mock.connections[1].events.includes('activityStart'));
    await c.stop();
  });
});

describe('setup failures', () => {
  test('invalid API key surfaces a fatal upstream_rejected error', async () => {
    const st = await startStack({ GEMINI_API_KEY: 'wrong-key' });
    try {
      const c = await st.client();
      await assert.rejects(c.start(), (e) => e.code === 'upstream_rejected' && /API key not valid/.test(e.message) && e.fatal === true);
      assert.equal(c.state, 'idle');
    } finally {
      await st.close();
    }
  });

  test('unknown model surfaces upstream_rejected', async () => {
    const st = await startStack({ GEMINI_LIVE_MODEL: 'gemini-nope' });
    try {
      const c = await st.client();
      await assert.rejects(c.start(), (e) => e.code === 'upstream_rejected' && /not found/.test(e.message));
    } finally {
      await st.close();
    }
  });

  test('setup timeout is retried then reported as upstream_unavailable', async () => {
    const st = await startStack({ RT_SETUP_TIMEOUT_MS: '150', RT_MAX_RECONNECTS: '1' });
    try {
      st.mock.setBehavior({ noSetupComplete: true });
      const c = await st.client();
      await assert.rejects(c.start(), (e) => e.code === 'upstream_unavailable');
      assert.equal(st.mock.connections.length, 2);
    } finally {
      await st.close();
    }
  });

  test('transient setup failure is retried transparently', async () => {
    s.mock.setBehavior((i) => (i === 0 ? { rejectSetup: { code: 1011, reason: 'try again' } } : { script: ['second attempt ok'] }));
    const c = await s.client();
    const ev = [];
    c.on('reconnecting', () => ev.push('reconnecting'));
    await c.start();
    await stream(c, utterance(3, 200, 450));
    const r = await c.stop();
    assert.equal(r.transcription.text, 'second attempt ok');
    assert.deepEqual(ev, ['reconnecting']);
  });

  test('unreachable Gemini endpoint yields upstream_unavailable', async () => {
    const st = await startStack({ GEMINI_LIVE_URL: 'ws://127.0.0.1:9/nothing', RT_MAX_RECONNECTS: '0' }, { withMock: false });
    try {
      const c = await st.client();
      await assert.rejects(c.start(), (e) => e.code === 'upstream_unavailable');
    } finally {
      await st.close();
    }
  });

  test('server without GEMINI_API_KEY reports not_configured', async () => {
    const st = await startStack({ GEMINI_API_KEY: '' });
    try {
      const c = await st.client();
      assert.equal(c.configured, false);
      await assert.rejects(c.start(), (e) => e.code === 'not_configured');
    } finally {
      await st.close();
    }
  });

  test('can start successfully after a failed start on the same socket', async () => {
    s.mock.setBehavior((i) => (i === 0 ? { rejectSetup: { code: 1008, reason: 'denied once' } } : { script: ['recovered'] }));
    const c = await s.client();
    await assert.rejects(c.start());
    await c.start();
    await stream(c, utterance(1, 200, 450));
    assert.equal((await c.stop()).transcription.text, 'recovered');
  });
});

describe('client disconnects & server shutdown', () => {
  test('closing the browser tab mid-dictation autosaves the transcript', async () => {
    const cookie = await s.workspace();
    s.mock.setBehavior({ script: ['autosave on disconnect'] });
    const c = await s.client(cookie);
    await c.start();
    await stream(c, utterance(3, 200, 450));
    await until(() => c.segments.length === 1);
    c.close();
    const r = await until(async () => {
      const l = await s.api(cookie, 'GET', '/api/transcriptions');
      return l.body.total === 1 && l.body;
    });
    assert.equal(r.items[0].text, 'autosave on disconnect');
  });

  test('disconnect closes the upstream Gemini session', async () => {
    s.mock.setBehavior({ script: [] });
    const c = await s.client();
    await c.start();
    c.close();
    await until(() => s.mock.connections[0].closed);
  });

  test('graceful shutdown stops live sessions and saves them', async () => {
    const st = await startStack();
    const cookie = await st.workspace();
    st.mock.setBehavior({ script: ['saved at shutdown'] });
    const c = await st.client(cookie);
    const stopped = new Promise((r) => c.on('stopped', r));
    await c.start();
    await stream(c, utterance(3, 200, 450));
    await until(() => c.segments.length === 1);
    await st.realtime.close();
    const r = await stopped;
    assert.equal(r.reason, 'shutdown');
    assert.equal(r.saved, true);
    await st.close();
  });
});

describe('limits & timeouts', () => {
  test('max session duration auto-stops and saves', async () => {
    const st = await startStack({ RT_MAX_SESSION_MS: '1000' });
    try {
      st.mock.setBehavior({ script: ['long talk'] });
      const c = await st.client();
      const notices = [];
      c.on('notice', (m) => notices.push(m.code));
      const stopped = new Promise((r) => c.on('stopped', r));
      await c.start();
      await stream(c, speech(1100));
      const r = await stopped;
      assert.equal(r.reason, 'max_duration');
      assert.deepEqual(notices, ['max_duration']);
      assert.equal(r.transcription.text, 'long talk');
    } finally {
      await st.close();
    }
  });

  test('idle timeout stops a session that receives no audio', async () => {
    const st = await startStack({ RT_IDLE_TIMEOUT_MS: '200' });
    try {
      st.mock.setBehavior({ script: [] });
      const c = await st.client();
      const stopped = new Promise((r) => c.on('stopped', r));
      await c.start();
      const r = await stopped;
      assert.equal(r.reason, 'idle');
    } finally {
      await st.close();
    }
  });

  test('per-workspace concurrent socket limit returns 429', async () => {
    const st = await startStack({ RT_MAX_SESSIONS_PER_OWNER: '2' });
    try {
      const cookie = await st.workspace();
      await st.client(cookie);
      await st.client(cookie);
      const ws = st.raw(cookie);
      await assert.rejects(ws.opened, (e) => e.status === 429);
    } finally {
      await st.close();
    }
  });

  test('global session limit returns 503', async () => {
    const st = await startStack({ RT_MAX_SESSIONS_GLOBAL: '1' });
    try {
      await st.client();
      const ws = st.raw(await st.workspace());
      await assert.rejects(ws.opened, (e) => e.status === 503);
    } finally {
      await st.close();
    }
  });

  test('limit slot is released when a socket closes', async () => {
    const st = await startStack({ RT_MAX_SESSIONS_PER_OWNER: '1' });
    try {
      const cookie = await st.workspace();
      const a = await st.client(cookie);
      a.close();
      await until(() => st.realtime.activeCount === 0);
      const b = await st.client(cookie);
      assert.equal(b.state, 'idle');
    } finally {
      await st.close();
    }
  });

  test('control message flood is rate limited and the socket closed', async () => {
    const st = await startStack({ RT_MAX_CONTROL_PER_SEC: '5' });
    try {
      const ws = st.raw(await st.workspace());
      await ws.opened;
      const closed = new Promise((r) => ws.on('close', (code) => r(code)));
      for (let i = 0; i < 10; i++) ws.send(JSON.stringify({ type: 'ping' }));
      assert.equal(await closed, 1008);
      assert.ok(ws.messages.some((m) => m.code === 'rate_limited'));
    } finally {
      await st.close();
    }
  });

  test('binary audio frames are not counted towards the control rate limit', async () => {
    const st = await startStack({ RT_MAX_CONTROL_PER_SEC: '5' });
    try {
      st.mock.setBehavior({ script: ['many frames'] });
      const c = await st.client();
      await c.start();
      await stream(c, utterance(2, 200, 450)); // ~18 binary frames
      const r = await c.stop();
      assert.equal(r.transcription.text, 'many frames');
    } finally {
      await st.close();
    }
  });
});
