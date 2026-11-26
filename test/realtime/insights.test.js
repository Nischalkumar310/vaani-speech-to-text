// Fluency assessment in the live pipeline: instant estimate on stop, then Gemini listens
// to the recording (audio sent as WAV) and the result is pushed over the socket and saved.
import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { startStack, stream, utterance, until } from '../helpers/harness.js';

const SENTENCES = [
  'नमस्ते दोस्तों आज हम अपने नए product roadmap के बारे में बात करेंगे और सबकी राय भी लेंगे',
  'First we will launch the mobile application and then improve onboarding for customers',
];

function geminiFetch() {
  const calls = [];
  const f = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url: String(url), body });
    if (f.mode === 'error') return new Response(JSON.stringify({ error: { message: 'boom' } }), { status: 500 });
    if (f.mode === 'garbage') return Response.json({ candidates: [{ content: { parts: [{ text: 'not json at all' }] } }] });
    if (f.delay) await new Promise((r) => setTimeout(r, f.delay));
    const report = {
      summary: 'A confident bilingual speaker who mixes Hindi and English naturally.',
      codeSwitching: 'Smooth, purposeful switches at phrase boundaries.',
      languages: [
        { code: 'hi', level: 'Native-like', cefr: 'C2', score: 93, confidence: 'high', pronunciation: 'Clear, natural prosody.', strengths: ['Natural rhythm'], tips: ['Keep it up'] },
        { code: 'en', level: 'Fluent', cefr: 'C1', score: 81, confidence: 'medium', grammar: 'Accurate.', strengths: ['Good range'], tips: ['Vary intonation'] },
      ],
    };
    return Response.json({ candidates: [{ content: { parts: [{ text: JSON.stringify(report) }] } }] });
  };
  f.calls = calls;
  return f;
}

let s;
let fetchMock;
before(async () => {
  fetchMock = geminiFetch();
  s = await startStack({ INSIGHTS_AI: 'true' }, { fetchImpl: fetchMock });
});
after(async () => s.close());
beforeEach(async () => {
  await s.closeClients();
  fetchMock.calls.length = 0;
  fetchMock.mode = null;
  fetchMock.delay = 0;
});

async function dictate(c, script = SENTENCES) {
  s.mock.setBehavior({ script, msPerWord: 60 });
  const insights = new Promise((r) => c.on('insights', r));
  await c.start();
  for (const u of script) await stream(c, utterance(u.split(/\s+/).length, 60, 450));
  const stopped = await c.stop();
  return { stopped, insights };
}

