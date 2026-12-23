import type { Queryable } from '../db/db.js';
import { SUPER_ADMIN, type Role, type SeatAccount } from './seats.js';

/** Data access for accounts. Every value is a bound parameter. */

export interface UserRow {
  id: number;
  username: string;
  display_name: string;
  role: Role;
  persona_id: string | null;
  password_hash: string;
  active: boolean;
  /** Worked out by the database against its own clock. */
  locked: boolean;
  locked_until: Date | null;
  must_change_password: boolean;
}

/** What the API ever says about an account. Never the hash. */
export interface PublicUser {
  id: number;
  username: string;
  displayName: string;
  role: Role;
  personaId: string | null;
  superAdmin: boolean;
  /** Signed in with a one-time password from the super admin: must choose their own before anything else. */
  mustChangePassword: boolean;
}

export function toPublicUser(row: Pick<UserRow, 'id' | 'username' | 'display_name' | 'role' | 'persona_id'> & { must_change_password?: boolean | number }): PublicUser {
  return {
    id: row.id,
    username: row.username,
    displayName: row.display_name,
    role: row.role,
    personaId: row.persona_id,
    superAdmin: row.role === SUPER_ADMIN,
    mustChangePassword: Boolean(row.must_change_password),
  };
}

/** A sign-in account (a seat or the super admin), as against a person synced from ZingHR. */
export const IS_ACCOUNT = 'role IS NOT NULL AND password_hash IS NOT NULL';

const USER_COLUMNS = `id, username, display_name, role, persona_id, password_hash, active, locked_until, must_change_password,
  (locked_until IS NOT NULL AND locked_until > NOW(3)) AS locked`;

/** MySQL answers a comparison as 1 or 0: read it as true or false. */
const asUser = (r: UserRow): UserRow => ({ ...r, locked: Boolean(r.locked), must_change_password: Boolean(r.must_change_password) });

export async function findUserByUsername(db: Queryable, username: string): Promise<UserRow | null> {
  // Sign-in accounts only: a person synced from ZingHR has no role and no password, and is never found here.
  const { rows } = await db.query<UserRow>(`SELECT ${USER_COLUMNS} FROM users WHERE username = $1 AND ${IS_ACCOUNT}`, [username]);
  return rows[0] ? asUser(rows[0]) : null;
}

/** NOW(3) less the milliseconds in parameter n. */
const MS_AGO = (n: number): string => `DATE_SUB(NOW(3), INTERVAL $${n} * 1000 MICROSECOND)`;

/**
 * Books one sign-in attempt before the password is checked, in one atomic UPDATE, so guesses sent
 * in parallel cannot slip past the limit. Failures older than windowMs no longer count. False when
 * the account is locked or its attempts are used up. (MySQL sets columns left to right: failed_logins
 * reads last_failed_at before it is moved on.)
 */
export async function reserveLoginAttempt(db: Queryable, id: number, maxFailures: number, windowMs: number): Promise<boolean> {
  const stale = `(last_failed_at IS NULL OR last_failed_at < ${MS_AGO(3)})`;
  const { affectedRows } = await db.query(
    `UPDATE users SET
       failed_logins  = CASE WHEN ${stale} THEN 1 ELSE failed_logins + 1 END,
       last_failed_at = NOW(3),
       updated_at     = NOW(3)
     WHERE id = $1
       AND (locked_until IS NULL OR locked_until <= NOW(3))
       AND (failed_logins < $2 OR ${stale})`,
    [id, maxFailures, windowMs],
  );
  return affectedRows > 0;
}

/** The stored hash for one active account, to check its current password. */
export async function findPasswordHash(db: Queryable, id: number): Promise<string | null> {
  const { rows } = await db.query<{ password_hash: string }>(`SELECT password_hash FROM users WHERE id = $1 AND active AND ${IS_ACCOUNT}`, [id]);
  return rows[0]?.password_hash ?? null;
}

