import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startStack } from '../helpers/harness.js';

let s;
before(async () => (s = await startStack()));
after(async () => s.close());

const create = (cookie, body) => s.api(cookie, 'POST', '/api/transcriptions', body);

describe('workspace session', () => {
  test('GET /api/session issues a signed httpOnly workspace cookie', async () => {
    const res = await fetch(`${s.baseUrl}/api/session`);
    const set = res.headers.get('set-cookie');
    assert.match(set, /^vaani_ws=/);
    assert.match(set, /HttpOnly/i);
    assert.match(set, /SameSite=Lax/i);
    const body = await res.json();
    assert.match(body.workspaceId, /^[0-9a-f-]{36}$/);
  });

  test('cookie is reused on subsequent requests', async () => {
    const cookie = await s.workspace();
    const a = await s.api(cookie, 'GET', '/api/session');
    const b = await s.api(cookie, 'GET', '/api/session');
    assert.equal(a.body.workspaceId, b.body.workspaceId);
    assert.equal(a.headers.get('set-cookie'), null);
  });

  test('tampered cookie is replaced with a fresh workspace', async () => {
    const r = await s.api('vaani_ws=11111111-1111-4111-8111-111111111111.bad', 'GET', '/api/session');
    assert.notEqual(r.body.workspaceId, '11111111-1111-4111-8111-111111111111');
    assert.ok(r.headers.get('set-cookie'));
  });

  test('POST /api/session switches to another workspace key (device sync)', async () => {
    const a = await s.workspace();
    const idA = (await s.api(a, 'GET', '/api/session')).body.workspaceId;
    await create(a, { text: 'synced across devices' });
    const b = await s.workspace();
    const sw = await s.api(b, 'POST', '/api/session', { workspaceId: idA });
    assert.equal(sw.status, 200);
    const newCookie = sw.headers.get('set-cookie').split(';')[0];
    const list = await s.api(newCookie, 'GET', '/api/transcriptions');
    assert.equal(list.body.items[0].text, 'synced across devices');
  });

  test('POST /api/session rejects a non-uuid key', async () => {
    const r = await s.api(await s.workspace(), 'POST', '/api/session', { workspaceId: 'nope' });
    assert.equal(r.status, 400);
  });
});

describe('create', () => {
  test('creates a manual transcription (201 + Location)', async () => {
    const cookie = await s.workspace();
    const r = await create(cookie, { text: 'hello  world ' });
    assert.equal(r.status, 201);
    assert.equal(r.headers.get('location'), `/api/transcriptions/${r.body.id}`);
    assert.equal(r.body.text, 'hello world');
    assert.equal(r.body.source, 'manual');
    assert.equal(r.body.word_count, 2);
  });

  test('auto-detects languages for code-mixed text', async () => {
    const r = await create(await s.workspace(), { text: 'आज की meeting cancel है' });
    assert.deepEqual(r.body.languages.sort(), ['en', 'hi']);
  });

  test('derives a title when none is given and truncates long ones', async () => {
    const long = 'word '.repeat(40);
    const r = await create(await s.workspace(), { text: long });
    assert.ok(r.body.title.endsWith('…'));
    assert.ok(r.body.title.length <= 61);
  });

  test('normalises and dedupes tags', async () => {
    const r = await create(await s.workspace(), { text: 'x', tags: ['#Work', 'work', ' Daily Standup ', ''] });
    assert.deepEqual(r.body.tags, ['work', 'daily-standup']);
  });

  test('accepts segments and duration', async () => {
    const r = await create(await s.workspace(), {
      text: 'a b',
      segments: [{ text: 'a', startMs: 0, endMs: 500 }, { text: 'b', startMs: 500, endMs: 900 }],
      duration_ms: 900,
      source: 'import',
    });
    assert.equal(r.body.segments.length, 2);
    assert.equal(r.body.duration_ms, 900);
    assert.equal(r.body.source, 'import');
  });

  const invalid = [
    ['missing text', {}],
    ['text not string', { text: 5 }],
    ['unknown field', { text: 'x', owner_id: 'hack' }],
    ['bad mode', { text: 'x', mode: 'LOUD' }],
    ['bad source', { text: 'x', source: 'web' }],
    ['negative duration', { text: 'x', duration_ms: -1 }],
    ['title too long', { text: 'x', title: 'a'.repeat(201) }],
    ['too many tags', { text: 'x', tags: Array(21).fill('t') }],
  ];
  for (const [name, body] of invalid) {
    test(`rejects ${name} with 400 and details`, async () => {
      const r = await create(await s.workspace(), body);
      assert.equal(r.status, 400);
      assert.equal(r.body.error.code, 'bad_request');
      assert.ok(Array.isArray(r.body.error.details));
    });
  }

  test('rejects malformed JSON body', async () => {
    const r = await s.api(await s.workspace(), 'POST', '/api/transcriptions', '{"text": ');
    assert.equal(r.status, 400);
    assert.equal(r.body.error.code, 'bad_json');
  });

  test('rejects oversized text', async () => {
    const st = await startStack({ MAX_TEXT_CHARS: '100' });
    try {
      const r = await st.api(await st.workspace(), 'POST', '/api/transcriptions', { text: 'x'.repeat(101) });
      assert.equal(r.status, 400);
    } finally {
      await st.close();
    }
  });
});

