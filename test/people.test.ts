import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Db } from '../src/db/db.js';
import type { Person } from '../src/hr/peopleRepo.js';
import type { SyncState } from '../src/hr/routes.js';
import { EmployeeScanner, personOf } from '../src/hr/zinghr.js';
import type { Fetch } from '../src/radar/upstream.js';
import { addUser, call, login, testApp, testConfig, testDb } from './helpers.js';

const PW = 'kQm7-xP4r-Zt9w-Hb2n';

interface Emp {
  code: string;
  name: string;
  status?: string;
  company?: string;
  designation?: string;
}

/** One ZingHR employee, with the kind of extra detail FlightDeck must never keep. */
function employee(e: Emp): Record<string, unknown> {
  const attr = (code: string, unit: string, desc = unit) => ({ AttributeTypeID: '1', AttributeTypeDesc: code, AttributeTypeCode: code, AttributeTypeUnitID: '9', AttributeTypeUnitDesc: desc, AttributeTypeUnitCode: unit, EffectiveDate: '' });
  return {
    EmployeeCode: e.code,
    EmployeeName: `  ${e.name} `,
    Email: `${e.code.toLowerCase()}@teamlease.com`,
    Mobile: '9999999999',
    PFAccountNumber: 'PF-SECRET',
    EmploymentStatus: e.status ?? 'Active',
    ReportingManagerName: 'Meera Lead',
    ReportingManagerCode: 'TL0001',
    ReportingManagerEmail: 'Meera.Lead@teamlease.com',
    Attributes: [
      attr('Enterprise', e.company ?? 'TeamLeaseEdtechLimited'),
      attr('Department', 'Technology'),
      attr('SubDepartment', 'Engineering'),
      attr('Designation', (e.designation ?? 'Senior Engineer').replace(/ /g, ''), e.designation ?? 'Senior Engineer'),
      attr('Grade', 'L4'),
    ],
    BankDetails: [{ AccountNo: '000111222', IFSCCode: 'X' }],
    Note: 'braces {inside} "quoted" text ] [',
  };
}

const answer = (list: Emp[]) => JSON.stringify({ Code: 1, Message: 'Success', EmployeesCount: String(list.length), Employees: list.map(employee) });

/** ZingHR stand-in: the answer in small pieces, so employees are split across reads. */
function fakeZingHr(state: { list: Emp[]; calls: number; body?: string }): Fetch {
  return async (_url, init) => {
    state.calls++;
    expect(JSON.parse(String(init?.body))).toEqual({ SubscriptionName: 'Teamlease', Token: 'test-token' });
    const bytes = new TextEncoder().encode(state.body ?? answer(state.list));
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        for (let i = 0; i < bytes.length; i += 97) c.enqueue(bytes.slice(i, i + 97));
        c.close();
      },
    });
    return new Response(stream, { status: 200, headers: { 'content-type': 'application/json' } });
  };
}

