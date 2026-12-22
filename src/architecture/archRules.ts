import type { PublicUser } from '../users/usersRepo.js';
import type { Role } from '../users/seats.js';
import type { UpstreamAnswer } from './archAgentClient.js';

/**
 * The Architecture Agent's rules on FlightDeck's side, as plain functions (no database, no network):
 * who may use it, reading the agent's run defensively, and checking a person's answers against the
 * round the agent actually asked.
 */

/** Builders and their leads design with it (plus the pipeline owner, who runs the agents). */
export const USE_ROLES: readonly Role[] = ['developer', 'tech_lead', 'head_of_tech', 'admin', 'super_admin'];
/** The H2 tech sign-off on the document: the tech lead or the Head of Technology. */
export const DECIDE_ROLES: readonly Role[] = ['tech_lead', 'head_of_tech', 'super_admin'];

export const MAX_TITLE = 120;
export const MAX_BUILD = 60_000;
export const MAX_EXISTING = 12;
export const MAX_CONSTRAINTS = 12;
export const MAX_LINE = 400;
export const MAX_OTHER = 1_000;
export const MAX_MESSAGE = 4_000;
export const MAX_COMMENT = 1_000;
/** Starts are paid model runs: a cap per day for the whole floor. */
export const MAX_STARTS_PER_DAY = 20;
/** A turn the agent has not come back from in this long died (the agent's own limit is 300 s). */
export const STALE_TURN_MS = 7 * 60_000;
/** Shown on a run whose turn never came back (eg the server restarted while it was out). */
export const STALE_TURN_REASON = 'The agent did not come back within 7 minutes (FlightDeck’s server may have restarted). Try again.';

const MAX_TEXT = 40_000;
const MAX_MARKDOWN = 1_500_000;
const MAX_EVENTS = 400;

export type RunStatus = 'starting' | 'working' | 'awaiting_input' | 'completed' | 'failed';
export type Decision = 'approved' | 'changes_requested' | 'rejected';
export const DECISIONS: readonly Decision[] = ['approved', 'changes_requested', 'rejected'];

export const canUse = (u: Pick<PublicUser, 'role'>): boolean => USE_ROLES.includes(u.role);
export const canDecideRole = (u: Pick<PublicUser, 'role'>): boolean => DECIDE_ROLES.includes(u.role);

export interface ArchOption {
  label: string;
  description: string;
  recommended: boolean;
}

export interface ArchQuestion {
  id: string;
  header: string;
  question: string;
  multiSelect: boolean;
  options: ArchOption[];
}

export interface ArchRound {
  title: string;
  kind: 'interview' | 'readback';
  questions: ArchQuestion[];
}

export interface ArchAnswer {
  id: string;
  selected: string[];
  other?: string;
}

export type ArchEvent =
  | { type: 'text'; text: string }
  | { type: 'questions'; round: ArchRound }
  | { type: 'answers'; answers: ArchAnswer[] }
  | { type: 'user'; text: string }
  | { type: 'document'; version: number; filename: string }
  | { type: 'approval'; decision: Decision; decidedBy: string; role?: string; comment?: string; at?: string; documentVersion?: number }
  | { type: 'error'; text: string };

export interface ArchDocument {
  filename: string;
  markdown: string;
  version: number;
  compliance?: { met: number; exception: number; total: number };
  keyDecisions: string[];
  openQuestions: string[];
}

export interface ArchApproval {
  decision: Decision;
  decidedBy: string;
  role?: string;
  comment?: string;
  at?: string;
  documentVersion?: number;
}

/** One run as the agent keeps it, checked and trimmed to what FlightDeck shows. */
export interface ArchSession {
  status: 'in_progress' | 'awaiting_input' | 'completed' | 'failed';
  waitingForAnswers: boolean;
  events: ArchEvent[];
  openRound?: ArchRound;
  document?: ArchDocument;
  approval?: ArchApproval;
  usage?: { inputTokens: number; outputTokens: number; costUsd?: number };
  updatedAt?: string;
}

// ------------------------------------------------------------------ reading the agent's run

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown, max: number): string => (typeof v === 'string' ? v.slice(0, max) : '');
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const strs = (v: unknown, max: number, each: number): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string').slice(0, max).map((x) => x.slice(0, each)) : [];
const isDecision = (v: unknown): v is Decision => typeof v === 'string' && (DECISIONS as readonly string[]).includes(v);

