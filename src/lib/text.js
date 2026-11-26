// Text utilities shared by the realtime pipeline and the REST API.
// Everything here is pure and heavily unit tested.

const DEVANAGARI = /[ऀ-ॿ꣠-ꣿ]/u;
const LATIN = /[A-Za-zÀ-ɏ]/u;
const SCRIPTS = [
  ['hi', /[ऀ-ॿ]/gu], // Devanagari (Hindi/Marathi/…)
  ['bn', /[ঀ-৿]/gu],
  ['pa', /[਀-੿]/gu],
  ['gu', /[઀-૿]/gu],
  ['ta', /[஀-௿]/gu],
  ['te', /[ఀ-౿]/gu],
  ['kn', /[ಀ-೿]/gu],
  ['ml', /[ഀ-ൿ]/gu],
  ['ur', /[؀-ۿ]/gu],
  ['zh', /[一-鿿]/gu],
  ['ja', /[぀-ヿ]/gu],
  ['ko', /[가-힯]/gu],
  ['ru', /[Ѐ-ӿ]/gu],
  ['en', /[A-Za-z]/gu],
];

// Common romanised-Hindi tokens: lets us flag "Hinglish" typed in Latin script.
const HINGLISH = new Set(
  (
    'hai hain tha thi kya kyun kyon nahi nahin haan mein mera meri mere tum tumhara aap aapka hum hamara ' +
    'yeh ye woh wo kaise kaisa kab kahan accha acha theek thik bahut bohot kuch sab abhi aaj kal ki ka ke ko se ' +
    'aur lekin bhai yaar matlab chalo chal karo kar karna raha rahi rahe gaya gayi hoga hogi diya liya wala wali ' +
    'de dena lo lena baje bas haan na nahi wahi yahi kaam ghar jaana aana tha'
  ).split(' '),
);

/** Normalise whitespace and unicode form, preserve newlines between paragraphs. */
export function normalizeText(s) {
  if (s == null) return '';
  return String(s)
    .normalize('NFC')
    .replace(/\r\n?/g, '\n')
    .replace(/[\t\f\v  -   　]+/g, ' ')
    .replace(/[ ]*\n[ ]*/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/ {2,}/g, ' ')
    .trim();
}

/** Word count that works for Latin, Devanagari and mixed text (CJK counts characters). */
export function countWords(s) {
  const t = normalizeText(s);
  if (!t) return 0;
  let n = 0;
  for (const tok of t.split(/\s+/u)) {
    if (!/[\p{L}\p{N}]/u.test(tok)) continue;
    const cjk = tok.match(/[一-鿿぀-ヿ]/gu);
    n += cjk ? cjk.length + (tok.replace(/[一-鿿぀-ヿ]/gu, '').match(/[\p{L}\p{N}]+/u) ? 1 : 0) : 1;
  }
  return n;
}

/**
 * Detect languages from script. Returns ISO-639-1 codes ordered by prevalence.
 * Latin text with many romanised Hindi function words is tagged ['hi-Latn', 'en'].
 */
export function detectLanguages(s, { threshold = 0.08 } = {}) {
  const t = normalizeText(s);
  if (!t) return [];
  // Prevalence is measured per word: each token votes for its dominant script.
  const votes = new Map();
  let total = 0;
  for (const tok of t.split(/\s+/u)) {
    let best = null;
    let bestN = 0;
    for (const [code, re] of SCRIPTS) {
      const m = tok.match(re);
      if (m && m.length > bestN) {
        best = code;
        bestN = m.length;
      }
    }
    if (!best) continue;
    votes.set(best, (votes.get(best) || 0) + 1);
    total++;
  }
  if (!total) return [];
  const langs = [...votes]
    .filter(([, c]) => c / total >= threshold)
    .sort((a, b) => b[1] - a[1])
    .map(([c]) => c);
  if (langs.includes('en') && !langs.includes('hi')) {
    const words = t.toLowerCase().match(/[a-z]+/g) || [];
    const hits = words.filter((w) => HINGLISH.has(w)).length;
    if (words.length >= 3 && hits / words.length >= 0.25) langs.splice(langs.indexOf('en'), 0, 'hi-Latn');
  }
  return langs;
}

export function isCodeMixed(s) {
  const l = detectLanguages(s);
  return l.length > 1;
}

