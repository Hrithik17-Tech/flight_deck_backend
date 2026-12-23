import type { FastifyReply, FastifyRequest } from 'fastify';
import { screenRulesFor } from '../access/accessRepo.js';
import type { ScreenId } from '../access/screens.js';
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
  /** Signed in, and not waiting to replace a one-time password. */
  requireUser: PreHandler;
  /** Signed in, even with a one-time password still to replace: only for me, sign-out and changing the password. */
  requireSession: PreHandler;
  requireSuperAdmin: PreHandler;
  /**
   * requireUser, and the super admin has not closed this screen to the person or their role. Closing only takes
   * away: opening a screen never gives someone actions their role does not allow.
   */
  requireScreen: (screen: ScreenId) => PreHandler;
}

/** The server decides who may do what. The app hiding a screen is a convenience, never the security. */
export function makeGuards(db: Db): Guards {
  const requireSession: PreHandler = async (req) => {
    const token = bearerToken(req.headers.authorization);
    if (!token) throw new HttpError(401, 'unauthenticated', 'Sign in first.');
    const tokenHash = hashToken(token);
    const row = await findSessionUser(db, tokenHash);
    if (!row) throw new HttpError(401, 'unauthenticated', 'Your sign-in has ended. Sign in again.');
    req.user = toPublicUser(row);
    req.sessionTokenHash = tokenHash;
    req.sessionExpiresAt = new Date(row.expires_at);
  };

  const requireUser: PreHandler = async (req, reply) => {
    await requireSession(req, reply);
    if (req.user?.mustChangePassword) {
      throw new HttpError(403, 'password_change_required', 'Choose your own password first: you signed in with a one-time password.');
    }
  };

  const requireScreen = (screen: ScreenId): PreHandler => async (req, reply) => {
    await requireUser(req, reply);
    const user = userOf(req);
    if (user.superAdmin) return;
    if ((await screenRulesFor(db, user))[screen] === false) {
      throw new HttpError(403, 'screen_closed', 'The super admin has closed this screen to you.');
    }
  };

  const requireSuperAdmin: PreHandler = async (req, reply) => {
    await requireUser(req, reply);
    if (!req.user?.superAdmin) throw new HttpError(403, 'forbidden', 'Only the super admin can do this.');
  };

  return { requireUser, requireSession, requireSuperAdmin, requireScreen };
}

/** The signed-in account. Only call after requireUser has run. */
export function userOf(req: FastifyRequest): PublicUser {
  if (!req.user) throw new HttpError(401, 'unauthenticated', 'Sign in first.');
  return req.user;
}
