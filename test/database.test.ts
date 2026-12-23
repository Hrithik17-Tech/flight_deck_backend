import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { verifyPassword } from '../src/auth/password.js';
import { createSession, findSessionUser, purgeOldSessions, revokeUserSessions } from '../src/auth/sessionsRepo.js';
import { hashToken, newSessionToken } from '../src/auth/tokens.js';
import { createMysqlDb, placeholdersIn, sslFor, type Db } from '../src/db/db.js';
import { migrate, MIGRATIONS_DIR } from '../src/db/migrate.js';
import { generateCredentials } from '../src/users/credentialsFile.js';
import { seedAccounts } from '../src/users/seed.js';
import { SEAT_ACCOUNTS } from '../src/users/seats.js';
import { countUsers, findUserByUsername, listAccounts, setPassword } from '../src/users/usersRepo.js';
import { freshDatabase, testDb } from './helpers.js';

const ALL_MIGRATIONS = ['001_flightdeck.sql', '002_zinghr_people.sql', '003_users_access.sql', '004_poa_agent_calls.sql'];
const TABLES = [
  'architecture_runs', 'audit_log', 'flightdeck_migrations', 'poa_agent_calls', 'poa_request_events', 'poa_requests', 'radar_automations', 'radar_context_chunks',
  'radar_context_sources', 'radar_idea_events', 'radar_ideas', 'radar_news_seen', 'radar_rejected_cards', 'radar_runs', 'radar_signals', 'screen_access', 'sessions', 'users',
];

async function tablesOf(db: Db): Promise<string[]> {
  const { rows } = await db.query<{ t: string }>('SELECT table_name AS t FROM information_schema.tables WHERE table_schema = DATABASE() ORDER BY table_name');
  return rows.map((r) => r.t);
}

describe('migrations', () => {
  it('apply once, in order, and a second run does nothing', async () => {
    const db = await testDb({ migrated: false });
    expect((await migrate(db)).applied).toEqual(ALL_MIGRATIONS);
    expect(await migrate(db)).toEqual({ applied: [], alreadyApplied: ALL_MIGRATIONS.length });
    expect(await tablesOf(db)).toEqual(TABLES);
    const auto = await db.query<{ id: string; enabled: boolean }>('SELECT id, enabled FROM radar_automations ORDER BY id');
    expect(auto.rows).toEqual([{ id: 'inside_cards', enabled: false }, { id: 'news_signals', enabled: false }, { id: 'outside_cards', enabled: false }]);
    await db.close();
  });

  it('finish over tables someone already made by hand (as in empower), and over a run cut off part-way', async () => {
    const db = await testDb({ migrated: false });
    await db.exec(await readFile(join(MIGRATIONS_DIR, '001_flightdeck.sql'), 'utf8')); // made by hand, nothing recorded
    await db.query("INSERT INTO users (username, display_name, role, persona_id, password_hash) VALUES ('kabir', 'Kabir', 'developer', 'kabir', 'h')");
    expect((await migrate(db)).applied).toEqual(ALL_MIGRATIONS);
    await db.exec(await readFile(join(MIGRATIONS_DIR, '002_zinghr_people.sql'), 'utf8')); // again: every step checks first
    expect(await countUsers(db)).toBe(1);
    const cols = await db.query<{ c: string }>("SELECT column_name AS c FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'users' AND column_name = 'employee_code'");
    expect(cols.rows).toHaveLength(1);
    await db.close();
  });

  it('name a broken migration and record only what ran', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'fd-mig-'));
    await writeFile(join(dir, '001_ok.sql'), 'CREATE TABLE IF NOT EXISTS a (id INT);');
    await writeFile(join(dir, '002_bad.sql'), 'CREATE TABLE IF NOT EXISTS b (id INT); SELECT nope_nope();');
    await writeFile(join(dir, 'notes.txt'), 'ignored');
    const db = await testDb({ migrated: false });
    await expect(migrate(db, dir)).rejects.toThrow(/Migration 002_bad.sql failed/);
    const { rows } = await db.query<{ name: string }>('SELECT name FROM flightdeck_migrations');
    expect(rows.map((r) => r.name)).toEqual(['001_ok.sql']);
    await db.close();
    await rm(dir, { recursive: true, force: true });
  });

  it('refuse an account whose seat does not fit its role, a bad username, or a row that is neither account nor person', async () => {
    const db = await testDb();
    const insert = (u: string, role: string | null, persona: string | null, hash: string | null = 'x', code: string | null = null) =>
      db.query('INSERT INTO users (username, display_name, role, persona_id, password_hash, employee_code) VALUES ($1, $1, $2, $3, $4, $5)', [u, role, persona, hash, code]);
    await expect(insert('boss', 'super_admin', 'sam')).rejects.toThrow();
    await expect(insert('dev', 'developer', null)).rejects.toThrow();
    await expect(insert('Bad Name', 'developer', 'kabir')).rejects.toThrow();
    await expect(insert('owner', 'owner', 'kabir')).rejects.toThrow();
    await expect(insert('nopass', 'developer', 'kabir', null)).rejects.toThrow();
    await expect(insert('nobody', null, null, null, null)).rejects.toThrow();
    await insert('dev', 'developer', 'kabir');
    await insert('tl1001', null, null, null, 'TL1001');
    await expect(insert('tl1001b', null, null, null, 'tl1001')).rejects.toThrow(); // codes are unique whatever their case
    expect(await countUsers(db)).toBe(1);
    await db.close();
  });
});

