/** One page of a list that a service hands out piece by piece. */
export interface ListPage<T> {
  readonly items: readonly T[];
  /** The service has another page after this one. */
  readonly more: boolean;
}

/** An end for a service that never stops naming a next page. */
const MAX_LIST_PAGES = 100;

/** The size a page of a list may have. Entries can carry long descriptions. */
export const MAX_LIST_PAGE_BYTES = 16 * 1024 * 1024;

/** Reads a list to its end. An entry that slides onto the next page while the list is read is kept once. */
export async function readAllPages<T>(
  readPage: (page: number) => Promise<ListPage<T>>,
  idOf: (item: T) => number,
): Promise<T[]> {
  const all = new Map<number, T>();
  for (let page = 1; page <= MAX_LIST_PAGES; page += 1) {
    const { items, more } = await readPage(page);
    const before = all.size;
    for (const item of items) if (!all.has(idOf(item))) all.set(idOf(item), item);
    if (!more || all.size === before) break;
  }
  return [...all.values()];
}

/** Whether an answer names a next page in its `Link` header, as GitHub, GitLab and Forgejo do. */
export function namesNextPage(headers: Headers): boolean {
  return /;\s*rel="?next\b/i.test(headers.get('link') ?? '');
}
