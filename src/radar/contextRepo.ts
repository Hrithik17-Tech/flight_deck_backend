import type { Queryable } from '../db/db.js';
import { chunkText, MAX_FOUND_CHUNKS, MAX_PINNED_SOURCES, packContext, searchQuery, type ContextBlock, type ContextChunk, type Topic } from './contextRules.js';
import type { FileType } from './fileText.js';
import { iso, type Actor } from './ideasRepo.js';

/** Business context sources and their searchable chunks in Postgres. */

export interface ContextSource {
  id: string;
  kind: 'note' | 'file';
  title: string;
  topic: Topic;
  pinned: boolean;
  fileName?: string;
  fileType?: FileType;
  sizeBytes?: number;
  textChars: number;
  chunks: number;
  truncated: boolean;
  masked: number;
  version: number;
  by?: string;
  createdAt: string;
  updatedAt: string;
}

export interface NewSource {
  kind: 'note' | 'file';
  title: string;
  topic: Topic;
  pinned: boolean;
  text: string;
  truncated: boolean;
  masked: number;
  fileName?: string;
  fileType?: FileType;
  sizeBytes?: number;
}

interface SourceRow {
  id: string | number;
  kind: 'note' | 'file';
  title: string;
  topic: Topic;
  pinned: boolean;
  file_name: string | null;
  file_type: FileType | null;
  size_bytes: number | null;
  text_chars: number;
  truncated: boolean;
  masked: number;
  version: number;
  username: string | null;
  chunks: number | string;
  created_at: Date | string;
  updated_at: Date | string;
}

const SELECT = `SELECT s.id, s.kind, s.title, s.topic, s.pinned, s.file_name, s.file_type, s.size_bytes, s.text_chars, s.truncated,
  s.masked, s.version, u.username, s.created_at, s.updated_at,
  (SELECT count(*) FROM radar_context_chunks c WHERE c.source_id = s.id) AS chunks
  FROM radar_context_sources s LEFT JOIN users u ON u.id = s.created_by`;

function toSource(r: SourceRow): ContextSource {
  return {
    id: String(r.id),
    kind: r.kind,
    title: r.title,
    topic: r.topic,
    pinned: Boolean(r.pinned),
    ...(r.file_name ? { fileName: r.file_name } : {}),
    ...(r.file_type ? { fileType: r.file_type } : {}),
    ...(r.size_bytes !== null ? { sizeBytes: Number(r.size_bytes) } : {}),
    textChars: Number(r.text_chars),
    chunks: Number(r.chunks),
    truncated: Boolean(r.truncated),
    masked: Number(r.masked),
    version: Number(r.version),
    ...(r.username ? { by: r.username } : {}),
    createdAt: iso(r.created_at),
    updatedAt: iso(r.updated_at),
  };
}

export async function listSources(db: Queryable): Promise<ContextSource[]> {
  const { rows } = await db.query<SourceRow>(`${SELECT} ORDER BY s.pinned DESC, s.updated_at DESC, s.id DESC`);
  return rows.map(toSource);
}

export async function findSource(db: Queryable, id: string, lock = false): Promise<ContextSource | null> {
  // FOR UPDATE cannot sit with the count sub-select's aggregate, so the lock is taken first on the row alone.
  if (lock) await db.query('SELECT id FROM radar_context_sources WHERE id = $1 FOR UPDATE', [id]);
  const { rows } = await db.query<SourceRow>(`${SELECT} WHERE s.id = $1`, [id]);
  return rows[0] ? toSource(rows[0]) : null;
}

