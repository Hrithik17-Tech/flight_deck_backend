import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Db } from '../src/db/db.js';
import { addUser, call, login, testApp, testConfig, testDb } from './helpers.js';

const PW = 'kQm7-xP4r-Zt9w-Hb2n';
const KEY = 'poa-log-key-for-tests-0123456789abcdef';

const row = (over: Record<string, unknown> = {}) => ({
  record_id: 'a'.repeat(32), at: '2026-12-23T11:24:03.123+00:00', request_id: 'RUN-59FE02', request_title: 'Alumni portal',
  request_status: 'HANDED_OFF', agent: 'coding', agent_name: 'Coding agent', protocol: 'http', host: 'coding.test/messages', model: '',
  tool: '', action: 'skip', message_id: 'M-1', message_type: 'handoff', stage: 'BRANCHED', task_key: 'APP-528', attempt: 0,
  connected: false, outcome: 'not_connected', http_status: null, will_retry: true, error: 'coding is not connected', detail: {},
  duration_ms: 0, source: 'poa-control-room.vercel.app', ...over,
});

describe('POA’s record of agent connections', () => {
  let db: Db;
  let app: FastifyInstance;
  let closed: FastifyInstance;
  let boss: string;
  let kabir: string;

  beforeAll(async () => {
    db = await testDb();
    await addUser(db, { username: 'superadmin', password: PW, role: 'super_admin' });
    await addUser(db, { username: 'kabir', password: PW, role: 'developer' });
    app = await testApp({ db, config: testConfig({ poaAgentLogToken: KEY }) });
    closed = await testApp({ db });
    boss = await login(app, 'superadmin', PW);
    kabir = await login(app, 'kabir', PW);
  });
  afterAll(async () => {
    await app.close();
    await closed.close();
    await db.close();
  });

  it('takes rows only with POA’s key, and is closed when no key is set', async () => {
    expect((await call(closed, 'POST', '/api/poa/agent-calls', { token: KEY, body: { rows: [row()] } })).status).toBe(404);
    expect((await call(app, 'POST', '/api/poa/agent-calls', { body: { rows: [row()] } })).status).toBe(401);
    expect((await call(app, 'POST', '/api/poa/agent-calls', { token: 'x'.repeat(40), body: { rows: [row()] } })).status).toBe(401);
    expect((await call(app, 'POST', '/api/poa/agent-calls', { token: boss, body: { rows: [row()] } })).status).toBe(401);
  });

  it('writes each row once, with its request, agent, outcome and failure', async () => {
    const ok = row({ record_id: 'b'.repeat(32), agent: 'design', action: 'send', outcome: 'ok', connected: true, http_status: 200,
      error: null, stage: 'ARCH_APPROVED', detail: { replies: 1 }, duration_ms: 812 });
    const first = await call<{ written: number; accepted: string[] }>(app, 'POST', '/api/poa/agent-calls', { token: KEY, body: { rows: [row(), ok] } });
    expect(first.status).toBe(200);
    expect(first.body.data).toEqual({ written: 2, accepted: ['a'.repeat(32), 'b'.repeat(32)] });
    const again = await call<{ written: number; accepted: string[] }>(app, 'POST', '/api/poa/agent-calls', { token: KEY, body: { rows: [row()] } });
    expect(again.body.data).toEqual({ written: 0, accepted: ['a'.repeat(32)] });          // sent twice, stored once

    const { rows } = await db.query<Record<string, unknown>>('SELECT * FROM poa_agent_calls ORDER BY id');
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ request_id: 'RUN-59FE02', agent: 'coding', outcome: 'not_connected', task_key: 'APP-528', error: 'coding is not connected' });
    expect(Boolean(rows[0]!.connected)).toBe(false);
    expect(new Date(rows[0]!.at as string | Date).toISOString()).toBe('2026-12-23T11:24:03.123Z');
    expect(rows[1]).toMatchObject({ agent: 'design', outcome: 'ok', http_status: 200, duration_ms: 812, stage: 'ARCH_APPROVED' });
  });

  it('refuses rows that are not POA’s shape', async () => {
    for (const bad of [row({ record_id: 'nothex' }), row({ outcome: 'great' }), row({ at: 'yesterday' }), row({ agent: '' })]) {
      expect((await call(app, 'POST', '/api/poa/agent-calls', { token: KEY, body: { rows: [bad] } })).status).toBe(400);
    }
    expect((await call(app, 'POST', '/api/poa/agent-calls', { token: KEY, body: { rows: [] } })).status).toBe(400);
  });

  it('lets only the super admin read them, newest first, by request, agent or outcome', async () => {
    expect((await call(app, 'GET', '/api/admin/agent-calls', { token: kabir })).status).toBe(403);
    const all = await call<{ calls: { agent: string }[] }>(app, 'GET', '/api/admin/agent-calls', { token: boss });
    expect(all.body.data!.calls.map((c) => c.agent)).toEqual(['design', 'coding']);
    const failed = await call<{ calls: unknown[] }>(app, 'GET', '/api/admin/agent-calls?outcome=not_connected&requestId=RUN-59FE02', { token: boss });
    expect(failed.body.data!.calls).toHaveLength(1);
  });
});
