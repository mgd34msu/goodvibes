import { sanitizeTerminalSegment, stripAllAnsi, stripDangerousAnsi } from './ansi-sanitize.ts';
import { probeTermCaps } from './cell-grid.ts';
import { getDisplayWidth, stripAnsi } from './width.ts';

/**
 * Accessible screen-reader mode (`--accessible`, implying `--inline` + `--no-alt-screen`)
 * and hardware IME cursor-marker extractor, lifted from `main@0793f5bee:terminal-shell/src/renderer/inline-renderer.ts`.
 */

export const CURSOR_MARKER = '\x1b_pi:c\x07';

/** Strip all ANSI CSI/OSC/DCS/PM/SOS/APC escapes, C0/C1 control characters, and Unicode bidi overrides to a fixed point. */
export function sanitizeTerminalPlainText(raw: string): string {
  return stripAllAnsi(raw);
}

/**
 * Extract the `(row, col)` of an embedded zero-width `CURSOR_MARKER` safely AFTER stripping
 * other escapes via fixed-point VT500 sanitization so a marker cannot splice/smuggle escape sequences.
 * Set `preserveSgr = true` for styled non-accessible `--inline` rendering (still strips SGR conceal `8`).
 */
export function extractCursorMarkerPosition(
  rawLines: readonly string[],
  preserveSgr = false,
): { readonly lines: string[]; readonly cursor?: { readonly row: number; readonly col: number } | undefined } {
  let cursor: { readonly row: number; readonly col: number } | undefined;
  const cleanLines: string[] = [];

  for (let r = 0; r < rawLines.length; r += 1) {
    const raw = rawLines[r]!;
    const markerIdx = raw.indexOf(CURSOR_MARKER);
    if (markerIdx !== -1 && cursor === undefined) {
      // Strip all CURSOR_MARKER occurrences while tracking the first marker's character offset
      // through the unified fixed-point VT500 sanitizer.
      const beforeRaw = raw.slice(0, markerIdx);
      const afterRaw = raw.slice(markerIdx + CURSOR_MARKER.length).split(CURSOR_MARKER).join('');
      const joined = `${beforeRaw}${afterRaw}`;
      const { text, offsets } = sanitizeTerminalSegment(joined, {
        allowSgr: preserveSgr,
        allowOsc8: false,
        offsets: [beforeRaw.length],
      });
      const markerOffset = offsets[0] ?? text.length;
      cursor = { row: r, col: getDisplayWidth(stripAnsi(text.slice(0, markerOffset))) };
      cleanLines.push(text);
    } else {
      const withoutMarkers = raw.split(CURSOR_MARKER).join('');
      cleanLines.push(preserveSgr ? stripDangerousAnsi(withoutMarkers) : stripAllAnsi(withoutMarkers));
    }
  }
  return { lines: cleanLines, ...(cursor ? { cursor } : {}) };
}

export interface InlineViewportRendererOptions {
  readonly accessible: boolean;
  readonly write: (chunk: string) => void;
  readonly syncedOutput?: boolean | undefined;
}

const SYNC_START = '\x1b[?2026h';
const SYNC_END = '\x1b[?2026l';

/**
 * Inline / `--accessible` viewport renderer:
 * - In `accessible` mode: strictly linear, append-only plain text with zero ANSI, zero cursor-up
 *   overwrites, zero DEC 2026 wrapping; emits plain content ONLY when it actually changes.
 * - In standard `--inline` mode: updates relative rows in-place without entering alt-screen,
 *   preserving non-concealing SGR colors, clearing/re-rendering active inline rows around
 *   committed scrollback lines, wrapping updates in DEC 2026 synchronized output, and tracking
 *   exact cursor row offset so prior scrollback is never overwritten.
 */
export class InlineViewportRenderer {
  private prevPlainJoined = '';
  private prevLines: string[] = [];
  private prevCursorUpRows = 0;
  private readonly useSyncedOutput: boolean;

  constructor(private readonly options: InlineViewportRendererOptions) {
    this.useSyncedOutput =
      options.syncedOutput
      ?? probeTermCaps(process.stdout.isTTY ? process.stdout : undefined, process.env).syncedOutput;
  }

  private clearPreviousInlineSequence(): string {
    if (this.prevLines.length === 0) return '';
    const moveUp = Math.max(0, this.prevLines.length - this.prevCursorUpRows);
    return moveUp > 0 ? `\x1b[${moveUp}A\r\x1b[J` : '\r\x1b[J';
  }

  commitLines(rawLines: readonly string[]): void {
    if (rawLines.length === 0) return;
    if (this.options.accessible) {
      const clean = rawLines.map((line) => sanitizeTerminalPlainText(line).replace(/\r\n?|\n/g, ' ')).join('\n');
      this.options.write(`${clean}\n`);
      return;
    }
    const sanitized = rawLines.map((line) =>
      stripDangerousAnsi(line.split(CURSOR_MARKER).join('')).replace(/\r\n?|\n/g, ' '),
    );
    let out = this.clearPreviousInlineSequence();
    out += `${sanitized.join('\n')}\n`;
    if (this.prevLines.length > 0) {
      out += `${this.prevLines.join('\n')}\n`;
    }
    this.prevCursorUpRows = 0;
    this.options.write(this.useSyncedOutput ? `${SYNC_START}${out}${SYNC_END}` : out);
  }

  renderInline(rawLines: readonly string[]): void {
    if (this.options.accessible) {
      const extracted = extractCursorMarkerPosition(rawLines, false);
      const nextJoined = extracted.lines.map((line) => line.replace(/\r\n?|\n/g, ' ')).join('\n');
      if (nextJoined === this.prevPlainJoined) return;
      this.prevPlainJoined = nextJoined;
      if (nextJoined.length > 0) {
        this.options.write(`${nextJoined}\n`);
      }
      return;
    }

    const extracted = extractCursorMarkerPosition(rawLines, true);
    const lines = extracted.lines.map((line) => line.replace(/\r\n?|\n/g, ' '));
    if (lines.length === 0) {
      this.clearInline();
      return;
    }
    let out = this.clearPreviousInlineSequence();
    out += `${lines.join('\n')}\n`;
    this.prevLines = lines;
    this.prevPlainJoined = lines.join('\n');
    if (extracted.cursor) {
      const rowsUp = Math.max(1, lines.length - extracted.cursor.row);
      out += `\x1b[${rowsUp}A\x1b[${extracted.cursor.col + 1}G\x1b[?25h`;
      this.prevCursorUpRows = rowsUp;
    } else {
      this.prevCursorUpRows = 0;
    }
    this.options.write(this.useSyncedOutput ? `${SYNC_START}${out}${SYNC_END}` : out);
  }

  clearInline(): void {
    if (this.options.accessible) return;
    const seq = this.clearPreviousInlineSequence();
    if (seq.length > 0) {
      this.options.write(seq);
    }
    this.reset();
  }

  reset(): void {
    this.prevPlainJoined = '';
    this.prevLines = [];
    this.prevCursorUpRows = 0;
  }
}
