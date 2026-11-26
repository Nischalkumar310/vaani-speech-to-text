import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { wordLang, tokenize, mattr, analyze, liveMix, scoreFeatures, levelFor, MIN_WORDS } from '../../public/js/fluency.js';
import { heuristicInsights, AiReport } from '../../src/services/insights.js';

describe('word-level language tagging', () => {
  const cases = [
    ['नमस्ते', undefined, 'hi'],
    ['meeting', undefined, 'en'],
    ['aaj', undefined, 'hi'],
    ['karenge', undefined, 'hi'],
    ['yaar', undefined, 'hi'],
    ['Product', undefined, 'en'],
    ['to', undefined, 'en'], // English homograph stays English
    ['do', undefined, 'en'],
    ['सुबह', 'mr', 'mr'], // Devanagari + Gemini says Marathi
    ['வணக்கம்', undefined, 'ta'],
    ['నమస్తే', undefined, 'te'],
    ['ನಮಸ್ಕಾರ', undefined, 'kn'],
    ['നമസ്കാരം', undefined, 'ml'],
    ['নমস্কার', undefined, 'bn'],
    ['ਸਤ', undefined, 'pa'],
    ['નમસ્તે', undefined, 'gu'],
    ['سلام', undefined, 'ur'],
    ['hola', 'es', 'es'],
    ['привет', undefined, 'ru'],
    ['2026', undefined, null],
  ];
  for (const [w, hint, lang] of cases) test(`${w}${hint ? ` (${hint})` : ''} → ${lang}`, () => assert.equal(wordLang(w, hint), lang));

  test('numbers inherit the previous language', () => {
    assert.deepEqual(tokenize('मुझे ₹500 चाहिए').map((t) => t.lang), ['hi', 'hi', 'hi']);
  });
  test('neutral fillers take the neighbouring language', () => {
    const t = tokenize('umm kal milte hai');
    assert.equal(t[0].filler, true);
    assert.equal(t[0].lang, 'hi');
  });
  test('punctuation-only tokens are dropped', () => assert.equal(tokenize('hello — , world').length, 2));
});

describe('metrics', () => {
  test('mattr: all unique = 1, all same → small', () => {
    assert.equal(mattr(['a', 'b', 'c']), 1);
    assert.ok(mattr(Array(50).fill('x')) < 0.1);
    assert.equal(mattr([]), 0);
  });
  test('mattr is length-robust (moving window)', () => {
    const text = Array.from({ length: 200 }, (_, i) => `w${i % 40}`);
    assert.ok(Math.abs(mattr(text) - 1) < 0.01);
  });
  test('counts fillers incl. Hinglish and bigrams', () => {
    const a = analyze({ text: 'umm matlab I think you know it is basically done' });
    assert.equal(a.fillers, 4);
  });
  test('counts repetitions and phrase restarts', () => {
    assert.equal(analyze({ text: 'I I want to go' }).repetitions, 1);
    assert.equal(analyze({ text: 'I was I was going' }).repetitions, 1);
  });
  test('wpm from duration', () => assert.equal(analyze({ text: 'one two three four five six', durationMs: 3000 }).wpm, 120));
  test('code switches are counted between languages', () => {
    assert.equal(analyze({ text: 'kal ki meeting cancel karo please' }).codeSwitches, 3);
  });
  test('per-language shares sum to 1', () => {
    const a = analyze({ text: 'आज का plan यह है that we ship today' });
    const sum = a.languages.reduce((s, l) => s + l.share, 0);
    assert.ok(Math.abs(sum - 1) < 1e-9);
  });
  test('below MIN_WORDS a language is not graded', () => {
    const a = analyze({ text: 'hello there' });
    assert.equal(a.languages[0].enough, false);
    assert.equal(a.languages[0].level, null);
    assert.equal(MIN_WORDS, 12);
  });
  test('segment language hint is applied', () => {
    const a = analyze({ segments: [{ text: 'मी उद्या ऑफिसला येणार नाही', language: 'mr-IN' }] });
    assert.equal(a.dominant, 'mr');
  });
});

