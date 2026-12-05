/**
 * Dual inline / accessible terminal renderer, IME Focusable contract,
 * hardware cursor placement, and blocked program-status escape sanitizer.
 *
 * Keeps GoodVibes' default fullscreen alt-screen compositor and full-screen
 * modals unchanged while providing a first-class main-screen inline mode
 * (`--inline`) and linear screen-reader mode (`--accessible`).
 */

import { getDisplayWidth } from '@goodvibes/engine/platform/platform/utils/terminal-width';
import { allowTerminalWrite } from '../terminal-write.js';

/** Zero-width APC marker placed where an interactive widget wants the hardware IME cursor. */
export const CURSOR_MARKER = '\x1b_pi:c\x07';

/** Synchronized output markers (DEC private mode 2026) to prevent flicker on inline redraws. */
export const SYNC_START = '\x1b[?2026h';
export const SYNC_END = '\x1b[?2026l';

export interface HardwareCursorPosition {
  /** 0-based column index. */
  readonly x: number;
  /** 0-based row index. */
  readonly y: number;
}

/** Component contract for IME-aware hardware cursor tracking. */
export interface Focusable {
  focused: boolean;
  getCursorPosition?(): HardwareCursorPosition | null;
}

/** Type guard for {@link Focusable}. */
export function isFocusable(value: unknown): value is Focusable {
  return typeof value === 'object' && value !== null && 'focused' in value && typeof (value as { focused: unknown }).focused === 'boolean';
}

/**
 * Strip blocked terminal program-status / hijack sequences from untrusted or
 * tool-supplied terminal output before writing to stdout.
 *
 * Blocks:
 * - OSC 0, 1, 2 (window/icon title hijack)
 * - OSC 9, 777 (desktop notification / ConEmu progress spoofing)
 * - OSC 52 (clipboard read/write hijack)
 * - DCS / APC / PM / SOS control strings (except explicit {@link CURSOR_MARKER} when preserved)
 *
 * Preserves normal text, SGR color escapes (`\x1b[...m`), and OSC 8 hyperlinks.
 */
// VT500 Escape-state ignored/executed bytes that remain in Escape state (0x00–0x17 including BEL \x07, 0x19, 0x1c–0x1f, and DEL \x7f).
const VT500_ESC_IGN = '[\\x00-\\x17\\x19\\x1c-\\x1f\\x7f]*';
// Single-class unions (zero overlapping quantifiers -> strictly O(n), no ReDoS):
// - CSI parameter (0x30-0x3f) + intermediate (0x20-0x2f) + VT500 ignored bytes
const VT500_CSI_BODY = '[\\x00-\\x17\\x19\\x1c-\\x3f\\x7f]*';
// - nF ESC intermediate (0x20-0x2f) + VT500 ignored bytes
const VT500_NF_BODY = '[\\x00-\\x17\\x19\\x1c-\\x2f\\x7f]*';
// Blocked 7-bit (\x1b[_^XP]) and 8-bit C1 (DCS/SOS/PM/APC) control strings, run first so nested APC/DCS inside an OSC prefix is stripped before outer OSC evaluation.
const BLOCKED_CTRL_STRING_RE = new RegExp(
  `(?:\\x1b${VT500_ESC_IGN}[_^XP]|[\\x90\\x98\\x9e\\x9f])(?:[^\\x07\\x1b\\x9c]|\\x1b(?!${VT500_ESC_IGN}\\\\))*(?:\\x07|\\x1b${VT500_ESC_IGN}\\\\|\\x9c|$)`,
  'g',
);
// Unified VT500 escape & C1 matcher:
// 1. Control strings (DCS/SOS/PM/APC, 7-bit or C1)
// 2. OSC (7-bit or C1, terminated or unterminated)
// 3. CSI (7-bit or C1, terminated or unterminated, with VT500 C0/DEL tolerance)
// 4. nF / 2-byte / dangling ESC (optional final byte [0-~]? catches every remaining \x1b in O(n))
// 5. Bare C1 controls (0x80-0x9f)
// 6. Bare C0 controls (except \t and \n) and DEL (0x7f); placed after OSC so \x07 terminating an allowed OSC 8 stays intact
const UNIFIED_TERMINAL_ESCAPE_RE = new RegExp(
  `(?:\\x1b${VT500_ESC_IGN}[_^XP]|[\\x90\\x98\\x9e\\x9f])(?:[^\\x07\\x1b\\x9c]|\\x1b(?!${VT500_ESC_IGN}\\\\))*(?:\\x07|\\x1b${VT500_ESC_IGN}\\\\|\\x9c|$)`
  + `|(?:\\x1b${VT500_ESC_IGN}\\]|\\x9d)(?:[^\\x07\\x1b\\x9c]|\\x1b(?!${VT500_ESC_IGN}\\\\))*(?:\\x07|\\x1b${VT500_ESC_IGN}\\\\|\\x9c|$)`
  + `|(?:\\x1b${VT500_ESC_IGN}\\[|\\x9b)${VT500_CSI_BODY}(?:[@-~]|$)`
  + `|\\x1b${VT500_NF_BODY}[0-~]?`
  + `|[\\x80-\\x9f]`
  + `|[\\x00-\\x08\\x0b-\\x1a\\x1c-\\x1f\\x7f]`,
  'g',
);
// Strict allowlist for styled terminal output: SGR color/attribute sequences and well-formed terminated OSC 8 hyperlinks (excluding ALL C0, DEL, and C1 0x80-0x9f bytes).
const SAFE_SGR_RE = /^\x1b\[[0-9;:]*m$/;
const SAFE_OSC8_RE = /^\x1b\]8;[^\x00-\x1f;\x7f-\x9f]*;[^\x00-\x1f\x7f-\x9f]*(?:\x07|\x1b\\)$/;

