-- FlightDeck's tables in MySQL 8 (InnoDB, utf8mb4): the same 15 tables as the Postgres migrations 001-010 in
-- migrations/postgres/ (kept there as the reference for which table holds what), plus the three Radar automations.
-- FlightDeck has no stored procedures, functions or triggers: its rules live in the server code.
--
-- The server applies this on start (src/db/migrate.ts). MySQL cannot undo DDL, so every statement here may run
-- again safely: tables are CREATE TABLE IF NOT EXISTS, the one added foreign key checks first, and rows are
-- INSERT IGNORE. In empower these tables were first made by hand (23 Dec 2026); this finds them and goes on.
--
-- How Postgres types became MySQL types:
--   INTEGER/BIGINT GENERATED ALWAYS AS IDENTITY, BIGSERIAL  ->  INT/BIGINT AUTO_INCREMENT
--   TIMESTAMPTZ                                             ->  DATETIME(3), always UTC (each connection sets UTC)
--   JSONB                                                   ->  JSON
--   TEXT[] (a list of words)                                ->  JSON array
--   TEXT used as a key, a unique value or a foreign key     ->  VARCHAR(n)
--   col ~ 'regex'                                           ->  REGEXP_LIKE(col, 'regex', 'c')  (case-sensitive)
--   TSVECTOR + GIN index (full-text search)                 ->  FULLTEXT index on the text
--   partial index (... WHERE x IS NOT NULL)                 ->  a plain index
-- One rule cannot be a database check in MySQL, which refuses a CHECK on a column whose foreign key cascades:
-- radar_runs "a card job has a card, a scan-type job has none". The server keeps it (runsRepo.insertRun).

SET NAMES utf8mb4;

-- ------------------------------------------------------------------ 001: accounts, sessions, audit log
-- Passwords are stored as scrypt hashes only. Session tokens are stored as SHA-256 hashes only.

