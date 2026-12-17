import type { FastifyInstance } from 'fastify';
import type { Guards } from '../auth/guard.js';
import type { Db } from '../db/db.js';
import { HttpError, ok } from '../http/envelope.js';
import { IdeaIdParam, RunBody } from './boardSchemas.js';
import { checkJob, JOBS, SCAN_AGENT, taskFor, type IdeaJob } from './ideaRules.js';
import { findIdea, listEvents, listIdeas, type RadarIdea } from './ideasRepo.js';
import { ideaJobPrompt, scanPrompt, withMemory } from './jobs.js';
import { contextFor } from './contextRepo.js';
import { withContext, type RunContext } from './contextRules.js';
import { lookUpMemory } from './memoryLookup.js';
import { cleanField, MEMORY_MAX_PLAIN, MEMORY_MAX_TITLE } from './memoryRules.js';
import type { OpenWebUIClient } from './openWebUI.js';
import type { ProjectMemoryClient } from './projectMemory.js';
import { actorOf, auditFor, parseOr400, reasonOf } from './routeHelpers.js';
import { insertRun, type RunMemory } from './runsRepo.js';
import { listSignals } from './signalsRepo.js';
import { MEMORY_QUESTIONS } from './spec.js';

/**
 * The live Radar's agent runs. The page names a card and a job; the server reads the card from the
 * database, asks the team's project memory first when the job's agent uses it, builds the job,
 * hands it to the agent in Open WebUI, and keeps the whole run (what memory said, the job, the
 * reply or the reason it failed). Super admin only. One run per card at a time, and at most
 * MAX_RUNS_IN_FLIGHT at once.
 */

export interface RunDeps {
  db: Db;
  guards: Guards;
  openWebUI?: OpenWebUIClient;
  projectMemory?: ProjectMemoryClient;
  now?: () => number;
}

/** "Check project memory" on its own asks Fit & Size's question: what exists, what would be new. */
const MEMORY_ONLY_QUESTION_OF = 'flightdeck-fit-size';
const SCAN_KEY = '#scan';
/** Runs out at once across every card, so a slip (or a stolen session) cannot fan out AI spend. */
export const MAX_RUNS_IN_FLIGHT = 3;

const clipTo = (s: string, n: number): string => (s.length > n ? s.slice(0, n) : s);

/** The question template a job asks project memory, if any. */
function memoryTemplateFor(job: IdeaJob): string | undefined {
  if (job === 'memory') return MEMORY_QUESTIONS[MEMORY_ONLY_QUESTION_OF];
  const agent = JOBS[job].agent;
  return agent ? MEMORY_QUESTIONS[agent] : undefined;
}

async function memoryFor(client: ProjectMemoryClient | undefined, template: string, idea: RadarIdea): Promise<RunMemory> {
  if (!client) return { used: false, reason: 'Project memory is not set up on the server.' };
  const card = { title: clipTo(cleanField(idea.title), MEMORY_MAX_TITLE), plain: clipTo(cleanField(idea.plain), MEMORY_MAX_PLAIN) };
  const { combined, failed } = await lookUpMemory(client, template, [card], taskFor(idea.id));
  return combined ? { used: true, ...combined, failed } : { used: false, reason: failed[0]?.reason ?? 'Project memory did not answer.' };
}

