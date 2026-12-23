import { randomBytes } from 'node:crypto';
import type { Queryable } from '../db/db.js';
import type { Decision, RunStatus, StartInput } from './archRules.js';

/** architecture_runs: who started which design, for which request, and a copy of where it stands. */

export interface ArchRunRow {
  id: string;
  title: string;
  request_ref: string | null;
  upstream_request_id: string;
  session_id: string | null;
  brief: StartInput;
  status: RunStatus;
  busy_since: Date | null;
  last_error: string | null;
  doc_version: number;
  decision: Decision | null;
  started_by: number | null;
  started_by_name: string;
  created_at: Date;
  updated_at: Date;
}

export interface ArchRunSummary {
  id: string;
  title: string;
  requestRef: string | null;
  status: RunStatus;
  docVersion: number;
  decision: Decision | null;
  startedBy: { id: number | null; name: string };
  error?: string;
  createdAt: string;
  updatedAt: string;
}

export const newRunId = (): string => `arch-${randomBytes(5).toString('hex')}`;

const COLUMNS = 'id, title, request_ref, upstream_request_id, session_id, brief, status, busy_since, last_error, doc_version, decision, started_by, started_by_name, created_at, updated_at';

export function toSummary(r: ArchRunRow, status: RunStatus = r.status): ArchRunSummary {
  return {
    id: r.id,
    title: r.title,
    requestRef: r.request_ref,
    status,
    docVersion: r.doc_version,
    decision: r.decision,
    startedBy: { id: r.started_by, name: r.started_by_name },
    ...(r.last_error ? { error: r.last_error } : {}),
    createdAt: new Date(r.created_at).toISOString(),
    updatedAt: new Date(r.updated_at).toISOString(),
  };
}

export async function insertRun(
  db: Queryable,
  run: { id: string; input: StartInput; startedBy: { id: number; name: string } },
): Promise<ArchRunRow> {
  await db.query(
    `INSERT INTO architecture_runs (id, title, request_ref, upstream_request_id, brief, status, busy_since, started_by, started_by_name)
     VALUES ($1, $2, $3, $4, $5, 'starting', NOW(3), $6, $7)`,
    [run.id, run.input.title, run.input.requestRef ?? null, `FD-${run.id}`, JSON.stringify(run.input), run.startedBy.id, run.startedBy.name],
  );
  const row = await findRun(db, run.id);
  if (!row) throw new Error('insert returned no row');
  return row;
}

export async function findRun(db: Queryable, id: string): Promise<ArchRunRow | null> {
  const { rows } = await db.query<ArchRunRow>(`SELECT ${COLUMNS} FROM architecture_runs WHERE id = $1`, [id]);
  return rows[0] ?? null;
}

export async function listRuns(db: Queryable, limit = 50): Promise<ArchRunRow[]> {
  const { rows } = await db.query<ArchRunRow>(`SELECT ${COLUMNS} FROM architecture_runs ORDER BY updated_at DESC LIMIT $1`, [limit]);
  return rows;
}

export async function countStartsToday(db: Queryable): Promise<number> {
  // "Today" in India, where everyone using FlightDeck works.
  // India is UTC+5:30 all year (no summer time), so a fixed offset is exact.
  const { rows } = await db.query<{ n: number }>(
    `SELECT COUNT(*) AS n FROM architecture_runs
     WHERE DATE(created_at + INTERVAL 330 MINUTE) = DATE(NOW(3) + INTERVAL 330 MINUTE)`,
  );
  return Number(rows[0]?.n ?? 0);
}

/**
 * Claims the run for one turn. False when another turn is still out (and not stale), so two
 * people pressing at once never send the agent two turns.
 */
export async function claimTurn(db: Queryable, id: string, staleMs: number): Promise<boolean> {
  const { affectedRows } = await db.query(
    `UPDATE architecture_runs SET busy_since = NOW(3), last_error = NULL, updated_at = NOW(3)
     WHERE id = $1 AND (busy_since IS NULL OR busy_since < DATE_SUB(NOW(3), INTERVAL $2 * 1000 MICROSECOND))`,
    [id, staleMs],
  );
  return affectedRows > 0;
}

export async function setSession(db: Queryable, id: string, sessionId: string): Promise<void> {
  await db.query('UPDATE architecture_runs SET session_id = $2, updated_at = NOW(3) WHERE id = $1', [id, sessionId]);
}

/** A turn came back: the run is free again, with the reason if it failed. */
export async function finishTurn(db: Queryable, id: string, error: string | null): Promise<void> {
  await db.query('UPDATE architecture_runs SET busy_since = NULL, last_error = $2, updated_at = NOW(3) WHERE id = $1', [id, error]);
}

/**
 * A turn that never came back (the server restarted, or the call was lost): the run is freed and shown as
 * failed, so Try again appears. Only a claim older than staleMs, so a fresh turn is never touched.
 */
export async function failStale(db: Queryable, id: string, staleMs: number, reason: string): Promise<boolean> {
  const { affectedRows } = await db.query(
    `UPDATE architecture_runs SET busy_since = NULL, last_error = $3, status = 'failed', updated_at = NOW(3)
     WHERE id = $1 AND busy_since IS NOT NULL AND busy_since < DATE_SUB(NOW(3), INTERVAL $2 * 1000 MICROSECOND)`,
    [id, staleMs, reason],
  );
  return affectedRows > 0;
}

/** Keeps the list's copy of where the run stands in step with the agent. */
export async function syncState(db: Queryable, id: string, s: { status: RunStatus; docVersion: number; decision: Decision | null }): Promise<void> {
  await db.query(
    // MySQL sets columns left to right, so updated_at is worked out first, against the old values.
    `UPDATE architecture_runs SET
       updated_at = CASE WHEN status <> $2 OR doc_version <> $3 OR NOT (decision <=> $4) THEN NOW(3) ELSE updated_at END,
       status = $2, doc_version = $3, decision = $4
     WHERE id = $1`,
    [id, s.status, s.docVersion, s.decision],
  );
}
