import type { FastifyInstance } from 'fastify';
import { writeAudit } from '../audit/auditRepo.js';
import type { Guards } from '../auth/guard.js';
import { userOf } from '../auth/guard.js';
import type { Db } from '../db/db.js';
import { HttpError, ok } from '../http/envelope.js';
import type { Fetch } from '../radar/upstream.js';
import { listPeople, syncPeople, type SyncCounts } from './peopleRepo.js';
import { readZingHr, TLE_COMPANIES, ZingHrError, type ZingHrConfig } from './zinghr.js';

/**
 * People from ZingHR (super admin only). GET lists them with the sync's state; POST .../sync starts a sync in the
 * background, because ZingHR takes minutes to send its list. One sync runs at a time; each one is written to the
 * audit log (counts only, never anyone's details), which is also where "last sync" is read from.
 */

declare module 'fastify' {
  interface FastifyInstance {
    /** Set in buildApp: lets tests wait for a sync to finish. */
    peopleSync: PeopleSync;
  }
}

const ACTION = 'admin.people_sync';

export interface LastSync extends Partial<SyncCounts> {
  at: string;
  outcome: 'ok' | 'error';
  by: string | null;
  /** Employees in ZingHR's answer, of every company and status. */
  seen?: number;
  /** TLE's two companies, any status. */
  inCompanies?: number;
  error?: string;
}

export interface SyncState {
  configured: boolean;
  companies: readonly string[];
  running: boolean;
  startedAt: string | null;
  startedBy: string | null;
  last: LastSync | null;
}

export interface PeopleSync {
  /** Resolves when the sync now running (if any) has finished. For tests and shutdown. */
  idle(): Promise<void>;
}

async function lastSync(db: Db): Promise<LastSync | null> {
  const { rows } = await db.query<{ at: Date; outcome: string; username: string | null; detail: Record<string, unknown> }>(
    'SELECT `at`, outcome, username, detail FROM audit_log WHERE action = $1 ORDER BY id DESC LIMIT 1',
    [ACTION],
  );
  const r = rows[0];
  if (!r) return null;
  return { ...(r.detail as Partial<LastSync>), at: new Date(r.at).toISOString(), outcome: r.outcome === 'ok' ? 'ok' : 'error', by: r.username };
}

export function registerPeopleRoutes(app: FastifyInstance, deps: { db: Db; guards: Guards; zinghr?: ZingHrConfig; fetchHr?: Fetch }): PeopleSync {
  const { db, guards, zinghr } = deps;
  let running: Promise<void> | null = null;
  let startedAt: string | null = null;
  let startedBy: string | null = null;

  const state = async (): Promise<SyncState> => ({
    configured: Boolean(zinghr),
    companies: TLE_COMPANIES,
    running: running !== null,
    startedAt,
    startedBy,
    last: await lastSync(db),
  });

  async function run(cfg: ZingHrConfig, user: { id: number; username: string }, ip: string): Promise<void> {
    const audit = (outcome: 'ok' | 'error', detail: Record<string, unknown>) =>
      writeAudit(db, { action: ACTION, outcome, userId: user.id, username: user.username, ip, detail }).catch((err: unknown) =>
        app.log.error({ err }, 'audit write failed'),
      );
    try {
      const read = await readZingHr(cfg, deps.fetchHr ?? fetch);
      const counts = await syncPeople(db, read.people);
      await audit('ok', { seen: read.seen, inCompanies: read.people.length, ...counts });
      app.log.info({ seen: read.seen, ...counts }, 'people synced from ZingHR');
    } catch (e) {
      const error = e instanceof ZingHrError ? e.message : 'The people could not be saved.';
      if (!(e instanceof ZingHrError)) app.log.error({ err: e }, 'people sync failed');
      await audit('error', { error });
    }
  }

  app.get('/api/admin/people', { preHandler: guards.requireSuperAdmin }, async () =>
    ok({ people: await listPeople(db), sync: await state() }),
  );

  app.get('/api/admin/people/sync', { preHandler: guards.requireSuperAdmin }, async () => ok({ sync: await state() }));

  app.post('/api/admin/people/sync', { preHandler: guards.requireSuperAdmin }, async (req) => {
    if (!zinghr) throw new HttpError(503, 'not_configured', 'ZingHR is not connected: set ZINGHR_TOKEN (and ZINGHR_SUBSCRIPTION) on FlightDeck’s server.');
    const user = userOf(req);
    if (!running) {
      startedAt = new Date().toISOString();
      startedBy = user.username;
      running = run(zinghr, user, req.clientIp).finally(() => {
        running = null;
        startedAt = null;
        startedBy = null;
      });
    }
    return ok({ sync: await state() });
  });

  return { idle: async () => void (await running) };
}
