import { randomBytes } from 'node:crypto';

/**
 * The Opportunity Radar's rules for idea cards, kept on the server so no page can skip them:
 * the stage a card may move to, when it may be parked or scored, and which agent job fits which
 * stage. The app has its own copy for its buttons (FlightDeck src/domain/opportunity.ts). Pure.
 */

export const IDEA_KINDS = ['leak', 'gap', 'bet', 'threat'] as const;
export const SCOUTS = ['inside', 'product', 'market'] as const;
export const STAGES = ['spotted', 'scored', 'board_pick', 'building', 'testing', 'scaled', 'killed'] as const;
export const CONFIDENCES = ['measured', 'estimated', 'hunch'] as const;
export const RISKS = ['low', 'medium', 'high'] as const;
export const SIGNAL_TONES = ['opportunity', 'threat', 'watch'] as const;
export const RUN_JOBS = ['memory', 'size', 'propose', 'lesson'] as const;

export type IdeaKind = (typeof IDEA_KINDS)[number];
export type Scout = (typeof SCOUTS)[number];
export type Stage = (typeof STAGES)[number];
export type Confidence = (typeof CONFIDENCES)[number];
export type Risk = (typeof RISKS)[number];
export type SignalTone = (typeof SIGNAL_TONES)[number];
/** Jobs on one card. A market scan ('scan') reads signals instead; build_* are the card-building automations. */
export type IdeaJob = (typeof RUN_JOBS)[number];
export type RunJob = IdeaJob | 'scan' | 'build_outside' | 'build_inside' | 'find_signals';

export const STAGE_NEXT: Readonly<Record<Stage, readonly Stage[]>> = {
  spotted: ['scored'],
  scored: ['board_pick', 'killed'],
  board_pick: ['building', 'killed'],
  building: ['testing', 'killed'],
  testing: ['scaled', 'killed'],
  scaled: [],
  killed: [],
};

export const STAGE_WORDS: Readonly<Record<Stage, string>> = {
  spotted: 'spotted',
  scored: 'scored',
  board_pick: 'picked by the board',
  building: 'building',
  testing: 'in a 30-day test',
  scaled: 'scaled',
  killed: 'stopped',
};

/** What a stage check needs from a card. */
export interface StageFacts {
  title: string;
  stage: Stage;
  needsOutsideDecision?: string | null;
}

export type Check = { ok: true } | { ok: false; reason: string };

const no = (reason: string): Check => ({ ok: false, reason });

export function checkMove(idea: StageFacts, to: Stage): Check {
  if (!STAGE_NEXT[idea.stage].includes(to)) {
    return no(`“${idea.title}” can’t go from ${STAGE_WORDS[idea.stage]} to ${STAGE_WORDS[to]}.`);
  }
  if (to === 'board_pick' && idea.needsOutsideDecision) {
    return no(`“${idea.title}” waits for ${idea.needsOutsideDecision} to say yes first.`);
  }
  if (to === 'scored') return no(`Set “${idea.title}”’s score to move it to scored.`);
  return { ok: true };
}

/** Park keeps a scored card for next month's board; nothing else can be parked. */
export function checkPark(idea: StageFacts): Check {
  return idea.stage === 'scored' ? { ok: true } : no(`Only a scored card can be parked; “${idea.title}” is ${STAGE_WORDS[idea.stage]}.`);
}

/** A card can be (re)scored until it is scaled or stopped. Scoring a spotted card makes it scored. */
export const SCORABLE: readonly Stage[] = ['spotted', 'scored', 'board_pick', 'building', 'testing'];

export function checkScore(idea: StageFacts): Check {
  return SCORABLE.includes(idea.stage) ? { ok: true } : no(`“${idea.title}” is ${STAGE_WORDS[idea.stage]}: its score is kept as it was.`);
}

export interface JobSpec {
  /** The Open WebUI agent that does it; null for a project memory lookup alone. */
  agent: string | null;
  /** Stages the job makes sense in. */
  stages: readonly Stage[];
  /** For a refusal, after "can’t …". */
  words: string;
}

export const JOBS: Readonly<Record<IdeaJob, JobSpec>> = {
  memory: { agent: null, stages: STAGES, words: 'check project memory for' },
  size: { agent: 'flightdeck-fit-size', stages: ['spotted', 'scored'], words: 'size' },
  propose: { agent: 'flightdeck-proposal', stages: ['scored', 'board_pick', 'building'], words: 'draft a proposal for' },
  lesson: { agent: 'flightdeck-win-loss', stages: ['testing', 'scaled', 'killed'], words: 'write the lesson for' },
};

export const SCAN_AGENT = 'flightdeck-market-scout';

export function checkJob(job: IdeaJob, idea: StageFacts): Check {
  const spec = JOBS[job];
  return spec.stages.includes(idea.stage) ? { ok: true } : no(`Can’t ${spec.words} “${idea.title}” while it is ${STAGE_WORDS[idea.stage]}.`);
}

/** The story key project memory logs a question under, eg RADAR-employer-desk. */
export function taskFor(ideaId: string): string {
  return `RADAR-${ideaId}`.slice(0, 54);
}

const SLUG_MAX = 40;

/** A card id from its title, with a random tail so two cards with one title never clash: "Tender desk" → tender-desk-3fa1. */
export function ideaIdFor(title: string, tail: string = randomBytes(2).toString('hex')): string {
  const base = title
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, SLUG_MAX)
    .replace(/-+$/, '');
  return `${base || 'idea'}-${tail}`;
}
