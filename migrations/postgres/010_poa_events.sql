-- What happened to each request raised from FlightDeck, in order: raised, answered, decided (approve, reject,
-- changes...), cancelled, and each move POA made (its status). So the person who asked sees where the request is,
-- who decided what with their words (feedback, the reason for a cancel), and is told when it moves on.
-- Notes and reasons are the cleaned words sent to POA (no email addresses, phone numbers, Aadhaar or PAN).

CREATE TABLE IF NOT EXISTS poa_request_events (
  id            BIGSERIAL PRIMARY KEY,
  request_id    TEXT NOT NULL REFERENCES poa_requests (request_id) ON DELETE CASCADE,
  at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  actor_id      INTEGER REFERENCES users (id) ON DELETE SET NULL,
  actor_name    TEXT NOT NULL DEFAULT '' CHECK (length(actor_name) <= 120),
  kind          TEXT NOT NULL CHECK (kind IN ('raised', 'answered', 'decided', 'cancelled', 'moved')),
  question_kind TEXT NOT NULL DEFAULT '' CHECK (length(question_kind) <= 60),
  question      TEXT NOT NULL DEFAULT '' CHECK (length(question) <= 500),
  decision      TEXT NOT NULL DEFAULT '' CHECK (length(decision) <= 500),
  note          TEXT NOT NULL DEFAULT '' CHECK (length(note) <= 4000)
);

CREATE INDEX IF NOT EXISTS poa_request_events_request_idx ON poa_request_events (request_id, at);
CREATE INDEX IF NOT EXISTS poa_request_events_at_idx ON poa_request_events (at DESC);
