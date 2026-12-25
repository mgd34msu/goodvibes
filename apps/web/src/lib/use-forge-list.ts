import { useCallback, useEffect, useRef, useState } from 'react';
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import { eachListPage, type ReadListPage } from '@goodvibes/contracts/paged-list';

interface ShownForgeList<T> {
  readonly items: readonly T[];
  readonly isLoaded: boolean;
  /** What is missing after the last item: nothing, or pages that are on their way or did not come. */
  readonly rest: 'none' | 'loading' | 'failed';
}

export interface ForgeList<T> extends ShownForgeList<T> {
  readonly idOf: (item: T) => string | number;
  /** Shows the first page and is done then. The others follow by themselves. `onError` hears when a page does not come. */
  readonly load: (readPage: ReadListPage<T>, onError: (err: unknown) => void) => Promise<void>;
}

const NOTHING_LOADED: ShownForgeList<never> = { items: [], isLoaded: false, rest: 'none' };

/**
 * Issues or pull requests of a forge or tracker, which the daemon hands out page by page. `idOf` stays the same
 * function. The list is emptied when the machine or the `place` it belongs to becomes another one.
 */
export function useForgeList<T>(
  idOf: (item: T) => string | number,
  client: GoodVibesClient | null,
  place = '',
): ForgeList<T> {
  const [shown, setShown] = useState<ShownForgeList<T>>(NOTHING_LOADED);
  // Counts up whenever the list on its way is no longer the one that is wanted
  const generation = useRef(0);

  const load = useCallback(async (readPage: ReadListPage<T>, onError: (err: unknown) => void): Promise<void> => {
    generation.current += 1;
    const gen = generation.current;
    const pages = eachListPage(readPage, idOf);
    let items: readonly T[] = [];
    /** Says whether another page follows. */
    const showNext = async (): Promise<boolean> => {
      const next = await pages.next();
      if (next.done || gen !== generation.current) return false;
      items = [...items, ...next.value.items];
      const isLast = next.value.nextCursor === undefined;
      setShown({ items, isLoaded: true, rest: isLast ? 'none' : 'loading' });
      return !isLast;
    };
    const showRest = async (): Promise<void> => {
      let hasMore = true;
      while (hasMore) hasMore = await showNext();
    };
    const report = (err: unknown): void => {
      if (gen !== generation.current) return;
      setShown((before) => (before.rest === 'loading' ? { ...before, rest: 'failed' } : before));
      onError(err);
    };
    try {
      if (await showNext()) showRest().catch(report);
    } catch (err) {
      report(err);
    }
  }, [idOf]);

  useEffect(() => () => {
    generation.current += 1;
    setShown(NOTHING_LOADED);
  }, [client, place]);

  return { ...shown, idOf, load };
}
