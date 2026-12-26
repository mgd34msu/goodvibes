import type { Line } from './cell-grid.ts';
import { isRowGroup, type GroupLink, type RowGroup } from './row-group.ts';
import { computeWrappedTranscriptRows, isLine, TranscriptWrapCache, type TranscriptRow, type WrappedTranscriptRow } from './wrap-cache.ts';

/** A row that a search found, by the item it is in: that keeps its place while others are drawn. */
export interface FoundRow {
  readonly item: number;
  readonly nth: number;
}

/** From which item of the transcript on a message or note stands there. `id` is the same when it is laid out again. */
export interface BlockStart {
  readonly id: unknown;
  readonly item: number;
}

const NO_BLOCKS = (): readonly BlockStart[] => [];

/** Where something stands in what the transcript says, which another width or look doesn't change. */
export interface Place {
  readonly block: unknown;
  /** The last group that begins at or before it in the block. It is counted from there, or else from the beginning of the block. */
  readonly group: string | undefined;
  /** How many groups of the block before that one have the same key. */
  readonly groupsBefore: number;
  readonly chars: number;
  /** What it says there. */
  readonly text: string;
  /** It is the empty row before that. */
  readonly isBlank: boolean;
}

const PLACE_TEXT_CHARS = 24;
/** Rows that say how long something has taken can have some characters more or less than before. */
const PLACE_REACH_CHARS = 400;

/** What a row says without what depends on the width: spaces, frames and the marks beside the text. */
const saidIn = (line: Line): string => {
  let said = '';
  for (const { char, chrome } of line) {
    const code = char.charCodeAt(0);
    if (chrome !== true && code > 0x20 && code !== 0xa0 && !(code >= 0x2500 && code <= 0x257f)) said += char;
  }
  return said;
};

/** Where `text` stands nearest to `at`, or -1. */
function nearest(all: string, text: string, at: number): number {
  if (!text) return -1;
  const before = all.lastIndexOf(text, at);
  const after = all.indexOf(text, at);
  const near = before < 0 || (after >= 0 && after - at < at - before) ? after : before;
  return near >= 0 && Math.abs(near - at) <= PLACE_REACH_CHARS ? near : -1;
}

/**
 * All rows of the transcript as the screen shows them. How many rows an ordinary line takes is counted
 * when it comes in, and it is wrapped when it is looked at. How many a group takes is only known once it
 * was drawn, so numbers of rows can still change when somebody scrolls to one; what is on the screen stays
 * where it is then.
 */
export class TranscriptRows {
  private readonly items: TranscriptRow[] = [];
  /** How many rows each item takes that isn't a group. */
  private readonly sizes: Array<number | undefined> = [];
  /** What the rows of such an item say in lower case, once something is searched. */
  private lowered: Array<readonly string[] | undefined> = [];
  /** The first row of each item, and after the last the number of all rows. */
  private readonly starts: number[] = [0];
  private groups = 0;
  private cols = -1;
  /** What is at the top of the screen, once somebody has scrolled up. */
  private top: FoundRow | undefined;
  /** How many rows are below the screen then. */
  private offset = 0;
  /** The blocks as they were when `top` was noted. */
  private blocks: readonly BlockStart[] = [];
  /** Where `top` is in the text. It stays while only the width changes, however often, so that nothing drifts. */
  private place: (Place & { readonly at?: FoundRow | undefined }) | undefined;
  /** Everything is laid out anew with the next update, and `place` tells what is at the top. */
  private isAnew = false;
  /** Where the last update has found again what was at the top. */
  private kept: FoundRow | undefined;
  /** What the last update brought: from which item on something changed, and how many more rows there are now. */
  private changedFrom = 0;
  private grown = 0;

  constructor(readonly cache = new TranscriptWrapCache()) {}

  get length(): number {
    return this.starts[this.items.length]!;
  }

