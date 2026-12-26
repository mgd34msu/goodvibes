/** One page of a list that a service hands out piece by piece. */
export interface ListPage<T> {
  readonly items: readonly T[];
  /** What asks for the page after this one. The last page has none. */
  readonly nextCursor?: string | undefined;
}

/** Reads the page that `cursor` asks for; an empty one asks for the first page. */
export type ReadListPage<T> = (cursor: string) => Promise<ListPage<T>>;

/** An end for a service that keeps naming a next page and hands out the same one: this many in a row. */
const MAX_REPEATED_PAGES = 100;

/** Reads a list to its end and gives what is new on each page. An entry that slides onto the next page meanwhile comes once. */
export async function* eachListPage<T>(readPage: ReadListPage<T>, idOf: (item: T) => string | number): AsyncGenerator<ListPage<T>, void, void> {
  const known = new Set<string | number>();
  const asked = new Set<string>();
  let repeated = 0;
  let cursor: string | undefined = '';
  while (cursor !== undefined) {
    asked.add(cursor);
    const page: ListPage<T> = await readPage(cursor);
    const added = page.items.filter((item) => {
      const id = idOf(item);
      if (known.has(id)) return false;
      known.add(id);
      return true;
    });
    repeated = page.items.length > 0 && added.length === 0 ? repeated + 1 : 0;
    cursor = page.nextCursor && !asked.has(page.nextCursor) && repeated < MAX_REPEATED_PAGES ? page.nextCursor : undefined;
    yield { items: added, nextCursor: cursor };
  }
}

/** Finds a list that never comes to its end: its pages lead in a circle, or on and on to pages with nothing new, empty ones among them. */
export class PageTrail {
  private readonly named = new Set<string>();
  private withoutNew = 0;

  /** Whether to go on to the page `next`, after one with `added` entries that were on none before it. */
  goesOnTo(next: string, added: number): boolean {
    this.withoutNew = added > 0 ? 0 : this.withoutNew + 1;
    if (this.named.has(next) || this.withoutNew >= MAX_REPEATED_PAGES) return false;
    this.named.add(next);
    return true;
  }
}

export interface ShownList<T> {
  readonly readPage: ReadListPage<T>;
  readonly idOf: (item: T) => string | number;
  /** What the list shows now. */
  readonly shown: () => readonly T[];
  /** Whether an item, and with it everything behind it, is still as it was shown. For a list that begins with what changed last. */
  readonly isAsShown?: ((item: T) => boolean) | undefined;
  /** Shows what there is so far. No more is read once it answers false. */
  readonly show: (items: readonly T[], isWhole: boolean) => boolean;
}

/**
 * Reads a list again and shows it with every page that comes. What was shown before stays behind those pages until the
 * last one is there, so that a long list doesn't get short for a moment.
 */
export async function refreshList<T>({ readPage, idOf, shown, isAsShown, show }: ShownList<T>): Promise<void> {
  const come: T[] = [];
  const ids = new Set<string | number>();
  for await (const { items, nextCursor } of eachListPage(readPage, idOf)) {
    for (const item of items) {
      come.push(item);
      ids.add(idOf(item));
    }
    const isLast = nextCursor === undefined;
    const last = items.at(-1);
    const isWhole = isLast || (last !== undefined && isAsShown?.(last) === true);
    const goesOn = show(isLast ? [...come] : [...come, ...shown().filter((item) => !ids.has(idOf(item)))], isWhole);
    if (!goesOn || isWhole) return;
  }
}

/** The page that `cursor` asks for, or the next one with something in it: a service can leave out all that is on a page. */
async function readFilledPage<T>(cursor: string, readPage: ReadListPage<T>): Promise<ListPage<T>> {
  const asked = new Set([cursor]);
  for (;;) {
    const page = await readPage(cursor);
    if (page.items.length > 0 || !page.nextCursor) return page;
    if (asked.has(page.nextCursor)) return { items: [] };
    cursor = page.nextCursor;
    asked.add(cursor);
  }
}

/** The page that `cursor` asks for; it is empty only when nothing comes after it. Without a cursor, the whole list. */
export async function readListPage<T>(
  cursor: string | undefined,
  readPage: ReadListPage<T>,
  idOf: (item: T) => string | number,
): Promise<ListPage<T>> {
  if (cursor !== undefined) return readFilledPage(cursor, readPage);
  const items: T[] = [];
  for await (const page of eachListPage(readPage, idOf)) items.push(...page.items);
  return { items };
}

/** What an agent is told below a page that is not the last one. */
export function sayMorePages(page: ListPage<unknown>): string {
  return page.nextCursor ? `\n(There are more. For the next ones, call this again with cursor: ${JSON.stringify(page.nextCursor)})` : '';
}
