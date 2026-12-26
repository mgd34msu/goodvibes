import type { Line } from './cell-grid.ts';
import { isRowGroup, type GroupLink, type RowGroup } from './row-group.ts';
import { TranscriptWrapCache, type TranscriptRow, type WrappedTranscriptRow } from './wrap-cache.ts';

/** The rows of the transcript by their number, each drawn when it is asked for. An array of rows is one too. */
export interface LineList {
  readonly length: number;
  at(row: number): Line | undefined;
  map<T>(use: (line: Line, row: number) => T): T[];
  indexOf(line: Line): number;
}

/** A row that a search found, by the item it is in: that keeps its place while others are drawn. */
export interface FoundRow {
  readonly item: number;
  readonly nth: number;
}

/**
 * All rows of the transcript as the screen shows them. An ordinary line is wrapped when it comes in.
 * How many rows a group takes is only known once it was drawn, so numbers of rows can still change
 * when somebody scrolls to one; what is on the screen stays where it is then.
 */
export class TranscriptRows implements LineList {
  private readonly items: TranscriptRow[] = [];
  /** The rows of each item that isn't a group. */
  private readonly wrapped: Array<readonly WrappedTranscriptRow[] | undefined> = [];
  /** The first row of each item, and after the last the number of all rows. */
  private readonly starts: number[] = [0];
  private groups = 0;
  private cols = -1;
  /** The item at the top of the screen. */
  private topItem: number | undefined;
  /** What the last update brought: from which item on something changed, and how many more rows there are now. */
  private changedFrom = 0;
  private grown = 0;

  constructor(readonly cache = new TranscriptWrapCache()) {}

  get length(): number {
    return this.starts[this.items.length]!;
  }

  clear(): void {
    this.items.length = 0;
    this.wrapped.length = 0;
    this.starts.length = 1;
    this.groups = 0;
    this.topItem = undefined;
    this.changedFrom = 0;
    this.grown = 0;
  }

  /** Takes over the transcript as it is now. Only what is new in it is wrapped. */
  update(next: readonly TranscriptRow[], cols: number): void {
    const { items, wrapped } = this;
    if (cols !== this.cols) {
      this.clear();
      this.cols = cols;
    }
    // Some may have been drawn since, and take more or fewer rows than was thought.
    if (this.groups > 0) this.count(0);
    const before = this.length;
    let same = 0;
    while (same < items.length && same < next.length && items[same] === next[same]) same += 1;
    for (let i = same; i < items.length; i += 1) if (isRowGroup(items[i])) this.groups -= 1;
    items.length = same;
    wrapped.length = same;
    for (let i = same; i < next.length; i += 1) {
      const row = next[i]!;
      items.push(row);
      if (isRowGroup(row)) {
        this.groups += 1;
        wrapped.push(undefined);
      } else {
        wrapped.push(this.cache.wrap(row, cols));
      }
    }
    this.cache.noteKept(same);
    this.count(same);
    this.changedFrom = same;
    this.grown = this.length - before;
  }

  private count(from: number): void {
    const { items, starts, wrapped } = this;
    starts.length = from + 1;
    let at = starts[from]!;
    for (let i = from; i < items.length; i += 1) {
      const rows = wrapped[i];
      at += rows ? rows.length : (items[i] as RowGroup).count(this.cols);
      starts.push(at);
    }
  }

  private itemAt(row: number): number {
    let low = 0;
    let high = this.items.length - 1;
    while (low < high) {
      const middle = (low + high + 1) >> 1;
      if (this.starts[middle]! <= row) low = middle;
      else high = middle - 1;
    }
    return low;
  }

  private rowsOf(item: number): readonly WrappedTranscriptRow[] {
    return this.wrapped[item] ?? (this.items[item] as RowGroup).rows(this.cols);
  }

  entry(row: number): WrappedTranscriptRow | undefined {
    if (row < 0 || row >= this.length) return undefined;
    const item = this.itemAt(row);
    return this.rowsOf(item)[row - this.starts[item]!];
  }

  slice(from: number, to: number): WrappedTranscriptRow[] {
    const out: WrappedTranscriptRow[] = [];
    for (let row = Math.max(0, from); row < Math.min(to, this.length); row += 1) {
      const entry = this.entry(row);
      if (entry) out.push(entry);
    }
    return out;
  }

  at(row: number): Line | undefined {
    return this.entry(row < 0 ? this.length + row : row)?.line;
  }

  map<T>(use: (line: Line, row: number) => T): T[] {
    const out: T[] = [];
    this.items.forEach((_item, i) => {
      for (const { line } of this.rowsOf(i)) out.push(use(line, out.length));
    });
    return out;
  }

  indexOf(line: Line): number {
    for (let i = 0; i < this.items.length; i += 1) {
      const item = this.items[i]!;
      if (isRowGroup(item) && !item.has(line)) continue;
      const at = item === line ? 0 : this.rowsOf(i).findIndex((row) => row.line === line);
      if (at >= 0) return this.starts[i]! + at;
    }
    return -1;
  }

