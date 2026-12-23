-- Users & Access (super admin only): who may sign in, with which role, and which screens each role and person sees.
--
--   users.must_change_password  set when the super admin gives someone a one-time password (an employee from ZingHR
--                               getting sign-in, or a reset); the person must choose their own before anything else.
--   screen_access               the super admin's changes to who sees which screen, over the app's built-in rules:
--                               subject_kind 'role' (subject = a role) or 'user' (subject = users.id). A person's own
--                               row wins over their role's, which wins over the built-in rule. No row: the built-in rule.
--
-- Each step checks first, so a run cut off part-way finishes on the next start (MySQL cannot undo DDL).

SET @todo = (SELECT COUNT(*) = 0 FROM information_schema.columns
              WHERE table_schema = DATABASE() AND table_name = 'users' AND column_name = 'must_change_password');
SET @sql = IF(@todo, 'ALTER TABLE users ADD COLUMN must_change_password BOOLEAN NOT NULL DEFAULT FALSE', 'DO 0');
PREPARE step FROM @sql;
EXECUTE step;
DEALLOCATE PREPARE step;

CREATE TABLE IF NOT EXISTS screen_access (
  subject_kind VARCHAR(8)  NOT NULL,
  subject      VARCHAR(40) NOT NULL,
  screen_id    VARCHAR(40) NOT NULL,
  allowed      BOOLEAN     NOT NULL,
  updated_by   INT         NULL,
  updated_at   DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (subject_kind, subject, screen_id),
  CONSTRAINT screen_access_kind_check CHECK (subject_kind IN ('role', 'user')),
  CONSTRAINT screen_access_screen_check CHECK (REGEXP_LIKE(screen_id, '^[a-z][a-z_-]{1,39}$', 'c'))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
