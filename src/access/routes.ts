import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { writeAudit } from '../audit/auditRepo.js';
import { userOf, type Guards } from '../auth/guard.js';
import { generatePassword, hashPassword } from '../auth/password.js';
import type { Db } from '../db/db.js';
import { HttpError, ok } from '../http/envelope.js';
import {
  AccessError, findEntry, listAccessRules, listDirectory, removeSignIn, resetToOneTimePassword, setAccessRule, setActive, setRole,
  type DirectoryEntry,
} from './accessRepo.js';
import { GRANTABLE_ROLES, isGrantableRole, isScreenId, SCREEN_IDS } from './screens.js';

/**
 * Users & Access (super admin only): switch sign-in on and off, give roles (an employee from ZingHR gets sign-in
 * with a one-time password, shown once, here only: nothing is e-mailed), and open or close screens per role and
 * per person. Every change is written to the audit log, never with a password.
 */

const Id = z.coerce.number().int().positive();
const RoleBody = z.object({ role: z.string() });
const ActiveBody = z.object({ active: z.boolean() });
const RuleBody = z.object({
  kind: z.enum(['role', 'user']),
  subject: z.string().min(1).max(40),
  screen: z.string(),
  /** true: open, false: closed, null: back to the role's setting or the built-in rule. */
  open: z.boolean().nullable(),
});

export function registerAccessRoutes(app: FastifyInstance, deps: { db: Db; guards: Guards }): void {
  const { db, guards } = deps;
  const admin = { preHandler: guards.requireSuperAdmin };
  const writes = { preHandler: guards.requireSuperAdmin, config: { rateLimit: { max: 60, timeWindow: '1 minute' } } };

  const audit = (req: FastifyRequest, action: string, target: DirectoryEntry | null, detail: Record<string, unknown>) => {
    const user = userOf(req);
    return writeAudit(db, {
      action, outcome: 'ok', userId: user.id, username: user.username, ip: req.clientIp,
      detail: { ...(target ? { targetId: target.id, target: target.username } : {}), ...detail },
    }).catch((err: unknown) => req.log.error({ err }, 'audit write failed'));
  };

  const idOf = (req: FastifyRequest): number => {
    const p = Id.safeParse((req.params as { id?: string }).id);
    if (!p.success) throw new HttpError(404, 'not_found', 'No such person.');
    if (userOf(req).id === p.data) throw new HttpError(409, 'self', 'You cannot change your own account here.');
    return p.data;
  };

  /** The repository's refusals as plain HTTP answers. */
  const run = async <T>(fn: () => Promise<T>): Promise<T> => {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof AccessError) throw new HttpError(e.status, e.code, e.message);
      throw e;
    }
  };

  app.get('/api/admin/access', admin, async () =>
    ok({ people: await listDirectory(db), rules: await listAccessRules(db), screens: SCREEN_IDS, roles: GRANTABLE_ROLES }),
  );

  /** Gives a role. An employee without sign-in gets it, and the answer carries their one-time password (once). */
  app.post('/api/admin/access/users/:id/role', writes, async (req) => {
    const id = idOf(req);
    const body = RoleBody.safeParse(req.body);
    if (!body.success || !isGrantableRole(body.data.role)) throw new HttpError(400, 'bad_role', 'Pick one of FlightDeck’s roles.');
    const role = body.data.role;
    const before = await findEntry(db, id);
    if (!before) throw new HttpError(404, 'not_found', 'No such person.');
    const oneTime = before.hasSignIn ? null : generatePassword(4);
    const { entry, gaveSignIn } = await run(async () => setRole(db, id, role, oneTime ? await hashPassword(oneTime) : null));
    await audit(req, gaveSignIn ? 'admin.access_sign_in_given' : 'admin.access_role_changed', entry, { from: before.role, role });
    return ok({ person: entry, ...(gaveSignIn && oneTime ? { oneTimePassword: oneTime } : {}) });
  });

  app.post('/api/admin/access/users/:id/active', writes, async (req) => {
    const id = idOf(req);
    const body = ActiveBody.safeParse(req.body);
    if (!body.success) throw new HttpError(400, 'bad_request', 'Say whether to switch sign-in on or off.');
    const entry = await run(() => setActive(db, id, body.data.active));
    await audit(req, body.data.active ? 'admin.access_enabled' : 'admin.access_disabled', entry, {});
    return ok({ person: entry });
  });

  app.post('/api/admin/access/users/:id/reset-password', writes, async (req) => {
    const id = idOf(req);
    const oneTime = generatePassword(4);
    const entry = await run(async () => resetToOneTimePassword(db, id, await hashPassword(oneTime)));
    await audit(req, 'admin.access_password_reset', entry, {});
    return ok({ person: entry, oneTimePassword: oneTime });
  });

  app.post('/api/admin/access/users/:id/remove-sign-in', writes, async (req) => {
    const id = idOf(req);
    const entry = await run(() => removeSignIn(db, id));
    await audit(req, 'admin.access_sign_in_removed', entry, {});
    return ok({ person: entry });
  });

  app.post('/api/admin/access/rules', writes, async (req) => {
    const body = RuleBody.safeParse(req.body);
    if (!body.success || !isScreenId(body.data.screen)) throw new HttpError(400, 'bad_request', 'Send a role or person, a screen, and open: true, false or null.');
    const { kind, subject, screen, open } = body.data;
    let target: DirectoryEntry | null = null;
    if (kind === 'role') {
      if (!isGrantableRole(subject)) throw new HttpError(400, 'bad_role', 'Pick one of FlightDeck’s roles.');
    } else {
      const id = Id.safeParse(subject);
      target = id.success ? await findEntry(db, id.data) : null;
      if (!target || !target.hasSignIn || target.kind === 'super_admin') throw new HttpError(404, 'not_found', 'Screens can be set only for someone who can sign in.');
    }
    await setAccessRule(db, kind, kind === 'role' ? subject : String(target!.id), screen, open, userOf(req).id);
    await audit(req, 'admin.access_screen', target, { kind, ...(kind === 'role' ? { role: subject } : {}), screen, open });
    return ok({ rules: await listAccessRules(db) });
  });
}
