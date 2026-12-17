-- Business context: the Radar agents' picture of how TLE works (its ontology), written or uploaded by
-- subject experts. Each source (a note or a file) is kept as text in chunks; Flight Control gives each
-- agent job the pinned basics plus the chunks that match its card, found with Postgres full-text search.
-- Only text is kept, never the uploaded file itself; emails, phone numbers, Aadhaar and PAN are removed.

CREATE TABLE radar_context_sources (
  id           BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  kind         TEXT NOT NULL CHECK (kind IN ('note', 'file')),
  title        TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 160),
  -- The ontology's top level: what part of the business this explains.
  topic        TEXT NOT NULL CHECK (topic IN ('business', 'offer', 'customers', 'process', 'goals', 'numbers', 'rules', 'words', 'other')),
  -- Given to every agent job, whatever the card.
  pinned       BOOLEAN NOT NULL DEFAULT FALSE,
  file_name    TEXT CHECK (file_name IS NULL OR length(file_name) BETWEEN 1 AND 200),
  file_type    TEXT CHECK (file_type IS NULL OR file_type IN ('pdf', 'docx', 'pptx', 'xlsx', 'csv', 'txt', 'md', 'json', 'html')),
  size_bytes   INTEGER CHECK (size_bytes IS NULL OR size_bytes >= 0),
  text_chars   INTEGER NOT NULL DEFAULT 0 CHECK (text_chars >= 0),
  -- The text was longer than one source may hold, and was cut.
  truncated    BOOLEAN NOT NULL DEFAULT FALSE,
  -- How many personal details (emails, phone numbers, Aadhaar, PAN) were removed.
  masked       INTEGER NOT NULL DEFAULT 0 CHECK (masked >= 0),
  version      INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_by   INTEGER REFERENCES users (id) ON DELETE SET NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX radar_context_sources_topic_idx ON radar_context_sources (topic);

CREATE TABLE radar_context_chunks (
  id         BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  source_id  BIGINT NOT NULL REFERENCES radar_context_sources (id) ON DELETE CASCADE,
  seq        INTEGER NOT NULL CHECK (seq >= 0),
  text       TEXT NOT NULL CHECK (length(text) BETWEEN 1 AND 2000),
  tsv        TSVECTOR GENERATED ALWAYS AS (to_tsvector('english', text)) STORED,
  UNIQUE (source_id, seq)
);

CREATE INDEX radar_context_chunks_tsv_idx ON radar_context_chunks USING GIN (tsv);

-- Which business context an agent run was given: { sources: [{ id, title, topic }], chars }.
ALTER TABLE radar_runs ADD COLUMN context JSONB;
