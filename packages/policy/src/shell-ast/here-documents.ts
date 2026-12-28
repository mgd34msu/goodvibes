/**
 * Where here-documents end. Every shell ends one at a line that is nothing but its delimiter. Within `$( )`, `<( )`, `>( )` and `${ }`
 * bash also ends one at a line that begins with the delimiter and has the closing bracket anywhere behind it, and goes on with the rest
 * of that line. Up to 5.1 the `)` had to stand right behind the delimiter. So it has to for ksh, which ends one there in a plain `( )` too.
 */
import type { ParenMemo } from './delimiter-memo.ts';

export interface PendingHeredoc {
  readonly delimiter: string;
  readonly stripTabs: boolean;
  readonly quoted: boolean;
  readonly targetTokenIndex: number;
}

/** A text while it is read by another rule than that of the whole line. */
export interface OtherReading {
  readonly rule: 'bash' | 'older bash' | 'ksh';
  /** For `$(cat <<EOF)` whose text ends within a line: the rest of the line with the bracket gets lost. In an array bash does that. */
  readonly losesRest: boolean;
  /** The text itself. Others that are read meanwhile are parts of it. */
  whole: string;
  /** Up to here nothing that stands behind can change how it is read. */
  settled: number;
}

let reading: OtherReading | undefined;

export const otherReading = (): OtherReading | undefined => reading;

export function readingAs<T>(as: OtherReading, run: () => T): T {
  const before = reading;
  reading = as;
  try {
    return run();
  } finally {
    reading = before;
  }
}

/** Bash reads this text as if `text` stood between `from` and `to`. `ends` are those it was found to have before that. */
export class ReadsAs extends Error {
  constructor(readonly input: string, readonly ends: ReadonlySet<number>, readonly from: number, readonly to: number, readonly text: string) {
    super('Reads as another text.');
  }
}

/**
 * For an array that opens at `open` and has something at `at` that can't stand in it, such as a `;`. Bash says so, leaves the line there
 * and goes on with the next one. What stands there would be a part of the array otherwise.
 */
export function leaveArray(input: string, open: number, at: number, memo: ParenMemo): void {
  const newline = input.indexOf('\n', at);
  if (newline < 0) return;
  if (!reading) memo.endsOtherwise = 'in bash';
  else if (reading.rule === 'bash' && input === reading.whole) throw new ReadsAs(input, memo.ends, open, newline, '()');
}

/** The line at `start`, as it is compared with the delimiter. Without quotes around that, a `\` at the end of a line joins the next one to it. */
function lineAt(input: string, start: number, isQuoted: boolean): { readonly text: string; readonly next: number } {
  let text = '';
  for (let at = start; ;) {
    const newline = input.indexOf('\n', at);
    const end = newline < 0 ? input.length : newline;
    let escapes = 0;
    if (!isQuoted && newline >= 0) while (end - escapes > at && input[end - escapes - 1] === '\\') escapes += 1;
    if (escapes % 2 === 0) return { text: text + input.slice(at, end), next: newline < 0 ? end : end + 1 };
    text += input.slice(at, end - 1);
    at = end + 1;
  }
}

/** Where the character number `count` of such a line stands. */
function placeInLine(input: string, start: number, count: number, isQuoted: boolean): number {
  let at = start;
  for (let left = count; left > 0;) {
    if (!isQuoted && input.startsWith('\\\n', at)) at += 2;
    else {
      at += 1;
      left -= 1;
    }
  }
  return at;
}

export interface HeredocEnd {
  /** Where the line with the end starts, or the end of the input when there is none. */
  readonly line: number;
  /** Behind the delimiter, when more stands on its line. */
  readonly within?: number | undefined;
  readonly next: number;
  readonly isMissing: boolean;
}

/** All lines of a text, once so many here-documents are looked for in it that reading it line by line each time would take too long. */
export interface HeredocLines {
  /** Where each line starts that has these words, in their order. */
  readonly places: ReadonlyMap<string, readonly number[]>;
  /** Those with a closing bracket in them, sorted: what begins alike stands side by side. */
  readonly closing: readonly string[];
}