describe('live fluency assessment', () => {
  test('stop returns an instant estimate marked pending', async () => {
    const c = await s.client();
    const { stopped, insights } = await dictate(c);
    assert.equal(stopped.transcription.insights.status, 'pending');
    assert.equal(stopped.transcription.insights.source, 'heuristic');
    assert.deepEqual(stopped.transcription.insights.languages.map((l) => l.code).sort(), ['en', 'hi']);
    await insights;
  });

  test('Gemini listens to the recording: WAV audio + JSON schema are sent', async () => {
    const c = await s.client();
    const { insights } = await dictate(c);
    await insights;
    const call = fetchMock.calls[0];
    assert.match(call.url, /models\/gemini-3\.5-flash:generateContent/);
    const audio = call.body.contents[0].parts.find((p) => p.inlineData);
    assert.equal(audio.inlineData.mimeType, 'audio/wav');
    const wav = Buffer.from(audio.inlineData.data, 'base64');
    assert.equal(wav.toString('ascii', 0, 4), 'RIFF');
    assert.equal(wav.readUInt32LE(24), 16000);
    assert.equal(call.body.generationConfig.responseMimeType, 'application/json');
    assert.ok(call.body.generationConfig.responseSchema.properties.languages);
    assert.match(call.body.contents[0].parts[0].text, /Code-switching between languages is natural/);
  });

  test('the recording sent to Gemini contains all streamed audio', async () => {
    const c = await s.client();
    const { insights } = await dictate(c);
    await insights;
    const wav = Buffer.from(fetchMock.calls[0].body.contents[0].parts[1].inlineData.data, 'base64');
    const total = s.mock.connections.reduce((n, x) => n + x.audioBytes, 0);
    assert.equal(wav.length - 44, total);
  });

  test('AI result is pushed to the browser with per-language levels', async () => {
    const c = await s.client();
    const { insights } = await dictate(c);
    const msg = await insights;
    assert.equal(msg.insights.status, 'ready');
    assert.equal(msg.insights.source, 'gemini-audio');
    const hi = msg.insights.languages.find((l) => l.code === 'hi');
    assert.equal(hi.level, 'Native-like');
    assert.equal(hi.cefr, 'C2');
    assert.equal(hi.name, 'Hindi');
    assert.ok(hi.words > 0, 'keeps measured word counts');
    assert.match(msg.insights.codeSwitching, /Smooth/);
  });

  test('AI result is persisted on the transcription', async () => {
    const c = await s.client();
    const { stopped, insights } = await dictate(c);
    await insights;
    const r = await s.api(c.cookie, 'GET', `/api/transcriptions/${stopped.transcription.id}`);
    assert.equal(r.body.insights.source, 'gemini-audio');
    assert.equal(r.body.insights.languages.find((l) => l.code === 'en').level, 'Fluent');
  });

  test('stop is not delayed by the AI assessment', async () => {
    fetchMock.delay = 800;
    const c = await s.client();
    s.mock.setBehavior({ script: SENTENCES, msPerWord: 60 });
    await c.start();
    for (const u of SENTENCES) await stream(c, utterance(u.split(/\s+/).length, 60, 450));
    const t = Date.now();
    const insights = new Promise((r) => c.on('insights', r));
    await c.stop();
    assert.ok(Date.now() - t < 600, `stop took ${Date.now() - t}ms`);
    await insights;
  });

  test('Gemini failure keeps the estimate and reports status failed', async () => {
    fetchMock.mode = 'error';
    const c = await s.client();
    const { insights } = await dictate(c);
    const msg = await insights;
    assert.equal(msg.insights.status, 'failed');
    assert.equal(msg.insights.source, 'heuristic');
    assert.ok(msg.insights.languages.length >= 1);
    assert.match(msg.insights.error, /estimate/);
  });

  test('malformed model output is handled gracefully', async () => {
    fetchMock.mode = 'garbage';
    const c = await s.client();
    const { insights } = await dictate(c);
    assert.equal((await insights).insights.status, 'failed');
  });

  test('short dictations skip the AI call (not enough speech)', async () => {
    const c = await s.client();
    s.mock.setBehavior({ script: ['hello there'], msPerWord: 60 });
    await c.start();
    await stream(c, utterance(2, 60, 450));
    const r = await c.stop();
    assert.equal(r.transcription.insights.status, 'ready');
    await new Promise((res) => setTimeout(res, 100));
    assert.equal(fetchMock.calls.length, 0);
  });

  test('unsaved dictations are not sent to Gemini', async () => {
    const c = await s.client();
    s.mock.setBehavior({ script: SENTENCES, msPerWord: 60 });
    await c.start({ save: false });
    for (const u of SENTENCES) await stream(c, utterance(u.split(/\s+/).length, 60, 450));
    const r = await c.stop();
    assert.equal(r.transcription.insights.status, 'ready');
    await new Promise((res) => setTimeout(res, 100));
    assert.equal(fetchMock.calls.length, 0);
  });

  test('recording sample is capped by INSIGHTS_MAX_AUDIO_MS', async () => {
    const f = geminiFetch();
    const st = await startStack({ INSIGHTS_AI: 'true', INSIGHTS_MAX_AUDIO_MS: '500' }, { fetchImpl: f });
    try {
      const c = await st.client();
      st.mock.setBehavior({ script: SENTENCES, msPerWord: 60 });
      const ins = new Promise((r) => c.on('insights', r));
      await c.start();
      for (const u of SENTENCES) await stream(c, utterance(u.split(/\s+/).length, 60, 450));
      await c.stop();
      await ins;
      const wav = Buffer.from(f.calls[0].body.contents[0].parts[1].inlineData.data, 'base64');
      assert.ok(wav.length - 44 <= 500 * 32 + 1600, String(wav.length));
    } finally {
      await st.close();
    }
  });

  test('INSIGHTS_ENABLED=false omits insights entirely', async () => {
    const st = await startStack({ INSIGHTS_ENABLED: 'false' });
    try {
      const c = await st.client();
      st.mock.setBehavior({ script: SENTENCES, msPerWord: 60 });
      await c.start();
      await stream(c, utterance(12, 60, 450));
      const r = await c.stop();
      assert.equal(r.transcription.insights, null);
    } finally {
      await st.close();
    }
  });

  test('pending assessment survives the browser disconnecting', async () => {
    fetchMock.delay = 300;
    const c = await s.client();
    s.mock.setBehavior({ script: SENTENCES, msPerWord: 60 });
    await c.start();
    for (const u of SENTENCES) await stream(c, utterance(u.split(/\s+/).length, 60, 450));
    const r = await c.stop();
    c.close();
    const row = await until(async () => {
      const x = await s.api(c.cookie, 'GET', `/api/transcriptions/${r.transcription.id}`);
      return x.body.insights.status === 'ready' && x.body;
    }, 4000);
    assert.equal(row.insights.source, 'gemini-audio');
  });
});

