import { migrate } from '../db/migrate.js';
import { DEFAULT_CREDENTIALS_FILE, readCredentials } from '../users/credentialsFile.js';
import { seedAccounts } from '../users/seed.js';
import { argValue, cliDb, hasFlag, run } from './shared.js';

/**
 * npm run db:seed [-- --file credentials.local.json] [--reset-passwords]
 * Creates every account in the credentials file. Prints usernames only, never a password.
 */
run(async () => {
  const file = argValue('--file') ?? DEFAULT_CREDENTIALS_FILE;
  const reset = hasFlag('--reset-passwords');
  const creds = await readCredentials(file).catch((err: unknown) => {
    throw new Error(`Could not read ${file}: ${err instanceof Error ? err.message : String(err)}\nRun npm run credentials:generate first.`);
  });
  const db = cliDb();
  try {
    await migrate(db);
    const r = await seedAccounts(db, creds.accounts, reset);
    process.stdout.write(`Created: ${r.created.join(', ') || 'none'}\n`);
    process.stdout.write(`Already there${reset ? ' (passwords reset)' : ' (passwords kept)'}: ${r.updated.join(', ') || 'none'}\n`);
  } finally {
    await db.close();
  }
});
