import express from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { badRequest, HttpError, notFound } from '../lib/errors.js';
import { toCsv, toMarkdown, toSrt, toVtt } from '../lib/text.js';
import { isUuid, setOwnerCookie } from '../identity.js';
import { STYLES } from '../services/gemini-text.js';

const uuid = z.string().uuid();
const LANGS = [
  ['', 'Auto-detect (code-switching)'],
  ['en-IN', 'English (India)'],
  ['hi-IN', 'Hindi'],
  ['en-US', 'English (US)'],
  ['en-GB', 'English (UK)'],
  ['mr-IN', 'Marathi'],
  ['bn-IN', 'Bengali'],
  ['ta-IN', 'Tamil'],
  ['te-IN', 'Telugu'],
  ['gu-IN', 'Gujarati'],
  ['kn-IN', 'Kannada'],
  ['ml-IN', 'Malayalam'],
  ['pa-IN', 'Punjabi'],
  ['ur-IN', 'Urdu'],
  ['es-US', 'Spanish'],
  ['fr-FR', 'French'],
  ['de-DE', 'German'],
  ['ja-JP', 'Japanese'],
  ['ko-KR', 'Korean'],
  ['cmn-Hans-CN', 'Mandarin'],
  ['ar-EG', 'Arabic'],
  ['ru-RU', 'Russian'],
  ['pt-BR', 'Portuguese (BR)'],
];

const Segment = z.object({
  id: z.string().max(64).optional(),
  text: z.string().max(20000),
  startMs: z.number().nonnegative().optional(),
  endMs: z.number().nonnegative().optional(),
  language: z.string().max(16).nullable().optional(),
  provisional: z.boolean().optional(),
});

const CreateSchema = (max) =>
  z
    .object({
      title: z.string().max(200).optional(),
      text: z.string().max(max),
      segments: z.array(Segment).max(5000).optional(),
      languages: z.array(z.string().max(16)).max(10).optional(),
      mode: z.enum(['VERBATIM', 'SMART']).optional(),
      source: z.enum(['live', 'manual', 'import']).optional(),
      duration_ms: z.number().int().nonnegative().max(24 * 3600 * 1000).optional(),
      tags: z.array(z.string().max(40)).max(20).optional(),
      is_favorite: z.boolean().optional(),
    })
    .strict();

const PatchSchema = (max) =>
  z
    .object({
      title: z.string().max(200).optional(),
      text: z.string().max(max).optional(),
      tags: z.array(z.string().max(40)).max(20).optional(),
      is_favorite: z.boolean().optional(),
    })
    .strict()
    .refine((v) => Object.keys(v).length > 0, 'Provide at least one field to update');

const boolStr = z.enum(['true', 'false']).transform((v) => v === 'true');
const ListQuery = z.object({
  q: z.string().trim().max(200).optional(),
  tag: z.string().trim().max(40).optional(),
  lang: z.string().trim().max(16).optional(),
  favorite: boolStr.optional(),
  trashed: boolStr.optional(),
  source: z.enum(['live', 'manual', 'import']).optional(),
  from: z.string().max(40).refine((v) => !Number.isNaN(Date.parse(v)), 'invalid date').optional(),
  to: z.string().max(40).refine((v) => !Number.isNaN(Date.parse(v)), 'invalid date').optional(),
  sort: z.enum(['created_at', 'updated_at', 'duration', 'words', 'title']).optional(),
  order: z.enum(['asc', 'desc']).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
  offset: z.coerce.number().int().min(0).max(1_000_000).optional(),
});

function parse(schema, data) {
  const r = schema.safeParse(data);
  if (!r.success) {
    throw badRequest(
      r.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; '),
      r.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
    );
  }
  return r.data;
}

const idParam = (req) => {
  if (!isUuid(req.params.id) && !uuid.safeParse(req.params.id).success) throw notFound('Transcription not found');
  return req.params.id;
};

const avg = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0);

const safeName = (s) => (s || 'transcription').replace(/[^\p{L}\p{N}\- _]/gu, '').trim().slice(0, 60).replace(/\s+/g, '-') || 'transcription';

function attachment(res, name, ext, type, body) {
  const fname = `${safeName(name)}.${ext}`;
  res.setHeader('Content-Type', `${type}; charset=utf-8`);
  res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(fname).replace(/%20/g, '_')}"; filename*=UTF-8''${encodeURIComponent(fname)}`);
  res.send(body);
}

