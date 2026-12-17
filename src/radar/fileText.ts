import { unzipSync } from 'fflate';

/**
 * Text out of the files subject experts upload: PDF, Word, PowerPoint, Excel, CSV, plain text,
 * Markdown, JSON and HTML. Only the text is kept. Office files are zips of XML: entries are size-checked
 * before they are opened, so a zip bomb is refused. Old binary formats (.doc, .ppt, .xls) and images are
 * refused with a plain reason.
 */

export const FILE_TYPES = ['pdf', 'docx', 'pptx', 'xlsx', 'csv', 'txt', 'md', 'json', 'html'] as const;
export type FileType = (typeof FILE_TYPES)[number];

export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
/** An Office file's XML, unpacked, may be at most this big in all. */
const MAX_UNZIPPED_BYTES = 60 * 1024 * 1024;
const MAX_SHEET_ROWS = 5_000;

export class FileTextError extends Error {
  override name = 'FileTextError';
}

const EXT: Readonly<Record<string, FileType>> = {
  pdf: 'pdf', docx: 'docx', pptx: 'pptx', xlsx: 'xlsx', csv: 'csv', txt: 'txt', text: 'txt', md: 'md', markdown: 'md', json: 'json', html: 'html', htm: 'html',
};
const OLD_OFFICE: Readonly<Record<string, string>> = { doc: 'Word', ppt: 'PowerPoint', xls: 'Excel' };

const isZip = (b: Uint8Array): boolean => b[0] === 0x50 && b[1] === 0x4b;
const isPdf = (b: Uint8Array): boolean => b[0] === 0x25 && b[1] === 0x50 && b[2] === 0x44 && b[3] === 0x46;

/** The file's type from its name, checked against its first bytes. */
export function fileTypeOf(name: string, bytes: Uint8Array): FileType {
  const ext = (name.toLowerCase().match(/\.([a-z0-9]{1,10})$/)?.[1] ?? '').trim();
  if (OLD_OFFICE[ext]) throw new FileTextError(`Old ${OLD_OFFICE[ext]} files (.${ext}) can’t be read: save it as .${ext}x and upload that.`);
  const type = EXT[ext];
  if (!type) throw new FileTextError('Can’t read this kind of file. Use PDF, Word, PowerPoint, Excel, CSV, text, Markdown, JSON or HTML.');
  if (type === 'pdf' && !isPdf(bytes)) throw new FileTextError('This doesn’t look like a PDF inside.');
  if ((type === 'docx' || type === 'pptx' || type === 'xlsx') && !isZip(bytes)) throw new FileTextError(`This doesn’t look like a .${type} file inside.`);
  return type;
}

const ENTITY: Readonly<Record<string, string>> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === '#') {
      const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : ' ';
    }
    return ENTITY[e.toLowerCase()] ?? m;
  });
}

const utf8 = (b: Uint8Array): string => new TextDecoder('utf-8', { fatal: false }).decode(b).replace(/^\uFEFF/, '');

/** Only the entries we need, each size-checked before it is unpacked. */
function unzip(bytes: Uint8Array, want: (name: string) => boolean): Record<string, string> {
  let total = 0;
  let files: Record<string, Uint8Array>;
  try {
    files = unzipSync(bytes, {
      filter: (f) => {
        if (!want(f.name)) return false;
        total += f.originalSize;
        if (total > MAX_UNZIPPED_BYTES) throw new FileTextError('This file unpacks to far more than it says: it was refused.');
        return true;
      },
    });
  } catch (e) {
    if (e instanceof FileTextError) throw e;
    throw new FileTextError('This file could not be opened. It may be damaged or password-protected.');
  }
  return Object.fromEntries(Object.entries(files).map(([k, v]) => [k, utf8(v)]));
}

const byNumber = (a: string, b: string): number => Number(a.match(/(\d+)\.xml$/)?.[1] ?? 0) - Number(b.match(/(\d+)\.xml$/)?.[1] ?? 0);

/** The text runs of an Office XML part, one line per paragraph. Runs hold plain text, never other tags. */
function xmlRuns(xml: string, run: string, paragraph: string): string {
  const runs = new RegExp(`<${run}(?:\\s[^>]*)?>([^<]*)</${run}>`, 'g');
  return xml
    .split(`</${paragraph}>`)
    .map((p) => decodeEntities([...p.matchAll(runs)].map((m) => m[1] ?? '').join('')))
    .filter((t) => t.trim())
    .join('\n');
}

