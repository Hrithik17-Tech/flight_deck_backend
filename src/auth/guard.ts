import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Db } from '../db/db.js';
import { HttpError } from '../http/envelope.js';
import { toPublicUser, type PublicUser } from '../users/usersRepo.js';
import { findSessionUser } from './sessionsRepo.js';
import { bearerToken, hashToken } from './tokens.js';

declare module 'fastify' {
  interface FastifyRequest {
    /** Set by requireUser: the signed-in account. */
    user?: PublicUser;
    /** SHA-256 of the caller's token, for sign-out. */
    sessionTokenHash?: string;
    sessionExpiresAt?: Date;
  }
}

export type PreHandler = (req: FastifyRequest, reply: FastifyReply) => Promise<void>;

export interface Guards {
  requireUser: PreHandler;
  requireSuperAdmin: PreHandler;
}

/** The server decides who may do what. The app hiding a screen is a convenience, never the security. */
export function makeGuards(db: Db): Guards {
  const requireUser: PreHandler = async (req) => {
    const token = bearerToken(req.headers.authorization);
    if (!token) throw new HttpError(401, 'unauthenticated', 'Sign in first.');
    const tokenHash = hashToken(token);
    const row = await findSessionUser(db, tokenHash);
    if (!row) throw new HttpError(401, 'unauthenticated', 'Your sign-in has ended. Sign in again.');
    req.user = toPublicUser(row);
    req.sessionTokenHash = tokenHash;
    req.sessionExpiresAt = new Date(row.expires_at);
  };

  const requireSuperAdmin: PreHandler = async (req, reply) => {
    await requireUser(req, reply);
    if (!req.user?.superAdmin) throw new HttpError(403, 'forbidden', 'Only the super admin can do this.');
  };

  return { requireUser, requireSuperAdmin };
}

/** The signed-in account. Only call after requireUser has run. */
export function userOf(req: FastifyRequest): PublicUser {
  if (!req.user) throw new HttpError(401, 'unauthenticated', 'Sign in first.');
  return req.user;
}
