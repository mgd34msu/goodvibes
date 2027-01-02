/**
 * ANSI-aware terminal display width, centering, truncation, and wrapping utilities.
 * Uses the unified fixed-point VT500 sanitizer so non-SGR CSI, DCS/PM/SOS/APC,
 * unterminated sequences, C1 controls, and bidi overrides are stripped rather than leaked.
 */

import { isSafeOsc8Sequence, isSafeSgrSequence, sanitizeStyledAnsi, stripAllAnsi } from './ansi-sanitize.ts';
import { areSignsSplit, signColumns } from './sign-columns.ts';

const SAFE_TOKEN_RE = /\x1b(?:\[[0-9;:]*m|\]8;[^\x00-\x1f;\x7f-\x9f\u202a-\u202e\u2066-\u2069]*;[^\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]*(?:\x07|\x1b\\))/g;
const OSC8_CLOSE_RE = /^\x1b\]8;[^;]*;(?:\x07|\x1b\\)$/;

/** One width of a tab for measuring, wrapping and drawing. */
export const TAB_WIDTH = 2;
const TAB_SPACES = ' '.repeat(TAB_WIDTH);

/** Replace literal `\t` characters with `TAB_WIDTH` spaces so width math and drawing agree. */
export function expandTabs(text: string): string {
  return text.includes('\t') ? text.replace(/\t/g, TAB_SPACES) : text;
}

export function stripAnsi(text: string): string {
  return stripAllAnsi(text);
}

const GRAPHEME_SEGMENTER = new Intl.Segmenter('en', { granularity: 'grapheme' });
const ASCII_PRINTABLE_RE = /^[\x20-\x7e]*$/;
const EMOJI_EXTENDED_PICTOGRAPHIC_RE = /^\p{Extended_Pictographic}$/u;
/** Those that are emojis without a mark, and those that are too new to be known here. */
const WIDE_EMOJI_RE = /^[\p{Emoji_Presentation}\p{Cn}]$/u;
const TEXT_SIGN_RE = /^\p{Emoji}$/u;
const SPACING_MARK_RE = /^\p{Mc}$/u;
const MARK_RE = /^[\p{Mn}\p{Me}]$/u;
const LETTER_RE = /^\p{L}/u;

/** Segment a plain string into extended grapheme clusters (preserving ZWJ emoji, skin tones, combining marks). */
export function segmentGraphemes(text: string): string[] {
  if (!text) return [];
  const out: string[] = [];
  for (const seg of GRAPHEME_SEGMENTER.segment(text)) {
    out.push(seg.segment);
  }
  return out;
}

