/** A list that the service hands out page by page, with a search that looks through all of it. */
import { whyNotLoaded } from '@goodvibes/client-runtime';

/** Rows that are read at a time, so a list of thousands opens as fast as a short one. */
const PAGE_ROWS = 100;
const MAX_ROWS_PER_CALL = 1_000;
/** So many rows below the selected one are read ahead. */
export const READ_AHEAD = 30;

/** What a screen draws of the list. */
export interface RowsView<T, A = undefined> {
  /** Missing until they are read. */
  readonly rows: readonly T[] | undefined;
  /** How many there are in all, of which `rows` may be only the first. */
  readonly total: number;
  /** What else the service says about the list. */
  readonly about?: A | undefined;
  /** The search that `rows` and `total` belong to. */
  readonly shownQuery: string;
  /** Why the list could not be read. */
  readonly problem: string | undefined;
  readonly selectedIndex: number;
}

/** The rows there is room for, with the selected one in the middle of them where that is possible. */
export function rowsInView<T>(
  { rows = [], selectedIndex }: Pick<RowsView<T>, 'rows' | 'selectedIndex'>, room: number,
): { readonly from: number; readonly rows: readonly T[] } {
  const from = Math.max(0, Math.min(rows.length - room, selectedIndex - Math.floor(room / 2)));
  return { from, rows: rows.slice(from, from + room) };
}

/** Some of the rows of a list, and how many there are in all. */
interface ReadRows<T, A> {
  readonly items: readonly T[];
  readonly total: number;
  readonly about?: A | undefined;
}

export class PagedRows<T extends { readonly id: string }, A = undefined> implements RowsView<T, A> {
  rows: readonly T[] | undefined;
  total = 0;
  about: A | undefined;
  shownQuery = '';
  problem: string | undefined;
  selectedIndex = 0;
  /** The row to be selected, which may not be read yet. */
  private goal = 0;
  private reading: Promise<void> | undefined;
  /** Something was asked for that the call on its way does not bring. */
  private isAskedAgain = false;
  private isReadingMore = false;
  /** The rows from here on are to be read again. */
  private staleFrom: number | undefined;

  constructor(
    private readonly readPage: (page: { readonly query: string; readonly limit: number; readonly offset: number }) => Promise<ReadRows<T, A>>,
    /** Draws the list again. False when nobody looks at it any more. */
    private readonly onChange: () => boolean,
    private query = '',
  ) {}

  get selected(): T | undefined {
    return this.rows?.[this.selectedIndex];
  }

  /** Reads the list again, as far as it was shown; the selected row stays selected. */
  reload(): Promise<void> {
    this.isAskedAgain = this.reading !== undefined;
    this.reading ??= this.readFromStart().finally(() => {
      this.reading = undefined;
      void this.readMore();
    });
    return this.reading;
  }

  /** Something in it has changed or may have: reads the list again when it was asked for before, also when it could not be read then. */
  follow(): void {
    if (this.rows || this.reading || this.problem !== undefined) void this.reload();
  }

  /** Reads the list again from this row on, and some rows more, after something came in there. */
  reloadFrom(row: number): Promise<void> {
    if (this.reading) return this.reload();
    this.staleFrom = Math.min(row, this.staleFrom ?? row);
    return this.readMore();
  }

  search(query: string): void {
    this.query = query.trim();
    void this.reload();
  }

  select(index: number): void {
    this.goal = Math.max(0, Math.min(this.total - 1, index));
    this.selectedIndex = Math.max(0, Math.min((this.rows?.length ?? 0) - 1, this.goal));
    void this.readMore();
  }

  /** So many rows of the list from `offset` on, in as many calls as that takes. */
  private async readRows(query: string, count: number, offset = 0): Promise<ReadRows<T, A>> {
    let read = offset;
    let total = 0;
    let about: A | undefined;
    const rows = new Map<string, T>();
    do {
      const page = await this.readPage({ query, limit: Math.min(MAX_ROWS_PER_CALL, offset + count - read), offset: read });
      for (const row of page.items) rows.set(row.id, row);
      read += page.items.length;
      total = page.items.length > 0 ? page.total : read;
      about = page.about;
    } while (read < Math.min(offset + count, total));
    return { items: [...rows.values()], total, about };
  }

  private show(rows: readonly T[], total: number, about: A | undefined, selectedIndex: number, goal: number): void {
    this.rows = rows;
    this.total = total;
    this.about = about;
    this.goal = Math.max(0, Math.min(total - 1, goal));
    this.selectedIndex = Math.max(0, Math.min(rows.length - 1, selectedIndex));
    this.problem = undefined;
  }

  private async readFromStart(): Promise<void> {
    do {
      this.isAskedAgain = false;
      this.staleFrom = undefined;
      const { query } = this;
      const isSameSearch = query === this.shownQuery;
      try {
        let { items, total, about } = await this.readRows(query, Math.max(PAGE_ROWS, isSameSearch ? this.rows?.length ?? 0 : 0));
        // What came in above the selected row has moved it on, maybe past what was read
        const { selected } = this;
        const isMovedOn = isSameSearch && selected !== undefined && total >= this.total && !items.some(({ id }) => id === selected.id);
        if (isMovedOn && items.length < total) {
          const more = await this.readRows(query, total - this.total + READ_AHEAD, items.length);
          ({ total, about } = more);
          items = [...new Map([...items, ...more.items].map((row) => [row.id, row])).values()];
        }
        const at = isSameSearch ? this.placeOfSelected(items) : 0;
        // The way to a row that is not read yet goes on
        const ahead = isSameSearch ? this.goal - this.selectedIndex : 0;
        this.show(items, total, about, at, at + ahead);
        this.shownQuery = query;
      } catch (err) {
        this.problem = whyNotLoaded(err);
      }
      if (!this.onChange()) return;
    } while (this.isAskedAgain);
  }

  /** Where the selected row stands among these rows, or its old place when it is gone. */
  private placeOfSelected(rows: readonly T[]): number {
    const { selected } = this;
    const at = selected ? rows.findIndex(({ id }) => id === selected.id) : 0;
    return at >= 0 ? at : Math.min(rows.length - 1, this.selectedIndex);
  }

  private async readMore(): Promise<void> {
    const { rows, shownQuery, staleFrom } = this;
    if (!rows || this.reading || this.isReadingMore) return;
    const wanted = this.goal + 1 + READ_AHEAD;
    if (staleFrom === undefined && (rows.length >= Math.min(wanted, this.total))) return;
    const before = rows.slice(0, staleFrom);
    this.staleFrom = undefined;
    this.isReadingMore = true;
    let isWatched = false;
    try {
      const count = Math.max(PAGE_ROWS, wanted - before.length, rows.length - before.length);
      const { items, total, about } = await this.readRows(shownQuery, count, before.length);
      // The list may have been read again meanwhile
      if (this.rows === rows) {
        const known = new Set(before.map(({ id }) => id));
        const now = [...before, ...items.filter(({ id }) => !known.has(id))];
        const isLonger = now.length > before.length;
        const ahead = this.goal - this.selectedIndex;
        const at = this.placeOfSelected(now);
        this.show(now, isLonger ? total : now.length, about, at + ahead, at + ahead);
      }
      isWatched = this.onChange();
    } catch (err) {
      this.problem = whyNotLoaded(err);
      this.onChange();
    } finally {
      this.isReadingMore = false;
    }
    if (isWatched) await this.readMore();
  }
}
