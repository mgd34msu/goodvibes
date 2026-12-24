import { safeDecodePercent } from './card-redaction.ts';
import { stripInvisibleFormatChars } from './money.ts';

const SEPARATOR = '(?:%(?:25)?(?:20|2[dDbBfFcCeE]|5[fF]|7[cC])|[\\s\\u00A0.\\-\\u2010-\\u2015\\u2212_+/|,\\u00AD\\u200B-\\u200F\\u202A-\\u202E\\u2060-\\u206F\\uFEFF\\p{Cf}])';
const DIGIT_RUN_RE = new RegExp(`\\d+(?:${SEPARATOR}{1,3}\\d+)*`, 'giu');
const RUN_PART_RE = new RegExp(`${SEPARATOR}{1,3}|\\d+`, 'giu');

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
function cardNumberSpans(text: string): Array<{ readonly start: number; readonly end: number }> {
  const spans: Array<{ start: number; end: number }> = [];
  for (const run of text.matchAll(DIGIT_RUN_RE)) {
    if (run[0].length < 12) continue;
    const parts = [...run[0].matchAll(RUN_PART_RE)].filter((p) => /^\d/.test(p[0]));
    for (let i = 0; i < parts.length; i += 1) {
      let digits = '';
      for (let j = i; j < parts.length && digits.length < 19; j += 1) {
        const part = parts[j]!;
        digits += part[0];
        if (!isCardNumber(digits)) continue;
        const start = run.index + parts[i]!.index;
        const end = run.index + part.index + part[0].length;
        const last = spans.at(-1);
        if (last && start <= last.end) last.end = Math.max(last.end, end);
        else spans.push({ start, end });
      }
    }
  }
  return spans;
}

const CODE_WORD = '(?<![a-z0-9])(?:cvv2?|cvc2?|csc|security[\\s_-]*code)(?![a-z])';
// Three or four digits on their own, together or one by one, that are not a price
const CODE_DIGITS = '(?<![\\d$€£¥₹₩]|\\d[.,])(?:\\d{3,4}|\\d(?:[\\s-]\\d){2,3})(?!\\d|[.,]\\d)';
const SECURITY_CODE_RES: readonly RegExp[] = [
  new RegExp(`(${CODE_WORD}[\\s\\S]{0,24}?)${CODE_DIGITS}`, 'gi'),
  new RegExp(`()${CODE_DIGITS}(?=\\s*[("'=:-]*\\s*(?:(?:is|was|as|for)\\s+)?(?:(?:the|my|your|a|card)\\s+)*${CODE_WORD})`, 'gi'),
  // "cid" names a card's code too, but in an address it is an ordinary name (?cid=7781)
  new RegExp(`((?<![?&;#/][\\w.%-]{0,40})(?<![a-z0-9])cid(?![a-z])[\\s:=("'#-]{0,3})${CODE_DIGITS}`, 'gi'),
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
  return readings(text).some((t) => cardNumberSpans(t).length > 0);
}

/** True when the text has a card number in it, or a security code named as one. */
export function hasCardData(text: string): boolean {
  return readings(text).some((t) => cardNumberSpans(t).length > 0 || hasSecurityCode(t));
}

/** The text without card numbers and security codes: hasCardData is false for the result. */
export function hideCardData(text: string): string {
  let out = text;
  while (hasCardData(out)) {
    out = readings(out).findLast((t) => cardNumberSpans(t).length > 0 || hasSecurityCode(t)) ?? '';
    for (const span of cardNumberSpans(out).reverse()) out = `${out.slice(0, span.start)}[REDACTED_CARD]${out.slice(span.end)}`;
    for (const re of SECURITY_CODE_RES) out = out.replace(re, '$1[REDACTED_CODE]');
  }
  return out;
}
