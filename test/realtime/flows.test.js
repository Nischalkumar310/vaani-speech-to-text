// Core real-time dictation flows: browser client → Vaani → (mock) Gemini Live → back.
import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { startStack, stream, utterance, silence, speech, until, sleep } from '../helpers/harness.js';

let s;
before(async () => (s = await startStack()));
after(async () => s.close());
beforeEach(() => s.closeClients());

async function dictate(script, opts = {}) {
  s.mock.setBehavior({ script, ...(opts.behavior || {}) });
  const c = await s.client(opts.cookie);
  const interims = [];
  const finals = [];
  c.on('interim', (m) => interims.push(m.text));
  c.on('final', (m) => finals.push(m.segment));
  await c.start({ ...(opts.start || {}) });
  for (const u of script) {
    const words = Array.isArray(u) ? u.length : u.split(/\s+/).length;
    await stream(c, utterance(words, 200, 450));
  }
  const stopped = await c.stop(opts.stop);
  return { c, interims, finals, stopped };
}

describe('single utterance', () => {
  test('streams interim hypotheses that grow word by word', async () => {
    const { interims } = await dictate(['hello world this is vaani']);
    assert.deepEqual(interims.slice(0, 3), ['hello', 'hello world', 'hello world this']);
  });

  test('emits a final segment for the utterance', async () => {
    const { finals } = await dictate(['hello world this is vaani']);
    assert.equal(finals.length, 1);
    assert.equal(finals[0].text, 'hello world this is vaani');
  });

  test('stop returns the persisted transcription with an id', async () => {
    const { stopped } = await dictate(['saving this to postgres']);
    assert.equal(stopped.saved, true);
    assert.match(stopped.transcription.id, /^[0-9a-f-]{36}$/);
    assert.equal(stopped.transcription.text, 'saving this to postgres');
    assert.equal(stopped.transcription.source, 'live');
  });

  test('saved transcription is retrievable via REST', async () => {
    const cookie = await s.workspace();
    const { stopped } = await dictate(['fetch me back please'], { cookie });
    const r = await s.api(cookie, 'GET', `/api/transcriptions/${stopped.transcription.id}`);
    assert.equal(r.status, 200);
    assert.equal(r.body.text, 'fetch me back please');
  });

  test('duration reflects streamed audio length', async () => {
    const { stopped } = await dictate(['one two three four five']);
    // 5 words*200ms + 20ms speech + 450ms gap
    assert.ok(Math.abs(stopped.transcription.duration_ms - 1470) <= 60, String(stopped.transcription.duration_ms));
  });

  test('word count is computed on save', async () => {
    const { stopped } = await dictate(['one two three four five']);
    assert.equal(stopped.transcription.word_count, 5);
  });

  test('client state returns to idle after stop', async () => {
    const { c } = await dictate(['state check']);
    assert.equal(c.state, 'idle');
  });
});

describe('multiple utterances', () => {
  test('joins finals into one transcript', async () => {
    const { stopped } = await dictate(['first sentence here.', 'second one follows.', 'and a third.']);
    assert.equal(stopped.transcription.text, 'first sentence here. second one follows. and a third.');
  });

  test('stores one segment per utterance with monotonic timestamps', async () => {
    const { stopped } = await dictate(['alpha beta', 'gamma delta', 'epsilon zeta']);
    const segs = stopped.transcription.segments;
    assert.equal(segs.length, 3);
    for (let i = 0; i < segs.length; i++) {
      assert.ok(segs[i].endMs >= segs[i].startMs);
      if (i) assert.ok(segs[i].startMs >= segs[i - 1].endMs - 1, JSON.stringify(segs));
    }
  });

  test('interim is cleared after each final', async () => {
    s.mock.setBehavior({ script: ['a b c', 'd e f'] });
    const c = await s.client();
    await c.start();
    await stream(c, utterance(3, 200, 450));
    await until(() => c.segments.length === 1);
    assert.equal(c.interim, '');
    assert.equal(c.finalText, 'a b c');
    await c.stop();
  });

  test('delta-style final segments are joined without double spaces', async () => {
    const { stopped } = await dictate(['hello there', 'general kenobi'], { behavior: { finalStyle: 'delta' } });
    assert.equal(stopped.transcription.text, 'hello there general kenobi');
  });

  test('delta-style interim hypotheses are accumulated', async () => {
    const { interims } = await dictate(['one two three four'], { behavior: { interimStyle: 'delta' } });
    assert.equal(interims.at(-1), 'one two three four');
  });

  test('final event carries the full running transcript', async () => {
    s.mock.setBehavior({ script: ['x y', 'z w'] });
    const c = await s.client();
    const texts = [];
    c.on('final', (m) => texts.push(m.text));
    await c.start();
    await stream(c, utterance(2, 200, 450));
    await stream(c, utterance(2, 200, 450));
    await c.stop();
    assert.deepEqual(texts, ['x y', 'x y z w']);
  });
});

