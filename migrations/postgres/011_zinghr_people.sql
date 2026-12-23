-- People from ZingHR, TLE's HR system, in the users table. The super admin syncs them (Admin → People → Sync).
--
-- A row is now one of two things:
--   a sign-in account  role and password set, as before (the seats and the super admin)
--   a person from HR   employee_code set, no role and no password: they are listed, and cannot sign in
-- employee_code is unique, so a sync updates a person who is already here and never adds them twice.

ALTER TABLE users ALTER COLUMN role DROP NOT NULL;
ALTER TABLE users ALTER COLUMN password_hash DROP NOT NULL;
ALTER TABLE users DROP CONSTRAINT seat_matches_role;
ALTER TABLE users ADD CONSTRAINT seat_matches_role CHECK (role IS NULL OR (role = 'super_admin') = (persona_id IS NULL));

ALTER TABLE users
  ADD COLUMN employee_code            TEXT UNIQUE CHECK (employee_code IS NULL OR employee_code ~ '^[A-Za-z0-9._/-]{1,32}$'),
  ADD COLUMN email                    TEXT CHECK (email IS NULL OR length(email) BETWEEN 3 AND 254),
  ADD COLUMN department               TEXT CHECK (department IS NULL OR length(department) <= 200),
  ADD COLUMN sub_department           TEXT CHECK (sub_department IS NULL OR length(sub_department) <= 200),
  ADD COLUMN designation              TEXT CHECK (designation IS NULL OR length(designation) <= 200),
  ADD COLUMN grade                    TEXT CHECK (grade IS NULL OR length(grade) <= 60),
  -- As ZingHR says it: Active, In Active, Serving Notice Period.
  ADD COLUMN employment_status        TEXT CHECK (employment_status IS NULL OR length(employment_status) <= 60),
  ADD COLUMN reporting_manager_name   TEXT CHECK (reporting_manager_name IS NULL OR length(reporting_manager_name) <= 200),
  ADD COLUMN reporting_manager_code   TEXT CHECK (reporting_manager_code IS NULL OR length(reporting_manager_code) <= 32),
  ADD COLUMN reporting_manager_email  TEXT CHECK (reporting_manager_email IS NULL OR length(reporting_manager_email) <= 254),
  -- The company (ZingHR's Enterprise attribute): only TLE's two are synced.
  ADD COLUMN attribute_type_unit_code TEXT CHECK (attribute_type_unit_code IS NULL OR attribute_type_unit_code IN ('TeamLeaseEdtechLimited', 'TeamLeaseEdTechFoundation')),
  -- When a sync last wrote this person's details.
  ADD COLUMN hr_synced_at             TIMESTAMPTZ;

ALTER TABLE users ADD CONSTRAINT account_or_person CHECK (
  (role IS NOT NULL AND password_hash IS NOT NULL)
  OR (role IS NULL AND password_hash IS NULL AND persona_id IS NULL AND employee_code IS NOT NULL)
);

CREATE INDEX users_people_idx ON users (display_name) WHERE employee_code IS NOT NULL;
