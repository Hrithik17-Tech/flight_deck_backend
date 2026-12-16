import { existsSync } from 'node:fs';
import { generatePassword, hashPassword } from '../auth/password.js';
import { revokeUserSessions } from '../auth/sessionsRepo.js';
import { DEFAULT_CREDENTIALS_FILE, readCredentials, withPassword, writeCredentials } from '../users/credentialsFile.js';
import { setPassword } from '../users/usersRepo.js';
import { argValue, cliDb, run } from './shared.js';

/**
 * npm run user:password -- <username> [--file credentials.local.json]
 * A new random password for one account, signed out everywhere. Shows the password once and
 * updates the credentials file if it is here.
 */
run(async () => {
  const username = process.argv[2];
  if (!username || username.startsWith('--')) throw new Error('Usage: npm run user:password -- <username>');
  const file = argValue('--file') ?? DEFAULT_CREDENTIALS_FILE;
  const password = generatePassword(username === 'superadmin' ? 6 : 4);
  const db = cliDb();
  try {
    const id = await setPassword(db, username, await hashPassword(password));
    if (id === null) throw new Error(`No account called ${username}.`);
    const out = await revokeUserSessions(db, id);
    if (existsSync(file)) await writeCredentials(file, withPassword(await readCredentials(file), username, password), { overwrite: true });
    process.stdout.write(`New password for ${username}: ${password}\nSigned out of ${out} session(s).${existsSync(file) ? ` ${file} updated.` : ''}\n`);
  } finally {
    await db.close();
  }
});