function isAllowedStyledEscape(matched: string): boolean {
  return SAFE_SGR_RE.test(matched) || SAFE_OSC8_RE.test(matched);
}

function stripRegexWithOffsets(
  text: string,
  pattern: RegExp,
  offsets: number[],
  allowMatch?: (matched: string) => boolean,
): { readonly text: string; readonly offsets: number[] } {
  pattern.lastIndex = 0;
  let out = '';
  let lastIndex = 0;
  let nextOffsets = offsets;
  let match: RegExpExecArray | null;
  const removedSpans: Array<{ readonly start: number; readonly end: number }> = [];
  const preservedSpans: Array<{ readonly start: number; readonly end: number }> = [];
  while ((match = pattern.exec(text)) !== null) {
    const matched = match[0];
    const start = match.index;
    const end = start + matched.length;
    if (end === start) {
      pattern.lastIndex += 1;
      continue;
    }
    if (allowMatch && allowMatch(matched)) {
      preservedSpans.push({ start, end });
      continue;
    }
    removedSpans.push({ start, end });
    out += text.slice(lastIndex, start);
    lastIndex = end;
  }
  const nextText = removedSpans.length === 0 ? text : out + text.slice(lastIndex);
  if (nextOffsets.length > 0 && (removedSpans.length > 0 || preservedSpans.length > 0)) {
    // Two-pointer monotonic sweep in O(|offsets| + |spans|).
    const updated: number[] = [];
    let pIdx = 0;
    let rIdx = 0;
    let removedShift = 0;
    for (const pos of nextOffsets) {
      while (pIdx < preservedSpans.length && preservedSpans[pIdx]!.end <= pos) {
        pIdx += 1;
      }
      if (pIdx < preservedSpans.length && pos > preservedSpans[pIdx]!.start && pos < preservedSpans[pIdx]!.end) {
        continue;
      }
      while (rIdx < removedSpans.length && removedSpans[rIdx]!.end <= pos) {
        removedShift += removedSpans[rIdx]!.end - removedSpans[rIdx]!.start;
        rIdx += 1;
      }
      if (rIdx < removedSpans.length && pos > removedSpans[rIdx]!.start && pos < removedSpans[rIdx]!.end) {
        continue;
      }
      updated.push(pos - removedShift);
    }
    nextOffsets = updated;
  }
  return { text: nextText, offsets: nextOffsets };
}

