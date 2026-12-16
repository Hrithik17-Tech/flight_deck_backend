import type { FastifyRequest } from 'fastify';
import type { z } from 'zod';
import { writeAudit, type AuditEntry } from '../audit/auditRepo.js';
import { userOf } from '../auth/guard.js';
import type { Db } from '../db/db.js';
import { HttpError } from '../http/envelope.js';
import type { Actor } from './ideasRepo.js';
import { UpstreamError } from './upstream.js';

/** Small pieces every Radar route uses. */

export type RadarAudit = (req: FastifyRequest, entry: Omit<AuditEntry, 'userId' | 'username' | 'ip'>) => Promise<void>;

/** Writes to audit_log as the signed-in account. A failed write is logged, never shown to the caller. */
export function auditFor(db: Db): RadarAudit {
  return (req, entry) => {
    const user = userOf(req);
    return writeAudit(db, { ...entry, userId: user.id, username: user.username, ip: req.clientIp }).catch((err: unknown) => req.log.error({ err }, 'audit write failed'));
  };
}

export const actorOf = (req: FastifyRequest): Actor => {
  const u = userOf(req);
  return { id: u.id, username: u.username };
};

export const badRequest = (issues: z.ZodError): HttpError => new HttpError(400, 'bad_request', issues.issues[0]?.message ?? 'Bad request.');

/** Parse with a schema, or answer 400 with its first message. */
export function parseOr400<T extends z.ZodType>(schema: T, value: unknown): z.infer<T> {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw badRequest(parsed.error);
  return parsed.data;
}

export const upstreamToHttp = (e: unknown): HttpError =>
  e instanceof UpstreamError ? new HttpError(502, `${e.service}_failed`, e.message) : new HttpError(502, 'upstream_failed', 'The outside service could not be used.');

export const reasonOf = (e: unknown): string => (e instanceof Error ? e.message : 'Something went wrong.');

export const STALE = (title: string): HttpError =>
  new HttpError(409, 'stale', `“${title}” was changed since this page loaded. Reload to see the latest, then try again.`);
