import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import type { Db } from './db.js';

/**
 * Plain SQL migrations in /migrations (MySQL), applied in file-name order, each once. The server runs this on every
 * start (Render's free plan has no pre-deploy step). A named lock keeps two servers from applying the same file.
 *
 * MySQL cannot roll DDL back, so a migration is written to be safe to run again (IF NOT EXISTS, checks first): one
 * cut off part-way is finished by the next start. What ran is recorded in flightdeck_migrations, a name that does
 * not collide with any other application's table in a shared database (empower).
 *
 * migrations/postgres/ holds the Postgres originals, for reference only: the runner never reads sub-folders.
 */

export const MIGRATIONS_DIR = fileURLToPath(new URL('../../migrations/', import.meta.url));
const FILE = /^\d{3}_[a-z0-9_]+\.sql$/;

export interface MigrationResult {
  applied: string[];
  alreadyApplied: number;
}

export async function migrate(db: Db, dir: string = MIGRATIONS_DIR): Promise<MigrationResult> {
  const files = (await readdir(dir)).filter((f) => FILE.test(f)).sort();
  return db.transaction(
    async (tx) => {
      await tx.query(`CREATE TABLE IF NOT EXISTS flightdeck_migrations (
        name VARCHAR(100) NOT NULL PRIMARY KEY,
        applied_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
      const { rows } = await tx.query<{ name: string }>('SELECT name FROM flightdeck_migrations');
      const done = new Set(rows.map((r) => r.name));
      const applied: string[] = [];
      for (const name of files) {
        if (done.has(name)) continue;
        const sql = await readFile(`${dir}/${name}`, 'utf8');
        try {
          await db.exec(sql);
        } catch (err) {
          throw new Error(`Migration ${name} failed: ${err instanceof Error ? err.message : String(err)}`);
        }
        await tx.query('INSERT INTO flightdeck_migrations (name) VALUES ($1)', [name]);
        applied.push(name);
      }
      return { applied, alreadyApplied: files.length - applied.length };
    },
    { lock: 'migrate', lockWaitSeconds: 300 },
  );
}
