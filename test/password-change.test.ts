import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { recentAudit } from '../src/audit/auditRepo.js';
import { newPasswordProblem } from '../src/auth/passwordRules.js';
import type { Db } from '../src/db/db.js';
import { addUser, call, login, testApp, testDb } from './helpers.js';

const OLD = 'Shared-Seat-Pass-1';
const NEW = 'orange-kettle-river-42';

describe('the new password rules', () => {
  it('take a long, uncommon password', () => {
    expect(newPasswordProblem('asha', OLD, NEW)).toBeNull();
    expect(newPasswordProblem('asha', OLD, 'Tq7k-Mw3x-Pz9a')).toBeNull();
  });

  it('refuse short, reused, username-based, repetitive, padded and common ones', () => {
    expect(newPasswordProblem('asha', OLD, 'short-pass')).toMatch(/at least 12/);
    expect(newPasswordProblem('asha', OLD, 'x'.repeat(257))).toMatch(/at most 256/);
    expect(newPasswordProblem('asha', OLD, OLD)).toMatch(/not used here before/);
    expect(newPasswordProblem('asha', OLD, 'my-ASHA-password-9')).toMatch(/username/);
    expect(newPasswordProblem('asha', OLD, 'abababababababab')).toMatch(/different characters/);
    expect(newPasswordProblem('asha', OLD, ' leading-space-pass')).toMatch(/space/);
    expect(newPasswordProblem('asha', OLD, 'Admin@123456')).toMatch(/too easy/);
    expect(newPasswordProblem('asha', OLD, 'Password123!')).toMatch(/too easy/);
    expect(newPasswordProblem('asha', OLD, 'FlightDeck@2027')).toMatch(/too easy/);
  });
});

describe('changing your own password', () => {
  let db: Db;
  let app: FastifyInstance;

  beforeAll(async () => {
    db = await testDb();
    for (const u of ['asha', 'rohan', 'kabir', 'neha']) await addUser(db, { username: u, password: OLD, role: 'requester', personaId: u });
    app = await testApp({ db });
  });
  afterAll(async () => {
    await app.close();
    await db.close();
  });

  it('needs a sign-in', async () => {
    expect((await call(app, 'POST', '/api/auth/password', { body: { currentPassword: OLD, newPassword: NEW } })).status).toBe(401);
  });

  it('changes it, keeps this session, signs out the others, and leaves other accounts alone', async () => {
    const here = await login(app, 'asha', OLD);
    const elsewhere = await login(app, 'asha', OLD);
    const r = await call<{ otherSessionsSignedOut: number }>(app, 'POST', '/api/auth/password', { token: here, body: { currentPassword: OLD, newPassword: NEW } });
    expect(r).toEqual({ status: 200, body: { success: true, data: { otherSessionsSignedOut: 1 } } });
    expect((await call(app, 'GET', '/api/auth/me', { token: here })).status).toBe(200);
    expect((await call(app, 'GET', '/api/auth/me', { token: elsewhere })).status).toBe(401);
    expect((await call(app, 'POST', '/api/auth/login', { body: { username: 'asha', password: OLD } })).status).toBe(401);
    expect((await call(app, 'POST', '/api/auth/login', { body: { username: 'asha', password: NEW } })).status).toBe(200);
    expect((await call(app, 'POST', '/api/auth/login', { body: { username: 'rohan', password: OLD } })).status).toBe(200);
    const entry = (await recentAudit(db, 10)).find((e) => e.action === 'auth.password_changed');
    expect(entry).toMatchObject({ username: 'asha', outcome: 'ok', detail: { otherSessionsSignedOut: 1 } });
    expect(JSON.stringify(await recentAudit(db, 50))).not.toContain(NEW);
  });

  it('refuses a wrong current password with 403, so the app stays signed in', async () => {
    const token = await login(app, 'rohan', OLD);
    const r = await call(app, 'POST', '/api/auth/password', { token, body: { currentPassword: 'not-my-password', newPassword: NEW } });
    expect(r.status).toBe(403);
    expect(r.body.error?.code).toBe('wrong_current_password');
    expect((await call(app, 'GET', '/api/auth/me', { token })).status).toBe(200);
    expect((await recentAudit(db, 1))[0]).toMatchObject({ action: 'auth.password_change_failed', username: 'rohan' });
  });

  it('explains a weak new password, and changes nothing', async () => {
    const token = await login(app, 'kabir', OLD);
    const weak = await call(app, 'POST', '/api/auth/password', { token, body: { currentPassword: OLD, newPassword: 'Admin@1234' } });
    expect(weak.status).toBe(400);
    expect(weak.body.error).toEqual({ code: 'weak_password', message: 'Use at least 12 characters.' });
    expect((await call(app, 'POST', '/api/auth/password', { token, body: { currentPassword: OLD } })).status).toBe(400);
    expect((await call(app, 'POST', '/api/auth/login', { body: { username: 'kabir', password: OLD } })).status).toBe(200);
  });

  it('stops guessing the current password after five tries, even with the right one', async () => {
    const token = await login(app, 'neha', OLD);
    const tries: number[] = [];
    for (let i = 0; i < 5; i += 1) tries.push((await call(app, 'POST', '/api/auth/password', { token, body: { currentPassword: `guess-${i}-guess`, newPassword: NEW } })).status);
    expect(tries).toEqual([403, 403, 403, 403, 403]);
    const blocked = await call(app, 'POST', '/api/auth/password', { token, body: { currentPassword: OLD, newPassword: NEW } });
    expect(blocked.status).toBe(429);
    expect(blocked.body.error?.code).toBe('too_many_tries');
  });
});
