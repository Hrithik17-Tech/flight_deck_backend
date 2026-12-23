import mysql from 'mysql2/promise';

/**
 * Before the tests: the test MySQL must answer (npm run db:test starts it). After them: drop any test database a
 * crashed run left behind.
 */

const URL = (process.env.TEST_MYSQL_URL ?? 'mysql://root:test@127.0.0.1:33307').replace(/\/+$/, '');

async function dropLeftovers(): Promise<void> {
  const c = await mysql.createConnection({ uri: URL, ssl: { rejectUnauthorized: false } });
  const [rows] = await c.query("SELECT schema_name AS name FROM information_schema.schemata WHERE schema_name LIKE 'fd\\_t\\_%'");
  for (const r of rows as { name: string }[]) await c.query(`DROP DATABASE IF EXISTS \`${r.name}\``);
  await c.end();
}

export async function setup(): Promise<void> {
  if (/rds\.amazonaws\.com|empower/i.test(URL)) throw new Error('TEST_MYSQL_URL must be a throwaway test MySQL, never empower.');
  try {
    await dropLeftovers();
  } catch (e) {
    throw new Error(`The test MySQL at ${URL.replace(/:[^:@/]*@/, ':***@')} is not answering. Start it with: npm run db:test\n(${e instanceof Error ? e.message : String(e)})`);
  }
}

export async function teardown(): Promise<void> {
  await dropLeftovers().catch(() => undefined);
}
