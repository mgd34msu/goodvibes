const CELL_CTRL_WHITESPACE_RE = /[\t\n\r]/g;
const CELL_CTRL_STRIP_RE = /[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g;

/**
 * Sanitize a single grid cell's character payload so it cannot smuggle terminal
 * escapes, C0/C1 control bytes, newlines, or cursor markers.
 *
 * When `fallbackSpace` is true (fullscreen DiffEngine grid emission), a cell
 * whose payload strips to empty falls back to `' '` so 1-column cursor
 * run-coalescing never drifts out of alignment with the terminal cursor.
 */
export function sanitizeCellChar(char: string, fallbackSpace = false): string {
  const raw = char || ' ';
  const cleaned = raw.replace(CELL_CTRL_WHITESPACE_RE, ' ').replace(CELL_CTRL_STRIP_RE, '');
  return fallbackSpace && cleaned === '' ? ' ' : cleaned;
}
