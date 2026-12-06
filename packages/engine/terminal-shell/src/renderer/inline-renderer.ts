/**
 * Dual inline / accessible terminal renderer, IME Focusable contract,
 * hardware cursor placement, and blocked program-status escape sanitizer.
 *
 * Keeps GoodVibes' default fullscreen alt-screen compositor and full-screen
 * modals unchanged while providing a first-class main-screen inline mode
 * (`--inline`) and linear screen-reader mode (`--accessible`).
 */

import { getDisplayWidth } from '@goodvibes/engine/platform/platform/utils/terminal-width';
import { sanitizeTerminalSegment, stripAllAnsi } from '../ansi-sanitize.js';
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

/** Unicode bidirectional override and isolate controls that can spoof displayed terminal text. */
const BIDI_CONTROL_RE = /[\u202a-\u202e\u2066-\u2069]/g;

/**
 * Strip all terminal escape sequences (OSC including OSC 8, CSI including SGR,
 * DCS/APC/PM/SOS, 2-byte/nF ESC, C0/DEL, bare C1 bytes, and Unicode bidi controls)
 * to a fixed point via the unified VT500 sanitizer in `@goodvibes/engine/contracts`.
 */
export function sanitizeTerminalPlainText(input: string): string {
  return stripAllAnsi(stripCursorMarker(input)).replace(BIDI_CONTROL_RE, '');
}

/**
 * Strip blocked terminal program-status / hijack sequences (OSC 0/1/2/9/52/777,
 * DCS/APC/PM/SOS, non-SGR CSI, SGR conceal 8, C0/DEL/C1 controls, and Unicode
 * bidi controls) to a fixed point via the unified VT500 sanitizer in
 * `@goodvibes/engine/contracts`, preserving safe SGR color escapes, safe
 * terminated OSC 8 hyperlinks, and optional {@link CURSOR_MARKER}.
 */
export function sanitizeTerminalOutput(input: string, options: { readonly preserveCursorMarker?: boolean | undefined } = {}): string {
  if (options.preserveCursorMarker === true && input.includes(CURSOR_MARKER)) {
    // Strip CURSOR_MARKER while recording its character offsets, sanitize the
    // concatenated marker-free string (so a marker spliced inside \x1b]52;...
    // cannot smuggle a blocked sequence across stripCursorMarker), drop any
    // marker embedded inside a removed or preserved escape sequence, and re-insert survivors.
    const parts = input.split(CURSOR_MARKER);
    const offsets: number[] = [];
    let cursorPos = 0;
    for (let i = 0; i < parts.length - 1; i++) {
      cursorPos += parts[i]!.length;
      offsets.push(cursorPos);
    }
    const sanitized = sanitizeTerminalSegment(parts.join(''), { allowSgr: true, allowOsc8: true, offsets });
    if (sanitized.offsets.length === 0) return sanitized.text.replace(BIDI_CONTROL_RE, '');
    // Assemble rebuilt string in one O(|text| + |offsets|) forward pass, stripping bidi per slice so marker positions stay exact.
    const chunks: string[] = [];
    let prev = 0;
    for (const pos of sanitized.offsets) {
      chunks.push(sanitized.text.slice(prev, pos).replace(BIDI_CONTROL_RE, ''), CURSOR_MARKER);
      prev = pos;
    }
    chunks.push(sanitized.text.slice(prev).replace(BIDI_CONTROL_RE, ''));
    return chunks.join('');
  }
  return sanitizeTerminalSegment(input, { allowSgr: true, allowOsc8: true }).text.replace(BIDI_CONTROL_RE, '');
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
