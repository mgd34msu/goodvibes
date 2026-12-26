import { closeSync, constants, fstatSync, openSync, read } from 'node:fs';
import { newLinesIn } from '@goodvibes/sandbox';
import { readableFileText } from './file-text.ts';
import { sliceUtf16SafeStart } from './sensitive-files.ts';

/** So much of a file is read at once. */
const PIECE = 1024 * 1024;
const NEW_LINE = 10;

/** Opens a file for reading, but no link. Null for a folder or anything else that isn't a file. */
export function openFile(path: string): { readonly fd: number; readonly size: number } | null {
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  const st = fstatSync(fd);
  if (st.isFile()) return { fd, size: st.size };
  closeSync(fd);
  return null;
}

const readAt = (fd: number, bytes: Buffer): Promise<number> => new Promise((done, failed) => {
  read(fd, bytes, 0, bytes.length, null, (err, count) => (err ? failed(err) : done(count)));
});

/** The content of a file in pieces, UTF-16 as UTF-8. */
async function* contentOf(fd: number): AsyncGenerator<Buffer> {
  let decoder: TextDecoder | undefined;
  for (let isFirst = true; ; isFirst = false) {
    const bytes = Buffer.allocUnsafeSlow(PIECE);
    const piece = bytes.subarray(0, await readAt(fd, bytes));
    if (piece.length === 0) return;
    if (isFirst && piece[0] === 0xff && piece[1] === 0xfe) decoder = new TextDecoder('utf-16le');
    if (isFirst && piece[0] === 0xfe && piece[1] === 0xff) decoder = new TextDecoder('utf-16be');
    yield decoder ? Buffer.from(decoder.decode(piece, { stream: true })) : piece;
  }
}

/** The place before `at` where no character of UTF-8 is cut in two. */
function characterStart(bytes: Uint8Array, at: number): number {
  let start = at;
  while (start > 0 && at - start < 3 && ((bytes[start] ?? 0) & 0xc0) === 0x80) start -= 1;
  return ((bytes[start] ?? 0) & 0xc0) === 0x80 ? at : start;
}

/** Whole lines of a file, or a part of a line that is longer than what is read at once. */
export interface TextPiece {
  readonly bytes: Buffer;
  /** The number of its first line, from 1 on. */
  readonly line: number;
  readonly newLines: number;
  /** How many bytes of its first line came before. */
  readonly before: number;
}

export async function* textPieces(fd: number): AsyncGenerator<TextPiece> {
  let [line, before, rest] = [1, 0, Buffer.alloc(0)];
  const take = (bytes: Buffer): TextPiece => {
    const piece = { bytes, line, newLines: newLinesIn(bytes), before };
    before = piece.newLines > 0 ? bytes.length - bytes.lastIndexOf(NEW_LINE) - 1 : before + bytes.length;
    line += piece.newLines;
    return piece;
  };
  for await (const more of contentOf(fd)) {
    const all = rest.length > 0 ? Buffer.concat([rest, more]) : more;
    const lines = all.lastIndexOf(NEW_LINE) + 1;
    const end = lines > 0 ? lines : all.length >= PIECE ? characterStart(all, all.length - 1) : 0;
    if (end > 0) yield take(all.subarray(0, end));
    rest = all.subarray(end);
  }
  if (rest.length > 0) yield take(rest);
}

/** Which part of a text is wanted. */
export interface LineRange {
  readonly start: number;
  /** The character of the first line to begin with, from 1 on. */
  readonly column: number;
  readonly end: number;
}

export interface SomeLines {
  /** Those of the range, but no more once there is enough; the first one from its column on. */
  readonly lines: readonly string[];
  /** How many the text has; undefined when it wasn't read to its end. */
  readonly total?: number | undefined;
}

export function linesOfText(text: string, { start, column, end }: LineRange): SomeLines {
  const all = text.split('\n');
  return { lines: all.slice(start - 1, end).map((line, i) => (i === 0 ? line.slice(column - 1) : line)), total: all.length };
}

/** For a file of any size, of which no more than about `enough` characters stay in memory. */
export async function linesOfFile(fd: number, range: LineRange, enough: number, signal?: AbortSignal): Promise<SomeLines> {
  const lines: string[] = [];
  let [chars, total, isAtLineStart, skip] = [0, 1, true, range.column - 1];
  for await (const { bytes, line, newLines, before } of textPieces(fd)) {
    signal?.throwIfAborted();
    total = line + newLines;
    isAtLineStart = bytes.at(-1) === NEW_LINE;
    if (total < range.start) continue;
    const parts = readableFileText(bytes).split('\n');
    // What comes behind the last line of a piece is in the next one.
    if (isAtLineStart) parts.pop();
    for (const [i, part] of parts.entries()) {
      const number = line + i;
      if (number < range.start) continue;
      if (number > range.end || chars >= enough) return { lines };
      const kept = number === range.start ? part.slice(skip) : part;
      if (number === range.start) skip = Math.max(0, skip - part.length);
      if (i === 0 && before > 0 && lines.length > 0) lines[lines.length - 1] += kept;
      else lines.push(kept);
      chars += kept.length;
    }
  }
  if (isAtLineStart && total >= range.start && total <= range.end) lines.push('');
  return { lines, total };
}

/** As many lines as there is room for, each with its number before it. A first line that is too long is cut. */
export function numberedLines(lines: readonly string[], { start, column }: LineRange, room: number): {
  readonly text: string;
  readonly shown: readonly string[];
  /** Where the rest of the line that is cut begins. */
  readonly nextColumn?: number | undefined;
} {
  const numbered: string[] = [];
  let left = room;
  for (const [i, line] of lines.entries()) {
    const number = `${start + i}: `;
    left -= number.length + line.length + 1;
    if (left < 0 && i > 0) break;
    if (left < 0) {
      const cut = sliceUtf16SafeStart(line, room - number.length);
      return { text: number + cut, shown: [cut], nextColumn: column + cut.length };
    }
    numbered.push(number + line);
  }
  return { text: numbered.join('\n'), shown: lines.slice(0, numbered.length) };
}
