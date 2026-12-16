/**
 * Small in-memory guards for sign-in. One server instance (Render's free plan) keeps them in its
 * memory; a restart clears them, and the account lock in the database still holds.
 */

export interface FailureThrottle {
  /** Milliseconds until this key may try again; 0 when it may try now. */
  blockedFor(key: string): number;
  fail(key: string): void;
  clear(key: string): void;
}

const MAX_KEYS = 10_000;

/**
 * Counts wrong passwords per key (address + username). After max in windowMs that key waits out
 * the window. One address then cannot run up the account lock that would shut everyone else out.
 */
export function createFailureThrottle(max: number, windowMs: number, now: () => number = Date.now): FailureThrottle {
  const seen = new Map<string, { count: number; since: number }>();
  const live = (key: string) => {
    const entry = seen.get(key);
    if (entry && now() - entry.since >= windowMs) {
      seen.delete(key);
      return undefined;
    }
    return entry;
  };
  return {
    blockedFor(key) {
      const entry = live(key);
      return entry && entry.count >= max ? entry.since + windowMs - now() : 0;
    },
    fail(key) {
      const entry = live(key);
      if (!entry && seen.size >= MAX_KEYS) {
        for (const k of [...seen.keys()]) live(k);
        if (seen.size >= MAX_KEYS) seen.delete(seen.keys().next().value as string);
      }
      seen.set(key, entry ? { count: entry.count + 1, since: entry.since } : { count: 1, since: now() });
    },
    clear(key) {
      seen.delete(key);
    },
  };
}

export class BusyError extends Error {
  override name = 'BusyError';
}

/**
 * At most `slots` jobs at once and `queue` waiting; past that, BusyError. Keeps a burst of sign-ins
 * (each scrypt check takes 32 MB and a worker thread) from starving a small server.
 */
export function createLimiter(slots: number, queue: number): <T>(job: () => Promise<T>) => Promise<T> {
  let running = 0;
  let waiting: ReadonlyArray<() => void> = [];
  const next = () => {
    const [first, ...rest] = waiting;
    if (first) {
      waiting = rest;
      first();
    }
  };
  return async <T>(job: () => Promise<T>): Promise<T> => {
    if (running >= slots) {
      if (waiting.length >= queue) throw new BusyError('Too many sign-ins at once. Try again in a moment.');
      await new Promise<void>((resolve) => {
        waiting = [...waiting, resolve];
      });
    }
    running += 1;
    try {
      return await job();
    } finally {
      running -= 1;
      next();
    }
  };
}