export function apiRouter({ config, repos, ai, tts, pool, realtime, insights }) {
  const r = express.Router();
  const max = config.limits.maxTextChars;
  const aiLimiter = rateLimit({
    windowMs: 60_000,
    limit: config.limits.aiPerMinute,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    keyGenerator: (req) => req.ownerId,
    message: { error: { code: 'rate_limited', message: 'Too many AI requests, slow down.' } },
  });

  // ---- session / config
  r.get('/session', (req, res) => {
    res.json({ workspaceId: req.ownerId });
  });

  r.post('/session', (req, res) => {
    const { workspaceId } = parse(z.object({ workspaceId: z.string().uuid() }).strict(), req.body);
    const id = workspaceId.toLowerCase();
    setOwnerCookie(res, id, config);
    res.json({ workspaceId: id });
  });

  r.get('/config', (req, res) => {
    res.json({
      liveModel: config.gemini.liveModel,
      textModel: config.gemini.textModel,
      sttConfigured: !!config.gemini.apiKey,
      aiConfigured: ai.enabled,
      languages: LANGS.map(([code, label]) => ({ code, label })),
      styles: Object.entries(STYLES).map(([id, s]) => ({ id, label: s.label })),
      tts: { providers: tts.providers() },
      insights: { enabled: config.insights.enabled, ai: insights.aiEnabled, model: config.insights.model },
      limits: { maxSessionMs: config.realtime.maxSessionMs, maxTextChars: max },
      wsPath: '/ws/transcribe',
    });
  });

  // ---- transcriptions
  r.get('/transcriptions', async (req, res) => {
    const q = parse(ListQuery, req.query);
    res.json(await repos.transcriptions.list(req.ownerId, q));
  });

  r.post('/transcriptions', async (req, res) => {
    const body = parse(CreateSchema(max), req.body);
    const row = await repos.transcriptions.create(req.ownerId, { source: 'manual', ...body });
    res.status(201).location(`/api/transcriptions/${row.id}`).json(row);
  });

  r.get('/transcriptions/export', async (req, res) => {
    const { format = 'json' } = parse(z.object({ format: z.enum(['json', 'csv', 'md']).optional() }), req.query);
    const rows = await repos.transcriptions.all(req.ownerId);
    const stamp = new Date().toISOString().slice(0, 10);
    if (format === 'csv') return attachment(res, `vaani-export-${stamp}`, 'csv', 'text/csv', toCsv(rows));
    if (format === 'md') return attachment(res, `vaani-export-${stamp}`, 'md', 'text/markdown', rows.map(toMarkdown).join('\n---\n\n'));
    return attachment(res, `vaani-export-${stamp}`, 'json', 'application/json', JSON.stringify({ exportedAt: new Date().toISOString(), items: rows }, null, 2));
  });

  r.post('/transcriptions/bulk', async (req, res) => {
    const { action, ids } = parse(
      z.object({ action: z.enum(['delete', 'restore', 'purge', 'favorite', 'unfavorite']), ids: z.array(z.string().uuid()).min(1).max(500) }).strict(),
      req.body,
    );
    let affected = [];
    if (action === 'delete') affected = await repos.transcriptions.softDelete(req.ownerId, ids);
    else if (action === 'purge') affected = await repos.transcriptions.purge(req.ownerId, ids);
    else if (action === 'restore') {
      for (const id of ids) if (await repos.transcriptions.restore(req.ownerId, id)) affected.push(id);
    } else {
      for (const id of ids) if (await repos.transcriptions.update(req.ownerId, id, { is_favorite: action === 'favorite' })) affected.push(id);
    }
    res.json({ action, affected });
  });

  r.delete('/trash', async (req, res) => {
    res.json({ purged: await repos.transcriptions.emptyTrash(req.ownerId) });
  });

  r.get('/transcriptions/:id', async (req, res) => {
    const row = await repos.transcriptions.get(req.ownerId, idParam(req), { includeDeleted: true });
    if (!row) throw notFound('Transcription not found');
    res.json(row);
  });

  r.patch('/transcriptions/:id', async (req, res) => {
    const id = idParam(req);
    const body = parse(PatchSchema(max), req.body);
    const row = await repos.transcriptions.update(req.ownerId, id, body);
    if (!row) throw notFound('Transcription not found');
    res.json(row);
  });

  r.delete('/transcriptions/:id', async (req, res) => {
    const id = idParam(req);
    const permanent = req.query.permanent === 'true';
    const done = permanent ? await repos.transcriptions.purge(req.ownerId, [id]) : await repos.transcriptions.softDelete(req.ownerId, [id]);
    if (!done.length) throw notFound('Transcription not found');
    res.status(200).json({ id, deleted: true, permanent });
  });

  r.post('/transcriptions/:id/restore', async (req, res) => {
    const row = await repos.transcriptions.restore(req.ownerId, idParam(req));
    if (!row) throw notFound('Transcription not found in trash');
    res.json(row);
  });

  r.post('/transcriptions/:id/duplicate', async (req, res) => {
    const src = await repos.transcriptions.get(req.ownerId, idParam(req));
    if (!src) throw notFound('Transcription not found');
    const { id: _i, owner_id: _o, created_at: _c, updated_at: _u, deleted_at: _d, word_count: _w, ...rest } = src;
    const row = await repos.transcriptions.create(req.ownerId, { ...rest, title: `${src.title} (copy)` });
    res.status(201).json(row);
  });

  r.get('/transcriptions/:id/export', async (req, res) => {
    const { format = 'txt' } = parse(z.object({ format: z.enum(['txt', 'md', 'srt', 'vtt', 'json']).optional() }), req.query);
    const row = await repos.transcriptions.get(req.ownerId, idParam(req));
    if (!row) throw notFound('Transcription not found');
    const map = {
      txt: ['text/plain', row.text + '\n'],
      md: ['text/markdown', toMarkdown(row)],
      srt: ['application/x-subrip', toSrt(row)],
      vtt: ['text/vtt', toVtt(row)],
      json: ['application/json', JSON.stringify(row, null, 2)],
    };
    attachment(res, row.title, format, ...map[format]);
  });

  r.post('/transcriptions/:id/rewrite', aiLimiter, async (req, res) => {
    const id = idParam(req);
    const { style, instructions, save } = parse(
      z.object({ style: z.string().max(40), instructions: z.string().max(1000).optional(), save: z.boolean().optional() }).strict(),
      req.body,
    );
    const row = await repos.transcriptions.get(req.ownerId, id);
    if (!row) throw notFound('Transcription not found');
    if (!row.text.trim()) throw badRequest('Transcription is empty');
    const text = await ai.rewrite(row.text, style, { instructions });
    if (save) {
      const updated = await repos.transcriptions.update(req.ownerId, id, { text });
      return res.json({ style, text, transcription: updated });
    }
    res.json({ style, text });
  });

  // (Re)assess fluency for a stored transcription. Audio is not stored, so Gemini judges the text.
  r.post('/transcriptions/:id/insights', aiLimiter, async (req, res) => {
    const id = idParam(req);
    const { ai: useAi = true } = parse(z.object({ ai: z.boolean().optional() }).strict(), req.body ?? {});
    const row = await repos.transcriptions.get(req.ownerId, id);
    if (!row) throw notFound('Transcription not found');
    if (!row.text.trim()) throw badRequest('Transcription is empty');
    // After manual edits the segments no longer match the text.
    const input = { text: row.text, segments: row.raw_text ? undefined : row.segments, durationMs: row.duration_ms };
    let result;
    if (useAi && insights.aiEnabled) {
      try {
        result = await insights.assess(input);
      } catch (err) {
        result = { ...insights.heuristic(input), status: 'ready', error: 'AI assessment unavailable; showing the estimate.' };
        if (err.status === 429) result.error = 'Gemini is rate limited — showing the estimate.';
      }
    } else result = insights.heuristic(input);
    const updated = await repos.transcriptions.setInsights(req.ownerId, id, result);
    res.json(updated);
  });

  // Speaker profile: fluency per language across sessions.
  r.get('/profile', async (req, res) => {
    const rows = await repos.transcriptions.insightsHistory(req.ownerId, 200);
    const langs = new Map();
    let wpmSum = 0;
    let wpmN = 0;
    let fillerSum = 0;
    let switches = 0;
    for (const row of rows) {
      const ins = row.insights;
      if (ins.metrics?.wpm) {
        wpmSum += ins.metrics.wpm;
        wpmN++;
      }
      fillerSum += ins.metrics?.fillerRate || 0;
      switches += ins.metrics?.codeSwitches || 0;
      for (const l of ins.languages || []) {
        if (!l.enough || l.score == null) continue;
        if (!langs.has(l.code)) langs.set(l.code, { code: l.code, name: l.name, sessions: 0, words: 0, scores: [], latest: null });
        const e = langs.get(l.code);
        e.sessions++;
        e.words += l.words || 0;
        e.scores.push({ at: row.created_at, score: l.score, source: ins.source });
        if (!e.latest) e.latest = { level: l.level, cefr: l.cefr, score: l.score, source: ins.source, at: row.created_at, id: row.id };
      }
    }
    const languages = [...langs.values()]
      .map((e) => {
        // Weight AI (audio) assessments higher than transcript-only estimates.
        let num = 0;
        let den = 0;
        for (const s of e.scores) {
          const w = s.source === 'gemini-audio' ? 3 : s.source === 'gemini-text' ? 2 : 1;
          num += s.score * w;
          den += w;
        }
        const scores = e.scores.slice(0, 20).reverse();
        const half = Math.floor(scores.length / 2);
        const trend = scores.length >= 4 ? Math.round(avg(scores.slice(half).map((x) => x.score)) - avg(scores.slice(0, half).map((x) => x.score))) : 0;
        return { code: e.code, name: e.name, sessions: e.sessions, words: e.words, score: Math.round(num / den), latest: e.latest, trend, history: scores };
      })
      .sort((a, b) => b.words - a.words);
    res.json({
      sessions: rows.length,
      avgWpm: wpmN ? Math.round(wpmSum / wpmN) : 0,
      avgFillerRate: rows.length ? Math.round((fillerSum / rows.length) * 10) / 10 : 0,
      codeSwitches: switches,
      languages,
    });
  });

  r.get('/stats', async (req, res) => {
    res.json(await repos.transcriptions.stats(req.ownerId));
  });

  // ---- AI (stateless)
  r.post('/ai/rewrite', aiLimiter, async (req, res) => {
    const { text, style, instructions } = parse(
      z.object({ text: z.string().trim().min(1).max(20000), style: z.string().max(40), instructions: z.string().max(1000).optional() }).strict(),
      req.body,
    );
    res.json({ style, text: await ai.rewrite(text, style, { instructions }) });
  });

  // ---- vocabulary
  r.get('/vocabulary', async (req, res) => {
    res.json({ items: await repos.vocabulary.list(req.ownerId) });
  });
  r.post('/vocabulary', async (req, res) => {
    const body = parse(
      z.union([z.object({ term: z.string().trim().min(1).max(100) }).strict(), z.object({ terms: z.array(z.string().trim().min(1).max(100)).min(1).max(200) }).strict()]),
      req.body,
    );
    const added = await repos.vocabulary.add(req.ownerId, body.terms || [body.term]);
    res.status(201).json({ added });
  });
  r.delete('/vocabulary/:id', async (req, res) => {
    if (!isUuid(req.params.id)) throw notFound('Term not found');
    if (!(await repos.vocabulary.remove(req.ownerId, req.params.id))) throw notFound('Term not found');
    res.json({ id: req.params.id, deleted: true });
  });

  // ---- TTS
  r.get('/tts/providers', (req, res) => res.json({ providers: tts.providers() }));
  r.post('/tts', aiLimiter, async (req, res) => {
    const body = parse(
      z.object({ text: z.string().trim().min(1).max(10000), provider: z.enum(['piper', 'gemini', 'browser']), voice: z.string().max(60).optional() }).strict(),
      req.body,
    );
    const { audio, mime } = await tts.synthesize(body);
    res.setHeader('Content-Type', mime);
    res.setHeader('Cache-Control', 'no-store');
    res.send(audio);
  });

  r.get('/health', async (req, res) => {
    await pool.query('SELECT 1');
    res.json({ ok: true, realtimeSessions: realtime?.activeCount ?? 0 });
  });

  r.use((req, res) => {
    throw new HttpError(404, 'not_found', `No route for ${req.method} ${req.baseUrl}${req.path}`);
  });
  return r;
}
