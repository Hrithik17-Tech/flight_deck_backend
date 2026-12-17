import { z } from 'zod';
import { CONFIDENCES, IDEA_KINDS, RISKS, RUN_JOBS, SCOUTS, SIGNAL_TONES, STAGES } from './ideaRules.js';
import { cleanField } from './memoryRules.js';

/**
 * What the Radar's board routes accept. Typed-in text is cleaned on the way in (one line, no
 * control characters, no email address or phone number), so it is safe to show and to hand an agent.
 */

const text = (max: number) => z.string().transform(cleanField).pipe(z.string().max(max));
const required = (max: number) => z.string().transform(cleanField).pipe(z.string().min(1).max(max));
const optional = (max: number) =>
  z
    .string()
    .optional()
    .transform((v) => (v === undefined ? undefined : cleanField(v) || undefined))
    .pipe(z.string().max(max).optional());

const isHttps = (s: string): boolean => {
  try {
    const u = new URL(s);
    // The database stores it as typed and checks the exact prefix, so HTTPS:// or https:/ are refused here.
    return s.startsWith('https://') && u.protocol === 'https:' && !u.username && !u.password;
  } catch {
    return false;
  }
};

const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** 2026-02-31 parses as 3 March in some engines: a real day reads back the same. */
function isRealDay(d: string): boolean {
  const t = Date.parse(`${d}T00:00:00Z`);
  return !Number.isNaN(t) && new Date(t).toISOString().slice(0, 10) === d;
}
const day = z
  .string()
  .regex(DAY, 'Give the date as YYYY-MM-DD.')
  .refine(isRealDay, 'That date does not exist.');

/** A date in IST, as the start of that day. */
export const istDayIso = (d: string): string => new Date(`${d}T00:00:00+05:30`).toISOString();

const IDEA_ID = /^[a-z0-9][a-z0-9-]{1,47}$/;
export const IdeaIdParam = z.object({ id: z.string().regex(IDEA_ID, 'No such card.') });

const count = (max: number) => z.number().int('Use whole numbers.').min(0).max(max);

export const ScoreBody = z.object({
  extraEnrolmentsPerMonth: count(100_000),
  hoursSavedPerMonth: count(100_000),
  confidence: z.enum(CONFIDENCES),
  risk: z.enum(RISKS),
  buildPeopleDays: count(10_000),
  runCostPerYear: count(1_000_000_000),
  weeksToProof: z.number().int('Use whole weeks.').min(1).max(104),
  version: z.number().int().min(1),
});

export const MoveBody = z.object({
  to: z.enum(STAGES),
  version: z.number().int().min(1),
});

export const DeleteBody = z.object({ version: z.number().int().min(1) });

export const ParkBody = z.object({
  parked: z.boolean(),
  version: z.number().int().min(1),
});

export const RunBody = z.object({ job: z.enum(RUN_JOBS) });

export const NewIdeaBody = z.object({
  title: required(120),
  plain: text(400).default(''),
  kind: z.enum(IDEA_KINDS),
  scout: z.enum(SCOUTS),
  signals: z.array(z.string().regex(/^Q[1-9]$/, 'Signals are Q1–Q9.')).max(9).default([]),
  watches: z.array(z.string().regex(/^M[1-9]$/, 'Watches are M1–M9.')).max(9).default([]),
  otherSources: z.array(required(60)).max(6).default([]),
  needsOutsideDecision: optional(120),
  needsFinanceLine: optional(120),
  windowCloses: day.optional(),
});

export const NewSignalBody = z.object({
  watch: z.string().regex(/^M[1-9]$/, 'Pick one of the watches M1–M9.'),
  tone: z.enum(SIGNAL_TONES),
  headline: required(200),
  means: required(400),
  sourceName: required(80),
  sourceUrl: z.string().trim().max(500).refine(isHttps, 'The source must be a plain https:// link.'),
  publishedOn: day,
  ideaId: z.string().regex(IDEA_ID).optional(),
});

export type NewIdeaInput = z.infer<typeof NewIdeaBody>;
export type NewSignalInput = z.infer<typeof NewSignalBody>;

/** "1 Dec 2026" for people, from YYYY-MM-DD. */
export function dayLabel(d: string): string {
  return new Date(`${d}T00:00:00+05:30`).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' });
}