/** The booked attempt had a wrong password. At the limit the account locks for lockMs and the count starts again. */
export async function recordFailedLogin(db: Queryable, id: number, maxFailures: number, lockMs: number): Promise<{ locked: boolean }> {
  await db.query(
    `UPDATE users SET
       locked_until  = CASE WHEN failed_logins >= $2 THEN DATE_ADD(NOW(3), INTERVAL $3 * 1000 MICROSECOND) ELSE locked_until END,
       failed_logins = CASE WHEN failed_logins >= $2 THEN 0 ELSE failed_logins END,
       updated_at    = NOW(3)
     WHERE id = $1`,
    [id, maxFailures, lockMs],
  );
  const { rows } = await db.query<{ locked: number }>('SELECT (locked_until IS NOT NULL AND locked_until > NOW(3)) AS locked FROM users WHERE id = $1', [id]);
  return { locked: Boolean(rows[0]?.locked) };
}

export async function recordSuccessfulLogin(db: Queryable, id: number): Promise<void> {
  await db.query(
    'UPDATE users SET failed_logins = 0, last_failed_at = NULL, locked_until = NULL, last_login_at = NOW(3), updated_at = NOW(3) WHERE id = $1',
    [id],
  );
}

/**
 * Creates the seat's account, or updates its name, role and seat. The password is set only on
 * create, unless resetPassword is true (then the lock and failure count clear too).
 */
export async function upsertSeatAccount(
  db: Queryable,
  account: SeatAccount,
  passwordHash: string,
  resetPassword: boolean,
): Promise<{ id: number; outcome: 'created' | 'updated' }> {
  const { rows } = await db.query<{ id: number }>('SELECT id FROM users WHERE username = $1 FOR UPDATE', [account.username]);
  const found = rows[0];
  if (!found) {
    const { insertId } = await db.query(
      'INSERT INTO users (username, display_name, role, persona_id, password_hash) VALUES ($1, $2, $3, $4, $5)',
      [account.username, account.displayName, account.role, account.personaId, passwordHash],
    );
    return { id: insertId, outcome: 'created' };
  }
  await db.query(
    resetPassword
      ? `UPDATE users SET display_name = $2, role = $3, persona_id = $4, password_hash = $5, password_changed_at = NOW(3),
           failed_logins = 0, last_failed_at = NULL, locked_until = NULL, updated_at = NOW(3) WHERE id = $1`
      : 'UPDATE users SET display_name = $2, role = $3, persona_id = $4, updated_at = NOW(3) WHERE id = $1',
    [found.id, account.displayName, account.role, account.personaId, ...(resetPassword ? [passwordHash] : [])],
  );
  return { id: found.id, outcome: 'updated' };
}

/** New password for one account; clears its lock. Returns the account id, or null if there is no such account. */
export async function setPassword(db: Queryable, username: string, passwordHash: string): Promise<number | null> {
  const { rows } = await db.query<{ id: number }>(`SELECT id FROM users WHERE username = $1 AND ${IS_ACCOUNT}`, [username]);
  const id = rows[0]?.id;
  if (id === undefined) return null;
  await db.query(
    'UPDATE users SET password_hash = $2, must_change_password = FALSE, password_changed_at = NOW(3), failed_logins = 0, last_failed_at = NULL, locked_until = NULL, updated_at = NOW(3) WHERE id = $1',
    [id, passwordHash],
  );
  return id;
}

export interface AccountSummary extends PublicUser {
  active: boolean;
  locked: boolean;
  lastLoginAt: string | null;
}

/** Every sign-in account, for the super admin. No hashes. People synced from ZingHR are listed by listPeople. */
export async function listAccounts(db: Queryable): Promise<AccountSummary[]> {
  const { rows } = await db.query<Pick<UserRow, 'id' | 'username' | 'display_name' | 'role' | 'persona_id' | 'active' | 'locked'> & { last_login_at: Date | null }>(
    `SELECT id, username, display_name, role, persona_id, active, last_login_at,
            (locked_until IS NOT NULL AND locked_until > NOW(3)) AS locked
       FROM users WHERE ${IS_ACCOUNT} ORDER BY id`,
  );
  return rows.map((r) => ({
    ...toPublicUser(r),
    active: r.active,
    locked: Boolean(r.locked),
    lastLoginAt: r.last_login_at ? new Date(r.last_login_at).toISOString() : null,
  }));
}

export async function countUsers(db: Queryable): Promise<number> {
  const { rows } = await db.query<{ n: number }>(`SELECT COUNT(*) AS n FROM users WHERE ${IS_ACCOUNT}`);
  return Number(rows[0]?.n ?? 0);
}