/** A source and its chunks, in one transaction (the caller's). */
export async function insertSource(db: Queryable, n: NewSource, actor: Actor): Promise<ContextSource> {
  const chunks = chunkText(n.text);
  const { insertId } = await db.query(
    `INSERT INTO radar_context_sources (kind, title, topic, pinned, file_name, file_type, size_bytes, text_chars, truncated, masked, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
    [n.kind, n.title, n.topic, n.pinned, n.fileName ?? null, n.fileType ?? null, n.sizeBytes ?? null, n.text.length, n.truncated, n.masked, actor.id],
  );
  const id = String(insertId);
  for (let i = 0; i < chunks.length; i += 1) {
    await db.query('INSERT INTO radar_context_chunks (source_id, seq, `text`) VALUES ($1, $2, $3)', [id, i, chunks[i]]);
  }
  return (await findSource(db, id)) as ContextSource;
}

export async function sourceText(db: Queryable, id: string, maxChars: number): Promise<{ text: string; cut: boolean }> {
  const { rows } = await db.query<{ text: string }>('SELECT `text` FROM radar_context_chunks WHERE source_id = $1 ORDER BY seq', [id]);
  const text = rows.map((r) => r.text).join('\n\n');
  return text.length > maxChars ? { text: text.slice(0, maxChars), cut: true } : { text, cut: false };
}

export async function updateSource(db: Queryable, id: string, patch: { title?: string; topic?: Topic; pinned?: boolean }): Promise<ContextSource> {
  await db.query(
    `UPDATE radar_context_sources SET title = COALESCE($2, title), topic = COALESCE($3, topic), pinned = COALESCE($4, pinned),
       version = version + 1, updated_at = NOW(3) WHERE id = $1`,
    [id, patch.title ?? null, patch.topic ?? null, patch.pinned ?? null],
  );
  return (await findSource(db, id)) as ContextSource;
}

export async function deleteSource(db: Queryable, id: string): Promise<void> {
  await db.query('DELETE FROM radar_context_sources WHERE id = $1', [id]);
}

interface ChunkRow {
  source_id: string | number;
  title: string;
  topic: Topic;
  seq: number;
  text: string;
  pinned: boolean;
}

const toChunk = (r: ChunkRow): ContextChunk => ({ sourceId: String(r.source_id), title: r.title, topic: r.topic, seq: Number(r.seq), text: r.text, pinned: Boolean(r.pinned) });

/**
 * What one agent job is told about the business: the opening chunk of up to three pinned sources, then
 * the chunks that best match the job's words (any word, ranked by Postgres full-text search).
 */
/**
 * searchQuery's words ("employers | stipend") as MySQL full-text terms: any of them, each by its start, so
 * "employers" also finds "employer" and "employment" (Postgres did this by stemming English words).
 */
export function fullTextTerms(query: string): string {
  return query
    .split('|')
    .map((w) => w.trim().toLowerCase())
    .filter((w) => /^[a-z0-9]{3,}$/.test(w))
    .map((w) => `${w.length > 5 ? w.replace(/(ing|ers|er|es|ed|s)$/, '') : w}*`)
    .join(' ');
}

export async function contextFor(db: Queryable, about: string): Promise<ContextBlock> {
  const pinned = await db.query<ChunkRow>(
    `SELECT c.source_id, s.title, s.topic, c.seq, c.\`text\`, s.pinned
     FROM radar_context_chunks c JOIN radar_context_sources s ON s.id = c.source_id
     WHERE s.pinned AND c.seq = 0 ORDER BY s.updated_at DESC LIMIT $1`,
    [MAX_PINNED_SOURCES],
  );
  const query = searchQuery(about);
  const terms = query ? fullTextTerms(query) : '';
  const found = terms
    ? await db.query<ChunkRow>(
        `SELECT c.source_id, s.title, s.topic, c.seq, c.\`text\`, s.pinned
         FROM radar_context_chunks c JOIN radar_context_sources s ON s.id = c.source_id
         WHERE MATCH(c.\`text\`) AGAINST ($1 IN BOOLEAN MODE) AND NOT (s.pinned AND c.seq = 0)
         ORDER BY MATCH(c.\`text\`) AGAINST ($1 IN BOOLEAN MODE) DESC, c.id LIMIT $2`,
        [terms, MAX_FOUND_CHUNKS],
      )
    : { rows: [] as ChunkRow[] };
  return packContext([...pinned.rows, ...found.rows].map(toChunk));
}

export interface ContextTotals {
  sources: number;
  chars: number;
  byTopic: Partial<Record<Topic, number>>;
}

export async function contextTotals(db: Queryable): Promise<ContextTotals> {
  const { rows } = await db.query<{ topic: Topic; n: number; chars: number | string }>(
    'SELECT topic, COUNT(*) AS n, COALESCE(SUM(text_chars), 0) AS chars FROM radar_context_sources GROUP BY topic',
  );
  return {
    sources: rows.reduce((a, r) => a + Number(r.n), 0),
    chars: rows.reduce((a, r) => a + Number(r.chars), 0),
    byTopic: Object.fromEntries(rows.map((r) => [r.topic, Number(r.n)])),
  };
}
