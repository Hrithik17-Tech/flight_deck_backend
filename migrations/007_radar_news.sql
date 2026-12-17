-- A third Radar automation: news_signals. Flight Control reads public news feeds for the nine outside
-- watches (M1–M9); the News Scout agent picks the items that matter for TLE and they are saved as outside
-- signals, which outside_cards then turns into cards. Only fixed feed addresses are ever fetched.

ALTER TABLE radar_automations DROP CONSTRAINT radar_automations_id_check;
ALTER TABLE radar_automations ADD CONSTRAINT radar_automations_id_check
  CHECK (id IN ('outside_cards', 'inside_cards', 'news_signals'));
INSERT INTO radar_automations (id, max_cards_per_run) VALUES ('news_signals', 5) ON CONFLICT (id) DO NOTHING;

ALTER TABLE radar_runs DROP CONSTRAINT radar_runs_job_check;
ALTER TABLE radar_runs ADD CONSTRAINT radar_runs_job_check
  CHECK (job IN ('memory', 'size', 'propose', 'lesson', 'scan', 'build_outside', 'build_inside', 'find_signals'));
ALTER TABLE radar_runs DROP CONSTRAINT run_has_its_card;
ALTER TABLE radar_runs ADD CONSTRAINT run_has_its_card
  CHECK ((job IN ('scan', 'build_outside', 'build_inside', 'find_signals')) = (idea_id IS NULL));

-- Who added a signal: a person, or the News Scout (with the run that found it).
ALTER TABLE radar_signals
  ADD COLUMN origin TEXT NOT NULL DEFAULT 'person' CHECK (origin IN ('person', 'agent')),
  ADD COLUMN origin_run BIGINT REFERENCES radar_runs (id) ON DELETE SET NULL;

-- News items already shown to the News Scout, so the same story is not weighed every day.
CREATE TABLE radar_news_seen (
  url_key  TEXT PRIMARY KEY CHECK (length(url_key) BETWEEN 1 AND 300),
  title    TEXT NOT NULL CHECK (length(title) <= 300),
  seen_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX radar_news_seen_at_idx ON radar_news_seen (seen_at);