describe('re-assess & speaker profile API', () => {
  test('POST /:id/insights with ai:false recomputes the estimate', async () => {
    const cookie = await s.workspace();
    const t = await s.api(cookie, 'POST', '/api/transcriptions', { text: SENTENCES.join(' ') });
    const r = await s.api(cookie, 'POST', `/api/transcriptions/${t.body.id}/insights`, { ai: false });
    assert.equal(r.status, 200);
    assert.equal(r.body.insights.source, 'heuristic');
    assert.equal(fetchMock.calls.length, 0);
  });

  test('POST /:id/insights with AI judges text only (no stored audio)', async () => {
    const cookie = await s.workspace();
    const t = await s.api(cookie, 'POST', '/api/transcriptions', { text: SENTENCES.join(' ') });
    const r = await s.api(cookie, 'POST', `/api/transcriptions/${t.body.id}/insights`, {});
    assert.equal(r.body.insights.source, 'gemini-text');
    assert.ok(!fetchMock.calls[0].body.contents[0].parts.some((p) => p.inlineData));
    assert.match(fetchMock.calls[0].body.contents[0].parts[0].text, /No audio is available/);
  });

  test('AI failure on re-assess falls back to the estimate (200)', async () => {
    fetchMock.mode = 'error';
    const cookie = await s.workspace();
    const t = await s.api(cookie, 'POST', '/api/transcriptions', { text: SENTENCES.join(' ') });
    const r = await s.api(cookie, 'POST', `/api/transcriptions/${t.body.id}/insights`, {});
    assert.equal(r.status, 200);
    assert.equal(r.body.insights.source, 'heuristic');
    assert.ok(r.body.insights.error);
  });

  test('editing the text marks the assessment as stale', async () => {
    const cookie = await s.workspace();
    const t = await s.api(cookie, 'POST', '/api/transcriptions', { text: SENTENCES.join(' ') });
    await s.api(cookie, 'POST', `/api/transcriptions/${t.body.id}/insights`, { ai: false });
    const u = await s.api(cookie, 'PATCH', `/api/transcriptions/${t.body.id}`, { text: 'changed text' });
    assert.equal(u.body.insights.stale, true);
    const title = await s.api(cookie, 'PATCH', `/api/transcriptions/${t.body.id}`, { title: 'only title' });
    assert.equal(title.body.insights.stale, true);
  });

  test('re-assess on missing / empty transcription', async () => {
    const cookie = await s.workspace();
    assert.equal((await s.api(cookie, 'POST', '/api/transcriptions/00000000-0000-4000-8000-000000000000/insights', {})).status, 404);
    const t = await s.api(cookie, 'POST', '/api/transcriptions', { text: '' });
    assert.equal((await s.api(cookie, 'POST', `/api/transcriptions/${t.body.id}/insights`, {})).status, 400);
  });

  test('profile aggregates levels per language, weighting audio-based assessments', async () => {
    const c = await s.client();
    const { insights } = await dictate(c);
    await insights;
    const t = await s.api(c.cookie, 'POST', '/api/transcriptions', { text: SENTENCES.join(' ') });
    await s.api(c.cookie, 'POST', `/api/transcriptions/${t.body.id}/insights`, { ai: false });
    const p = await s.api(c.cookie, 'GET', '/api/profile');
    assert.equal(p.status, 200);
    assert.equal(p.body.sessions, 2);
    const hi = p.body.languages.find((l) => l.code === 'hi');
    assert.equal(hi.sessions, 2);
    assert.equal(hi.history.length, 2);
    assert.ok(hi.score > 0 && hi.score <= 100);
    assert.ok(['Native-like', 'Fluent', 'Intermediate', 'Beginner'].includes(hi.latest.level));
  });

  test('empty profile', async () => {
    const p = await s.api(await s.workspace(), 'GET', '/api/profile');
    assert.deepEqual(p.body, { sessions: 0, avgWpm: 0, avgFillerRate: 0, codeSwitches: 0, languages: [] });
  });

  test('config advertises insights capability', async () => {
    const r = await s.api(await s.workspace(), 'GET', '/api/config');
    assert.deepEqual(r.body.insights, { enabled: true, ai: true, model: 'gemini-3.5-flash' });
  });
});