CREATE TABLE IF NOT EXISTS users (
  id                  INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  username            VARCHAR(32) NOT NULL UNIQUE,
  display_name        VARCHAR(80) NOT NULL,
  -- A FlightDeck role, or super_admin (every screen, any seat, the Opportunity Radar).
  role                VARCHAR(20) NOT NULL,
  -- The FlightDeck seat this account sits in. NULL: picks any seat (the super admin).
  persona_id          VARCHAR(32) NULL,
  password_hash       TEXT NOT NULL,
  active              BOOLEAN NOT NULL DEFAULT TRUE,
  -- Wrong passwords in a row, counted within a window (see LOGIN_MAX_FAILURES).
  failed_logins       INT NOT NULL DEFAULT 0,
  last_failed_at      DATETIME(3) NULL,
  locked_until        DATETIME(3) NULL,
  last_login_at       DATETIME(3) NULL,
  password_changed_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  created_at          DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at          DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  CONSTRAINT users_username_check CHECK (REGEXP_LIKE(username, '^[a-z][a-z0-9._-]{2,31}$', 'c')),
  CONSTRAINT users_display_name_check CHECK (CHAR_LENGTH(display_name) BETWEEN 1 AND 80),
  CONSTRAINT users_role_check CHECK (role IN (
    'requester', 'product_owner', 'developer', 'tech_lead', 'qa', 'manager',
    'head_of_tech', 'finance', 'admin', 'security', 'cloud', 'super_admin')),
  CONSTRAINT users_persona_id_check CHECK (persona_id IS NULL OR REGEXP_LIKE(persona_id, '^[a-z]{2,32}$', 'c')),
  CONSTRAINT users_failed_logins_check CHECK (failed_logins >= 0),
  CONSTRAINT seat_matches_role CHECK ((role = 'super_admin') = (persona_id IS NULL))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS sessions (
  id          BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  token_hash  CHAR(64) NOT NULL UNIQUE,
  user_id     INT NOT NULL,
  created_at  DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  expires_at  DATETIME(3) NOT NULL,
  revoked_at  DATETIME(3) NULL,
  ip          VARCHAR(64) NULL,
  user_agent  TEXT NULL,
  CONSTRAINT sessions_token_hash_check CHECK (REGEXP_LIKE(token_hash, '^[0-9a-f]{64}$', 'c')),
  CONSTRAINT sessions_user_fk FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE,
  INDEX sessions_user_idx (user_id),
  INDEX sessions_expires_idx (expires_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS audit_log (
  id        BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  `at`      DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  user_id   INT NULL,
  username  VARCHAR(32) NULL,
  -- eg auth.login, auth.login_failed, auth.logout, radar.agent_ask, radar.memory_ask
  action    VARCHAR(80) NOT NULL,
  outcome   VARCHAR(10) NOT NULL,
  detail    JSON NOT NULL DEFAULT (JSON_OBJECT()),
  ip        VARCHAR(64) NULL,
  CONSTRAINT audit_log_outcome_check CHECK (outcome IN ('ok', 'refused', 'error')),
  CONSTRAINT audit_log_user_fk FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE SET NULL,
  INDEX audit_log_at_idx (`at` DESC),
  INDEX audit_log_user_idx (user_id, `at` DESC)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- ------------------------------------------------------------------ 002, 005, 006, 007: the Opportunity Radar
-- Super admin only (the API checks the account on every call). No personal data: cards and signals are about
-- programmes, markets and TLE's own apps.

CREATE TABLE IF NOT EXISTS radar_automations (
  id                 VARCHAR(20) NOT NULL PRIMARY KEY,
  enabled            BOOLEAN NOT NULL DEFAULT FALSE,
  -- Set by its first test; it can be switched on only after one.
  tested_at          DATETIME(3) NULL,
  max_cards_per_run  INT NOT NULL DEFAULT 3,
  updated_by         INT NULL,
  updated_at         DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  CONSTRAINT radar_automations_id_check CHECK (id IN ('outside_cards', 'inside_cards', 'news_signals')),
  CONSTRAINT radar_automations_max_cards_check CHECK (max_cards_per_run BETWEEN 1 AND 5),
  CONSTRAINT radar_automations_updated_by_fk FOREIGN KEY (updated_by) REFERENCES users (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS radar_ideas (
  id                          VARCHAR(48) NOT NULL PRIMARY KEY,
  title                       VARCHAR(120) NOT NULL,
  plain                       VARCHAR(400) NOT NULL DEFAULT '',
  -- leak: people we lose. gap: demand we can't serve. bet: new business. threat: value at risk.
  kind                        VARCHAR(10) NOT NULL,
  scout                       VARCHAR(10) NOT NULL,
  stage                       VARCHAR(12) NOT NULL DEFAULT 'spotted',
  parked                      BOOLEAN NOT NULL DEFAULT FALSE,
  -- Lists of words (Postgres text[]), as JSON arrays.
  signals                     JSON NOT NULL DEFAULT (JSON_ARRAY()),
  watches                     JSON NOT NULL DEFAULT (JSON_ARRAY()),
  other_sources               JSON NOT NULL DEFAULT (JSON_ARRAY()),
  needs_outside_decision      VARCHAR(120) NULL,
  needs_finance_line          VARCHAR(120) NULL,
  window_closes               DATETIME(3) NULL,
  -- Score inputs. The score itself is worked out from these and the Finance rate card, never stored.
  extra_enrolments_per_month  INT NOT NULL DEFAULT 0,
  hours_saved_per_month       INT NOT NULL DEFAULT 0,
  confidence                  VARCHAR(10) NOT NULL DEFAULT 'hunch',
  risk                        VARCHAR(10) NOT NULL DEFAULT 'medium',
  build_people_days           INT NOT NULL DEFAULT 0,
  run_cost_per_year           INT NOT NULL DEFAULT 0,
  weeks_to_proof              INT NOT NULL DEFAULT 4,
  -- TRUE for starter cards: their numbers are samples until a person sets the score.
  sample                      BOOLEAN NOT NULL DEFAULT FALSE,
  -- Goes up by one on every change, so a stale page cannot overwrite a newer one.
  version                     INT NOT NULL DEFAULT 1,
  created_by                  INT NULL,
  created_at                  DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at                  DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  -- Who made the card: a person, or an agent (with the run that built it; foreign key added below).
  origin                      VARCHAR(10) NOT NULL DEFAULT 'person',
  origin_run                  BIGINT NULL,
  CONSTRAINT radar_ideas_id_check CHECK (REGEXP_LIKE(id, '^[a-z0-9][a-z0-9-]{1,47}$', 'c')),
  CONSTRAINT radar_ideas_title_check CHECK (CHAR_LENGTH(title) BETWEEN 1 AND 120),
  CONSTRAINT radar_ideas_plain_check CHECK (CHAR_LENGTH(plain) <= 400),
  CONSTRAINT radar_ideas_kind_check CHECK (kind IN ('leak', 'gap', 'bet', 'threat')),
  CONSTRAINT radar_ideas_scout_check CHECK (scout IN ('inside', 'product', 'market')),
  CONSTRAINT radar_ideas_stage_check CHECK (stage IN ('spotted', 'scored', 'board_pick', 'building', 'testing', 'scaled', 'killed')),
  CONSTRAINT radar_ideas_signals_check CHECK (JSON_TYPE(signals) = 'ARRAY'),
  CONSTRAINT radar_ideas_watches_check CHECK (JSON_TYPE(watches) = 'ARRAY'),
  CONSTRAINT radar_ideas_other_sources_check CHECK (JSON_TYPE(other_sources) = 'ARRAY'),
  CONSTRAINT radar_ideas_outside_check CHECK (needs_outside_decision IS NULL OR CHAR_LENGTH(needs_outside_decision) BETWEEN 1 AND 120),
  CONSTRAINT radar_ideas_finance_check CHECK (needs_finance_line IS NULL OR CHAR_LENGTH(needs_finance_line) BETWEEN 1 AND 120),
  CONSTRAINT radar_ideas_enrolments_check CHECK (extra_enrolments_per_month BETWEEN 0 AND 100000),
  CONSTRAINT radar_ideas_hours_check CHECK (hours_saved_per_month BETWEEN 0 AND 100000),
  CONSTRAINT radar_ideas_confidence_check CHECK (confidence IN ('measured', 'estimated', 'hunch')),
  CONSTRAINT radar_ideas_risk_check CHECK (risk IN ('low', 'medium', 'high')),
  CONSTRAINT radar_ideas_days_check CHECK (build_people_days BETWEEN 0 AND 10000),
  CONSTRAINT radar_ideas_cost_check CHECK (run_cost_per_year BETWEEN 0 AND 1000000000),
  CONSTRAINT radar_ideas_weeks_check CHECK (weeks_to_proof BETWEEN 1 AND 104),
  CONSTRAINT radar_ideas_version_check CHECK (version >= 1),
  CONSTRAINT radar_ideas_origin_check CHECK (origin IN ('person', 'agent')),
  CONSTRAINT radar_ideas_created_by_fk FOREIGN KEY (created_by) REFERENCES users (id) ON DELETE SET NULL,
  INDEX radar_ideas_stage_idx (stage)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Every job Flight Control handed an agent, and every project memory lookup, with what came back.
CREATE TABLE IF NOT EXISTS radar_runs (
  id            BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  -- NULL for a job that works on no single card (scan, build_outside, build_inside, find_signals). The server
  -- keeps that rule: MySQL refuses a CHECK on a column whose foreign key cascades.
  idea_id       VARCHAR(48) NULL,
  -- memory, size, propose, lesson: one card. scan, build_outside, build_inside, find_signals: no card.
  job           VARCHAR(16) NOT NULL,
  -- The Open WebUI agent; NULL for a project memory lookup alone.
  agent         VARCHAR(60) NULL,
  status        VARCHAR(10) NOT NULL,
  reply         VARCHAR(4000) NULL,
  error         VARCHAR(500) NULL,
  -- What project memory said first: { used, text, verdict, confidence, commit, current, projects, failed } or { used: false, reason }.
  memory        JSON NULL,
  -- The job exactly as the agent got it (cards and public signals only).
  prompt        TEXT NULL,
  -- The story key project memory logged the question under, eg RADAR-employer-desk.
  task          VARCHAR(60) NULL,
  duration_ms   INT NULL,
  created_by    INT NULL,
  created_at    DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  -- The automation that made the run, if any.
  automation    VARCHAR(20) NULL,
  -- A test: says what it would build and builds nothing.
  dry           BOOLEAN NOT NULL DEFAULT FALSE,
  -- What a card-building run did: { cards: [{ id?, title, kind }], skipped: [{ title, reason }], note? }.
  result        JSON NULL,
  -- Which business context the run was given: { sources: [{ id, title, topic }], chars }.
  context       JSON NULL,
  CONSTRAINT radar_runs_job_check CHECK (job IN ('memory', 'size', 'propose', 'lesson', 'scan', 'build_outside', 'build_inside', 'find_signals')),
  CONSTRAINT radar_runs_agent_check CHECK (agent IS NULL OR REGEXP_LIKE(agent, '^flightdeck-[a-z-]{2,40}$', 'c')),
  CONSTRAINT radar_runs_status_check CHECK (status IN ('ok', 'error')),
  CONSTRAINT radar_runs_reply_check CHECK (reply IS NULL OR CHAR_LENGTH(reply) <= 4000),
  CONSTRAINT radar_runs_error_check CHECK (error IS NULL OR CHAR_LENGTH(error) <= 500),
  CONSTRAINT radar_runs_prompt_check CHECK (prompt IS NULL OR CHAR_LENGTH(prompt) <= 12000),
  CONSTRAINT radar_runs_task_check CHECK (task IS NULL OR REGEXP_LIKE(task, '^RADAR-[A-Za-z0-9-]{1,48}$', 'c')),
  CONSTRAINT radar_runs_duration_check CHECK (duration_ms IS NULL OR duration_ms >= 0),
  CONSTRAINT radar_runs_idea_fk FOREIGN KEY (idea_id) REFERENCES radar_ideas (id) ON DELETE CASCADE,
  CONSTRAINT radar_runs_created_by_fk FOREIGN KEY (created_by) REFERENCES users (id) ON DELETE SET NULL,
  CONSTRAINT radar_runs_automation_fk FOREIGN KEY (automation) REFERENCES radar_automations (id) ON DELETE SET NULL,
  INDEX radar_runs_idea_idx (idea_id, id DESC),
  INDEX radar_runs_recent_idx (id DESC),
  INDEX radar_runs_automation_idx (automation, created_at DESC)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- radar_ideas.origin_run -> radar_runs: added once both tables exist (each refers to the other).
SET @fk_exists = (SELECT COUNT(*) FROM information_schema.TABLE_CONSTRAINTS
                  WHERE CONSTRAINT_SCHEMA = DATABASE() AND TABLE_NAME = 'radar_ideas'
                    AND CONSTRAINT_NAME = 'radar_ideas_origin_run_fk');
SET @sql = IF(@fk_exists = 0,
  'ALTER TABLE radar_ideas ADD CONSTRAINT radar_ideas_origin_run_fk FOREIGN KEY (origin_run) REFERENCES radar_runs (id) ON DELETE SET NULL',
  'DO 0');
PREPARE fk_stmt FROM @sql;
EXECUTE fk_stmt;
DEALLOCATE PREPARE fk_stmt;

-- What the market scout saw outside: public news only, each with its https link.
CREATE TABLE IF NOT EXISTS radar_signals (
  id            VARCHAR(48) NOT NULL PRIMARY KEY,
  watch         VARCHAR(2) NOT NULL,
  tone          VARCHAR(12) NOT NULL,
  headline      VARCHAR(200) NOT NULL,
  means         VARCHAR(400) NOT NULL,
  source_name   VARCHAR(80) NOT NULL,
  source_url    VARCHAR(500) NOT NULL,
  -- For people, eg "1–2 Dec 2026"; published_at sorts.
  on_label      VARCHAR(40) NOT NULL,
  published_at  DATETIME(3) NOT NULL,
  idea_id       VARCHAR(48) NULL,
  -- It closed before anyone was watching: a lesson, not a lead.
  missed        BOOLEAN NOT NULL DEFAULT FALSE,
  created_by    INT NULL,
  created_at    DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  -- Set by a real outside_cards run that read it, so a deleted card is not rebuilt from the same news.
  built_from_at DATETIME(3) NULL,
  -- Who added it: a person, or the News Scout (with the run that found it).
  origin        VARCHAR(10) NOT NULL DEFAULT 'person',
  origin_run    BIGINT NULL,
  CONSTRAINT radar_signals_id_check CHECK (REGEXP_LIKE(id, '^[a-z0-9][a-z0-9-]{1,47}$', 'c')),
  CONSTRAINT radar_signals_watch_check CHECK (REGEXP_LIKE(watch, '^M[1-9]$', 'c')),
  CONSTRAINT radar_signals_tone_check CHECK (tone IN ('opportunity', 'threat', 'watch')),
  CONSTRAINT radar_signals_headline_check CHECK (CHAR_LENGTH(headline) BETWEEN 1 AND 200),
  CONSTRAINT radar_signals_means_check CHECK (CHAR_LENGTH(means) BETWEEN 1 AND 400),
  CONSTRAINT radar_signals_source_name_check CHECK (CHAR_LENGTH(source_name) BETWEEN 1 AND 80),
  CONSTRAINT radar_signals_source_url_check CHECK (REGEXP_LIKE(source_url, '^https://', 'c') AND CHAR_LENGTH(source_url) <= 500),
  CONSTRAINT radar_signals_on_label_check CHECK (CHAR_LENGTH(on_label) BETWEEN 1 AND 40),
  CONSTRAINT radar_signals_origin_check CHECK (origin IN ('person', 'agent')),
  CONSTRAINT radar_signals_idea_fk FOREIGN KEY (idea_id) REFERENCES radar_ideas (id) ON DELETE SET NULL,
  CONSTRAINT radar_signals_created_by_fk FOREIGN KEY (created_by) REFERENCES users (id) ON DELETE SET NULL,
  CONSTRAINT radar_signals_origin_run_fk FOREIGN KEY (origin_run) REFERENCES radar_runs (id) ON DELETE SET NULL,
  INDEX radar_signals_published_idx (published_at DESC)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- A card's history: created, scored, moved, parked. The case file the Win/Loss lesson is written from.
CREATE TABLE IF NOT EXISTS radar_idea_events (
  id          BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  idea_id     VARCHAR(48) NOT NULL,
  action      VARCHAR(10) NOT NULL,
  from_stage  VARCHAR(12) NULL,
  to_stage    VARCHAR(12) NULL,
  detail      JSON NOT NULL DEFAULT (JSON_OBJECT()),
  user_id     INT NULL,
  username    VARCHAR(32) NULL,
  `at`        DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  CONSTRAINT radar_idea_events_action_check CHECK (action IN ('created', 'scored', 'moved', 'parked', 'unparked')),
  CONSTRAINT radar_idea_events_idea_fk FOREIGN KEY (idea_id) REFERENCES radar_ideas (id) ON DELETE CASCADE,
  CONSTRAINT radar_idea_events_user_fk FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE SET NULL,
  INDEX radar_idea_events_idea_idx (idea_id, id DESC)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Cards people deleted, by loose title: the Card Builder is told about them and never makes them again.
CREATE TABLE IF NOT EXISTS radar_rejected_cards (
  title_key    VARCHAR(200) NOT NULL PRIMARY KEY,
  title        VARCHAR(120) NOT NULL,
  rejected_at  DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  rejected_by  INT NULL,
  CONSTRAINT radar_rejected_cards_title_key_check CHECK (CHAR_LENGTH(title_key) BETWEEN 1 AND 200),
  CONSTRAINT radar_rejected_cards_title_check CHECK (CHAR_LENGTH(title) BETWEEN 1 AND 120),
  CONSTRAINT radar_rejected_cards_by_fk FOREIGN KEY (rejected_by) REFERENCES users (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Business context: the Radar agents' picture of how TLE works, written or uploaded by subject experts. Each
-- source (a note or a file) is kept as text in chunks. Only text is kept, never the uploaded file itself.
CREATE TABLE IF NOT EXISTS radar_context_sources (
  id           BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  kind         VARCHAR(10) NOT NULL,
  title        VARCHAR(160) NOT NULL,
  -- The ontology's top level: what part of the business this explains.
  topic        VARCHAR(12) NOT NULL,
  -- Given to every agent job, whatever the card.
  pinned       BOOLEAN NOT NULL DEFAULT FALSE,
  file_name    VARCHAR(200) NULL,
  file_type    VARCHAR(10) NULL,
  size_bytes   INT NULL,
  text_chars   INT NOT NULL DEFAULT 0,
  -- The text was longer than one source may hold, and was cut.
  truncated    BOOLEAN NOT NULL DEFAULT FALSE,
  -- How many personal details (emails, phone numbers, Aadhaar, PAN) were removed.
  masked       INT NOT NULL DEFAULT 0,
  version      INT NOT NULL DEFAULT 1,
  created_by   INT NULL,
  created_at   DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at   DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  CONSTRAINT radar_context_sources_kind_check CHECK (kind IN ('note', 'file')),
  CONSTRAINT radar_context_sources_title_check CHECK (CHAR_LENGTH(title) BETWEEN 1 AND 160),
  CONSTRAINT radar_context_sources_topic_check CHECK (topic IN ('business', 'offer', 'customers', 'process', 'goals', 'numbers', 'rules', 'words', 'other')),
  CONSTRAINT radar_context_sources_file_name_check CHECK (file_name IS NULL OR CHAR_LENGTH(file_name) BETWEEN 1 AND 200),
  CONSTRAINT radar_context_sources_file_type_check CHECK (file_type IS NULL OR file_type IN ('pdf', 'docx', 'pptx', 'xlsx', 'csv', 'txt', 'md', 'json', 'html')),
  CONSTRAINT radar_context_sources_size_check CHECK (size_bytes IS NULL OR size_bytes >= 0),
  CONSTRAINT radar_context_sources_chars_check CHECK (text_chars >= 0),
  CONSTRAINT radar_context_sources_masked_check CHECK (masked >= 0),
  CONSTRAINT radar_context_sources_version_check CHECK (version >= 1),
  CONSTRAINT radar_context_sources_created_by_fk FOREIGN KEY (created_by) REFERENCES users (id) ON DELETE SET NULL,
  INDEX radar_context_sources_topic_idx (topic)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS radar_context_chunks (
  id         BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  source_id  BIGINT NOT NULL,
  seq        INT NOT NULL,
  `text`     TEXT NOT NULL,
  CONSTRAINT radar_context_chunks_seq_check CHECK (seq >= 0),
  CONSTRAINT radar_context_chunks_text_check CHECK (CHAR_LENGTH(`text`) BETWEEN 1 AND 2000),
  CONSTRAINT radar_context_chunks_source_fk FOREIGN KEY (source_id) REFERENCES radar_context_sources (id) ON DELETE CASCADE,
  UNIQUE KEY radar_context_chunks_source_seq (source_id, seq),
  -- Postgres: a tsvector column with a GIN index. MySQL: full-text search on the text (MATCH ... AGAINST).
  FULLTEXT INDEX radar_context_chunks_text_ft (`text`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- News items already shown to the News Scout, so the same story is not weighed every day.
CREATE TABLE IF NOT EXISTS radar_news_seen (
  url_key  VARCHAR(300) NOT NULL PRIMARY KEY,
  title    VARCHAR(300) NOT NULL,
  seen_at  DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  CONSTRAINT radar_news_seen_url_key_check CHECK (CHAR_LENGTH(url_key) BETWEEN 1 AND 300),
  CONSTRAINT radar_news_seen_title_check CHECK (CHAR_LENGTH(title) <= 300),
  INDEX radar_news_seen_at_idx (seen_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- The three Radar automations the app expects (Postgres migrations 005 and 007). Off until a person tests them.
INSERT IGNORE INTO radar_automations (id, max_cards_per_run) VALUES
  ('outside_cards', 3),
  ('inside_cards', 3),
  ('news_signals', 5);

-- ------------------------------------------------------------------ 008: the Architecture Agent
-- FlightDeck keeps who started which design, for which request, and a copy of where each run stands. The agent
-- itself keeps the conversation and the document.

CREATE TABLE IF NOT EXISTS architecture_runs (
  id                   VARCHAR(24) NOT NULL PRIMARY KEY,
  title                VARCHAR(120) NOT NULL,
  -- The FlightDeck request it designs for, eg TDRF-1065; NULL for a design started on its own.
  request_ref          VARCHAR(20) NULL,
  -- The idempotency key the agent knows the run by: a retried start returns the same run, never a second paid one.
  upstream_request_id  VARCHAR(200) NOT NULL UNIQUE,
  -- The agent's session id, once the agent has answered the start.
  session_id           VARCHAR(200) NULL UNIQUE,
  -- Exactly what was sent to start it (requirements already cleaned of personal details).
  brief                JSON NOT NULL,
  status               VARCHAR(16) NOT NULL DEFAULT 'starting',
  -- Set while a turn is out with the agent; cleared when it comes back.
  busy_since           DATETIME(3) NULL,
  last_error           TEXT NULL,
  doc_version          INT NOT NULL DEFAULT 0,
  -- The tech lead's decision on the current document.
  decision             VARCHAR(20) NULL,
  started_by           INT NULL,
  started_by_name      VARCHAR(120) NOT NULL,
  created_at           DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at           DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  CONSTRAINT architecture_runs_id_check CHECK (REGEXP_LIKE(id, '^arch-[a-z0-9]{8,16}$', 'c')),
  CONSTRAINT architecture_runs_title_check CHECK (CHAR_LENGTH(title) BETWEEN 1 AND 120),
  CONSTRAINT architecture_runs_request_ref_check CHECK (request_ref IS NULL OR REGEXP_LIKE(request_ref, '^[A-Z]{2,10}-[0-9]{1,6}$', 'c')),
  CONSTRAINT architecture_runs_status_check CHECK (status IN ('starting', 'working', 'awaiting_input', 'completed', 'failed')),
  CONSTRAINT architecture_runs_decision_check CHECK (decision IS NULL OR decision IN ('approved', 'changes_requested', 'rejected')),
  CONSTRAINT architecture_runs_started_by_fk FOREIGN KEY (started_by) REFERENCES users (id) ON DELETE SET NULL,
  INDEX architecture_runs_recent_idx (updated_at DESC),
  INDEX architecture_runs_request_idx (request_ref)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- ------------------------------------------------------------------ 009, 010: requests raised to FlightDeck's agents
-- POA (through its agent in Open WebUI) holds each request itself; FlightDeck keeps who asked, the last status it
-- saw (so the list needs no AI call), and what happened to the request, in order.

CREATE TABLE IF NOT EXISTS poa_requests (
  request_id    VARCHAR(20) NOT NULL PRIMARY KEY,
  title         VARCHAR(200) NOT NULL,
  asked_by      INT NULL,
  asked_by_name VARCHAR(120) NOT NULL,
  status        VARCHAR(60) NOT NULL DEFAULT '',
  stage         VARCHAR(120) NOT NULL DEFAULT '',
  summary       VARCHAR(1000) NOT NULL DEFAULT '',
  needs_people  BOOLEAN NOT NULL DEFAULT FALSE,
  created_at    DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  seen_at       DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  CONSTRAINT poa_requests_id_check CHECK (REGEXP_LIKE(request_id, '^RUN-[A-Z0-9]{4,16}$', 'c')),
  CONSTRAINT poa_requests_title_check CHECK (CHAR_LENGTH(title) BETWEEN 1 AND 200),
  CONSTRAINT poa_requests_asked_by_name_check CHECK (CHAR_LENGTH(asked_by_name) BETWEEN 1 AND 120),
  CONSTRAINT poa_requests_asked_by_fk FOREIGN KEY (asked_by) REFERENCES users (id) ON DELETE SET NULL,
  INDEX poa_requests_asked_by_idx (asked_by),
  INDEX poa_requests_created_idx (created_at DESC)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Raised, answered, decided (approve, reject, changes...), cancelled, and each move the request made. Notes and
-- reasons are the cleaned words sent on (no email addresses, phone numbers, Aadhaar or PAN).
CREATE TABLE IF NOT EXISTS poa_request_events (
  id            BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  request_id    VARCHAR(20) NOT NULL,
  `at`          DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  actor_id      INT NULL,
  actor_name    VARCHAR(120) NOT NULL DEFAULT '',
  kind          VARCHAR(10) NOT NULL,
  question_kind VARCHAR(60) NOT NULL DEFAULT '',
  question      VARCHAR(500) NOT NULL DEFAULT '',
  decision      VARCHAR(500) NOT NULL DEFAULT '',
  note          VARCHAR(4000) NOT NULL DEFAULT '',
  CONSTRAINT poa_request_events_kind_check CHECK (kind IN ('raised', 'answered', 'decided', 'cancelled', 'moved')),
  CONSTRAINT poa_request_events_request_fk FOREIGN KEY (request_id) REFERENCES poa_requests (request_id) ON DELETE CASCADE,
  CONSTRAINT poa_request_events_actor_fk FOREIGN KEY (actor_id) REFERENCES users (id) ON DELETE SET NULL,
  INDEX poa_request_events_request_idx (request_id, `at`),
  INDEX poa_request_events_at_idx (`at` DESC)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