function sanitizeTerminalSegment(
  segment: string,
  initialOffsets: number[] = [],
  allowStyling = true,
): { readonly text: string; readonly offsets: number[] } {
  let text = segment;
  let offsets = initialOffsets;
  // Iterate to a fixed point so nested sequences (e.g. \x1b]\x1b_x\x0752;...)
  // cannot reconstruct a blocked escape sequence after a single pass.
  const allowFn = allowStyling ? isAllowedStyledEscape : undefined;
  let previous: string;
  do {
    previous = text;
    ({ text, offsets } = stripRegexWithOffsets(text, BLOCKED_CTRL_STRING_RE, offsets));
    ({ text, offsets } = stripRegexWithOffsets(text, UNIFIED_TERMINAL_ESCAPE_RE, offsets, allowFn));
  } while (text !== previous);
  return { text, offsets };
}

/**
 * Strip all terminal escape sequences (OSC including OSC 8, CSI including SGR,
 * DCS/APC/PM/SOS, 2-byte/nF ESC, and bare C1 bytes) to a fixed point so plain-text
 * surfaces (screen-reader mode, plugin modals) never emit escape sequences.
 */
export function sanitizeTerminalPlainText(input: string): string {
  return sanitizeTerminalSegment(stripCursorMarker(input), [], false).text;
}

export function sanitizeTerminalOutput(input: string, options: { readonly preserveCursorMarker?: boolean | undefined } = {}): string {
  if (options.preserveCursorMarker === true && input.includes(CURSOR_MARKER)) {
    // Strip CURSOR_MARKER while recording its character offsets, sanitize the
    // concatenated marker-free string (so a marker spliced inside \x1b]52;...
    // cannot smuggle a blocked sequence across stripCursorMarker), drop any
    // marker embedded inside a removed blocked sequence, and re-insert survivors.
    const parts = input.split(CURSOR_MARKER);
    const offsets: number[] = [];
    let cursorPos = 0;
    for (let i = 0; i < parts.length - 1; i++) {
      cursorPos += parts[i]!.length;
      offsets.push(cursorPos);
    }
    const sanitized = sanitizeTerminalSegment(parts.join(''), offsets);
    if (sanitized.offsets.length === 0) return sanitized.text;
    // Assemble rebuilt string in one O(|text| + |offsets|) forward pass.
    const chunks: string[] = [];
    let prev = 0;
    for (const pos of sanitized.offsets) {
      chunks.push(sanitized.text.slice(prev, pos), CURSOR_MARKER);
      prev = pos;
    }
    chunks.push(sanitized.text.slice(prev));
    return chunks.join('');
  }
  return sanitizeTerminalSegment(input).text;
}

/** Remove all {@link CURSOR_MARKER} occurrences from a rendered line. */
export function stripCursorMarker(line: string): string {
  return line.includes(CURSOR_MARKER) ? line.replaceAll(CURSOR_MARKER, '') : line;
}

/** Visible column width of a terminal string, ignoring ANSI sequences and cursor markers. */
function visibleColumnWidth(text: string): number {
  return getDisplayWidth(sanitizeTerminalPlainText(text));
}

/**
 * Extract the 0-based `(x, y)` hardware cursor coordinate from rendered lines
 * containing {@link CURSOR_MARKER}, and return cleaned lines with the marker removed.
 */
export function extractCursorMarkerPosition(lines: readonly string[]): {
  readonly lines: readonly string[];
  readonly cursor: HardwareCursorPosition | null;
} {
  let cursor: HardwareCursorPosition | null = null;
  const cleaned: string[] = [];
  for (let y = 0; y < lines.length; y++) {
    const raw = lines[y] ?? '';
    const idx = raw.indexOf(CURSOR_MARKER);
    if (idx !== -1 && cursor === null) {
      const prefix = raw.slice(0, idx);
      cursor = { x: visibleColumnWidth(prefix), y };
    }
    cleaned.push(stripCursorMarker(raw));
  }
  return { lines: cleaned, cursor };
}

