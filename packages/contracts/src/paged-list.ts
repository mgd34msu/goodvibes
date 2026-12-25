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

/** The page that `cursor` asks for. Without one, the whole list. */
export async function readListPage<T>(
  cursor: string | undefined,
  readPage: ReadListPage<T>,
  idOf: (item: T) => string | number,
): Promise<ListPage<T>> {
  if (cursor !== undefined) return readPage(cursor);
  const items: T[] = [];
  for await (const page of eachListPage(readPage, idOf)) items.push(...page.items);
  return { items };
}

/** What an agent is told below a page that is not the last one. */
export function sayMorePages(page: ListPage<unknown>): string {
  return page.nextCursor ? `\n(There are more. For the next ones, call this again with cursor: ${JSON.stringify(page.nextCursor)})` : '';
}
