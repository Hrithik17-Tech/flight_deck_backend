import type { FastifyInstance } from 'fastify';
import type { Guards } from '../auth/guard.js';
import type { Db, Queryable } from '../db/db.js';
import { HttpError, ok } from '../http/envelope.js';
import { dayLabel, DeleteBody, IdeaIdParam, istDayIso, MoveBody, NewIdeaBody, NewSignalBody, ParkBody, ScoreBody } from './boardSchemas.js';
import { checkMove, checkPark, checkScore, ideaIdFor, type Check } from './ideaRules.js';
import { sameTitle } from './cardBuilder.js';
import {
  deleteIdea,
  findIdea,
  insertEvent,
  insertIdea,
  listEvents,
  listIdeas,
  rememberRejected,
  scoreOf,
  updateParked,
  updateScore,
  updateStage,
  type RadarIdea,
} from './ideasRepo.js';
import { actorOf, auditFor, parseOr400, STALE } from './routeHelpers.js';
import { recentRuns, runsForIdea } from './runsRepo.js';
import { insertSignal, listSignals } from './signalsRepo.js';

/**
 * The live Radar's board: idea cards, outside signals and each card's case file, kept in Postgres.
 * Super admin only. Every change checks the card's stage rules and its version on the server, in
 * one transaction with the card locked, and leaves a line in the card's history and in audit_log.
 */

export interface BoardDeps {
  db: Db;
  guards: Guards;
}

const RECENT_RUNS = 60;
const ID_TRIES = 3;

const refuse = (c: Check): void => {
  if (!c.ok) throw new HttpError(409, 'not_allowed', c.reason);
};

/** The card, locked for this transaction, at the version the page last saw. */
async function lockedAt(tx: Queryable, id: string, version: number): Promise<RadarIdea> {
  const idea = await findIdea(tx, id, true);
  if (!idea) throw new HttpError(404, 'not_found', 'No such card.');
  if (idea.version !== version) throw STALE(idea.title);
  return idea;
}