describe('seeding the accounts', () => {
  let db: Db;
  beforeAll(async () => {
    db = await testDb();
  });
  afterAll(async () => {
    await db.close();
  });

  it('creates every seat and the super admin with hashed passwords, and keeps passwords on a re-run', async () => {
    const creds = generateCredentials();
    expect(await seedAccounts(db, creds.accounts, false)).toEqual({ created: SEAT_ACCOUNTS.map((a) => a.username), updated: [] });
    const asha = await findUserByUsername(db, 'asha');
    expect(asha?.password_hash).toMatch(/^scrypt\$/);
    expect(asha?.locked).toBe(false);
    expect(await verifyPassword(creds.accounts[0]?.password ?? '', asha?.password_hash ?? '')).toBe(true);

    const other = generateCredentials();
    expect((await seedAccounts(db, other.accounts, false)).updated).toHaveLength(12);
    expect(await verifyPassword(creds.accounts[0]?.password ?? '', (await findUserByUsername(db, 'asha'))?.password_hash ?? '')).toBe(true);

    const asha2 = await findUserByUsername(db, 'asha');
    const token = newSessionToken();
    await createSession(db, { userId: asha2?.id ?? 0, tokenHash: hashToken(token), ttlMs: 60_000 });
    await seedAccounts(db, other.accounts, true);
    expect(await verifyPassword(other.accounts[0]?.password ?? '', (await findUserByUsername(db, 'asha'))?.password_hash ?? '')).toBe(true);
    expect(await findSessionUser(db, hashToken(token))).toBeNull();

    const all = await listAccounts(db);
    expect(all.filter((a) => a.superAdmin).map((a) => a.username)).toEqual(['superadmin']);
    expect(all.every((a) => a.active === true && a.locked === false)).toBe(true);
  });

  it('changes one password and signs that account out everywhere', async () => {
    const user = await findUserByUsername(db, 'kabir');
    if (!user) throw new Error('seed first');
    const t = newSessionToken();
    await createSession(db, { userId: user.id, tokenHash: hashToken(t), ttlMs: 60_000 });
    expect(await findSessionUser(db, hashToken(t))).not.toBeNull();
    expect(await setPassword(db, 'kabir', 'scrypt$15$8$1$x$y')).toBe(user.id);
    expect(await revokeUserSessions(db, user.id)).toBe(1);
    expect(await findSessionUser(db, hashToken(t))).toBeNull();
    expect(await setPassword(db, 'nobody', 'x')).toBeNull();
    await db.query('UPDATE sessions SET expires_at = NOW(3) - INTERVAL 8 DAY');
    await purgeOldSessions(db);
    expect((await db.query<{ n: number }>('SELECT COUNT(*) AS n FROM sessions')).rows[0]?.n).toBe(0);
  });
});

describe('the MySQL connection', () => {
  let db: Db;
  let drop: () => Promise<void>;

  beforeAll(async () => {
    const fresh = await freshDatabase();
    drop = fresh.drop;
    db = createMysqlDb({ url: fresh.url, max: 2, ssl: 'require' });
  });
  afterAll(async () => {
    await db.close();
    await drop();
  });

  it('migrates under its lock, runs transactions, and rolls back on error', async () => {
    expect(await db.ping()).toBe(true);
    const [a, b] = await Promise.all([migrate(db), migrate(db)]); // two servers starting at once
    expect([...a.applied, ...b.applied].sort()).toEqual(ALL_MIGRATIONS);
    await seedAccounts(db, generateCredentials().accounts.slice(0, 2), false);
    expect(await countUsers(db)).toBe(2);
    await expect(
      db.transaction(async (tx) => {
        await tx.query("UPDATE users SET display_name = 'changed' WHERE username = 'asha'");
        throw new Error('stop');
      }),
    ).rejects.toThrow('stop');
    expect((await findUserByUsername(db, 'asha'))?.display_name).toBe('Asha Menon');
    const user = await findUserByUsername(db, 'asha');
    const s = await createSession(db, { userId: user?.id ?? 0, tokenHash: hashToken(newSessionToken()), ttlMs: 60_000, ip: '1.2.3.4', userAgent: 'test' });
    expect(s.expiresAt.getTime()).toBeGreaterThan(Date.now());
    expect(s.expiresAt.getTime()).toBeLessThan(Date.now() + 120_000); // UTC both ways, whatever the server's own clock
  });

  it('works in UTC and strict mode on every connection', async () => {
    const { rows } = await db.query<{ tz: string; mode: string }>('SELECT @@session.time_zone AS tz, @@session.sql_mode AS mode');
    expect(rows[0]?.tz).toBe('+00:00');
    expect(rows[0]?.mode).toContain('STRICT_ALL_TABLES');
    await expect(db.query("INSERT INTO radar_news_seen (url_key, title) VALUES ($1, 't')", ['x'.repeat(400)])).rejects.toThrow();
  });

  it('turns $n into ?, keeps quoted text, and refuses objects', () => {
    expect(placeholdersIn("SELECT $2, '$1', $1, $2", ['a', 'b'])).toEqual({ sql: "SELECT ?, '$1', ?, ?", values: ['b', 'a', 'b'] });
    expect(placeholdersIn('SELECT 1 WHERE x IN ($1)', [[]]).values).toEqual([[null]]);
    expect(() => placeholdersIn('SELECT $1', [{ a: 1 }])).toThrow(/JSON.stringify/);
    expect(() => placeholdersIn('SELECT $2', ['a'])).toThrow();
  });

  it('checks Amazon RDS certificates on RDS, and is plain elsewhere unless told', () => {
    expect(sslFor('mysql://u:p@live-lms.cluster-x.ap-south-1.rds.amazonaws.com:3306/empower', '')).toBe('rds');
    expect(sslFor('mysql://u:p@127.0.0.1:3306/x', '')).toBe('off');
    expect(sslFor('mysql://u:p@127.0.0.1:3306/x', 'require')).toBe('require');
  });
});
