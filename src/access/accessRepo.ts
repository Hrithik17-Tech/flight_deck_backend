import { revokeUserSessions } from '../auth/sessionsRepo.js';
import type { Db, Queryable } from '../db/db.js';
import { SUPER_ADMIN, type Role } from '../users/seats.js';
import { isScreenId, seatForRole, type ScreenId } from './screens.js';

/** Users & Access: everyone in the users table, sign-in for them, and who sees which screen. Super admin only. */

export interface DirectoryEntry {
  id: number;
  username: string;
  displayName: string;
  /** seat: one of the 12 seeded accounts; employee: from ZingHR; super_admin. */
  kind: 'super_admin' | 'seat' | 'employee';
  role: Role | null;
  personaId: string | null;
  /** Can sign in now: has a role and a password, and is switched on. */
  canSignIn: boolean;
  hasSignIn: boolean;
  active: boolean;
  locked: boolean;
  mustChangePassword: boolean;
  lastLoginAt: string | null;
  employeeCode: string | null;
  email: string | null;
  department: string | null;
  designation: string | null;
  company: string | null;
  employmentStatus: string | null;
}

interface DirectoryRow {
  id: number;
  username: string;
  display_name: string;
  role: Role | null;
  persona_id: string | null;
  has_sign_in: number;
  active: boolean;
  locked: number;
  must_change_password: boolean;
  last_login_at: Date | null;
  employee_code: string | null;
  email: string | null;
  department: string | null;
  designation: string | null;
  attribute_type_unit_code: string | null;
  employment_status: string | null;
}

const DIRECTORY_COLS = `id, username, display_name, role, persona_id, (role IS NOT NULL AND password_hash IS NOT NULL) AS has_sign_in,
  active, (locked_until IS NOT NULL AND locked_until > NOW(3)) AS locked, must_change_password, last_login_at,
  employee_code, email, department, designation, attribute_type_unit_code, employment_status`;

const toEntry = (r: DirectoryRow): DirectoryEntry => {
  const hasSignIn = Boolean(r.has_sign_in);
  return {
    id: r.id,
    username: r.username,
    displayName: r.display_name,
    kind: r.role === SUPER_ADMIN ? 'super_admin' : r.employee_code ? 'employee' : 'seat',
    role: r.role,
    personaId: r.persona_id,
    canSignIn: hasSignIn && Boolean(r.active),
    hasSignIn,
    active: Boolean(r.active),
    locked: Boolean(r.locked),
    mustChangePassword: Boolean(r.must_change_password),
    lastLoginAt: r.last_login_at ? new Date(r.last_login_at).toISOString() : null,
    employeeCode: r.employee_code,
    email: r.email,
    department: r.department,
    designation: r.designation,
    company: r.attribute_type_unit_code,
    employmentStatus: r.employment_status,
  };
};

/** Everyone: the super admin, the seats, then people with sign-in, then the rest, each by name. */
export async function listDirectory(db: Queryable): Promise<DirectoryEntry[]> {
  const { rows } = await db.query<DirectoryRow>(
    `SELECT ${DIRECTORY_COLS} FROM users
      ORDER BY role = 'super_admin' DESC, employee_code IS NULL DESC, (role IS NOT NULL) DESC, display_name, id`,
  );
  return rows.map(toEntry);
}

export async function findEntry(db: Queryable, id: number): Promise<DirectoryEntry | null> {
  const { rows } = await db.query<DirectoryRow>(`SELECT ${DIRECTORY_COLS} FROM users WHERE id = $1`, [id]);
  return rows[0] ? toEntry(rows[0]) : null;
}

