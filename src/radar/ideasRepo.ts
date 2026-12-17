import type { Queryable } from '../db/db.js';
import type { Confidence, IdeaKind, Risk, Scout, Stage } from './ideaRules.js';

/** Idea cards and their history in Postgres. Values always go in params, never into the SQL text. */

export interface ScoreInputs {
  extraEnrolmentsPerMonth: number;
  hoursSavedPerMonth: number;
  confidence: Confidence;
  risk: Risk;
  buildPeopleDays: number;
  runCostPerYear: number;
  weeksToProof: number;
}

export interface RadarIdea extends ScoreInputs {
  id: string;
  title: string;
  plain: string;
  kind: IdeaKind;
  scout: Scout;
  stage: Stage;
  parked: boolean;
  signals: string[];
  watches: string[];
  otherSources: string[];
  needsOutsideDecision?: string;
  needsFinanceLine?: string;
  /** ISO time. */
  windowCloses?: string;
  /** True while its numbers are the starter samples. */
  sample: boolean;
  /** person: added by hand. agent: built by the Card Builder (originRun is the run). */
  origin: 'person' | 'agent';
  originRun?: string;
  version: number;
  updatedAt: string;
}

export type IdeaEventAction = 'created' | 'scored' | 'moved' | 'parked' | 'unparked';

export interface RadarIdeaEvent {
  id: string;
  ideaId: string;
  action: IdeaEventAction;
  fromStage?: Stage;
  toStage?: Stage;
  detail: Record<string, unknown>;
  by?: string;
  at: string;
}

export interface NewIdea {
  id: string;
  title: string;
  plain: string;
  kind: IdeaKind;
  scout: Scout;
  signals: readonly string[];
  watches: readonly string[];
  otherSources: readonly string[];
  needsOutsideDecision?: string;
  needsFinanceLine?: string;
  windowCloses?: string;
  /** Set for a card an agent built. */
  originRun?: string;
}

export interface Actor {
  id: number;
  username: string;
}

interface IdeaRow {
  id: string;
  title: string;
  plain: string;
  kind: IdeaKind;
  scout: Scout;
  stage: Stage;
  parked: boolean;
  signals: string[];
  watches: string[];
  other_sources: string[];
  needs_outside_decision: string | null;
  needs_finance_line: string | null;
  window_closes: Date | string | null;
  extra_enrolments_per_month: number;
  hours_saved_per_month: number;
  confidence: Confidence;
  risk: Risk;
  build_people_days: number;
  run_cost_per_year: number;
  weeks_to_proof: number;
  sample: boolean;
  origin: 'person' | 'agent';
  origin_run: string | number | null;
  version: number;
  updated_at: Date | string;
}

interface EventRow {
  id: string | number;
  idea_id: string;
  action: IdeaEventAction;
  from_stage: Stage | null;
  to_stage: Stage | null;
  detail: Record<string, unknown> | null;
  username: string | null;
  at: Date | string;
}

const COLUMNS = `id, title, plain, kind, scout, stage, parked, signals, watches, other_sources, needs_outside_decision,
  needs_finance_line, window_closes, extra_enrolments_per_month, hours_saved_per_month, confidence, risk,
  build_people_days, run_cost_per_year, weeks_to_proof, sample, origin, origin_run, version, updated_at`;

export const iso = (v: Date | string): string => new Date(v).toISOString();

export function toIdea(r: IdeaRow): RadarIdea {
  return {
    id: r.id,
    title: r.title,
    plain: r.plain,
    kind: r.kind,
    scout: r.scout,
    stage: r.stage,
    parked: r.parked,
    signals: [...r.signals],
    watches: [...r.watches],
    otherSources: [...r.other_sources],
    ...(r.needs_outside_decision ? { needsOutsideDecision: r.needs_outside_decision } : {}),
    ...(r.needs_finance_line ? { needsFinanceLine: r.needs_finance_line } : {}),
    ...(r.window_closes ? { windowCloses: iso(r.window_closes) } : {}),
    extraEnrolmentsPerMonth: Number(r.extra_enrolments_per_month),
    hoursSavedPerMonth: Number(r.hours_saved_per_month),
    confidence: r.confidence,
    risk: r.risk,
    buildPeopleDays: Number(r.build_people_days),
    runCostPerYear: Number(r.run_cost_per_year),
    weeksToProof: Number(r.weeks_to_proof),
    sample: r.sample,
    origin: r.origin,
    ...(r.origin_run !== null ? { originRun: String(r.origin_run) } : {}),
    version: Number(r.version),
    updatedAt: iso(r.updated_at),
  };
}

function toEvent(r: EventRow): RadarIdeaEvent {
  return {
    id: String(r.id),
    ideaId: r.idea_id,
    action: r.action,
    ...(r.from_stage ? { fromStage: r.from_stage } : {}),
    ...(r.to_stage ? { toStage: r.to_stage } : {}),
    detail: r.detail ?? {},
    ...(r.username ? { by: r.username } : {}),
    at: iso(r.at),
  };
}

export async function listIdeas(db: Queryable): Promise<RadarIdea[]> {
  const { rows } = await db.query<IdeaRow>(`SELECT ${COLUMNS} FROM radar_ideas ORDER BY created_at, id`);
  return rows.map(toIdea);
}

/** One card; with lock, held until the transaction ends so two changes never interleave. */
export async function findIdea(db: Queryable, id: string, lock = false): Promise<RadarIdea | null> {
  const { rows } = await db.query<IdeaRow>(`SELECT ${COLUMNS} FROM radar_ideas WHERE id = $1${lock ? ' FOR UPDATE' : ''}`, [id]);
  return rows[0] ? toIdea(rows[0]) : null;
}

