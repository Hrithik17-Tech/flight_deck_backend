import type { Db } from '../db/db.js';
import { ACTIVE, type HrPerson } from './zinghr.js';

/**
 * People from ZingHR in the users table (migration 002). The employee code is the key: a sync writes a person who
 * is already here in place, so running it again never adds anyone twice. A person has no role and no password, so
 * they cannot sign in, and a sync never touches a sign-in account.
 */

export interface SyncCounts {
  /** People added (Active, not here before). */
  added: number;
  /** People already here whose details changed. */
  updated: number;
  /** People already here with nothing new. */
  unchanged: number;
  /** Not Active and not here before: left out. */
  notActive: number;
  /** Active, but their username is taken by a sign-in account: left out. */
  skipped: number;
}

export interface Person {
  id: number;
  employeeCode: string;
  employeeName: string;
  email: string | null;
  department: string | null;
  subDepartment: string | null;
  designation: string | null;
  grade: string | null;
  employmentStatus: string | null;
  reportingManagerName: string | null;
  reportingManagerCode: string | null;
  reportingManagerEmail: string | null;
  attributeTypeUnitCode: string | null;
  syncedAt: string | null;
}

const USERNAME = /^[a-z][a-z0-9._-]{2,31}$/;

/** The person's username: their employee code in lower case, eg tle1234 (they cannot sign in with it today). */
export function usernameFor(code: string): string {
  const lower = code.toLowerCase().replace(/[^a-z0-9._-]/g, '-');
  return USERNAME.test(lower) ? lower : `zh-${lower}`.slice(0, 32);
}

const FIELDS = [
  'display_name', 'email', 'department', 'sub_department', 'designation', 'grade', 'employment_status',
  'reporting_manager_name', 'reporting_manager_code', 'reporting_manager_email', 'attribute_type_unit_code',
] as const;

const valuesOf = (p: HrPerson): (string | null)[] => [
  p.employeeName, p.email, p.department, p.subDepartment, p.designation, p.grade, p.employmentStatus,
  p.reportingManagerName, p.reportingManagerCode, p.reportingManagerEmail, p.attributeTypeUnitCode,
];

/** Rows per INSERT. */
const BATCH = 200;
/** Codes are matched without case, as MySQL compares them. */
const key = (code: string): string => code.toUpperCase();

/**
 * Adds the Active people who are not here yet, and updates everyone who is (whatever their status now says, so
 * someone who left shows as In Active); someone whose details are the same is left alone. One transaction under a
 * named lock: two syncs never interleave, and one that fails part-way writes nothing.
 */
export async function syncPeople(db: Db, people: readonly HrPerson[]): Promise<SyncCounts> {
  return db.transaction(
    async (tx) => {
      const counts: SyncCounts = { added: 0, updated: 0, unchanged: 0, notActive: 0, skipped: 0 };
      const codes = people.map((p) => p.employeeCode);
      const { rows } = codes.length
        ? await tx.query<Record<string, unknown>>(`SELECT id, employee_code, role, active, ${FIELDS.join(', ')} FROM users WHERE employee_code IN ($1) FOR UPDATE`, [codes])
        : { rows: [] };
      const here = new Map(rows.map((r) => [key(String(r.employee_code)), r]));
      const newcomers = people.filter((p) => !here.has(key(p.employeeCode)) && p.employmentStatus === ACTIVE);
      const names = newcomers.map((p) => usernameFor(p.employeeCode));
      const taken = new Set(
        names.length ? (await tx.query<{ username: string }>('SELECT username FROM users WHERE username IN ($1)', [names])).rows.map((r) => r.username.toLowerCase()) : [],
      );

      const toAdd: HrPerson[] = [];
      for (const p of people) {
        const r = here.get(key(p.employeeCode));
        if (!r) {
          if (p.employmentStatus !== ACTIVE) counts.notActive++;
          else if (taken.has(usernameFor(p.employeeCode))) counts.skipped++;
          else toAdd.push(p);
          continue;
        }
        const next = valuesOf(p);
        // Someone the super admin gave sign-in keeps their role and password; their HR details still update, and
        // leaving TLE (no longer Active) switches their sign-in off and signs them out. Nothing switches it back on.
        const account = r.role !== null;
        const leaving = account && Boolean(r.active) && p.employmentStatus !== ACTIVE;
        if (!leaving && FIELDS.every((f, i) => (r[f] ?? null) === next[i])) {
          counts.unchanged++;
          continue;
        }
        await tx.query(
          `UPDATE users SET ${FIELDS.map((f, i) => `${f} = $${i + 2}`).join(', ')},
                  active = CASE WHEN role IS NULL THEN $${FIELDS.length + 2} ELSE (active AND $${FIELDS.length + 2}) END,
                  hr_synced_at = NOW(3), updated_at = NOW(3)
            WHERE id = $1`,
          [r.id, ...next, p.employmentStatus === ACTIVE],
        );
        if (leaving) await tx.query('UPDATE sessions SET revoked_at = NOW(3) WHERE user_id = $1 AND revoked_at IS NULL', [r.id]);
        counts.updated++;
      }

      for (let i = 0; i < toAdd.length; i += BATCH) {
        const batch = toAdd.slice(i, i + BATCH);
        const width = FIELDS.length + 3;
        const values = batch.map((_, b) => `(${Array.from({ length: width }, (_x, c) => `$${b * width + c + 1}`).join(', ')}, NULL, NULL, NULL, NOW(3))`);
        const params = batch.flatMap((p) => [usernameFor(p.employeeCode), p.employeeCode, true, ...valuesOf(p)]);
        await tx.query(
          `INSERT INTO users (username, employee_code, active, ${FIELDS.join(', ')}, role, persona_id, password_hash, hr_synced_at)
           VALUES ${values.join(',\n')}`,
          params,
        );
        counts.added += batch.length;
      }
      return counts;
    },
    { lock: 'people-sync', lockWaitSeconds: 120 },
  );
}

/** Everyone synced from ZingHR, by name. */
export async function listPeople(db: Db): Promise<Person[]> {
  const { rows } = await db.query<Record<string, unknown>>(
    `SELECT id, employee_code, display_name, ${FIELDS.slice(1).join(', ')}, hr_synced_at
       FROM users WHERE employee_code IS NOT NULL AND role IS NULL ORDER BY display_name, employee_code`,
  );
  const s = (v: unknown): string | null => (typeof v === 'string' ? v : null);
  return rows.map((r) => ({
    id: Number(r.id),
    employeeCode: String(r.employee_code),
    employeeName: String(r.display_name),
    email: s(r.email),
    department: s(r.department),
    subDepartment: s(r.sub_department),
    designation: s(r.designation),
    grade: s(r.grade),
    employmentStatus: s(r.employment_status),
    reportingManagerName: s(r.reporting_manager_name),
    reportingManagerCode: s(r.reporting_manager_code),
    reportingManagerEmail: s(r.reporting_manager_email),
    attributeTypeUnitCode: s(r.attribute_type_unit_code),
    syncedAt: r.hr_synced_at ? new Date(r.hr_synced_at as string).toISOString() : null,
  }));
}
