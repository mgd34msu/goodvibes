import { useCallback, useEffect, useRef, useState, type SetStateAction } from 'react';
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import { isSameList, rowsById, withKeptRows, withoutRepeats, withRestOf } from './row-reconciliation.ts';
import { useOnChange } from './use-on-change.ts';

/** Rows that are read and drawn at a time, so a list of thousands opens as fast as a short one. */
export const LIST_PAGE_ROWS = 100;
/** A long list is read again in pieces of this size: a phone takes in one of them without holding up what the person does. */
const MAX_ROWS_PER_CALL = 200;
/** The same where each call asks for the passkey anew. */
const MAX_ROWS_PER_PASSKEY = 1_000;
const TYPING_PAUSE_MS = 150;

interface ListPage<T, A> {
  readonly items: readonly T[];
  readonly total: number;
  /** What else the daemon says about the list. */
  readonly about?: A | undefined;
}

export interface PagedList<T, A = undefined> extends ListPage<T, A> {
  /** What stands in the search field. */
  readonly query: string;
  /** The search that `items` and `total` belong to; it follows the field after a short pause. */
  readonly shownQuery: string;
  readonly hasMore: boolean;
  readonly setQuery: (query: SetStateAction<string>) => void;
  /**
   * Searches at once, for a search that is started with a button. Rejects when that fails. False when something else was
   * asked for meanwhile, so that this is not what the list shows.
   */
  readonly search: (query: string) => Promise<boolean>;
  /** Reads some more rows, `isByPerson` after a press. */
  readonly loadMore: (isByPerson?: boolean) => void;
  /** The same for who wants to know how it ended. The answer is that of `search`. */
  readonly readOn: () => Promise<boolean>;
  /** Reads the list again from this row on, and some rows more, after something came in there. */
  readonly reloadFrom: (row: number) => Promise<void>;
  /** Reads the list again, as far as it was shown. The answer is that of `search`. */
  readonly reload: () => Promise<boolean>;
  /** Shows what came of a change until the list is read again: a row that came in at its top, or one that went. Not for a search. */
  readonly change: (rows: (before: readonly T[]) => readonly T[]) => void;
}