/**
 * Build the ANSI escape sequence to place and show the hardware cursor at
 * 0-based `(row, col)` coordinates so IME candidate windows and screen readers
 * track the active input field.
 */
export function placeHardwareCursor(row: number, col: number): string {
  const safeRow = Math.max(0, Math.floor(row)) + 1;
  const safeCol = Math.max(0, Math.floor(col)) + 1;
  return `\x1b[${safeRow};${safeCol}H\x1b[?25h`;
}

export interface InlineRendererOptions {
  /** Linear screen-reader mode: avoids cursor-up redraws and ANSI styling clutter. */
  readonly accessible?: boolean | undefined;
  /** Whether to wrap inline frames in DEC 2026 synchronized output sequences. */
  readonly synchronizedOutput?: boolean | undefined;
}

/**
 * Main-screen inline renderer (`--inline` / `--accessible`) that preserves
 * native terminal scrollback while supporting flicker-free footer/composer
 * updates and hardware IME cursor placement.
 */
function normalizeCursorPosition(
  cursor: HardwareCursorPosition | null | undefined,
  lineCount: number,
): HardwareCursorPosition | null {
  if (!cursor || lineCount <= 0) return null;
  if (!Number.isFinite(cursor.x) || !Number.isFinite(cursor.y)) return null;
  const x = Math.max(0, Math.floor(cursor.x));
  const y = Math.max(0, Math.min(lineCount - 1, Math.floor(cursor.y)));
  return { x, y };
}

export class InlineViewportRenderer {
  private readonly accessible: boolean;
  private readonly synchronizedOutput: boolean;
  private previousLines: readonly string[] = [];
  private previousCursorUpRows = 0;
  private previousCursor: HardwareCursorPosition | null = null;
  private committedCount = 0;

  private clearPreviousInlineSequence(): string {
    if (this.previousLines.length === 0) return '';
    const moveUp = Math.max(0, this.previousLines.length - this.previousCursorUpRows);
    return moveUp > 0 ? `\r\x1b[${moveUp}A\x1b[J` : '\r\x1b[J';
  }

  constructor(
    private readonly stdout: Pick<NodeJS.WriteStream, 'write'>,
    options: InlineRendererOptions = {},
  ) {
    this.accessible = options.accessible === true;
    this.synchronizedOutput = options.synchronizedOutput !== false && !this.accessible;
  }

  /** Commit completed transcript lines permanently into native terminal scrollback. */
  commitLines(lines: readonly string[]): void {
    if (lines.length === 0) return;
    if (this.accessible) {
      const plain = lines.map((line) => sanitizeTerminalPlainText(line).replace(/\n/g, ' '));
      allowTerminalWrite(() => this.stdout.write(`${plain.join('\n')}\n`));
      this.committedCount += plain.length;
      return;
    }
    const sanitized = lines.map((line) => sanitizeTerminalOutput(stripCursorMarker(line)).replace(/\n/g, ' '));
    let out = this.clearPreviousInlineSequence();
    out += `${sanitized.join('\n')}\n`;
    if (this.previousLines.length > 0) {
      out += `${this.previousLines.join('\n')}\n`;
    }
    this.previousCursorUpRows = 0;
    this.previousCursor = null;
    const payload = this.synchronizedOutput ? `${SYNC_START}${out}${SYNC_END}` : out;
    allowTerminalWrite(() => this.stdout.write(payload));
    this.committedCount += sanitized.length;
  }

