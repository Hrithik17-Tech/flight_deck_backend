import type { Queryable } from '../db/db.js';
import type { UserRow } from '../users/usersRepo.js';

/** Sign-in sessions, found by the SHA-256 of the browser's token. */

export interface SessionUser extends Pick<UserRow, 'id' | 'username' | 'display_name' | 'role' | 'persona_id'> {
  expires_at: Date;
}

export async function createSession(
  db: Queryable,
  s: { userId: number; tokenHash: string; ttlMs: number; ip?: string; userAgent?: string },
): Promise<{ expiresAt: Date }> {
  const { rows } = await db.query<{ expires_at: Date }>(
    `INSERT INTO sessions (token_hash, user_id, expires_at, ip, user_agent)
     VALUES ($1, $2, now() + ($3::bigint * interval '1 millisecond'), $4, $5)
     RETURNING expires_at`,
    [s.tokenHash, s.userId, s.ttlMs, s.ip ?? null, s.userAgent?.slice(0, 300) ?? null],
  );
  const expiresAt = rows[0]?.expires_at;
  if (!expiresAt) throw new Error('The session was not saved.');
  return { expiresAt: new Date(expiresAt) };
}

/** The account behind a live session: not expired, not signed out, account still active. */
export async function findSessionUser(db: Queryable, tokenHash: string): Promise<SessionUser | null> {
  const { rows } = await db.query<SessionUser>(
    `SELECT u.id, u.username, u.display_name, u.role, u.persona_id, s.expires_at
       FROM sessions s JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = $1 AND s.revoked_at IS NULL AND s.expires_at > now() AND u.active`,
    [tokenHash],
  );
  return rows[0] ?? null;
}

export async function revokeSession(db: Queryable, tokenHash: string): Promise<void> {
  await db.query('UPDATE sessions SET revoked_at = now() WHERE token_hash = $1 AND revoked_at IS NULL', [tokenHash]);
}

/** Signs an account out everywhere, eg after its password changes. */
export async function revokeUserSessions(db: Queryable, userId: number): Promise<number> {
  const { rows } = await db.query<{ n: number }>(
    `WITH done AS (UPDATE sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL RETURNING 1)
     SELECT count(*)::int AS n FROM done`,
    [userId],
  );
  return rows[0]?.n ?? 0;
}

/** Signs an account out everywhere except the session in use, eg after it changes its own password. */
export async function revokeOtherSessions(db: Queryable, userId: number, keepTokenHash: string): Promise<number> {
  const { rows } = await db.query<{ n: number }>(
    `WITH done AS (UPDATE sessions SET revoked_at = now() WHERE user_id = $1 AND token_hash <> $2 AND revoked_at IS NULL RETURNING 1)
     SELECT count(*)::int AS n FROM done`,
    [userId, keepTokenHash],
  );
  return rows[0]?.n ?? 0;
}

/** Drops sessions that ended over a week ago, so the table stays small. */
export async function purgeOldSessions(db: Queryable): Promise<void> {
  await db.query(`DELETE FROM sessions WHERE expires_at < now() - interval '7 days' OR revoked_at < now() - interval '7 days'`);
}
