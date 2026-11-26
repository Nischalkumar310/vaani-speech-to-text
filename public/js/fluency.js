// Fluency engine — pure, isomorphic (browser + Node).
// Tags every word with a language (script + Hinglish lexicon), then measures what
// fluent speech looks like in a transcript: pace, fillers, repetitions, lexical
// richness, sentence length and code-switching. Produces a per-language estimate
// that Gemini's audio-based assessment later refines.

export const LEVELS = [
  { min: 85, level: 'Native-like', cefr: 'C2' },
  { min: 68, level: 'Fluent', cefr: 'C1' },
  { min: 55, level: 'Intermediate', cefr: 'B2' },
  { min: 40, level: 'Intermediate', cefr: 'B1' },
  { min: 25, level: 'Beginner', cefr: 'A2' },
  { min: 0, level: 'Beginner', cefr: 'A1' },
];
export const MIN_WORDS = 12;

const SCRIPTS = [
  ['hi', /[ऀ-ॿ]/u],
  ['bn', /[ঀ-৿]/u],
  ['pa', /[਀-੿]/u],
  ['gu', /[઀-૿]/u],
  ['ta', /[஀-௿]/u],
  ['te', /[ఀ-౿]/u],
  ['kn', /[ಀ-೿]/u],
  ['ml', /[ഀ-ൿ]/u],
  ['ur', /[؀-ۿ]/u],
  ['ja', /[぀-ヿ]/u],
  ['zh', /[一-鿿]/u],
  ['ko', /[가-힯]/u],
  ['ru', /[Ѐ-ӿ]/u],
];
const LATIN = /[A-Za-zÀ-ɏ]/u;
const DEVANAGARI_LANGS = new Set(['hi', 'mr', 'ne']);

// Romanised Hindi (Hinglish) lexicon. Deliberately excludes words that are also common English.
export const HINGLISH = new Set(
  (
    'hai hain hu hoon tha thi thé kya kyun kyon kyunki nahi nahin nhi haan han mein mai mujhe mujhko mera meri mere tum tumhe tumhara tumhari ' +
    'aap aapka aapki aapko hum humein hamara hamari yeh ye woh wo vo unka unki unke iska iski uska uski kaise kaisa kaisi kab kahan kidhar idhar udhar ' +
    'accha acha achha theek thik bahut bohot bahot kuch kuchh sab sabko sabse abhi aaj kal parso ki ka ke ko se aur lekin magar par ' +
    'bhai yaar yar matlab chalo chal karo kar karna karke kiya kiye raha rahi rahe gaya gayi gaye hoga hogi honge diya diye liya liye ' +
    'wala wali wale dena lena baje bas bilkul zaroor jaldi thoda thodi zyada jyada sirf phir pehle baad saath sath ghar kaam ' +
    'jaana jana aana ana dekho dekh suno bolo batao bata samajh samjha chahiye chahta chahti sakta sakti sakte milte milenge ' +
    'karenge karega karegi hoti hota hote jaata jaati jaate wahi yahi koi kisi kitna kitne kitni sabhi dono ek paanch ' +
    'shaam subah raat hafte mahine saal bhi toh tou naa haanji arre arey yaani'
  ).split(/\s+/),
);

const FILLERS = new Set('um umm ummm uh uhh uhm er erm hmm hm ah aah matlab yaani basically actually literally मतलब यानी अं हम्म उम्म'.split(' '));
const FILLER_BIGRAMS = new Set(['you know', 'i mean', 'kind of', 'sort of', 'wo kya', 'kya bolte']);

const norm = (w) => w.toLowerCase().normalize('NFC').replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}\p{M}]+$/gu, '');