/** Delete the trailing Unicode code point (never splitting a UTF-16 surrogate pair into a lone high surrogate). */
export function deleteLastCodePoint(text: string): string {
  if (text.length === 0) return text;
  const lo = text.charCodeAt(text.length - 1);
  if (text.length >= 2 && lo >= 0xdc00 && lo <= 0xdfff) {
    const hi = text.charCodeAt(text.length - 2);
    if (hi >= 0xd800 && hi <= 0xdbff) {
      return text.slice(0, -2);
    }
  }
  return text.slice(0, -1);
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
    || (cp >= 0x20d0 && cp <= 0x20ff)
    || (cp >= 0xfe00 && cp <= 0xfe0f)
    || (cp >= 0xfe20 && cp <= 0xfe2f)
    || (cp >= 0xe0100 && cp <= 0xe01ef)
  ) {
    return 0;
  }
  // Full-width, East Asian Wide, and Emoji_Presentation BMP/astral ranges
  if (
    cp === 0x3000 // Ideographic space
    || (cp >= 0x1100 && cp <= 0x115f)
    || (cp >= 0x231a && cp <= 0x231b) // ⌚⌛
    || (cp >= 0x2329 && cp <= 0x232a)
    || (cp >= 0x23e9 && cp <= 0x23ec) // ⏩..⏬
    || cp === 0x23f0 // ⏰
    || cp === 0x23f3 // ⏳
    || (cp >= 0x25fd && cp <= 0x25fe) // ◽◾
    || (cp >= 0x2614 && cp <= 0x2615) // ☔☕
    || (cp >= 0x2648 && cp <= 0x2653) // ♈..♓
    || cp === 0x267f // ♿
    || cp === 0x2693 // ⚓
    || cp === 0x26a1 // ⚡
    || (cp >= 0x26aa && cp <= 0x26ab) // ⚪⚫
    || (cp >= 0x26bd && cp <= 0x26be) // ⚽⚾
    || (cp >= 0x26c4 && cp <= 0x26c5) // ⛄⛅
    || cp === 0x26ce // ⛎
    || cp === 0x26d4 // ⛔
    || cp === 0x26ea // ⛪
    || (cp >= 0x26f2 && cp <= 0x26f3) // ⛲⛳
    || cp === 0x26f5 // ⛵
    || cp === 0x26fa // ⛺
    || cp === 0x26fd // ⛽
    || cp === 0x2705 // ✅
    || (cp >= 0x270a && cp <= 0x270b) // ✊✋
    || cp === 0x2728 // ✨
    || cp === 0x274c // ❌
    || cp === 0x274e // ❎
    || (cp >= 0x2753 && cp <= 0x2755) // ❓..❕
    || cp === 0x2757 // ❗
    || (cp >= 0x2795 && cp <= 0x2797) // ➕..➗
    || cp === 0x27b0 // ➰
    || cp === 0x27bf // ➿
    || (cp >= 0x2b1b && cp <= 0x2b1c) // ⬛⬜
    || cp === 0x2b50 // ⭐
    || cp === 0x2b55 // ⭕
    || (cp >= 0x2e80 && cp <= 0x303e)
    || (cp >= 0x3040 && cp <= 0xa4cf)
    || (cp >= 0xac00 && cp <= 0xd7a3)
    || (cp >= 0xf900 && cp <= 0xfaff)
    || (cp >= 0xfe10 && cp <= 0xfe19)
    || (cp >= 0xfe30 && cp <= 0xfe6f)
    || (cp >= 0xff01 && cp <= 0xff60) // Fullwidth Latin (ｇｏｏｄ ｖｉｂｅｓ)
    || (cp >= 0xffe0 && cp <= 0xffe6)
    || cp === 0x1f004 // 🀄
    || cp === 0x1f0cf // 🃏
    || cp === 0x1f18e // 🆎
    || (cp >= 0x1f191 && cp <= 0x1f19a) // 🆑..🆚
    || (cp >= 0x1f1e6 && cp <= 0x1f1ff) // Regional Indicators
    || (cp >= 0x1f201 && cp <= 0x1f251)
    || (cp >= 0x20000 && cp <= 0x3fffd)
  ) {
    return 2;
  }
  if (cp >= 0x1f300 && cp <= 0x1faff) {
    const sign = String.fromCodePoint(cp);
    if (WIDE_EMOJI_RE.test(sign)) return 2;
    return TEXT_SIGN_RE.test(sign) ? columnsOf(signColumns().textSign) : 1;
  }
  return hasMarks(cp) && MARK_RE.test(String.fromCodePoint(cp)) ? 0 : 1;
}

/** Where the letters are whose marks aren't in the ranges above, like those of Hindi, Thai, Hebrew and Arabic. */
const hasMarks = (cp: number): boolean => (cp >= 0x0483 && cp <= 0x1cff) || (cp >= 0xa66f && cp <= 0xabed) || (cp >= 0x10000 && cp <= 0x1e94a);

const isSkinTone = (cp: number): boolean => cp >= 0x1f3fb && cp <= 0x1f3ff;
const isFlagLetter = (cp: number): boolean => cp >= 0x1f1e6 && cp <= 0x1f1ff;
/** What a syllable of the Korean alphabet goes on with. */
const isJamoInSyllable = (cp: number): boolean => (cp >= 0x1160 && cp <= 0x11ff) || (cp >= 0xd7b0 && cp <= 0xd7ff);

/** Whether the terminal draws a character beside what the sign has begun with. */
function standsApart(char: string, before: number): boolean {
  const cp = char.codePointAt(0)!;
  const columns = signColumns();
  if (cp === 0x0e33 || cp === 0x0eb3) return columns.am > 1;
  if (isSkinTone(cp)) return columns.skinTone > 2;
  if (isFlagLetter(cp)) return columns.flag > 2;
  if (before === 0x200d && EMOJI_EXTENDED_PICTOGRAPHIC_RE.test(char)) return columns.joinedEmojis > 2;
  if (SPACING_MARK_RE.test(char)) return columns.vowelSign > 1;
  return columns.joinedLetters > 1 && LETTER_RE.test(char) && !isJamoInSyllable(cp);
}