function docxText(bytes: Uint8Array): string {
  const parts = unzip(bytes, (n) => n === 'word/document.xml' || /^word\/(header|footer|footnotes)\d*\.xml$/.test(n));
  const main = parts['word/document.xml'];
  if (main === undefined) throw new FileTextError('This Word file has no document inside.');
  return [main, ...Object.entries(parts).filter(([k]) => k !== 'word/document.xml').map(([, v]) => v)].map((x) => xmlRuns(x, 'w:t', 'w:p')).join('\n\n');
}

function pptxText(bytes: Uint8Array): string {
  const parts = unzip(bytes, (n) => /^ppt\/slides\/slide\d+\.xml$/.test(n) || /^ppt\/notesSlides\/notesSlide\d+\.xml$/.test(n));
  const slides = Object.keys(parts).filter((k) => k.startsWith('ppt/slides/')).sort(byNumber);
  if (slides.length === 0) throw new FileTextError('This PowerPoint file has no slides inside.');
  return slides
    .map((k, i) => {
      const notes = parts[`ppt/notesSlides/notesSlide${k.match(/(\d+)\.xml$/)?.[1]}.xml`];
      const body = xmlRuns(parts[k] ?? '', 'a:t', 'a:p').trim();
      const said = notes ? xmlRuns(notes, 'a:t', 'a:p').trim() : '';
      return [`Slide ${i + 1}`, body, said ? `Notes: ${said}` : ''].filter(Boolean).join('\n');
    })
    .join('\n\n');
}

function xlsxText(bytes: Uint8Array): string {
  const parts = unzip(bytes, (n) => n === 'xl/sharedStrings.xml' || n === 'xl/workbook.xml' || /^xl\/worksheets\/sheet\d+\.xml$/.test(n));
  const shared = [...(parts['xl/sharedStrings.xml'] ?? '').matchAll(/<si>([\s\S]*?)<\/si>/g)].map((m) => decodeEntities((m[1] ?? '').replace(/<rPh[\s\S]*?<\/rPh>/g, '').replace(/<[^>]+>/g, '')));
  const names = [...(parts['xl/workbook.xml'] ?? '').matchAll(/<sheet\b[^>]*\bname="([^"]*)"/g)].map((m) => decodeEntities(m[1] ?? ''));
  const sheets = Object.keys(parts).filter((k) => k.startsWith('xl/worksheets/')).sort(byNumber);
  if (sheets.length === 0) throw new FileTextError('This Excel file has no sheets inside.');
  let rowsLeft = MAX_SHEET_ROWS;
  return sheets
    .map((k, i) => {
      const rows: string[] = [];
      for (const row of (parts[k] ?? '').matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
        if (rowsLeft-- <= 0) break;
        const cells = [...(row[1] ?? '').matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)].map((c) => {
          const attrs = c[1] ?? '';
          const inner = c[2] ?? '';
          if (/\bt="s"/.test(attrs)) return shared[Number(inner.match(/<v>([^<]*)<\/v>/)?.[1] ?? -1)] ?? '';
          if (/\bt="inlineStr"/.test(attrs)) return decodeEntities(inner.replace(/<[^>]+>/g, ''));
          return decodeEntities(inner.match(/<v>([^<]*)<\/v>/)?.[1] ?? '');
        });
        if (cells.some((c) => c.trim())) rows.push(cells.map((c) => c.trim()).join(' | '));
      }
      return [`Sheet: ${names[i] ?? `Sheet ${i + 1}`}`, ...rows].join('\n');
    })
    .join('\n\n');
}

function htmlText(s: string): string {
  return decodeEntities(
    s
      .replace(/<(script|style|noscript)[\s\S]*?<\/\1>/gi, ' ')
      .replace(/<(br|\/p|\/div|\/li|\/h[1-6]|\/tr)\b[^>]*>/gi, '\n')
      .replace(/<[^>]+>/g, ' '),
  );
}

async function pdfText(bytes: Uint8Array): Promise<string> {
  try {
    const { extractText, getDocumentProxy } = await import('unpdf');
    const pdf = await getDocumentProxy(new Uint8Array(bytes));
    const { text } = await extractText(pdf, { mergePages: false });
    return (Array.isArray(text) ? text : [text]).map((t, i) => `Page ${i + 1}\n${t}`).join('\n\n');
  } catch {
    throw new FileTextError('This PDF could not be read. It may be damaged or password-protected.');
  }
}

/** All the text in a file. An empty result means there was no text to find (eg a scanned PDF). */
export async function fileText(type: FileType, bytes: Uint8Array): Promise<string> {
  switch (type) {
    case 'pdf':
      return pdfText(bytes);
    case 'docx':
      return docxText(bytes);
    case 'pptx':
      return pptxText(bytes);
    case 'xlsx':
      return xlsxText(bytes);
    case 'html':
      return htmlText(utf8(bytes));
    default:
      return utf8(bytes);
  }
}