  /** Forgets the rows. When the same transcript comes again, wherever it is wrapped then, the screen finds its place in it. */
  clear(): void {
    if (this.top) {
      this.place ??= this.placeOf(this.top);
      this.isAnew = this.place !== undefined;
    }
    this.items.length = 0;
    this.sizes.length = 0;
    this.lowered.length = 0;
    this.starts.length = 1;
    this.groups = 0;
    this.top = undefined;
    this.changedFrom = 0;
    this.grown = 0;
  }

  /** Takes over the transcript as it is now. Only what is new in it is counted. */
  update(next: readonly TranscriptRow[], cols: number, blocks: () => readonly BlockStart[] = NO_BLOCKS): void {
    const { items, sizes } = this;
    if (cols !== this.cols) {
      this.clear();
      this.cols = cols;
    }
    // Some may have been drawn since, and take more or fewer rows than was thought.
    if (this.groups > 0) this.count(0);
    const before = this.length;
    let same = 0;
    while (same < items.length && same < next.length && items[same] === next[same]) same += 1;
    const { top } = this;
    this.kept = undefined;
    if (top && same <= top.item) {
      const row = items[top.item]!;
      const item = typeof row === 'string' ? -1 : next.indexOf(row, same);
      if (item < 0) {
        this.place ??= this.placeOf(top);
      } else {
        this.kept = { item, nth: top.nth };
        if (this.place) this.place = { ...this.place, at: this.kept };
      }
    }
    const isLost = this.isAnew || (top !== undefined && same <= top.item && !this.kept);
    const isOtherWidth = this.isAnew;
    this.isAnew = false;
    for (let i = same; i < items.length; i += 1) if (isRowGroup(items[i])) this.groups -= 1;
    items.length = same;
    sizes.length = same;
    this.lowered.length = Math.min(this.lowered.length, same);
    for (let i = same; i < next.length; i += 1) {
      const row = next[i]!;
      items.push(row);
      if (isRowGroup(row)) {
        this.groups += 1;
        sizes.push(undefined);
      } else {
        sizes.push(this.cache.rowsOf(row, cols));
      }
    }
    this.cache.noteKept(same);
    this.count(same);
    if (isLost && this.place) {
      this.kept = this.find(this.place, blocks(), isOtherWidth);
      this.place = this.kept && { ...this.place, at: this.kept };
    }
    this.changedFrom = same;
    this.grown = this.length - before;
  }

  private placeOf({ item, nth }: FoundRow): Place | undefined {
    const at = this.blocks.findLastIndex((block) => block.item <= item);
    const block = this.blocks[at];
    if (!block) return undefined;
    const end = Math.min(this.blocks[at + 1]?.item ?? this.items.length, this.items.length);
    let from = item;
    while (from > block.item && !isRowGroup(this.items[from])) from -= 1;
    const first = this.items[from];
    let chars = 0;
    for (let i = from; i <= item; i += 1) {
      const rows = this.rowsOf(i);
      for (let row = 0; row < (i === item ? nth : rows.length); row += 1) chars += saidIn(rows[row]!.line).length;
    }
    const top = this.rowsOf(item)[nth];
    let text = '';
    for (let i = item; i < end && text.length < PLACE_TEXT_CHARS; i += 1) {
      const rows = this.rowsOf(i);
      for (let row = i === item ? nth : 0; row < rows.length && text.length < PLACE_TEXT_CHARS; row += 1) text += saidIn(rows[row]!.line);
    }
    const group = isRowGroup(first) && !first.isWholeReply ? first.key : undefined;
    const groupsBefore = group === undefined ? 0 : this.items.slice(block.item, from).filter((row) => isRowGroup(row) && row.key === group).length;
    return { block: block.id, group, groupsBefore, chars, text: text.slice(0, PLACE_TEXT_CHARS), isBlank: top !== undefined && saidIn(top.line) === '' };
  }

