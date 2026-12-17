import type { Queryable } from '../db/db.js';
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
}

const COLUMNS = 'id, watch, tone, headline, means, source_name, source_url, on_label, published_at, idea_id, missed, built_from_at';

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
  await db.query('UPDATE radar_signals SET idea_id = $1 WHERE id = ANY($2::text[]) AND idea_id IS NULL', [ideaId, [...ids]]);
}

/** Signals a real outside run read: it will not read them again. */
export async function markBuiltFrom(db: Queryable, ids: readonly string[]): Promise<void> {
  if (ids.length === 0) return;
  await db.query('UPDATE radar_signals SET built_from_at = now() WHERE id = ANY($1::text[]) AND built_from_at IS NULL', [[...ids]]);
}

/** Null if the id is taken. */
export async function insertSignal(db: Queryable, s: NewSignal, actor: Actor): Promise<RadarSignal | null> {
  const { rows } = await db.query<SignalRow>(
    `INSERT INTO radar_signals (id, watch, tone, headline, means, source_name, source_url, on_label, published_at, idea_id, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::timestamptz, $10, $11)
     ON CONFLICT (id) DO NOTHING
     RETURNING ${COLUMNS}`,
    [s.id, s.watch, s.tone, s.headline, s.means, s.sourceName, s.sourceUrl, s.onLabel, s.publishedAt, s.ideaId ?? null, actor.id],
  );
  return rows[0] ? toSignal(rows[0]) : null;
}