describe('read, update, delete', () => {
  test('GET by id returns the row', async () => {
    const cookie = await s.workspace();
    const c = await create(cookie, { text: 'read me' });
    const r = await s.api(cookie, 'GET', `/api/transcriptions/${c.body.id}`);
    assert.equal(r.status, 200);
    assert.equal(r.body.text, 'read me');
  });

  test('GET unknown id → 404', async () => {
    const r = await s.api(await s.workspace(), 'GET', '/api/transcriptions/00000000-0000-4000-8000-000000000000');
    assert.equal(r.status, 404);
  });

  test('GET malformed id → 404 (not 500)', async () => {
    const r = await s.api(await s.workspace(), 'GET', '/api/transcriptions/not-a-uuid');
    assert.equal(r.status, 404);
  });

  test('PATCH updates text, recomputes word count & languages, keeps raw_text', async () => {
    const cookie = await s.workspace();
    const c = await create(cookie, { text: 'original english text' });
    const r = await s.api(cookie, 'PATCH', `/api/transcriptions/${c.body.id}`, { text: 'नया हिंदी टेक्स्ट यहाँ' });
    assert.equal(r.status, 200);
    assert.equal(r.body.word_count, 4);
    assert.deepEqual(r.body.languages, ['hi']);
    assert.equal(r.body.raw_text, 'original english text');
    assert.ok(new Date(r.body.updated_at) >= new Date(c.body.updated_at));
  });

  test('raw_text keeps the very first version across multiple edits', async () => {
    const cookie = await s.workspace();
    const c = await create(cookie, { text: 'v1' });
    await s.api(cookie, 'PATCH', `/api/transcriptions/${c.body.id}`, { text: 'v2' });
    const r = await s.api(cookie, 'PATCH', `/api/transcriptions/${c.body.id}`, { text: 'v3' });
    assert.equal(r.body.raw_text, 'v1');
  });

  test('PATCH title, tags and favorite', async () => {
    const cookie = await s.workspace();
    const c = await create(cookie, { text: 'x' });
    const r = await s.api(cookie, 'PATCH', `/api/transcriptions/${c.body.id}`, { title: 'New', tags: ['A'], is_favorite: true });
    assert.equal(r.body.title, 'New');
    assert.deepEqual(r.body.tags, ['a']);
    assert.equal(r.body.is_favorite, true);
  });

  test('PATCH with empty body → 400', async () => {
    const cookie = await s.workspace();
    const c = await create(cookie, { text: 'x' });
    const r = await s.api(cookie, 'PATCH', `/api/transcriptions/${c.body.id}`, {});
    assert.equal(r.status, 400);
  });

  test('PATCH rejects immutable fields', async () => {
    const cookie = await s.workspace();
    const c = await create(cookie, { text: 'x' });
    const r = await s.api(cookie, 'PATCH', `/api/transcriptions/${c.body.id}`, { created_at: '2000-01-01' });
    assert.equal(r.status, 400);
  });

  test('DELETE soft-deletes (moves to trash) and hides from list', async () => {
    const cookie = await s.workspace();
    const c = await create(cookie, { text: 'trash me' });
    const d = await s.api(cookie, 'DELETE', `/api/transcriptions/${c.body.id}`);
    assert.deepEqual(d.body, { id: c.body.id, deleted: true, permanent: false });
    assert.equal((await s.api(cookie, 'GET', '/api/transcriptions')).body.total, 0);
    const trash = await s.api(cookie, 'GET', '/api/transcriptions?trashed=true');
    assert.equal(trash.body.total, 1);
  });

  test('deleted rows cannot be edited', async () => {
    const cookie = await s.workspace();
    const c = await create(cookie, { text: 'x' });
    await s.api(cookie, 'DELETE', `/api/transcriptions/${c.body.id}`);
    const r = await s.api(cookie, 'PATCH', `/api/transcriptions/${c.body.id}`, { title: 'y' });
    assert.equal(r.status, 404);
  });

  test('restore brings a row back from trash (undo)', async () => {
    const cookie = await s.workspace();
    const c = await create(cookie, { text: 'undo me' });
    await s.api(cookie, 'DELETE', `/api/transcriptions/${c.body.id}`);
    const r = await s.api(cookie, 'POST', `/api/transcriptions/${c.body.id}/restore`);
    assert.equal(r.status, 200);
    assert.equal(r.body.deleted_at, null);
    assert.equal((await s.api(cookie, 'GET', '/api/transcriptions')).body.total, 1);
  });

  test('restore of a non-deleted row → 404', async () => {
    const cookie = await s.workspace();
    const c = await create(cookie, { text: 'x' });
    assert.equal((await s.api(cookie, 'POST', `/api/transcriptions/${c.body.id}/restore`)).status, 404);
  });

  test('DELETE ?permanent=true removes the row entirely', async () => {
    const cookie = await s.workspace();
    const c = await create(cookie, { text: 'gone' });
    await s.api(cookie, 'DELETE', `/api/transcriptions/${c.body.id}?permanent=true`);
    assert.equal((await s.api(cookie, 'GET', `/api/transcriptions/${c.body.id}`)).status, 404);
  });

  test('DELETE twice → 404 the second time', async () => {
    const cookie = await s.workspace();
    const c = await create(cookie, { text: 'x' });
    await s.api(cookie, 'DELETE', `/api/transcriptions/${c.body.id}`);
    assert.equal((await s.api(cookie, 'DELETE', `/api/transcriptions/${c.body.id}`)).status, 404);
  });

  test('empty trash purges only trashed rows', async () => {
    const cookie = await s.workspace();
    const a = await create(cookie, { text: 'keep' });
    const b = await create(cookie, { text: 'bin' });
    await s.api(cookie, 'DELETE', `/api/transcriptions/${b.body.id}`);
    const r = await s.api(cookie, 'DELETE', '/api/trash');
    assert.equal(r.body.purged, 1);
    assert.equal((await s.api(cookie, 'GET', `/api/transcriptions/${a.body.id}`)).status, 200);
  });

  test('duplicate creates an independent copy', async () => {
    const cookie = await s.workspace();
    const c = await create(cookie, { text: 'dup', tags: ['x'] });
    const d = await s.api(cookie, 'POST', `/api/transcriptions/${c.body.id}/duplicate`);
    assert.equal(d.status, 201);
    assert.notEqual(d.body.id, c.body.id);
    assert.equal(d.body.title, `${c.body.title} (copy)`);
    assert.deepEqual(d.body.tags, ['x']);
  });
});

