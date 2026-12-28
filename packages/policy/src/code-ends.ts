/**
 * Where the texts in quotes and the brackets of code end, for each place found once. Calls stand in calls, and a search from
 * each of them would go through the rest of the code again and again.
 */

export interface CodeEnds {
  readonly code: string;
  /** Behind the text in quotes that begins at a place, or 0 where none begins or it never ends. */
  readonly textEnds: Int32Array;
  /** The first bracket of a kind, from a place on, that closes one from before that place, or -1. */
  readonly closes: { readonly '(': Int32Array; readonly '[': Int32Array; readonly '{': Int32Array };
}

/** A part of the code: from `start` to before `end`. */
export interface Span {
  readonly start: number;
  readonly end: number;
}

const QUOTES = ["'", '"', '`'] as const;
const BRACKETS = [['(', ')'], ['[', ']'], ['{', '}']] as const;

export function findCodeEnds(code: string): CodeEnds {
  const { length } = code;
  const textEnds = new Int32Array(length + 1);
  const closes = { '(': new Int32Array(length + 2).fill(-1), '[': new Int32Array(length + 2).fill(-1), '{': new Int32Array(length + 2).fill(-1) };
  // Where a text ends that is read from here on, for each kind of quote and, for the first two, three of them in a row:
  // it is the same as one place further on, or two after a backslash.
  const ends = Array.from({ length: 5 }, () => [-1, -1, -1, -1]);
  for (let at = length - 1; at >= 0; at -= 1) {
    const ch = code[at]!;
    const isThree = (ch === "'" || ch === '"') && code[at + 1] === ch && code[at + 2] === ch;
    let next = at + 1;
    const kind = QUOTES.findIndex((quote) => quote === ch);
    if (kind >= 0) {
      const end = isThree ? ends[kind + 3]![(at + 3) & 3]! : ends[kind]![(at + 1) & 3]!;
      if (end >= 0) {
        next = end + (isThree ? 3 : 1);
        textEnds[at] = next;
      }
    }
    for (const [open, close] of BRACKETS) {
      const places = closes[open];
      if (ch === close) {
        places[at] = at;
      } else if (ch === open) {
        const closed = places[at + 1]!;
        places[at] = closed < 0 ? -1 : places[closed + 1]!;
      } else {
        places[at] = places[next]!;
      }
    }
    const from = ch === '\\' && at + 1 < length ? at + 2 : at + 1;
    for (let i = 0; i < ends.length; i += 1) {
      const isEnd = i < 3 ? i === kind : isThree && i - 3 === kind;
      ends[i]![at & 3] = isEnd ? at : ends[i]![from & 3]!;
    }
  }
  return { code, textEnds, closes };
}

export const closingBracket = ({ code, closes }: CodeEnds, open: number): number =>
  closes[code[open] as '(' | '[' | '{'][open + 1]!;

export function trimmed({ code }: CodeEnds, { start, end }: Span): Span {
  let from = start;
  let to = end;
  while (from < to && /\s/.test(code[from]!)) from += 1;
  while (to > from && /\s/.test(code[to - 1]!)) to -= 1;
  return { start: from, end: to };
}

/** The parts of an argument list or a list between its commas. What stands in brackets isn't gone through. */
export function argumentsIn(ends: CodeEnds, { start, end }: Span): readonly Span[] {
  const { code, textEnds } = ends;
  const parts: Span[] = [];
  let from = start;
  let at = start;
  while (at < end) {
    const ch = code[at]!;
    const textEnd = textEnds[at]!;
    if (textEnd > 0 && textEnd <= end) {
      at = textEnd;
    } else if (ch === '(' || ch === '[' || ch === '{') {
      const close = closingBracket(ends, at);
      at = close < 0 || close >= end ? end : close + 1;
    } else {
      if (ch === ',') {
        parts.push(trimmed(ends, { start: from, end: at }));
        from = at + 1;
      }
      at += 1;
    }
  }
  const last = trimmed(ends, { start: from, end });
  return last.start < last.end ? [...parts, last] : parts;
}
