import multipart from '@fastify/multipart';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Guards } from '../auth/guard.js';
import type { Db, Queryable } from '../db/db.js';
import { HttpError, ok } from '../http/envelope.js';
import { contextFor, contextTotals, deleteSource, findSource, insertSource, listSources, sourceText, updateSource, type ContextSource } from './contextRepo.js';
import { cleanText, MAX_SOURCE_CHARS, TOPICS, type Topic } from './contextRules.js';
import { FILE_TYPES, fileText, FileTextError, fileTypeOf, MAX_UPLOAD_BYTES } from './fileText.js';
import { cleanField } from './memoryRules.js';
import { actorOf, auditFor, parseOr400, reasonOf, STALE } from './routeHelpers.js';

/**
 * Business context for the Radar's agents (super admin only): subject experts write notes or upload
 * files; only the cleaned text is kept, in searchable chunks. Every agent job then gets the pinned basics
 * and the chunks that match its card (see contextFor).
 */

export interface ContextDeps {
  db: Db;
  guards: Guards;
}

export const MAX_FILES_PER_UPLOAD = 8;
const MAX_UPLOAD_TOTAL = 30 * 1024 * 1024;
const NOTE_BODY_LIMIT = 1_400_000;
const VIEW_CHARS = 60_000;

const SourceId = z.object({ id: z.string().regex(/^\d{1,18}$/, 'No such source.') });
const title = z.string().transform(cleanField).pipe(z.string().min(1, 'Give it a title.').max(160));
const NoteBody = z.object({
  title,
  topic: z.enum(TOPICS),
  text: z.string().max(MAX_SOURCE_CHARS * 2, 'That is too much for one note: split it, or upload it as a file.'),
  pinned: z.boolean().default(false),
});
const UpdateBody = z.object({ title: title.optional(), topic: z.enum(TOPICS).optional(), pinned: z.boolean().optional(), version: z.number().int().min(1) });
const DeleteBody = z.object({ version: z.number().int().min(1) });
const PreviewQuery = z.object({ q: z.string().max(500).default('') });

/** "Sales playbook 2026.pdf" → "Sales playbook 2026". */
const titleFromFile = (name: string): string => cleanField(name.replace(/\.[^.]+$/, '').replace(/[_]+/g, ' ')).slice(0, 160) || 'Untitled file';

interface Upload {
  name: string;
  bytes: Uint8Array;
}

/** The form's fields and files. Fields may come before or after the files; files are read whole (they are small). */
async function readUpload(req: FastifyRequest): Promise<{ topic: Topic; pinned: boolean; files: Upload[]; refused: { fileName: string; reason: string }[] }> {
  let topic: Topic = 'other';
  let pinned = false;
  let total = 0;
  const files: Upload[] = [];
  const refused: { fileName: string; reason: string }[] = [];
  for await (const part of req.parts()) {
    if (part.type === 'field') {
      const value = typeof part.value === 'string' ? part.value : '';
      if (part.fieldname === 'topic' && (TOPICS as readonly string[]).includes(value)) topic = value as Topic;
      if (part.fieldname === 'pinned') pinned = value === 'true';
      continue;
    }
    const fileName = cleanField(part.filename || 'file').slice(0, 200) || 'file';
    try {
      const buffer = await part.toBuffer();
      total += buffer.length;
      if (total > MAX_UPLOAD_TOTAL) refused.push({ fileName, reason: 'Over 30 MB in one go: upload the rest separately.' });
      else files.push({ name: fileName, bytes: new Uint8Array(buffer) });
    } catch {
      refused.push({ fileName, reason: `Over ${MAX_UPLOAD_BYTES / 1024 / 1024} MB: split it, or upload the parts that matter.` });
    }
  }
  return { topic, pinned, files, refused };
}

