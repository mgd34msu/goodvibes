/** Files of any size for the agent's tool for reading: some lines of a text, some pages of a PDF, a picture made smaller. */
import { constants } from 'node:fs';
import { open, readFile, type FileHandle } from 'node:fs/promises';
import { freemem } from 'node:os';
import { fileSizeText, fileText, MAX_ATTACHMENT_BYTES } from '@goodvibes/contracts';
import { countPdfPages, cutPdf } from '@goodvibes/documents/pdf';
import { mediaTypeOf, picturesWithin } from '@goodvibes/documents/pictures';
import { readableFileText } from './file-text.ts';
import type { ReadImage, ToolRunOutput } from './index.ts';

const CHUNK_BYTES = 1024 * 1024;
const HEAD_BYTES = 64 * 1024;
const LINE_FEED = 0x0a;
const LINES_AT_ONCE = 400;
/** What every model reads that reads pictures; for a model with a smaller limit it is made smaller still. */
const SMALLER_PICTURE = { alsoTakes: ['image/webp', 'image/gif'], maxSide: 8_000, maxBytes: 5 * 1024 * 1024 } as const;

const FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

export interface TextPart {
  /** The lines from `first` to `last`. */
  readonly lines: readonly string[];
  readonly first: number;
  readonly last: number;
  /** How many lines the file has. */
  readonly total: number;
  /** The line is so long that only its beginning is here. */
  readonly isLineCut: boolean;
  readonly sizeBytes: number;
}

interface TextRange {
  readonly first?: number | undefined;
  readonly last?: number | undefined;
  readonly maxChars: number;
}

/** How many lines the files have that were read last, so that the next part of one is there without reading all of it again. */
const lineCounts = new Map<string, number>();
const MAX_LINE_COUNTS = 256;

function rememberLines(key: string, count: number): void {
  const [oldest] = lineCounts.keys();
  if (oldest !== undefined && lineCounts.size >= MAX_LINE_COUNTS) lineCounts.delete(oldest);
  lineCounts.set(key, count);
}

/** Bytes from the middle of a UTF-8 text, without the part of a character they end with. */
function wholeCharacters(bytes: Buffer): Buffer {
  let lead = bytes.length - 1;
  while (lead > bytes.length - 4 && lead > 0 && (bytes[lead]! & 0xc0) === 0x80) lead -= 1;
  const byte = bytes[lead] ?? 0;
  const length = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : byte >= 0xc0 ? 2 : 1;
  return lead + length > bytes.length ? bytes.subarray(0, lead) : bytes;
}

type Utf16 = 'utf-16le' | 'utf-16be';

const utf16Of = (head: Buffer): Utf16 | undefined =>
  (head[0] === 0xff && head[1] === 0xfe ? 'utf-16le' : head[0] === 0xfe && head[1] === 0xff ? 'utf-16be' : undefined);

/** Whether a file that begins like this holds text. */
function isText(head: Buffer, sizeBytes: number): boolean {
  if (mediaTypeOf(head) !== undefined) return false;
  const encoding = utf16Of(head);
  if (encoding) return !new TextDecoder(encoding).decode(head).includes('\0');
  return fileText(head.length < sizeBytes ? wholeCharacters(head) : head) !== undefined;
}

/** The file in pieces, a UTF-16 one as UTF-8. Each piece takes the place of the one before it. */
async function* piecesOf(file: FileHandle, encoding: Utf16 | undefined): AsyncGenerator<Buffer> {
  const buffer = Buffer.allocUnsafe(CHUNK_BYTES);
  const decoder = encoding && new TextDecoder(encoding);
  for (let at = 0; ;) {
    const { bytesRead } = await file.read(buffer, 0, CHUNK_BYTES, at);
    if (bytesRead === 0) return;
    at += bytesRead;
    const piece = buffer.subarray(0, bytesRead);
    yield decoder ? Buffer.from(decoder.decode(piece, { stream: true })) : piece;
  }
}

