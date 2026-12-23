import { createHash, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Guards } from '../auth/guard.js';
import type { Db } from '../db/db.js';
import { HttpError, ok } from '../http/envelope.js';
import { parseOr400 } from '../radar/routeHelpers.js';

/**
 * POA's record of every connection to a team agent (send, poll, skip), kept in poa_agent_calls (migration 004).
 *
 * POA runs on Vercel, which cannot reach the database, so POA sends its rows here:
 *   POST /api/poa/agent-calls   Bearer POA_AGENT_LOG_TOKEN, {"rows": [...]} (at most 200). Each row is checked, then
 *                               written once (record_id is unique: a batch POA sends again is not doubled).
 *                               Answers {"written", "accepted": [record_id…]}: POA drops exactly those from its outbox.
 *   GET  /api/admin/agent-calls the super admin reads them, newest first (?requestId= &agent= &outcome= &limit=).
 * Without POA_AGENT_LOG_TOKEN the POST is closed (404), so nobody can write here by accident.
 */

const OUTCOMES = ['ok', 'waiting', 'failed', 'rejected', 'not_connected', 'error'] as const;
const ACTIONS = ['send', 'poll', 'skip'] as const;
const MAX_ROWS = 200;
const BODY_LIMIT = 2_000_000;

const s = (n: number) => z.string().max(n).default('');
const Row = z.object({
  record_id: z.string().regex(/^[a-f0-9]{32}$/, 'record_id must be 32 hex characters'),
  at: z.string().datetime({ offset: true }),
  request_id: s(40),
  request_title: s(200),
  request_status: s(40),
  agent: z.string().min(1).max(40),
  agent_name: s(100),
  protocol: s(40),
  host: s(200),
  model: s(100),
  tool: s(100),
  action: z.enum(ACTIONS),
  message_id: s(40),
  message_type: s(20),
  stage: s(40),
  task_key: s(40),
  attempt: z.number().int().min(0).max(1_000_000).default(0),
  connected: z.boolean(),
  outcome: z.enum(OUTCOMES),
  http_status: z.number().int().min(0).max(999).nullable().default(null),
  will_retry: z.boolean().default(false),
  error: z.string().max(2000).nullable().default(null),
  detail: z.record(z.string(), z.unknown()).nullable().default(null),
  duration_ms: z.number().int().min(0).max(86_400_000).default(0),
  source: s(100),
});
const Batch = z.object({ rows: z.array(Row).min(1).max(MAX_ROWS) });
const ListQuery = z.object({
  requestId: z.string().max(40).optional(),
  agent: z.string().max(40).optional(),
  outcome: z.enum(OUTCOMES).optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});

const digest = (v: string): Buffer => createHash('sha256').update(v).digest();

function tokenAllowed(req: FastifyRequest, token: string): boolean {
  const header = req.headers.authorization ?? '';
  const sent = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  return sent.length > 0 && timingSafeEqual(digest(sent), digest(token));
}

/** ISO time → MySQL DATETIME(3) in UTC. */
export const mysqlTime = (iso: string): string => new Date(iso).toISOString().replace('T', ' ').replace('Z', '');

export function registerAgentCallsRoutes(app: FastifyInstance, deps: { db: Db; guards: Guards; token?: string }): void {
  const { db, guards, token } = deps;

  app.post('/api/poa/agent-calls', { bodyLimit: BODY_LIMIT, config: { rateLimit: { max: 120, timeWindow: '1 minute' } } }, async (req) => {
    if (!token) throw new HttpError(404, 'not_found', 'Not found.');
    if (!tokenAllowed(req, token)) throw new HttpError(401, 'unauthenticated', 'Wrong POA log key.');
    const { rows } = parseOr400(Batch, req.body);
    let written = 0;
    for (const r of rows) {
      const res = await db.query(
        `INSERT IGNORE INTO poa_agent_calls (record_id, at, request_id, request_title, request_status, agent, agent_name, protocol, host,
           model, tool, action, message_id, message_type, stage, task_key, attempt, connected, outcome, http_status, will_retry, error,
           detail, duration_ms, source)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25)`,
        [r.record_id, mysqlTime(r.at), r.request_id, r.request_title, r.request_status, r.agent, r.agent_name, r.protocol, r.host,
          r.model, r.tool, r.action, r.message_id, r.message_type, r.stage, r.task_key, r.attempt, r.connected, r.outcome, r.http_status,
          r.will_retry, r.error, r.detail ? JSON.stringify(r.detail).slice(0, 20_000) : null, r.duration_ms, r.source],
      );
      written += res.affectedRows;
    }
    // every row of the batch is in the table now (new, or there from an earlier send): POA may drop them all
    return ok({ written, accepted: rows.map((r) => r.record_id) });
  });

  app.get('/api/admin/agent-calls', { preHandler: guards.requireSuperAdmin }, async (req) => {
    const q = parseOr400(ListQuery, req.query);
    const where: string[] = [];
    const params: unknown[] = [];
    if (q.requestId) where.push(`request_id = $${params.push(q.requestId)}`);
    if (q.agent) where.push(`agent = $${params.push(q.agent)}`);
    if (q.outcome) where.push(`outcome = $${params.push(q.outcome)}`);
    const { rows } = await db.query(
      `SELECT id, record_id, at, request_id, request_title, request_status, agent, agent_name, protocol, host, model, tool, action, message_id,
              message_type, stage, task_key, attempt, connected, outcome, http_status, will_retry, error, detail, duration_ms, source
         FROM poa_agent_calls ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT $${params.push(q.limit)}`,
      params,
    );
    return ok({ calls: rows });
  });
}
