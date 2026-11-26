CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS transcriptions (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id     uuid NOT NULL,
  title        text NOT NULL DEFAULT '',
  text         text NOT NULL DEFAULT '',
  raw_text     text,
  segments     jsonb NOT NULL DEFAULT '[]'::jsonb,
  languages    text[] NOT NULL DEFAULT '{}',
  mode         text NOT NULL DEFAULT 'VERBATIM' CHECK (mode IN ('VERBATIM', 'SMART')),
  source       text NOT NULL DEFAULT 'live' CHECK (source IN ('live', 'manual', 'import')),
  duration_ms  integer NOT NULL DEFAULT 0 CHECK (duration_ms >= 0),
  word_count   integer NOT NULL DEFAULT 0 CHECK (word_count >= 0),
  tags         text[] NOT NULL DEFAULT '{}',
  is_favorite  boolean NOT NULL DEFAULT false,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  deleted_at   timestamptz
);

CREATE INDEX IF NOT EXISTS transcriptions_owner_created_idx
  ON transcriptions (owner_id, created_at DESC) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS transcriptions_owner_deleted_idx
  ON transcriptions (owner_id, deleted_at) WHERE deleted_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS transcriptions_tags_idx ON transcriptions USING gin (tags);

CREATE TABLE IF NOT EXISTS vocabulary (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id    uuid NOT NULL,
  term        text NOT NULL CHECK (char_length(term) BETWEEN 1 AND 100),
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS vocabulary_owner_term_uq ON vocabulary (owner_id, lower(term));