/** The parts of a grapheme cluster that the terminal draws beside each other, each of them one or two columns wide. */
function partsOf(cluster: string): string[] {
  const parts: string[] = [];
  let part = '';
  let before = 0;
  for (const char of cluster) {
    if (part && standsApart(char, before)) {
      parts.push(part);
      part = '';
    }
    part += char;
    before = char.codePointAt(0)!;
  }
  parts.push(part);
  return parts;
}

/** Text as the cells of this terminal take it. A cursor and a selection go by `segmentGraphemes`. */
export function segmentCells(text: string): string[] {
  const clusters = segmentGraphemes(text);
  return areSignsSplit() ? clusters.flatMap((cluster) => cluster.length > 1 ? partsOf(cluster) : cluster) : clusters;
}

/** Return terminal display width of a single Unicode grapheme cluster. Above 2 only where the terminal draws its parts beside each other. */
export function graphemeDisplayWidth(cluster: string): number {
  if (!cluster) return 0;
  if (cluster.length === 1) {
    return charDisplayWidth(cluster.charCodeAt(0));
  }
  return areSignsSplit() ? partsOf(cluster).reduce((width, part) => width + partWidth(part), 0) : partWidth(cluster);
}

function partWidth(part: string): number {
  let firstCp: number | undefined;
  let isJoined = false;
  let hasVs16 = false;
  let hasKeycap = false;
  let hasSkinTone = false;
  for (let i = 0; i < part.length; ) {
    const cp = part.codePointAt(i)!;
    i += cp > 0xffff ? 2 : 1;
    if (firstCp === undefined) firstCp = cp;
    if (cp === 0x200d) isJoined ||= i < part.length;
    else if (cp === 0xfe0f) hasVs16 = true;
    else if (cp === 0x20e3) hasKeycap = true;
    else if (isSkinTone(cp)) hasSkinTone = true;
  }
  if (firstCp === undefined) return 0;
  if (firstCp === 0x09) return TAB_WIDTH;
  const firstWidth = charDisplayWidth(firstCp);
  if (firstWidth === 0) return 0;
  if (firstWidth >= 2) return 2;
  if (hasKeycap) {
    const isKey = (firstCp >= 0x30 && firstCp <= 0x39) || firstCp === 0x23 || firstCp === 0x2a;
    return isKey && hasVs16 ? columnsOf(signColumns().keycap) : firstWidth;
  }
  if ((isJoined || hasVs16 || hasSkinTone) && EMOJI_EXTENDED_PICTOGRAPHIC_RE.test(String.fromCodePoint(firstCp))) {
    return isJoined || hasSkinTone ? 2 : columnsOf(signColumns().markedEmoji);
  }
  return firstWidth;
}

const columnsOf = (answered: number): number => answered > 1 ? 2 : 1;