  /**
   * Render the active inline region (status + composer) in place on the main screen.
   * Returns the resolved hardware cursor position if a {@link CURSOR_MARKER} or
   * explicit cursor override was supplied.
   */
  renderInline(
    rawLines: readonly string[],
    explicitCursor?: HardwareCursorPosition | null | undefined,
  ): HardwareCursorPosition | null {
    const sanitizedRaw = rawLines.map((line) => sanitizeTerminalOutput(line, { preserveCursorMarker: true }).replace(/\n/g, ' '));
    const extracted = extractCursorMarkerPosition(sanitizedRaw);
    // Re-sanitize marker-free lines as defense-in-depth before writing to stdout.
    const lines = extracted.lines.map((line) => sanitizeTerminalOutput(line).replace(/\n/g, ' '));
    const cursor = normalizeCursorPosition(explicitCursor ?? extracted.cursor, lines.length);

    if (this.accessible) {
      // Linear, append-only output for screen readers when content actually changes.
      const prevJoined = this.previousLines.join('\n');
      const nextPlain = lines.map((line) => sanitizeTerminalPlainText(line));
      const nextJoined = nextPlain.join('\n');
      if (nextJoined !== prevJoined && nextJoined.trim().length > 0) {
        allowTerminalWrite(() => this.stdout.write(`${nextJoined}\n`));
        this.previousLines = nextPlain;
      }
      return cursor;
    }

    const prevLen = this.previousLines.length;
    const nextLen = lines.length;
    const cursorUnchanged = (this.previousCursor === null && cursor === null)
      || (this.previousCursor !== null && cursor !== null
        && this.previousCursor.x === cursor.x && this.previousCursor.y === cursor.y);

    let firstDiff = 0;
    const sharedLen = Math.min(prevLen, nextLen);
    while (firstDiff < sharedLen && this.previousLines[firstDiff] === lines[firstDiff]) {
      firstDiff += 1;
    }
    const contentUnchanged = prevLen === nextLen && firstDiff === nextLen;
    if (contentUnchanged && cursorUnchanged) {
      return cursor;
    }

    let out = '';
    if (prevLen === 0) {
      if (nextLen > 0) {
        out += `${lines.join('\n')}\n`;
      }
    } else if (nextLen === 0) {
      out += this.clearPreviousInlineSequence();
    } else {
      // Per-line diff inside the active inline block: move from the current row
      // directly to `firstDiff`, rewrite only rows from `firstDiff` onward with
      // clear-to-EOL (`\x1b[K`), and clear trailing lines only if the block shrank.
      const currentRow = Math.max(0, prevLen - this.previousCursorUpRows);
      const targetRow = contentUnchanged ? nextLen : firstDiff;
      const delta = currentRow - targetRow;
      if (delta > 0) out += `\r\x1b[${delta}A`;
      else if (delta < 0) out += `\r\x1b[${-delta}B`;
      else out += '\r';

      if (!contentUnchanged) {
        for (let i = firstDiff; i < nextLen; i++) {
          out += `${lines[i]}\x1b[K\n`;
        }
        if (nextLen < prevLen) {
          out += '\x1b[J';
        }
      }
    }

    let nextCursorUpRows = 0;
    if (cursor !== null && nextLen > 0) {
      // Position hardware cursor relative to the bottom of the rendered inline block.
      nextCursorUpRows = Math.max(1, nextLen - cursor.y);
      const col = Math.max(0, cursor.x) + 1;
      out += `\x1b[${nextCursorUpRows}A\x1b[${col}G\x1b[?25h`;
    }
    const payload = this.synchronizedOutput ? `${SYNC_START}${out}${SYNC_END}` : out;
    if (out.length > 0) {
      allowTerminalWrite(() => this.stdout.write(payload));
    }
    this.previousLines = lines;
    this.previousCursorUpRows = nextCursorUpRows;
    this.previousCursor = cursor ? { x: cursor.x, y: cursor.y } : null;
    return cursor;
  }

  /** Number of transcript lines committed to native scrollback so far. */
  get committedLineCount(): number {
    return this.committedCount;
  }

  /** Erase the currently rendered inline block from the screen and reset tracked inline state. */
  clearInline(): void {
    if (!this.accessible && this.previousLines.length > 0) {
      const clearSeq = this.clearPreviousInlineSequence();
      if (clearSeq.length > 0) {
        const payload = this.synchronizedOutput ? `${SYNC_START}${clearSeq}${SYNC_END}` : clearSeq;
        allowTerminalWrite(() => this.stdout.write(payload));
      }
    }
    this.reset();
  }

  /** Reset tracked inline block state (e.g., on resize or shutdown). */
  reset(): void {
    this.previousLines = [];
    this.previousCursorUpRows = 0;
    this.previousCursor = null;
  }
}