  /** The row a place is in now. What it says has to be there, unless only the width is another one. */
  private find(place: Place, blocks: readonly BlockStart[], isOtherWidth: boolean): FoundRow | undefined {
    const at = blocks.findIndex((block) => block.id === place.block);
    if (at < 0) return undefined;
    const end = Math.min(blocks[at + 1]?.item ?? this.items.length, this.items.length);
    let from = blocks[at]!.item;
    for (let before = place.groupsBefore; place.group !== undefined && from < end; from += 1) {
      const item = this.items[from];
      if (!isRowGroup(item) || item.key !== place.group) continue;
      if (before === 0) break;
      before -= 1;
    }
    if (from >= end) return undefined;
    const rows: Array<FoundRow & { readonly at: number; readonly isBlank: boolean }> = [];
    let said = '';
    for (let item = from; item < end && said.length <= place.chars + PLACE_REACH_CHARS; item += 1) {
      this.rowsOf(item).forEach(({ line }, nth) => {
        const text = saidIn(line);
        rows.push({ item, nth, at: said.length, isBlank: text === '' });
        said += text;
      });
    }
    this.count(from);
    const near = nearest(said, place.text, place.chars);
    if (near < 0 && !isOtherWidth) return undefined;
    const wanted = near < 0 ? place.chars : near;
    const row = (place.isBlank ? rows.find((one) => one.isBlank && one.at === wanted) : undefined) ?? rows.findLast((one) => one.at <= wanted);
    return row && { item: row.item, nth: row.nth };
  }