  /** The number of a row in a group, which may not be drawn, or -1. */
  indexOfLink({ group, at }: GroupLink): number {
    const item = this.items.indexOf(group);
    return item < 0 ? -1 : this.starts[item]! + at;
  }

  /**
   * How far from the end the screen is after `update`, when it was `offset` rows from it before.
   * What came in below the top of the screen doesn't move what somebody has scrolled up to read.
   */
  follow(offset: number): number {
    if (offset <= 0 || this.topItem === undefined || this.changedFrom < this.topItem) return offset;
    return Math.max(0, offset + this.grown);
  }

  /** The screen begins with this row now. */
  noteTop(row: number): void {
    this.topItem = this.length > 0 ? this.itemAt(row) : undefined;
  }

  /** The screen shows something else next, so there is no place to keep. */
  forgetTop(): void {
    this.topItem = undefined;
  }

  /**
   * Draws what a screen of `height` rows shows that ends `offset` rows above the end, and returns how far from the end it
   * is once all of that is drawn. With `keepsTop` its first row stays the first, as for somebody who scrolls down,
   * otherwise its last row stays the last. `moved` is told when the rows from one on have other numbers than before.
   */
  settle(offset: number, height: number, keepsTop: boolean, moved?: (from: number, by: number) => void): number {
    for (let wanted = offset; ;) {
      const at = Math.max(0, Math.min(wanted, this.length - height));
      const end = this.length - at;
      const start = Math.max(0, end - height);
      // One row more is there at the end of the transcript, where nothing says how many are below.
      const item = this.unmeasured(Math.max(0, start - 1), end, keepsTop);
      if (item < 0) return at;
      const isAbove = this.starts[item + 1]! <= start;
      const by = this.draw(item, moved);
      wanted = keepsTop && by !== 0 ? this.length - height - (isAbove ? start + by : start) : at;
    }
  }

  /** Makes sure of the numbers of the rows between these two, so that they can be read one after the other. */
  settleBetween(from: number, to: number, moved: (from: number, by: number) => void): void {
    if (this.length === 0) return;
    const last = this.itemAt(Math.min(to, this.length - 1));
    for (let i = this.itemAt(Math.max(0, from)); i <= last; i += 1) {
      const item = this.items[i];
      if (isRowGroup(item) && !item.isMeasured(this.cols)) this.draw(i, moved);
    }
  }

  /** Draws a group, and returns how many more rows it takes than was thought. */
  private draw(item: number, moved?: (from: number, by: number) => void): number {
    const next = this.starts[item + 1]!;
    const before = this.length;
    (this.items[item] as RowGroup).rows(this.cols);
    this.count(item);
    const by = this.length - before;
    if (by !== 0) moved?.(next, by);
    return by;
  }

  /** The first or last group among these rows that was never drawn, or -1. */
  private unmeasured(start: number, end: number, isFirst: boolean): number {
    if (this.groups === 0 || end <= start) return -1;
    const from = this.itemAt(start);
    const to = this.itemAt(end - 1);
    for (let i = isFirst ? from : to; i >= from && i <= to; i += isFirst ? 1 : -1) {
      const item = this.items[i];
      if (isRowGroup(item) && !item.isMeasured(this.cols)) return i;
    }
    return -1;
  }

  private matchesIn(item: number, query: string, isFound: (line: Line) => boolean): number {
    const row = this.items[item]!;
    if (isRowGroup(row)) return row.countLinesWith(query);
    let count = 0;
    for (const entry of this.wrapped[item]!) if (entry.plainLower.includes(query) || isFound(entry.line)) count += 1;
    return count;
  }

  /** How many rows have the query, which is in lower case, and the one with this number among them. In a group its lines are counted. */
  search(query: string, isFound: (line: Line) => boolean, number: number): { readonly count: number; readonly at?: FoundRow | undefined } {
    const counts = this.items.map((_item, i) => this.matchesIn(i, query, isFound));
    const count = counts.reduce((sum, n) => sum + n, 0);
    if (count === 0) return { count };
    let nth = ((number % count) + count) % count;
    const item = counts.findIndex((n) => {
      if (nth < n) return true;
      nth -= n;
      return false;
    });
    return { count, at: { item, nth } };
  }

  /** The number of a row that was found. A group is drawn for that. */
  rowOf({ item, nth }: FoundRow, query: string, isFound: (line: Line) => boolean, moved?: (from: number, by: number) => void): number {
    const row = this.items[item]!;
    if (isRowGroup(row)) {
      this.draw(item, moved);
      return this.starts[item]! + row.rowWith(query, nth, this.cols);
    }
    let left = nth;
    const at = this.wrapped[item]!.findIndex((entry) => {
      if (!entry.plainLower.includes(query) && !isFound(entry.line)) return false;
      left -= 1;
      return left < 0;
    });
    return this.starts[item]! + Math.max(0, at);
  }

  /** The search is over. */
  forgetSearch(): void {
    if (this.groups === 0) return;
    for (const item of this.items) if (isRowGroup(item)) item.forgetSearch();
  }
}