/** Language of a single word. `hint` is the segment language from Gemini (e.g. 'mr', 'es'). */
export function wordLang(word, hint) {
  for (const [code, re] of SCRIPTS) {
    if (re.test(word)) {
      if (code === 'hi' && hint && DEVANAGARI_LANGS.has(hint)) return hint;
      return code;
    }
  }
  if (LATIN.test(word)) {
    const w = norm(word);
    if (HINGLISH.has(w)) return 'hi';
    if (hint && hint !== 'en' && hint !== 'hi' && !SCRIPTS.some(([c]) => c === hint)) return hint; // es, fr, de…
    return 'en';
  }
  return null; // numbers, punctuation
}

/** Split text into tokens tagged with language. Numbers/punctuation inherit the previous language. */
export function tokenize(text, hint) {
  const out = [];
  let prev = null;
  for (const raw of String(text || '').split(/\s+/u)) {
    if (!raw) continue;
    const n = norm(raw);
    if (!n) continue;
    let lang = wordLang(raw, hint);
    const filler = FILLERS.has(n);
    if (!lang) lang = prev;
    out.push({ w: raw, n, lang, filler });
    if (lang) prev = lang;
  }
  // Language-neutral fillers ("umm") take the language of their neighbour.
  for (let i = 0; i < out.length; i++) {
    if (out[i].filler && /^(u+m+|u+h+m*|e+r+m*|h+m+|a+h+)$/.test(out[i].n)) out[i].lang = out[i - 1]?.lang || out[i + 1]?.lang || out[i].lang;
  }
  return out;
}

export function tokensFromSegments(segments, text) {
  if (Array.isArray(segments) && segments.length) {
    return segments.flatMap((s) => tokenize(s.text, s.language ? String(s.language).split('-')[0] : undefined));
  }
  return tokenize(text);
}

/** Moving-average type-token ratio: length-robust lexical richness (0..1). */
export function mattr(words, window = 20) {
  const w = words.filter(Boolean);
  if (!w.length) return 0;
  if (w.length <= window) return new Set(w).size / w.length;
  let sum = 0;
  const counts = new Map();
  for (let i = 0; i < window; i++) counts.set(w[i], (counts.get(w[i]) || 0) + 1);
  sum += counts.size / window;
  for (let i = window; i < w.length; i++) {
    const out = w[i - window];
    const c = counts.get(out) - 1;
    if (c) counts.set(out, c);
    else counts.delete(out);
    counts.set(w[i], (counts.get(w[i]) || 0) + 1);
    sum += counts.size / window;
  }
  return sum / (w.length - window + 1);
}

function countRepetitions(tokens) {
  let reps = 0;
  const content = tokens.filter((t) => !t.filler).map((t) => t.n);
  for (let i = 1; i < content.length; i++) {
    if (content[i] === content[i - 1]) reps++;
    else if (i >= 3 && content[i] === content[i - 2] && content[i - 1] === content[i - 3]) reps++; // "I was I was"
  }
  return reps;
}

function countFillers(tokens) {
  let n = tokens.filter((t) => t.filler).length;
  for (let i = 1; i < tokens.length; i++) if (FILLER_BIGRAMS.has(`${tokens[i - 1].n} ${tokens[i].n}`)) n++;
  return n;
}

const clamp = (v, a = 0, b = 1) => Math.max(a, Math.min(b, v));

export function levelFor(score) {
  return LEVELS.find((l) => score >= l.min);
}

/**
 * Score 0..100 from transcript features. Weighted towards things that separate a
 * native/fluent speaker from a learner in dictation: low hesitation (fillers,
 * repetitions), lexical richness, longer well-formed utterances and natural pace.
 */
