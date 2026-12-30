import { createEmptyCell, stringToLine, type Cell, type Line } from './cell-grid.ts';
import type { MarkdownRow } from './markdown-table.ts';
import type { RowGroup } from './row-group.ts';
import { linkedText } from './web-addresses.ts';
import { fitDisplayWidth, getDisplayWidth, stripAnsi, wrapAnsiLineDetailed } from './width.ts';

/** A transcript line still to be wrapped, or a row already painted to the full width. */
export type DrawnRow = string | Line;

/** What the transcript is made of: such rows, and groups of them that are drawn when they come on the screen. */
export type TranscriptRow = DrawnRow | RowGroup;

export const isLine = (row: TranscriptRow | undefined): row is Line => Array.isArray(row);

export interface WrappedTranscriptRow {
  readonly text: string;
  readonly fittedText: string;
  readonly plainLower: string;
  readonly line: Line;
}

export interface WrapCacheStats {
  readonly hits: number;
  readonly misses: number;
  readonly size: number;
  readonly cols: number;
}

/** Many screens of lines. Others are wrapped again when somebody comes back to them. */
const DEFAULT_MAX_WRAP_CACHE_ENTRIES = 4_000;
const MAX_CHROME_LINE_CACHE_ENTRIES = 256;

/**
 * Bounded width-keyed LRU/ring cache for transcript line wrapping (`wrapAnsiLineDetailed` +
 * `stringToLine`) and for the cells of chrome rows. Invalidated automatically whenever terminal
 * width (`cols`) changes or explicitly on transcript clear/resize.
 */
export class TranscriptWrapCache {
  private cachedCols = -1;
  private readonly entries = new Map<string, readonly WrappedTranscriptRow[]>();
  private readonly chromeLines = new Map<string, Line>();
  private hits = 0;
  private misses = 0;

  constructor(private readonly maxEntries: number = DEFAULT_MAX_WRAP_CACHE_ENTRIES) {}

  clear(): void {
    this.entries.clear();
    this.chromeLines.clear();
    this.cachedCols = -1;
  }

  getStats(): WrapCacheStats {
    return {
      hits: this.hits,
      misses: this.misses,
      size: this.entries.size,
      cols: this.cachedCols,
    };
  }

  getChromeLine(raw: string, cols: number): Line {
    if (this.cachedCols !== cols) {
      this.entries.clear();
      this.chromeLines.clear();
      this.cachedCols = cols;
    }
    const existing = this.chromeLines.get(raw);
    if (existing !== undefined) return existing;
    const built = stringToLine(raw, { width: cols, chrome: true });
    if (this.chromeLines.size >= MAX_CHROME_LINE_CACHE_ENTRIES) {
      const oldest = this.chromeLines.keys().next().value;
      if (oldest !== undefined) this.chromeLines.delete(oldest);
    }
    this.chromeLines.set(raw, built);
    return built;
  }

  wrapLine(rawLine: string, cols: number): readonly WrappedTranscriptRow[] {
    if (this.cachedCols !== cols) {
      this.entries.clear();
      this.chromeLines.clear();
      this.cachedCols = cols;
    }
    const existing = this.entries.get(rawLine);
    if (existing !== undefined) {
      this.hits += 1;
      return existing;
    }

    this.misses += 1;
    const rows = computeWrappedTranscriptRows(rawLine, cols);
    if (this.entries.size >= this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey !== undefined) {
        this.entries.delete(oldestKey);
      }
    }
    this.entries.set(rawLine, rows);
    return rows;
  }

  wrap(row: DrawnRow, cols: number): readonly WrappedTranscriptRow[] {
    return typeof row === 'string' ? this.wrapLine(row, cols) : computeWrappedTranscriptRows(row, cols);
  }

  /** How many rows a line takes. One that clearly fits on one isn't wrapped for that. */
  rowsOf(row: DrawnRow, cols: number): number {
    if (typeof row !== 'string') return 1;
    const plain = stripAnsi(row);
    return CARD_ROW_RE.test(plain) || (plain.length <= innerColsOf(cols) && PRINTABLE_RE.test(plain)) ? 1 : this.wrapLine(row, cols).length;
  }

  /** So many lines of the transcript were counted before and are still the same. */
  noteKept(lines: number): void {
    this.hits += lines;
  }
}

/** The columns that text has on a row of the transcript. */
const innerColsOf = (cols: number): number => Math.max(4, cols - 4);
const PRINTABLE_RE = /^[\x20-\x7e]*$/;
/** A row of the user's message, which is as wide as the screen already. */
const CARD_ROW_RE = /^ {2}[╻┃╹]/;

/** Blank columns left of transcript text. */
const TEXT_INDENT = 3;

/**
 * A rendered Markdown row as a transcript row. Tables and code are already as wide as they will be,
 * so their rows become finished cells here: a box never copies, and each table row copies once, whole.
 */
export function markdownToTranscriptRow(row: MarkdownRow, cols: number): DrawnRow {
  if (!row.table && !row.opens && !row.code) return row.text;
  const known = tableLines.get(row);
  if (known?.length === cols) return known;
  const line = row.code ? placeCodeRow(row.code.line, cols) : paintTableRow(row.text, row.table ?? { bars: [] }, cols);
  if (row.opens && line[0]) line[0].opens = row.opens;
  if (row.code?.folds && line[0]) line[0].folds = row.code.folds;
  tableLines.set(row, line);
  return line;
}