describe('workspace isolation', () => {
  test('another workspace cannot read, edit or delete my rows', async () => {
    const mine = await s.workspace();
    const theirs = await s.workspace();
    const c = await create(mine, { text: 'private' });
    const id = c.body.id;
    assert.equal((await s.api(theirs, 'GET', `/api/transcriptions/${id}`)).status, 404);
    assert.equal((await s.api(theirs, 'PATCH', `/api/transcriptions/${id}`, { text: 'pwn' })).status, 404);
    assert.equal((await s.api(theirs, 'DELETE', `/api/transcriptions/${id}`)).status, 404);
    assert.equal((await s.api(theirs, 'GET', '/api/transcriptions')).body.total, 0);
    assert.equal((await s.api(mine, 'GET', `/api/transcriptions/${id}`)).body.text, 'private');
  });

  test('bulk actions ignore ids from other workspaces', async () => {
    const mine = await s.workspace();
    const theirs = await s.workspace();
    const c = await create(mine, { text: 'mine' });
    const r = await s.api(theirs, 'POST', '/api/transcriptions/bulk', { action: 'purge', ids: [c.body.id] });
    assert.deepEqual(r.body.affected, []);
  });
});

describe('list: search, filter, sort, paginate', () => {
  let cookie;
  before(async () => {
    cookie = await s.workspace();
    await create(cookie, { text: 'Kal ki meeting postpone karo', tags: ['work'] });
    await create(cookie, { text: 'गणित का होमवर्क पूरा करना है', tags: ['school'], is_favorite: true });
    await create(cookie, { text: 'Buy milk and eggs 100% fresh', tags: ['home', 'shopping'] });
    await create(cookie, { text: 'Quarterly roadmap review with the team', title: 'Roadmap', source: 'import', duration_ms: 90000 });
    await create(cookie, { text: 'under_score literal text', tags: ['misc'] });
  });

  test('returns all with total, limit and offset', async () => {
    const r = await s.api(cookie, 'GET', '/api/transcriptions');
    assert.equal(r.body.total, 5);
    assert.equal(r.body.limit, 20);
    assert.equal(r.body.offset, 0);
  });

  test('newest first by default', async () => {
    const r = await s.api(cookie, 'GET', '/api/transcriptions');
    assert.match(r.body.items[0].text, /under_score/);
  });

  test('search is case-insensitive substring', async () => {
    const r = await s.api(cookie, 'GET', '/api/transcriptions?q=MEETING');
    assert.equal(r.body.total, 1);
  });

  test('search works in Devanagari', async () => {
    const r = await s.api(cookie, 'GET', `/api/transcriptions?q=${encodeURIComponent('होमवर्क')}`);
    assert.equal(r.body.total, 1);
  });

  test('search matches title', async () => {
    const r = await s.api(cookie, 'GET', '/api/transcriptions?q=roadmap');
    assert.equal(r.body.total, 1);
  });

  test('search matches #tag', async () => {
    const r = await s.api(cookie, 'GET', `/api/transcriptions?q=${encodeURIComponent('#shopping')}`);
    assert.equal(r.body.total, 1);
  });

  test('LIKE wildcards in search are escaped', async () => {
    assert.equal((await s.api(cookie, 'GET', '/api/transcriptions?q=%25')).body.total, 1); // literal %
    assert.equal((await s.api(cookie, 'GET', '/api/transcriptions?q=_')).body.total, 1); // literal _
  });

  test('filter by tag', async () => {
    const r = await s.api(cookie, 'GET', '/api/transcriptions?tag=work');
    assert.equal(r.body.total, 1);
  });

  test('filter by language', async () => {
    const r = await s.api(cookie, 'GET', '/api/transcriptions?lang=hi');
    assert.equal(r.body.total, 1);
  });

  test('filter by favourite', async () => {
    assert.equal((await s.api(cookie, 'GET', '/api/transcriptions?favorite=true')).body.total, 1);
    assert.equal((await s.api(cookie, 'GET', '/api/transcriptions?favorite=false')).body.total, 4);
  });

  test('filter by source', async () => {
    assert.equal((await s.api(cookie, 'GET', '/api/transcriptions?source=import')).body.total, 1);
  });

  test('filter by date range', async () => {
    const future = new Date(Date.now() + 86400000).toISOString();
    assert.equal((await s.api(cookie, 'GET', `/api/transcriptions?from=${future}`)).body.total, 0);
    assert.equal((await s.api(cookie, 'GET', `/api/transcriptions?to=${future}`)).body.total, 5);
  });

  test('sort by duration desc', async () => {
    const r = await s.api(cookie, 'GET', '/api/transcriptions?sort=duration&order=desc');
    assert.equal(r.body.items[0].title, 'Roadmap');
  });

  test('sort by title asc', async () => {
    const r = await s.api(cookie, 'GET', '/api/transcriptions?sort=title&order=asc');
    const titles = r.body.items.map((x) => x.title.toLowerCase());
    assert.deepEqual(titles, [...titles].sort());
  });

  test('sort by words asc', async () => {
    const r = await s.api(cookie, 'GET', '/api/transcriptions?sort=words&order=asc');
    const w = r.body.items.map((x) => x.word_count);
    assert.deepEqual(w, [...w].sort((a, b) => a - b));
  });

  test('pagination with limit & offset is stable and complete', async () => {
    const seen = new Set();
    for (let off = 0; off < 5; off += 2) {
      const r = await s.api(cookie, 'GET', `/api/transcriptions?limit=2&offset=${off}`);
      r.body.items.forEach((x) => seen.add(x.id));
      assert.equal(r.body.total, 5);
    }
    assert.equal(seen.size, 5);
  });

  test('offset past the end returns empty items but correct total', async () => {
    const r = await s.api(cookie, 'GET', '/api/transcriptions?offset=50');
    assert.equal(r.body.items.length, 0);
    assert.equal(r.body.total, 5);
  });

  const badQueries = ['limit=0', 'limit=101', 'offset=-1', 'sort=owner_id', 'order=sideways', 'favorite=maybe', 'from=yesterday', 'source=x'];
  for (const q of badQueries) {
    test(`rejects invalid query ${q}`, async () => {
      assert.equal((await s.api(cookie, 'GET', `/api/transcriptions?${q}`)).status, 400);
    });
  }

  test('SQL injection attempt in search is harmless', async () => {
    const r = await s.api(cookie, 'GET', `/api/transcriptions?q=${encodeURIComponent("'; DROP TABLE transcriptions; --")}`);
    assert.equal(r.status, 200);
    assert.equal(r.body.total, 0);
    assert.equal((await s.api(cookie, 'GET', '/api/transcriptions')).body.total, 5);
  });
});

