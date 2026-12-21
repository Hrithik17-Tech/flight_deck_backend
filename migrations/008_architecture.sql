-- The Architecture Agent, live: a developer or tech lead starts a design from a request marked
-- "Needs architect", answers the agent's interview, and the tech lead decides on the document (H2).
-- The agent itself is a separate app (the team's Architecture Agent on Vercel) and keeps the whole
-- conversation and the document. FlightDeck keeps who started what, for which request, and a copy of
-- where each run stands, so the list loads without asking the agent about every run.

CREATE TABLE architecture_runs (
  id                   TEXT PRIMARY KEY CHECK (id ~ '^arch-[a-z0-9]{8,16}$'),
  title                TEXT NOT NULL CHECK (char_length(title) BETWEEN 1 AND 120),
  -- The FlightDeck request it designs for, eg TDRF-1065; null for a design started on its own.
  request_ref          TEXT CHECK (request_ref IS NULL OR request_ref ~ '^[A-Z]{2,10}-[0-9]{1,6}$'),
  -- The idempotency key the agent knows the run by: a retried start returns the same run, never a second paid one.
  upstream_request_id  TEXT NOT NULL UNIQUE,
  -- The agent's session id, once the agent has answered the start.
  session_id           TEXT UNIQUE,
  -- Exactly what was sent to start it (requirements already cleaned of personal details).
  brief                JSONB NOT NULL,
  status               TEXT NOT NULL DEFAULT 'starting'
                       CHECK (status IN ('starting', 'working', 'awaiting_input', 'completed', 'failed')),
  -- Set while a turn is out with the agent (a turn can take minutes); cleared when it comes back.
  busy_since           TIMESTAMPTZ,
  last_error           TEXT,
  doc_version          INTEGER NOT NULL DEFAULT 0,
  -- The tech lead's decision on the current document: approved, changes_requested or rejected.
  decision             TEXT CHECK (decision IS NULL OR decision IN ('approved', 'changes_requested', 'rejected')),
  started_by           INTEGER REFERENCES users (id) ON DELETE SET NULL,
  started_by_name      TEXT NOT NULL,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX architecture_runs_recent_idx ON architecture_runs (updated_at DESC);
CREATE INDEX architecture_runs_request_idx ON architecture_runs (request_ref) WHERE request_ref IS NOT NULL;
