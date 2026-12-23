import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AccessRules, DirectoryEntry } from '../src/access/accessRepo.js';
import type { Db } from '../src/db/db.js';
import { syncPeople } from '../src/hr/peopleRepo.js';
import type { HrPerson } from '../src/hr/zinghr.js';
import { addUser, call, login, testApp, testDb } from './helpers.js';

const PW = 'kQm7-xP4r-Zt9w-Hb2n';
const NEW_PW = 'Rv8n-Lq3t-Wd6y-Kp2m';

const person = (code: string, name: string, employmentStatus = 'Active', designation = 'Engineer'): HrPerson => ({
  employeeCode: code, employeeName: name, email: `${code.toLowerCase()}@teamlease.com`, department: 'Technology', subDepartment: 'Engineering',
  designation, grade: 'L4', employmentStatus, reportingManagerName: 'Meera Lead', reportingManagerCode: 'TL0001',
  reportingManagerEmail: 'meera.lead@teamlease.com', attributeTypeUnitCode: 'TeamLeaseEdtechLimited',
});

describe('Users & Access', () => {
  let db: Db;
  let app: FastifyInstance;
  let boss: string;
  let kabir: string;

  const directory = async () => (await call<{ people: DirectoryEntry[]; rules: AccessRules; screens: string[]; roles: string[] }>(app, 'GET', '/api/admin/access', { token: boss })).body.data!;
  const find = async (username: string) => (await directory()).people.find((p) => p.username === username)!;

  beforeAll(async () => {
    db = await testDb();
    await addUser(db, { username: 'superadmin', password: PW, role: 'super_admin' });
    await addUser(db, { username: 'kabir', password: PW, role: 'developer' });
    await addUser(db, { username: 'asha', password: PW, role: 'requester' });
    await syncPeople(db, [person('TL1001', 'Priya Iyer'), person('TL1002', 'Arjun Das'), person('TL1003', 'Noor Khan')]);
    await db.query("UPDATE users SET employment_status = 'In Active', active = FALSE WHERE employee_code = 'TL1003'");
    app = await testApp({ db });
    boss = await login(app, 'superadmin', PW);
    kabir = await login(app, 'kabir', PW);
  });
  afterAll(async () => {
    await app.close();
    await db.close();
  });

  it('is for the super admin only', async () => {
    expect((await call(app, 'GET', '/api/admin/access', { token: kabir })).status).toBe(403);
    expect((await call(app, 'POST', '/api/admin/access/rules', { token: kabir, body: { kind: 'role', subject: 'developer', screen: 'memory', open: false } })).status).toBe(403);
    expect((await call(app, 'GET', '/api/admin/access')).status).toBe(401);
  });

  it('lists everyone by kind: the super admin, the seats, then employees', async () => {
    const d = await directory();
    expect(d.people.map((p) => p.kind)).toEqual(['super_admin', 'seat', 'seat', 'employee', 'employee', 'employee']);
    const priya = d.people.find((p) => p.employeeCode === 'TL1001')!;
    expect(priya).toMatchObject({ username: 'tl1001', role: null, hasSignIn: false, canSignIn: false, department: 'Technology', company: 'TeamLeaseEdtechLimited' });
    expect(d.roles).not.toContain('super_admin');
    expect(d.screens).toContain('requests');
    expect(JSON.stringify(d)).not.toContain('scrypt');
  });

  it('gives an employee sign-in with a one-time password, shown once, that must be changed before anything else', async () => {
    const priya = await find('tl1001');
    const r = await call<{ person: DirectoryEntry; oneTimePassword: string }>(app, 'POST', `/api/admin/access/users/${priya.id}/role`, { token: boss, body: { role: 'developer' } });
    expect(r.status).toBe(200);
    expect(r.body.data?.person).toMatchObject({ role: 'developer', personaId: 'kabir', hasSignIn: true, canSignIn: true, mustChangePassword: true });
    const otp = r.body.data!.oneTimePassword;
    expect(otp).toMatch(/^[A-Za-z0-9]{4}(-[A-Za-z0-9]{4}){3}$/);

    const t = await login(app, 'tl1001', otp);
    const me = await call<{ user: { displayName: string; personaId: string; mustChangePassword: boolean } }>(app, 'GET', '/api/auth/me', { token: t });
    expect(me.body.data?.user).toMatchObject({ displayName: 'Priya Iyer', personaId: 'kabir', mustChangePassword: true });
    const blocked = await call(app, 'GET', '/api/poa/me', { token: t });
    expect(blocked.status).toBe(403);
    expect(blocked.body.error?.code).toBe('password_change_required');

    expect((await call(app, 'POST', '/api/auth/password', { token: t, body: { currentPassword: otp, newPassword: NEW_PW } })).status).toBe(200);
    expect((await call(app, 'GET', '/api/poa/me', { token: t })).status).toBe(200);
    expect((await find('tl1001')).mustChangePassword).toBe(false);

    // A second role change keeps the password and gives no new one.
    const again = await call<{ oneTimePassword?: string }>(app, 'POST', `/api/admin/access/users/${priya.id}/role`, { token: boss, body: { role: 'qa' } });
    expect(again.body.data?.oneTimePassword).toBeUndefined();
    expect((await call(app, 'GET', '/api/poa/me', { token: t })).status).toBe(401); // signed out to pick up the new role
    const t2 = await login(app, 'tl1001', NEW_PW);
    expect((await call<{ user: { role: string; personaId: string } }>(app, 'GET', '/api/auth/me', { token: t2 })).body.data?.user).toMatchObject({ role: 'qa', personaId: 'ishita' });
  });

  it('refuses sign-in for someone who is not Active in ZingHR, the super admin, yourself, and a made-up role', async () => {
    const noor = await find('tl1003');
    const r = await call(app, 'POST', `/api/admin/access/users/${noor.id}/role`, { token: boss, body: { role: 'developer' } });
    expect(r.status).toBe(409);
    expect(r.body.error?.code).toBe('not_active');
    const boss_ = await find('superadmin');
    expect((await call(app, 'POST', `/api/admin/access/users/${boss_.id}/active`, { token: boss, body: { active: false } })).status).toBe(409);
    const arjun = await find('tl1002');
    expect((await call(app, 'POST', `/api/admin/access/users/${arjun.id}/role`, { token: boss, body: { role: 'super_admin' } })).status).toBe(400);
    expect((await call(app, 'POST', `/api/admin/access/users/${arjun.id}/role`, { token: boss, body: { role: 'wizard' } })).status).toBe(400);
    expect((await call(app, 'POST', `/api/admin/access/users/${arjun.id}/active`, { token: boss, body: { active: true } })).status).toBe(409); // no sign-in yet
  });

  it('switches sign-in off (signing out at once) and on again', async () => {
    const asha = await find('asha');
    const t = await login(app, 'asha', PW);
    const off = await call<{ person: DirectoryEntry }>(app, 'POST', `/api/admin/access/users/${asha.id}/active`, { token: boss, body: { active: false } });
    expect(off.body.data?.person).toMatchObject({ active: false, canSignIn: false });
    expect((await call(app, 'GET', '/api/auth/me', { token: t })).status).toBe(401);
    expect((await call(app, 'POST', '/api/auth/login', { body: { username: 'asha', password: PW } })).status).toBe(401);
    await call(app, 'POST', `/api/admin/access/users/${asha.id}/active`, { token: boss, body: { active: true } });
    expect(await login(app, 'asha', PW)).toMatch(/^fd_/);
  });

  it('resets to a new one-time password, and can take an employee’s sign-in away', async () => {
    const priya = await find('tl1001');
    const old = await login(app, 'tl1001', NEW_PW);
    const r = await call<{ oneTimePassword: string }>(app, 'POST', `/api/admin/access/users/${priya.id}/reset-password`, { token: boss });
    expect((await call(app, 'GET', '/api/auth/me', { token: old })).status).toBe(401);
    const t = await login(app, 'tl1001', r.body.data!.oneTimePassword);
    expect((await call(app, 'GET', '/api/poa/me', { token: t })).body.error?.code).toBe('password_change_required');

    const gone = await call<{ person: DirectoryEntry }>(app, 'POST', `/api/admin/access/users/${priya.id}/remove-sign-in`, { token: boss });
    expect(gone.body.data?.person).toMatchObject({ role: null, hasSignIn: false, kind: 'employee', active: true });
    expect((await call(app, 'GET', '/api/auth/me', { token: t })).status).toBe(401);
    const asha = await find('asha');
    expect((await call(app, 'POST', `/api/admin/access/users/${asha.id}/remove-sign-in`, { token: boss })).status).toBe(409); // seats are switched off instead
  });

  it('closes and opens screens per role and per person; the server refuses a closed live screen', async () => {
    const rule = (kind: string, subject: string, screen: string, open: boolean | null) =>
      call<{ rules: AccessRules }>(app, 'POST', '/api/admin/access/rules', { token: boss, body: { kind, subject, screen, open } });
    const r = await rule('role', 'developer', 'requests', false);
    expect(r.body.data?.rules.roles).toEqual({ developer: { requests: false } });
    const t = await login(app, 'kabir', PW);
    expect((await call<{ screens: object }>(app, 'GET', '/api/auth/me', { token: t })).body.data?.screens).toEqual({ requests: false });
    const closed = await call(app, 'GET', '/api/poa/requests', { token: t });
    expect(closed.status).toBe(403);
    expect(closed.body.error?.code).toBe('screen_closed');
    expect((await call(app, 'GET', '/api/poa/me', { token: t })).status).toBe(200); // Approvals still works

    const kabirRow = await find('kabir');
    await rule('user', String(kabirRow.id), 'requests', true); // this person: open again
    expect((await call<{ screens: object }>(app, 'GET', '/api/auth/me', { token: t })).body.data?.screens).toEqual({ requests: true });
    expect((await call(app, 'GET', '/api/poa/requests', { token: t })).status).toBe(200);

    await rule('user', String(kabirRow.id), 'requests', null);
    await rule('role', 'developer', 'requests', null);
    expect((await directory()).rules).toEqual({ roles: {}, users: {} });

    expect((await rule('role', 'developer', 'opportunity-radar', false)).status).toBe(400); // super admin screens are not given out
    const arjun = await find('tl1002');
    expect((await rule('user', String(arjun.id), 'requests', false)).status).toBe(404); // no sign-in: nothing to set
  });

  it('a sync keeps an employee’s role, updates their details, and switches them off when they leave', async () => {
    const arjun = await find('tl1002');
    const r = await call<{ oneTimePassword: string }>(app, 'POST', `/api/admin/access/users/${arjun.id}/role`, { token: boss, body: { role: 'tech_lead' } });
    const t = await login(app, 'tl1002', r.body.data!.oneTimePassword);

    expect(await syncPeople(db, [person('TL1002', 'Arjun Das', 'Active', 'Lead Engineer')])).toMatchObject({ updated: 1, added: 0 });
    expect(await find('tl1002')).toMatchObject({ role: 'tech_lead', designation: 'Lead Engineer', canSignIn: true });
    expect(await syncPeople(db, [person('TL1002', 'Arjun Das', 'Active', 'Lead Engineer')])).toMatchObject({ unchanged: 1 });

    expect(await syncPeople(db, [person('TL1002', 'Arjun Das', 'In Active', 'Lead Engineer')])).toMatchObject({ updated: 1 });
    expect(await find('tl1002')).toMatchObject({ role: 'tech_lead', active: false, canSignIn: false, employmentStatus: 'In Active' });
    expect((await call(app, 'GET', '/api/auth/me', { token: t })).status).toBe(401);
    // Back to Active in HR does not switch sign-in back on: the super admin decides.
    await syncPeople(db, [person('TL1002', 'Arjun Das', 'Active', 'Lead Engineer')]);
    expect((await find('tl1002')).active).toBe(false);
  });

  it('writes every change to the audit log, never a password', async () => {
    const { rows } = await db.query<{ action: string; detail: unknown }>("SELECT action, detail FROM audit_log WHERE action LIKE 'admin.access%'");
    expect(new Set(rows.map((x) => x.action))).toEqual(new Set([
      'admin.access_sign_in_given', 'admin.access_role_changed', 'admin.access_disabled', 'admin.access_enabled',
      'admin.access_password_reset', 'admin.access_sign_in_removed', 'admin.access_screen',
    ]));
    expect(JSON.stringify(rows)).not.toMatch(/[A-Za-z0-9]{4}-[A-Za-z0-9]{4}-[A-Za-z0-9]{4}-[A-Za-z0-9]{4}/);
  });
});
