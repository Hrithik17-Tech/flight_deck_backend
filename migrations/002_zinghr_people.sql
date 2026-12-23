-- People from ZingHR, TLE's HR system, in the users table (Postgres: migrations/postgres/011_zinghr_people.sql).
--
-- A row is now one of two things:
--   a sign-in account  role and password set, as before (the seats and the super admin)
--   a person from HR   employee_code set, no role and no password: they are listed, and cannot sign in
-- employee_code is unique, so a sync updates a person who is already here and never adds them twice.
--
-- MySQL cannot undo DDL, so each step checks first and is skipped if it is already done: a run cut off part-way
-- finishes on the next start.

-- Step 1: role and password may be empty (for a person from HR), and the seat rule allows that.
SET @todo = (SELECT COUNT(*) FROM information_schema.columns
              WHERE table_schema = DATABASE() AND table_name = 'users' AND column_name = 'password_hash' AND is_nullable = 'NO');
SET @sql = IF(@todo > 0,
  'ALTER TABLE users MODIFY role VARCHAR(20) NULL, MODIFY password_hash TEXT NULL, DROP CHECK seat_matches_role,
     ADD CONSTRAINT seat_matches_role_or_person CHECK (role IS NULL OR (role = ''super_admin'') = (persona_id IS NULL))',
  'DO 0');
PREPARE step FROM @sql;
EXECUTE step;
DEALLOCATE PREPARE step;

-- Step 2: the people columns, the unique employee code, and the rule that a row is an account or a person.
SET @todo = (SELECT COUNT(*) = 0 FROM information_schema.columns
              WHERE table_schema = DATABASE() AND table_name = 'users' AND column_name = 'employee_code');
SET @sql = IF(@todo,
  'ALTER TABLE users
     ADD COLUMN employee_code            VARCHAR(32)  NULL,
     ADD COLUMN email                    VARCHAR(254) NULL,
     ADD COLUMN department               VARCHAR(200) NULL,
     ADD COLUMN sub_department           VARCHAR(200) NULL,
     ADD COLUMN designation              VARCHAR(200) NULL,
     ADD COLUMN grade                    VARCHAR(60)  NULL,
     ADD COLUMN employment_status        VARCHAR(60)  NULL,
     ADD COLUMN reporting_manager_name   VARCHAR(200) NULL,
     ADD COLUMN reporting_manager_code   VARCHAR(32)  NULL,
     ADD COLUMN reporting_manager_email  VARCHAR(254) NULL,
     ADD COLUMN attribute_type_unit_code VARCHAR(40)  NULL,
     ADD COLUMN hr_synced_at             DATETIME(3)  NULL,
     ADD CONSTRAINT users_employee_code_key UNIQUE (employee_code),
     ADD CONSTRAINT users_employee_code_check CHECK (employee_code IS NULL OR REGEXP_LIKE(employee_code, ''^[A-Za-z0-9._/-]{1,32}$'', ''c'')),
     ADD CONSTRAINT users_email_check CHECK (email IS NULL OR CHAR_LENGTH(email) BETWEEN 3 AND 254),
     ADD CONSTRAINT users_company_check CHECK (attribute_type_unit_code IS NULL OR attribute_type_unit_code IN (''TeamLeaseEdtechLimited'', ''TeamLeaseEdTechFoundation'')),
     ADD CONSTRAINT account_or_person CHECK (
       (role IS NOT NULL AND password_hash IS NOT NULL)
       OR (role IS NULL AND password_hash IS NULL AND persona_id IS NULL AND employee_code IS NOT NULL)),
     ADD INDEX users_people_idx (display_name)',
  'DO 0');
PREPARE step FROM @sql;
EXECUTE step;
DEALLOCATE PREPARE step;
