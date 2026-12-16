import { mkdirSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';

/**
 * npm run db:local — a real Postgres on this laptop with no Docker and no install (PGlite, in
 * WebAssembly). Data lives in .pglite/ (git-ignored). Then, in .env:
 *   DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5433/postgres?sslmode=disable
 * For a laptop only. Production uses Neon.
 */

const PORT = Number(process.env.LOCAL_DB_PORT ?? 5433);
const DIR = '.pglite';

mkdirSync(DIR, { recursive: true });
const db = await PGlite.create(DIR);
const server = new PGLiteSocketServer({ db, port: PORT, host: '127.0.0.1', maxConnections: 8 });
await server.start();
process.stdout.write(`Local Postgres (PGlite) on 127.0.0.1:${PORT}, data in ${DIR}/\n`);
process.stdout.write(`DATABASE_URL=postgres://postgres:postgres@127.0.0.1:${PORT}/postgres?sslmode=disable\n`);

const stop = async (): Promise<void> => {
  await server.stop();
  await db.close();
  process.exit(0);
};
process.once('SIGINT', () => void stop());
process.once('SIGTERM', () => void stop());
