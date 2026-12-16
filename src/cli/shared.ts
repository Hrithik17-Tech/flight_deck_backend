import { loadDotEnv, requireDatabaseUrl } from '../config.js';
import { createPgDb, type Db } from '../db/db.js';

/** Command-line helpers: .env, one small pool, and a clean exit with a plain message on failure. */

export function cliDb(): Db {
  loadDotEnv();
  return createPgDb({ connectionString: requireDatabaseUrl(process.env), max: 2 });
}

export function argValue(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

export const hasFlag = (name: string): boolean => process.argv.includes(name);

export function run(main: () => Promise<void>): void {
  main().catch((err: unknown) => {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
}
