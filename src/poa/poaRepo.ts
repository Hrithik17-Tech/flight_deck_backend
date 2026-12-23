import type { Queryable } from '../db/db.js';

/** FlightDeck's record of the requests its people raised to POA: who asked, and the last status seen. */

export interface PoaRequestRow {
  request_id: string;
  title: string;
  asked_by: number | null;
  asked_by_name: string;
  status: string;
  stage: string;
  summary: string;
  needs_people: boolean;
  created_at: Date;
  seen_at: Date;
}

export interface PoaRequest {
  requestId: string;
  title: string;
  askedBy: number | null;
  askedByName: string;
  status: string;
  stage: string;
  summary: string;
  needsPeople: boolean;
  createdAt: string;
  seenAt: string;
}

export const toPoaRequest = (r: PoaRequestRow): PoaRequest => ({
  requestId: r.request_id,
  title: r.title,
  askedBy: r.asked_by,
  askedByName: r.asked_by_name,
  status: r.status,
  stage: r.stage,
  summary: r.summary,
  needsPeople: Boolean(r.needs_people),
  createdAt: new Date(r.created_at).toISOString(),
  seenAt: new Date(r.seen_at).toISOString(),
});

const COLS = 'request_id, title, asked_by, asked_by_name, status, stage, summary, needs_people, created_at, seen_at';

export async function insertPoaRequest(
  db: Queryable,
  r: { requestId: string; title: string; askedBy: number; askedByName: string; status: string; stage: string; summary: string },
): Promise<PoaRequest> {
  await db.query(
    `INSERT INTO poa_requests (request_id, title, asked_by, asked_by_name, status, stage, summary)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON DUPLICATE KEY UPDATE status = VALUES(status), stage = VALUES(stage), summary = VALUES(summary), seen_at = NOW(3)`,
    [r.requestId, r.title.slice(0, 200), r.askedBy, r.askedByName.slice(0, 120), r.status.slice(0, 60), r.stage.slice(0, 120), r.summary.slice(0, 1000)],
  );
  return (await findPoaRequest(db, r.requestId))!;
}

export async function findPoaRequest(db: Queryable, requestId: string): Promise<PoaRequest | undefined> {
  const { rows } = await db.query<PoaRequestRow>(`SELECT ${COLS} FROM poa_requests WHERE request_id = $1`, [requestId]);
  return rows[0] ? toPoaRequest(rows[0]) : undefined;
}

/** Newest first: everyone's for people who see every request, otherwise only the caller's own. */
export async function listPoaRequests(db: Queryable, onlyAskedBy: number | null, limit = 100): Promise<PoaRequest[]> {
  const { rows } = onlyAskedBy === null
    ? await db.query<PoaRequestRow>(`SELECT ${COLS} FROM poa_requests ORDER BY created_at DESC LIMIT $1`, [limit])
    : await db.query<PoaRequestRow>(`SELECT ${COLS} FROM poa_requests WHERE asked_by = $1 ORDER BY created_at DESC LIMIT $2`, [onlyAskedBy, limit]);
  return rows.map(toPoaRequest);
}

/**
 * What POA's read of everything waiting says: the listed requests wait for people (with POA's status now),
 * every other one does not.
 */
export async function notePoaWaiting(db: Queryable, waiting: { requestId: string; status: string }[]): Promise<void> {
  const ids = waiting.map((w) => w.requestId);
  if (ids.length) await db.query('UPDATE poa_requests SET needs_people = (request_id IN ($1)) WHERE needs_people <> (request_id IN ($1))', [ids]);
  else await db.query('UPDATE poa_requests SET needs_people = FALSE WHERE needs_people');
  for (const w of waiting) {
    if (w.status) await db.query('UPDATE poa_requests SET status = $2, seen_at = NOW(3) WHERE request_id = $1', [w.requestId, w.status.slice(0, 60)]);
  }
}

