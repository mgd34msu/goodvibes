import { digitRuns } from '@goodvibes/redaction';
import { safeDecodePercent } from './card-redaction.ts';
import { stripInvisibleFormatChars } from './money.ts';

/** The first digits card networks hand out, with the lengths their card numbers have. */
const CARD_PREFIXES: ReadonlyArray<{ readonly start: RegExp; readonly lengths: readonly number[] }> = [
  { start: /^4/, lengths: [13, 16, 18, 19] },
  { start: /^5[1-5]/, lengths: [16] },
  { start: /^2(?:22[1-9]|2[3-9]\d|[3-6]\d{2}|7[01]\d|720)/, lengths: [16] },
  { start: /^(?:50|5[6-8]|6)/, lengths: [12, 13, 14, 15, 16, 17, 18, 19] },
  { start: /^3[47]/, lengths: [15] },
  { start: /^(?:30[0-5]|309|36|38|39)/, lengths: [14, 15, 16, 17, 18, 19] },
  { start: /^35(?:2[89]|[3-8]\d)/, lengths: [16, 17, 18, 19] },
  { start: /^(?:220[0-5]|81|82|8600|9704|9792|9860)/, lengths: [16, 17, 18, 19] },
];

function passesCheckDigit(digits: string): boolean {
  let sum = 0;
  for (let i = 0; i < digits.length; i += 1) {
    const digit = digits.charCodeAt(digits.length - 1 - i) - 48;
    const weighted = i % 2 === 1 ? digit * 2 : digit;
    sum += weighted > 9 ? weighted - 9 : weighted;
  }
  return sum % 10 === 0;
}

function isCardNumber(digits: string): boolean {
  return CARD_PREFIXES.some((p) => p.lengths.includes(digits.length) && p.start.test(digits)) && passesCheckDigit(digits);
}

/** Where card numbers stand in the text, also when their digits are in groups. */
function* cardNumberSpans(text: string): Generator<{ readonly start: number; readonly end: number }> {
  let span: { start: number; end: number } | undefined;
  for (const groups of digitRuns(text)) {
    const all = groups.map(({ digits }) => digits).join('');
    if (all.length < 12) continue;
    let from = 0;
    for (let i = 0; i < groups.length; from += groups[i]!.digits.length, i += 1) {
      const { start } = groups[i]!;
      let to = from;
      for (let j = i; j < groups.length && to - from < 19; j += 1) {
        const group = groups[j]!;
        to += group.digits.length;
        if (to - from < 12 || to - from > 19 || !isCardNumber(all.slice(from, to))) continue;
        const end = group.start + group.digits.length;
        if (span && start <= span.end) {
          span.end = Math.max(span.end, end);
        } else {
          if (span) yield span;
          span = { start, end };
        }
      }
    }
  }
  if (span) yield span;
}

const hasCardSpan = (text: string): boolean => !cardNumberSpans(text).next().done;

const CODE_WORD = '(?<![a-z0-9])(?:cvv2?|cvc2?|csc|security[\\s_-]*code)(?![a-z])';
// Three or four digits on their own, together or one by one, that are not a price
const CODE_DIGITS = '(?<![\\d$€£¥₹₩]|\\d[.,])(?:\\d{3,4}|\\d(?:[\\s-]\\d){2,3})(?!\\d|[.,]\\d)';
const SECURITY_CODE_RES: readonly RegExp[] = [
  new RegExp(`(${CODE_WORD}[\\s\\S]{0,24}?)${CODE_DIGITS}`, 'gi'),
  new RegExp(`()${CODE_DIGITS}(?=\\s*[("'=:-]*\\s*(?:(?:is|was|as|for)\\s+)?(?:(?:the|my|your|a|card)\\s+)*${CODE_WORD})`, 'gi'),
  // "cid" names a card's code too, but in an address it is an ordinary name (?cid=7781)
  new RegExp(`((?=cid)(?<![a-z0-9])(?<![?&;#/][\\w.%-]{0,40})cid(?![a-z])[\\s:=("'#-]{0,3})${CODE_DIGITS}`, 'gi'),
];

function hasSecurityCode(text: string): boolean {
  return SECURITY_CODE_RES.some((re) => text.search(re) >= 0);
}

/** The text as it is, and as it reads without invisible characters and percent codes. */
function readings(text: string): string[] {
  const visible = stripInvisibleFormatChars(text);
  return [...new Set([text, visible, stripInvisibleFormatChars(safeDecodePercent(visible, 3))])];
}

/** True when the text has a card number in it: a number as card networks hand them out, with the right check digit. */
export function hasCardNumber(text: string): boolean {
  return readings(text).some(hasCardSpan);
}

/** What still has card data in it: the last of the readings that has. */
const readingWithCardData = (text: string): string | undefined => readings(text).findLast((t) => hasCardSpan(t) || hasSecurityCode(t));

/** True when the text has a card number in it, or a security code named as one. */
export function hasCardData(text: string): boolean {
  return readingWithCardData(text) !== undefined;
}

/** The text without card numbers and security codes: hasCardData is false for the result. */
export function hideCardData(text: string): string {
  let out = text;
  for (let found = readingWithCardData(out); found !== undefined; found = readingWithCardData(out)) {
    const parts: string[] = [];
    let kept = 0;
    for (const { start, end } of cardNumberSpans(found)) {
      parts.push(found.slice(kept, start), '[REDACTED_CARD]');
      kept = end;
    }
    out = `${parts.join('')}${found.slice(kept)}`;
    for (const re of SECURITY_CODE_RES) out = out.replace(re, '$1[REDACTED_CODE]');
  }
  return out;
}
