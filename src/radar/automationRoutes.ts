import { createHash, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { writeAudit } from '../audit/auditRepo.js';
import type { Guards } from '../auth/guard.js';
import type { Db } from '../db/db.js';
import { HttpError, ok } from '../http/envelope.js';
import { runAutomation } from './automationRunner.js';
import { enabledAutomations, findAutomation, listAutomations, runsToday, setEnabled } from './automationsRepo.js';
import { AUTOMATION_IDS, type AutomationId } from './cardBuilder.js';
import type { OpenWebUIClient } from './openWebUI.js';
import type { ProjectMemoryClient } from './projectMemory.js';
import { actorOf, auditFor, parseOr400, reasonOf } from './routeHelpers.js';
import type { Fetch } from './upstream.js';

/**
 * The live Radar's automations: the Card Builder makes cards from new outside signals or from what
 * project memory finds in TLE's apps. The super admin tests, switches on, runs and pauses them. A
 * scheduler (GitHub Actions, daily) calls the tick route with RADAR_CRON_TOKEN; it runs each
 * switched-on automation that has not made a real run today, after answering, so the call stays short.
 */

export interface AutomationDeps {
  db: Db;
  guards: Guards;
  openWebUI?: OpenWebUIClient;
  projectMemory?: ProjectMemoryClient;
  cronToken?: string;
  now?: () => number;
  fetchNews?: Fetch;
}

export interface AutomationControl {
  /** Resolves when the scheduled runs started by the last tick have finished (for tests). */
  idle: () => Promise<void>;
}

declare module 'fastify' {
  interface FastifyInstance {
    /** Set by registerAutomationRoutes: lets tests wait for scheduled runs. */
    radarAutomations: AutomationControl;
  }
}

export const SCHEDULE_TEXT = 'once a day at 7:00 AM IST';

const IdParam = z.object({ id: z.enum(AUTOMATION_IDS, { error: 'No such automation.' }) });
const SwitchBody = z.object({ on: z.boolean() });

const digest = (s: string): Buffer => createHash('sha256').update(s).digest();

function cronAllowed(req: FastifyRequest, token: string): boolean {
  const header = req.headers.authorization ?? '';
  const sent = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  return sent.length > 0 && timingSafeEqual(digest(sent), digest(token));
}

export function registerAutomationRoutes(app: FastifyInstance, deps: AutomationDeps): AutomationControl {
  const { db, guards, cronToken } = deps;
  const now = deps.now ?? Date.now;
  const runner = {
    db,
    now,
    ...(deps.openWebUI ? { openWebUI: deps.openWebUI } : {}),
    ...(deps.projectMemory ? { projectMemory: deps.projectMemory } : {}),
    ...(deps.fetchNews ? { fetchNews: deps.fetchNews } : {}),
  };
  const audit = auditFor(db);
  const admin = { preHandler: guards.requireSuperAdmin };
  const asks = { preHandler: guards.requireSuperAdmin, config: { rateLimit: { max: 20, timeWindow: '1 minute' } } };
  let busy: ReadonlySet<AutomationId> = new Set();
  let lastTick: Promise<void> = Promise.resolve();

  const claim = (id: AutomationId): void => {
    if (busy.has(id)) throw new HttpError(429, 'busy', 'This automation is still running. Wait for it to finish.');
    busy = new Set([...busy, id]);
  };
  const release = (id: AutomationId): void => {
    busy = new Set([...busy].filter((b) => b !== id));
  };

  const listed = async () => ok({ automations: await listAutomations(db, now()), schedule: { configured: Boolean(cronToken), when: SCHEDULE_TEXT } });

  app.get('/api/radar/automations', admin, listed);

  const pressed = (dry: boolean) => async (req: FastifyRequest) => {
    const { id } = parseOr400(IdParam, req.params);
    claim(id);
    try {
      const run = await runAutomation(runner, id, { dry, actor: actorOf(req) });
      await audit(req, {
        action: dry ? 'radar.automation_test' : 'radar.automation_run',
        outcome: run.status === 'ok' ? 'ok' : 'error',
        detail: { automation: id, cards: run.result?.cards.length ?? 0, ...(run.error ? { reason: run.error } : {}) },
      });
      return ok({ run });
    } finally {
      release(id);
    }
  };
  app.post('/api/radar/automations/:id/test', asks, pressed(true));
  app.post('/api/radar/automations/:id/run', asks, pressed(false));

  app.post('/api/radar/automations/:id/switch', admin, async (req) => {
    const { id } = parseOr400(IdParam, req.params);
    const { on } = parseOr400(SwitchBody, req.body);
    const auto = await findAutomation(db, id);
    if (!auto) throw new HttpError(404, 'not_found', 'No such automation.');
    if (on && !auto.tested_at) throw new HttpError(409, 'not_tested', 'Test it first, then switch it on.');
    await setEnabled(db, id, on, actorOf(req));
    await audit(req, { action: 'radar.automation_switch', outcome: 'ok', detail: { automation: id, on } });
    return listed();
  });

  /** The scheduler's call. Not a person: it uses the cron key, never a sign-in. */
  app.post('/api/radar/automations/tick', { config: { rateLimit: { max: 6, timeWindow: '1 minute' } } }, async (req, reply) => {
    if (!cronToken) throw new HttpError(503, 'not_configured', 'Scheduled runs are not set up (RADAR_CRON_TOKEN).');
    if (!cronAllowed(req, cronToken)) throw new HttpError(401, 'unauthenticated', 'Wrong scheduler key.');
    const enabled = await enabledAutomations(db);
    const due: AutomationId[] = [];
    for (const id of enabled) if (!busy.has(id) && (await runsToday(db, id, now())).real === 0) due.push(id);
    const ip = req.clientIp;
    lastTick = (async () => {
      for (const id of due) {
        if (busy.has(id)) continue;
        claim(id);
        try {
          const run = await runAutomation(runner, id, { dry: false, actor: null });
          await writeAudit(db, { action: 'radar.automation_run', outcome: run.status === 'ok' ? 'ok' : 'error', username: 'schedule', ip, detail: { automation: id, cards: run.result?.cards.length ?? 0, ...(run.error ? { reason: run.error } : {}) } });
        } catch (e) {
          // A 409 (nothing new to read) or a daily cap is not a fault: it is written down and skipped.
          await writeAudit(db, { action: 'radar.automation_run', outcome: 'refused', username: 'schedule', ip, detail: { automation: id, reason: reasonOf(e) } }).catch(() => undefined);
          req.log.info({ automation: id, reason: reasonOf(e) }, 'scheduled radar automation skipped');
        } finally {
          release(id);
        }
      }
    })();
    return reply.status(202).send(ok({ started: due, enabled }));
  });

  return { idle: () => lastTick };
}
