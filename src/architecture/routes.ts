import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Guards } from '../auth/guard.js';
import { userOf } from '../auth/guard.js';
import type { Db } from '../db/db.js';
import { HttpError, ok } from '../http/envelope.js';
import { cleanText } from '../radar/contextRules.js';
import { cleanField } from '../radar/memoryRules.js';
import { auditFor, parseOr400, reasonOf, upstreamToHttp } from '../radar/routeHelpers.js';
import type { PublicUser } from '../users/usersRepo.js';
import type { ArchAgentClient } from './archAgentClient.js';
import {
  claimTurn, countStartsToday, failStale, findRun, finishTurn, insertRun, listRuns, newRunId, setSession, syncState, toSummary, type ArchRunRow,
} from './archRepo.js';
import {
  canDecideRole, canUse, checkAnswers, DECISIONS, MAX_BUILD, MAX_COMMENT, MAX_CONSTRAINTS, MAX_EXISTING, MAX_LINE, MAX_MESSAGE, MAX_OTHER,
  MAX_STARTS_PER_DAY, MAX_TITLE, readSession, runStatus, STALE_TURN_MS, STALE_TURN_REASON, startBody, type ArchSession, type StartInput,
} from './archRules.js';

/**
 * The Architecture Agent, live on FlightDeck. A developer or tech lead starts a design (usually for a
 * request marked "Needs architect"), answers the agent's interview rounds, and the tech lead decides on
 * the document: the H2 tech sign-off. The agent is the team's own app; its key stays on this server.
 *
 * A turn runs the model and can take minutes, longer than a browser should wait. So a start, a set of
 * answers or a revision is sent in the background: the route answers 202 at once and the page polls
 * the run until the agent is back.
 */

export interface ArchitectureDeps {
  db: Db;
  guards: Guards;
  archAgent?: ArchAgentClient;
}

/** For tests (and a clean shutdown): the turns still out with the agent. */
export interface ArchitectureTurns {
  settle(): Promise<void>;
}

declare module 'fastify' {
  interface FastifyInstance {
    architectureTurns: ArchitectureTurns;
  }
}

const RUN_ID = /^arch-[a-z0-9]{8,16}$/;
const REQUEST_REF = /^[A-Z]{2,10}-\d{1,6}$/;
const CARRY_ON = 'Please carry on from where you stopped.';

const StartBody = z.object({
  title: z.string().trim().min(3, 'Give the design a short title.').max(MAX_TITLE),
  requestRef: z.string().trim().regex(REQUEST_REF, 'The request number looks like TDRF-1065.').optional(),
  build: z.string().trim().min(40, 'Describe what has to be built in a few sentences (40+ characters).').max(MAX_BUILD, 'The requirements are too long for one run.'),
  existing: z.array(z.object({ name: z.string().trim().min(1).max(100), description: z.string().trim().max(MAX_LINE).default('') })).max(MAX_EXISTING).default([]),
  constraints: z.array(z.string().trim().min(1).max(MAX_LINE)).max(MAX_CONSTRAINTS).default([]),
});

const AnswersBody = z.object({
  answers: z.array(z.object({
    id: z.string().trim().min(1).max(40),
    selected: z.array(z.string().max(200)).max(6).default([]),
    other: z.string().max(MAX_OTHER).optional(),
  })).min(1).max(8),
});

const MessageBody = z.object({ text: z.string().trim().min(3, 'Say what to change.').max(MAX_MESSAGE) });

const DecisionBody = z.object({
  decision: z.enum(DECISIONS as unknown as ['approved', 'changes_requested', 'rejected']),
  comment: z.string().trim().max(MAX_COMMENT).default(''),
  /** The version the tech lead was reading: a decision never lands on a newer one they have not seen. */
  docVersion: z.number().int().min(1),
});

const isBusy = (r: ArchRunRow, now: number): boolean => r.busy_since !== null && now - new Date(r.busy_since).getTime() < STALE_TURN_MS;

/** Why this person may not sign off this run, or null when they may. */
function decideBlock(u: PublicUser, run: ArchRunRow, s: ArchSession | null, busy: boolean): string | null {
  if (!canDecideRole(u)) return 'Only the tech lead or the Head of Technology signs off a design.';
  if (!u.superAdmin && run.started_by === u.id) return 'You started this design, so someone else signs it off: nobody approves their own work.';
  if (!s?.document) return 'There is no document to decide on yet.';
  if (busy) return 'The agent is still working on this run.';
  return null;
}