export function registerContextRoutes(app: FastifyInstance, deps: ContextDeps): void {
  const { db, guards } = deps;
  const audit = auditFor(db);
  const admin = { preHandler: guards.requireSuperAdmin };

  const lockedAt = async (tx: Queryable, id: string, version: number): Promise<ContextSource> => {
    const s = await findSource(tx, id, true);
    if (!s) throw new HttpError(404, 'not_found', 'No such source.');
    if (s.version !== version) throw STALE(s.title);
    return s;
  };

  app.get('/api/radar/context', admin, async () => {
    const [sources, totals] = await Promise.all([listSources(db), contextTotals(db)]);
    return ok({ sources, totals, limits: { maxFileMb: MAX_UPLOAD_BYTES / 1024 / 1024, maxFiles: MAX_FILES_PER_UPLOAD, types: FILE_TYPES } });
  });

  app.get('/api/radar/context/preview', admin, async (req) => {
    const { q } = parseOr400(PreviewQuery, req.query);
    return ok(await contextFor(db, q));
  });

  app.get('/api/radar/context/:id', admin, async (req) => {
    const { id } = parseOr400(SourceId, req.params);
    const source = await findSource(db, id);
    if (!source) throw new HttpError(404, 'not_found', 'No such source.');
    return ok({ source, ...(await sourceText(db, id, VIEW_CHARS)) });
  });

  app.post('/api/radar/context/notes', { ...admin, bodyLimit: NOTE_BODY_LIMIT }, async (req, reply) => {
    const body = parseOr400(NoteBody, req.body);
    const cleaned = cleanText(body.text);
    if (!cleaned.text) throw new HttpError(400, 'bad_request', 'Write something in the note first.');
    const source = await db.transaction((tx) =>
      insertSource(tx, { kind: 'note', title: body.title, topic: body.topic, pinned: body.pinned, text: cleaned.text, truncated: cleaned.truncated, masked: cleaned.masked }, actorOf(req)),
    );
    await audit(req, { action: 'radar.context_added', outcome: 'ok', detail: { source: source.id, kind: 'note', topic: source.topic, chars: source.textChars, masked: source.masked } });
    return reply.status(201).send(ok({ source }));
  });

  // Uploads get their own scope, so only this route takes multipart bodies, with its own limits.
  void app.register(async (scope) => {
    await scope.register(multipart, { limits: { fileSize: MAX_UPLOAD_BYTES, files: MAX_FILES_PER_UPLOAD, fields: 10, parts: MAX_FILES_PER_UPLOAD + 10 } });
    scope.post('/api/radar/context/files', { ...admin, config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, async (req, reply) => {
      if (!req.isMultipart()) throw new HttpError(415, 'unsupported_media_type', 'Send the files as a form upload.');
      const actor = actorOf(req);
      let upload: Awaited<ReturnType<typeof readUpload>>;
      try {
        upload = await readUpload(req);
      } catch (e) {
        throw new HttpError(400, 'bad_request', /files limit|parts limit/i.test(reasonOf(e)) ? `At most ${MAX_FILES_PER_UPLOAD} files at a time.` : 'The upload could not be read.');
      }
      const added: ContextSource[] = [];
      const failed = [...upload.refused];
      for (const f of upload.files) {
        try {
          const type = fileTypeOf(f.name, f.bytes);
          const cleaned = cleanText(await fileText(type, f.bytes));
          if (!cleaned.text) {
            failed.push({ fileName: f.name, reason: 'No text found in it (a scanned PDF or a picture?). Paste the words as a note instead.' });
            continue;
          }
          added.push(
            await db.transaction((tx) =>
              insertSource(
                tx,
                { kind: 'file', title: titleFromFile(f.name), topic: upload.topic, pinned: upload.pinned, text: cleaned.text, truncated: cleaned.truncated, masked: cleaned.masked, fileName: f.name, fileType: type, sizeBytes: f.bytes.length },
                actor,
              ),
            ),
          );
        } catch (e) {
          failed.push({ fileName: f.name, reason: e instanceof FileTextError ? e.message : 'This file could not be read.' });
        }
      }
      if (added.length === 0 && failed.length === 0) throw new HttpError(400, 'bad_request', 'Choose at least one file.');
      await audit(req, { action: 'radar.context_added', outcome: added.length ? 'ok' : 'error', detail: { kind: 'file', files: added.map((s) => ({ id: s.id, type: s.fileType, chars: s.textChars })), failed: failed.length } });
      return reply.status(added.length ? 201 : 200).send(ok({ added, failed }));
    });
  });

  app.post('/api/radar/context/:id/update', admin, async (req) => {
    const { id } = parseOr400(SourceId, req.params);
    const { version, ...patch } = parseOr400(UpdateBody, req.body);
    const source = await db.transaction(async (tx) => {
      await lockedAt(tx, id, version);
      return updateSource(tx, id, patch);
    });
    await audit(req, { action: 'radar.context_changed', outcome: 'ok', detail: { source: id, ...patch } });
    return ok({ source });
  });

  app.post('/api/radar/context/:id/delete', admin, async (req) => {
    const { id } = parseOr400(SourceId, req.params);
    const { version } = parseOr400(DeleteBody, req.body);
    const gone = await db.transaction(async (tx) => {
      const s = await lockedAt(tx, id, version);
      await deleteSource(tx, id);
      return s;
    });
    await audit(req, { action: 'radar.context_deleted', outcome: 'ok', detail: { source: id, title: gone.title, kind: gone.kind } });
    return ok({ deleted: id });
  });
}