export async function insertEvent(
  db: Queryable,
  e: { ideaId: string; action: IdeaEventAction; fromStage?: Stage; toStage?: Stage; detail?: Record<string, unknown>; actor: Actor | null },
): Promise<void> {
  await db.query(
    'INSERT INTO radar_idea_events (idea_id, action, from_stage, to_stage, detail, user_id, username) VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7)',
    [e.ideaId, e.action, e.fromStage ?? null, e.toStage ?? null, JSON.stringify(e.detail ?? {}), e.actor?.id ?? null, e.actor?.username ?? 'schedule'],
  );
}

/**
 * A new spotted card with no numbers yet. Null if the id is taken. An agent-built card names its run;
 * actor is the person who ran the automation, or null for a scheduled run.
 */
export async function insertIdea(db: Queryable, n: NewIdea, actor: Actor | null): Promise<RadarIdea | null> {
  const origin = n.originRun ? 'agent' : 'person';
  const { rows } = await db.query<IdeaRow>(
    `INSERT INTO radar_ideas (id, title, plain, kind, scout, signals, watches, other_sources, needs_outside_decision,
       needs_finance_line, window_closes, created_by, origin, origin_run)
     VALUES ($1, $2, $3, $4, $5, $6::text[], $7::text[], $8::text[], $9, $10, $11::timestamptz, $12, $13, $14)
     ON CONFLICT (id) DO NOTHING
     RETURNING ${COLUMNS}`,
    [
      n.id, n.title, n.plain, n.kind, n.scout, [...n.signals], [...n.watches], [...n.otherSources], n.needsOutsideDecision ?? null,
      n.needsFinanceLine ?? null, n.windowCloses ?? null, actor?.id ?? null, origin, n.originRun ?? null,
    ],
  );
  const row = rows[0];
  if (!row) return null;
  await insertEvent(db, { ideaId: row.id, action: 'created', toStage: 'spotted', ...(n.originRun ? { detail: { by: 'agent', run: n.originRun } } : {}), actor });
  return toIdea(row);
}

/** Removes a card; its runs and history go with it, and signals that fed it are kept, unlinked. */
export async function deleteIdea(db: Queryable, id: string): Promise<void> {
  await db.query('DELETE FROM radar_ideas WHERE id = $1', [id]);
}

/** A deleted card's title, so the Card Builder never makes it again. key is the loose form (cardBuilder sameTitle). */
export async function rememberRejected(db: Queryable, key: string, title: string, actor: Actor): Promise<void> {
  if (!key) return;
  await db.query(
    'INSERT INTO radar_rejected_cards (title_key, title, rejected_by) VALUES ($1, $2, $3) ON CONFLICT (title_key) DO NOTHING',
    [key.slice(0, 200), title.slice(0, 120), actor.id],
  );
}

export async function rejectedTitles(db: Queryable, limit = 100): Promise<string[]> {
  const { rows } = await db.query<{ title: string }>('SELECT title FROM radar_rejected_cards ORDER BY rejected_at DESC LIMIT $1', [limit]);
  return rows.map((r) => r.title);
}

export async function updateStage(db: Queryable, id: string, stage: Stage): Promise<RadarIdea> {
  const { rows } = await db.query<IdeaRow>(
    `UPDATE radar_ideas SET stage = $2, parked = FALSE, version = version + 1, updated_at = now() WHERE id = $1 RETURNING ${COLUMNS}`,
    [id, stage],
  );
  return toIdea(rows[0] as IdeaRow);
}

export async function updateParked(db: Queryable, id: string, parked: boolean): Promise<RadarIdea> {
  const { rows } = await db.query<IdeaRow>(
    `UPDATE radar_ideas SET parked = $2, version = version + 1, updated_at = now() WHERE id = $1 RETURNING ${COLUMNS}`,
    [id, parked],
  );
  return toIdea(rows[0] as IdeaRow);
}

/** New score inputs set by a person: no longer a sample, and a spotted card becomes scored. */
export async function updateScore(db: Queryable, id: string, s: ScoreInputs): Promise<RadarIdea> {
  const { rows } = await db.query<IdeaRow>(
    `UPDATE radar_ideas SET
       extra_enrolments_per_month = $2, hours_saved_per_month = $3, confidence = $4, risk = $5,
       build_people_days = $6, run_cost_per_year = $7, weeks_to_proof = $8,
       sample = FALSE, stage = CASE WHEN stage = 'spotted' THEN 'scored' ELSE stage END,
       version = version + 1, updated_at = now()
     WHERE id = $1 RETURNING ${COLUMNS}`,
    [id, s.extraEnrolmentsPerMonth, s.hoursSavedPerMonth, s.confidence, s.risk, s.buildPeopleDays, s.runCostPerYear, s.weeksToProof],
  );
  return toIdea(rows[0] as IdeaRow);
}

export async function listEvents(db: Queryable, ideaId: string, limit = 50): Promise<RadarIdeaEvent[]> {
  const { rows } = await db.query<EventRow>(
    'SELECT id, idea_id, action, from_stage, to_stage, detail, username, at FROM radar_idea_events WHERE idea_id = $1 ORDER BY id DESC LIMIT $2',
    [ideaId, limit],
  );
  return rows.map(toEvent);
}

export function scoreOf(i: RadarIdea): ScoreInputs {
  return {
    extraEnrolmentsPerMonth: i.extraEnrolmentsPerMonth,
    hoursSavedPerMonth: i.hoursSavedPerMonth,
    confidence: i.confidence,
    risk: i.risk,
    buildPeopleDays: i.buildPeopleDays,
    runCostPerYear: i.runCostPerYear,
    weeksToProof: i.weeksToProof,
  };
}
