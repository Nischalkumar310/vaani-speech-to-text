import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeText,
  countWords,
  detectLanguages,
  isCodeMixed,
  joinPieces,
  mergeInterim,
  makeTitle,
  sanitizeTags,
  srtTime,
  vttTime,
  toSrt,
  toVtt,
  toCsv,
  csvCell,
  toMarkdown,
} from '../../src/lib/text.js';

describe('normalizeText', () => {
  const cases = [
    ['  hello   world  ', 'hello world'],
    ['a\r\nb', 'a\nb'],
    ['a\n\n\n\nb', 'a\n\nb'],
    ['tab\there', 'tab here'],
    ['nbsp here', 'nbsp here'],
    [null, ''],
    [undefined, ''],
    [42, '42'],
    ['line  \n  next', 'line\nnext'],
    ['é', 'é'], // NFC
  ];
  for (const [input, out] of cases) test(`${JSON.stringify(input)} → ${JSON.stringify(out)}`, () => assert.equal(normalizeText(input), out));
});

describe('countWords', () => {
  const cases = [
    ['', 0],
    ['hello', 1],
    ['hello world', 2],
    ['नमस्ते दुनिया', 2],
    ['कल की meeting cancel', 4],
    ['  spaced   out  ', 2],
    ['— , . !', 0],
    ['₹500 recharge', 2],
    ['明日の会議', 5],
  ];
  for (const [input, n] of cases) test(`"${input}" has ${n} words`, () => assert.equal(countWords(input), n));
});

describe('detectLanguages', () => {
  const cases = [
    ['Hello there', ['en']],
    ['नमस्ते', ['hi']],
    ['आज की meeting', ['hi', 'en']],
    ['yaar kal milte hai bhai', ['hi-Latn', 'en']],
    ['the quick brown fox', ['en']],
    ['வணக்கம்', ['ta']],
    ['السلام عليكم', ['ur']],
    ['12345 !!!', []],
    ['', []],
  ];
  for (const [input, out] of cases) test(`"${input}" → ${out.join(',') || '[]'}`, () => assert.deepEqual(detectLanguages(input), out));

  test('minor script below threshold is ignored', () => {
    assert.deepEqual(detectLanguages('word '.repeat(20) + 'क'), ['en']);
  });
  test('ordering follows word prevalence', () => {
    assert.deepEqual(detectLanguages('please send the report आज'), ['en', 'hi']);
    assert.deepEqual(detectLanguages('मुझे आज रिपोर्ट भेजनी है please'), ['hi', 'en']);
  });
  test('English words shared with Hindi do not trigger Hinglish', () => {
    assert.deepEqual(detectLanguages('do the main thing to them'), ['en']);
  });
  test('isCodeMixed', () => {
    assert.equal(isCodeMixed('आज की meeting'), true);
    assert.equal(isCodeMixed('just english'), false);
  });
});

describe('joinPieces', () => {
  const cases = [
    [['Hello', 'world'], 'Hello world'],
    [['Hello', ' world'], 'Hello world'],
    [['Hello', ', world'], 'Hello, world'],
    [['Hello', '.'], 'Hello.'],
    [['नमस्ते', '।'], 'नमस्ते।'],
    [['(note', ')'], '(note)'],
    [['a', '', '  ', null, 'b'], 'a b'],
    [[' leading'], 'leading'],
    [['done.', 'Next one.'], 'done. Next one.'],
    [[], ''],
  ];
  for (const [input, out] of cases) test(`${JSON.stringify(input)} → "${out}"`, () => assert.equal(joinPieces(input), out));
});

describe('mergeInterim', () => {
  const cases = [
    ['', 'hello', 'hello'],
    ['hello', 'hello world', 'hello world'], // growing snapshot
    ['hello world', 'hello word', 'hello word'], // revision with shared prefix
    ['hello world', 'hello', 'hello'], // shrinking snapshot
    ['hello world', ' again', 'hello world again'], // explicit delta
    ['the quick brown fox', 'jumps', 'the quick brown fox jumps'], // short fragment → delta
    ['hello', '', 'hello'], // empty ignored
    ['मैं घर', 'मैं घर जा रहा', 'मैं घर जा रहा'],
    ['abc def ghi', 'xyz uvw rst qpo', 'xyz uvw rst qpo'], // long unrelated → replacement
  ];
  for (const [a, b, out] of cases) test(`"${a}" + "${b}" → "${out}"`, () => assert.equal(mergeInterim(a, b), out));
});