/** A list that the daemon hands out page by page, with a search field that looks through all of it. */
export function usePagedList<T extends { readonly id: string }, A = undefined>(
  client: GoodVibesClient | null,
  readPage: (
    client: GoodVibesClient,
    page: { readonly query: string; readonly limit: number; readonly offset: number },
  ) => Promise<ListPage<T, A>>,
  onError: (err: unknown) => void,
  /** Whether a call that is made now asks for the passkey. */
  isAsking: () => boolean = () => false,
): PagedList<T, A> {
  const [query, setQueryText] = useState('');
  const [shown, setShown] = useState<ListPage<T, A> & { readonly query: string; readonly read: number }>(
    { items: [], total: 0, query: '', read: 0 },
  );
  const shownRef = useRef(shown);
  const queryRef = useRef('');
  const latest = useRef({ client, readPage, onError, isAsking });
  latest.current = { client, readPage, onError, isAsking };
  // Counts up whenever the list on its way is no longer the one that is wanted
  const generation = useRef(0);
  /** How many rows are to be shown, which may be more than have come yet. */
  const rowsWanted = useRef(LIST_PAGE_ROWS);
  const reloading = useRef<{ gen: number; isAskedAgain: boolean; done: Promise<boolean> }>(undefined);
  const readingMore = useRef(false);
  const typingPause = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  /** Something else is looked for than what is shown. */
  const isOther = useRef(false);

  const show = useCallback((read: typeof shown): void => {
    const { items } = shownRef.current;
    const next = isSameList(items, read.items) ? { ...read, items } : read;
    isOther.current = false;
    shownRef.current = next;
    setShown(next);
  }, []);

  const dropPending = useCallback((): number => {
    clearTimeout(typingPause.current);
    readingMore.current = false;
    generation.current += 1;
    return generation.current;
  }, []);

  /**
   * The rows that are to be shown, behind those of `before`. Undefined when another list is wanted meanwhile.
   * @param onBeginning gets what is there after the first call, when it takes more than one.
   */
  const readBehind = useCallback(async (
    before: typeof shown,
    gen: number,
    onBeginning?: (beginning: typeof shown) => void,
  ): Promise<typeof shown | undefined> => {
    const { client: from, readPage: read } = latest.current;
    if (!from) return undefined;
    const known = rowsById(shownRef.current.items);
    let next = before;
    for (let calls = 1; ; calls += 1) {
      const limit = Math.min(latest.current.isAsking() ? MAX_ROWS_PER_PASSKEY : MAX_ROWS_PER_CALL, rowsWanted.current - next.read);
      const page = await read(from, { query: before.query, limit, offset: next.read });
      if (gen !== generation.current) return undefined;
      const rowsRead = next.read + page.items.length;
      next = {
        items: withoutRepeats(next.items, withKeptRows(known, page.items)),
        total: page.items.length > 0 ? page.total : rowsRead,
        about: page.about,
        query: before.query,
        read: rowsRead,
      };
      if (next.read >= Math.min(rowsWanted.current, next.total)) return next;
      if (calls === 1) onBeginning?.(next);
    }
  }, []);

  const readFromStart = useCallback(async (): Promise<boolean> => {
    const isShown = !isOther.current;
    const next = await readBehind(
      { items: [], total: 0, query: queryRef.current.trim(), read: 0 },
      dropPending(),
      (beginning) => {
        const { items, read } = shownRef.current;
        if (isShown) show({ ...beginning, items: withRestOf(items, beginning.items), read: Math.max(read, beginning.read) });
      },
    );
    if (next) show(next);
    return next !== undefined;
  }, [dropPending, readBehind, show]);

  // The same list is read once at a time, and once more when it was asked for meanwhile
  const reload = useCallback((): Promise<boolean> => {
    const running = reloading.current;
    if (running?.gen === generation.current) {
      running.isAskedAgain = true;
      return running.done;
    }
    const run = { gen: 0, isAskedAgain: false, done: Promise.resolve(false) };
    const read = async (): Promise<boolean> => {
      let isShown: boolean;
      do {
        run.isAskedAgain = false;
        const reading = readFromStart();
        run.gen = generation.current;
        isShown = await reading;
      } while (isShown && run.isAskedAgain);
      return isShown;
    };
    reloading.current = run;
    run.done = read().finally(() => {
      if (reloading.current === run) reloading.current = undefined;
    });
    return run.done;
  }, [readFromStart]);

  const change = useCallback((rows: (before: readonly T[]) => readonly T[]): void => {
    const before = shownRef.current;
    const items = rows(before.items);
    const more = items.length - before.items.length;
    // The rows behind them have moved by as many places in the service
    show({ ...before, items, total: before.total + more, read: before.read + more });
  }, [show]);

  const lookFor = useCallback((next: string): void => {
    dropPending();
    isOther.current = true;
    rowsWanted.current = LIST_PAGE_ROWS;
    queryRef.current = next;
    setQueryText(next);
  }, [dropPending]);

  const search = useCallback((next: string): Promise<boolean> => {
    lookFor(next);
    return reload();
  }, [lookFor, reload]);

  const setQuery = useCallback((changed: SetStateAction<string>): void => {
    const next = typeof changed === 'function' ? changed(queryRef.current) : changed;
    if (next === queryRef.current) return;
    lookFor(next);
    typingPause.current = setTimeout(() => {
      readFromStart().catch((err: unknown) => latest.current.onError(err));
    }, TYPING_PAUSE_MS);
  }, [lookFor, readFromStart]);

  const readFrom = useCallback(async (row: number): Promise<boolean> => {
    const before = shownRef.current;
    if (before.query !== queryRef.current.trim()) return false;
    rowsWanted.current = Math.max(rowsWanted.current, before.read, row + LIST_PAGE_ROWS);
    const running = reloading.current;
    if (running?.gen === generation.current) {
      running.isAskedAgain = true;
      return running.done.catch(() => false); // Whoever asked for that hears of it
    }
    const gen = dropPending();
    readingMore.current = true;
    try {
      const next = await readBehind({ ...before, items: before.items.slice(0, row), read: Math.min(row, before.read) }, gen);
      if (next) show(next);
      return next !== undefined;
    } catch (err) {
      if (gen === generation.current) throw err;
      return false;
    } finally {
      if (gen === generation.current) readingMore.current = false;
    }
  }, [dropPending, readBehind, show]);

  const readOn = useCallback((): Promise<boolean> => readFrom(shownRef.current.read), [readFrom]);

  const reloadFrom = useCallback(async (row: number): Promise<void> => {
    await readFrom(row).catch((err: unknown) => latest.current.onError(err));
  }, [readFrom]);

  const loadMore = useCallback((): void => {
    const { read, total } = shownRef.current;
    if (!readingMore.current && read < total) void reloadFrom(read);
  }, [reloadFrom]);

  useEffect(() => () => { dropPending(); }, [client, dropPending]);
  useOnChange([client], () => {
    rowsWanted.current = LIST_PAGE_ROWS;
    queryRef.current = '';
    setQueryText('');
    show({ items: [], total: 0, query: '', read: 0 });
  });

  return {
    items: shown.items,
    total: shown.total,
    about: shown.about,
    query,
    shownQuery: shown.query,
    hasMore: shown.read < shown.total,
    setQuery,
    search,
    loadMore,
    readOn,
    reloadFrom,
    reload,
    change,
  };
}

/** A callback that stays the same between renders and runs the newest version, so rows are not drawn again for it. */
export function useStableCallback<A extends readonly unknown[], R>(fn: (...args: A) => R): (...args: A) => R {
  const latest = useRef(fn);
  latest.current = fn;
  return useCallback((...args: A) => latest.current(...args), []);
}