function readRound(e: Obj): ArchRound | null {
  const questions = (Array.isArray(e.questions) ? e.questions : [])
    .filter(isObj)
    .slice(0, 8)
    .map((q): ArchQuestion | null => {
      const id = str(q.id, 40).trim();
      const options = (Array.isArray(q.options) ? q.options : [])
        .filter(isObj)
        .slice(0, 6)
        .map((o) => ({ label: str(o.label, 200).trim(), description: str(o.description, 1_200), recommended: o.recommended === true }))
        .filter((o) => o.label.length > 0);
      if (!id || options.length === 0) return null;
      return { id, header: str(q.header, 40), question: str(q.question, 2_000), multiSelect: q.multi_select === true, options };
    })
    .filter((q): q is ArchQuestion => q !== null);
  if (questions.length === 0) return null;
  return { title: str(e.round_title, 120), kind: e.kind === 'readback' ? 'readback' : 'interview', questions };
}

function readAnswers(e: Obj): ArchAnswer[] {
  return (Array.isArray(e.answers) ? e.answers : []).filter(isObj).slice(0, 8).map((a) => {
    const other = str(a.other_text, MAX_OTHER).trim();
    return { id: str(a.id, 40), selected: strs(a.selected, 6, 200), ...(other ? { other } : {}) };
  });
}

function readApproval(e: Obj): ArchApproval | null {
  const decision = e.state ?? e.decision;
  if (!isDecision(decision)) return null;
  const role = str(e.role, 60);
  const comment = str(e.comment, MAX_COMMENT);
  const at = str(e.at, 40);
  const documentVersion = num(e.document_version);
  return {
    decision,
    decidedBy: str(e.decided_by, 120),
    ...(role ? { role } : {}),
    ...(comment ? { comment } : {}),
    ...(at ? { at } : {}),
    ...(documentVersion !== undefined ? { documentVersion } : {}),
  };
}

function readEvents(transcript: unknown): ArchEvent[] {
  const out: ArchEvent[] = [];
  let docs = 0;
  for (const e of (Array.isArray(transcript) ? transcript : []).filter(isObj)) {
    switch (e.type) {
      case 'text': {
        const text = str(e.text, MAX_TEXT).trim();
        if (text) out.push({ type: 'text', text });
        break;
      }
      case 'user': {
        const text = str(e.text, MAX_MESSAGE).trim();
        if (text) out.push({ type: 'user', text });
        break;
      }
      case 'error': {
        const text = str(e.text, 2_000).trim();
        if (text) out.push({ type: 'error', text });
        break;
      }
      case 'questions': {
        const round = readRound(e);
        if (round) out.push({ type: 'questions', round });
        break;
      }
      case 'answers':
        out.push({ type: 'answers', answers: readAnswers(e) });
        break;
      case 'document':
        docs += 1;
        out.push({ type: 'document', version: docs, filename: str(e.filename, 120) });
        break;
      case 'approval': {
        const a = readApproval(e);
        if (a) out.push({ type: 'approval', ...a });
        break;
      }
      default:
        break;
    }
  }
  return out.slice(-MAX_EVENTS);
}

const UPSTREAM_STATUS = ['in_progress', 'awaiting_input', 'completed', 'failed'] as const;

