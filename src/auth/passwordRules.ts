import { MAX_PASSWORD_LENGTH, MIN_PASSWORD_LENGTH } from './password.js';

/**
 * What a new password must be when someone picks their own. Pure, so the app can show the same
 * rules before it sends anything (FlightDeck src/auth/passwordRules.ts keeps a copy).
 */

/** Passwords people try first. Compared without case, spaces or symbols. */
const COMMON = [
  'admin1234', 'admin12345', 'admin123456', 'adminadmin', 'password', 'password1', 'password123', 'passw0rd',
  'qwerty123', 'qwertyuiop', '123456789', '1234567890', '12345678910', '111111111111', 'iloveyou', 'welcome123',
  'letmein123', 'changeme', 'changeme123', 'flightdeck', 'flightdeck123', 'teamlease', 'teamlease123', 'superadmin',
];

const squash = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]/g, '');

/** Why this new password won't do, in plain words; null when it is fine. */
export function newPasswordProblem(username: string, current: string, next: string): string | null {
  if (next.length < MIN_PASSWORD_LENGTH) return `Use at least ${MIN_PASSWORD_LENGTH} characters.`;
  if (next.length > MAX_PASSWORD_LENGTH) return `Use at most ${MAX_PASSWORD_LENGTH} characters.`;
  if (next === current) return 'Pick a password you have not used here before.';
  if (/^\s|\s$/.test(next)) return 'Don’t start or end it with a space.';
  if (username.length >= 3 && next.toLowerCase().includes(username.toLowerCase())) return 'Don’t put your username in your password.';
  if (new Set(next).size < 5) return 'Use more different characters.';
  const plain = squash(next);
  if (COMMON.some((c) => plain === c || (c.length >= 8 && plain.startsWith(c) && plain.length - c.length <= 4))) {
    return 'That password is too easy to guess. Try three or four random words.';
  }
  return null;
}