  private count(from: number): void {
    const { items, starts, sizes } = this;
    starts.length = from + 1;
    let at = starts[from]!;
    for (let i = from; i < items.length; i += 1) {
      at += sizes[i] ?? (items[i] as RowGroup).count(this.cols);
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
    const row = this.items[item]!;
    return isRowGroup(row) ? row.rows(this.cols) : this.cache.wrap(row, this.cols);
  }

  /** The line or group that a row is part of. */
  itemOf(row: number): TranscriptRow | undefined {
    return row < 0 || row >= this.length ? undefined : this.items[this.itemAt(row)];
  }

  /** The numbers of the first of the items that these rows are part of, and of the one after the last. */
  itemsBetween(from: number, to: number): { readonly from: number; readonly to: number } {
    if (this.length === 0 || to < 0) return { from: 0, to: 0 };
    return { from: this.itemAt(Math.max(0, from)), to: this.itemAt(Math.min(to, this.length - 1)) + 1 };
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
      if (isRowGroup(item) ? !item.has(line) : item !== line) continue;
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
   * How far from the end a screen of `height` rows is after `update`, when it was `offset` rows from it before.
   * What came in doesn't move what somebody has scrolled up to read, nor does another width or look.
   */
  follow(offset: number, height: number): number {
    if (offset <= 0) return offset;
    if (this.kept) return Math.max(0, this.length - height - this.starts[this.kept.item]! - this.kept.nth + offset - this.offset);
    if (!this.top || this.changedFrom < this.top.item) return offset;
    return Math.max(0, offset + this.grown);
  }

  /** Whether the first row of the screen was found again and nobody has scrolled since. Then it stays the first while what is under it is drawn. */
  keepsTop(offset: number): boolean {
    return this.kept !== undefined && offset === this.offset;
  }

  /** The screen begins with this row now and ends so many rows above the end. */
  noteTop(row: number, offset: number, blocks: () => readonly BlockStart[] = NO_BLOCKS): void {
    if (this.length === 0) {
      this.forgetTop();
      return;
    }
    const item = this.itemAt(row);
    const nth = row - this.starts[item]!;
    this.top = { item, nth };
    this.offset = offset;
    this.blocks = blocks();
    if (this.place?.at?.item !== item || this.place.at.nth !== nth) this.place = undefined;
  }

  /** What stands at the top of the screen, for `goTo` when the same chat is shown again. Undefined while it shows the end. */
  topPlace(): Place | undefined {
    return this.top && (this.place ?? this.placeOf(this.top));
  }

  /** The next update brings what stands there to the top of the screen, which is about `offset` rows above the end then. */
  goTo(place: Place, offset: number): void {
    this.place = place;
    this.isAnew = true;
    this.offset = offset;
  }

  /** So many more rows are below the screen now, which shows the same. */
  moveEnd(by: number): void {
    this.offset += by;
  }

  /** The screen shows the end, or something else next, so there is no place to keep. */
  forgetTop(): void {
    this.top = undefined;
    this.place = undefined;
    this.isAnew = false;
    this.kept = undefined;
  }

  /**
   * The rows from one to the other, item by item, for reading them once. What was drawn only for that isn't kept, and
   * it stays as it is now when the transcript changes meanwhile.
   */
  between(from: number, to: number): Iterable<readonly Line[]> {
    if (this.length === 0 || to < from) return [];
    const first = this.itemAt(Math.max(0, from));
    const last = this.itemAt(Math.min(to, this.length - 1));
    const skipped = Math.max(0, from) - this.starts[first]!;
    const wanted = Math.min(to, this.length - 1) - this.starts[last]! + 1;
    const items = this.items.slice(first, last + 1);
    const { cols } = this;
    return (function* read() {
      for (let i = 0; i < items.length; i += 1) {
        const item = items[i]!;
        const rows = isRowGroup(item) ? item.readRows(cols) : computeWrappedTranscriptRows(item, cols);
        yield rows.slice(i === 0 ? skipped : 0, i === items.length - 1 ? wanted : rows.length).map(({ line }) => line);
      }
    })();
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
    const said = this.lowered[item] ??= this.rowsOf(item).map(({ plainLower }) => plainLower);
    let count = 0;
    for (const text of said) if (text.includes(query) || (isLine(row) && isFound(row))) count += 1;
    return count;
  }

  /**
   * How many rows have the query, which is in lower case, and the one with this number among them. In a group its lines are
   * counted. With `goesOn` some groups weren't searched yet, and `at` is only there when none of them can come before it.
   */
  search(query: string, isFound: (line: Line) => boolean, number: number): { readonly count: number; readonly at?: FoundRow | undefined; readonly goesOn: boolean } {
    const counts = this.items.map((_item, i) => this.matchesIn(i, query, isFound));
    const count = counts.reduce((sum, n) => sum + n, 0);
    const open = this.groups === 0 ? -1 : this.items.findIndex((item) => isRowGroup(item) && !item.isSearched());
    const goesOn = open >= 0;
    if (count === 0 || (goesOn && (number < 0 || number >= count))) return { count, goesOn };
    let nth = ((number % count) + count) % count;
    const item = counts.findIndex((n) => {
      if (nth < n) return true;
      nth -= n;
      return false;
    });
    return goesOn && open < item ? { count, goesOn } : { count, goesOn, at: { item, nth } };
  }

  /** The number of a row that was found. A group is drawn for that. */
  rowOf({ item, nth }: FoundRow, query: string, isFound: (line: Line) => boolean, moved?: (from: number, by: number) => void): number {
    const row = this.items[item]!;
    if (isRowGroup(row)) {
      this.draw(item, moved);
      return this.starts[item]! + row.rowWith(query, nth, this.cols);
    }
    let left = nth;
    const at = this.rowsOf(item).findIndex((entry) => {
      if (!entry.plainLower.includes(query) && !(isLine(row) && isFound(row))) return false;
      left -= 1;
      return left < 0;
    });
    return this.starts[item]! + Math.max(0, at);
  }

  /** The search is over. */
  forgetSearch(): void {
    if (this.lowered.length > 0) this.lowered = [];
    if (this.groups === 0) return;
    for (const item of this.items) if (isRowGroup(item)) item.forgetSearch();
  }
}
