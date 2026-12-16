import { chmod, readFile, writeFile } from 'node:fs/promises';
import { z } from 'zod';
import { generatePassword, MAX_PASSWORD_LENGTH, MIN_PASSWORD_LENGTH } from '../auth/password.js';
import { isRole, SEAT_ACCOUNTS, type SeatAccount } from './seats.js';

/**
 * credentials.local.json holds the plain passwords the seed hashes into the database. It is
 * git-ignored and stays on the machine that made it: hand each person only their own line.
 */

export const DEFAULT_CREDENTIALS_FILE = 'credentials.local.json';

export interface CredentialEntry extends SeatAccount {
  password: string;
}

export interface CredentialsFile {
  note: string;
  generatedAt: string;
  accounts: CredentialEntry[];
}

const Entry = z.object({
  username: z.string().regex(/^[a-z][a-z0-9._-]{2,31}$/),
  displayName: z.string().min(1).max(80),
  role: z.string().refine(isRole, 'not a FlightDeck role'),
  personaId: z.string().regex(/^[a-z]{2,32}$/).nullable(),
  password: z.string().min(MIN_PASSWORD_LENGTH).max(MAX_PASSWORD_LENGTH),
});

const FileSchema = z.object({
  note: z.string().default(''),
  generatedAt: z.string().default(''),
  accounts: z.array(Entry).min(1),
});

const NOTE = 'SECRET. FlightDeck sign-ins. Never commit, paste in chat or put in a ticket. Give each person only their own line.';

/** A fresh password for every seat; the super admin's is longer. */
export function generateCredentials(accounts: readonly SeatAccount[] = SEAT_ACCOUNTS, now: Date = new Date()): CredentialsFile {
  return {
    note: NOTE,
    generatedAt: now.toISOString(),
    accounts: accounts.map((a) => ({ ...a, password: generatePassword(a.role === 'super_admin' ? 6 : 4) })),
  };
}

export function parseCredentials(json: string): CredentialsFile {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    throw new Error('The credentials file is not valid JSON.');
  }
  const parsed = FileSchema.safeParse(raw);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    throw new Error(`The credentials file is not right: ${first?.path.join('.') ?? ''} ${first?.message ?? ''}`.trim());
  }
  const names = parsed.data.accounts.map((a) => a.username);
  const dup = names.find((n, i) => names.indexOf(n) !== i);
  if (dup) throw new Error(`The credentials file lists ${dup} twice.`);
  const supers = parsed.data.accounts.filter((a) => a.role === 'super_admin');
  if (supers.some((a) => a.personaId !== null) || parsed.data.accounts.some((a) => a.role !== 'super_admin' && a.personaId === null)) {
    throw new Error('Only the super admin has no seat (personaId null); every other account needs one.');
  }
  return { ...parsed.data, accounts: parsed.data.accounts.map((a) => ({ ...a, role: a.role as SeatAccount['role'] })) };
}

export async function readCredentials(path: string): Promise<CredentialsFile> {
  return parseCredentials(await readFile(path, 'utf8'));
}

/** Written readable by the owner only (where the file system supports it). */
export async function writeCredentials(path: string, file: CredentialsFile, opts: { overwrite: boolean }): Promise<void> {
  await writeFile(path, `${JSON.stringify(file, null, 2)}\n`, { encoding: 'utf8', mode: 0o600, flag: opts.overwrite ? 'w' : 'wx' });
  await chmod(path, 0o600).catch(() => undefined);
}

/** The same file with one account's password changed. */
export function withPassword(file: CredentialsFile, username: string, password: string): CredentialsFile {
  return { ...file, accounts: file.accounts.map((a) => (a.username === username ? { ...a, password } : a)) };
}
