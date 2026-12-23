import { isDuplicateKey, type Queryable } from '../db/db.js';
import type { SignalTone } from './ideaRules.js';
import { iso, type Actor } from './ideasRepo.js';

/** Outside signals the market scout works from: public news, each with its https link. */

export interface RadarSignal {
  id: string;
  watch: string;
  tone: SignalTone;
  headline: string;
  means: string;
  sourceName: string;
  sourceUrl: string;
  onLabel: string;
  /** ISO time. */
  publishedAt: string;
  ideaId?: string;
  missed: boolean;
  /** The outside automation already read it (each signal is read once). */
  builtFrom: boolean;
  /** person: added by hand. agent: found in the news by the News Scout. */
  origin: 'person' | 'agent';
}

export interface NewSignal {
  id: string;
  watch: string;
  tone: SignalTone;
  headline: string;
  means: string;
  sourceName: string;
  sourceUrl: string;
  onLabel: string;
  publishedAt: string;
  ideaId?: string;
}

interface SignalRow {
  id: string;
  watch: string;
  tone: SignalTone;
  headline: string;
  means: string;
  source_name: string;
  source_url: string;
  on_label: string;
  published_at: Date | string;
  idea_id: string | null;
  missed: boolean;
  built_from_at: Date | string | null;
  origin: 'person' | 'agent';
}

const COLUMNS = 'id, watch, tone, headline, means, source_name, source_url, on_label, published_at, idea_id, missed, built_from_at, origin';

function toSignal(r: SignalRow): RadarSignal {
  return {
    id: r.id,
    watch: r.watch,
    tone: r.tone,
    headline: r.headline,
    means: r.means,
    sourceName: r.source_name,
    sourceUrl: r.source_url,
    onLabel: r.on_label,
    publishedAt: iso(r.published_at),
    ...(r.idea_id ? { ideaId: r.idea_id } : {}),
    missed: r.missed,
    builtFrom: r.built_from_at !== null,
    origin: r.origin,
  };
}

/** Newest first. */
export async function listSignals(db: Queryable, limit = 100): Promise<RadarSignal[]> {
  const { rows } = await db.query<SignalRow>(`SELECT ${COLUMNS} FROM radar_signals ORDER BY published_at DESC, id LIMIT $1`, [limit]);
  return rows.map(toSignal);
}

/** Points signals no card uses yet at a card (the Card Builder made it from them). */
export async function linkSignals(db: Queryable, ids: readonly string[], ideaId: string): Promise<void> {
  if (ids.length === 0) return;
  await db.query('UPDATE radar_signals SET idea_id = $1 WHERE id IN ($2) AND idea_id IS NULL', [ideaId, [...ids]]);
}

/** Of these story keys, the ones the News Scout was already shown. */
export async function seenStories(db: Queryable, keys: readonly string[]): Promise<Set<string>> {
  if (keys.length === 0) return new Set();
  const { rows } = await db.query<{ url_key: string }>('SELECT url_key FROM radar_news_seen WHERE url_key IN ($1)', [[...keys]]);
  return new Set(rows.map((r) => r.url_key));
}

/** Stories the News Scout was shown, so tomorrow's run starts from newer news. Old marks are cleared. */
export async function markStoriesSeen(db: Queryable, stories: readonly { key: string; title: string }[]): Promise<void> {
  for (const s of stories) {
    if (!s.key) continue;
    await db.query('INSERT INTO radar_news_seen (url_key, title) VALUES ($1, $2) ON DUPLICATE KEY UPDATE url_key = url_key', [s.key.slice(0, 300), s.title.slice(0, 300)]);
  }
  await db.query('DELETE FROM radar_news_seen WHERE seen_at < NOW(3) - INTERVAL 60 DAY');
}

/** Signals a real outside run read: it will not read them again. */
export async function markBuiltFrom(db: Queryable, ids: readonly string[]): Promise<void> {
  if (ids.length === 0) return;
  await db.query('UPDATE radar_signals SET built_from_at = NOW(3) WHERE id IN ($1) AND built_from_at IS NULL', [[...ids]]);
}

/** Null if the id is taken. A signal the News Scout found names its run; actor is null for a scheduled run. */
export async function insertSignal(db: Queryable, s: NewSignal, actor: Actor | null, originRun?: string): Promise<RadarSignal | null> {
  try {
    await db.query(
      `INSERT INTO radar_signals (id, watch, tone, headline, means, source_name, source_url, on_label, published_at, idea_id, created_by, origin, origin_run)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
      [s.id, s.watch, s.tone, s.headline, s.means, s.sourceName, s.sourceUrl, s.onLabel, new Date(s.publishedAt), s.ideaId ?? null, actor?.id ?? null, originRun ? 'agent' : 'person', originRun ?? null],
    );
  } catch (err) {
    if (isDuplicateKey(err)) return null; // the id is taken
    throw err;
  }
  const { rows } = await db.query<SignalRow>(`SELECT ${COLUMNS} FROM radar_signals WHERE id = $1`, [s.id]);
  return rows[0] ? toSignal(rows[0]) : null;
}