describe('makeTitle', () => {
  test('short text is used as-is', () => assert.equal(makeTitle('Buy milk'), 'Buy milk'));
  test('empty text → placeholder', () => assert.equal(makeTitle('  '), 'Untitled transcription'));
  test('long text is cut at a word boundary with ellipsis', () => {
    const t = makeTitle('This is a very long sentence that keeps going and going beyond sixty characters for sure');
    assert.ok(t.endsWith('…'));
    assert.ok(!t.includes('  '));
    assert.ok(t.length <= 61);
  });
  test('newlines collapse to spaces', () => assert.equal(makeTitle('a\nb'), 'a b'));
});

describe('sanitizeTags', () => {
  test('lowercases, strips #, dedupes, hyphenates', () => assert.deepEqual(sanitizeTags(['#Work', 'work', 'Big Idea']), ['work', 'big-idea']));
  test('keeps unicode letters', () => assert.deepEqual(sanitizeTags(['काम']), ['काम']));
  test('drops punctuation-only tags', () => assert.deepEqual(sanitizeTags(['!!!', '<script>']), ['script']));
  test('caps length and count', () => {
    assert.equal(sanitizeTags(['x'.repeat(50)])[0].length, 32);
    assert.equal(sanitizeTags(Array.from({ length: 30 }, (_, i) => `t${i}`)).length, 20);
  });
  test('non-array → []', () => assert.deepEqual(sanitizeTags('work'), []));
});

describe('subtitle & export formats', () => {
  test('srtTime / vttTime', () => {
    assert.equal(srtTime(0), '00:00:00,000');
    assert.equal(srtTime(3723004), '01:02:03,004');
    assert.equal(vttTime(1500), '00:00:01.500');
    assert.equal(srtTime(-5), '00:00:00,000');
  });
  test('toSrt falls back to whole text when there are no segments', () => {
    const out = toSrt({ text: 'only text', segments: [], duration_ms: 2000 });
    assert.equal(out, '1\n00:00:00,000 --> 00:00:02,000\nonly text\n');
  });
  test('toSrt estimates end time when missing', () => {
    const out = toSrt({ text: '', segments: [{ text: 'a b c d e' }] });
    assert.match(out, /00:00:00,000 --> 00:00:02,000/);
  });
  test('toSrt skips empty segments', () => {
    const out = toSrt({ segments: [{ text: ' ', startMs: 0, endMs: 1 }, { text: 'x', startMs: 1, endMs: 2 }] });
    assert.ok(out.startsWith('1\n00:00:00,001'));
  });
  test('toVtt header', () => assert.ok(toVtt({ text: 'x', segments: [] }).startsWith('WEBVTT\n\n')));
  test('csvCell quoting and injection guard', () => {
    assert.equal(csvCell('a,b'), '"a,b"');
    assert.equal(csvCell('say "hi"'), '"say ""hi"""');
    assert.equal(csvCell('=1+1'), "'=1+1");
    assert.equal(csvCell('-2'), "'-2");
    assert.equal(csvCell(['a', 'b']), 'a|b');
    assert.equal(csvCell(null), '');
  });
  test('toCsv has header and CRLF rows', () => {
    const out = toCsv([{ id: '1', title: 't', text: 'x', languages: ['en'], tags: [], word_count: 1, duration_ms: 0, is_favorite: false, source: 'manual', created_at: new Date(0), updated_at: new Date(0) }]);
    assert.equal(out.split('\r\n').length, 3);
    assert.match(out, /1970-01-01T00:00:00.000Z/);
  });
  test('toMarkdown', () => {
    const md = toMarkdown({ title: 'T', text: 'body', languages: ['hi'], tags: ['x'], created_at: new Date(0), word_count: 1 });
    assert.match(md, /^# T\n/);
    assert.match(md, /\*\*Languages:\*\* hi/);
    assert.match(md, /#x/);
  });
});
