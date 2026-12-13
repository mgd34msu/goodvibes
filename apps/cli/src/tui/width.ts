/**
 * ANSI-aware terminal display width, centering, truncation, and wrapping utilities.
 * Uses the unified fixed-point VT500 sanitizer so non-SGR CSI, DCS/PM/SOS/APC,
 * unterminated sequences, C1 controls, and bidi overrides are stripped rather than leaked.
 */

import { isSafeOsc8Sequence, isSafeSgrSequence, sanitizeStyledAnsi, stripAllAnsi } from './ansi-sanitize.ts';

const SAFE_TOKEN_RE = /\x1b(?:\[[0-9;:]*m|\]8;[^\x00-\x1f;\x7f-\x9f\u202a-\u202e\u2066-\u2069]*;[^\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]*(?:\x07|\x1b\\))/g;
const OSC8_CLOSE_RE = /^\x1b\]8;[^;]*;(?:\x07|\x1b\\)$/;

/** Match `main@0793f5bee` `BODY_TAB_WIDTH` so width measurement, wrapping, and cell rendering agree on tabs. */
export const TAB_WIDTH = 2;
const TAB_SPACES = ' '.repeat(TAB_WIDTH);

/** Replace literal `\t` characters with `TAB_WIDTH` spaces so width math and drawing agree. */
export function expandTabs(text: string): string {
  return text.includes('\t') ? text.replace(/\t/g, TAB_SPACES) : text;
}

export function stripAnsi(text: string): string {
  return stripAllAnsi(text);
}

/** Return terminal display column width for a single Unicode code point (0, 1, or 2). */
export function charDisplayWidth(cp: number): number {
  if (cp === 0) return 0;
  if (cp === 0x09) return TAB_WIDTH;
  // Control characters
  if (cp < 0x20 || (cp >= 0x7f && cp < 0xa0)) return 0;
  // Combining diacritical marks & zero-width joiners/variation selectors
  if (
    (cp >= 0x0300 && cp <= 0x036f)
    || (cp >= 0x1ab0 && cp <= 0x1aff)
    || (cp >= 0x1dc0 && cp <= 0x1dff)
    || (cp >= 0x200b && cp <= 0x200f)
    || (cp >= 0x202a && cp <= 0x202e)
    || (cp >= 0x2060 && cp <= 0x206f)
    || (cp >= 0xfe00 && cp <= 0xfe0f)
    || (cp >= 0xfe20 && cp <= 0xfe2f)
  ) {
    return 0;
  }
  // Full-width & East Asian Wide ranges (including CJK, Hiragana/Katakana, fullwidth ASCII, emoji)
  if (
    cp === 0x3000 // Ideographic space
    || (cp >= 0x1100 && cp <= 0x115f)
    || (cp >= 0x2329 && cp <= 0x232a)
    || (cp >= 0x2e80 && cp <= 0x303e)
    || (cp >= 0x3040 && cp <= 0xa4cf)
    || (cp >= 0xac00 && cp <= 0xd7a3)
    || (cp >= 0xf900 && cp <= 0xfaff)
    || (cp >= 0xfe10 && cp <= 0xfe19)
    || (cp >= 0xfe30 && cp <= 0xfe6f)
    || (cp >= 0xff01 && cp <= 0xff60) // Fullwidth Latin (ｇｏｏｄ ｖｉｂｅｓ)
    || (cp >= 0xffe0 && cp <= 0xffe6)
    || (cp >= 0x1f300 && cp <= 0x1faff)
    || (cp >= 0x20000 && cp <= 0x3fffd)
  ) {
    return 2;
  }
  return 1;
}

/** Return terminal display width of an ANSI-styled or plain string. */
export function getDisplayWidth(text: string): number {
  const plain = stripAnsi(text);
  let width = 0;
  for (const ch of plain) {
    const cp = ch.codePointAt(0);
    if (cp !== undefined) width += charDisplayWidth(cp);
  }
  return width;
}

/** Truncate plain or ANSI-styled text to fit within `maxWidth` columns, appending `…` if truncated. */
export function truncateDisplay(text: string, maxWidth: number): string {
  if (maxWidth <= 0) return '';
  const safeText = expandTabs(sanitizeStyledAnsi(text));
  if (getDisplayWidth(safeText) <= maxWidth) return safeText;
  const budget = Math.max(0, maxWidth - 1);
  let out = '';
  let width = 0;
  let hasAnsi = false;
  let activeOsc8 = '';
  let i = 0;
  while (i < safeText.length) {
    if (safeText[i] === '\x1b') {
      SAFE_TOKEN_RE.lastIndex = i;
      const m = SAFE_TOKEN_RE.exec(safeText);
      if (m && m.index === i) {
        const seq = m[0];
        if (isSafeOsc8Sequence(seq)) {
          out += seq;
          const isClose = OSC8_CLOSE_RE.test(seq);
          activeOsc8 = isClose ? '' : seq;
        } else if (isSafeSgrSequence(seq)) {
          out += seq;
          hasAnsi = true;
        }
        i += seq.length;
        continue;
      }
      i += 1;
      continue;
    }
    const cp = safeText.codePointAt(i);
    if (cp === undefined) break;
    const ch = String.fromCodePoint(cp);
    const cw = charDisplayWidth(cp);
    if (width + cw > budget) break;
    out += ch;
    width += cw;
    i += ch.length;
  }
  return `${out}${activeOsc8 ? '\x1b]8;;\x1b\\' : ''}…${hasAnsi ? '\x1b[0m' : ''}`;
}

