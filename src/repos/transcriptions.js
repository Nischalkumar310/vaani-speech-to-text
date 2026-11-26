import { countWords, detectLanguages, makeTitle, normalizeText, sanitizeTags } from '../lib/text.js';

const COLS = `id, owner_id, title, text, raw_text, segments, languages, mode, source, duration_ms, word_count,
  tags, is_favorite, insights, created_at, updated_at, deleted_at`;

const SORTS = {
  created_at: 'created_at',
  updated_at: 'updated_at',
  duration: 'duration_ms',
  words: 'word_count',
  title: 'lower(title)',
};

function escapeLike(s) {
  return s.replace(/[\\%_]/g, (m) => '\\' + m);
}

export function createTranscriptionRepo(pool) {
  return {
    async create(ownerId, input) {
      const text = normalizeText(input.text ?? '');
      const segments = Array.isArray(input.segments) ? input.segments : [];
      const languages = input.languages?.length ? input.languages : detectLanguages(text);
      const { rows } = await pool.query(
        `INSERT INTO transcriptions (owner_id, title, text, raw_text, segments, languages, mode, source, duration_ms, word_count, tags, is_favorite, insights)
         VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7,$8,$9,$10,$11,$12,$13::jsonb) RETURNING ${COLS}`,
        [
          ownerId,
          normalizeText(input.title) || makeTitle(text),
          text,
          input.raw_text ?? null,
          JSON.stringify(segments),
          languages,
          input.mode || 'VERBATIM',
          input.source || 'manual',
          Math.max(0, Math.round(input.duration_ms || 0)),
          countWords(text),
          sanitizeTags(input.tags),
          !!input.is_favorite,
          input.insights ? JSON.stringify(input.insights) : null,
        ],
      );
      return rows[0];
    },

    async get(ownerId, id, { includeDeleted = false } = {}) {
      const { rows } = await pool.query(
        `SELECT ${COLS} FROM transcriptions WHERE id = $1 AND owner_id = $2 ${includeDeleted ? '' : 'AND deleted_at IS NULL'}`,
        [id, ownerId],
      );
      return rows[0] || null;
    },

    async list(ownerId, q = {}) {
      const where = ['owner_id = $1'];
      const params = [ownerId];
      const p = (v) => {
        params.push(v);
        return `$${params.length}`;
      };
      where.push(q.trashed ? 'deleted_at IS NOT NULL' : 'deleted_at IS NULL');
      if (q.q) {
        const like = p(`%${escapeLike(q.q)}%`);
        where.push(`(text ILIKE ${like} OR title ILIKE ${like} OR ${p(q.q.toLowerCase().replace(/^#/, ''))} = ANY(tags))`);
      }
      if (q.tag) where.push(`${p(q.tag)} = ANY(tags)`);
      if (q.lang) where.push(`${p(q.lang)} = ANY(languages)`);
      if (q.favorite != null) where.push(`is_favorite = ${p(q.favorite)}`);
      if (q.source) where.push(`source = ${p(q.source)}`);
      if (q.from) where.push(`created_at >= ${p(q.from)}`);
      if (q.to) where.push(`created_at <= ${p(q.to)}`);

      const sort = SORTS[q.sort] || 'created_at';
      const order = q.order === 'asc' ? 'ASC' : 'DESC';
      const limit = Math.min(Math.max(q.limit ?? 20, 1), 100);
      const offset = Math.max(q.offset ?? 0, 0);
      const w = where.join(' AND ');
      // One statement → items and total come from the same snapshot.
      const { rows } = await pool.query(
        `SELECT ${COLS}, count(*) OVER()::int AS _total FROM transcriptions WHERE ${w}
          ORDER BY ${sort} ${order}, id ${order} LIMIT ${limit} OFFSET ${offset}`,
        params,
      );
      let total = rows[0]?._total ?? 0;
      if (!rows.length && offset > 0) {
        total = (await pool.query(`SELECT count(*)::int AS n FROM transcriptions WHERE ${w}`, params)).rows[0].n;
      }
      for (const r of rows) delete r._total;
      return { items: rows, total, limit, offset };
    },

    async update(ownerId, id, patch) {
      const sets = [];
      const params = [id, ownerId];
      const p = (v) => {
        params.push(v);
        return `$${params.length}`;
      };
      if (patch.title !== undefined) sets.push(`title = ${p(normalizeText(patch.title) || 'Untitled transcription')}`);
      if (patch.text !== undefined) {
        const text = normalizeText(patch.text);
        sets.push(`text = ${p(text)}`, `word_count = ${p(countWords(text))}`, `languages = ${p(detectLanguages(text))}`);
        if (patch.raw_text !== undefined) sets.push(`raw_text = ${p(patch.raw_text)}`);
        else sets.push(`raw_text = COALESCE(raw_text, text)`); // keep the original transcript on first edit
        // The assessment described the old text; flag it so the UI can offer a re-run.
        sets.push(`insights = CASE WHEN insights IS NULL THEN NULL ELSE insights || '{"stale": true}'::jsonb END`);
      }
      if (patch.tags !== undefined) sets.push(`tags = ${p(sanitizeTags(patch.tags))}`);
      if (patch.is_favorite !== undefined) sets.push(`is_favorite = ${p(!!patch.is_favorite)}`);
      if (!sets.length) return this.get(ownerId, id);
      sets.push('updated_at = now()');
      const { rows } = await pool.query(
        `UPDATE transcriptions SET ${sets.join(', ')} WHERE id = $1 AND owner_id = $2 AND deleted_at IS NULL RETURNING ${COLS}`,
        params,
      );
      return rows[0] || null;
    },

    async setInsights(ownerId, id, insights) {
      const { rows } = await pool.query(
        `UPDATE transcriptions SET insights = $3::jsonb WHERE id = $1 AND owner_id = $2 RETURNING ${COLS}`,
        [id, ownerId, JSON.stringify(insights)],
      );
      return rows[0] || null;
    },

    /** Recent assessments for the speaker profile. */
    async insightsHistory(ownerId, limit = 100) {
      const { rows } = await pool.query(
        `SELECT id, title, created_at, insights FROM transcriptions
          WHERE owner_id = $1 AND deleted_at IS NULL AND insights IS NOT NULL AND insights->>'status' = 'ready'
          ORDER BY created_at DESC LIMIT $2`,
        [ownerId, limit],
      );
      return rows;
    },

    async softDelete(ownerId, ids) {
      const { rows } = await pool.query(
        `UPDATE transcriptions SET deleted_at = now() WHERE owner_id = $1 AND id = ANY($2::uuid[]) AND deleted_at IS NULL RETURNING id`,
        [ownerId, ids],
      );
      return rows.map((r) => r.id);
    },

    async restore(ownerId, id) {
      const { rows } = await pool.query(
        `UPDATE transcriptions SET deleted_at = NULL, updated_at = now() WHERE owner_id = $1 AND id = $2 AND deleted_at IS NOT NULL RETURNING ${COLS}`,
        [ownerId, id],
      );
      return rows[0] || null;
    },

    async purge(ownerId, ids) {
      const { rows } = await pool.query(
        `DELETE FROM transcriptions WHERE owner_id = $1 AND id = ANY($2::uuid[]) RETURNING id`,
        [ownerId, ids],
      );
      return rows.map((r) => r.id);
    },

    async emptyTrash(ownerId) {
      const { rowCount } = await pool.query(`DELETE FROM transcriptions WHERE owner_id = $1 AND deleted_at IS NOT NULL`, [ownerId]);
      return rowCount;
    },

    async stats(ownerId) {
      const [totals, langs, days, tags] = await Promise.all([
        pool.query(
          `SELECT count(*)::int AS count, COALESCE(sum(word_count),0)::int AS words, COALESCE(sum(duration_ms),0)::bigint AS duration_ms,
                  count(*) FILTER (WHERE is_favorite)::int AS favorites,
                  count(*) FILTER (WHERE created_at > now() - interval '7 days')::int AS last7
             FROM transcriptions WHERE owner_id = $1 AND deleted_at IS NULL`,
          [ownerId],
        ),
        pool.query(
          `SELECT l AS language, count(*)::int AS count FROM transcriptions, unnest(languages) l
            WHERE owner_id = $1 AND deleted_at IS NULL GROUP BY l ORDER BY count DESC`,
          [ownerId],
        ),
        pool.query(
          `SELECT to_char(date_trunc('day', created_at), 'YYYY-MM-DD') AS day, count(*)::int AS count, sum(word_count)::int AS words
             FROM transcriptions WHERE owner_id = $1 AND deleted_at IS NULL AND created_at > now() - interval '30 days'
            GROUP BY 1 ORDER BY 1`,
          [ownerId],
        ),
        pool.query(
          `SELECT t AS tag, count(*)::int AS count FROM transcriptions, unnest(tags) t
            WHERE owner_id = $1 AND deleted_at IS NULL GROUP BY t ORDER BY count DESC, t LIMIT 50`,
          [ownerId],
        ),
      ]);
      const t = totals.rows[0];
      const wpm = t.duration_ms > 0 ? Math.round(t.words / (t.duration_ms / 60000)) : 0;
      return { ...t, wpm, languages: langs.rows, daily: days.rows, tags: tags.rows };
    },

    async all(ownerId) {
      const { rows } = await pool.query(
        `SELECT ${COLS} FROM transcriptions WHERE owner_id = $1 AND deleted_at IS NULL ORDER BY created_at DESC`,
        [ownerId],
      );
      return rows;
    },
  };
}
