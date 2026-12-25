import { useCallback, useEffect, useRef, useState } from 'react';
import type { GoodVibesClient } from '@goodvibes/client-runtime';

/** Rows that are read and drawn at a time, so a list of thousands opens as fast as a short one. */
export const LIST_PAGE_ROWS = 100;
const MAX_ROWS_PER_CALL = 1_000;
const TYPING_PAUSE_MS = 150;

interface ListPage<T> {
  readonly items: readonly T[];
  readonly total: number;
}

export interface PagedList<T> extends ListPage<T> {
  /** What stands in the search field. */
  readonly query: string;
  /** The search that `items` and `total` belong to; it follows the field after a short pause. */
  readonly shownQuery: string;
  readonly hasMore: boolean;
  readonly setQuery: (query: string) => void;
  /** Searches at once, for a search that is started with a button. Rejects when that fails. */
  readonly search: (query: string) => Promise<void>;
  readonly loadMore: () => void;
  /** Reads the list again, as far as it was shown. Rejects when that fails. */
  readonly reload: () => Promise<void>;
}

/** A list that the daemon hands out page by page, with a search field that looks through all of it. */
export function usePagedList<T extends { readonly id: string }>(
  client: GoodVibesClient | null,
  readPage: (
    client: GoodVibesClient,
    page: { readonly query: string; readonly limit: number; readonly offset: number },
  ) => Promise<ListPage<T>>,
  onError: (err: unknown) => void,
): PagedList<T> {
  const [query, setQueryText] = useState('');
  const [shown, setShown] = useState<ListPage<T> & { readonly query: string; readonly read: number }>(
    { items: [], total: 0, query: '', read: 0 },
  );
  const shownRef = useRef(shown);
  const queryRef = useRef('');
  const latest = useRef({ client, readPage, onError });
  latest.current = { client, readPage, onError };
  // Counts up whenever the list on its way is no longer the one that is wanted
  const generation = useRef(0);
  const readingMore = useRef(false);
  const typingPause = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const show = useCallback((next: typeof shown): void => {
    shownRef.current = next;
    setShown(next);
  }, []);

  const dropPending = useCallback((): number => {
    clearTimeout(typingPause.current);
    readingMore.current = false;
    generation.current += 1;
    return generation.current;
  }, []);

  const readFromStart = useCallback(async (limit: number): Promise<void> => {
    const gen = dropPending();
    const { client: from, readPage: read } = latest.current;
    if (!from) return;
    const wanted = queryRef.current.trim();
    const page = await read(from, { query: wanted, limit, offset: 0 });
    if (gen === generation.current) show({ ...page, query: wanted, read: page.items.length });
  }, [dropPending, show]);

  const reload = useCallback(
    (): Promise<void> => readFromStart(Math.max(LIST_PAGE_ROWS, Math.min(MAX_ROWS_PER_CALL, shownRef.current.read))),
    [readFromStart],
  );

  const search = useCallback((next: string): Promise<void> => {
    queryRef.current = next;
    setQueryText(next);
    return readFromStart(LIST_PAGE_ROWS);
  }, [readFromStart]);

  const setQuery = useCallback((next: string): void => {
    dropPending();
    queryRef.current = next;
    setQueryText(next);
    typingPause.current = setTimeout(() => {
      readFromStart(LIST_PAGE_ROWS).catch((err: unknown) => latest.current.onError(err));
    }, TYPING_PAUSE_MS);
  }, [dropPending, readFromStart]);

  const loadMore = useCallback((): void => {
    const { client: from, readPage: read, onError: report } = latest.current;
    const before = shownRef.current;
    if (!from || readingMore.current || before.read >= before.total) return;
    const gen = generation.current;
    readingMore.current = true;
    read(from, { query: before.query, limit: LIST_PAGE_ROWS, offset: before.read }).then((page) => {
      if (gen !== generation.current) return;
      const known = new Set(before.items.map((item) => item.id));
      const rowsRead = before.read + page.items.length;
      show({
        items: [...before.items, ...page.items.filter((item) => !known.has(item.id))],
        total: page.items.length > 0 ? page.total : rowsRead,
        query: before.query,
        read: rowsRead,
      });
    }).catch((err: unknown) => {
      if (gen === generation.current) report(err);
    }).finally(() => {
      if (gen === generation.current) readingMore.current = false;
    });
  }, [show]);

  useEffect(() => () => {
    dropPending();
    queryRef.current = '';
    setQueryText('');
    show({ items: [], total: 0, query: '', read: 0 });
  }, [client, dropPending, show]);

  return {
    items: shown.items,
    total: shown.total,
    query,
    shownQuery: shown.query,
    hasMore: shown.read < shown.total,
    setQuery,
    search,
    loadMore,
    reload,
  };
}

/** A callback that stays the same between renders and runs the newest version, so rows are not drawn again for it. */
export function useStableCallback<A extends readonly unknown[]>(fn: (...args: A) => void): (...args: A) => void {
  const latest = useRef(fn);
  latest.current = fn;
  return useCallback((...args: A) => latest.current(...args), []);
}
