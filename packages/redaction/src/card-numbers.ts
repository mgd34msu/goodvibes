import type { RedactionSpan } from './spans.ts';

/**
 * Finds card numbers: digits written as one number, either without a break or in the groups a card has them in
 * (`4-4-4-4`, `4-6-5`), and not whatever digits happen to stand next to each other (`1 2 3 4`, columns of a table).
 */

/** Groups of digits as they are printed on cards or put in by forms. */
const CARD_SHAPES: ReadonlySet<string> = new Set([
  '4,4,4,4', '4,4,4,4,1', '4,4,4,4,2', '4,4,4,4,3', '4,4,4,3', '4,4,4,2', '4,6,5', '4,6,4',
]);

/** Digits joined by a hyphen or a dot are one number however they are grouped, unless a group is as short as in a date. */
function isJoinedShape(lengths: readonly number[]): boolean {
  return lengths[0]! >= 4 && lengths.slice(1, -1).every((length) => length >= 3);
}

/** `usual`: in the groups of a card. `joined`: in others, but joined by `-` and the like and not by spaces. */
function cardShape(lengths: readonly number[], joined: boolean): 'usual' | 'joined' | undefined {
  let total = 0;
  for (const length of lengths) total += length;
  if (total < 13 || total > 19) return undefined;
  if (lengths.length === 1 || CARD_SHAPES.has(lengths.join(','))) return 'usual';
  return joined && isJoinedShape(lengths) ? 'joined' : undefined;
}

function luhnValid(digits: string): boolean {
  if (digits.length < 13 || digits.length > 19) return false;
  let sum = 0;
  let alt = false;
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    let n = digits.charCodeAt(i) - 48;
    if (n < 0 || n > 9) return false;
    if (alt) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    alt = !alt;
  }
  return sum % 10 === 0;
}

function matchesPaymentCardIin(digits: string): boolean {
  const len = digits.length;
  if (digits.startsWith('4') && (len === 13 || len === 16 || len === 19)) return true;
  if (len === 16) {
    const p2 = Number.parseInt(digits.slice(0, 2), 10);
    const p4 = Number.parseInt(digits.slice(0, 4), 10);
    if ((p2 >= 51 && p2 <= 55) || (p4 >= 2221 && p4 <= 2720)) return true;
  }
  if (len === 15 && (digits.startsWith('34') || digits.startsWith('37'))) return true;
  if ((len === 16 || len === 19) && (digits.startsWith('6011') || digits.startsWith('65') || /^64[4-9]/.test(digits))) return true;
  if (len >= 16 && len <= 19) {
    const p4 = Number.parseInt(digits.slice(0, 4), 10);
    if (p4 >= 3528 && p4 <= 3589) return true;
  }
  if (len >= 14 && len <= 16 && (/^30[0-5]/.test(digits) || digits.startsWith('36') || digits.startsWith('38'))) return true;
  if (len >= 16 && len <= 19 && digits.startsWith('62')) return true;
  return false;
}

function isDigit(code: number): boolean {
  return code >= 48 && code <= 57;
}

function digitsEnd(text: string, at: number): number {
  let end = at;
  while (end < text.length && isDigit(text.charCodeAt(end))) end += 1;
  return end;
}

interface Groups {
  readonly lengths: readonly number[];
  readonly ends: readonly number[];
  readonly digits: string;
  /** What stands between the first two groups. */
  readonly between: string;
}

const BREAK_RE = /(?:[^\S\r\n]?-[^\S\r\n]?|[^\S\r\n]{1,2}|[^\S\r\n]?\r?\n)(?=\d)/y;

/** The groups of digits that start at `start`, as long as they are set apart in one way. */
function readGroups(text: string, start: number, lineBound: boolean): Groups {
  const lengths: number[] = [];
  const ends: number[] = [];
  let digits = '';
  let first: string | undefined;
  let wrapped = false;
  let at = start;
  while (true) {
    const end = digitsEnd(text, at);
    lengths.push(end - at);
    ends.push(end);
    digits += text.slice(at, Math.min(end, at + 20));
    if (end >= text.length || digits.length >= 19) break;
    BREAK_RE.lastIndex = end;
    const between = BREAK_RE.exec(text)?.[0];
    if (between === undefined) break;
    at = end + between.length;
    if (between.endsWith('\n')) {
      // A sentence that is broken over two lines, but not numbers that stand below each other.
      if (lineBound || wrapped || !/[A-Za-z]/.test(text.slice(text.lastIndexOf('\n', start) + 1, start))) break;
      wrapped = true;
      continue;
    }
    if (first !== undefined && first.includes('-') !== between.includes('-')) break;
    first ??= between;
  }
  return { lengths, ends, digits, between: first ?? '' };
}

/** `0.4111...` and `4111....25` are numbers with a fraction. Tables of card numbers saved as numbers end in `.0`. */
function isFraction(text: string, start: number, end: number): boolean {
  if (text[start - 1] === '.' && isDigit(text.charCodeAt(start - 2))) return true;
  return text[end] === '.' && /^\.\d*[1-9]/.test(text.slice(end, end + 24));
}

