/** Files of any size on this computer for the agent's tool for reading, and some lines of a text in one. */
import { closeSync, fstatSync, read, readFile, readSync } from 'node:fs';
import { promisify } from 'node:util';
import { fileText, firstChars } from '@goodvibes/contracts';
import { mediaTypeOf } from '@goodvibes/documents/picture-types';
import { openInPlace, wholeCharacters } from '@goodvibes/sandbox';
import { utf16Of } from './file-content.ts';
import { readableFileText } from './file-text.ts';
import { HEAD_BYTES, type FileToShow } from './file-read-output.ts';
import { MAX_READ_OUTPUT_CHARS, textPieces, type LineRange } from './text-lines.ts';

/** So much of a file is looked at to tell a text from other files. */
const TOLD_BY_BYTES = 64 * 1024;
const LINE_FEED = 0x0a;

const readBytes = promisify(read);

function headOf(fd: number, length: number): Buffer {
  const bytes = Buffer.alloc(length);
  return bytes.subarray(0, readSync(fd, bytes, 0, length, 0));
}

function wholeOf(path: string): Promise<Buffer> {
  const fd = openInPlace(path);
  return new Promise<Buffer>((done, failed) => {
    readFile(fd, (err, bytes) => (err ? failed(err) : done(bytes)));
  }).finally(() => closeSync(fd));
}

/** The bytes of the file at this real path from one place up to another, fewer where it ends before that. */
export async function bytesOfFile(path: string, from: number, to: number): Promise<Buffer> {
  const fd = openInPlace(path);
  try {
    const { buffer, bytesRead } = await readBytes(fd, Buffer.allocUnsafe(to - from), 0, to - from, from);
    return buffer.subarray(0, bytesRead);
  } finally {
    closeSync(fd);
  }
}

export interface TextPart {
  /** The lines from `first` to `last`. */
  readonly lines: readonly string[];
  readonly first: number;
  readonly last: number;
  /** How many lines the file has, when it was read to its end. A large one is read no further than to the lines asked for. */
  readonly total?: number | undefined;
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

/** Whether a file that begins like this holds text. */
function isText(head: Buffer, sizeBytes: number): boolean {
  if (mediaTypeOf(head) !== undefined) return false;
  const encoding = utf16Of(head);
  if (encoding) return !new TextDecoder(encoding).decode(head).includes('\0');
  return fileText(head.length < sizeBytes ? head.subarray(0, wholeCharacters(head)) : head) !== undefined;
}

/** Lines of the text in the file at this real path, as many as fit into `maxChars`, at least a part of the first. `undefined` when it holds no text. */
export async function readTextPart(path: string, { first = 1, column = 1, last = Infinity, maxChars }: TextRange, signal?: AbortSignal): Promise<TextPart | undefined> {
  const fd = openInPlace(path);
  try {
    const { size: sizeBytes } = fstatSync(fd);
    if (!isText(headOf(fd, TOLD_BY_BYTES), sizeBytes)) return undefined;
    const lines: string[] = [];
    let [chars, skipped, end, endsWithBreak, isEnough, isAtEnd] = [0, column - 1, 1, false, false, true];
    for await (const { bytes, line, newLines, before } of textPieces(fd)) {
      signal?.throwIfAborted();
      if (isEnough) {
        isAtEnd = false;
        break;
      }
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
      isEnough = end > last || chars > maxChars;
    }
    const total = isAtEnd ? end - (endsWithBreak && end > 1 ? 1 : 0) : undefined;
    const isCut = chars > maxChars;
    const isLineCut = isCut && lines.length === 1;
    // Only whole lines, unless the first alone is too long.
    if (isLineCut) lines[0] = firstChars(lines[0] ?? '', maxChars);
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
    closeSync(fd);
  }
}

/** The first bytes of the file at this real path, which say what it is. */
export function beginningOfFile(path: string): { readonly head: Buffer; readonly sizeBytes: number } {
  const fd = openInPlace(path);
  try {
    return { head: headOf(fd, HEAD_BYTES), sizeBytes: fstatSync(fd).size };
  } finally {
    closeSync(fd);
  }
}

/** How many lines the text in the file at this real path has. */
export async function countLines(path: string): Promise<number> {
  const fd = openInPlace(path);
  try {
    let [lines, endsWithBreak] = [1, false];
    for await (const { bytes, newLines } of textPieces(fd)) {
      lines += newLines;
      endsWithBreak = bytes.at(-1) === LINE_FEED;
    }
    return lines - (endsWithBreak && lines > 1 ? 1 : 0);
  } finally {
    closeSync(fd);
  }
}

export interface LargeFilePlace {
  /** Its real path. */
  readonly file: string;
  /** How many lines it has, when that is known without reading all of it. */
  readonly totalLines?: number | undefined;
  /** What its last line says of the whole. */
  readonly remark?: string | undefined;
  /** Where a command finds it, when that is not the path the agent gave. */
  readonly forCommands?: string | undefined;
}

/** A file of any size on this computer. */
export const largeFile = ({ file, totalLines, remark, forCommands }: LargeFilePlace, { start, column, end }: LineRange, signal?: AbortSignal): FileToShow => ({
  ...beginningOfFile(file),
  fitsWhole: false,
  whole: () => wholeOf(file),
  lines: async () => {
    const part = await readTextPart(file, { first: start, column, last: end, maxChars: MAX_READ_OUTPUT_CHARS }, signal);
    return part && { ...part, total: part.total ?? totalLines, remark };
  },
  forCommands,
});
