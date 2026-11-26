-- Per-language fluency assessment (heuristic + Gemini audio analysis).
ALTER TABLE transcriptions ADD COLUMN IF NOT EXISTS insights jsonb;
