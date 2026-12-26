import { cutAt } from '@goodvibes/contracts';
import { RowGroup, type RowGroupOptions } from './row-group.ts';
import type { DrawnRow } from './wrap-cache.ts';

/** Cuts a long text into pieces that are drawn on their own, as groups of rows. */

/** Lines drawn together. */
export const PIECE_LINES = 100;
export const PIECE_CHARS = 16_384;

/** A text of more than this is drawn piece by piece. */
const LONG_LINES = 400;
const LONG_CHARS = 32_768;

export function isLongText(text: string): boolean {
  if (text.length > LONG_CHARS) return true;
  let lines = 0;
  for (let at = text.indexOf('\n'); at >= 0; at = text.indexOf('\n', at + 1)) {
    lines += 1;
    if (lines > LONG_LINES) return true;
  }
  return false;
}

/** Some lines of a text, or part of a very long one. */
export interface TextPiece {
  readonly from: number;
  readonly to: number;
  /** Which line of the text it begins in, counted from 0. */
  readonly line: number;
  readonly lines: number;
  /** How many rows it probably takes. */
  readonly rows: number;
  /** It is part of one very long line. */
  readonly isPart?: boolean | undefined;
  /** It goes on in the middle of that line; this stood where it was cut. */
  readonly join?: string | undefined;
}

/** How many rows of `width` a line this long takes when nothing in it is wider than one column. */
export const rowsOfLine = (chars: number, width: number): number => (chars <= width ? 1 : Math.ceil(chars / Math.max(1, width)));

/** Where a very long line that begins at `from` is cut: at a space between two words when one is near. */
function cutLine(text: string, from: number, end: number): { readonly to: number; readonly next: number; readonly join: string } {
  const at = from + PIECE_CHARS;
  if (at >= end) return { to: end, next: end, join: '' };
  for (let space = text.lastIndexOf(' ', at); space > at - 1_024 && space > from; space = text.lastIndexOf(' ', space - 1)) {
    if (/^[\p{L}\p{N}] [\p{L}\p{N}]/u.test(text.slice(space - 1, space + 2))) return { to: space, next: space + 1, join: ' ' };
  }
  const to = Math.max(from + 1, cutAt(text, at));
  return { to, next: to, join: '' };
}

/** Takes in a text line by line, also while it is still being written, and has it in pieces. */
export class TextCutter {
  /** The pieces that are whole. What was taken in since is in `rest`. */
  readonly pieces: TextPiece[] = [];
  /** Lines that were taken in, whole. */
  lines = 0;
  private from = -1;
  private to = -1;
  private held = 0;
  private rows = 0;
  /** Where the rest of a very long line begins that is still being written. */
  private cutTo = -1;
  private join: string | undefined;

  constructor(private readonly width: number, private readonly keepsLines = false) {}

  /** The next line. One that isn't whole yet is given again when there is more of it, and only what is too long of it is taken in. */
  add(text: string, from: number, end: number, isWhole = true): void {
    if (this.cutTo < 0 && (end - from <= PIECE_CHARS || this.keepsLines)) {
      if (isWhole) this.addLines(from, end, 1, rowsOfLine(end - from, this.width));
      return;
    }
    let at = this.cutTo < 0 ? from : this.cutTo;
    if (this.cutTo < 0) this.close();
    // Where a line that is still being written is cut doesn't change when more of it comes.
    while (isWhole ? at < end : end - at > PIECE_CHARS + 2) {
      const cut = cutLine(text, at, end);
      this.pieces.push(this.partOfLine(at, cut.to));
      at = cut.next;
      this.join = cut.join;
    }
    this.cutTo = isWhole ? -1 : at;
    if (!isWhole) return;
    this.join = undefined;
    this.lines += 1;
  }

  private partOfLine(from: number, to: number): TextPiece {
    const join = this.join !== undefined ? { join: this.join } : {};
    return { from, to, line: this.lines, lines: 1, rows: rowsOfLine(to - from, this.width), isPart: true, ...join };
  }

  /** Lines that stay together. */
  addLines(from: number, end: number, lines: number, rows: number): void {
    if (this.held > 0 && end - this.from > 2 * PIECE_CHARS) this.close();
    if (this.from < 0) this.from = from;
    this.to = end;
    this.held += lines;
    this.rows += rows;
    this.lines += lines;
    // Blank lines at the end of a text are left out, so they don't end a piece.
    const isFull = this.held >= PIECE_LINES || end - this.from >= PIECE_CHARS;
    if (isFull && (end > from || this.held >= 4 * PIECE_LINES)) this.close();
  }

  /** The next line begins a new piece. */
  close(): void {
    const rest = this.rest();
    if (rest) this.pieces.push(rest);
    this.from = -1;
    this.held = 0;
    this.rows = 0;
  }

  /** What isn't in `pieces` yet, together with the unfinished line from `from` to `end` when there is one. */
  rest(from = -1, end = -1): TextPiece | undefined {
    if (this.cutTo >= 0) return this.cutTo < end ? this.partOfLine(this.cutTo, end) : undefined;
    const hasMore = end > from;
    if (this.held === 0 && !hasMore) return undefined;
    return {
      from: this.from < 0 ? from : this.from,
      to: hasMore ? end : this.to,
      line: this.lines - this.held,
      lines: this.held + (hasMore ? 1 : 0),
      rows: this.rows + (hasMore ? rowsOfLine(end - from, this.width) : 0),
    };
  }
}

/** A text in pieces, for rows that hold `width` columns. */
export function textPieces(text: string, width: number): TextPiece[] {
  const cutter = new TextCutter(width);
  for (let at = 0; ;) {
    const nl = text.indexOf('\n', at);
    cutter.add(text, at, nl < 0 ? text.length : nl);
    if (nl < 0) break;
    at = nl + 1;
  }
  cutter.close();
  return cutter.pieces;
}

/** A piece of the text that `read` gives as a group; `draw` gets the piece when it is drawn. */
export function pieceGroup(
  read: () => string,
  piece: TextPiece,
  { key, cols, draw, version, mayLink, text = (written) => written }: Pick<RowGroupOptions, 'key' | 'cols' | 'version' | 'mayLink'> & {
    readonly draw: (piece: string) => readonly DrawnRow[];
    /** How the piece reads once it is drawn, for the search. */
    readonly text?: ((piece: string) => string) | undefined;
  },
): RowGroup {
  const slice = (): string => read().slice(piece.from, piece.to);
  return new RowGroup({
    cols,
    estimate: piece.rows,
    draw: () => draw(slice()),
    text: () => text(slice()),
    key: `${key}:${piece.from}`,
    join: piece.join,
    version,
    mayLink,
  });
}

/** A long text as groups. */
export function textGroups(
  text: string,
  key: string,
  { cols, width, text: asRead }: { readonly cols: number; readonly width: number; readonly text?: ((piece: string) => string) | undefined },
  draw: (piece: string, at: TextPiece) => readonly DrawnRow[],
  version?: () => unknown,
): RowGroup[] {
  return textPieces(text, width).map((piece) => pieceGroup(() => text, piece, { key, cols, version, draw: (slice) => draw(slice, piece), text: asRead }));
}
