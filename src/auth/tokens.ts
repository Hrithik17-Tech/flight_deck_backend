import { createHash, randomBytes } from 'node:crypto';

/**
 * Sign-in tokens are 256 random bits. The browser keeps the token; the database keeps only its
 * SHA-256, so a leaked database copy cannot be used to sign in.
 */

const PREFIX = 'fd_';
const TOKEN = /^fd_[A-Za-z0-9_-]{43}$/;

export function newSessionToken(): string {
  return `${PREFIX}${randomBytes(32).toString('base64url')}`;
}

export function isSessionToken(value: string): boolean {
  return TOKEN.test(value);
}

export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/** The token from "Authorization: Bearer fd_…", or null when the header is missing or not one of ours. */
export function bearerToken(header: string | undefined): string | null {
  const m = /^Bearer\s+(\S+)$/i.exec(header?.trim() ?? '');
  const token = m?.[1];
  return token && isSessionToken(token) ? token : null;
}
