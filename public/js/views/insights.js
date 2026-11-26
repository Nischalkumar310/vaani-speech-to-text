// Speech-insights renderer: per-language fluency rings, level/CEFR badges,
// coaching notes and delivery metrics. Shared by Dictate and History.
import { h } from '../ui.js';
import { themeFor, nativeName } from '../lang-theme.js';

const LEVEL_ORDER = ['Beginner', 'Intermediate', 'Fluent', 'Native-like'];
const LEVEL_EMOJI = { 'Native-like': '◆', Fluent: '▲', Intermediate: '●', Beginner: '○' };
const SVG = 'http://www.w3.org/2000/svg';

function svg(tag, attrs = {}, ...kids) {
  const el = document.createElementNS(SVG, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  kids.forEach((k) => el.append(k));
  return el;
}

/** Animated score ring (0-100). */
export function ring(score, { size = 92, stroke = 8, color = 'var(--accent)', label } = {}) {
  const r = (size - stroke) / 2;
  const c = 2 * Math.PI * r;
  const pct = score == null ? 0 : Math.max(0, Math.min(100, score)) / 100;
  const arc = svg('circle', {
    cx: size / 2,
    cy: size / 2,
    r,
    fill: 'none',
    stroke: color,
    'stroke-width': stroke,
    'stroke-linecap': 'round',
    'stroke-dasharray': c,
    'stroke-dashoffset': c,
    transform: `rotate(-90 ${size / 2} ${size / 2})`,
    class: 'ring-arc',
  });
  requestAnimationFrame(() => requestAnimationFrame(() => arc.setAttribute('stroke-dashoffset', c * (1 - pct))));
  return h(
    'div.ring',
    { style: { width: `${size}px`, height: `${size}px` } },
    svg('svg', { width: size, height: size, viewBox: `0 0 ${size} ${size}` }, svg('circle', { cx: size / 2, cy: size / 2, r, fill: 'none', stroke: 'var(--line)', 'stroke-width': stroke }), arc),
    h('div.ring-label', h('b', score == null ? '—' : String(score)), label ? h('small', label) : null),
  );
}

function levelMeter(level) {
  const idx = LEVEL_ORDER.indexOf(level);
  return h(
    'div.level-meter',
    { title: level || '' },
    ...LEVEL_ORDER.map((l, i) => h('span', { class: i <= idx ? 'on' : '' }, l === 'Native-like' ? 'Native' : l)),
  );
}

function langCard(l, pending) {
  const t = themeFor(l.code);
  const card = h(
    'article.lang-card',
    { style: { '--lc': t.a, '--lc-2': t.b } },
    h(
      'header',
      h('div.lang-glyph', t.glyph),
      h('div', h('h4', nativeName(l.code), l.name && nativeName(l.code) !== l.name ? h('small', ` · ${l.name}`) : null), h('span.muted', `${l.words} words · ${Math.round((l.share || 0) * 100)}% of speech`)),
    ),
    l.enough && l.level
      ? h(
          'div.lang-score',
          ring(l.score, { color: 'var(--lc)', label: l.cefr }),
          h(
            'div',
            h('div.level', h('span.level-icon', LEVEL_EMOJI[l.level] || ''), l.level),
            levelMeter(l.level),
            l.confidence ? h('span.muted.small', `${l.confidence} confidence${l.levelSource === 'ai' ? '' : ' · estimate'}`) : null,
          ),
        )
      : h('div.lang-score.no-grade', h('p.muted', l.tips?.[0] || 'Not enough speech in this language to assess.')),
    l.enough
      ? h(
          'div.facets',
          ...['pronunciation', 'fluency', 'grammar', 'vocabulary']
            .filter((k) => l[k])
            .map((k) => h('div.facet', h('span', k[0].toUpperCase() + k.slice(1)), h('p', l[k]))),
        )
      : null,
    l.enough && (l.strengths?.length || l.tips?.length)
      ? h(
          'div.coach',
          l.strengths?.length ? h('ul.good', ...l.strengths.map((x) => h('li', x))) : null,
          l.tips?.length ? h('ul.tips', ...l.tips.map((x) => h('li', x))) : null,
        )
      : null,
  );
  if (pending) card.classList.add('pending');
  return card;
}

function metric(value, label, hint) {
  return h('div.metric', { title: hint || '' }, h('b', value), h('span', label));
}

/** Render the insights block. */
export function renderInsights(ins, { onReassess, compact = false } = {}) {
  if (!ins) return null;
  const m = ins.metrics || {};
  const pending = ins.status === 'pending';
  const sourceLabel = {
    'gemini-audio': 'Gemini listened to your recording',
    'gemini-text': 'Assessed by Gemini from the transcript',
    heuristic: pending ? 'Instant estimate · Gemini is listening back…' : 'Estimated from your transcript',
  }[ins.source];
  const langs = (ins.languages || []).filter((l) => l.words > 0 || l.enough);
  return h(
    'section.insights',
    { class: compact ? 'compact' : '' },
    h(
      'header.ins-head',
      h('div', h('h3', 'Speech insights'), h('p.ins-summary', ins.summary || '')),
      h(
        'div.ins-source',
        { class: `${ins.source} ${pending ? 'pending' : ''}` },
        pending ? h('span.listening', h('i'), h('i'), h('i')) : null,
        sourceLabel,
        ins.stale ? h('span.badge', 'text edited') : null,
        onReassess ? h('button.btn.ghost.sm', { on: { click: onReassess } }, ins.source === 'heuristic' ? 'Assess with Gemini' : 'Re-assess') : null,
      ),
    ),
    h('div.lang-cards', ...langs.map((l) => langCard(l, pending))),
    ins.codeSwitching ? h('p.switch-note', h('b', 'Code-switching · '), ins.codeSwitching) : null,
    h(
      'div.metrics',
      metric(m.wpm ? String(m.wpm) : '—', 'words / min', 'Natural conversational pace is roughly 110–170'),
      metric(m.fillerRate != null ? String(m.fillerRate) : '—', 'fillers / 100 words', '“umm”, “uh”, “matlab”, “basically”…'),
      metric(m.richness != null ? `${Math.round(m.richness * 100)}%` : '—', 'vocabulary variety', 'Moving-average type–token ratio'),
      metric(m.avgUtterance != null ? String(m.avgUtterance) : '—', 'words / sentence'),
      metric(m.codeSwitches != null ? String(m.codeSwitches) : '—', 'language switches'),
    ),
    ins.error ? h('p.muted.small', ins.error) : null,
    h('p.disclaimer', 'An AI estimate from one speech sample — useful for practice, not a certified language assessment.'),
  );
}

/** Compact profile card for the History header. */
export function renderProfile(p) {
  if (!p?.languages?.length) {
    return h('div.profile-empty', h('b', 'Your language profile'), h('span', 'Dictate a few sentences and Vaani will estimate your fluency in each language you speak.'));
  }
  return h(
    'div.profile',
    h('div.profile-head', h('b', 'Your language profile'), h('span.muted', `${p.sessions} assessed sessions · ${p.avgWpm || '—'} wpm avg`)),
    h(
      'div.profile-langs',
      ...p.languages.slice(0, 6).map((l) => {
        const t = themeFor(l.code);
        const max = Math.max(...l.history.map((x) => x.score), 1);
        const spark = svg(
          'svg',
          { viewBox: '0 0 100 24', preserveAspectRatio: 'none', class: 'mini-spark' },
          svg('polyline', {
            fill: 'none',
            stroke: t.a,
            'stroke-width': 2,
            points: l.history.map((x, i) => `${(i / Math.max(1, l.history.length - 1)) * 100},${24 - (x.score / Math.max(100, max)) * 22}`).join(' '),
          }),
        );
        return h(
          'div.profile-lang',
          { style: { '--lc': t.a } },
          ring(l.score, { size: 56, stroke: 6, color: t.a }),
          h(
            'div',
            h('b', nativeName(l.code)),
            h('span.level-chip', `${l.latest.level} · ${l.latest.cefr}`),
            h('span.muted.small', `${l.sessions} session${l.sessions === 1 ? '' : 's'}${l.trend ? ` · ${l.trend > 0 ? '↑' : '↓'} ${Math.abs(l.trend)}` : ''}`),
          ),
          l.history.length > 1 ? spark : null,
        );
      }),
    ),
  );
}
