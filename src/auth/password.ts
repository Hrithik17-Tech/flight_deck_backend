import { randomBytes, randomInt, scrypt, timingSafeEqual, type ScryptOptions } from 'node:crypto';

/**
 * Passwords are hashed with scrypt (Node's own crypto, no native add-on to build on Render).
 * The stored form keeps its parameters, so they can be raised later without breaking old hashes:
 *   scrypt$<log2 N>$<r>$<p>$<salt, base64url>$<hash, base64url>
 */

const LOG_N = 15;
const R = 8;
const P = 1;
const KEY_LEN = 64;
const SALT_LEN = 16;
/** Longer input is refused before hashing, so nobody can make the server hash megabytes. */
export const MAX_PASSWORD_LENGTH = 256;
export const MIN_PASSWORD_LENGTH = 12;

const optionsFor = (logN: number, r: number, p: number): ScryptOptions => ({
  N: 2 ** logN,
  r,
  p,
  // scrypt needs 128 · N · r bytes; allow twice that.
  maxmem: 256 * 2 ** logN * r,
});

function derive(password: string, salt: Buffer, keyLen: number, options: ScryptOptions): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password.normalize('NFKC'), salt, keyLen, options, (err, key) => (err ? reject(err) : resolve(key)));
  });
}

export async function hashPassword(password: string): Promise<string> {
  if (password.length < MIN_PASSWORD_LENGTH || password.length > MAX_PASSWORD_LENGTH) {
    throw new RangeError(`A password must be ${MIN_PASSWORD_LENGTH}–${MAX_PASSWORD_LENGTH} characters.`);
  }
  const salt = randomBytes(SALT_LEN);
  const key = await derive(password, salt, KEY_LEN, optionsFor(LOG_N, R, P));
  return ['scrypt', LOG_N, R, P, salt.toString('base64url'), key.toString('base64url')].join('$');
}

interface Parsed {
  logN: number;
  r: number;
  p: number;
  salt: Buffer;
  key: Buffer;
}

function parse(stored: string): Parsed | null {
  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return null;
  const [logN, r, p] = parts.slice(1, 4).map(Number);
  const salt = Buffer.from(parts[4] ?? '', 'base64url');
  const key = Buffer.from(parts[5] ?? '', 'base64url');
  const sane = (n: number | undefined, max: number): n is number => Number.isInteger(n) && (n as number) >= 1 && (n as number) <= max;
  if (!sane(logN, 20) || !sane(r, 32) || !sane(p, 16) || salt.length < 8 || key.length < 32) return null;
  return { logN, r, p, salt, key };
}

/** True only for the right password. A malformed stored hash or an over-long input is simply false. */
export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const h = parse(stored);
  if (!h || password.length === 0 || password.length > MAX_PASSWORD_LENGTH) return false;
  const key = await derive(password, h.salt, h.key.length, optionsFor(h.logN, h.r, h.p));
  return timingSafeEqual(key, h.key);
}

let dummy: Promise<string> | undefined;

/**
 * Checks a password against a throwaway hash. Used when the username is unknown, so a wrong
 * username takes as long to refuse as a wrong password and the timing says nothing.
 */
export async function burnPasswordCheck(password: string): Promise<false> {
  dummy ??= hashPassword(randomBytes(24).toString('base64url'));
  await verifyPassword(password.slice(0, MAX_PASSWORD_LENGTH), await dummy);
  return false;
}

/** No 0/O, 1/l/I: easy to read aloud and type. 56 symbols, about 5.8 bits each. */
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';

/** A random password in groups of four, eg 7kQm-xP4r-Zt9w-Hb2n (4 groups ≈ 93 bits). */
export function generatePassword(groups = 4): string {
  if (!Number.isInteger(groups) || groups < 3 || groups > 12) throw new RangeError('groups must be 3–12.');
  return Array.from({ length: groups }, () => Array.from({ length: 4 }, () => ALPHABET[randomInt(ALPHABET.length)]).join('')).join('-');
}
