/** The rows of a text that can have many megabytes. They come while the window goes on. */
import { Pace, textPieces } from '@goodvibes/sandbox';
import { StreamingAnsiStripper } from '../ansi-sanitize.ts';
import { wrapAnsiLine } from '../width.ts';

const PIECE_CHARS = 64 * 1024;
/** A longer line is not held back until its end is known. */
const LONG_LINE_CHARS = 16 * 1024;
const LINES_AT_ONCE = 16;
/** So long the window waits for the first rows. Most texts are whole by then. */
const FIRST_MS = 16;
const MS_BETWEEN_DRAWINGS = 200;

function* wrapped(text: string, width: number, rows: string[]): Generator<void, void> {
  const stripper = new StreamingAnsiStripper();
  let rest = '';
  for (const piece of textPieces(text.trimEnd(), PIECE_CHARS)) {
    const lines = (rest + stripper.feed(piece.replace(/\r\n?/g, '\n')).replace(/\t/g, '  ')).split('\n');
    rest = lines.at(-1)!.length > LONG_LINE_CHARS ? '' : lines.pop()!;
    for (const [i, line] of lines.entries()) {
      for (const row of wrapAnsiLine(line, width)) rows.push(row);
      if (i % LINES_AT_ONCE === 0) yield;
    }
  }
  if (rest || rows.length === 0) rows.push(...wrapAnsiLine(rest, width));
}

interface LongRows {
  readonly width: number;
  readonly rows: string[];
  /** Nobody waits for the rest of them any more. */
  isLeft: boolean;
}

/** Kept, for scrolling asks for them with every step. */
const known = new WeakMap<object, LongRows>();

/**
 * The rows the text of `owner` takes, as far as they are there. While there will be more, `drawAgain` is called every now
 * and then; it says whether the text is still shown.
 */
export function longTextRows(owner: object, text: () => string, width: number, drawAgain: () => boolean): readonly string[] {
  const before = known.get(owner);
  if (before?.width === width && !before.isLeft) return before.rows;
  if (before) before.isLeft = true;
  const its: LongRows = { width, rows: [], isLeft: false };
  known.set(owner, its);
  const work = wrapped(text(), width, its.rows);
  const from = performance.now();
  while (performance.now() - from < FIRST_MS || its.rows.length === 0) if (work.next().done) return its.rows;
  void (async () => {
    const pace = new Pace();
    let drawnAt = performance.now();
    while (!work.next().done) {
      if (!pace.isDue()) continue;
      await pace.rest();
      if (performance.now() - drawnAt >= MS_BETWEEN_DRAWINGS) {
        its.isLeft ||= !drawAgain();
        drawnAt = performance.now();
      }
      if (its.isLeft) return;
    }
    drawAgain();
  })();
  return its.rows;
}

/** Another object with the same text has the same rows. */
export function keepRows(from: object, to: object): void {
  const its = known.get(from);
  if (its) known.set(to, its);
}