export class AccessError extends Error {
  constructor(
    readonly status: 400 | 404 | 409,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

async function lockedEntry(db: Queryable, id: number): Promise<DirectoryEntry> {
  const { rows } = await db.query<DirectoryRow>(`SELECT ${DIRECTORY_COLS} FROM users WHERE id = $1 FOR UPDATE`, [id]);
  if (!rows[0]) throw new AccessError(404, 'not_found', 'No such person.');
  const e = toEntry(rows[0]);
  if (e.kind === 'super_admin') throw new AccessError(409, 'super_admin', 'The super admin account cannot be changed here.');
  return e;
}

/**
 * Gives a person a role. For an employee without sign-in this also gives sign-in, with the one-time password
 * whose hash is passed: they must choose their own at first sign-in. Someone who already signs in keeps their
 * password and moves to the new role's seat; their sessions end so the app picks up the new role.
 */
export async function setRole(db: Db, id: number, role: Exclude<Role, 'super_admin'>, oneTimeHash: string | null): Promise<{ entry: DirectoryEntry; gaveSignIn: boolean }> {
  return db.transaction(async (tx) => {
    const e = await lockedEntry(tx, id);
    const gaveSignIn = !e.hasSignIn;
    if (gaveSignIn) {
      if (e.kind !== 'employee') throw new AccessError(409, 'no_sign_in', 'Only an employee from ZingHR can be given sign-in here.');
      if (e.employmentStatus !== 'Active') throw new AccessError(409, 'not_active', `${e.displayName} is ${e.employmentStatus ?? 'not Active'} in ZingHR: only Active employees can sign in.`);
      if (!oneTimeHash) throw new Error('a one-time password is needed to give sign-in');
      await tx.query(
        `UPDATE users SET role = $2, persona_id = $3, password_hash = $4, must_change_password = TRUE, active = TRUE,
                failed_logins = 0, last_failed_at = NULL, locked_until = NULL, password_changed_at = NOW(3), updated_at = NOW(3)
          WHERE id = $1`,
        [id, role, seatForRole(role), oneTimeHash],
      );
    } else {
      await tx.query('UPDATE users SET role = $2, persona_id = $3, updated_at = NOW(3) WHERE id = $1', [id, role, seatForRole(role)]);
      await revokeUserSessions(tx, id);
    }
    return { entry: (await findEntry(tx, id))!, gaveSignIn };
  });
}

/** Switches sign-in on or off. Off ends every session at once. An employee who has left cannot be switched on. */
export async function setActive(db: Db, id: number, active: boolean): Promise<DirectoryEntry> {
  return db.transaction(async (tx) => {
    const e = await lockedEntry(tx, id);
    if (!e.hasSignIn) throw new AccessError(409, 'no_sign_in', `${e.displayName} has no sign-in yet: give them a role first.`);
    if (active && e.kind === 'employee' && e.employmentStatus !== 'Active') {
      throw new AccessError(409, 'not_active', `${e.displayName} is ${e.employmentStatus ?? 'not Active'} in ZingHR, so cannot be switched on.`);
    }
    await tx.query('UPDATE users SET active = $2, updated_at = NOW(3) WHERE id = $1', [id, active]);
    if (!active) await revokeUserSessions(tx, id);
    return (await findEntry(tx, id))!;
  });
}

/** A new one-time password (its hash): the person must change it at next sign-in, and is signed out now. */
export async function resetToOneTimePassword(db: Db, id: number, oneTimeHash: string): Promise<DirectoryEntry> {
  return db.transaction(async (tx) => {
    const e = await lockedEntry(tx, id);
    if (!e.hasSignIn) throw new AccessError(409, 'no_sign_in', `${e.displayName} has no sign-in yet: give them a role first.`);
    await tx.query(
      `UPDATE users SET password_hash = $2, must_change_password = TRUE, failed_logins = 0, last_failed_at = NULL, locked_until = NULL,
              password_changed_at = NOW(3), updated_at = NOW(3) WHERE id = $1`,
      [id, oneTimeHash],
    );
    await revokeUserSessions(tx, id);
    return (await findEntry(tx, id))!;
  });
}

/** Takes an employee's sign-in away completely (role and password cleared); they stay in the People list. */
export async function removeSignIn(db: Db, id: number): Promise<DirectoryEntry> {
  return db.transaction(async (tx) => {
    const e = await lockedEntry(tx, id);
    if (e.kind !== 'employee') throw new AccessError(409, 'seat', 'A seat account can be switched off, not removed.');
    await tx.query(
      `UPDATE users SET role = NULL, persona_id = NULL, password_hash = NULL, must_change_password = FALSE,
              active = (employment_status = 'Active'), updated_at = NOW(3) WHERE id = $1`,
      [id],
    );
    await revokeUserSessions(tx, id);
    await tx.query("DELETE FROM screen_access WHERE subject_kind = 'user' AND subject = $1", [String(id)]);
    return (await findEntry(tx, id))!;
  });
}

// ---------------------------------------------------------------- screen access

export interface AccessRules {
  /** role → screen → open (true) or closed (false). Only what the super admin changed. */
  roles: Record<string, Partial<Record<ScreenId, boolean>>>;
  /** user id → screen → open or closed. */
  users: Record<string, Partial<Record<ScreenId, boolean>>>;
}

export async function listAccessRules(db: Queryable): Promise<AccessRules> {
  const { rows } = await db.query<{ subject_kind: 'role' | 'user'; subject: string; screen_id: string; allowed: boolean }>(
    'SELECT subject_kind, subject, screen_id, allowed FROM screen_access ORDER BY subject_kind, subject, screen_id',
  );
  const out: AccessRules = { roles: {}, users: {} };
  for (const r of rows) {
    if (!isScreenId(r.screen_id)) continue;
    const bucket = r.subject_kind === 'role' ? out.roles : out.users;
    (bucket[r.subject] ??= {})[r.screen_id] = Boolean(r.allowed);
  }
  return out;
}

/** open true/false sets the rule; null removes it (back to the role's setting, or the built-in rule). */
export async function setAccessRule(db: Queryable, kind: 'role' | 'user', subject: string, screen: ScreenId, open: boolean | null, by: number): Promise<void> {
  if (open === null) {
    await db.query('DELETE FROM screen_access WHERE subject_kind = $1 AND subject = $2 AND screen_id = $3', [kind, subject, screen]);
    return;
  }
  await db.query(
    `INSERT INTO screen_access (subject_kind, subject, screen_id, allowed, updated_by) VALUES ($1, $2, $3, $4, $5)
     ON DUPLICATE KEY UPDATE allowed = VALUES(allowed), updated_by = VALUES(updated_by), updated_at = NOW(3)`,
    [kind, subject, screen, open, by],
  );
}

/** What the super admin changed for this person: their role's rules, then their own on top. */
export async function screenRulesFor(db: Queryable, user: { id: number; role: Role }): Promise<Partial<Record<ScreenId, boolean>>> {
  const { rows } = await db.query<{ subject_kind: 'role' | 'user'; screen_id: string; allowed: boolean }>(
    `SELECT subject_kind, screen_id, allowed FROM screen_access
      WHERE (subject_kind = 'role' AND subject = $1) OR (subject_kind = 'user' AND subject = $2)
      ORDER BY subject_kind = 'user'`,
    [user.role, String(user.id)],
  );
  const out: Partial<Record<ScreenId, boolean>> = {};
  for (const r of rows) if (isScreenId(r.screen_id)) out[r.screen_id] = Boolean(r.allowed);
  return out;
}
