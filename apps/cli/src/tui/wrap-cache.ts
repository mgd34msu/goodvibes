import { stringToLine, type Line } from './cell-grid.ts';
import { fitDisplayWidth, stripAnsi, wrapAnsiLineDetailed } from './width.ts';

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

export function computeWrappedTranscriptRows(rawLine: TranscriptRow, cols: number): readonly WrappedTranscriptRow[] {
  if (typeof rawLine !== 'string') {
    const plain = rawLine.map((c) => c.char).join('').trimEnd();
    const fitted = fitDisplayWidth(plain, cols);
    return [{ text: fitted, fittedText: fitted, plainLower: plain.toLowerCase(), line: rawLine }];
  }
  const innerCols = Math.max(4, cols - 4);
  const plainRaw = stripAnsi(rawLine);
  // Preserve pre-formatted full-width user cards (`  ╻▄...`, `  ┃  ...`, `  ╹▀...`) verbatim
  const isCardRow = /^ {2}[╻┃╹]/.test(plainRaw);
  if (isCardRow) {
    const fitted = fitDisplayWidth(rawLine, cols);
    const cellLine = stringToLine(fitted, { width: cols, padChrome: true });
    for (let c = 0; c < Math.min(5, cellLine.length); c += 1) {
      if (cellLine[c]) cellLine[c]!.chrome = true;
    }
    return [{ text: fitted, fittedText: fitted, plainLower: stripAnsi(fitted).toLowerCase(), line: cellLine }];
  }

  const isCodeBorder = /^[┌└]─/.test(plainRaw);
  const isCodeBody = plainRaw.startsWith('│ ');
  const segs = wrapAnsiLineDetailed(rawLine, innerCols);
  const out: WrappedTranscriptRow[] = [];
  segs.forEach((seg, segIdx) => {
    const text = `   ${seg.text}`;
    const joinMeta = segIdx > 0 && !isCodeBorder
      ? { wrapJoin: seg.wrapJoin ?? ('' as const) }
      : {};
    const cellLine = stringToLine(text, {
      width: cols,
      chrome: isCodeBorder,
      padChrome: true,
      verbatim: isCodeBody,
      ...joinMeta,
    });
    for (let c = 0; c < Math.min(3, cellLine.length); c += 1) {
      if (cellLine[c]) cellLine[c]!.chrome = true;
    }
    if (isCodeBody && segIdx === 0) {
      if (cellLine[3]) cellLine[3].chrome = true;
      if (cellLine[4]) cellLine[4].chrome = true;
    }
    out.push({ text, fittedText: fitDisplayWidth(text, cols), plainLower: stripAnsi(text).toLowerCase(), line: cellLine });
  });
  return out;
}
