import { HttpError } from '../http/envelope.js';
import { dayLabel } from './boardSchemas.js';
import { contextFor } from './contextRepo.js';
import { withContext } from './contextRules.js';
import { ideaIdFor } from './ideaRules.js';
import { listIdeas, type Actor } from './ideasRepo.js';
import { gatherNews, storyKey } from './newsFeeds.js';
import { MAX_ITEMS_SHOWN, NEWS_SCOUT, newsPrompt, parsePicks } from './newsScout.js';
import type { OpenWebUIClient } from './openWebUI.js';
import { reasonOf } from './routeHelpers.js';
import { insertRun, setRunResult, type NewRun, type RadarRun, type RunResult } from './runsRepo.js';
import { insertSignal, listSignals, markStoriesSeen, seenStories } from './signalsRepo.js';
import type { Db } from '../db/db.js';
import type { Fetch } from './upstream.js';

/**
 * The news automation's run: read the watches' public news feeds, drop stories already saved or already
 * weighed, let the News Scout pick what matters, and (unless it is a test) save its picks as outside
 * signals that name the run. Every story shown to the agent is marked weighed, so tomorrow starts fresh.
 */

export interface NewsDeps {
  db: Db;
  openWebUI: OpenWebUIClient;
  now: () => number;
  fetchNews?: Fetch;
}

const istDate = (iso: string): string => new Date(iso).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });

export async function runNews(d: NewsDeps, opts: { dry: boolean; actor: Actor | null }, max: number, onTested: () => Promise<void>): Promise<RadarRun> {
  const started = d.now();
  const [ideas, saved] = await Promise.all([listIdeas(d.db), listSignals(d.db, 500)]);
  const gathered = await gatherNews(d.now(), d.fetchNews ?? fetch);
  const savedKeys = new Set(saved.map((s) => storyKey(s.headline)));
  const weighed = await seenStories(d.db, gathered.items.map((i) => storyKey(i.title)));
  const fresh = gathered.items.filter((i) => !savedKeys.has(storyKey(i.title)) && !weighed.has(storyKey(i.title)));
  if (fresh.length === 0) {
    throw new HttpError(
      409,
      'nothing_to_do',
      gathered.items.length ? 'No new stories since the last run: every recent one was already weighed.' : 'The news feeds did not answer. Try again in a while.',
    );
  }
  const base = newsPrompt(fresh, ideas.map((i) => i.title), max, opts.dry) as string;
  const ctx = await contextFor(d.db, fresh.slice(0, MAX_ITEMS_SHOWN).map((i) => i.title).join(' '));
  const prompt = ctx.text ? withContext(base, ctx.text) : base;
  const shown = fresh.slice(0, MAX_ITEMS_SHOWN);
  const common: Omit<NewRun, 'status' | 'durationMs'> = {
    ideaId: null,
    job: 'find_signals',
    agent: NEWS_SCOUT,
    userId: opts.actor?.id ?? null,
    automation: 'news_signals',
    dry: opts.dry,
    prompt,
    ...(ctx.text ? { context: { sources: ctx.sources, chars: ctx.chars } } : {}),
  };
  const save = (run: Pick<NewRun, 'status'> & Partial<Pick<NewRun, 'reply' | 'error' | 'result'>>) => insertRun(d.db, { ...common, ...run, durationMs: d.now() - started });

  let reply: string;
  try {
    reply = await d.openWebUI.chat(NEWS_SCOUT, prompt);
  } catch (e) {
    return save({ status: 'error', error: reasonOf(e) });
  }
  const parsed = parsePicks(reply, fresh, max);
  if (!parsed.ok) return save({ status: 'error', error: parsed.reason, reply });

  const draft: RunResult = {
    cards: [],
    skipped: [],
    signals: parsed.picks.map((p) => ({ headline: p.item.title, watch: p.watch, tone: p.tone })),
    ...(parsed.picks.length === 0 ? { note: `Read ${shown.length} new stories: none mattered enough.` } : {}),
  };
  const run = await save({ status: 'ok', reply, result: draft });
  if (opts.dry) {
    await onTested();
    return run;
  }
  const found = await d.db.transaction(async (tx) => {
    const out: NonNullable<RunResult['signals']> = [];
    for (const p of parsed.picks) {
      const day = istDate(p.item.publishedAt);
      const s = await insertSignal(
        tx,
        { id: ideaIdFor(p.item.title), watch: p.watch, tone: p.tone, headline: p.item.title, means: p.means, sourceName: p.item.source, sourceUrl: p.item.link, onLabel: dayLabel(day), publishedAt: p.item.publishedAt },
        opts.actor,
        run.id,
      );
      if (s) out.push({ id: s.id, headline: s.headline, watch: s.watch, tone: s.tone });
    }
    await markStoriesSeen(tx, shown.map((i) => ({ key: storyKey(i.title), title: i.title })));
    return out;
  });
  const result: RunResult = { ...draft, signals: found };
  await setRunResult(d.db, run.id, result);
  return { ...run, result };
}
