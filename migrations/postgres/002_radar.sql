-- The Opportunity Radar's working data: idea cards, outside signals, every agent and project memory
-- run, and each card's history. Super admin only (the API checks the account on every call).
-- No personal data: cards and signals are about programmes, markets and TLE's own apps.

CREATE TABLE radar_ideas (
  id                          TEXT PRIMARY KEY CHECK (id ~ '^[a-z0-9][a-z0-9-]{1,47}$'),
  title                       TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 120),
  plain                       TEXT NOT NULL DEFAULT '' CHECK (length(plain) <= 400),
  -- leak: people we lose. gap: demand we can't serve. bet: new business. threat: value at risk.
  kind                        TEXT NOT NULL CHECK (kind IN ('leak', 'gap', 'bet', 'threat')),
  scout                       TEXT NOT NULL CHECK (scout IN ('inside', 'product', 'market')),
  stage                       TEXT NOT NULL DEFAULT 'spotted' CHECK (stage IN (
                                'spotted', 'scored', 'board_pick', 'building', 'testing', 'scaled', 'killed')),
  parked                      BOOLEAN NOT NULL DEFAULT FALSE,
  signals                     TEXT[] NOT NULL DEFAULT '{}',
  watches                     TEXT[] NOT NULL DEFAULT '{}',
  other_sources               TEXT[] NOT NULL DEFAULT '{}',
  needs_outside_decision      TEXT CHECK (needs_outside_decision IS NULL OR length(needs_outside_decision) BETWEEN 1 AND 120),
  needs_finance_line          TEXT CHECK (needs_finance_line IS NULL OR length(needs_finance_line) BETWEEN 1 AND 120),
  window_closes               TIMESTAMPTZ,
  -- Score inputs. The score itself is worked out from these and the Finance rate card, never stored.
  extra_enrolments_per_month  INTEGER NOT NULL DEFAULT 0 CHECK (extra_enrolments_per_month BETWEEN 0 AND 100000),
  hours_saved_per_month       INTEGER NOT NULL DEFAULT 0 CHECK (hours_saved_per_month BETWEEN 0 AND 100000),
  confidence                  TEXT NOT NULL DEFAULT 'hunch' CHECK (confidence IN ('measured', 'estimated', 'hunch')),
  risk                        TEXT NOT NULL DEFAULT 'medium' CHECK (risk IN ('low', 'medium', 'high')),
  build_people_days           INTEGER NOT NULL DEFAULT 0 CHECK (build_people_days BETWEEN 0 AND 10000),
  run_cost_per_year           INTEGER NOT NULL DEFAULT 0 CHECK (run_cost_per_year BETWEEN 0 AND 1000000000),
  weeks_to_proof              INTEGER NOT NULL DEFAULT 4 CHECK (weeks_to_proof BETWEEN 1 AND 104),
  -- TRUE for the starter cards: their numbers are samples until a person sets the score.
  sample                      BOOLEAN NOT NULL DEFAULT FALSE,
  -- Goes up by one on every change, so a stale page cannot overwrite a newer one.
  version                     INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_by                  INTEGER REFERENCES users (id) ON DELETE SET NULL,
  created_at                  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at                  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX radar_ideas_stage_idx ON radar_ideas (stage);

-- What the market scout saw outside: public news only, each with its https link.
CREATE TABLE radar_signals (
  id            TEXT PRIMARY KEY CHECK (id ~ '^[a-z0-9][a-z0-9-]{1,47}$'),
  watch         TEXT NOT NULL CHECK (watch ~ '^M[1-9]$'),
  tone          TEXT NOT NULL CHECK (tone IN ('opportunity', 'threat', 'watch')),
  headline      TEXT NOT NULL CHECK (length(headline) BETWEEN 1 AND 200),
  means         TEXT NOT NULL CHECK (length(means) BETWEEN 1 AND 400),
  source_name   TEXT NOT NULL CHECK (length(source_name) BETWEEN 1 AND 80),
  source_url    TEXT NOT NULL CHECK (source_url ~ '^https://' AND length(source_url) <= 500),
  -- For people, eg "1–2 Dec 2026"; published_at sorts.
  on_label      TEXT NOT NULL CHECK (length(on_label) BETWEEN 1 AND 40),
  published_at  TIMESTAMPTZ NOT NULL,
  idea_id       TEXT REFERENCES radar_ideas (id) ON DELETE SET NULL,
  -- It closed before anyone was watching: a lesson, not a lead.
  missed        BOOLEAN NOT NULL DEFAULT FALSE,
  created_by    INTEGER REFERENCES users (id) ON DELETE SET NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX radar_signals_published_idx ON radar_signals (published_at DESC);

-- Every job Flight Control handed an agent, and every project memory lookup, with what came back.
CREATE TABLE radar_runs (
  id            BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  -- NULL for a market scan, which reads signals rather than one card.
  idea_id       TEXT REFERENCES radar_ideas (id) ON DELETE CASCADE,
  -- memory: project memory only. size: Fit & Size. propose: Proposal. lesson: Win/Loss. scan: Market Scout.
  job           TEXT NOT NULL CHECK (job IN ('memory', 'size', 'propose', 'lesson', 'scan')),
  -- The Open WebUI agent; NULL for a project memory lookup alone.
  agent         TEXT CHECK (agent IS NULL OR agent ~ '^flightdeck-[a-z-]{2,40}$'),
  status        TEXT NOT NULL CHECK (status IN ('ok', 'error')),
  reply         TEXT CHECK (reply IS NULL OR length(reply) <= 4000),
  error         TEXT CHECK (error IS NULL OR length(error) <= 500),
  -- What project memory said first: { used, text, verdict, confidence, commit, current, projects, failed } or { used: false, reason }.
  memory        JSONB,
  -- The job exactly as the agent got it (cards and public signals only), so a person can see why it said what it said.
  prompt        TEXT CHECK (prompt IS NULL OR length(prompt) <= 12000),
  -- The story key project memory logged the question under, eg RADAR-employer-desk.
  task          TEXT CHECK (task IS NULL OR task ~ '^RADAR-[A-Za-z0-9-]{1,48}$'),
  duration_ms   INTEGER CHECK (duration_ms IS NULL OR duration_ms >= 0),
  created_by    INTEGER REFERENCES users (id) ON DELETE SET NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT run_has_its_card CHECK ((job = 'scan') = (idea_id IS NULL))
);

CREATE INDEX radar_runs_idea_idx ON radar_runs (idea_id, id DESC);
CREATE INDEX radar_runs_recent_idx ON radar_runs (id DESC);

-- A card's history: created, scored, moved, parked. The case file the Win/Loss lesson is written from.
CREATE TABLE radar_idea_events (
  id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  idea_id     TEXT NOT NULL REFERENCES radar_ideas (id) ON DELETE CASCADE,
  action      TEXT NOT NULL CHECK (action IN ('created', 'scored', 'moved', 'parked', 'unparked')),
  from_stage  TEXT,
  to_stage    TEXT,
  detail      JSONB NOT NULL DEFAULT '{}'::jsonb,
  user_id     INTEGER REFERENCES users (id) ON DELETE SET NULL,
  username    TEXT,
  at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX radar_idea_events_idea_idx ON radar_idea_events (idea_id, id DESC);