/** Lines of the text in a file, as many as fit into `maxChars`, at least a part of the first. `undefined` when it holds no text. */
export async function readTextPart(path: string, { first = 1, last = Infinity, maxChars }: TextRange, signal?: AbortSignal): Promise<TextPart | undefined> {
  const file = await open(path, FLAGS);
  try {
    const { size: sizeBytes, dev, ino, mtimeMs } = await file.stat();
    const { buffer, bytesRead } = await file.read(Buffer.alloc(HEAD_BYTES), 0, HEAD_BYTES, 0);
    const head = buffer.subarray(0, bytesRead);
    if (!isText(head, sizeBytes)) return undefined;
    const key = `${dev} ${ino} ${sizeBytes} ${mtimeMs}`;
    const counted = lineCounts.get(key);
    // A character takes up to four bytes; what is too much is cut below.
    const maxBytes = maxChars * 4;
    const taken: Buffer[] = [];
    let takenBytes = 0;
    let line = 1;
    let endsWithBreak = false;
    for await (const piece of piecesOf(file, utf16Of(head))) {
      signal?.throwIfAborted();
      if (piece.includes(0)) return undefined;
      const isAfter = line > last;
      let from = line >= first ? 0 : -1;
      let to = piece.length;
      for (let at = piece.indexOf(LINE_FEED); at >= 0; at = piece.indexOf(LINE_FEED, at + 1)) {
        line += 1;
        if (line === first) from = at + 1;
        if (line === last + 1) to = at;
      }
      endsWithBreak = piece.at(-1) === LINE_FEED;
      if (from >= 0 && !isAfter && takenBytes < maxBytes) {
        const wanted = Buffer.from(piece.subarray(from, Math.min(to, from + maxBytes - takenBytes)));
        taken.push(wanted);
        takenBytes += wanted.length;
      }
      if (counted !== undefined && (line > last || takenBytes >= maxBytes)) break;
    }
    const total = counted ?? line - (endsWithBreak && line > 1 ? 1 : 0);
    if (counted === undefined) rememberLines(key, total);
    const isTooMuch = takenBytes >= maxBytes;
    const bytes = Buffer.concat(taken);
    const all = readableFileText(isTooMuch ? wholeCharacters(bytes) : bytes);
    const isCut = isTooMuch || all.length > maxChars;
    const lines = all.slice(0, maxChars).split('\n');
    // Only whole lines, unless the first alone is too long.
    if (isCut && lines.length > 1) lines.pop();
    const shown = lines.slice(0, Math.max(0, Math.min(last, total) - first + 1));
    return {
      lines: shown.map((text) => text.replace(/\r$/, '')),
      first,
      last: first + shown.length - 1,
      total,
      isLineCut: isCut && lines.length === 1,
      sizeBytes,
    };
  } finally {
    await file.close();
  }
}

/** The first bytes of a file, which say what it is. */
export async function beginningOf(path: string): Promise<{ readonly head: Buffer; readonly sizeBytes: number }> {
  const file = await open(path, FLAGS);
  try {
    const { buffer, bytesRead } = await file.read(Buffer.alloc(1024), 0, 1024, 0);
    return { head: buffer.subarray(0, bytesRead), sizeBytes: (await file.stat()).size };
  } finally {
    await file.close();
  }
}

/** Pages of a PDF as one of their own, no larger than one result can be. */
async function pagesOf(bytes: Uint8Array, first: number, last: number, signal: AbortSignal | undefined): Promise<{ readonly last: number; readonly dataBase64: string }> {
  for (let end = last; ; end = first + Math.floor((end - first) / 2)) {
    const part = await cutPdf(bytes, first, end, signal);
    if (part.length <= MAX_ATTACHMENT_BYTES) return { last: end, dataBase64: Buffer.from(part).toString('base64') };
    if (end === first) throw new Error(`Page ${first} alone has ${fileSizeText(part.length)}, which is more than a model can take.`);
  }
}

export interface LargeFileInput {
  /** What the agent calls the file. */
  readonly path: string;
  readonly startLine?: number | undefined;
  readonly endLine?: number | undefined;
  readonly pages?: { readonly first: number; readonly last?: number | undefined } | undefined;
}

export interface LargeFilePlace {
  readonly file: string;
  /** Where a command finds it, when that is not the path the agent gave. */
  readonly forCommands?: string | undefined;
}

