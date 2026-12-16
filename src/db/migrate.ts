import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import type { Db, Queryable } from './db.js';

/**
 * Plain SQL migrations in /migrations, applied in file-name order, each once, each in its own
 * transaction. The server runs this on every start (Render's free plan has no pre-deploy step).
 * Each transaction first takes a transaction-scoped advisory lock, so two instances never apply
 * the same file, and it works through Neon's pooled connection string too.
 */

export const MIGRATIONS_DIR = fileURLToPath(new URL('../../migrations/', import.meta.url));
const MIGRATION_LOCK = 4_242_001;
const FILE = /^\d{3}_[a-z0-9_]+\.sql$/;

export interface MigrationResult {
  applied: string[];
  alreadyApplied: number;
}

const lock = (tx: Queryable) => tx.query('SELECT pg_advisory_xact_lock($1)', [MIGRATION_LOCK]);

export async function migrate(db: Db, dir: string = MIGRATIONS_DIR): Promise<MigrationResult> {
  const files = (await readdir(dir)).filter((f) => FILE.test(f)).sort();
  await db.transaction(async (tx) => {
    await lock(tx);
    await tx.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
      name TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )`);
  });
  const applied: string[] = [];
  for (const name of files) {
    const sql = await readFile(`${dir}/${name}`, 'utf8');
    const ran = await db
      .transaction(async (tx) => {
        await lock(tx);
        const done = await tx.query('SELECT 1 FROM schema_migrations WHERE name = $1', [name]);
        if (done.rows.length > 0) return false;
        await tx.exec(sql);
        await tx.query('INSERT INTO schema_migrations (name) VALUES ($1)', [name]);
        return true;
      })
      .catch((err: unknown) => {
        throw new Error(`Migration ${name} failed: ${err instanceof Error ? err.message : String(err)}`);
      });
    if (ran) applied.push(name);
  }
  return { applied, alreadyApplied: files.length - applied.length };
}