export function registerArchitectureRoutes(app: FastifyInstance, deps: ArchitectureDeps): ArchitectureTurns {
  const { db, guards, archAgent } = deps;
  const audit = auditFor(db);
  const inFlight = new Map<string, Promise<void>>();

  const need = (): ArchAgentClient => {
    if (!archAgent) throw new HttpError(503, 'not_configured', 'The Architecture Agent is not connected to FlightDeck’s server yet (ARCH_AGENT_URL, ARCH_AGENT_KEY).');
    return archAgent;
  };

  const requireUse = async (req: FastifyRequest, reply: Parameters<Guards['requireUser']>[1]): Promise<void> => {
    await guards.requireScreen('architecture')(req, reply);
    if (!canUse(userOf(req))) throw new HttpError(403, 'forbidden', 'The Architecture Agent is for developers, tech leads, the Head of Technology and the pipeline owner.');
  };

  const runOr404 = async (id: string): Promise<ArchRunRow> => {
    const run = RUN_ID.test(id) ? await findRun(db, id) : null;
    if (!run) throw new HttpError(404, 'not_found', 'No such design run.');
    return run;
  };

  /** Sends one turn in the background; the run stays claimed until the agent answers or gives up. */
  const background = (req: FastifyRequest, run: ArchRunRow, action: string, work: () => Promise<void>): void => {
    const log = req.log;
    const done = work()
      .then(() => finishTurn(db, run.id, null))
      .catch(async (e: unknown) => {
        const reason = reasonOf(e);
        await finishTurn(db, run.id, reason).catch((err: unknown) => log.error({ err }, 'architecture turn: could not record the failure'));
        await audit(req, { action, outcome: 'error', detail: { run: run.id, reason } });
      })
      .catch((err: unknown) => log.error({ err }, 'architecture turn failed'))
      .finally(() => inFlight.delete(run.id));
    inFlight.set(run.id, done);
  };

  /** The agent's run, read fresh; null with a reason when the agent could not be asked. */
  const readUpstream = async (run: ArchRunRow): Promise<{ session: ArchSession | null; problem?: string }> => {
    if (!run.session_id || !archAgent) return { session: null };
    try {
      const session = readSession(await archAgent.session(run.session_id));
      return session ? { session } : { session: null, problem: 'The Architecture Agent sent something FlightDeck could not read.' };
    } catch (e) {
      return { session: null, problem: reasonOf(e) };
    }
  };

  /**
   * A run claimed for a turn that never came back (the server restarted while it was out, or the call was
   * lost) is marked failed once the 7-minute limit has passed, so Try again appears. Turns still out from
   * this process are left alone.
   */
  const reap = async (run: ArchRunRow): Promise<ArchRunRow> => {
    if (!run.busy_since || isBusy(run, Date.now()) || inFlight.has(run.id)) return run;
    if (!(await failStale(db, run.id, STALE_TURN_MS, STALE_TURN_REASON))) return run;
    return { ...run, busy_since: null, last_error: STALE_TURN_REASON, status: 'failed' };
  };

  const claimOr409 = async (run: ArchRunRow): Promise<void> => {
    if (!(await claimTurn(db, run.id, STALE_TURN_MS))) throw new HttpError(409, 'busy', 'The agent is still working on this run. Wait for it to come back.');
  };

  const starts = { preHandler: requireUse, bodyLimit: 256_000, config: { rateLimit: { max: 5, timeWindow: '1 minute' } } };
  const turns = { preHandler: requireUse, config: { rateLimit: { max: 20, timeWindow: '1 minute' } } };

  app.get('/api/architecture/runs', { preHandler: requireUse }, async (req) => {
    const u = userOf(req);
    const now = Date.now();
    const rows = await Promise.all((await listRuns(db)).map(reap));
    const used = await countStartsToday(db);
    return ok({
      configured: archAgent !== undefined,
      runs: rows.map((r) => toSummary(r, isBusy(r, now) ? (r.session_id ? 'working' : 'starting') : r.status)),
      startsLeftToday: Math.max(0, MAX_STARTS_PER_DAY - used),
      canDecide: canDecideRole(u),
    });
  });

  app.get<{ Params: { id: string } }>('/api/architecture/runs/:id', { preHandler: requireUse }, async (req) => {
    const u = userOf(req);
    const run = await reap(await runOr404(req.params.id));
    const busy = isBusy(run, Date.now());
    const { session, problem } = await readUpstream(run);
    const status = runStatus(session, { busy, started: run.session_id !== null, error: run.last_error });
    let fresh = run;
    if (session) {
      const state = { status, docVersion: session.document?.version ?? 0, decision: session.approval?.decision ?? null };
      await syncState(db, run.id, state);
      fresh = { ...run, doc_version: state.docVersion, decision: state.decision };
    }
    const block = decideBlock(u, run, session, busy);
    // An old failure stays in the row until the next turn; show it only while the run is stopped.
    const { error, ...summary } = toSummary(fresh, status);
    return ok({
      run: status === 'failed' && error ? { ...summary, error } : summary,
      session,
      ...(problem ? { sessionProblem: problem } : {}),
      can: {
        answer: !busy && session?.openRound !== undefined,
        revise: !busy && session !== null && !session.waitingForAnswers && session.document !== undefined,
        retry: !busy && status === 'failed',
        decide: block === null,
        ...(block ? { decideWhy: block } : {}),
      },
    });
  });

  app.post('/api/architecture/runs', starts, async (req, reply) => {
    const client = need();
    const u = userOf(req);
    const body = parseOr400(StartBody, req.body);
    if ((await countStartsToday(db)) >= MAX_STARTS_PER_DAY) {
      throw new HttpError(429, 'daily_cap', `FlightDeck starts at most ${MAX_STARTS_PER_DAY} designs a day (each is a paid model run). Try again tomorrow.`);
    }
    // The PII Shield: no email address, phone number, Aadhaar or PAN leaves FlightDeck.
    const build = cleanText(body.build);
    const input: StartInput = {
      title: cleanField(body.title),
      ...(body.requestRef ? { requestRef: body.requestRef } : {}),
      build: build.text,
      existing: body.existing.map((e) => ({ name: cleanField(e.name), description: cleanField(e.description) })),
      constraints: body.constraints.map(cleanField).filter(Boolean),
    };
    const run = await insertRun(db, { id: newRunId(), input, startedBy: { id: u.id, name: u.displayName } });
    background(req, run, 'architecture.start', async () => {
      const { sessionId } = await client.start(startBody(run.upstream_request_id, input));
      await setSession(db, run.id, sessionId);
    });
    await audit(req, { action: 'architecture.start', outcome: 'ok', detail: { run: run.id, requestRef: input.requestRef ?? null, buildChars: input.build.length, masked: build.masked } });
    return reply.status(202).send(ok({ run: toSummary(run, 'starting'), masked: build.masked }));
  });

  app.post<{ Params: { id: string } }>('/api/architecture/runs/:id/answers', turns, async (req, reply) => {
    const client = need();
    const body = parseOr400(AnswersBody, req.body);
    const run = await runOr404(req.params.id);
    if (!run.session_id) throw new HttpError(409, 'not_started', 'The agent has not started this run yet.');
    await claimOr409(run);
    let answers;
    try {
      const raw = readSession(await client.session(run.session_id));
      if (!raw?.openRound) throw new HttpError(409, 'no_questions', 'No questions are open on this run. Reload it.');
      const checked = checkAnswers(raw.openRound, body.answers);
      if (!checked.ok) throw new HttpError(400, 'bad_answers', checked.problem);
      // The PII Shield covers a person's own words under "Other" too.
      answers = checked.answers.map((a) => ({ ...a, other_text: a.other_text ? cleanText(a.other_text).text : null }));
    } catch (e) {
      await finishTurn(db, run.id, null);
      throw e instanceof HttpError ? e : upstreamToHttp(e);
    }
    const sessionId = run.session_id;
    background(req, run, 'architecture.answers', () => client.answers(sessionId, answers));
    await audit(req, { action: 'architecture.answers', outcome: 'ok', detail: { run: run.id, questions: answers.map((a) => a.id) } });
    return reply.status(202).send(ok({ run: toSummary(run, 'working') }));
  });

  app.post<{ Params: { id: string } }>('/api/architecture/runs/:id/revise', turns, async (req, reply) => {
    const client = need();
    const { text } = parseOr400(MessageBody, req.body);
    const run = await runOr404(req.params.id);
    if (!run.session_id) throw new HttpError(409, 'not_started', 'The agent has not started this run yet.');
    await claimOr409(run);
    try {
      const raw = readSession(await client.session(run.session_id));
      if (raw?.waitingForAnswers) throw new HttpError(409, 'answer_first', 'The agent is waiting for answers to its questions. Answer them first.');
    } catch (e) {
      await finishTurn(db, run.id, null);
      throw e instanceof HttpError ? e : upstreamToHttp(e);
    }
    const sessionId = run.session_id;
    const clean = cleanText(text).text;
    background(req, run, 'architecture.revise', () => client.message(sessionId, clean));
    await audit(req, { action: 'architecture.revise', outcome: 'ok', detail: { run: run.id, chars: clean.length } });
    return reply.status(202).send(ok({ run: toSummary(run, 'working') }));
  });

  /** A run that stopped: a start that never came back is sent again (same key, so never twice); a stopped turn is nudged on. */
  app.post<{ Params: { id: string } }>('/api/architecture/runs/:id/retry', turns, async (req, reply) => {
    const client = need();
    const run = await runOr404(req.params.id);
    await claimOr409(run);
    if (!run.session_id) {
      background(req, run, 'architecture.retry', async () => {
        const { sessionId } = await client.start(startBody(run.upstream_request_id, run.brief));
        await setSession(db, run.id, sessionId);
      });
    } else {
      const sessionId = run.session_id;
      background(req, run, 'architecture.retry', () => client.message(sessionId, CARRY_ON));
    }
    await audit(req, { action: 'architecture.retry', outcome: 'ok', detail: { run: run.id, started: run.session_id !== null } });
    return reply.status(202).send(ok({ run: toSummary(run, run.session_id ? 'working' : 'starting') }));
  });

  app.post<{ Params: { id: string } }>('/api/architecture/runs/:id/decision', turns, async (req) => {
    const client = need();
    const u = userOf(req);
    const body = parseOr400(DecisionBody, req.body);
    const { decision, docVersion } = body;
    // The comment goes to the agent (and its log): no personal details, like everything else sent.
    const comment = cleanText(body.comment).text.trim();
    const run = await runOr404(req.params.id);
    const busy = isBusy(run, Date.now());
    const { session, problem } = await readUpstream(run);
    if (!session && problem) throw new HttpError(502, 'architecture_agent_failed', problem);
    const block = decideBlock(u, run, session, busy);
    if (block) throw new HttpError(403, 'forbidden', block);
    if (decision !== 'approved' && !comment) throw new HttpError(400, 'bad_request', 'Say what to change, or why not: the agent and the team read it.');
    const current = session?.document?.version ?? 0;
    if (docVersion !== current) {
      throw new HttpError(409, 'newer_version', `The agent has written version ${current} since you opened version ${docVersion}. Read the new version before you decide.`);
    }
    const sessionId = run.session_id;
    if (!sessionId) throw new HttpError(409, 'not_started', 'The agent has not started this run yet.');
    try {
      await client.approval(sessionId, { decision, approver: u.displayName, role: u.superAdmin ? 'super admin' : u.role.replace(/_/g, ' '), comment });
    } catch (e) {
      await audit(req, { action: 'architecture.decision', outcome: 'error', detail: { run: run.id, decision, reason: reasonOf(e) } });
      throw upstreamToHttp(e);
    }
    await syncState(db, run.id, { status: 'completed', docVersion: current, decision });
    await audit(req, { action: 'architecture.decision', outcome: 'ok', detail: { run: run.id, decision, documentVersion: current } });
    // Changes asked: the agent revises straight away, so the next version waits for the tech lead.
    let revising = false;
    if (decision === 'changes_requested' && (await claimTurn(db, run.id, STALE_TURN_MS))) {
      revising = true;
      const note = cleanText(`The tech lead (${u.displayName}) asked for changes before signing off: ${comment}`).text;
      background(req, run, 'architecture.revise', () => client.message(sessionId, note));
    }
    return ok({ decision, revising });
  });

  return {
    async settle() {
      while (inFlight.size > 0) await Promise.allSettled([...inFlight.values()]);
    },
  };
}