describe('bulk actions', () => {
  test('bulk delete, restore, favorite, purge', async () => {
    const cookie = await s.workspace();
    const ids = [];
    for (let i = 0; i < 3; i++) ids.push((await create(cookie, { text: `bulk ${i}` })).body.id);
    let r = await s.api(cookie, 'POST', '/api/transcriptions/bulk', { action: 'favorite', ids });
    assert.equal(r.body.affected.length, 3);
    assert.equal((await s.api(cookie, 'GET', '/api/transcriptions?favorite=true')).body.total, 3);
    r = await s.api(cookie, 'POST', '/api/transcriptions/bulk', { action: 'delete', ids: ids.slice(0, 2) });
    assert.equal(r.body.affected.length, 2);
    r = await s.api(cookie, 'POST', '/api/transcriptions/bulk', { action: 'restore', ids: [ids[0]] });
    assert.deepEqual(r.body.affected, [ids[0]]);
    r = await s.api(cookie, 'POST', '/api/transcriptions/bulk', { action: 'purge', ids });
    assert.equal(r.body.affected.length, 3);
    assert.equal((await s.api(cookie, 'GET', '/api/transcriptions')).body.total, 0);
  });

  test('bulk validates action and ids', async () => {
    const cookie = await s.workspace();
    assert.equal((await s.api(cookie, 'POST', '/api/transcriptions/bulk', { action: 'nuke', ids: [] })).status, 400);
    assert.equal((await s.api(cookie, 'POST', '/api/transcriptions/bulk', { action: 'delete', ids: ['x'] })).status, 400);
  });
});

