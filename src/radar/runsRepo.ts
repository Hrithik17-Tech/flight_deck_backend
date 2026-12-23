import type { Queryable } from '../db/db.js';
import type { RunJob } from './ideaRules.js';
import { iso } from './ideasRepo.js';
import type { RunContext } from './contextRules.js';
import type { CombinedAnswer } from './memoryRules.js';

/** Every agent job and project memory lookup the Radar made, with what came back. */

export const MAX_REPLY_STORED = 4_000;
export const MAX_ERROR_STORED = 500;

/** What a card-building run did. */
export interface RunResult {
  cards: { id?: string; title: string; kind: string }[];
  skipped: { title: string; reason: string }[];
  /** For the news automation: the outside signals it found (or, in a test, would save). */
  signals?: { id?: string; headline: string; watch: string; tone: string }[];
  note?: string;
}

/** What project memory said before the agent got its job, as stored with the run. */
export type RunMemory =
  | ({ used: true; failed: { project: string; reason: string }[] } & CombinedAnswer)
  | { used: false; reason: string };

export interface RadarRun {
  id: string;
  ideaId: string | null;
  job: RunJob;
  agent: string | null;
  status: 'ok' | 'error';
  reply?: string;
  error?: string;
  memory?: RunMemory;
  /** Only when asked for: lists leave it out to stay small. */
  prompt?: string;
  task?: string;
  durationMs?: number;
  by?: string;
  automation?: string;
  dry?: boolean;
  result?: RunResult;
  /** The business context the agent was given. */
  context?: RunContext;
  at: string;
}

export interface NewRun {
  ideaId: string | null;
  job: RunJob;
  agent: string | null;
  status: 'ok' | 'error';
  reply?: string;
  error?: string;
  memory?: RunMemory;
  prompt?: string;
  task?: string;
  durationMs: number;
  /** Null for a scheduled run. */
  userId: number | null;
  automation?: string;
  dry?: boolean;
  result?: RunResult;
  context?: RunContext;
}

interface RunRow {
  id: string | number;
  idea_id: string | null;
  job: RunJob;
  agent: string | null;
  status: 'ok' | 'error';
  reply: string | null;
  error: string | null;
  memory: RunMemory | null;
  prompt?: string | null;
  task: string | null;
  duration_ms: number | null;
  username: string | null;
  automation: string | null;
  dry: boolean;
  result: RunResult | null;
  context: RunContext | null;
  created_at: Date | string;
}

/** NUL never goes into text or JSON (Postgres refused it; MySQL takes it, but nobody needs it): a reply never loses its run over one. */
const noNul = (s: string): string => s.replace(/\u0000/g, '');
const capTo = (s: string | undefined, n: number): string | null => {
  if (s === undefined) return null;
  const t = noNul(s);
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

function toRun(r: RunRow): RadarRun {
  return {
    id: String(r.id),
    ideaId: r.idea_id,
    job: r.job,
    agent: r.agent,
    status: r.status,
    ...(r.reply ? { reply: r.reply } : {}),
    ...(r.error ? { error: r.error } : {}),
    ...(r.memory ? { memory: r.memory } : {}),
    ...(r.prompt ? { prompt: r.prompt } : {}),
    ...(r.task ? { task: r.task } : {}),
    ...(r.duration_ms !== null ? { durationMs: Number(r.duration_ms) } : {}),
    ...(r.username ? { by: r.username } : {}),
    ...(r.automation ? { automation: r.automation } : {}),
    ...(r.dry ? { dry: true } : {}),
    ...(r.result ? { result: r.result } : {}),
    ...(r.context ? { context: r.context } : {}),
    at: iso(r.created_at),
  };
}

const SELECT = (withPrompt: boolean) => `SELECT r.id, r.idea_id, r.job, r.agent, r.status, r.reply, r.error, r.memory,${withPrompt ? ' r.prompt,' : ''}
  r.task, r.duration_ms, u.username, r.automation, r.dry, r.result, r.context, r.created_at
  FROM radar_runs r LEFT JOIN users u ON u.id = r.created_by`;

/** Jobs about no single card; every other job is about one card. (Postgres checked this itself: run_has_its_card.) */
const NO_CARD_JOBS: readonly RunJob[] = ['scan', 'build_outside', 'build_inside', 'find_signals'];

export async function insertRun(db: Queryable, n: NewRun): Promise<RadarRun> {
  if (NO_CARD_JOBS.includes(n.job) !== (n.ideaId === null)) {
    throw new Error(`A ${n.job} run ${n.ideaId === null ? 'needs its card' : 'is about no single card'}.`);
  }
  const { insertId } = await db.query(
    `INSERT INTO radar_runs (idea_id, job, agent, status, reply, error, memory, prompt, task, duration_ms, created_by, automation, dry, result, context)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)`,
    [
      n.ideaId, n.job, n.agent, n.status, capTo(n.reply, MAX_REPLY_STORED), capTo(n.error, MAX_ERROR_STORED),
      n.memory ? JSON.stringify(n.memory, (_k, v: unknown) => (typeof v === 'string' ? noNul(v) : v)) : null, n.prompt === undefined ? null : noNul(n.prompt), n.task ?? null, Math.max(0, Math.round(n.durationMs)), n.userId,
      n.automation ?? null, n.dry ?? false, n.result ? JSON.stringify(n.result, (_k, v: unknown) => (typeof v === 'string' ? noNul(v) : v)) : null,
      n.context ? JSON.stringify(n.context) : null,
    ],
  );
  const saved = await db.query<RunRow>(`${SELECT(true)} WHERE r.id = $1`, [insertId]);
  return toRun(saved.rows[0] as RunRow);
}

/** A card-building run's result, once its cards exist. */
export async function setRunResult(db: Queryable, id: string, result: RunResult): Promise<void> {
  await db.query('UPDATE radar_runs SET result = $2 WHERE id = $1', [id, JSON.stringify(result)]);
}

export async function findRun(db: Queryable, id: string): Promise<RadarRun | null> {
  const { rows } = await db.query<RunRow>(`${SELECT(true)} WHERE r.id = $1`, [id]);
  return rows[0] ? toRun(rows[0]) : null;
}

/** Newest first, without prompts. */
export async function recentRuns(db: Queryable, limit = 60): Promise<RadarRun[]> {
  const { rows } = await db.query<RunRow>(`${SELECT(false)} ORDER BY r.id DESC LIMIT $1`, [limit]);
  return rows.map(toRun);
}

/** One automation's runs, newest first, without prompts. */
export async function recentRunsFor(db: Queryable, automation: string, limit = 5): Promise<RadarRun[]> {
  const { rows } = await db.query<RunRow>(`${SELECT(false)} WHERE r.automation = $1 ORDER BY r.id DESC LIMIT $2`, [automation, limit]);
  return rows.map(toRun);
}

/** One card's runs, newest first, with the job each agent was given. */
export async function runsForIdea(db: Queryable, ideaId: string, limit = 30): Promise<RadarRun[]> {
  const { rows } = await db.query<RunRow>(`${SELECT(true)} WHERE r.idea_id = $1 ORDER BY r.id DESC LIMIT $2`, [ideaId, limit]);
  return rows.map(toRun);
}