export async function notePoaStatus(
  db: Queryable,
  requestId: string,
  s: { status: string; stage: string; summary: string; needsPeople: boolean },
): Promise<void> {
  await db.query(
    'UPDATE poa_requests SET status = $2, stage = $3, summary = $4, needs_people = $5, seen_at = NOW(3) WHERE request_id = $1',
    [requestId, s.status.slice(0, 60), s.stage.slice(0, 120), s.summary.slice(0, 1000), s.needsPeople],
  );
}

/** One thing that happened to a request: a person's action through FlightDeck, or a move POA made. */
export interface PoaEvent {
  id: number;
  requestId: string;
  at: string;
  /** null: POA itself (a move), or an account since removed. */
  actorId: number | null;
  actorName: string;
  kind: 'raised' | 'answered' | 'decided' | 'cancelled' | 'moved';
  questionKind: string;
  question: string;
  /** decided: approve, reject, changes...; answered: the options picked; moved: POA's new status. */
  decision: string;
  /** The person's words (feedback, answers, the reason for a cancel); moved: POA's stage. */
  note: string;
}

interface PoaEventRow {
  id: string | number;
  request_id: string;
  at: Date;
  actor_id: number | null;
  actor_name: string;
  kind: PoaEvent['kind'];
  question_kind: string;
  question: string;
  decision: string;
  note: string;
}

const toPoaEvent = (r: PoaEventRow): PoaEvent => ({
  id: Number(r.id), requestId: r.request_id, at: new Date(r.at).toISOString(), actorId: r.actor_id, actorName: r.actor_name,
  kind: r.kind, questionKind: r.question_kind, question: r.question, decision: r.decision, note: r.note,
});

const EVENT_COLS = 'id, request_id, `at`, actor_id, actor_name, kind, question_kind, question, decision, note';

export async function addPoaEvent(
  db: Queryable,
  e: { requestId: string; actorId: number | null; actorName: string; kind: PoaEvent['kind']; questionKind?: string; question?: string; decision?: string; note?: string },
): Promise<void> {
  await db.query(
    `INSERT INTO poa_request_events (request_id, actor_id, actor_name, kind, question_kind, question, decision, note)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [e.requestId, e.actorId, e.actorName.slice(0, 120), e.kind, (e.questionKind ?? '').slice(0, 60), (e.question ?? '').slice(0, 500),
      (e.decision ?? '').slice(0, 500), (e.note ?? '').slice(0, 4000)],
  );
}

/** A request's history, oldest first. */
export async function listPoaEvents(db: Queryable, requestId: string, limit = 200): Promise<PoaEvent[]> {
  const { rows } = await db.query<PoaEventRow>(`SELECT ${EVENT_COLS} FROM poa_request_events WHERE request_id = $1 ORDER BY \`at\`, id LIMIT $2`, [requestId, limit]);
  return rows.map(toPoaEvent);
}

/** What happened to this person's own requests since a moment, done by someone else or by POA. Newest first. */
export async function listPoaUpdatesFor(db: Queryable, userId: number, since: Date, limit = 30): Promise<(PoaEvent & { title: string })[]> {
  const { rows } = await db.query<PoaEventRow & { title: string }>(
    `SELECT e.id, e.request_id, e.\`at\`, e.actor_id, e.actor_name, e.kind, e.question_kind, e.question, e.decision, e.note, r.title
       FROM poa_request_events e JOIN poa_requests r ON r.request_id = e.request_id
      WHERE r.asked_by = $1 AND e.\`at\` > $2 AND e.kind <> 'raised' AND (e.actor_id IS NULL OR e.actor_id <> $1)
      ORDER BY e.\`at\` DESC, e.id DESC LIMIT $3`,
    [userId, since, limit],
  );
  return rows.map((r) => ({ ...toPoaEvent(r), title: r.title }));
}

/** Everyone who can sign in, as the rules see them: to name who may decide what a request waits for. */
export async function activePeople(db: Queryable): Promise<{ id: number; displayName: string; role: string }[]> {
  const { rows } = await db.query<{ id: number; display_name: string; role: string }>('SELECT id, display_name, role FROM users WHERE active AND role IS NOT NULL AND password_hash IS NOT NULL ORDER BY display_name');
  return rows.map((r) => ({ id: r.id, displayName: r.display_name, role: r.role }));
}
