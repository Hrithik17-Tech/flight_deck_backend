import { hashPassword } from '../auth/password.js';
import type { Db } from '../db/db.js';
import type { CredentialEntry } from './credentialsFile.js';
import { revokeUserSessions } from '../auth/sessionsRepo.js';
import { upsertSeatAccount } from './usersRepo.js';

export interface SeedResult {
  created: string[];
  updated: string[];
}

/**
 * Puts every account from the credentials file into the database, in one transaction. Existing
 * accounts keep their password unless resetPasswords is true, and a reset signs them out everywhere.
 */
export async function seedAccounts(db: Db, accounts: readonly CredentialEntry[], resetPasswords: boolean): Promise<SeedResult> {
  // Hash first (slow on purpose), so the transaction itself is short.
  const hashed = await Promise.all(accounts.map(async (a) => ({ a, hash: await hashPassword(a.password) })));
  return db.transaction(async (tx) => {
    const created: string[] = [];
    const updated: string[] = [];
    for (const { a, hash } of hashed) {
      const { password: _password, ...account } = a;
      const { id, outcome } = await upsertSeatAccount(tx, account, hash, resetPasswords);
      if (outcome === 'updated' && resetPasswords) await revokeUserSessions(tx, id);
      (outcome === 'created' ? created : updated).push(a.username);
    }
    return { created, updated };
  });
}
