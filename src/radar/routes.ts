import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { writeAudit, type AuditEntry } from '../audit/auditRepo.js';
import { userOf, type Guards } from '../auth/guard.js';
import type { Db } from '../db/db.js';
import { HttpError, ok } from '../http/envelope.js';
import {
  cleanField,
  combineAnswers,
  MEMORY_MAX_IDEAS,
  MEMORY_MAX_PLAIN,
  MEMORY_MAX_TITLE,
  memoryQuestion,
  type CombinedAnswer,
  type Freshness,
  type ProjectAnswer,
} from './memoryRules.js';
import type { OpenWebUIClient } from './openWebUI.js';
import type { ProjectMemoryClient } from './projectMemory.js';
import { isRadarAgent, MEMORY_QUESTIONS, RADAR_AGENT_IDS, RADAR_AGENTS } from './spec.js';
import { UpstreamError } from './upstream.js';

/**
 * The Opportunity Radar's server side. Super admin only: the Radar screen is theirs, and these
 * routes spend AI credit and use keys that never leave the server.
 */

export const RADAR_MAX_PROMPT = 8_000;
const FRESHNESS_TTL_MS = 5 * 60_000;
const TASK = /^RADAR-[A-Za-z0-9-]{1,48}$/;

const AskBody = z.object({
  agent: z.string().refine(isRadarAgent, 'Only FlightDeck’s Radar agents may be called.'),
  prompt: z.string().trim().min(1).max(RADAR_MAX_PROMPT),
});

const Idea = z.object({
  title: z.string().trim().min(1).max(MEMORY_MAX_TITLE),
  plain: z.string().max(MEMORY_MAX_PLAIN).default(''),
});

const MemoryBody = z.object({
  agent: z.string().refine((a) => Object.prototype.hasOwnProperty.call(MEMORY_QUESTIONS, a), 'Only Radar agents that use project memory may ask it.'),
  ideas: z.array(Idea).min(1).max(MEMORY_MAX_IDEAS),
  task: z.string().regex(TASK).optional(),
});

export interface RadarDeps {
  db: Db;
  guards: Guards;
  openWebUI?: OpenWebUIClient;
  projectMemory?: ProjectMemoryClient;
  now?: () => number;
}

export interface ProjectStatus {
  project: string;
  ok: boolean;
  current?: boolean;
  commit?: string;
  lastSuccess?: string;
  reason?: string;
}

const badRequest = (issues: z.ZodError): HttpError => new HttpError(400, 'bad_request', issues.issues[0]?.message ?? 'Bad request.');

const upstreamToHttp = (e: unknown): HttpError =>
  e instanceof UpstreamError ? new HttpError(502, `${e.service}_failed`, e.message) : new HttpError(502, 'upstream_failed', 'The outside service could not be used.');

/** e.g. flightdeck-fit-size → RADAR-fit-size, the guide's story-key shape. */
const defaultTask = (agent: string): string => `RADAR-${RADAR_AGENTS.find((a) => a.id === agent)?.crewId ?? 'agent'}`;

