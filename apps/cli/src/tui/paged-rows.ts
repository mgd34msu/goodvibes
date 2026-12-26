/** A list that the service hands out page by page, with a search that looks through all of it. */

/** Rows that are read at a time, so a list of thousands opens as fast as a short one. */
const PAGE_ROWS = 100;
const MAX_ROWS_PER_CALL = 1_000;
/** So many rows below the selected one are read ahead. */
const READ_AHEAD = 30;

/** What a screen draws of the list. */
export interface RowsView<T> {
  /** Missing until they are read. */
  readonly rows: readonly T[] | undefined;
  /** How many there are in all, of which `rows` may be only the first. */
  readonly total: number;
  /** The search that `rows` and `total` belong to. */
  readonly shownQuery: string;
  /** Why the list could not be read. */
  readonly problem: string | undefined;
  readonly selectedIndex: number;
}

/** The rows there is room for, with the selected one in the middle of them where that is possible. */
export function rowsInView<T>({ rows = [], selectedIndex }: RowsView<T>, room: number): { readonly from: number; readonly rows: readonly T[] } {
  const from = Math.max(0, Math.min(rows.length - room, selectedIndex - Math.floor(room / 2)));
  return { from, rows: rows.slice(from, from + room) };
}

export class PagedRows<T extends { readonly id: string }> implements RowsView<T> {
  rows: readonly T[] | undefined;
  total = 0;
  shownQuery = '';
  problem: string | undefined;
  selectedIndex = 0;
  /** The row to be selected, which may not be read yet. */
  private goal = 0;
  private reading: Promise<void> | undefined;
  /** Something was asked for that the call on its way does not bring. */
  private isAskedAgain = false;
  private isReadingMore = false;

  constructor(
    private readonly readPage: (page: { readonly query: string; readonly limit: number; readonly offset: number }) =>
      Promise<{ readonly items: readonly T[]; readonly total: number }>,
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

  search(query: string): void {
    this.query = query.trim();
    void this.reload();
  }

  select(index: number): void {
    this.goal = Math.max(0, Math.min(this.total - 1, index));
    this.selectedIndex = Math.max(0, Math.min((this.rows?.length ?? 0) - 1, this.goal));
    void this.readMore();
  }

  /** The first rows of the list, in as many calls as that takes. */
  private async readRows(query: string, count: number): Promise<{ readonly items: readonly T[]; readonly total: number }> {
    let read = 0;
    let total = 0;
    const rows = new Map<string, T>();
    do {
      const page = await this.readPage({ query, limit: Math.min(MAX_ROWS_PER_CALL, count - read), offset: read });
      for (const row of page.items) rows.set(row.id, row);
      read += page.items.length;
      total = page.items.length > 0 ? page.total : read;
    } while (read < Math.min(count, total));
    return { items: [...rows.values()], total };
  }

  private async readFromStart(): Promise<void> {
    do {
      this.isAskedAgain = false;
      const { query } = this;
      const isSameSearch = query === this.shownQuery;
      try {
        const { items, total } = await this.readRows(query, Math.max(PAGE_ROWS, isSameSearch ? this.rows?.length ?? 0 : 0));
        const { selected } = this;
        const at = isSameSearch && selected ? items.findIndex(({ id }) => id === selected.id) : 0;
        // The way to a row that is not read yet goes on
        const ahead = isSameSearch ? this.goal - this.selectedIndex : 0;
        this.selectedIndex = at >= 0 ? at : Math.max(0, Math.min(items.length - 1, this.selectedIndex));
        this.goal = Math.max(0, Math.min(total - 1, this.selectedIndex + ahead));
        this.rows = items;
        this.total = total;
        this.shownQuery = query;
        this.problem = undefined;
      } catch (err) {
        this.problem = err instanceof Error ? err.message : String(err);
      }
      if (!this.onChange()) return;
    } while (this.isAskedAgain);
  }

  private async readMore(): Promise<void> {
    const { rows, shownQuery } = this;
    const missing = this.goal + 1 + READ_AHEAD - (rows?.length ?? 0);
    if (!rows || missing <= 0 || rows.length >= this.total || this.reading || this.isReadingMore) return;
    this.isReadingMore = true;
    let isWatched = false;
    try {
      const { items, total } = await this.readPage({
        query: shownQuery,
        limit: Math.max(PAGE_ROWS, Math.min(MAX_ROWS_PER_CALL, missing)),
        offset: rows.length,
      });
      // The list may have been read again meanwhile
      if (this.rows === rows) {
        const known = new Set(rows.map(({ id }) => id));
        const more = items.filter(({ id }) => !known.has(id));
        this.rows = [...rows, ...more];
        this.total = more.length > 0 ? total : this.rows.length;
        this.selectedIndex = Math.min(this.goal, this.rows.length - 1);
        this.problem = undefined;
      }
      isWatched = this.onChange();
    } catch (err) {
      this.problem = err instanceof Error ? err.message : String(err);
      this.onChange();
    } finally {
      this.isReadingMore = false;
    }
    if (isWatched) await this.readMore();
  }
}
