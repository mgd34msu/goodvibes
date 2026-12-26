/** Files of any size for the agent's tool for reading: some lines of a text, some pages of a PDF, a picture made smaller. */
import { constants } from 'node:fs';
import { open, readFile } from 'node:fs/promises';
import { freemem } from 'node:os';
import { fileSizeText, fileText, MAX_ATTACHMENT_BYTES } from '@goodvibes/contracts';
import { countPdfPages, cutPdf } from '@goodvibes/documents/pdf';
import { mediaTypeOf, picturesWithin } from '@goodvibes/documents/pictures';
import { readableFileText } from './file-text.ts';
import type { ReadImage, ToolRunOutput } from './index.ts';
import { sliceUtf16SafeStart } from './sensitive-files.ts';
import { textPieces } from './text-lines.ts';

const HEAD_BYTES = 64 * 1024;
const LINE_FEED = 0x0a;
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
  /** The character of the first line to begin with, from 1 on. */
  readonly column?: number | undefined;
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

/** Lines of the text in a file, as many as fit into `maxChars`, at least a part of the first. `undefined` when it holds no text. */
export async function readTextPart(path: string, { first = 1, column = 1, last = Infinity, maxChars }: TextRange, signal?: AbortSignal): Promise<TextPart | undefined> {
  const file = await open(path, FLAGS);
  try {
    const { size: sizeBytes, dev, ino, mtimeMs } = await file.stat();
    const { buffer, bytesRead } = await file.read(Buffer.alloc(HEAD_BYTES), 0, HEAD_BYTES, 0);
    if (!isText(buffer.subarray(0, bytesRead), sizeBytes)) return undefined;
    const key = `${dev} ${ino} ${sizeBytes} ${mtimeMs}`;
    const counted = lineCounts.get(key);
    const lines: string[] = [];
    let [chars, skipped, end, endsWithBreak] = [0, column - 1, 1, false];
    for await (const { bytes, line, newLines, before } of textPieces(file.fd)) {
      signal?.throwIfAborted();
      if (bytes.includes(0)) return undefined;
      end = line + newLines;
      endsWithBreak = bytes.at(-1) === LINE_FEED;
      if (end >= first && line <= last && chars <= maxChars) {
        const parts = readableFileText(bytes).split('\n');
        if (endsWithBreak) parts.pop();
        for (let i = Math.max(0, first - line); i < parts.length && line + i <= last && chars <= maxChars; i += 1) {
          let part = parts[i] ?? '';
          if (line + i === first) {
            const rest = part.slice(skipped);
            skipped -= part.length - rest.length;
            part = rest;
          }
          part = part.slice(0, maxChars + 1 - chars);
          if (i === 0 && before > 0 && lines.length > 0) lines[lines.length - 1] += part;
          else chars += lines.push(part) > 1 ? 1 : 0;
          chars += part.length;
        }
      }
      if (counted !== undefined && (end > last || chars > maxChars)) break;
    }
    const total = counted ?? end - (endsWithBreak && end > 1 ? 1 : 0);
    if (counted === undefined) rememberLines(key, total);
    const isCut = chars > maxChars;
    const isLineCut = isCut && lines.length === 1;
    // Only whole lines, unless the first alone is too long.
    if (isLineCut) lines[0] = sliceUtf16SafeStart(lines[0] ?? '', maxChars);
    else if (isCut) lines.pop();
    return {
      lines: lines.map((text) => text.replace(/\r$/, '')),
      first,
      last: first + lines.length - 1,
      total,
      isLineCut,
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

export const noteOnPlace = ({ forCommands }: LargeFilePlace): readonly string[] => (forCommands === undefined ? [] : [`Commands find the file at "${forCommands}".`]);

/** A file that `readTextPart` finds no text in. */
export async function readLargeFile(input: LargeFileInput, at: LargeFilePlace, signal?: AbortSignal): Promise<ToolRunOutput> {
  const { path } = input;
  const { file } = at;
  const place = noteOnPlace(at);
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