export function registerBoardRoutes(app: FastifyInstance, deps: BoardDeps): void {
  const { db, guards } = deps;
  const audit = auditFor(db);
  const admin = { preHandler: guards.requireSuperAdmin };

  /** Everything the page needs in one call: Render's free plan can take a while to wake. */
  app.get('/api/radar/board', admin, async () => {
    const [ideas, signals, runs] = await Promise.all([listIdeas(db), listSignals(db), recentRuns(db, RECENT_RUNS)]);
    return ok({ ideas, signals, runs });
  });

  app.get('/api/radar/ideas/:id/history', admin, async (req) => {
    const { id } = parseOr400(IdeaIdParam, req.params);
    const idea = await findIdea(db, id);
    if (!idea) throw new HttpError(404, 'not_found', 'No such card.');
    const [events, runs] = await Promise.all([listEvents(db, id), runsForIdea(db, id)]);
    return ok({ idea, events, runs });
  });

  app.post('/api/radar/ideas', admin, async (req, reply) => {
    const body = parseOr400(NewIdeaBody, req.body);
    const actor = actorOf(req);
    const n = {
      title: body.title,
      plain: body.plain,
      kind: body.kind,
      scout: body.scout,
      signals: [...new Set(body.signals)],
      watches: [...new Set(body.watches)],
      otherSources: [...new Set(body.otherSources)],
      ...(body.needsOutsideDecision ? { needsOutsideDecision: body.needsOutsideDecision } : {}),
      ...(body.needsFinanceLine ? { needsFinanceLine: body.needsFinanceLine } : {}),
      ...(body.windowCloses ? { windowCloses: istDayIso(body.windowCloses) } : {}),
    };
    for (let i = 0; i < ID_TRIES; i += 1) {
      const idea = await db.transaction((tx) => insertIdea(tx, { ...n, id: ideaIdFor(n.title) }, actor));
      if (idea) {
        await audit(req, { action: 'radar.idea_created', outcome: 'ok', detail: { idea: idea.id, kind: idea.kind } });
        return reply.status(201).send(ok({ idea }));
      }
    }
    throw new HttpError(409, 'id_taken', 'Could not find a free id for this card. Try again.');
  });

  app.post('/api/radar/ideas/:id/move', admin, async (req) => {
    const { id } = parseOr400(IdeaIdParam, req.params);
    const { to, version } = parseOr400(MoveBody, req.body);
    const actor = actorOf(req);
    const idea = await db.transaction(async (tx) => {
      const current = await lockedAt(tx, id, version);
      refuse(checkMove(current, to));
      const moved = await updateStage(tx, id, to);
      await insertEvent(tx, { ideaId: id, action: 'moved', fromStage: current.stage, toStage: to, actor });
      return moved;
    });
    await audit(req, { action: 'radar.idea_moved', outcome: 'ok', detail: { idea: id, to } });
    return ok({ idea });
  });

  app.post('/api/radar/ideas/:id/park', admin, async (req) => {
    const { id } = parseOr400(IdeaIdParam, req.params);
    const { parked, version } = parseOr400(ParkBody, req.body);
    const actor = actorOf(req);
    const idea = await db.transaction(async (tx) => {
      const current = await lockedAt(tx, id, version);
      refuse(checkPark(current));
      if (current.parked === parked) return current;
      const changed = await updateParked(tx, id, parked);
      await insertEvent(tx, { ideaId: id, action: parked ? 'parked' : 'unparked', actor });
      return changed;
    });
    await audit(req, { action: 'radar.idea_parked', outcome: 'ok', detail: { idea: id, parked } });
    return ok({ idea });
  });

  app.post('/api/radar/ideas/:id/score', admin, async (req) => {
    const { id } = parseOr400(IdeaIdParam, req.params);
    const { version, ...score } = parseOr400(ScoreBody, req.body);
    const actor = actorOf(req);
    const idea = await db.transaction(async (tx) => {
      const current = await lockedAt(tx, id, version);
      refuse(checkScore(current));
      const scored = await updateScore(tx, id, score);
      await insertEvent(tx, {
        ideaId: id,
        action: 'scored',
        fromStage: current.stage,
        toStage: scored.stage,
        detail: { before: scoreOf(current), after: score, wasSample: current.sample },
        actor,
      });
      return scored;
    });
    await audit(req, { action: 'radar.idea_scored', outcome: 'ok', detail: { idea: id } });
    return ok({ idea });
  });

  /**
   * Gone for good, with its runs and history; signals that fed it stay, unlinked. The audit log keeps
   * what it was, and its title is remembered so the Card Builder never makes it again.
   */
  app.post('/api/radar/ideas/:id/delete', admin, async (req) => {
    const { id } = parseOr400(IdeaIdParam, req.params);
    const { version } = parseOr400(DeleteBody, req.body);
    const gone = await db.transaction(async (tx) => {
      const current = await lockedAt(tx, id, version);
      await deleteIdea(tx, id);
      await rememberRejected(tx, sameTitle(current.title), current.title, actorOf(req));
      return current;
    });
    await audit(req, { action: 'radar.idea_deleted', outcome: 'ok', detail: { idea: id, title: gone.title, kind: gone.kind, stage: gone.stage, origin: gone.origin } });
    return ok({ deleted: id });
  });

  app.post('/api/radar/signals', admin, async (req, reply) => {
    const body = parseOr400(NewSignalBody, req.body);
    const actor = actorOf(req);
    if (body.ideaId && !(await findIdea(db, body.ideaId))) throw new HttpError(400, 'bad_request', 'The card this signal feeds does not exist.');
    for (let i = 0; i < ID_TRIES; i += 1) {
      const signal = await insertSignal(
        db,
        {
          id: ideaIdFor(body.headline),
          watch: body.watch,
          tone: body.tone,
          headline: body.headline,
          means: body.means,
          sourceName: body.sourceName,
          sourceUrl: body.sourceUrl,
          onLabel: dayLabel(body.publishedOn),
          publishedAt: istDayIso(body.publishedOn),
          ...(body.ideaId ? { ideaId: body.ideaId } : {}),
        },
        actor,
      );
      if (signal) {
        await audit(req, { action: 'radar.signal_added', outcome: 'ok', detail: { signal: signal.id, watch: signal.watch } });
        return reply.status(201).send(ok({ signal }));
      }
    }
    throw new HttpError(409, 'id_taken', 'Could not find a free id for this signal. Try again.');
  });
}