/** Return terminal display width of an ANSI-styled or plain string. */
export function getDisplayWidth(text: string): number {
  const plain = stripAnsi(text);
  if (ASCII_PRINTABLE_RE.test(plain)) return plain.length;
  let width = 0;
  for (const seg of GRAPHEME_SEGMENTER.segment(plain)) {
    width += graphemeDisplayWidth(seg.segment);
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
    const nextEsc = safeText.indexOf('\x1b', i);
    const chunkEnd = nextEsc === -1 ? safeText.length : nextEsc;
    const span = safeText.slice(i, chunkEnd);
    let stopped = false;
    for (const seg of GRAPHEME_SEGMENTER.segment(span)) {
      const cw = graphemeDisplayWidth(seg.segment);
      if (width + cw > budget) {
        stopped = true;
        break;
      }
      out += seg.segment;
      width += cw;
    }
    if (stopped) break;
    i = chunkEnd;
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
  /** What the wrap swallowed before this segment: the spaces between two words, `''` inside a word, `undefined` for the first segment. */
  readonly wrapJoin?: string | undefined;
}

interface ActiveSgrState {
  bold: boolean;
  dim: boolean;
  italic: boolean;
  underline: boolean;
  inverse: boolean;
  strike: boolean;
  fg: string | null;
  bg: string | null;
}

function createActiveSgrState(): ActiveSgrState {
  return {
    bold: false,
    dim: false,
    italic: false,
    underline: false,
    inverse: false,
    strike: false,
    fg: null,
    bg: null,
  };
}

function resetActiveSgrState(s: ActiveSgrState): void {
  s.bold = false;
  s.dim = false;
  s.italic = false;
  s.underline = false;
  s.inverse = false;
  s.strike = false;
  s.fg = null;
  s.bg = null;
}

function applySgrToState(s: ActiveSgrState, seq: string): void {
  // seq is a validated safe SGR like `\x1b[...m`
  const body = seq.slice(2, -1);
  if (body === '') {
    resetActiveSgrState(s);
    return;
  }
  const parts = body.split(';');
  for (let i = 0; i < parts.length; i += 1) {
    const token = parts[i] ?? '';
    if (token === '' || token === '0') {
      resetActiveSgrState(s);
      continue;
    }
    if (token.startsWith('38:') || token.startsWith('48:')) {
      if (token.startsWith('38:')) s.fg = token;
      else s.bg = token;
      continue;
    }
    const code = Number.parseInt(token, 10);
    if (Number.isNaN(code)) continue;
    if (code === 1) s.bold = true;
    else if (code === 2) s.dim = true;
    else if (code === 3) s.italic = true;
    else if (code === 4) s.underline = true;
    else if (code === 7) s.inverse = true;
    else if (code === 9) s.strike = true;
    else if (code === 21 || code === 22) { s.bold = false; s.dim = false; }
    else if (code === 23) s.italic = false;
    else if (code === 24) s.underline = false;
    else if (code === 27) s.inverse = false;
    else if (code === 29) s.strike = false;
    else if ((code >= 30 && code <= 37) || (code >= 90 && code <= 97)) s.fg = String(code);
    else if (code === 39) s.fg = null;
    else if ((code >= 40 && code <= 47) || (code >= 100 && code <= 107)) s.bg = String(code);
    else if (code === 49) s.bg = null;
    else if (code === 38 || code === 48) {
      const mode = parts[i + 1];
      if (mode === '5' && parts[i + 2] !== undefined) {
        const val = `${code};5;${parts[i + 2]}`;
        if (code === 38) s.fg = val;
        else s.bg = val;
        i += 2;
      } else if (mode === '2' && parts[i + 4] !== undefined) {
        const val = `${code};2;${parts[i + 2]};${parts[i + 3]};${parts[i + 4]}`;
        if (code === 38) s.fg = val;
        else s.bg = val;
        i += 4;
      }
    }
  }
}

function serializeActiveSgr(s: ActiveSgrState): string {
  const codes: string[] = [];
  if (s.bold) codes.push('1');
  if (s.dim) codes.push('2');
  if (s.italic) codes.push('3');
  if (s.underline) codes.push('4');
  if (s.inverse) codes.push('7');
  if (s.strike) codes.push('9');
  if (s.fg) codes.push(s.fg);
  if (s.bg) codes.push(s.bg);
  return codes.length > 0 ? `\x1b[${codes.join(';')}m` : '';
}

/** A place the row being filled can end: before a run of spaces, or beside a double-width character. */
interface WrapBreak {
  /** Length of the row's text before the break, and the styles active there. */
  readonly headLen: number;
  readonly headSgr: string;
  readonly headOsc8: string;
  /** The spaces the break swallows. */
  readonly join: string;
  /** Where the next row's text starts, its column in this row, and the styles active there. */
  readonly tailStart: number;
  readonly tailWidth: number;
  readonly tailSgr: string;
  readonly tailOsc8: string;
}

/**
 * Wrap a single (possibly ANSI-styled) line into display segments each <= `maxWidth` columns.
 * Rows end between words; only a word longer than a whole row is split inside.
 * Strips dangerous ANSI sequences first, preserves safe SGR (in O(1) state) & OSC 8 across
 * wrapped segments, segments full grapheme clusters (handling VS16/keycaps/ZWJ/flags cleanly),
 * and records the exact spaces each break swallowed in `wrapJoin` (`''` inside a word) so
 * SelectionManager copy reconstructs URLs, words, and code lines without corruption.
 * `hang` columns are left free on every row after the first, for the caller's indent.
 */
export function wrapAnsiLineDetailed(line: string, maxWidth: number, hang = 0): WrappedAnsiSegment[] {
  const safeLine = expandTabs(sanitizeStyledAnsi(line));
  const firstLimit = Math.max(4, maxWidth);
  if (getDisplayWidth(safeLine) <= firstLimit) return [{ text: safeLine }];
  const nextLimit = Math.max(4, firstLimit - hang);
  const rows: WrappedAnsiSegment[] = [];
  let widthLimit = firstLimit;
  let rowJoin: string | undefined;
  let cur = '';
  let curWidth = 0;
  // The spaces read since the last visible character, and where they began.
  let run: { headLen: number; headSgr: string; headOsc8: string; join: string } | null = null;
  let lastBreak: WrapBreak | null = null;
  let hasText = false;
  let prevWide = false;
  const sgrState = createActiveSgrState();
  let activeSgr = '';
  let activeOsc8 = '';
  const pushRow = (text: string, sgr: string, osc8: string, nextJoin: string): void => {
    rows.push({
      text: `${text}${osc8 ? '\x1b]8;;\x1b\\' : ''}${sgr ? '\x1b[0m' : ''}`,
      ...(rowJoin !== undefined ? { wrapJoin: rowJoin } : {}),
    });
    rowJoin = nextJoin;
    widthLimit = nextLimit;
  };
  const splitHere = (): void => {
    pushRow(cur, activeSgr, activeOsc8, '');
    cur = `${activeSgr}${activeOsc8}`;
    curWidth = 0;
    hasText = false;
    lastBreak = null;
    run = null;
  };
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
          applySgrToState(sgrState, seq);
          activeSgr = serializeActiveSgr(sgrState);
        }
        i += seq.length;
        continue;
      }
      i += 1;
      continue;
    }
    const nextEsc = safeLine.indexOf('\x1b', i);
    const chunkEnd = nextEsc === -1 ? safeLine.length : nextEsc;
    const span = safeLine.slice(i, chunkEnd);
    for (const seg of GRAPHEME_SEGMENTER.segment(span)) {
      const g = seg.segment;
      const cw = graphemeDisplayWidth(g);
      if (g === ' ') {
        // Spaces after a word may run past the edge: the break swallows them.
        if (!hasText && curWidth + 1 > widthLimit) splitHere();
        run ??= { headLen: cur.length, headSgr: activeSgr, headOsc8: activeOsc8, join: '' };
        run.join += g;
        cur += g;
        curWidth += 1;
        prevWide = false;
        continue;
      }
      if (cw > 0) {
        // A letter of Hindi or Thai can take two columns too, but its word stays whole.
        const isWide = cw > 1 && !(LETTER_RE.test(g) && charDisplayWidth(g.codePointAt(0)!) === 1);
        // A break inside the first row's own indent (a bullet, a quote bar) would leave the mark alone on its row.
        const pastIndent = rows.length > 0 || curWidth > hang;
        if (hasText && pastIndent && (run || isWide || prevWide)) {
          lastBreak = {
            headLen: run?.headLen ?? cur.length,
            headSgr: run?.headSgr ?? activeSgr,
            headOsc8: run?.headOsc8 ?? activeOsc8,
            join: run?.join ?? '',
            tailStart: cur.length,
            tailWidth: curWidth,
            tailSgr: activeSgr,
            tailOsc8: activeOsc8,
          };
        }
        run = null;
        if (curWidth + cw > widthLimit && curWidth > 0) {
          if (lastBreak) {
            const at: WrapBreak = lastBreak;
            pushRow(cur.slice(0, at.headLen), at.headSgr, at.headOsc8, at.join);
            cur = `${at.tailSgr}${at.tailOsc8}${cur.slice(at.tailStart)}`;
            curWidth -= at.tailWidth;
            lastBreak = null;
          }
          if (curWidth + cw > widthLimit && curWidth > 0) splitHere();
        }
        hasText = true;
        prevWide = isWide;
      }
      cur += g;
      curWidth += cw;
    }
    i = chunkEnd;
  }
  const trailing: { headLen: number } | null = run;
  if (trailing && hasText && curWidth > widthLimit) {
    cur = cur.slice(0, trailing.headLen);
  }
  if (cur.length > 0 || rows.length === 0) pushRow(cur, activeSgr, activeOsc8, '');
  return rows;
}

/**
 * Wrap a single (possibly ANSI-styled) line into display lines each <= `maxWidth` columns.
 * Preserves active safe SGR and OSC 8 sequences across wrapped segments.
 */
export function wrapAnsiLine(line: string, maxWidth: number): string[] {
  return wrapAnsiLineDetailed(line, maxWidth).map((s) => s.text);
}
