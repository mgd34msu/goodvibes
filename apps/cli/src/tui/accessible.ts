import { getDisplayWidth, stripAnsi } from './width.ts';

/**
 * Accessible screen-reader mode (`--accessible`, implying `--inline` + `--no-alt-screen`)
 * and hardware IME cursor-marker extractor, lifted from `main@0793f5bee:terminal-shell/src/renderer/inline-renderer.ts`.
 */

export const CURSOR_MARKER = '\x1b_pi:c\x07';

/** Strip all ANSI CSI/OSC/APC escapes, C0/C1 control characters, and Unicode bidi overrides. */
export function sanitizeTerminalPlainText(raw: string): string {
  return raw
    .replace(/\x1b(?:\][^\x07\x1b]*(?:\x07|\x1b\\|$)|_[^\x07\x1b]*(?:\x07|\x1b\\|$)|\[[0-?]*[ -/]*(?:[@-~]|$)|[@-Z\\-_])/g, '')
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, '');
}

/**
 * Extract the `(row, col)` of an embedded zero-width `CURSOR_MARKER` safely AFTER stripping
 * other escapes so a marker cannot be used to splice/smuggle escape sequences.
 * Set `preserveSgr = true` for styled non-accessible `--inline` rendering.
 */
export function extractCursorMarkerPosition(
  rawLines: readonly string[],
  preserveSgr = false,
): { readonly lines: string[]; readonly cursor?: { readonly row: number; readonly col: number } | undefined } {
  let cursor: { readonly row: number; readonly col: number } | undefined;
  const cleanLines: string[] = [];
  const cleanPart = (part: string): string =>
    preserveSgr
      ? part
          .replace(
            /\x1b(?:\][^\x07\x1b]*(?:\x07|\x1b\\|$)|[_P^][^\x07\x1b]*(?:\x07|\x1b\\|$)|\[[0-9:;<=>?]*[ -/]*(?:[@-~]|$)|[0-~]|)/g,
            (seq) => (/^\x1b\[[0-9;]*m$/.test(seq) ? seq : ''),
          )
          .replace(/[\x00-\x08\x0b-\x1a\x1c-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, '')
      : sanitizeTerminalPlainText(part);

  for (let r = 0; r < rawLines.length; r += 1) {
    const raw = rawLines[r]!;
    const markerIdx = raw.indexOf(CURSOR_MARKER);
    if (markerIdx !== -1 && cursor === undefined) {
      const before = cleanPart(raw.slice(0, markerIdx));
      const after = cleanPart(raw.slice(markerIdx + CURSOR_MARKER.length).split(CURSOR_MARKER).join(''));
      cursor = { row: r, col: getDisplayWidth(stripAnsi(before)) };
      cleanLines.push(`${before}${after}`);
    } else {
      cleanLines.push(cleanPart(raw.split(CURSOR_MARKER).join('')));
    }
  }
  return { lines: cleanLines, ...(cursor ? { cursor } : {}) };
}

export interface InlineViewportRendererOptions {
  readonly accessible: boolean;
  readonly write: (chunk: string) => void;
}

/**
 * Inline / `--accessible` viewport renderer:
 * - In `accessible` mode: strictly linear, append-only plain text with zero ANSI, zero cursor-up
 *   overwrites, zero DEC 2026 wrapping; emits plain content ONLY when it actually changes.
 * - In standard `--inline` mode: updates relative rows in-place without entering alt-screen,
 *   preserving SGR colors and tracking exact cursor row offset so prior scrollback is never overwritten.
 */
export class InlineViewportRenderer {
  private prevPlainJoined = '';
  private prevCursorRow = 0;

  constructor(private readonly options: InlineViewportRendererOptions) {}

  commitLines(rawLines: readonly string[]): void {
    if (rawLines.length === 0) return;
    if (this.options.accessible) {
      const clean = rawLines.map(sanitizeTerminalPlainText).join('\n');
      this.options.write(`${clean}\n`);
      return;
    }
    this.options.write(`${rawLines.join('\n')}\n`);
  }

  renderInline(rawLines: readonly string[]): void {
    if (this.options.accessible) {
      const extracted = extractCursorMarkerPosition(rawLines, false);
      const nextJoined = extracted.lines.join('\n');
      if (nextJoined === this.prevPlainJoined) return;
      this.prevPlainJoined = nextJoined;
      if (nextJoined.length > 0) {
        this.options.write(`${nextJoined}\n`);
      }
      return;
    }

    const extracted = extractCursorMarkerPosition(rawLines, true);
    const parts: string[] = [];
    if (this.prevCursorRow > 0) {
      parts.push(`\x1b[${this.prevCursorRow}A\r\x1b[J`);
    } else if (this.prevCursorRow === 0 && extracted.lines.length > 0 && this.prevPlainJoined.length > 0) {
      parts.push('\r\x1b[J');
    }
    parts.push(`${extracted.lines.join('\n')}\n`);
    this.prevPlainJoined = extracted.lines.join('\n');
    if (extracted.cursor) {
      const rowsUp = Math.max(1, extracted.lines.length - extracted.cursor.row);
      parts.push(`\x1b[${rowsUp}A\x1b[${extracted.cursor.col + 1}G\x1b[?25h`);
      this.prevCursorRow = extracted.cursor.row;
    } else {
      this.prevCursorRow = extracted.lines.length;
    }
    this.options.write(parts.join(''));
  }

  reset(): void {
    this.prevPlainJoined = '';
    this.prevCursorRow = 0;
  }
}