const MOST_PAGES = 100;
/** Opening a picture or a PDF takes about this many times the size of its file. */
const IN_MEMORY = 4;

export async function readLargeFile(input: LargeFileInput, { file, forCommands }: LargeFilePlace, maxChars: number, signal?: AbortSignal): Promise<ToolRunOutput> {
  const { path } = input;
  const place = forCommands === undefined ? [] : [`Commands find the file at "${forCommands}".`];
  const start = input.startLine ?? 1;
  const part = await readTextPart(file, { first: start, last: input.endLine ?? start + LINES_AT_ONCE - 1, maxChars }, signal);
  if (part) {
    if (input.pages) return { ok: false, output: '', error: `"${path}" is not a PDF and has no pages. Use startLine and endLine.` };
    const { lines, first, last, total, isLineCut } = part;
    if (first > total) return { ok: true, output: `[Requested startLine ${first} is past end of file "${path}" (${total} lines). No lines to show.]`, summary: `${path} (0/${total} lines)` };
    const notices = [
      ...(first > 1 || last < total ? [`Showing ${first === last ? `line ${first}` : `lines ${first}-${last}`} of ${total}.${last < total ? ` Pass startLine=${last + 1} to read more.` : ''}`] : []),
      ...(isLineCut ? [`Line ${first} is so long that only its first ${lines[0]?.length ?? 0} characters are here. Use a command to read the rest of it.`] : []),
      ...place,
    ];
    return {
      ok: true,
      output: [...lines.map((text, i) => `${first + i}: ${text}`), ...(notices.length > 0 ? [`[${notices.join(' ')}]`] : [])].join('\n'),
      summary: `${path} (${lines.length}/${total} lines)`,
      shown: { kind: 'code', text: lines.join('\n'), path, firstLine: first },
    };
  }
  const { head, sizeBytes } = await beginningOf(file);
  const size = fileSizeText(sizeBytes);
  const isPdf = head.includes('%PDF-');
  if (!isPdf && mediaTypeOf(head) === undefined) {
    return { ok: false, output: '', error: [`"${path}" (${size}) holds no text that can be read. Use commands for it.`, ...place].join(' ') };
  }
  try {
    if (sizeBytes * IN_MEMORY > freemem()) throw new Error('There is not enough free memory to open it.');
    if (!isPdf) {
      const pictures = await picturesWithin(await readFile(file, { flag: FLAGS }), SMALLER_PICTURE, signal);
      return {
        ok: true,
        output: [`Attached the picture "${path}" (${size}), made smaller for you.`, ...place].join(' '),
        images: pictures.map((picture): ReadImage => ({ mimeType: picture.mimeType, dataBase64: Buffer.from(picture.bytes).toString('base64'), path })),
        summary: `${path} (${size})`,
      };
    }
    const partOf = await countPdfPages(file, signal);
    const first = input.pages?.first ?? 1;
    if (first > partOf) return { ok: false, output: '', error: `"${path}" has only ${partOf} ${partOf === 1 ? 'page' : 'pages'}.` };
    const wanted = Math.min(input.pages?.last ?? partOf, partOf, first + MOST_PAGES - 1);
    const { last, dataBase64 } = await pagesOf(await readFile(file, { flag: FLAGS }), first, wanted, signal);
    const which = first === last ? `Page ${first}` : `Pages ${first}-${last}`;
    const others = last < partOf ? [`Read it again with pages like "${last + 1}-${Math.min(partOf, last + 20)}" for others.`] : [];
    return {
      ok: true,
      output: [`${which} of ${partOf} of the PDF "${path}" (${size}) came along.`, ...others, ...place].join(' '),
      images: [{ mimeType: 'application/pdf', dataBase64, path, pages: { first, last }, partOf }],
      summary: `${path} (pages ${first}-${last} of ${partOf})`,
    };
  } catch (err) {
    if (signal?.aborted) throw err;
    return { ok: false, output: '', error: [`"${path}" can't be shown. ${err instanceof Error ? err.message : String(err)}`, ...place].join(' ') };
  }
}