export function registerRadarRoutes(app: FastifyInstance, deps: RadarDeps): void {
  const { db, guards, openWebUI, projectMemory } = deps;
  const now = deps.now ?? Date.now;
  /** Agents with a project memory question still out: one at a time each, so a loop cannot burn the quota. */
  let memoryBusy: ReadonlySet<string> = new Set();
  let freshnessCache: { at: number; projects: ProjectStatus[] } | undefined;

  const audit = (req: FastifyRequest, entry: Omit<AuditEntry, 'userId' | 'username' | 'ip'>) => {
    const user = userOf(req);
    return writeAudit(db, { ...entry, userId: user.id, username: user.username, ip: req.clientIp }).catch((err: unknown) => req.log.error({ err }, 'audit write failed'));
  };

  const needOpenWebUI = (): OpenWebUIClient => {
    if (!openWebUI) throw new HttpError(503, 'not_configured', 'Open WebUI is not set up on the server (OPENWEBUI_BASE_URL, OPENWEBUI_API_KEY).');
    return openWebUI;
  };
  const needMemory = (): ProjectMemoryClient => {
    if (!projectMemory) throw new HttpError(503, 'not_configured', 'Project memory is not set up on the server (PROJECT_MEMORY_URL, PROJECT_MEMORY_KEY).');
    return projectMemory;
  };

  const asks = { preHandler: guards.requireSuperAdmin, config: { rateLimit: { max: 30, timeWindow: '1 minute' } } };

  app.get('/api/radar/agents', { preHandler: guards.requireSuperAdmin }, async () => {
    const client = needOpenWebUI();
    try {
      const ids = new Set(await client.listModels());
      return ok({ ready: RADAR_AGENT_IDS.filter((id) => ids.has(id)), missing: RADAR_AGENT_IDS.filter((id) => !ids.has(id)) });
    } catch (e) {
      throw upstreamToHttp(e);
    }
  });

  app.post('/api/radar/agents/ask', asks, async (req) => {
    const parsed = AskBody.safeParse(req.body);
    if (!parsed.success) throw badRequest(parsed.error);
    const { agent, prompt } = parsed.data;
    const client = needOpenWebUI();
    try {
      const text = await client.chat(agent, prompt);
      await audit(req, { action: 'radar.agent_ask', outcome: 'ok', detail: { agent, promptChars: prompt.length, replyChars: text.length } });
      return ok({ text });
    } catch (e) {
      await audit(req, { action: 'radar.agent_ask', outcome: 'error', detail: { agent, promptChars: prompt.length, reason: e instanceof Error ? e.message : 'unknown' } });
      throw upstreamToHttp(e);
    }
  });

  app.get('/api/radar/memory/status', { preHandler: guards.requireSuperAdmin }, async () => {
    const client = needMemory();
    if (freshnessCache && now() - freshnessCache.at < FRESHNESS_TTL_MS) return ok({ projects: freshnessCache.projects });
    const settled = await Promise.allSettled(client.projects.map((p) => client.freshness(p, 'RADAR-status')));
    const projects = settled.map((s, i): ProjectStatus => {
      const project = client.projects[i] ?? '';
      if (s.status === 'rejected') return { project, ok: false, reason: s.reason instanceof Error ? s.reason.message : 'No answer.' };
      const f: Freshness = s.value;
      return { project, ok: true, ...f };
    });
    freshnessCache = { at: now(), projects };
    return ok({ projects });
  });

  app.post('/api/radar/memory/ask', asks, async (req) => {
    const parsed = MemoryBody.safeParse(req.body);
    if (!parsed.success) throw badRequest(parsed.error);
    const { agent, task } = parsed.data;
    const ideas = parsed.data.ideas.map((i) => ({ title: cleanField(i.title), plain: cleanField(i.plain) }));
    const client = needMemory();
    if (memoryBusy.has(agent)) throw new HttpError(429, 'busy', 'Project memory is still answering this agent’s last question.');
    memoryBusy = new Set([...memoryBusy, agent]);
    try {
      const question = memoryQuestion(MEMORY_QUESTIONS[agent] ?? '', ideas);
      const storyKey = task ?? defaultTask(agent);
      const settled = await Promise.allSettled(client.projects.map((p) => client.ask(p, question, storyKey)));
      const answered: ProjectAnswer[] = settled.flatMap((s, i) => (s.status === 'fulfilled' ? [{ project: client.projects[i] ?? '', ...s.value }] : []));
      const failed = settled.flatMap((s, i) =>
        s.status === 'rejected' ? [{ project: client.projects[i] ?? '', reason: s.reason instanceof Error ? s.reason.message : 'No answer.' }] : [],
      );
      const combined: CombinedAnswer | null = combineAnswers(answered);
      if (!combined) {
        await audit(req, { action: 'radar.memory_ask', outcome: 'error', detail: { agent, task: storyKey, failed } });
        throw new HttpError(502, 'project_memory_failed', failed[0]?.reason ?? 'Project memory did not answer.');
      }
      await audit(req, { action: 'radar.memory_ask', outcome: 'ok', detail: { agent, task: storyKey, ideas: ideas.length, verdict: combined.verdict ?? null, confidence: combined.confidence ?? null, failed } });
      return ok({ ...combined, failed });
    } finally {
      memoryBusy = new Set([...memoryBusy].filter((a) => a !== agent));
    }
  });
}