describe('stop semantics', () => {
  test('stop mid-utterance finalises the partial words (audioStreamEnd)', async () => {
    s.mock.setBehavior({ script: ['this sentence gets cut off early'] });
    const c = await s.client();
    await c.start();
    await stream(c, speech(3 * 200 + 20)); // only 3 words spoken, no trailing silence
    const r = await c.stop();
    assert.equal(r.transcription.text, 'this sentence gets');
    const conn = s.mock.connections[0];
    assert.ok(conn.events.includes('audioStreamEnd'));
  });

  test('stop with save:false returns transcript but does not persist', async () => {
    const cookie = await s.workspace();
    const { stopped } = await dictate(['do not keep me'], { cookie, stop: { save: false } });
    assert.equal(stopped.saved, false);
    assert.equal(stopped.transcription.text, 'do not keep me');
    const list = await s.api(cookie, 'GET', '/api/transcriptions');
    assert.equal(list.body.total, 0);
  });

  test('start config save:false is honoured', async () => {
    const cookie = await s.workspace();
    const { stopped } = await dictate(['ephemeral'], { cookie, start: { save: false } });
    assert.equal(stopped.saved, false);
  });

  test('empty session (only silence) is not persisted', async () => {
    const cookie = await s.workspace();
    s.mock.setBehavior({ script: ['never said'] });
    const c = await s.client(cookie);
    await c.start();
    await stream(c, silence(800));
    const r = await c.stop();
    assert.equal(r.saved, false);
    assert.equal(r.transcription.text, '');
    assert.equal((await s.api(cookie, 'GET', '/api/transcriptions')).body.total, 0);
  });

  test('withheld final falls back to the last interim (provisional segment)', async () => {
    s.mock.setBehavior({ script: ['gemini never finalises this'], withholdFinal: true });
    const c = await s.client();
    await c.start();
    await stream(c, speech(4 * 200 + 20));
    const r = await c.stop();
    assert.equal(r.transcription.text, 'gemini never finalises this');
    assert.equal(r.transcription.segments[0].provisional, true);
  });

  test('stop waits for the in-flight final rather than truncating', async () => {
    s.mock.setBehavior({ script: ['wait for me'] });
    const c = await s.client();
    await c.start();
    await stream(c, speech(3 * 200 + 20));
    const r = await c.stop();
    assert.equal(r.transcription.segments[0].provisional, undefined);
  });

  test('stopping quickly after silence-only tail finishes fast', async () => {
    s.mock.setBehavior({ script: ['quick'] });
    const c = await s.client();
    await c.start();
    await stream(c, utterance(1, 200, 450));
    await until(() => c.segments.length === 1);
    const t = Date.now();
    await c.stop();
    assert.ok(Date.now() - t < 400, `stop took ${Date.now() - t}ms`);
  });

  test('title and tags from start config are stored', async () => {
    const { stopped } = await dictate(['standup notes for today'], { start: { title: 'Daily standup', tags: ['Work', '#standup'] } });
    assert.equal(stopped.transcription.title, 'Daily standup');
    assert.deepEqual(stopped.transcription.tags, ['work', 'standup']);
  });

  test('title is auto-generated from text when not provided', async () => {
    const { stopped } = await dictate(['auto title from the words']);
    assert.equal(stopped.transcription.title, 'auto title from the words');
  });

  test('mode is recorded on the transcription', async () => {
    const { stopped } = await dictate(['smart mode'], { start: { mode: 'SMART' } });
    assert.equal(stopped.transcription.mode, 'SMART');
  });
});

