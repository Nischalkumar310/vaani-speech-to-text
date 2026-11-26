import { $, $$, h, icon, toast, openMenu, modal, confirmDialog, copyText, debounce, download, fmtDuration, relTime, plural, langLabel, isTyping } from '../ui.js';
import { api } from '../api.js';
import { speak } from '../tts.js';
import { renderInsights, renderProfile } from './insights.js';
import { applyTheme, scopeTheme } from '../lang-theme.js';

/** Theme key for a stored transcription's languages. */
const themeOf = (langs = []) => {
  const base = langs.map((l) => l.split('-')[0]);
  if (base.includes('hi') && base.includes('en')) return 'mix';
  return base[0] || 'idle';
};

const PAGE = 25;

export function createHistory({ getConfig, navigate }) {
  const el = {
    stats: $('#stats'),
    profile: $('#profile'),
    list: $('#h-list'),
    detail: $('#detail'),
    body: $('.hist-body'),
    search: $('#h-search'),
    lang: $('#h-lang'),
    tag: $('#h-tag'),
    sort: $('#h-sort'),
    more: $('#h-more'),
    bulk: $('#bulk'),
    bulkCount: $('#bulk-count'),
  };
  const state = { q: '', scope: 'all', lang: '', tag: '', sort: 'created_at:desc', items: [], total: 0, selected: new Set(), activeId: null, loading: false };
  let abort = null;

  // ---------------------------------------------------------- data
  function query(offset = 0) {
    const [sort, order] = state.sort.split(':');
    return {
      q: state.q || undefined,
      lang: state.lang || undefined,
      tag: state.tag || undefined,
      favorite: state.scope === 'fav' ? 'true' : undefined,
      trashed: state.scope === 'trash' ? 'true' : undefined,
      sort,
      order,
      limit: PAGE,
      offset,
    };
  }

  async function load({ append = false } = {}) {
    abort?.abort();
    abort = new AbortController();
    state.loading = true;
    if (!append) renderSkeleton();
    try {
      const r = await api.list(query(append ? state.items.length : 0), { signal: abort.signal });
      state.items = append ? [...state.items, ...r.items] : r.items;
      state.total = r.total;
      renderList();
    } catch (err) {
      if (err.name !== 'AbortError') {
        el.list.replaceChildren(h('li.empty', h('h3', 'Could not load history'), h('p', err.message)));
      }
    } finally {
      state.loading = false;
    }
  }

  async function loadStats() {
    api
      .profile()
      .then((p) => el.profile.replaceChildren(renderProfile(p)))
      .catch(() => {});
    try {
      const s = await api.stats();
      renderStats(s);
      fillSelect(el.lang, 'All languages', s.languages.map((l) => [l.language, `${langLabel(l.language)} (${l.count})`]), state.lang);
      fillSelect(el.tag, 'All tags', s.tags.map((t) => [t.tag, `#${t.tag} (${t.count})`]), state.tag);
    } catch {
      /* non-critical */
    }
  }

  function fillSelect(sel, allLabel, options, value) {
    sel.replaceChildren(h('option', { value: '' }, allLabel), ...options.map(([v, l]) => h('option', { value: v, selected: v === value }, l)));
  }

  // ---------------------------------------------------------- render
  function renderStats(s) {
    const days = [];
    const map = new Map(s.daily.map((d) => [d.day, d.count]));
    for (let i = 29; i >= 0; i--) {
      const d = new Date(Date.now() - i * 86400000).toISOString().slice(0, 10);
      days.push(map.get(d) || 0);
    }
    const max = Math.max(1, ...days);
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 300 44');
    svg.setAttribute('preserveAspectRatio', 'none');
    days.forEach((v, i) => {
      const r = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
      const bh = Math.max(1.5, (v / max) * 40);
      r.setAttribute('x', i * 10);
      r.setAttribute('y', 44 - bh);
      r.setAttribute('width', 7);
      r.setAttribute('height', bh);
      r.setAttribute('rx', 1.5);
      const t = document.createElementNS('http://www.w3.org/2000/svg', 'title');
      t.textContent = `${v} on ${new Date(Date.now() - (29 - i) * 86400000).toLocaleDateString()}`;
      r.append(t);
      svg.append(r);
    });
    el.stats.replaceChildren(
      h('div.stat', h('b', s.count.toLocaleString()), h('span', 'Transcriptions')),
      h('div.stat', h('b', s.words.toLocaleString()), h('span', 'Words')),
      h('div.stat', h('b', fmtDuration(s.duration_ms)), h('span', 'Speaking time')),
      h('div.stat', h('b', s.wpm || '—'), h('span', 'Avg. words / min')),
      h(
        'div.stat.spark',
        h('span', `Last 30 days · ${s.last7} this week`),
        svg,
        h('div.lang-pills', ...s.languages.slice(0, 6).map((l) => h('span.badge', `${langLabel(l.language)} ${l.count}`))),
      ),
    );
  }

  function renderSkeleton() {
    el.list.replaceChildren(...Array.from({ length: 4 }, () => h('li.skeleton')));
  }

  function renderList() {
    if (!state.items.length) {
      const trash = state.scope === 'trash';
      const filtered = state.q || state.lang || state.tag || state.scope === 'fav';
      el.list.replaceChildren(
        h(
          'li.empty',
          h('h3', trash ? 'Trash is empty' : filtered ? 'No matches' : 'No transcriptions yet'),
          h('p', trash ? 'Deleted transcriptions stay here until you remove them for good.' : filtered ? 'Try a different search or filter.' : 'Head to Dictate and press Space to record your first one.'),
          !trash && !filtered ? h('a.btn.primary', { href: '#/dictate', style: { marginTop: '12px' } }, 'Start dictating') : null,
        ),
      );
    } else {
      el.list.replaceChildren(...state.items.map(renderItem));
    }
    el.more.hidden = state.items.length >= state.total;
    el.more.textContent = `Load more (${state.total - state.items.length} left)`;
    $$('[data-scope]', el.bulk).forEach((b) => (b.hidden = (b.dataset.scope === 'trash') !== (state.scope === 'trash')));
    if (state.scope === 'trash' && state.items.length) {
      el.list.prepend(
        h(
          'li',
          { style: { display: 'flex', justifyContent: 'flex-end' } },
          h('button.btn.danger.sm', { on: { click: emptyTrash } }, icon('i-trash', 14), 'Empty trash'),
        ),
      );
    }
    renderBulk();
  }

  function renderItem(t) {
    const checked = state.selected.has(t.id);
    const li = h(
      'li.item',
      {
        class: t.id === state.activeId ? 'active' : '',
        tabIndex: 0,
        dataset: { id: t.id },
        on: {
          click: (e) => {
            if (e.target.closest('input,button')) return;
            navigate(`/history/${t.id}`);
          },
          keydown: (e) => {
            if (e.key === 'Enter') navigate(`/history/${t.id}`);
          },
        },
      },
      h('input', {
        type: 'checkbox',
        checked,
        'aria-label': `Select ${t.title}`,
        on: {
          change: (e) => {
            e.target.checked ? state.selected.add(t.id) : state.selected.delete(t.id);
            renderBulk();
          },
        },
      }),
      h(
        'div',
        { style: { minWidth: 0 } },
        h('h3', t.title || 'Untitled'),
        h('p', t.text || '—'),
        h(
          'div.meta',
          h('span', { title: new Date(t.created_at).toLocaleString() }, relTime(t.created_at)),
          t.duration_ms ? h('span', fmtDuration(t.duration_ms)) : null,
          h('span', plural(t.word_count, 'word')),
          ...t.languages.slice(0, 3).map((l) => h('span.badge', langLabel(l))),
          t.source !== 'live' ? h('span.badge', t.source) : null,
          ...t.tags.slice(0, 4).map((x) => h('span.tag', `#${x}`)),
        ),
      ),
      state.scope === 'trash'
        ? null
        : h(
            'button.star',
            { class: t.is_favorite ? 'on' : '', 'aria-label': t.is_favorite ? 'Unstar' : 'Star', title: 'Star', on: { click: () => toggleFav(t) } },
            icon('i-star', 18),
          ),
    );
    scopeTheme(li, themeOf(t.languages));
    return li;
  }

  function renderBulk() {
    const n = state.selected.size;
    el.bulk.hidden = n === 0;
    el.bulkCount.textContent = `${n} selected`;
  }

  // ---------------------------------------------------------- detail editor
  async function openDetail(id) {
    state.activeId = id;
    $$('.item', el.list).forEach((x) => x.classList.toggle('active', x.dataset.id === id));
    el.detail.hidden = false;
    el.body.classList.add('with-detail');
    el.detail.replaceChildren(h('div.skeleton', { style: { height: '300px' } }));
    let t;
    try {
      t = await api.get(id);
    } catch (err) {
      el.detail.replaceChildren(h('div.empty', h('h3', 'Not found'), h('p', err.message)));
      return;
    }
    if (state.activeId !== id) return;
    renderDetail(t);
  }

  function closeDetail() {
    state.activeId = null;
    el.detail.hidden = true;
    el.body.classList.remove('with-detail');
    $$('.item.active', el.list).forEach((x) => x.classList.remove('active'));
  }

  function renderDetail(t) {
    const trashed = !!t.deleted_at;
    const theme = themeOf(t.languages);
    scopeTheme(el.detail, theme);
    applyTheme(theme);
    const insBox = h('div.detail-insights');
    const drawInsights = (ins) => {
      const cfg = getConfig();
      if (!ins) {
        insBox.replaceChildren(
          trashed || !t.text
            ? ''
            : h('button.btn.ghost', { on: { click: () => reassess(cfg?.insights?.ai) } }, icon('i-sparkle', 14), 'Assess my fluency'),
        );
        return;
      }
      insBox.replaceChildren(renderInsights(ins, { compact: true, onReassess: trashed ? null : () => reassess(cfg?.insights?.ai) }));
    };
    const reassess = async (ai) => {
      drawInsights({ ...(current.insights || { languages: [], metrics: {}, source: 'heuristic' }), status: 'pending', summary: current.insights?.summary || 'Assessing…' });
      try {
        current = await api.reassess(t.id, !!ai);
        drawInsights(current.insights);
        patchItem(current);
      } catch (err) {
        toast(err.message, { error: true });
        drawInsights(current.insights);
      }
    };
    const saveState = h('span.save-state', `Edited ${relTime(t.updated_at)}`);
    let current = t;
    const persist = async (patch) => {
      saveState.textContent = 'Saving…';
      try {
        current = await api.update(t.id, patch);
        saveState.textContent = 'Saved';
        patchItem(current);
      } catch (err) {
        saveState.textContent = 'Not saved';
        toast(err.message, { error: true });
      }
    };
    const saveText = debounce((v) => persist({ text: v }), 700);
    const saveTitle = debounce((v) => persist({ title: v }), 600);

    const title = h('input', { value: t.title, 'aria-label': 'Title', disabled: trashed, maxLength: 200, on: { input: (e) => saveTitle(e.target.value) } });
    const text = h('textarea', {
      value: t.text,
      'aria-label': 'Transcript text',
      disabled: trashed,
      spellcheck: true,
      on: {
        input: (e) => {
          saveState.textContent = 'Editing…';
          saveText(e.target.value);
        },
      },
    });
    text.addEventListener('blur', () => {
      if (text.value !== current.text) saveText.flush(text.value);
    });

    // tags
    let tags = [...t.tags];
    const tagWrap = h('div.tags-input');
    const tagInput = h('input', { placeholder: tags.length ? 'Add tag…' : 'Add tags (Enter)…', disabled: trashed, 'aria-label': 'Add tag' });
    const renderTags = () => {
      tagWrap.replaceChildren(
        ...tags.map((x) =>
          h('span.tag-chip', `#${x}`, trashed ? null : h('button', { 'aria-label': `Remove ${x}`, on: { click: () => ((tags = tags.filter((y) => y !== x)), renderTags(), persist({ tags })) } }, '×')),
        ),
        tagInput,
      );
    };
    tagInput.addEventListener('keydown', (e) => {
      if ((e.key === 'Enter' || e.key === ',') && tagInput.value.trim()) {
        e.preventDefault();
        const v = tagInput.value.trim().replace(/^#/, '').toLowerCase().replace(/\s+/g, '-');
        tagInput.value = '';
        if (!tags.includes(v)) {
          tags.push(v);
          renderTags();
          persist({ tags }).then(() => {
            tags = current.tags;
            renderTags();
            tagInput.focus();
          });
        }
      } else if (e.key === 'Backspace' && !tagInput.value && tags.length) {
        tags.pop();
        renderTags();
        persist({ tags });
      }
    });
    renderTags();

    const fav = h('button.btn.ghost.sm', { class: t.is_favorite ? 'on' : '', hidden: trashed, on: { click: async () => {
      await persist({ is_favorite: !current.is_favorite });
      fav.replaceChildren(icon('i-star', 14), current.is_favorite ? 'Starred' : 'Star');
      fav.style.color = current.is_favorite ? 'var(--accent)' : '';
    } } }, icon('i-star', 14), t.is_favorite ? 'Starred' : 'Star');
    if (t.is_favorite) fav.style.color = 'var(--accent)';

    const actions = trashed
      ? [
          h('button.btn.primary.sm', { on: { click: () => restore(t.id) } }, 'Restore'),
          h('button.btn.danger.sm', { on: { click: () => purge(t.id) } }, icon('i-trash', 14), 'Delete forever'),
        ]
      : [
          h('button.btn.ghost.sm', { on: { click: async () => (await copyText(text.value)) && toast('Copied') } }, icon('i-copy', 14), 'Copy'),
          h('button.btn.ghost.sm', { on: { click: () => speak(text.value).catch((e) => toast(e.message, { error: true })) } }, icon('i-speak', 14), 'Listen'),
          h('button.btn.ghost.sm', { on: { click: (e) => styleMenu(e.currentTarget, current, (nt) => ((text.value = nt.text), (current = nt), patchItem(nt))) } }, icon('i-sparkle', 14), 'Restyle'),
          h('button.btn.ghost.sm', { on: { click: (e) => exportMenu(e.currentTarget, t.id) } }, icon('i-download', 14), 'Export'),
          fav,
          h('button.btn.ghost.sm', { on: { click: (e) => moreMenu(e.currentTarget, current) } }, '•••'),
        ];

    el.detail.replaceChildren(
      ...[
      h('div.detail-head', title, h('button.icon-btn', { 'aria-label': 'Close', title: 'Close (Esc)', on: { click: () => navigate('/history') } }, icon('i-close', 16))),
      h(
        'div.meta',
        { style: { marginTop: '-6px' } },
        h('span', new Date(t.created_at).toLocaleString()),
        t.duration_ms ? h('span', fmtDuration(t.duration_ms)) : null,
        h('span', t.mode === 'SMART' ? 'Smart' : 'Verbatim'),
        ...t.languages.map((l) => h('span.badge', langLabel(l))),
        trashed ? h('span.badge', { style: { color: 'var(--danger)' } }, 'In trash') : null,
      ),
      h('div.row', ...actions),
      text,
      h('div.row', { style: { alignItems: 'flex-start' } }, h('div', { style: { flex: 1 } }, tagWrap), saveState),
      insBox,
      t.raw_text && t.raw_text !== t.text
        ? h('details', h('summary', { style: { cursor: 'pointer', color: 'var(--text-2)', fontSize: '13.5px' } }, 'Original transcript'), h('div.original', t.raw_text))
        : null,
      t.segments?.length > 1
        ? h(
            'div.segments',
            h('h4', `Timeline · ${t.segments.length} segments`),
            ...t.segments.map((s) =>
              h(
                'div.segment',
                h('time', fmtTs(s.startMs)),
                h('span', s.text),
                h('span', s.language ? h('span.badge', langLabel(s.language)) : null, s.provisional ? h('span.prov', ' provisional') : null),
              ),
            ),
          )
        : null,
      ].filter(Boolean),
    );
    drawInsights(t.insights);
  }
  const fmtTs = (ms = 0) => {
    const s = Math.floor(ms / 1000);
    return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
  };

  function patchItem(t) {
    const i = state.items.findIndex((x) => x.id === t.id);
    if (i < 0) return;
    state.items[i] = t;
    const old = el.list.querySelector(`[data-id="${t.id}"]`);
    old?.replaceWith(renderItem(t));
  }

  // ---------------------------------------------------------- actions
  async function toggleFav(t) {
    try {
      const u = await api.update(t.id, { is_favorite: !t.is_favorite });
      if (state.scope === 'fav' && !u.is_favorite) {
        state.items = state.items.filter((x) => x.id !== t.id);
        state.total--;
        renderList();
      } else patchItem(u);
    } catch (err) {
      toast(err.message, { error: true });
    }
  }

  async function softDelete(ids) {
    try {
      await api.bulk('delete', ids);
      removeLocal(ids);
      toast(ids.length === 1 ? 'Moved to trash' : `${ids.length} moved to trash`, {
        action: 'Undo',
        onAction: async () => {
          await api.bulk('restore', ids);
          load();
          loadStats();
        },
        duration: 6000,
      });
      loadStats();
    } catch (err) {
      toast(err.message, { error: true });
    }
  }

  async function restore(id) {
    await api.restore(id);
    removeLocal([id]);
    toast('Restored', { action: 'Open', onAction: () => ((state.scope = 'all'), syncScope(), navigate(`/history/${id}`)) });
    loadStats();
  }

  async function purge(id) {
    if (!(await confirmDialog({ title: 'Delete forever?', body: 'This transcription will be permanently removed.', confirm: 'Delete', danger: true }))) return;
    await api.remove(id, true);
    removeLocal([id]);
    toast('Deleted permanently');
  }

  async function emptyTrash() {
    if (!(await confirmDialog({ title: 'Empty trash?', body: `${plural(state.total, 'transcription')} will be permanently removed.`, confirm: 'Empty trash', danger: true }))) return;
    const r = await api.emptyTrash();
    toast(`Removed ${plural(r.purged, 'transcription')}`);
    load();
  }

  function removeLocal(ids) {
    state.items = state.items.filter((x) => !ids.includes(x.id));
    state.total -= ids.length;
    ids.forEach((id) => state.selected.delete(id));
    if (ids.includes(state.activeId)) navigate('/history');
    renderList();
  }

  function exportMenu(anchor, id) {
    openMenu(
      anchor,
      [
        ['txt', 'Plain text'],
        ['md', 'Markdown'],
        ['srt', 'Subtitles (SRT)'],
        ['vtt', 'Subtitles (WebVTT)'],
        ['json', 'JSON'],
      ].map(([f, label]) => ({ label, hint: `.${f}`, onSelect: () => download(id ? api.exportUrl(id, f) : api.exportAllUrl(f)) })),
    );
  }

  function moreMenu(anchor, t) {
    openMenu(anchor, [
      { label: 'Duplicate', onSelect: async () => navigate(`/history/${(await api.duplicate(t.id)).id}`) || load() },
      '-',
      { label: 'Move to trash', hint: 'Del', onSelect: () => softDelete([t.id]) },
    ]);
  }

  function styleMenu(anchor, t, onApplied) {
    const cfg = getConfig();
    if (!cfg?.aiConfigured) return toast('AI styles need GEMINI_API_KEY on the server.', { error: true });
    openMenu(
      anchor,
      cfg.styles.map((st) => ({
        label: st.label,
        onSelect: () => {
          let result = null;
          const preview = h('div.preview', h('span.spinner'), ' Rewriting with Gemini…');
          const apply = h('button.btn.primary', { disabled: true }, 'Replace text');
          const asNew = h('button.btn.ghost', { disabled: true }, 'Save as new');
          modal((close) => {
            apply.onclick = async () => {
              const u = await api.update(t.id, { text: result });
              onApplied(u);
              toast('Replaced — original kept under “Original transcript”');
              close();
              openDetail(t.id);
            };
            asNew.onclick = async () => {
              const n = await api.create({ title: `${t.title} · ${st.label}`, text: result, tags: t.tags, source: 'manual' });
              close();
              await load();
              navigate(`/history/${n.id}`);
            };
            return [h('h3', st.label), preview, h('div.actions', h('button.btn.ghost', { on: { click: close } }, 'Cancel'), asNew, apply)];
          });
          api
            .rewrite(t.id, st.id, false)
            .then((r) => {
              result = r.text;
              preview.textContent = r.text;
              apply.disabled = asNew.disabled = false;
            })
            .catch((err) => (preview.textContent = `Could not rewrite: ${err.message}`));
        },
      })),
    );
  }

  async function newNote() {
    const t = await api.create({ text: '', title: 'New note', source: 'manual' });
    state.scope = 'all';
    syncScope();
    await load();
    navigate(`/history/${t.id}`);
    setTimeout(() => el.detail.querySelector('textarea')?.focus(), 150);
  }

  // ---------------------------------------------------------- wiring
  function syncScope() {
    $$('#h-scope button').forEach((b) => b.setAttribute('aria-checked', String(b.dataset.value === state.scope)));
  }
  $$('#h-scope button').forEach((b) =>
    b.addEventListener('click', () => {
      state.scope = b.dataset.value;
      state.selected.clear();
      syncScope();
      navigate('/history');
      load();
    }),
  );
  syncScope();
  const onSearch = debounce(() => {
    state.q = el.search.value.trim();
    load();
  }, 220);
  el.search.addEventListener('input', onSearch);
  el.lang.addEventListener('change', () => ((state.lang = el.lang.value), load()));
  el.tag.addEventListener('change', () => ((state.tag = el.tag.value), load()));
  el.sort.addEventListener('change', () => ((state.sort = el.sort.value), load()));
  el.more.addEventListener('click', () => load({ append: true }));
  $('#h-new').addEventListener('click', () => newNote().catch((e) => toast(e.message, { error: true })));
  $('#h-export').addEventListener('click', (e) =>
    openMenu(e.currentTarget, [
      { label: 'All as JSON', hint: '.json', onSelect: () => download(api.exportAllUrl('json')) },
      { label: 'All as CSV (Excel)', hint: '.csv', onSelect: () => download(api.exportAllUrl('csv')) },
      { label: 'All as Markdown', hint: '.md', onSelect: () => download(api.exportAllUrl('md')) },
    ]),
  );
  $$('[data-bulk]', el.bulk).forEach((b) =>
    b.addEventListener('click', async () => {
      const ids = [...state.selected];
      const action = b.dataset.bulk;
      if (action === 'delete') return softDelete(ids);
      if (action === 'purge' && !(await confirmDialog({ title: `Delete ${plural(ids.length, 'transcription')} forever?`, confirm: 'Delete', danger: true }))) return;
      const r = await api.bulk(action, ids);
      state.selected.clear();
      toast(`${r.affected.length} updated`);
      load();
      loadStats();
    }),
  );
  $('#bulk-clear').addEventListener('click', () => {
    state.selected.clear();
    renderList();
  });
  document.addEventListener('vaani:saved', () => {
    state.stale = true;
  });

  function onKey(e) {
    if (e.key === '/' && !isTyping()) {
      e.preventDefault();
      el.search.focus();
    } else if (e.key === 'Escape' && state.activeId && !document.querySelector('dialog[open]')) {
      if (isTyping()) document.activeElement.blur();
      navigate('/history');
    } else if ((e.key === 'Delete' || (e.key === 'Backspace' && e.metaKey)) && !isTyping() && state.activeId && state.scope !== 'trash') {
      softDelete([state.activeId]);
    } else if ((e.key === 'j' || e.key === 'k') && !isTyping() && state.items.length) {
      const i = state.items.findIndex((x) => x.id === state.activeId);
      const n = Math.max(0, Math.min(state.items.length - 1, i + (e.key === 'j' ? 1 : -1)));
      navigate(`/history/${state.items[n].id}`);
    }
  }

  let loadedOnce = false;
  return {
    async activate(param) {
      document.addEventListener('keydown', onKey);
      if (!loadedOnce || state.stale) {
        loadedOnce = true;
        state.stale = false;
        await Promise.all([load(), loadStats()]);
      }
      if (param) openDetail(param);
      else closeDetail();
    },
    deactivate() {
      document.removeEventListener('keydown', onKey);
    },
    refresh() {
      load();
      loadStats();
    },
  };
}