export function registerRunRoutes(app: FastifyInstance, deps: RunDeps): void {
  const { db, guards, openWebUI, projectMemory } = deps;
  const now = deps.now ?? Date.now;
  const audit = auditFor(db);
  const asks = { preHandler: guards.requireSuperAdmin, config: { rateLimit: { max: 30, timeWindow: '1 minute' } } };
  /** Cards (and the scan) with a run still out. */
  let busy: ReadonlySet<string> = new Set();

  const claim = (key: string, message: string): void => {
    if (busy.has(key)) throw new HttpError(429, 'busy', message);
    if (busy.size >= MAX_RUNS_IN_FLIGHT) throw new HttpError(429, 'busy', `${MAX_RUNS_IN_FLIGHT} agent runs are already out. Wait for one to finish.`);
    busy = new Set([...busy, key]);
  };
  const release = (key: string): void => {
    busy = new Set([...busy].filter((k) => k !== key));
  };
  const needOpenWebUI = (): OpenWebUIClient => {
    if (!openWebUI) throw new HttpError(503, 'not_configured', 'Open WebUI is not set up on the server (OPENWEBUI_BASE_URL, OPENWEBUI_API_KEY).');
    return openWebUI;
  };

  app.post('/api/radar/ideas/:id/run', asks, async (req) => {
    const { id } = parseOr400(IdeaIdParam, req.params);
    const { job } = parseOr400(RunBody, req.body);
    const idea = await findIdea(db, id);
    if (!idea) throw new HttpError(404, 'not_found', 'No such card.');
    const allowed = checkJob(job, idea);
    if (!allowed.ok) throw new HttpError(409, 'not_allowed', allowed.reason);
    const agent = JOBS[job].agent;
    const chat = agent ? needOpenWebUI() : undefined;
    if (job === 'memory' && !projectMemory) throw new HttpError(503, 'not_configured', 'Project memory is not set up on the server (PROJECT_MEMORY_URL, PROJECT_MEMORY_KEY).');
    const template = memoryTemplateFor(job);

    claim(id, `An agent is still working on “${idea.title}”. Wait for it to finish.`);
    const started = now();
    try {
      const memory = template ? await memoryFor(projectMemory, template, idea) : undefined;
      let result: { status: 'ok' | 'error'; reply?: string; error?: string; prompt?: string; context?: RunContext };
      if (!agent || !chat) {
        result = memory?.used ? { status: 'ok' } : { status: 'error', error: memory && !memory.used ? memory.reason : 'Project memory did not answer.' };
      } else {
        const events = job === 'lesson' ? [...(await listEvents(db, id))].reverse() : [];
        const base = ideaJobPrompt(idea, job as Exclude<IdeaJob, 'memory'>, events);
        const ctx = await contextFor(db, `${idea.title} ${idea.plain}`);
        const withCtx = ctx.text ? withContext(base, ctx.text) : base;
        const prompt = memory?.used ? withMemory(withCtx, memory.text) : withCtx;
        const context = ctx.text ? { context: { sources: ctx.sources, chars: ctx.chars } } : {};
        try {
          result = { status: 'ok', reply: await chat.chat(agent, prompt), prompt, ...context };
        } catch (e) {
          result = { status: 'error', error: reasonOf(e), prompt, ...context };
        }
      }
      const run = await insertRun(db, {
        ideaId: id,
        job,
        agent,
        ...result,
        ...(memory ? { memory } : {}),
        ...(template ? { task: taskFor(id) } : {}),
        durationMs: now() - started,
        userId: actorOf(req).id,
      });
      await audit(req, {
        action: 'radar.run',
        outcome: run.status === 'ok' ? 'ok' : 'error',
        detail: { idea: id, job, agent, memoryUsed: memory?.used ?? null, ...(run.error ? { reason: run.error } : {}) },
      });
      return ok({ run });
    } finally {
      release(id);
    }
  });

  app.post('/api/radar/scan', asks, async (req) => {
    const chat = needOpenWebUI();
    claim(SCAN_KEY, 'The Market Scout is still reading the last scan.');
    const started = now();
    try {
      const [signals, ideas] = await Promise.all([listSignals(db), listIdeas(db)]);
      const open = ideas.filter((i) => i.stage !== 'killed' && i.stage !== 'scaled');
      const base = scanPrompt(signals, open);
      if (!base) throw new HttpError(409, 'nothing_to_scan', 'There are no open outside signals to read. Add one first.');
      const ctx = await contextFor(db, signals.filter((s) => !s.missed).slice(0, 8).map((s) => `${s.headline} ${s.means}`).join(' '));
      const prompt = ctx.text ? withContext(base, ctx.text) : base;
      let result: { status: 'ok' | 'error'; reply?: string; error?: string; context?: RunContext } = { status: 'error' };
      const context = ctx.text ? { context: { sources: ctx.sources, chars: ctx.chars } } : {};
      try {
        result = { status: 'ok', reply: await chat.chat(SCAN_AGENT, prompt), ...context };
      } catch (e) {
        result = { status: 'error', error: reasonOf(e), ...context };
      }
      const run = await insertRun(db, { ideaId: null, job: 'scan', agent: SCAN_AGENT, ...result, prompt, durationMs: now() - started, userId: actorOf(req).id });
      await audit(req, { action: 'radar.run', outcome: run.status === 'ok' ? 'ok' : 'error', detail: { job: 'scan', agent: SCAN_AGENT, ...(run.error ? { reason: run.error } : {}) } });
      return ok({ run });
    } finally {
      release(SCAN_KEY);
    }
  });
}
