// Tiny DOM toolkit: safe element builder, toasts, menus, modals, formatting.

export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

/** h('div.cls#id', {attrs, on:{click}}, ...children) — never uses innerHTML for data. */
export function h(tag, props = {}, ...children) {
  if (props == null || typeof props !== 'object' || props instanceof Node || Array.isArray(props)) {
    children.unshift(props);
    props = {};
  }
  const [name, ...rest] = tag.split(/(?=[.#])/);
  const el = name === 'svg' || props.svg ? document.createElementNS('http://www.w3.org/2000/svg', name) : document.createElement(name || 'div');
  for (const r of rest) {
    if (r[0] === '.') el.classList.add(r.slice(1));
    else el.id = r.slice(1);
  }
  for (const [k, v] of Object.entries(props)) {
    if (v == null || v === false || k === 'svg') continue;
    if (k === 'on') for (const [ev, fn] of Object.entries(v)) el.addEventListener(ev, fn);
    else if (k === 'class') el.classList.add(...String(v).split(/\s+/).filter(Boolean));
    else if (k === 'style' && typeof v === 'object') {
      for (const [sk, sv] of Object.entries(v)) sk.startsWith('--') ? el.style.setProperty(sk, sv) : (el.style[sk] = sv);
    }
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else if (k in el && k !== 'list' && !(el instanceof SVGElement)) el[k] = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat(Infinity)) {
    if (c == null || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

export function icon(id, size = 16) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('width', size);
  svg.setAttribute('height', size);
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', `#${id}`);
  svg.append(use);
  return svg;
}

// ---------- toasts ----------
export function toast(message, { action, onAction, error = false, duration = 3800 } = {}) {
  const box = $('#toasts');
  const el = h('div.toast', { class: error ? 'err' : '', role: error ? 'alert' : 'status' }, h('span', message));
  let timer;
  const close = () => {
    clearTimeout(timer);
    el.style.transition = 'opacity .2s, transform .2s';
    el.style.opacity = '0';
    el.style.transform = 'translateY(6px)';
    setTimeout(() => el.remove(), 200);
  };
  if (action) {
    el.append(
      h('button', { on: { click: () => (close(), onAction?.()) } }, action),
    );
  }
  box.append(el);
  while (box.children.length > 3) box.firstChild.remove();
  timer = setTimeout(close, duration);
  return close;
}

// ---------- menu ----------
let menuCleanup = null;
export function openMenu(anchor, items) {
  closeMenu();
  const menu = $('#menu');
  menu.replaceChildren(
    ...items.map((it) =>
      it === '-'
        ? h('hr')
        : h(
            'button',
            { role: 'menuitem', disabled: it.disabled, on: { click: () => (closeMenu(), it.onSelect()) } },
            h('span', it.label),
            it.hint ? h('small', it.hint) : null,
          ),
    ),
  );
  menu.hidden = false;
  const r = anchor.getBoundingClientRect();
  const mw = menu.offsetWidth;
  const mh = menu.offsetHeight;
  let left = Math.min(r.left, innerWidth - mw - 8);
  let top = r.bottom + 6;
  if (top + mh > innerHeight - 8) top = Math.max(8, r.top - mh - 6);
  menu.style.left = `${Math.max(8, left)}px`;
  menu.style.top = `${top}px`;
  menu.querySelector('button')?.focus();
  const onDoc = (e) => {
    if (!menu.contains(e.target) && e.target !== anchor) closeMenu();
  };
  const onKey = (e) => {
    const btns = $$('button', menu);
    const i = btns.indexOf(document.activeElement);
    if (e.key === 'Escape') {
      closeMenu();
      anchor.focus();
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      btns[(i + 1) % btns.length]?.focus();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      btns[(i - 1 + btns.length) % btns.length]?.focus();
    }
  };
  setTimeout(() => document.addEventListener('pointerdown', onDoc), 0);
  document.addEventListener('keydown', onKey, true);
  menuCleanup = () => {
    document.removeEventListener('pointerdown', onDoc);
    document.removeEventListener('keydown', onKey, true);
  };
}
export function closeMenu() {
  menuCleanup?.();
  menuCleanup = null;
  const m = $('#menu');
  if (m) m.hidden = true;
}

// ---------- modal ----------
export function modal(build) {
  const dlg = $('#modal');
  const close = () => dlg.open && dlg.close();
  dlg.replaceChildren(h('div.modal-body', build(close)));
  dlg.showModal();
  dlg.addEventListener('click', (e) => e.target === dlg && close(), { once: true });
  return close;
}

export function confirmDialog({ title, body, confirm = 'Confirm', danger = false }) {
  return new Promise((resolve) => {
    let result = false;
    const close = modal((close) => [
      h('h3', title),
      body ? h('p', { style: { margin: 0, color: 'var(--text-2)' } }, body) : null,
      h(
        'div.actions',
        h('button.btn.ghost', { on: { click: () => close() } }, 'Cancel'),
        h(`button.btn.${danger ? 'danger' : 'primary'}`, { on: { click: () => ((result = true), close()) } }, confirm),
      ),
    ]);
    $('#modal').addEventListener('close', () => resolve(result), { once: true });
    void close;
  });
}

// ---------- format ----------
export function fmtClock(ms) {
  const s = Math.floor(ms / 1000);
  const m = Math.floor(s / 60);
  const hh = Math.floor(m / 60);
  const mm = String(m % 60).padStart(2, '0');
  const ss = String(s % 60).padStart(2, '0');
  return hh ? `${hh}:${mm}:${ss}` : `${mm}:${ss}`;
}
export function fmtDuration(ms) {
  if (!ms) return '0s';
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60 ? `${s % 60}s` : ''}`.trim();
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}
const rtf = typeof Intl !== 'undefined' && Intl.RelativeTimeFormat ? new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' }) : null;
export function relTime(iso) {
  const d = new Date(iso);
  const diff = (d.getTime() - Date.now()) / 1000;
  const abs = Math.abs(diff);
  if (!rtf || abs > 7 * 86400) return d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: d.getFullYear() === new Date().getFullYear() ? undefined : 'numeric' });
  if (abs < 45) return 'just now';
  if (abs < 3600) return rtf.format(Math.round(diff / 60), 'minute');
  if (abs < 86400) return rtf.format(Math.round(diff / 3600), 'hour');
  return rtf.format(Math.round(diff / 86400), 'day');
}
export const plural = (n, w) => `${n.toLocaleString()} ${w}${n === 1 ? '' : 's'}`;
export const LANG_NAMES = { en: 'EN', hi: 'HI', 'hi-Latn': 'Hinglish', bn: 'BN', ta: 'TA', te: 'TE', gu: 'GU', pa: 'PA', kn: 'KN', ml: 'ML', ur: 'UR', zh: 'ZH', ja: 'JA', ko: 'KO', ru: 'RU', mr: 'MR' };
export const langLabel = (c) => LANG_NAMES[c] || String(c).toUpperCase();

export function debounce(fn, ms) {
  let t;
  const d = (...a) => {
    clearTimeout(t);
    t = setTimeout(() => fn(...a), ms);
  };
  d.flush = (...a) => {
    clearTimeout(t);
    return fn(...a);
  };
  d.cancel = () => clearTimeout(t);
  return d;
}

export async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const ta = h('textarea', { value: text, style: { position: 'fixed', opacity: '0' } });
    document.body.append(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  }
}

export function download(url) {
  const a = h('a', { href: url, download: '' });
  document.body.append(a);
  a.click();
  a.remove();
}

export const isTyping = (el = document.activeElement) =>
  !!el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable);