describe('export', () => {
  let cookie;
  let id;
  before(async () => {
    cookie = await s.workspace();
    id = (
      await create(cookie, {
        title: 'Standup / notes',
        text: 'First point. दूसरा point.',
        segments: [{ text: 'First point.', startMs: 0, endMs: 1200 }, { text: 'दूसरा point.', startMs: 1200, endMs: 2500 }],
        tags: ['work'],
      })
    ).body.id;
    await create(cookie, { text: '=HYPERLINK("http://evil")' });
  });

  test('txt', async () => {
    const r = await s.api(cookie, 'GET', `/api/transcriptions/${id}/export?format=txt`);
    assert.equal(r.text, 'First point. दूसरा point.\n');
    assert.match(r.headers.get('content-disposition'), /attachment; filename=/);
    assert.match(r.headers.get('content-disposition'), /Standup-notes\.txt/);
  });

  test('srt uses segment timings', async () => {
    const r = await s.api(cookie, 'GET', `/api/transcriptions/${id}/export?format=srt`);
    assert.match(r.text, /^1\n00:00:00,000 --> 00:00:01,200\nFirst point\.\n\n2\n00:00:01,200 --> 00:00:02,500\nदूसरा point\.\n/);
  });

  test('vtt', async () => {
    const r = await s.api(cookie, 'GET', `/api/transcriptions/${id}/export?format=vtt`);
    assert.ok(r.text.startsWith('WEBVTT\n\n00:00:00.000 --> 00:00:01.200'));
    assert.match(r.headers.get('content-type'), /text\/vtt/);
  });

  test('md includes title, metadata and tags', async () => {
    const r = await s.api(cookie, 'GET', `/api/transcriptions/${id}/export?format=md`);
    assert.match(r.text, /^# Standup \/ notes/);
    assert.match(r.text, /#work/);
  });

  test('json', async () => {
    const r = await s.api(cookie, 'GET', `/api/transcriptions/${id}/export?format=json`);
    assert.equal(r.body.id, id);
  });

  test('unknown format → 400', async () => {
    assert.equal((await s.api(cookie, 'GET', `/api/transcriptions/${id}/export?format=docx`)).status, 400);
  });

  test('export all as CSV is BOM-prefixed and neutralises formula injection', async () => {
    const raw = Buffer.from(await (await fetch(`${s.baseUrl}/api/transcriptions/export?format=csv`, { headers: { cookie } })).arrayBuffer());
    assert.deepEqual([...raw.subarray(0, 3)], [0xef, 0xbb, 0xbf], 'UTF-8 BOM for Excel');
    const r = await s.api(cookie, 'GET', '/api/transcriptions/export?format=csv');
    assert.ok(r.text.replace(/^\uFEFF/, '').startsWith('id,title,text'));
    assert.match(r.text, /"'=HYPERLINK\(""http:\/\/evil""\)"/);
  });

  test('export all as JSON lists every live row', async () => {
    const r = await s.api(cookie, 'GET', '/api/transcriptions/export?format=json');
    assert.equal(r.body.items.length, 2);
  });

  test('export all as Markdown', async () => {
    const r = await s.api(cookie, 'GET', '/api/transcriptions/export?format=md');
    assert.match(r.text, /\n---\n/);
  });
});

describe('stats', () => {
  test('aggregates counts, words, duration, languages, tags and daily activity', async () => {
    const cookie = await s.workspace();
    await create(cookie, { text: 'one two three', duration_ms: 60000, tags: ['a'] });
    await create(cookie, { text: 'चार पांच', duration_ms: 60000, tags: ['a', 'b'], is_favorite: true });
    const r = await s.api(cookie, 'GET', '/api/stats');
    assert.equal(r.body.count, 2);
    assert.equal(r.body.words, 5);
    assert.equal(r.body.duration_ms, 120000);
    assert.equal(r.body.wpm, 3);
    assert.equal(r.body.favorites, 1);
    assert.equal(r.body.last7, 2);
    assert.deepEqual(r.body.languages.map((l) => l.language).sort(), ['en', 'hi']);
    assert.deepEqual(r.body.tags[0], { tag: 'a', count: 2 });
    assert.equal(r.body.daily.length, 1);
  });

  test('empty workspace has zeroed stats', async () => {
    const r = await s.api(await s.workspace(), 'GET', '/api/stats');
    assert.equal(r.body.count, 0);
    assert.equal(r.body.wpm, 0);
  });

  test('trashed rows are excluded from stats', async () => {
    const cookie = await s.workspace();
    const c = await create(cookie, { text: 'x y' });
    await s.api(cookie, 'DELETE', `/api/transcriptions/${c.body.id}`);
    assert.equal((await s.api(cookie, 'GET', '/api/stats')).body.count, 0);
  });
});
