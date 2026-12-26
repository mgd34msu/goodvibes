import { read } from 'node:fs';
import { fileSizeText } from '@goodvibes/contracts';
import { newLinesIn } from '@goodvibes/sandbox';
import type { ToolRunOutput } from './index.ts';
import { sliceUtf16SafeStart } from './sensitive-files.ts';

/** So much of a file is read at once. */
const PIECE = 1024 * 1024;
const NEW_LINE = 10;

/** Reads on in a file, into `bytes` from `from` on. */
const readInto = (fd: number, bytes: Buffer, from: number): Promise<number> => new Promise((done, failed) => {
  read(fd, bytes, from, bytes.length - from, null, (err, count) => (err ? failed(err) : done(count)));
});

function decoderFor(beginning: Uint8Array): TextDecoder | undefined {
  if (beginning[0] === 0xff && beginning[1] === 0xfe) return new TextDecoder('utf-16le');
  return beginning[0] === 0xfe && beginning[1] === 0xff ? new TextDecoder('utf-16be') : undefined;
}

/** The place before `at` where no character of UTF-8 is cut in two. */
function characterStart(bytes: Uint8Array, at: number): number {
  let start = at;
  while (start > 0 && at - start < 3 && ((bytes[start] ?? 0) & 0xc0) === 0x80) start -= 1;
  return ((bytes[start] ?? 0) & 0xc0) === 0x80 ? at : start;
}

/** Whole lines of a file, or a part of a line that is longer than what is read at once. */
export interface TextPiece {
  /** Until the next piece is asked for, which is read into the same place. */
  readonly bytes: Buffer;
  /** The number of its first line, from 1 on. */
  readonly line: number;
  readonly newLines: number;
  /** How many bytes of its first line came before. */
  readonly before: number;
}

/** The content of a file from its beginning on, UTF-16 as UTF-8. */
export async function* textPieces(fd: number): AsyncGenerator<TextPiece> {
  let [line, before] = [1, 0];
  let rest: Buffer = Buffer.alloc(0);
  let decoder: TextDecoder | undefined;
  const take = (bytes: Buffer): TextPiece => {
    const piece = { bytes, line, newLines: newLinesIn(bytes), before };
    before = piece.newLines > 0 ? bytes.length - bytes.lastIndexOf(NEW_LINE) - 1 : before + bytes.length;
    line += piece.newLines;
    return piece;
  };
  const bytes = Buffer.allocUnsafeSlow(PIECE);
  for (let isFirst = true; ; isFirst = false) {
    if (!decoder) {
      // The line that has only begun goes to the front, and the file is read on behind it.
      rest.copy(bytes);
      rest = bytes.subarray(0, rest.length);
    }
    const from = decoder ? 0 : rest.length;
    const count = await readInto(fd, bytes, from);
    if (count === 0) break;
    if (isFirst) decoder = decoderFor(bytes);
    const all = decoder ? Buffer.concat([rest, Buffer.from(decoder.decode(bytes.subarray(from, from + count), { stream: true }))]) : bytes.subarray(0, from + count);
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
  /** How many the text has. Missing for a file that was read no further than to the lines asked for: then its size says how much there is. */
  readonly total?: number | undefined;
  readonly sizeBytes?: number | undefined;
}

export const fromColumn = (lines: readonly string[], column: number): string[] => lines.map((line, i) => (i === 0 ? line.slice(column - 1) : line));

export function linesOfText(text: string, { start, column, end }: LineRange): SomeLines {
  const all = text.split('\n');
  return { lines: fromColumn(all.slice(start - 1, end), column), total: all.length };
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

/** So much of a file or folder is given at once. */
export const MAX_READ_OUTPUT_CHARS = 48 * 1024;

export interface ReadInput {
  readonly path: string;
  readonly startLine?: number | undefined;
  readonly startColumn?: number | undefined;
  readonly endLine?: number | undefined;
  readonly pages?: string | undefined;
}

export const rangeOf = ({ startLine = 1, startColumn = 1, endLine = startLine + 399 }: ReadInput): LineRange => ({ start: startLine, column: startColumn, end: endLine });

/** What `read` gives of a text: the lines asked for, as many as there is room for, and where the rest is. */
export function showLines(input: ReadInput, { lines, total, sizeBytes = 0 }: SomeLines, notes: readonly string[] = []): ToolRunOutput {
  if (input.pages !== undefined) {
    return { ok: false, output: '', error: `"${input.path}" is not a PDF and has no pages. Use startLine and endLine.` };
  }
  const range = rangeOf(input);
  const { start } = range;
  if (range.end < start) {
    return {
      ok: false,
      output: '',
      error: `Invalid line range for "${input.path}": endLine (${range.end}) must be >= startLine (${start}).`,
    };
  }
  if (total !== undefined && start > total) {
    return {
      ok: true,
      output: `[Requested startLine ${start} is past end of file "${input.path}" (${total} lines). No lines to show.]`,
      summary: `${input.path} (0/${total} lines)`,
    };
  }
  const { text, shown, nextColumn } = numberedLines(lines, range, MAX_READ_OUTPUT_CHARS);
  const end = start + shown.length - 1;
  const notices: string[] = [];
  if (nextColumn !== undefined) {
    notices.push(`[Line ${start} is longer: shown are its characters ${range.column}-${nextColumn - 1}. Pass startLine=${start} startColumn=${nextColumn} to read on.]`);
  }
  if (start > 1 || range.column > 1 || end !== total) {
    // Whether anything comes after a line that isn't here to its end is not known.
    const isLast = end === total || (total === undefined && nextColumn !== undefined);
    notices.push(`[Showing lines ${start}-${end} of ${total ?? `a file of ${fileSizeText(sizeBytes)}`}.${isLast ? '' :` Pass startLine=${end + 1} to read more.`}]`);
  }
  notices.push(...notes.map((note) => `[${note}]`));
  return {
    ok: true,
    output: notices.length > 0 ? `${text}\n${notices.join(' ')}` : text,
    summary: `${input.path} (${total === undefined ? `${shown.length} lines of ${fileSizeText(sizeBytes)}` : `${shown.length}/${total} lines`})`,
    shown: { kind: 'code', text: shown.join('\n'), path: input.path, firstLine: start },
  };
}

/** What `read` gives of a folder: its entries, one on each line, and how many there are. */
export function showFolder(input: ReadInput, entries: SomeLines & { readonly total: number }): ToolRunOutput {
  const { total } = entries;
  if (total === 0) return { ok: true, output: `[The folder "${input.path}" is empty.]`, summary: `${input.path} (empty)` };
  const list = showLines(input, entries);
  return list.ok ? { ...list, output: `[The folder "${input.path}" has ${total} ${total === 1 ? 'entry' : 'entries'}:]\n${list.output}` } : list;
}
