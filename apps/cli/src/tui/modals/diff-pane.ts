import type { InsetLine } from '../surface-kit.ts';
import type { TuiThemeTokens } from '../themes.ts';
import { expandTabs, getDisplayWidth, graphemeDisplayWidth, segmentGraphemes } from '../width.ts';

/** Where each line of a diff begins on the screen: a long line takes several rows. */
interface DiffLayout {
  readonly width: number;
  /** The first row of each line, and the number of all rows behind the last one. */
  readonly starts: Uint32Array;
  /** Some lines end the Windows way and others don't, so it has to be seen which. */
  readonly showsLineEnds: boolean;
}

const layouts = new WeakMap<readonly string[], DiffLayout>();

const PLAIN = /^[\x20-\x7e]*$/;
const CONTROLS = /[\x00-\x1f\x7f]/g;
const DIRECTION_MARKS = /[\x80-\x9f\u202a-\u202e\u2066-\u2069]/g;

/** A line as it can be put on the screen. What can't be seen gets a sign, so that two lines that differ look different. */
function shownLine(line: string, showsLineEnds: boolean): string {
  if (PLAIN.test(line)) return line;
  const text = !showsLineEnds && line.endsWith('\r') ? line.slice(0, -1) : line;
  return expandTabs(text)
    .replace(CONTROLS, (c) => String.fromCharCode(c === '\x7f' ? 0x2421 : 0x2400 + c.charCodeAt(0)))
    .replace(DIRECTION_MARKS, '\ufffd');
}

/** Cuts a line into rows without dropping or moving anything in it. */
function cutLine(text: string, width: number): string[] {
  if (PLAIN.test(text)) {
    const rows: string[] = [];
    for (let i = 0; i < text.length; i += width) rows.push(text.slice(i, i + width));
    return rows.length > 0 ? rows : [''];
  }
  if (getDisplayWidth(text) <= width) return [text];
  const rows: string[] = [];
  let row = '';
  let used = 0;
  for (const cluster of segmentGraphemes(text)) {
    const w = graphemeDisplayWidth(cluster);
    if (used + w > width && row) {
      rows.push(row);
      row = '';
      used = 0;
    }
    row += cluster;
    used += w;
  }
  rows.push(row);
  return rows;
}

function layoutOf(lines: readonly string[], width: number): DiffLayout {
  const known = layouts.get(lines);
  if (known?.width === width) return known;
  const text = lines.filter((line) => !line.startsWith('@@') && !line.startsWith('\\'));
  const windows = text.reduce((n, line) => n + (line.endsWith('\r') ? 1 : 0), 0);
  const showsLineEnds = windows > 0 && windows < text.length;
  const starts = new Uint32Array(lines.length + 1);
  for (const [i, line] of lines.entries()) {
    const shown = shownLine(line, showsLineEnds);
    const rows = shown.length <= width && PLAIN.test(shown) ? 1 : cutLine(shown, width).length;
    starts[i + 1] = starts[i]! + rows;
  }
  const layout = { width, starts, showsLineEnds };
  layouts.set(lines, layout);
  return layout;
}

/** The line that a row belongs to. */
function lineAt({ starts }: DiffLayout, row: number): number {
  let low = 0;
  let high = starts.length - 1;
  while (low < high) {
    const mid = (low + high + 1) >> 1;
    if (starts[mid]! <= row) low = mid;
    else high = mid - 1;
  }
  return low;
}

/** The row that a line begins in. */
export const rowOfLine = (lines: readonly string[], width: number, line: number): number => layoutOf(lines, Math.max(1, width)).starts[line] ?? 0;

/** How far down a diff can be scrolled when `room` rows are there for it. */
export function maxDiffScroll(lines: readonly string[], width: number, room: number, saysHidden = saysWhatIsHidden(room)): number {
  const { starts } = layoutOf(lines, Math.max(1, width));
  const total = starts[lines.length]!;
  if (total <= room) return 0;
  // Scrolled down, the first row says how much is above.
  return total - (saysHidden ? room - 1 : Math.max(1, room));
}

/** On a very small screen the few rows are for the lines themselves. */
const saysWhatIsHidden = (room: number): boolean => room >= 4;

const countLines = (n: number): string => `${n.toLocaleString('en-US')} ${n === 1 ? 'line' : 'lines'}`;

/**
 * The rows of a diff from `scroll` on, and what is above and below them unless the screen says that itself (`saysHidden`).
 * In a text that is no diff (`isPlain`) no sign has a meaning.
 */
export function diffRows(
  lines: readonly string[], scroll: number, width: number, room: number, tokens: TuiThemeTokens, isPlain = false, saysHidden = saysWhatIsHidden(room),
): InsetLine[] {
  const layout = layoutOf(lines, Math.max(1, width));
  const total = layout.starts[lines.length]!;
  const from = Math.max(0, Math.min(scroll, maxDiffScroll(lines, width, room, saysHidden)));
  const faint = { fg: tokens.textFaint };
  const out: InsetLine[] = [];
  if (from > 0 && saysHidden) out.push({ text: `↑ ${countLines(Math.max(1, lineAt(layout, from)))} above (←)`, style: faint });
  let left = room - out.length;
  const isMoreBelow = total - from > left && saysHidden;
  if (isMoreBelow) left -= 1;
  let row = from;
  for (let i = lineAt(layout, from); i < lines.length && left > 0; i += 1) {
    const line = lines[i]!;
    const fg = isPlain ? tokens.text
      : line.startsWith('+') ? tokens.success
        : line.startsWith('-') ? tokens.error
          : line.startsWith('@@') ? tokens.info
            : tokens.textMuted;
    for (const text of cutLine(shownLine(line, layout.showsLineEnds), layout.width).slice(row - layout.starts[i]!, row - layout.starts[i]! + left)) {
      out.push({ text, style: { fg } });
      row += 1;
      left -= 1;
    }
  }
  if (isMoreBelow) out.push({ text: `↓ ${countLines(Math.max(1, lines.length - lineAt(layout, row)))} below (→)`, style: faint });
  return out;
}
