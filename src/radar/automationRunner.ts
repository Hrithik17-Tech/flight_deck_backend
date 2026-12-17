import type { Db } from '../db/db.js';
import { HttpError } from '../http/envelope.js';
import { findAutomation, markTested, MAX_REAL_RUNS_PER_DAY, MAX_TESTS_PER_DAY, runsToday } from './automationsRepo.js';
import { CARD_BUILDER, freshSignals, INSIDE_QUESTION, INSIDE_TASK, insidePrompt, JOB_OF, outsidePrompt, parseCards, planCards, type AutomationId, type Known } from './cardBuilder.js';
import { contextFor } from './contextRepo.js';
import { withContext } from './contextRules.js';
import { insertIdea, listIdeas, rejectedTitles, type Actor } from './ideasRepo.js';
import { askEveryProject } from './memoryLookup.js';
import type { OpenWebUIClient } from './openWebUI.js';
import type { ProjectMemoryClient } from './projectMemory.js';
import { reasonOf } from './routeHelpers.js';
import { insertRun, setRunResult, type NewRun, type RadarRun, type RunMemory, type RunResult } from './runsRepo.js';
import { runNews } from './newsRunner.js';
import { NEWS_SCOUT } from './newsScout.js';
import { linkSignals, listSignals, markBuiltFrom, type RadarSignal } from './signalsRepo.js';
import type { Fetch } from './upstream.js';

/**
 * One run of a card-building automation: gather the inputs (fresh outside signals, or what project
 * memory finds in TLE's apps), hand them to the Card Builder, check its JSON, and (unless it is a
 * test) make the cards as spotted, each naming the run that built it. Every run is kept, failed or not.
 */

export interface RunnerDeps {
  db: Db;
  openWebUI?: OpenWebUIClient;
  projectMemory?: ProjectMemoryClient;
  now: () => number;
  /** How public news feeds are fetched (tests stand in for the feeds). */
  fetchNews?: Fetch;
}

export interface RunOptions {
  dry: boolean;
  /** The person who pressed it; null for a scheduled run. */
  actor: Actor | null;
}

/** How a run ended, as saved with it. */
type Outcome = Pick<NewRun, 'status'> & Partial<Pick<NewRun, 'reply' | 'error' | 'memory' | 'prompt' | 'result' | 'context'>>;

interface Inputs {
  prompt: string;
  /** What the job is about, for finding business context. */
  about: string;
  signals: RadarSignal[];
  projects: string[];
  memory?: RunMemory;
}

const NOT_SET_UP = (what: string) => new HttpError(503, 'not_configured', `${what} is not set up on the server.`);

async function checkAllowed(d: RunnerDeps, id: AutomationId, opts: RunOptions): Promise<number> {
  const auto = await findAutomation(d.db, id);
  if (!auto) throw new HttpError(404, 'not_found', 'No such automation.');
  if (!d.openWebUI) throw NOT_SET_UP('Open WebUI');
  if (id === 'inside_cards' && !d.projectMemory) throw NOT_SET_UP('Project memory');
  const counts = await runsToday(d.db, id, d.now());
  if (opts.dry && counts.tests >= MAX_TESTS_PER_DAY) throw new HttpError(429, 'daily_cap', `This automation has had its ${MAX_TESTS_PER_DAY} tests today. Try again tomorrow.`);
  if (!opts.dry && counts.real >= MAX_REAL_RUNS_PER_DAY) throw new HttpError(429, 'daily_cap', `This automation has made its ${MAX_REAL_RUNS_PER_DAY} runs today. It can run again tomorrow.`);
  return Number(auto.max_cards_per_run);
}

/** The Card Builder's job. Outside with no fresh signal throws 409: there is nothing to build from. */
async function gather(d: RunnerDeps, id: AutomationId, known: Known, max: number, dry: boolean): Promise<Inputs | { failed: string; memory: RunMemory }> {
  if (id === 'outside_cards') {
    const signals = freshSignals(await listSignals(d.db));
    const prompt = outsidePrompt(signals, known, max, dry);
    if (!prompt) throw new HttpError(409, 'nothing_to_do', 'No new outside signals: every saved signal already feeds a card. Add a signal first.');
    return { prompt, about: signals.map((s) => `${s.headline} ${s.means}`).join(' '), signals, projects: [] };
  }
  const looked = await askEveryProject(d.projectMemory as ProjectMemoryClient, INSIDE_QUESTION, INSIDE_TASK);
  if (!looked.combined) {
    const reason = looked.failed[0]?.reason ?? 'Project memory did not answer.';
    return { failed: `Project memory didn’t answer: ${reason}`, memory: { used: false, reason } };
  }
  const memory: RunMemory = { used: true, ...looked.combined, failed: looked.failed };
  return { prompt: insidePrompt(looked.combined.text, known, max, dry), about: `business goals programmes learners employers ${looked.combined.text.slice(0, 600)}`, signals: [], projects: looked.combined.projects.map((p) => p.project), memory };
}