/** Pad or truncate an ANSI-styled line to an exact terminal column width. */
export function fitDisplayWidth(text: string, width: number): string {
  if (width <= 0) return '';
  const safeText = expandTabs(sanitizeStyledAnsi(text));
  const w = getDisplayWidth(safeText);
  if (w > width) {
    const truncated = truncateDisplay(safeText, width);
    const tw = getDisplayWidth(truncated);
    return tw < width ? `${truncated}${' '.repeat(width - tw)}` : truncated;
  }
  if (w < width) return `${safeText}${' '.repeat(width - w)}`;
  return safeText;
}

/** Center plain text inside `columns` columns (does not pad right). */
export function centerDisplay(text: string, columns: number): string {
  const w = getDisplayWidth(text);
  if (w >= columns) return text;
  const pad = Math.floor((columns - w) / 2);
  return `${' '.repeat(pad)}${text}`;
}

export interface WrappedAnsiSegment {
  readonly text: string;
  /** Separator consumed at wrap boundary (`' '` for word-wrap at space, `''` for hard break, `undefined` for first segment). */
  readonly wrapJoin?: '' | ' ' | undefined;
}

/**
 * Wrap a single (possibly ANSI-styled) line into display segments each <= `maxWidth` columns.
 * Strips dangerous ANSI sequences first, preserves safe SGR & OSC 8 across wrapped segments,
 * and records exact `wrapJoin` metadata (`''` for hard char breaks) so SelectionManager copy
 * reconstructs URLs, words, and code lines without corruption.
 */
export function wrapAnsiLineDetailed(line: string, maxWidth: number): WrappedAnsiSegment[] {
  const safeLine = expandTabs(sanitizeStyledAnsi(line));
  const widthLimit = Math.max(4, maxWidth);
  if (getDisplayWidth(safeLine) <= widthLimit) return [{ text: safeLine }];
  const rows: WrappedAnsiSegment[] = [];
  let cur = '';
  let curWidth = 0;
  let activeSgr = '';
  let activeOsc8 = '';
  let i = 0;
  while (i < safeLine.length) {
    if (safeLine[i] === '\x1b') {
      SAFE_TOKEN_RE.lastIndex = i;
      const m = SAFE_TOKEN_RE.exec(safeLine);
      if (m && m.index === i) {
        const seq = m[0];
        if (isSafeOsc8Sequence(seq)) {
          cur += seq;
          const isClose = OSC8_CLOSE_RE.test(seq);
          activeOsc8 = isClose ? '' : seq;
        } else if (isSafeSgrSequence(seq)) {
          cur += seq;
          if (seq === '\x1b[0m' || seq === '\x1b[m') {
            activeSgr = '';
          } else {
            activeSgr += seq;
          }
        }
        i += seq.length;
        continue;
      }
      i += 1;
      continue;
    }
    const cp = safeLine.codePointAt(i);
    if (cp === undefined) break;
    const ch = String.fromCodePoint(cp);
    const cw = charDisplayWidth(cp);
    if (curWidth + cw > widthLimit && curWidth > 0) {
      rows.push({
        text: `${cur}${activeOsc8 ? '\x1b]8;;\x1b\\' : ''}${activeSgr ? '\x1b[0m' : ''}`,
        ...(rows.length > 0 ? { wrapJoin: '' as const } : {}),
      });
      cur = `${activeSgr}${activeOsc8}${ch}`;
      curWidth = cw;
    } else {
      cur += ch;
      curWidth += cw;
    }
    i += ch.length;
  }
  if (cur.length > 0 || rows.length === 0) {
    rows.push({
      text: `${cur}${activeOsc8 ? '\x1b]8;;\x1b\\' : ''}${activeSgr ? '\x1b[0m' : ''}`,
      ...(rows.length > 0 ? { wrapJoin: '' as const } : {}),
    });
  }
  return rows;
}

/**
 * Wrap a single (possibly ANSI-styled) line into display lines each <= `maxWidth` columns.
 * Preserves active safe SGR and OSC 8 sequences across wrapped segments.
 */
export function wrapAnsiLine(line: string, maxWidth: number): string[] {
  return wrapAnsiLineDetailed(line, maxWidth).map((s) => s.text);
}
