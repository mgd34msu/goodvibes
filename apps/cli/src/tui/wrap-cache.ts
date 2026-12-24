import { createEmptyCell, stringToLine, type Cell, type Line } from './cell-grid.ts';
import type { MarkdownRow } from './markdown-table.ts';
import { fitDisplayWidth, getDisplayWidth, stripAnsi, wrapAnsiLineDetailed } from './width.ts';

/** A transcript line still to be wrapped, or a row already painted to the full width. */
export type TranscriptRow = string | Line;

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

export interface ResolvedTranscriptCacheResult {
  readonly wrapped: readonly WrappedTranscriptRow[];
  readonly historyLines: readonly Line[];
}

const DEFAULT_MAX_WRAP_CACHE_ENTRIES = 12_000;
const MAX_CHROME_LINE_CACHE_ENTRIES = 256;

/**
 * Bounded width-keyed LRU/ring cache for transcript line wrapping (`wrapAnsiLineDetailed` +
 * `stringToLine`) plus incremental prefix tracking and chrome-row cell caching.
 * Invalidated automatically whenever terminal width (`cols`) changes or explicitly on
 * transcript clear/resize, so spinner ticks and streaming deltas only wrap newly
 * appended/mutated lines instead of O(N) full transcript history every frame.
 */
export class TranscriptWrapCache {
  private cachedCols = -1;
  private readonly entries = new Map<string, readonly WrappedTranscriptRow[]>();
  private readonly chromeLines = new Map<string, Line>();
  private hits = 0;
  private misses = 0;

  // Incremental prefix cache for `resolveTranscript(...)`
  private prefixCols = -1;
  private prefixRawLines: TranscriptRow[] = [];
  private prefixWrappedCounts: number[] = [];
  private prefixWrapped: WrappedTranscriptRow[] = [];
  private prefixHistory: Line[] = [];

  constructor(private readonly maxEntries: number = DEFAULT_MAX_WRAP_CACHE_ENTRIES) {}

  clear(): void {
    this.entries.clear();
    this.chromeLines.clear();
    this.cachedCols = -1;
    this.resetPrefix();
  }

  private resetPrefix(): void {
    this.prefixCols = -1;
    this.prefixRawLines = [];
    this.prefixWrappedCounts = [];
    this.prefixWrapped = [];
    this.prefixHistory = [];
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
      this.resetPrefix();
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
      this.resetPrefix();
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

  /**
   * Incrementally resolve the entire wrapped transcript + history Line[] array in O(delta)
   * when lines are appended or unchanged (e.g., spinner ticks / streaming tokens).
   */
  resolveTranscript(transcriptLines: readonly TranscriptRow[], cols: number): ResolvedTranscriptCacheResult {
    // Settle the width up front: `wrapLine` resets the prefix on a width change, which would drop painted rows before it.
    if (this.cachedCols !== cols) {
      this.entries.clear();
      this.chromeLines.clear();
      this.cachedCols = cols;
    }
    if (this.prefixCols !== cols) {
      this.resetPrefix();
      this.prefixCols = cols;
    }
    const prevLen = this.prefixRawLines.length;
    const nextLen = transcriptLines.length;
    const minLen = Math.min(prevLen, nextLen);
    let matchCount = 0;
    while (matchCount < minLen && this.prefixRawLines[matchCount] === transcriptLines[matchCount]) {
      matchCount += 1;
    }

    if (matchCount === prevLen && matchCount === nextLen) {
      this.hits += nextLen;
      return { wrapped: this.prefixWrapped, historyLines: this.prefixHistory };
    }

    if (matchCount > 0) {
      this.hits += matchCount;
    }

    if (matchCount < prevLen) {
      let dropWrapped = 0;
      for (let i = matchCount; i < prevLen; i += 1) {
        dropWrapped += this.prefixWrappedCounts[i]!;
      }
      this.prefixRawLines.length = matchCount;
      this.prefixWrappedCounts.length = matchCount;
      this.prefixWrapped.length = Math.max(0, this.prefixWrapped.length - dropWrapped);
      this.prefixHistory.length = Math.max(0, this.prefixHistory.length - dropWrapped);
    }

    for (let i = matchCount; i < nextLen; i += 1) {
      const rawLine = transcriptLines[i]!;
      const rowsForLine = typeof rawLine === 'string' ? this.wrapLine(rawLine, cols) : computeWrappedTranscriptRows(rawLine, cols);
      this.prefixRawLines.push(rawLine);
      this.prefixWrappedCounts.push(rowsForLine.length);
      for (const row of rowsForLine) {
        this.prefixWrapped.push(row);
        this.prefixHistory.push(row.line);
      }
    }

    return { wrapped: this.prefixWrapped, historyLines: this.prefixHistory };
  }
}

/** Blank columns left of transcript text. */
const TEXT_INDENT = 3;

/**
 * A rendered Markdown row as a transcript row. Tables and code are already as wide as they will be,
 * so their rows become finished cells here: a box never copies, and each table row copies once, whole.
 */
export function markdownToTranscriptRow(row: MarkdownRow, cols: number): TranscriptRow {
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
const HANGING_INDENT_RE = /^(?:[│▎] |\s*(?:(?:[•✓○]|\d{1,3}[.)])\s+)?)/;

/** Painted rows that were read before; a turn that grows keeps most of its rows. */
const finishedRows = new WeakMap<Line, { readonly cols: number; readonly rows: readonly WrappedTranscriptRow[] }>();

export function computeWrappedTranscriptRows(rawLine: TranscriptRow, cols: number): readonly WrappedTranscriptRow[] {
  if (typeof rawLine !== 'string') {
    const known = finishedRows.get(rawLine);
    if (known?.cols === cols) return known.rows;
    const plain = rawLine.map((c) => c.char).join('').trimEnd();
    const fitted = fitDisplayWidth(plain, cols);
    const rows = [{ text: fitted, fittedText: fitted, plainLower: plain.toLowerCase(), line: rawLine }];
    finishedRows.set(rawLine, { cols, rows });
    return rows;
  }
  const innerCols = Math.max(4, cols - 4);
  const plainRaw = stripAnsi(rawLine);
  // Preserve pre-formatted full-width user cards (`  ╻▄...`, `  ┃  ...`, `  ╹▀...`) verbatim
  const isCardRow = /^ {2}[╻┃╹]/.test(plainRaw);
  if (isCardRow) {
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
  const segs = wrapAnsiLineDetailed(rawLine, innerCols, hang);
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
