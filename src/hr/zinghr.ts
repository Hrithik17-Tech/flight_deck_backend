import type { Fetch } from '../radar/upstream.js';

/**
 * ZingHR, TLE's HR system: GetEmployeeDetails answers with every employee the subscription has ever had (about
 * 11,000, 270 MB, three minutes), each with bank, family and ID details. FlightDeck reads the answer as it
 * arrives, one employee at a time, and keeps only the few work fields below: the rest is never stored or logged.
 */

export interface ZingHrConfig {
  url: string;
  subscription: string;
  token: string;
}

/** The companies whose people are synced (ZingHR's Enterprise attribute, AttributeTypeUnitCode). */
export const TLE_COMPANIES = ['TeamLeaseEdtechLimited', 'TeamLeaseEdTechFoundation'] as const;
/** Only people with this EmploymentStatus are added. People already here are updated whatever it says. */
export const ACTIVE = 'Active';

export interface HrPerson {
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
  /** One of TLE_COMPANIES. */
  attributeTypeUnitCode: string;
}

const CODE = /^[A-Za-z0-9._/-]{1,32}$/;
const EMAIL = /^[^\s@]+@[^\s@]+$/;

function text(v: unknown, max: number): string | null {
  if (typeof v !== 'string') return null;
  const t = v.replace(/\s+/g, ' ').trim();
  return t ? t.slice(0, max) : null;
}

function email(v: unknown): string | null {
  const t = text(v, 254);
  return t && EMAIL.test(t) ? t.toLowerCase() : null;
}

interface Attribute {
  AttributeTypeCode?: unknown;
  AttributeTypeUnitCode?: unknown;
  AttributeTypeUnitDesc?: unknown;
}

/**
 * The fields FlightDeck keeps, from one ZingHR employee; null for someone outside TLE's two companies, or with no
 * usable code or name. Department, sub-department, designation and grade are attributes: their readable name
 * (AttributeTypeUnitDesc) is kept, eg "Senior Counselor" rather than "SeniorCounselor".
 */
export function personOf(e: unknown): HrPerson | null {
  if (typeof e !== 'object' || e === null) return null;
  const r = e as Record<string, unknown>;
  const attrs = Array.isArray(r.Attributes) ? (r.Attributes as Attribute[]) : [];
  const attr = (code: string): Attribute | undefined => attrs.find((a) => a && a.AttributeTypeCode === code);
  const desc = (code: string, max = 200): string | null => {
    const a = attr(code);
    return text(a?.AttributeTypeUnitDesc, max) ?? text(a?.AttributeTypeUnitCode, max);
  };
  const company = text(attr('Enterprise')?.AttributeTypeUnitCode, 60);
  if (!company || !(TLE_COMPANIES as readonly string[]).includes(company)) return null;
  const employeeCode = text(r.EmployeeCode, 32);
  const employeeName = text(r.EmployeeName, 80);
  if (!employeeCode || !CODE.test(employeeCode) || !employeeName) return null;
  return {
    employeeCode,
    employeeName,
    email: email(r.Email),
    department: desc('Department'),
    subDepartment: desc('SubDepartment'),
    designation: desc('Designation'),
    grade: desc('Grade', 60),
    employmentStatus: text(r.EmploymentStatus, 60),
    reportingManagerName: text(r.ReportingManagerName, 200),
    reportingManagerCode: text(r.ReportingManagerCode, 32),
    reportingManagerEmail: email(r.ReportingManagerEmail),
    attributeTypeUnitCode: company,
  };
}

const HEAD_MAX = 64_000;
const OPEN_OBJ = 123;
const CLOSE_OBJ = 125;
const OPEN_ARR = 91;
const CLOSE_ARR = 93;
const QUOTE = 34;
const BACKSLASH = 92;

/**
 * Reads {"Code":1,"Message":"Success","Employees":[{...},{...}]} in pieces of any size: each employee object is
 * handed to onItem as soon as it is complete, and only the small top-level part (Code, Message) is kept.
 */
export class EmployeeScanner {
  private depth = 0;
  private inString = false;
  private escaped = false;
  /** 'before' the Employees array, 'in' it, or 'after' it. */
  private where: 'before' | 'in' | 'after' = 'before';
  private key = '';
  private keyText = '';
  private collectingKey = false;
  private pieces: string[] = [];
  private capturing = false;
  private head = '';

  constructor(private readonly onItem: (item: unknown) => void) {}