function linesOf(input: string, { stripTabs, quoted }: PendingHeredoc, memo: ParenMemo): HeredocLines {
  const kind = `${Number(stripTabs)}${Number(quoted)}`;
  const known = memo.heredocLines.get(kind);
  if (known) return known;
  const places = new Map<string, number[]>();
  for (let at = 0; at < input.length;) {
    const line = lineAt(input, at, quoted);
    const text = stripTabs ? line.text.replace(/^\t+/, '') : line.text;
    const same = places.get(text);
    if (same) same.push(at);
    else places.set(text, [at]);
    at = line.next;
  }
  const lines = { places, closing: [...places.keys()].filter((text) => /[)}]/.test(text)).sort() };
  memo.heredocLines.set(kind, lines);
  return lines;
}

/** The number of the first one in a sorted list that isn't before `wanted`. */
function firstFrom<T extends string | number>(sorted: readonly T[], wanted: T): number {
  let low = 0;
  for (let high = sorted.length; low < high;) {
    const middle = (low + high) >> 1;
    if (sorted[middle]! < wanted) low = middle + 1;
    else high = middle;
  }
  return low;
}

/** Whether more than the delimiter at the start of such a line matters: another shell ends it there, and that isn't known of the text yet. */
function endsWithin(text: string, { delimiter }: PendingHeredoc, memo: ParenMemo, closer: ')' | '}' | undefined): boolean {
  if (text.length === delimiter.length || !text.startsWith(delimiter)) return false;
  const isForBash = closer !== undefined && text.includes(closer, delimiter.length);
  const isBefore = text[delimiter.length] === ')' && closer !== '}';
  if (reading) return reading.rule === 'bash' ? isForBash : isBefore;
  return closer === undefined ? isBefore && !memo.endsOtherwise : isForBash && memo.endsOtherwise !== 'in bash';
}

/** The next line from `start` on that matters to such a here-document, or the end of the input. */
function nextLineFor(input: string, start: number, pending: PendingHeredoc, memo: ParenMemo, closer: ')' | '}' | undefined): number {
  const { places, closing } = linesOf(input, pending, memo);
  const from = (text: string): number => {
    const all = places.get(text) ?? [];
    return all[firstFrom(all, start)] ?? input.length;
  };
  let first = from(pending.delimiter);
  for (let i = firstFrom(closing, pending.delimiter); closing[i]?.startsWith(pending.delimiter); i += 1) {
    if (endsWithin(closing[i]!, pending, memo, closer)) first = Math.min(first, from(closing[i]!));
  }
  return first;
}

/**
 * Where such a here-document ends that starts at `start`. From a line on the way to an end that was found before it is that one: of
 * thousands without an end none is looked for again.
 */
function findEnd(input: string, start: number, pending: PendingHeredoc, memo: ParenMemo, closer: ')' | '}' | undefined): HeredocEnd {
  // For ksh within plain brackets it also depends on what was found out since.
  if (reading && reading.rule !== 'bash' && closer === undefined) return searchEnd(input, start, pending, memo, closer);
  const kind = `${closer ?? ''}${Number(pending.stripTabs)}${Number(pending.quoted)}${pending.delimiter}`;
  const last = memo.heredocEnds.get(kind);
  if (last && start >= last.from && start <= last.end.line && (start === last.from || isAtLine(input, start, pending.quoted))) return last.end;
  const end = searchEnd(input, start, pending, memo, closer);
  memo.heredocEnds.set(kind, { from: start, end });
  return end;
}

const isAtLine = (input: string, at: number, isQuoted: boolean): boolean => input[at - 1] === '\n' && (isQuoted || input[at - 2] !== '\\');