/** Where the card number that starts at `start` ends, or -1 when there is none. */
function cardEnd(text: string, start: number, { lengths, ends, digits, between }: Groups): number {
  const joined = between.includes('-');
  for (let n = lengths.length; n > 0; n -= 1) {
    const number = digits.slice(0, lengths.slice(0, n).reduce((sum, length) => sum + length, 0));
    const shape = cardShape(lengths.slice(0, n), joined);
    if (!shape || !matchesPaymentCardIin(number) || !luhnValid(number)) continue;
    const end = ends[n - 1]!;
    if (n === 1 && isFraction(text, start, end)) continue;
    // In other groups than a card's it is one only on its own, and no part of a longer number.
    if (shape === 'joined' && (/\d-$/.test(text.slice(Math.max(0, start - 2), start)) || /^-\d/.test(text.slice(end, end + 2)))) continue;
    return end;
  }
  return -1;
}

const MOST_FOURS_AROUND = 2;

/** How many groups of four digits stand next to a place, set apart by `between`. */
function countFours(text: string, at: number, between: string, step: 1 | -1): number {
  let count = 0;
  let pos = at;
  while (count <= MOST_FOURS_AROUND) {
    if (step === 1) {
      const part = text.slice(pos, pos + between.length + 5);
      if (!part.startsWith(between) || !/^\d{4}(?!\d)/.test(part.slice(between.length))) break;
    } else {
      const from = pos - between.length - 4;
      if (from < 0 || text.slice(pos - between.length, pos) !== between || !/^\d{4}$/.test(text.slice(from, from + 4)) || isDigit(text.charCodeAt(from - 1))) break;
    }
    pos += step * (between.length + 4);
    count += 1;
  }
  return count;
}

/**
 * Whether four groups of four digits are part of a longer row of such groups, as in a table with years or prices.
 * An expiry date or a number in front may stand next to a card, and so may a further card.
 */
function isInRowOfFours(text: string, start: number, end: number, between: string, previousEnd: number): boolean {
  if (between === '' || end - start !== 16 + 3 * between.length) return false;
  const before = previousEnd === start - between.length ? 0 : countFours(text, start, between, -1);
  const next = end + between.length;
  const after = isDigit(text.charCodeAt(next)) && cardEnd(text, next, readGroups(text, next, true)) !== -1
    ? 0
    : countFours(text, end, between, 1);
  return before + after > MOST_FOURS_AROUND;
}

/** Whether it is the start of the digits is checked where it is found: a look back at every place makes this slow. */
const CARD_START_RE = /[2-6]\d{3}(?=\d{9}|\d{0,12}(?:[\s-]{1,3}\d))/g;

export function collectPaymentCardSpans(text: string, outSpans: RedactionSpan[]): void {
  CARD_START_RE.lastIndex = 0;
  let previousEnd = -1;
  let match: RegExpExecArray | null;
  while ((match = CARD_START_RE.exec(text)) !== null) {
    const start = match.index;
    if (isDigit(text.charCodeAt(start - 1))) {
      CARD_START_RE.lastIndex = digitsEnd(text, start);
      continue;
    }
    const groups = readGroups(text, start, false);
    const end = cardEnd(text, start, groups);
    if (end === -1 || isInRowOfFours(text, start, end, groups.between, previousEnd)) {
      CARD_START_RE.lastIndex = groups.ends[0]!;
      continue;
    }
    CARD_START_RE.lastIndex = end;
    if (isInId(text, start, end)) continue;
    previousEnd = end;
    outSpans.push({ start, end, replacement: '[REDACTED_CARD]', priority: 80 });
  }
}

const CANONICAL_ID_RE =
  /(?<![0-9a-fA-F])(?:[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}|[0-9a-f]{40}|[0-9A-F]{40}|[0-9a-f]{64}|[0-9A-F]{64}|[0-9a-f]{128}|[0-9A-F]{128})(?![0-9a-fA-F])/g;

const MAX_ID_CHARS = 128;

/** Whether digits that look like a card number stand in a UUID or a hex digest. */
function isInId(text: string, start: number, end: number): boolean {
  // An ID is longer than a card number.
  if (!/[0-9a-fA-F-]/.test(`${text[start - 1] ?? ''}${text[end] ?? ''}`)) return false;
  // One character more on both sides, so that an ID that is cut off there isn't taken for a whole one.
  const from = Math.max(0, end - MAX_ID_CHARS - 1);
  const around = text.slice(from, start + MAX_ID_CHARS + 1);
  for (const { 0: id, index } of around.matchAll(CANONICAL_ID_RE)) {
    const idStart = from + index;
    const idEnd = idStart + id.length;
    if (idStart > start || idEnd < end) continue;
    if ((index === 0 && from > 0) || (index + id.length === around.length && idEnd < text.length)) continue;
    // Only digits in one piece is no digest.
    return id.includes('-') || /[a-fA-F]/.test(id);
  }
  return false;
}