/** The agent's run, or null when what came back is not a run. */
export function readSession(raw: unknown): ArchSession | null {
  if (!isObj(raw) || typeof raw.session_id !== 'string') return null;
  const status = (UPSTREAM_STATUS as readonly unknown[]).includes(raw.status) ? (raw.status as ArchSession['status']) : 'in_progress';
  const events = readEvents(raw.transcript);
  const waitingForAnswers = raw.waiting_for === 'answers';
  const lastRound = [...events].reverse().find((e): e is Extract<ArchEvent, { type: 'questions' }> => e.type === 'questions');
  const doc = isObj(raw.document) ? raw.document : null;
  const markdown = doc ? str(doc.markdown, MAX_MARKDOWN) : '';
  const comp = doc && isObj(doc.compliance) ? doc.compliance : null;
  const document: ArchDocument | undefined = doc && markdown
    ? {
        filename: str(doc.filename, 120) || 'architecture.md',
        markdown,
        version: Math.max(1, events.filter((e) => e.type === 'document').length),
        ...(comp ? { compliance: { met: num(comp.met) ?? 0, exception: num(comp.exception) ?? 0, total: num(comp.total) ?? 0 } } : {}),
        keyDecisions: strs(doc.key_decisions, 40, 600),
        openQuestions: strs(doc.open_questions, 40, 600),
      }
    : undefined;
  // A sign-off counts only for the version it was given on: after a revision the new version waits for its own.
  const given = isObj(raw.approval) ? readApproval(raw.approval) : null;
  const approval = given && document && given.documentVersion === document.version ? given : null;
  const usage = isObj(raw.usage) ? raw.usage : null;
  const cost = usage ? num(usage.cost_usd) : undefined;
  const updatedAt = str(raw.updated_at, 40);
  return {
    status,
    waitingForAnswers,
    events,
    ...(waitingForAnswers && lastRound ? { openRound: lastRound.round } : {}),
    ...(document ? { document } : {}),
    ...(approval ? { approval } : {}),
    ...(usage ? { usage: { inputTokens: num(usage.input) ?? 0, outputTokens: num(usage.output) ?? 0, ...(cost !== undefined ? { costUsd: cost } : {}) } } : {}),
    ...(updatedAt ? { updatedAt } : {}),
  };
}

/** Where a run stands on FlightDeck: a turn still out wins over what the agent last said. */
export function runStatus(s: ArchSession | null, opts: { busy: boolean; started: boolean; error?: string | null }): RunStatus {
  if (opts.busy) return opts.started ? 'working' : 'starting';
  if (!s) return opts.error ? 'failed' : 'starting';
  if (s.status === 'in_progress') return opts.error ? 'failed' : 'working';
  return s.status;
}

// ------------------------------------------------------------------ answers

export interface GivenAnswer {
  id: string;
  selected: string[];
  other?: string | undefined;
}

export type AnswerCheck = { ok: true; answers: UpstreamAnswer[] } | { ok: false; problem: string };

/**
 * Every question in the open round answered, with options the agent offered (or the person's own
 * words under "Other"). Nothing the agent did not ask is passed on.
 */
export function checkAnswers(round: ArchRound, given: readonly GivenAnswer[]): AnswerCheck {
  const byId = new Map(given.map((g) => [g.id, g]));
  const out: UpstreamAnswer[] = [];
  for (const q of round.questions) {
    const g = byId.get(q.id);
    const other = (g?.other ?? '').trim();
    const labels = new Set(q.options.map((o) => o.label));
    const selected = [...new Set(g?.selected ?? [])];
    if (selected.some((s) => !labels.has(s))) return { ok: false, problem: `“${q.header || q.id}”: pick one of the options the agent offered.` };
    if (!q.multiSelect && selected.length > 1) return { ok: false, problem: `“${q.header || q.id}”: pick one option.` };
    if (selected.length === 0 && !other) return { ok: false, problem: `Answer “${q.header || q.id}” first.` };
    if (other.length > MAX_OTHER) return { ok: false, problem: `“${q.header || q.id}”: your own answer is too long.` };
    out.push({ id: q.id, selected, other_text: other || null });
  }
  const unknown = given.find((g) => !round.questions.some((q) => q.id === g.id));
  if (unknown) return { ok: false, problem: `The agent did not ask “${unknown.id}”. Reload the run.` };
  return { ok: true, answers: out };
}

// ------------------------------------------------------------------ starting a run

export interface StartInput {
  title: string;
  requestRef?: string | undefined;
  build: string;
  existing: { name: string; description: string }[];
  constraints: string[];
}

/** What the agent gets to start a run (its TDRF request format), keyed so a retry is the same run. */
export function startBody(upstreamRequestId: string, input: StartInput): Record<string, unknown> {
  return {
    request_id: upstreamRequestId,
    task_key: input.requestRef ?? upstreamRequestId,
    project: { name: input.title },
    build: input.build,
    ...(input.existing.length > 0 ? { existing: input.existing.map((e) => ({ name: e.name, ...(e.description ? { description: e.description } : {}) })) } : {}),
    ...(input.constraints.length > 0 ? { constraints: input.constraints } : {}),
  };
}