describe('fluency scoring', () => {
  const fluent =
    'Our quarterly roadmap focuses on three priorities: improving onboarding for new customers, reducing infrastructure costs by consolidating services, and launching the mobile application before the festive season.';
  const halting = 'umm I I want umm to to go umm market umm buy buy umm milk and and umm eggs umm I I';
  test('fluent speech scores higher than halting speech', () => {
    const a = analyze({ text: fluent, durationMs: 12000 }).languages[0];
    const b = analyze({ text: halting, durationMs: 15000 }).languages[0];
    assert.ok(a.score > b.score + 25, `${a.score} vs ${b.score}`);
    assert.ok(['Native-like', 'Fluent'].includes(a.level), a.level);
    assert.equal(b.level, 'Beginner');
  });
  test('scores are bounded 0..100', () => {
    assert.ok(scoreFeatures({ mattr: 1, fillerRate: 0, repetitionRate: 0, wpm: 150, avgUtterance: 30 }) <= 100);
    assert.ok(scoreFeatures({ mattr: 0, fillerRate: 50, repetitionRate: 50, wpm: 10, avgUtterance: 0 }) >= 0);
  });
  test('levelFor maps to CEFR bands', () => {
    assert.deepEqual([90, 70, 60, 45, 30, 5].map((s) => levelFor(s).cefr), ['C2', 'C1', 'B2', 'B1', 'A2', 'A1']);
    assert.equal(levelFor(90).level, 'Native-like');
  });
  test('pace outside the natural band lowers the score', () => {
    const base = { mattr: 0.8, fillerRate: 1, repetitionRate: 0, avgUtterance: 10 };
    assert.ok(scoreFeatures({ ...base, wpm: 140 }) > scoreFeatures({ ...base, wpm: 50 }));
    assert.ok(scoreFeatures({ ...base, wpm: 140 }) > scoreFeatures({ ...base, wpm: 280 }));
  });
});

describe('liveMix (drives the live language theme)', () => {
  test('reflects only the recent window', () => {
    const toks = tokenize('this is a long english sentence with many words in it and then अब हम हिंदी में बात करेंगे आगे');
    const mix = liveMix(toks, 8);
    assert.equal(mix[0].code, 'hi');
  });
  test('empty → []', () => assert.deepEqual(liveMix([]), []));
});

describe('heuristic insights & AI report validation', () => {
  test('heuristic insights shape', () => {
    const ins = heuristicInsights({ text: 'नमस्ते दोस्तों आज हम अपने नए product के बारे में बात करेंगे और सबको feedback देना है', durationMs: 8000 });
    assert.equal(ins.status, 'ready');
    assert.equal(ins.source, 'heuristic');
    assert.equal(ins.languages[0].code, 'hi');
    assert.equal(ins.languages[0].name, 'Hindi');
    assert.ok(ins.metrics.wpm > 0);
    assert.equal(ins.metrics.languages, undefined);
    assert.ok(ins.summary.includes('Hindi'));
  });
  test('too little speech produces a helpful tip instead of a grade', () => {
    const ins = heuristicInsights({ text: 'hello' });
    assert.equal(ins.languages[0].level, null);
    assert.match(ins.languages[0].tips[0], /at least 12 words/);
    assert.match(ins.summary, /longer/);
  });
  test('AI report: clamps scores, normalises codes, caps lists', () => {
    const r = AiReport.parse({
      summary: 'ok',
      languages: [{ code: 'HI-IN', level: 'Fluent', cefr: 'C1', score: 140, confidence: 'weird', strengths: ['a', 'b', 'c', 'd'], tips: [] }],
    });
    assert.equal(r.languages[0].code, 'hi');
    assert.equal(r.languages[0].score, 100);
    assert.equal(r.languages[0].confidence, 'medium');
    assert.equal(r.languages[0].strengths.length, 3);
  });
  test('AI report: rejects invalid levels', () => {
    assert.throws(() => AiReport.parse({ summary: 'x', languages: [{ code: 'en', level: 'Expert', cefr: 'C1', score: 5, confidence: 'low', strengths: [], tips: [] }] }));
  });
});

describe('orb colour parsing', () => {
  test('hex, short hex, rgb() and fallback', async () => {
    globalThis.matchMedia ??= () => ({ matches: false });
    const { hexA } = await import('../../public/js/orb.js');
    assert.equal(hexA('#ff9f1c', 0.5), 'rgba(255,159,28,0.5)');
    assert.equal(hexA('#abc', 1), 'rgba(170,187,204,1)');
    assert.equal(hexA('rgb(110, 139, 255)', 0.2), 'rgba(110,139,255,0.2)');
    assert.equal(hexA('rgba(1,2,3,0.4)', 2), 'rgba(1,2,3,1)');
    assert.equal(hexA('nonsense', 0.1), 'rgba(242,160,61,0.1)');
  });
});