function placeCodeRow(code: Line, cols: number): Line {
  const margin = (): Cell => ({ ...createEmptyCell(), chrome: true });
  const line = [...Array.from({ length: TEXT_INDENT }, margin), ...code];
  while (line.length < cols) line.push(margin());
  line.length = cols;
  return line;
}

/** Cells already made for a table or code row, kept while the row itself is. */
const tableLines = new WeakMap<MarkdownRow, Line>();

function paintTableRow(text: string, table: NonNullable<MarkdownRow['table']>, cols: number): Line {
  const { copyAs, bars } = table;
  const line = stringToLine(`${' '.repeat(TEXT_INDENT)}${text}`, { width: cols, chrome: copyAs === undefined, padChrome: true });
  if (!copyAs) return line;
  for (let c = 0; c < Math.min(TEXT_INDENT, line.length); c += 1) line[c]!.chrome = true;
  for (const at of bars) {
    const cell = line[at + TEXT_INDENT];
    if (cell) cell.chrome = true;
  }
  if (line[0]) line[0].copyAs = copyAs;
  return line;
}

/** What later rows of a wrapped line stay lined up under: a bullet or number's text, a quote bar, a code frame, an indent. */
const HANGING_INDENT_RE = /^(?:[│▎] |\s*(?:(?:[•✓✕○]|\d{1,3}[.)])\s+)?)/;

/** Painted rows that were read before; a turn that grows keeps most of its rows. */
const finishedRows = new WeakMap<Line, { readonly cols: number; readonly rows: readonly WrappedTranscriptRow[] }>();

export function computeWrappedTranscriptRows(rawLine: DrawnRow, cols: number): readonly WrappedTranscriptRow[] {
  if (typeof rawLine !== 'string') {
    const known = finishedRows.get(rawLine);
    if (known?.cols === cols) return known.rows;
    const plain = rawLine.map((c) => c.char).join('').trimEnd();
    const fitted = fitDisplayWidth(plain, cols);
    const rows = [{ text: fitted, fittedText: fitted, plainLower: plain.toLowerCase(), line: rawLine }];
    finishedRows.set(rawLine, { cols, rows });
    return rows;
  }
  const innerCols = innerColsOf(cols);
  const plainRaw = stripAnsi(rawLine);
  if (CARD_ROW_RE.test(plainRaw)) {
    const fitted = fitDisplayWidth(rawLine, cols);
    const cellLine = stringToLine(fitted, { width: cols, padChrome: true });
    // The card's top and bottom edges hold no text at all.
    const isCardEdge = /^ {2}[╻╹]/.test(plainRaw);
    for (let c = 0; c < (isCardEdge ? cellLine.length : Math.min(5, cellLine.length)); c += 1) {
      cellLine[c]!.chrome = true;
    }
    return [{ text: fitted, fittedText: fitted, plainLower: stripAnsi(fitted).toLowerCase(), line: cellLine }];
  }

  const isCodeBorder = /^[┌└]─/.test(plainRaw);
  const isCodeBody = plainRaw.startsWith('│ ');
  const hangText = HANGING_INDENT_RE.exec(plainRaw)?.[0] ?? '';
  const hangWidth = getDisplayWidth(hangText);
  const hang = hangWidth <= innerCols / 2 ? hangWidth : 0;
  // A quote bar or code frame runs down every row; under a bullet or number there is only space.
  const hangMark = hang > 0 && /^[│▎]/.test(hangText) ? hangText : ' '.repeat(hang);
  const segs = wrapAnsiLineDetailed(linkedText(rawLine), innerCols, hang);
  const out: WrappedTranscriptRow[] = [];
  segs.forEach((seg, segIdx) => {
    const text = `${' '.repeat(TEXT_INDENT)}${segIdx > 0 ? hangMark : ''}${seg.text}`;
    const joinMeta = segIdx > 0 && !isCodeBorder
      ? { wrapJoin: seg.wrapJoin ?? '' }
      : {};
    const cellLine = stringToLine(text, {
      width: cols,
      chrome: isCodeBorder,
      padChrome: true,
      verbatim: isCodeBody,
      ...joinMeta,
    });
    const marginEnd = TEXT_INDENT + (segIdx > 0 ? hang : isCodeBody || plainRaw.startsWith('▎ ') ? 2 : 0);
    for (let c = 0; c < Math.min(marginEnd, cellLine.length); c += 1) cellLine[c]!.chrome = true;
    if (segIdx > 0 && hangMark.trim()) {
      const bar = cellLine[TEXT_INDENT];
      if (bar) bar.fg = out[0]!.line[TEXT_INDENT]?.fg ?? '';
    }
    // An empty line of text is still a line of the copied text, unlike the rows that only draw.
    if (!isCodeBorder && marginEnd < cellLine.length && cellLine.every((c) => c.chrome === true)) {
      cellLine[marginEnd]!.chrome = false;
    }
    out.push({ text, fittedText: fitDisplayWidth(text, cols), plainLower: stripAnsi(text).toLowerCase(), line: cellLine });
  });
  return out;
}
