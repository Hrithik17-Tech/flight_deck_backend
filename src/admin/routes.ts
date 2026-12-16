import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { recentAudit } from '../audit/auditRepo.js';
import type { Guards } from '../auth/guard.js';
import type { Db } from '../db/db.js';
import { HttpError, ok } from '../http/envelope.js';
import { listAccounts } from '../users/usersRepo.js';

/** The super admin sees every account and the audit log. Nobody else reaches these. */

const AuditQuery = z.object({ limit: z.coerce.number().int().min(1).max(500).default(50) });

export function registerAdminRoutes(app: FastifyInstance, deps: { db: Db; guards: Guards }): void {
  const { db, guards } = deps;

  app.get('/api/admin/users', { preHandler: guards.requireSuperAdmin }, async () => ok({ users: await listAccounts(db) }));

  app.get('/api/admin/audit', { preHandler: guards.requireSuperAdmin }, async (req) => {
    const q = AuditQuery.safeParse(req.query);
    if (!q.success) throw new HttpError(400, 'bad_request', 'limit must be 1–500.');
    return ok({ entries: await recentAudit(db, q.data.limit) });
  });
}
