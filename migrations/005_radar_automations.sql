-- Radar automations that build cards: the Card Builder agent turns new outside signals (outside_cards)
-- or what project memory finds in TLE's own apps (inside_cards) into spotted cards. A person still
-- scores, picks or deletes every card. Rules: a test first (builds nothing), then switch on; at most a
-- few real runs a day; a scheduled run happens only for a switched-on automation.

CREATE TABLE radar_automations (
  id                 TEXT PRIMARY KEY CHECK (id IN ('outside_cards', 'inside_cards')),
  enabled            BOOLEAN NOT NULL DEFAULT FALSE,
  -- Set by its first test; it can be switched on only after one.
  tested_at          TIMESTAMPTZ,
  max_cards_per_run  INTEGER NOT NULL DEFAULT 3 CHECK (max_cards_per_run BETWEEN 1 AND 5),
  updated_by         INTEGER REFERENCES users (id) ON DELETE SET NULL,
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);

INSERT INTO radar_automations (id) VALUES ('outside_cards'), ('inside_cards');

-- Runs: two more jobs, which (like a scan) work on no single card.
ALTER TABLE radar_runs DROP CONSTRAINT radar_runs_job_check;
ALTER TABLE radar_runs ADD CONSTRAINT radar_runs_job_check
  CHECK (job IN ('memory', 'size', 'propose', 'lesson', 'scan', 'build_outside', 'build_inside'));
ALTER TABLE radar_runs DROP CONSTRAINT run_has_its_card;
ALTER TABLE radar_runs ADD CONSTRAINT run_has_its_card
  CHECK ((job IN ('scan', 'build_outside', 'build_inside')) = (idea_id IS NULL));

ALTER TABLE radar_runs
  -- The automation that made the run, if any.
  ADD COLUMN automation TEXT REFERENCES radar_automations (id) ON DELETE SET NULL,
  -- A test: says what it would build and builds nothing.
  ADD COLUMN dry BOOLEAN NOT NULL DEFAULT FALSE,
  -- What a card-building run did: { cards: [{ id?, title, kind }], skipped: [{ title, reason }], note? }.
  ADD COLUMN result JSONB;

CREATE INDEX radar_runs_automation_idx ON radar_runs (automation, created_at DESC) WHERE automation IS NOT NULL;

-- The outside automation reads each signal once: set by a real run that read it, so a deleted card is not
-- rebuilt tomorrow from the same news.
ALTER TABLE radar_signals ADD COLUMN built_from_at TIMESTAMPTZ;

-- Cards people deleted, by loose title: the Card Builder is told about them and never makes them again.
CREATE TABLE radar_rejected_cards (
  title_key    TEXT PRIMARY KEY CHECK (length(title_key) BETWEEN 1 AND 200),
  title        TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 120),
  rejected_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  rejected_by  INTEGER REFERENCES users (id) ON DELETE SET NULL
);

-- Who made a card: a person, or an agent (with the run that built it).
ALTER TABLE radar_ideas
  ADD COLUMN origin TEXT NOT NULL DEFAULT 'person' CHECK (origin IN ('person', 'agent')),
  ADD COLUMN origin_run BIGINT REFERENCES radar_runs (id) ON DELETE SET NULL;