function searchEnd(input: string, start: number, pending: PendingHeredoc, memo: ParenMemo, closer: ')' | '}' | undefined): HeredocEnd {
  const { delimiter, stripTabs, quoted } = pending;
  for (let at = start; at < input.length;) {
    if (memo.heredocSteps > input.length && isAtLine(input, at, quoted)) {
      at = nextLineFor(input, at, pending, memo, closer);
      if (at === input.length) break;
    }
    const line = lineAt(input, at, quoted);
    memo.heredocSteps += line.next - at;
    const text = stripTabs ? line.text.replace(/^\t+/, '') : line.text;
    if (text === delimiter) return { line: at, next: line.next, isMissing: false };
    if (endsWithin(text, pending, memo, closer)) {
      if (!reading) memo.endsOtherwise = closer ? 'in bash' : 'in ksh';
      else {
        const within = placeInLine(input, at, line.text.length - text.length + delimiter.length, quoted);
        // Which brackets the lines of a text stand in was found out before they are read one by one.
        if (closer !== undefined || memo.ends.has(within)) return { line: at, within, next: line.next, isMissing: false };
      }
    }
    at = line.next;
  }
  return { line: input.length, next: input.length, isMissing: true };
}

const withNewline = (text: string): string => (text === '' || text.endsWith('\n') ? text : `${text}\n`);

/** The here-documents from `start` on with each end on a line of its own, and what is left of those lines. Bash comes to that from the last to the first. */
function writtenOut(input: string, start: number, pending: readonly PendingHeredoc[], memo: ParenMemo, closer: ')' | '}'): { readonly texts: string; readonly left: string; readonly next: number } {
  let texts = '';
  let left = '';
  let next = start;
  for (const each of pending) {
    const end = findEnd(input, next, each, memo, closer);
    texts += withNewline(input.slice(next, end.within ?? end.next));
    if (end.isMissing) texts += `${each.delimiter}\n`;
    if (end.within !== undefined) left = withNewline(input.slice(end.within, end.next)) + left;
    next = end.next;
  }
  return { texts, left, next };
}

/**
 * The here-documents whose text starts at `startIndex`, right behind a newline. `bodies` and `starts` go with `pending`. `closer` is the
 * bracket that closes what the text stands in, when that is known.
 */
export function consumePendingHeredocs(
  input: string,
  startIndex: number,
  pending: readonly PendingHeredoc[],
  memo: ParenMemo,
  closer?: ')' | '}',
): { readonly nextIndex: number; readonly bodies: readonly string[]; readonly starts: readonly number[]; readonly unterminated: boolean } {
  const bodies: string[] = [];
  const starts: number[] = [];
  let unterminated = false;
  let i = startIndex;
  for (const [n, each] of pending.entries()) {
    const end = findEnd(input, i, each, memo, closer);
    if (reading?.rule === 'bash' && closer && end.within !== undefined && n < pending.length - 1 && input === reading.whole) {
      const all = writtenOut(input, startIndex, pending, memo, closer);
      throw new ReadsAs(input, memo.ends, startIndex, all.next, all.texts + all.left);
    }
    if (end.within !== undefined) memo.ends.add(end.within);
    starts.push(i);
    bodies.push(input.slice(i, end.line));
    unterminated ||= end.isMissing;
    i = end.within ?? end.next;
  }
  return { nextIndex: i, bodies, starts, unterminated };
}

/** For `$(cat <<EOF)`, where the text of the here-document would only come behind the bracket at `close`. Other shells take it for empty, bash takes it from there. */
export function consumeBehindClose(input: string, close: number, pending: readonly PendingHeredoc[], memo: ParenMemo, closer: ')' | '}'): void {
  if (pending.length === 0) return;
  const newline = input.indexOf('\n', close);
  if (newline < 0) return;
  if (!reading) memo.endsOtherwise = 'in bash';
  else if (reading.rule === 'bash' && input === reading.whole) {
    const all = writtenOut(input, newline + 1, pending, memo, closer);
    const rest = all.left && reading.losesRest ? '' : input.slice(close + 1, newline + 1);
    throw new ReadsAs(input, memo.ends, close, all.next, `\n${all.texts}${closer}${all.left}${rest}`);
  }
}
