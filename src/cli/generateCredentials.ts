import { DEFAULT_CREDENTIALS_FILE, generateCredentials, writeCredentials } from '../users/credentialsFile.js';
import { argValue, hasFlag, run } from './shared.js';

/**
 * npm run credentials:generate [-- --file credentials.local.json] [--force]
 * A new random password for every seat and the super admin, written to a git-ignored file.
 * Refuses to overwrite an existing file unless --force. Prints usernames only.
 */
run(async () => {
  const file = argValue('--file') ?? DEFAULT_CREDENTIALS_FILE;
  const creds = generateCredentials();
  await writeCredentials(file, creds, { overwrite: hasFlag('--force') }).catch((err: unknown) => {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') throw new Error(`${file} already exists. Use --force to replace every password.`);
    throw err;
  });
  process.stdout.write(`Wrote ${creds.accounts.length} accounts to ${file} (passwords inside, keep it private):\n`);
  for (const a of creds.accounts) process.stdout.write(`  ${a.username.padEnd(12)} ${a.role}\n`);
  process.stdout.write('Next: npm run db:seed\n');
});