const NO_SPACE_BEFORE = /^[\s,.!?;:%)\]}’”'»।॥…-]/u;
const NO_SPACE_AFTER = /[\s(\[{“‘«-]$/u;

/**
 * Join transcript pieces. Handles both "delta" style pieces (" world") and
 * "segment" style pieces ("Hello world.") without doubling/losing spaces.
 */
export function joinPieces(pieces) {
  let out = '';
  for (const raw of pieces) {
    if (raw == null) continue;
    const p = String(raw);
    if (!p.trim()) {
      continue;
    }
    if (!out) {
      out = p.replace(/^\s+/, '');
      continue;
    }
    if (NO_SPACE_BEFORE.test(p) || NO_SPACE_AFTER.test(out)) out += p.startsWith(' ') && /\s$/.test(out) ? p.trimStart() : p;
    else out += ' ' + p;
  }
  return out.replace(/ {2,}/g, ' ').trim();
}

/**
 * Merge a new interim hypothesis into the current one.
 * Gemini emits interim hypotheses as snapshots of the current utterance; some
 * models emit incremental deltas. We detect which and do the right thing.
 */
export function mergeInterim(prev, next) {
  const a = prev || '';
  const b = next || '';
  if (!b.trim()) return a;
  if (!a.trim()) return b.trimStart();
  const an = a.trim().toLowerCase();
  const bn = b.trim().toLowerCase();
  // Snapshot that extends or revises the current hypothesis.
  if (bn.startsWith(an) || an.startsWith(bn)) return b.trim();
  const prefix = commonPrefixLen(an, bn);
  if (prefix >= Math.min(an.length, bn.length) * 0.5) return b.trim();
  // Explicit delta (leading whitespace / punctuation) — append.
  if (/^\s/.test(b) || NO_SPACE_BEFORE.test(b)) return joinPieces([a, b]);
  // Short fragment with no overlap: treat as delta.
  if (bn.length < an.length * 0.6) return joinPieces([a, b]);
  return b.trim();
}

function commonPrefixLen(a, b) {
  const n = Math.min(a.length, b.length);
  let i = 0;
  while (i < n && a[i] === b[i]) i++;
  return i;
}

export function makeTitle(text, max = 60) {
  const t = normalizeText(text).replace(/\n+/g, ' ');
  if (!t) return 'Untitled transcription';
  if (t.length <= max) return t;
  const cut = t.slice(0, max);
  const sp = cut.lastIndexOf(' ');
  return (sp > max * 0.5 ? cut.slice(0, sp) : cut).replace(/[\s,.;:!?-]+$/u, '') + '…';
}

export function sanitizeTags(tags) {
  if (!Array.isArray(tags)) return [];
  const seen = new Set();
  const out = [];
  for (const t of tags) {
    const v = normalizeText(String(t ?? ''))
      .toLowerCase()
      .replace(/^#+/, '')
      .replace(/[^\p{L}\p{M}\p{N}_\- ]/gu, '')
      .replace(/\s+/g, '-')
      .slice(0, 32);
    if (v && !seen.has(v)) {
      seen.add(v);
      out.push(v);
    }
    if (out.length >= 20) break;
  }
  return out;
}

export function hasDevanagari(s) {
  return DEVANAGARI.test(s || '');
}
export function hasLatin(s) {
  return LATIN.test(s || '');
}

// ---------- export formats ----------

function pad(n, w = 2) {
  return String(n).padStart(w, '0');
}
export function srtTime(ms) {
  const v = Math.max(0, Math.round(ms));
  const h = Math.floor(v / 3600000);
  const m = Math.floor((v % 3600000) / 60000);
  const s = Math.floor((v % 60000) / 1000);
  return `${pad(h)}:${pad(m)}:${pad(s)},${pad(v % 1000, 3)}`;
}
export function vttTime(ms) {
  return srtTime(ms).replace(',', '.');
}

function cues(t) {
  const segs = Array.isArray(t.segments) && t.segments.length ? t.segments : [{ text: t.text, startMs: 0, endMs: t.duration_ms || 0 }];
  let cursor = 0;
  return segs
    .filter((s) => s && normalizeText(s.text))
    .map((s) => {
      const start = Number.isFinite(s.startMs) ? s.startMs : cursor;
      let end = Number.isFinite(s.endMs) && s.endMs > start ? s.endMs : start + Math.max(1500, countWords(s.text) * 400);
      cursor = end;
      return { start, end, text: normalizeText(s.text) };
    });
}

export function toSrt(t) {
  return cues(t)
    .map((c, i) => `${i + 1}\n${srtTime(c.start)} --> ${srtTime(c.end)}\n${c.text}\n`)
    .join('\n');
}
export function toVtt(t) {
  return 'WEBVTT\n\n' + cues(t).map((c) => `${vttTime(c.start)} --> ${vttTime(c.end)}\n${c.text}\n`).join('\n');
}
export function toMarkdown(t) {
  const meta = [
    `- **Created:** ${new Date(t.created_at).toISOString()}`,
    `- **Languages:** ${(t.languages || []).join(', ') || 'n/a'}`,
    `- **Words:** ${t.word_count ?? countWords(t.text)}`,
    t.tags?.length ? `- **Tags:** ${t.tags.map((x) => '#' + x).join(' ')}` : null,
  ].filter(Boolean);
  return `# ${t.title || 'Untitled transcription'}\n\n${meta.join('\n')}\n\n${t.text}\n`;
}
export function csvCell(v) {
  let s = v == null ? '' : Array.isArray(v) ? v.join('|') : v instanceof Date ? v.toISOString() : String(v);
  // Neutralise spreadsheet formula injection.
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
export function toCsv(rows) {
  const cols = ['id', 'title', 'text', 'languages', 'tags', 'word_count', 'duration_ms', 'is_favorite', 'source', 'created_at', 'updated_at'];
  return '﻿' + [cols.join(','), ...rows.map((r) => cols.map((c) => csvCell(r[c])).join(','))].join('\r\n') + '\r\n';
}
