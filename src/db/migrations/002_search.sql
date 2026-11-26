-- Trigram search works across scripts (Devanagari + Latin) and partial words.
-- Wrapped so that managed databases without pg_trgm still boot (search falls back to ILIKE scans).
DO $$
BEGIN
  CREATE EXTENSION IF NOT EXISTS pg_trgm;
  CREATE INDEX IF NOT EXISTS transcriptions_text_trgm_idx ON transcriptions USING gin (text gin_trgm_ops);
  CREATE INDEX IF NOT EXISTS transcriptions_title_trgm_idx ON transcriptions USING gin (title gin_trgm_ops);
EXCEPTION WHEN OTHERS THEN
  RAISE NOTICE 'pg_trgm unavailable, skipping trigram indexes: %', SQLERRM;
END
$$;