/**
 * One run of an automation. A test that finds nothing new to read is still a test that worked (it is
 * kept as a run with a note), so switching on never stalls on a quiet day. A real run that works counts
 * as tested too; only switching on needs one of the two first.
 */
export async function runAutomation(d: RunnerDeps, id: AutomationId, opts: RunOptions): Promise<RadarRun> {
  const max = await checkAllowed(d, id, opts);
  const started = d.now();
  try {
    const run =
      id === 'news_signals'
        ? await runNews({ db: d.db, openWebUI: d.openWebUI as OpenWebUIClient, now: d.now, ...(d.fetchNews ? { fetchNews: d.fetchNews } : {}) }, opts, max, () => markTested(d.db, id, opts.actor))
        : await buildCards(d, id, opts, max);
    if (!opts.dry && run.status === 'ok') await markTested(d.db, id, opts.actor);
    return run;
  } catch (e) {
    if (!(opts.dry && e instanceof HttpError && e.code === 'nothing_to_do')) throw e;
    const run = await insertRun(d.db, {
      ideaId: null,
      job: JOB_OF[id],
      agent: id === 'news_signals' ? NEWS_SCOUT : CARD_BUILDER,
      status: 'ok',
      dry: true,
      automation: id,
      userId: opts.actor?.id ?? null,
      durationMs: d.now() - started,
      result: { cards: [], skipped: [], ...(id === 'news_signals' ? { signals: [] } : {}), note: e.message },
    });
    await markTested(d.db, id, opts.actor);
    return run;
  }
}

async function buildCards(d: RunnerDeps, id: AutomationId, opts: RunOptions, max: number): Promise<RadarRun> {
  const started = d.now();
  const [ideas, rejected] = await Promise.all([listIdeas(d.db), rejectedTitles(d.db)]);
  const known: Known = { titles: ideas.map((i) => i.title), rejected };
  const base: Omit<NewRun, 'status' | 'durationMs'> = {
    ideaId: null,
    job: JOB_OF[id],
    agent: CARD_BUILDER,
    userId: opts.actor?.id ?? null,
    automation: id,
    dry: opts.dry,
    ...(id === 'inside_cards' ? { task: INSIDE_TASK } : {}),
  };
  const save = (run: Outcome) => insertRun(d.db, { ...base, ...run, durationMs: d.now() - started });

  const inputs = await gather(d, id, known, max, opts.dry);
  if ('failed' in inputs) return save({ status: 'error', error: inputs.failed, memory: inputs.memory });
  const ctx = await contextFor(d.db, inputs.about);
  const prompt = ctx.text ? withContext(inputs.prompt, ctx.text) : inputs.prompt;
  const withInputs = {
    prompt,
    ...(inputs.memory ? { memory: inputs.memory } : {}),
    ...(ctx.text ? { context: { sources: ctx.sources, chars: ctx.chars } } : {}),
  };

  let reply: string;
  try {
    reply = await (d.openWebUI as OpenWebUIClient).chat(CARD_BUILDER, prompt);
  } catch (e) {
    return save({ status: 'error', error: reasonOf(e), ...withInputs });
  }
  const parsed = parseCards(reply);
  if (!parsed.ok) return save({ status: 'error', error: parsed.reason, reply, ...withInputs });

  const plan = planCards({ automation: id, cards: parsed.cards, existingTitles: known.titles, rejectedTitles: rejected, signals: inputs.signals, projects: inputs.projects, max });
  const draft: RunResult = {
    cards: plan.make.map((m) => ({ title: m.idea.title, kind: m.idea.kind })),
    skipped: plan.skipped,
    ...(plan.make.length === 0 ? { note: 'Nothing new to add this time.' } : {}),
  };
  const run = await save({ status: 'ok', reply, result: draft, ...withInputs });
  if (opts.dry) {
    await markTested(d.db, id, opts.actor);
    return run;
  }
  const made = await d.db.transaction(async (tx) => {
    const out: RunResult['cards'] = [];
    for (const m of plan.make) {
      const idea = await insertIdea(tx, { ...m.idea, originRun: run.id }, opts.actor);
      if (!idea) continue;
      await linkSignals(tx, m.signalIds, idea.id);
      out.push({ id: idea.id, title: idea.title, kind: idea.kind });
    }
    // Each outside signal is read once: the next run starts from newer news.
    await markBuiltFrom(tx, inputs.signals.map((s) => s.id));
    return out;
  });
  const result: RunResult = { ...draft, cards: made };
  await setRunResult(d.db, run.id, result);
  return { ...run, result };
}
