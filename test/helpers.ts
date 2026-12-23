import { randomBytes } from 'node:crypto';
import mysql from 'mysql2/promise';
import type { FastifyInstance } from 'fastify';
import { buildApp, type AppDeps } from '../src/app.js';
import { hashPassword } from '../src/auth/password.js';
import type { Config } from '../src/config.js';
import { createMysqlDb, type Db } from '../src/db/db.js';
import { migrate } from '../src/db/migrate.js';
import type { Role } from '../src/users/seats.js';
import { upsertSeatAccount } from '../src/users/usersRepo.js';

/**
 * The tests' MySQL: a throwaway server (npm run db:test starts one in Docker, MySQL 8.4 like empower). Each test
 * file gets its own new database, dropped when it closes. Never point this at empower.
 */
export const TEST_MYSQL_URL = (process.env.TEST_MYSQL_URL ?? 'mysql://root:test@127.0.0.1:33307').replace(/\/+$/, '');
export const TEST_DB_PREFIX = 'fd_t_';

/** A new, empty database on the test server, and the way to drop it. */
export async function freshDatabase(): Promise<{ url: string; name: string; drop: () => Promise<void> }> {
  if (/rds\.amazonaws\.com|empower/i.test(TEST_MYSQL_URL)) throw new Error('TEST_MYSQL_URL must be a throwaway test MySQL, never empower.');
  const name = `${TEST_DB_PREFIX}${randomBytes(6).toString('hex')}`;
  const admin = await mysql.createConnection({ uri: TEST_MYSQL_URL, ssl: { rejectUnauthorized: false } });
  await admin.query(`CREATE DATABASE \`${name}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci`);
  await admin.end();
  return {
    url: `${TEST_MYSQL_URL}/${name}`,
    name,
    drop: async () => {
      const c = await mysql.createConnection({ uri: TEST_MYSQL_URL, ssl: { rejectUnauthorized: false } });
      await c.query(`DROP DATABASE IF EXISTS \`${name}\``);
      await c.end();
    },
  };
}

/** A fresh, migrated database of its own. close() drops it. */
export async function testDb(opts: { migrated?: boolean } = {}): Promise<Db> {
  const fresh = await freshDatabase();
  const db = createMysqlDb({ url: fresh.url, max: 4, ssl: 'require' });
  if (opts.migrated !== false) await migrate(db);
  return {
    ...db,
    close: async () => {
      await db.close();
      await fresh.drop();
    },
  };
}

export function testConfig(over: Partial<Config> = {}): Config {
  return {
    env: 'test',
    port: 0,
    host: '127.0.0.1',
    trustProxyHops: 0,
    databaseUrl: 'mysql://test',
    databaseSsl: 'off',
    poolMax: 1,
    corsOrigins: ['https://flightdeck.example'],
    sessionTtlMs: 12 * 3_600_000,
    loginMaxFailures: 5,
    loginFailureWindowMs: 60 * 60_000,
    loginLockMs: 15 * 60_000,
    loginIpMaxFailures: 100,
    loginRatePerMinute: 1_000,
    logLevel: 'silent',
    poaAgent: { model: 'delulu-poa', toolId: 'delulu_poa', secret: 'flightdeck-test-secret-0123456789abcdef' },
    ...over,
  };
}

export async function addUser(db: Db, u: { username: string; password: string; role?: Role; personaId?: string | null; displayName?: string }): Promise<void> {
  const role = u.role ?? 'developer';
  const personaId = u.personaId !== undefined ? u.personaId : role === 'super_admin' ? null : u.username;
  await upsertSeatAccount(db, { username: u.username, displayName: u.displayName ?? u.username, role, personaId }, await hashPassword(u.password), false);
}

export async function testApp(deps: Partial<AppDeps> & { db: Db }): Promise<FastifyInstance> {
  return buildApp({ config: testConfig(), logger: false, ...deps });
}

export interface Answer<T = unknown> {
  status: number;
  body: { success: boolean; data?: T; error?: { code: string; message: string } };
}

export async function call<T = unknown>(
  app: FastifyInstance,
  method: 'GET' | 'POST',
  url: string,
  opts: { token?: string; body?: unknown; headers?: Record<string, string> } = {},
): Promise<Answer<T>> {
  const res = await app.inject({
    method,
    url,
    headers: { ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}), ...opts.headers },
    ...(opts.body !== undefined ? { payload: opts.body as Record<string, unknown> } : {}),
  });
  return { status: res.statusCode, body: res.json() };
}

export async function login(app: FastifyInstance, username: string, password: string): Promise<string> {
  const r = await call<{ token: string }>(app, 'POST', '/api/auth/login', { body: { username, password } });
  if (r.status !== 200 || !r.body.data) throw new Error(`login failed for ${username}: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body.data.token;
}