describe('cancel', () => {
  test('cancel discards the session without saving', async () => {
    const cookie = await s.workspace();
    s.mock.setBehavior({ script: ['throw this away'] });
    const c = await s.client(cookie);
    await c.start();
    await stream(c, utterance(3, 200, 450));
    await c.cancel();
    assert.equal(c.state, 'idle');
    assert.equal((await s.api(cookie, 'GET', '/api/transcriptions')).body.total, 0);
  });

  test('can start again after cancel on the same socket', async () => {
    s.mock.setBehavior({ script: ['second try works'] });
    const c = await s.client();
    await c.start();
    await c.cancel();
    await c.start();
    await stream(c, utterance(3, 200, 450));
    const r = await c.stop();
    assert.equal(r.transcription.text, 'second try works');
  });
});

describe('warm socket: many dictations on one connection', () => {
  for (let i = 1; i <= 5; i++) {
    test(`cycle ${i}: start → speak → stop yields an independent transcription`, async () => {
      s.mock.setBehavior({ script: [`dictation number ${i}`] });
      const c = await s.client();
      for (let k = 0; k < i; k++) {
        await c.start();
        await stream(c, utterance(3, 200, 450));
        const r = await c.stop();
        assert.equal(r.transcription.text, `dictation number ${i}`);
      }
      assert.equal(s.mock.connections.length, i, 'one upstream session per dictation');
    });
  }
});

describe('audio before upstream is ready', () => {
  test('audio sent during Gemini setup is buffered, not lost', async () => {
    s.mock.setBehavior({ script: ['buffered words arrive intact'], setupDelayMs: 300 });
    const c = await s.client();
    const p = c.start();
    await stream(c, utterance(4, 200, 450)); // all audio sent before setupComplete
    await p;
    const r = await c.stop();
    assert.equal(r.transcription.text, 'buffered words arrive intact');
  });

  test('every audio byte reaches Gemini as audio/pcm;rate=16000', async () => {
    s.mock.setBehavior({ script: ['bytes'] });
    const c = await s.client();
    await c.start();
    const audio = utterance(1, 200, 450);
    await stream(c, audio);
    await c.stop();
    const conn = s.mock.connections[0];
    assert.equal(conn.audioBytes, audio.length);
    assert.deepEqual([...conn.mimeTypes], ['audio/pcm;rate=16000']);
  });

  test('paced real-time streaming (50ms chunks) produces live interims before stop', async () => {
    s.mock.setBehavior({ script: ['live captions appear while speaking'] });
    const c = await s.client();
    let interimBeforeStop = 0;
    c.on('interim', () => interimBeforeStop++);
    await c.start();
    await stream(c, speech(600), { paceMs: 5 });
    await until(() => interimBeforeStop >= 2);
    await stream(c, speech(700));
    await c.stop();
    assert.ok(interimBeforeStop >= 2);
  });

  test('end-to-end latency from audio to interim is low', async () => {
    s.mock.setBehavior({ script: ['latency'], msPerWord: 50 });
    const c = await s.client();
    await c.start();
    const t = Date.now();
    const got = new Promise((r) => c.on('interim', r));
    await stream(c, speech(60));
    await got;
    assert.ok(Date.now() - t < 200, `latency ${Date.now() - t}ms`);
    await c.stop();
  });
});

test('server sleeps are not needed: back-to-back starts on separate sockets in parallel', async () => {
  s.mock.setBehavior({ script: ['parallel'] });
  const cs = await Promise.all([s.client(), s.client(), s.client()]);
  await Promise.all(cs.map((c) => c.start()));
  await Promise.all(cs.map((c) => stream(c, utterance(1, 200, 450))));
  const rs = await Promise.all(cs.map((c) => c.stop()));
  rs.forEach((r) => assert.equal(r.transcription.text, 'parallel'));
  await sleep(1);
});
