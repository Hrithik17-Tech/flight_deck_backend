import type { Queryable } from '../db/db.js';

/** Who did what, when: sign-ins and every Radar call. Never passwords, tokens or prompts. */

export type AuditOutcome = 'ok' | 'refused' | 'error';

export interface AuditEntry {
  action: string;
  outcome: AuditOutcome;
  userId?: number | null;
  username?: string | null;
  detail?: Readonly<Record<string, unknown>>;
  ip?: string | null;
}

export interface AuditRow {
  at: Date;
  action: string;
  outcome: AuditOutcome;
  user_id: number | null;
  username: string | null;
  detail: Record<string, unknown>;
  ip: string | null;
}

export async function writeAudit(db: Queryable, e: AuditEntry): Promise<void> {
  await db.query(
    'INSERT INTO audit_log (user_id, username, action, outcome, detail, ip) VALUES ($1, $2, $3, $4, $5, $6)',
    [e.userId ?? null, e.username?.slice(0, 32) ?? null, e.action, e.outcome, JSON.stringify(e.detail ?? {}), e.ip?.slice(0, 64) ?? null],
  );
}

export async function recentAudit(db: Queryable, limit = 50): Promise<AuditRow[]> {
  const { rows } = await db.query<AuditRow>(
    'SELECT `at`, action, outcome, user_id, username, detail, ip FROM audit_log ORDER BY id DESC LIMIT $1',
    [Math.min(Math.max(1, Math.trunc(limit)), 500)],
  );
  return rows;
}
