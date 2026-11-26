import { normalizeText } from '../lib/text.js';

export const MAX_TERMS = 500;

export function createVocabularyRepo(pool) {
  return {
    async list(ownerId) {
      const { rows } = await pool.query(
        'SELECT id, term, created_at FROM vocabulary WHERE owner_id = $1 ORDER BY lower(term)',
        [ownerId],
      );
      return rows;
    },
    async terms(ownerId) {
      return (await this.list(ownerId)).map((r) => r.term);
    },
    /** Adds terms idempotently (case-insensitive). Returns the rows that were inserted. */
    async add(ownerId, terms) {
      const clean = [...new Set(terms.map((t) => normalizeText(t).slice(0, 100)).filter(Boolean))];
      if (!clean.length) return [];
      const { rows: c } = await pool.query('SELECT count(*)::int n FROM vocabulary WHERE owner_id = $1', [ownerId]);
      const room = MAX_TERMS - c[0].n;
      if (room <= 0) return [];
      const { rows } = await pool.query(
        `INSERT INTO vocabulary (owner_id, term) SELECT $1, t FROM unnest($2::text[]) t
         ON CONFLICT (owner_id, lower(term)) DO NOTHING RETURNING id, term, created_at`,
        [ownerId, clean.slice(0, room)],
      );
      return rows;
    },
    async remove(ownerId, id) {
      const { rowCount } = await pool.query('DELETE FROM vocabulary WHERE owner_id = $1 AND id = $2', [ownerId, id]);
      return rowCount > 0;
    },
  };
}
