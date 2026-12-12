/**
 * ANSI-aware terminal display width, centering, truncation, and wrapping utilities.
 * Handles full-width CJK / vaporwave full-width Latin glyphs so splash art and
 * bordered panes align cleanly across terminals.
 */

const ANSI_SGR_OR_CSI_RE = /\x1b(?:\[[0-9:;<=>?]*[ -/]*[@-~]|[\]_P^][^\x07\x1b]*(?:\x07|\x1b\\))/g;

export function stripAnsi(text: string): string {
  return text.replace(ANSI_SGR_OR_CSI_RE, '');
}

/** Return terminal display column width for a single Unicode code point (0, 1, or 2). */
export function charDisplayWidth(cp: number): number {
  if (cp === 0) return 0;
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
  if (getDisplayWidth(text) <= maxWidth) return text;
  const budget = Math.max(0, maxWidth - 1);
  let out = '';
  let width = 0;
  let hasAnsi = false;
  let activeOsc8 = '';
  let i = 0;
  while (i < text.length) {
    if (text[i] === '\x1b') {
      ANSI_SGR_OR_CSI_RE.lastIndex = i;
      const m = ANSI_SGR_OR_CSI_RE.exec(text);
      if (m && m.index === i) {
        const seq = m[0];
        out += seq;
        if (seq.startsWith('\x1b]8;')) {
          const isClose = seq === '\x1b]8;;\x07' || seq === '\x1b]8;;\x1b\\';
          activeOsc8 = isClose ? '' : seq;
        } else {
          hasAnsi = true;
        }
        i += seq.length;
        continue;
      }
    }
    const cp = text.codePointAt(i);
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
  const w = getDisplayWidth(text);
  if (w > width) {
    const truncated = truncateDisplay(text, width);
    const tw = getDisplayWidth(truncated);
    return tw < width ? `${truncated}${' '.repeat(width - tw)}` : truncated;
  }
  if (w < width) return `${text}${' '.repeat(width - w)}`;
  return text;
}

/** Center plain text inside `columns` columns (does not pad right). */
export function centerDisplay(text: string, columns: number): string {
  const w = getDisplayWidth(text);
  if (w >= columns) return text;
  const pad = Math.floor((columns - w) / 2);
  return `${' '.repeat(pad)}${text}`;
}

/**
 * Wrap a single (possibly ANSI-styled) line into display lines each <= `maxWidth` columns.
 * Preserves active SGR escape sequences across wrapped segments.
 */
export function wrapAnsiLine(line: string, maxWidth: number): string[] {
  const widthLimit = Math.max(4, maxWidth);
  if (getDisplayWidth(line) <= widthLimit) return [line];
  const rows: string[] = [];
  let cur = '';
  let curWidth = 0;
  let activeSgr = '';
  let activeOsc8 = '';
  let i = 0;
  while (i < line.length) {
    if (line[i] === '\x1b') {
      ANSI_SGR_OR_CSI_RE.lastIndex = i;
      const m = ANSI_SGR_OR_CSI_RE.exec(line);
      if (m && m.index === i) {
        const seq = m[0];
        cur += seq;
        if (seq.startsWith('\x1b]8;')) {
          const isClose = seq === '\x1b]8;;\x07' || seq === '\x1b]8;;\x1b\\';
          activeOsc8 = isClose ? '' : seq;
        } else if (seq === '\x1b[0m' || seq === '\x1b[m') {
          activeSgr = '';
        } else if (seq.endsWith('m')) {
          activeSgr += seq;
        }
        i += seq.length;
        continue;
      }
    }
    const cp = line.codePointAt(i);
    if (cp === undefined) break;
    const ch = String.fromCodePoint(cp);
    const cw = charDisplayWidth(cp);
    if (curWidth + cw > widthLimit && curWidth > 0) {
      rows.push(`${cur}${activeOsc8 ? '\x1b]8;;\x1b\\' : ''}${activeSgr ? '\x1b[0m' : ''}`);
      cur = `${activeSgr}${activeOsc8}${ch}`;
      curWidth = cw;
    } else {
      cur += ch;
      curWidth += cw;
    }
    i += ch.length;
  }
  if (cur.length > 0 || rows.length === 0) {
    rows.push(`${cur}${activeOsc8 ? '\x1b]8;;\x1b\\' : ''}${activeSgr ? '\x1b[0m' : ''}`);
  }
  return rows;
}