  push(chunk: string): void {
    let start = this.capturing ? 0 : -1;
    for (let i = 0; i < chunk.length; i++) {
      const c = chunk.charCodeAt(i);
      if (this.where !== 'in' && this.head.length < HEAD_MAX) this.head += chunk[i];
      if (this.inString) {
        if (this.escaped) this.escaped = false;
        else if (c === BACKSLASH) this.escaped = true;
        else if (c === QUOTE) {
          this.inString = false;
          if (this.collectingKey) this.key = this.keyText;
          this.collectingKey = false;
        } else if (this.collectingKey && this.keyText.length < 64) this.keyText += chunk[i];
        continue;
      }
      if (c === QUOTE) {
        this.inString = true;
        this.collectingKey = this.depth === 1;
        this.keyText = '';
      } else if (c === OPEN_OBJ || c === OPEN_ARR) {
        this.depth++;
        if (this.where === 'in' && this.depth === 3 && c === OPEN_OBJ) {
          this.capturing = true;
          this.pieces = [];
          start = i;
        } else if (this.where === 'before' && this.depth === 2 && c === OPEN_ARR && this.key === 'Employees') {
          this.where = 'in';
          this.head += ']';
        }
      } else if (c === CLOSE_OBJ || c === CLOSE_ARR) {
        if (this.capturing && this.depth === 3 && c === CLOSE_OBJ) {
          this.pieces.push(chunk.slice(start, i + 1));
          const json = this.pieces.join('');
          this.pieces = [];
          this.capturing = false;
          start = -1;
          this.onItem(JSON.parse(json));
        } else if (this.where === 'in' && this.depth === 2 && c === CLOSE_ARR) {
          this.where = 'after';
        }
        this.depth--;
      }
    }
    if (this.capturing && start >= 0) this.pieces.push(chunk.slice(start));
  }

  /** The answer's Code and Message, and whether an Employees list was there and ended. */
  finish(): { code: unknown; message: string; listed: boolean } {
    let head: Record<string, unknown> = {};
    try {
      const parsed: unknown = JSON.parse(this.head);
      if (parsed && typeof parsed === 'object') head = parsed as Record<string, unknown>;
    } catch {
      // A cut-off or unexpected answer: said below as "no list".
    }
    return { code: head.Code, message: typeof head.Message === 'string' ? head.Message.slice(0, 200) : '', listed: this.where === 'after' && this.depth === 0 };
  }
}

export interface HrRead {
  /** Employees in the answer, of every company and status. */
  seen: number;
  /** TLE's two companies only, one per employee code. */
  people: HrPerson[];
}

export class ZingHrError extends Error {
  override name = 'ZingHrError';
}

/** Fetches every employee and keeps TLE's people. Throws ZingHrError with a plain reason. */
export async function readZingHr(config: ZingHrConfig, fetchImpl: Fetch = fetch, timeoutMs = 10 * 60_000): Promise<HrRead> {
  let res: Response;
  try {
    res = await fetchImpl(config.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ SubscriptionName: config.subscription, Token: config.token }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    throw new ZingHrError(e instanceof Error && e.name === 'TimeoutError' ? 'ZingHR did not answer in time.' : 'ZingHR could not be reached.');
  }
  if (!res.ok || !res.body) throw new ZingHrError(`ZingHR answered HTTP ${res.status}.`);

  const byCode = new Map<string, HrPerson>();
  let seen = 0;
  const scanner = new EmployeeScanner((item) => {
    seen++;
    const p = personOf(item);
    if (p) byCode.set(p.employeeCode.toUpperCase(), p);
  });
  const decoder = new TextDecoder('utf-8');
  let first = true;
  try {
    for await (const bytes of res.body as unknown as AsyncIterable<Uint8Array>) {
      let s = decoder.decode(bytes, { stream: true });
      if (first) {
        s = s.replace(/^﻿/, '');
        first = false;
      }
      scanner.push(s);
    }
    scanner.push(decoder.decode());
  } catch (e) {
    if (e instanceof SyntaxError) throw new ZingHrError('ZingHR sent an employee that could not be read.');
    throw new ZingHrError(e instanceof Error && e.name === 'TimeoutError' ? 'ZingHR took too long to send the list.' : 'The list from ZingHR was cut off.');
  }
  const end = scanner.finish();
  if (end.code !== 1 && end.code !== '1') throw new ZingHrError(`ZingHR refused: ${end.message || 'no reason given'}.`);
  if (!end.listed) throw new ZingHrError('The list from ZingHR was cut off.');
  return { seen, people: [...byCode.values()] };
}
