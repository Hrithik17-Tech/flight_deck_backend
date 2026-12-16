import { migrate } from '../db/migrate.js';
import { cliDb, run } from './shared.js';

/** npm run db:migrate — applies any new SQL in /migrations. The server also does this on start. */
run(async () => {
  const db = cliDb();
  try {
    const r = await migrate(db);
    process.stdout.write(r.applied.length ? `Applied: ${r.applied.join(', ')}\n` : `Up to date (${r.alreadyApplied} migrations).\n`);
  } finally {
    await db.close();
  }
});