export function scoreFeatures({ mattr: m, fillerRate, repetitionRate, wpm, avgUtterance }) {
  const smoothness = (1 - clamp(fillerRate / 10)) * (1 - clamp(repetitionRate / 6)); // 1 = no hesitation
  const richness = clamp((m - 0.45) / 0.4) * 30;
  const hesitation = (1 - clamp(fillerRate / 10)) * 22;
  const repetition = (1 - clamp(repetitionRate / 6)) * 14;
  let pace = 9;
  if (wpm) pace = wpm >= 100 && wpm <= 190 ? 18 : wpm < 100 ? clamp((wpm - 40) / 60) * 18 : clamp(1 - (wpm - 190) / 80) * 18;
  const length = clamp((avgUtterance - 3) / 9) * 16;
  // Disfluency is the core signal of spoken fluency: it scales everything else.
  return Math.round((richness + hesitation + repetition + pace + length) * (0.5 + 0.5 * smoothness));
}

/**
 * Full analysis of a transcription.
 * @param {{segments?: Array, text?: string, durationMs?: number}} input
 */
export function analyze({ segments, text, durationMs } = {}) {
  const tokens = tokensFromSegments(segments, text);
  const words = tokens.length;
  const minutes = durationMs ? durationMs / 60000 : 0;
  const wpm = durationMs >= 2000 ? Math.round(words / minutes) : 0;
  const fillers = countFillers(tokens);
  const repetitions = countRepetitions(tokens);
  // Without segment timing, approximate utterances by sentence punctuation.
  const segs =
    Array.isArray(segments) && segments.length
      ? segments
      : String(text || '')
          .split(/[.!?।॥]+/u)
          .filter((x) => x.trim())
          .map((t) => ({ text: t }));
  const avgUtterance = segs.length ? words / segs.length : 0;
  let codeSwitches = 0;
  let last = null;
  for (const t of tokens) {
    if (t.filler || !t.lang) continue;
    if (last && t.lang !== last) codeSwitches++;
    last = t.lang;
  }

  const byLang = new Map();
  for (const t of tokens) {
    if (!t.lang) continue;
    if (!byLang.has(t.lang)) byLang.set(t.lang, []);
    byLang.get(t.lang).push(t);
  }
  const languages = [...byLang]
    .map(([code, toks]) => {
      const n = toks.length;
      const f = countFillers(toks);
      const r = countRepetitions(toks);
      const m = mattr(toks.filter((t) => !t.filler).map((t) => t.n));
      const features = {
        mattr: m,
        fillerRate: (f / n) * 100,
        repetitionRate: (r / n) * 100,
        wpm,
        // utterance length is shared: code-mixed speakers build sentences across both languages
        avgUtterance,
      };
      const enough = n >= MIN_WORDS;
      const score = enough ? scoreFeatures(features) : null;
      const lv = enough ? levelFor(score) : null;
      return {
        code,
        words: n,
        share: words ? n / words : 0,
        fillers: f,
        fillerRate: round1(features.fillerRate),
        repetitions: r,
        richness: round2(m),
        enough,
        score,
        level: lv?.level ?? null,
        cefr: lv?.cefr ?? null,
      };
    })
    .sort((a, b) => b.words - a.words);

  return {
    words,
    durationMs: durationMs || 0,
    wpm,
    fillers,
    fillerRate: words ? round1((fillers / words) * 100) : 0,
    repetitions,
    richness: round2(mattr(tokens.filter((t) => !t.filler).map((t) => t.n))),
    avgUtterance: round1(avgUtterance),
    codeSwitches,
    switchesPerMin: durationMs >= 2000 ? round1(codeSwitches / minutes) : 0,
    dominant: languages[0]?.code || null,
    languages,
  };
}

/** Shares of each language in the last `window` words — drives the live theme. */
export function liveMix(tokens, window = 14) {
  const recent = tokens.filter((t) => t.lang && !t.filler).slice(-window);
  const counts = {};
  for (const t of recent) counts[t.lang] = (counts[t.lang] || 0) + 1;
  const total = recent.length || 1;
  return Object.entries(counts)
    .map(([code, n]) => ({ code, share: n / total }))
    .sort((a, b) => b.share - a.share);
}

const round1 = (v) => Math.round(v * 10) / 10;
const round2 = (v) => Math.round(v * 100) / 100;
