-- FlightDeck accounts, sign-in sessions and the audit log.
-- Passwords are stored as scrypt hashes only. Session tokens are stored as SHA-256 hashes only.

CREATE TABLE users (
  id                  INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  username            TEXT NOT NULL UNIQUE CHECK (username ~ '^[a-z][a-z0-9._-]{2,31}$'),
  display_name        TEXT NOT NULL CHECK (length(display_name) BETWEEN 1 AND 80),
  -- A FlightDeck role, or super_admin (every screen, any seat, the Opportunity Radar).
  role                TEXT NOT NULL CHECK (role IN (
                        'requester', 'product_owner', 'developer', 'tech_lead', 'qa', 'manager',
                        'head_of_tech', 'finance', 'admin', 'security', 'cloud', 'super_admin')),
  -- The FlightDeck seat this account sits in (src/data/people.ts in the app). NULL: picks any seat.
  persona_id          TEXT CHECK (persona_id IS NULL OR persona_id ~ '^[a-z]{2,32}$'),
  password_hash       TEXT NOT NULL,
  active              BOOLEAN NOT NULL DEFAULT TRUE,
  -- Wrong passwords in a row, counted within a window (see LOGIN_MAX_FAILURES).
  failed_logins       INTEGER NOT NULL DEFAULT 0 CHECK (failed_logins >= 0),
  last_failed_at      TIMESTAMPTZ,
  locked_until        TIMESTAMPTZ,
  last_login_at       TIMESTAMPTZ,
  password_changed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT seat_matches_role CHECK ((role = 'super_admin') = (persona_id IS NULL))
);

CREATE TABLE sessions (
  id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  token_hash  TEXT NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  user_id     INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at  TIMESTAMPTZ NOT NULL,
  revoked_at  TIMESTAMPTZ,
  ip          TEXT,
  user_agent  TEXT
);

CREATE INDEX sessions_user_idx ON sessions (user_id);
CREATE INDEX sessions_expires_idx ON sessions (expires_at);

CREATE TABLE audit_log (
  id        BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  user_id   INTEGER REFERENCES users (id) ON DELETE SET NULL,
  username  TEXT,
  -- eg auth.login, auth.login_failed, auth.logout, radar.agent_ask, radar.memory_ask
  action    TEXT NOT NULL,
  outcome   TEXT NOT NULL CHECK (outcome IN ('ok', 'refused', 'error')),
  detail    JSONB NOT NULL DEFAULT '{}'::jsonb,
  ip        TEXT
);

CREATE INDEX audit_log_at_idx ON audit_log (at DESC);
CREATE INDEX audit_log_user_idx ON audit_log (user_id, at DESC);