describe('people from ZingHR', () => {
  let db: Db;
  let app: FastifyInstance;
  let boss: string;
  let kabir: string;
  const hr = { list: [] as Emp[], calls: 0, body: undefined as string | undefined };

  const people = async () => ((await call<{ people: Person[] }>(app, 'GET', '/api/admin/people', { token: boss })).body.data as { people: Person[] }).people;
  const sync = async (): Promise<SyncState> => {
    const r = await call<{ sync: SyncState }>(app, 'POST', '/api/admin/people/sync', { token: boss });
    expect(r.status).toBe(200);
    await app.peopleSync.idle();
    return ((await call<{ sync: SyncState }>(app, 'GET', '/api/admin/people/sync', { token: boss })).body.data as { sync: SyncState }).sync;
  };

  beforeAll(async () => {
    db = await testDb();
    await addUser(db, { username: 'superadmin', password: PW, role: 'super_admin' });
    await addUser(db, { username: 'kabir', password: PW, role: 'developer' });
    app = await testApp({ db, config: testConfig({ zinghr: { url: 'https://zinghr.example/x', subscription: 'Teamlease', token: 'test-token' } }), fetchHr: fakeZingHr(hr) });
    boss = await login(app, 'superadmin', PW);
    kabir = await login(app, 'kabir', PW);
  });
  afterAll(async () => {
    await app.close();
    await db.close();
  });

  it('adds only Active people of TLE’s two companies, with the work fields only', async () => {
    hr.list = [
      { code: 'TL1001', name: 'Asha Rao' },
      { code: 'TL1002', name: 'Dev Shah', company: 'TeamLeaseEdTechFoundation' },
      { code: 'TL1003', name: 'Left Already', status: 'In Active' },
      { code: 'TL1004', name: 'On Notice', status: 'Serving Notice Period' },
      { code: 'TS2001', name: 'Other Company', company: 'TeamLeaseServices' },
    ];
    const s = await sync();
    expect(s.last).toMatchObject({ outcome: 'ok', seen: 5, inCompanies: 4, added: 2, updated: 0, unchanged: 0, notActive: 2, skipped: 0 });
    const list = await people();
    expect(list.map((p) => p.employeeCode)).toEqual(['TL1001', 'TL1002']);
    expect(list[0]).toMatchObject({
      employeeName: 'Asha Rao',
      email: 'tl1001@teamlease.com',
      department: 'Technology',
      subDepartment: 'Engineering',
      designation: 'Senior Engineer',
      grade: 'L4',
      employmentStatus: 'Active',
      reportingManagerName: 'Meera Lead',
      reportingManagerCode: 'TL0001',
      reportingManagerEmail: 'meera.lead@teamlease.com',
      attributeTypeUnitCode: 'TeamLeaseEdtechLimited',
    });
    const { rows } = await db.query('SELECT * FROM users');
    expect(JSON.stringify(rows)).not.toMatch(/PF-SECRET|000111222/);
  });

  it('syncing again adds nobody twice, and only real changes count as updates', async () => {
    const again = await sync();
    expect(again.last).toMatchObject({ added: 0, updated: 0, unchanged: 2, notActive: 2 });
    expect(await people()).toHaveLength(2);

    hr.list = hr.list.map((e) => (e.code === 'TL1001' ? { ...e, designation: 'Lead Engineer' } : e));
    hr.list.push({ code: 'TL1005', name: 'New Joinee' });
    const changed = await sync();
    expect(changed.last).toMatchObject({ added: 1, updated: 1, unchanged: 1 });
    const list = await people();
    expect(list).toHaveLength(3);
    expect(list.find((p) => p.employeeCode === 'TL1001')?.designation).toBe('Lead Engineer');
    const { rows } = await db.query<{ n: number }>('SELECT COUNT(*) AS n FROM users WHERE employee_code IS NOT NULL');
    expect(rows[0]?.n).toBe(3);
  });

  it('someone who leaves is updated to their new status, not removed or added again', async () => {
    hr.list = hr.list.map((e) => (e.code === 'TL1002' ? { ...e, status: 'In Active' } : e));
    const s = await sync();
    expect(s.last).toMatchObject({ added: 0, updated: 1 });
    const p = (await people()).find((x) => x.employeeCode === 'TL1002');
    expect(p?.employmentStatus).toBe('In Active');
    expect(await people()).toHaveLength(3);
  });

  it('a synced person cannot sign in, and is not in the sign-in accounts list', async () => {
    const r = await call(app, 'POST', '/api/auth/login', { body: { username: 'tl1001', password: PW } });
    expect(r.status).toBe(401);
    const accounts = (await call<{ users: { username: string }[] }>(app, 'GET', '/api/admin/users', { token: boss })).body.data as { users: { username: string }[] };
    expect(accounts.users.map((u) => u.username).sort()).toEqual(['kabir', 'superadmin']);
  });

  it('only the super admin can see people or sync', async () => {
    expect((await call(app, 'GET', '/api/admin/people', { token: kabir })).status).toBe(403);
    expect((await call(app, 'POST', '/api/admin/people/sync', { token: kabir })).status).toBe(403);
    expect((await call(app, 'POST', '/api/admin/people/sync')).status).toBe(401);
  });

  it('a refused or cut-off answer writes nothing and says why', async () => {
    const before = (await people()).length;
    hr.body = JSON.stringify({ Code: 0, Message: 'Invalid Token', Employees: [] });
    expect((await sync()).last).toMatchObject({ outcome: 'error', error: 'ZingHR refused: Invalid Token.' });
    hr.body = answer([{ code: 'TL1009', name: 'Half Sent' }, { code: 'TL1010', name: 'Never Arrived' }]).slice(0, -40);
    expect((await sync()).last).toMatchObject({ outcome: 'error' });
    hr.body = undefined;
    expect(await people()).toHaveLength(before);
  });

  it('says so when ZingHR is not connected', async () => {
    const bare = await testApp({ db });
    const t = await login(bare, 'superadmin', PW);
    const r = await call(bare, 'POST', '/api/admin/people/sync', { token: t });
    expect(r.status).toBe(503);
    await bare.close();
  });
});

describe('reading ZingHR’s answer', () => {
  it('finds every employee however the answer is split', () => {
    const text = answer([{ code: 'A1', name: 'One' }, { code: 'A2', name: 'Two' }, { code: 'A3', name: 'Three' }]);
    for (const size of [1, 2, 7, 64, text.length]) {
      const got: string[] = [];
      const s = new EmployeeScanner((e) => got.push(String((e as { EmployeeCode: string }).EmployeeCode)));
      for (let i = 0; i < text.length; i += size) s.push(text.slice(i, i + size));
      expect(got).toEqual(['A1', 'A2', 'A3']);
      expect(s.finish()).toEqual({ code: 1, message: 'Success', listed: true });
    }
  });

  it('keeps nobody outside TLE’s companies, and no one without a code or name', () => {
    expect(personOf(employee({ code: 'X1', name: 'X', company: 'TeamLeaseServices' }))).toBeNull();
    expect(personOf({ ...employee({ code: 'X1', name: 'X' }), EmployeeCode: '' })).toBeNull();
    expect(personOf({ ...employee({ code: 'X1', name: 'X' }), EmployeeName: '   ' })).toBeNull();
    expect(personOf(employee({ code: 'X1', name: 'X', company: 'TeamLeaseEdTechFoundation' }))?.attributeTypeUnitCode).toBe('TeamLeaseEdTechFoundation');
  });
});
