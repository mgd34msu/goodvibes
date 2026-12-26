import { useCallback, useEffect, useRef, useState } from 'react';
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import { eachListPage, type ListPage } from '@goodvibes/contracts/paged-list';
import { readingAfter, type Reading, type WhyRead } from './readings.ts';
import { isPasskeyMissing, isStepUpRequiredError, unwrapStepUpRawClient, type Asker } from './step-up-rpc.ts';

interface ShownForgeList<T> {
  readonly items: readonly T[];
  readonly isLoaded: boolean;
  /** What is missing after the last item: nothing, or pages that are on their way, did not come, or need the passkey. */
  readonly rest: 'none' | 'loading' | 'failed' | 'waits';
  /** Why the list waits for a press, after a reading that started by itself. */
  readonly reading?: Reading | undefined;
}

/** The page that `cursor` asks for, read with `from`. */
export type ReadForgePage<T> = (from: Asker, cursor: string) => Promise<ListPage<T>>;

export interface ForgeList<T> extends ShownForgeList<T> {
  readonly idOf: (item: T) => string | number;
  /**
   * Shows the first page and is done then. The others follow by themselves. Only a reading that the person asked for
   * may ask for the passkey, and only for its first page. `onError` hears when a page does not come.
   */
  readonly load: (readPage: ReadForgePage<T>, onError: (err: unknown) => void, why?: WhyRead) => Promise<void>;
  /** For a press where something is missing: the list, or the rest of it. */
  readonly goOn: () => void;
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
  /** Goes on where a page is missing. */
  const goOn = useRef<() => void>(undefined);

  const load = useCallback(async (
    readPage: ReadForgePage<T>,
    onError: (err: unknown) => void,
    { isByPerson = false, isChanged = false }: WhyRead = { isByPerson: true },
  ): Promise<void> => {
    if (!client) return;
    generation.current += 1;
    const gen = generation.current;
    goOn.current = undefined;
    const quiet = unwrapStepUpRawClient(client);
    /** Reads the page, however often somebody has to press for it. */
    const readLater = async (cursor: string): Promise<ListPage<T>> => {
      let from: Asker = quiet;
      for (;;) {
        try {
          return await readPage(from, cursor);
        } catch (err) {
          if (gen !== generation.current) throw err;
          const isWaiting = isPasskeyMissing(err);
          setShown((before) => ({ ...before, rest: isWaiting ? 'waits' : 'failed' }));
          if (!isWaiting) onError(err);
          await new Promise<void>((resolve) => { goOn.current = resolve; });
          goOn.current = undefined;
          setShown((before) => ({ ...before, rest: 'loading' }));
          from = client;
        }
      }
    };
    const pages = eachListPage((cursor) => (cursor === '' ? readPage(isByPerson ? client : quiet, cursor) : readLater(cursor)), idOf);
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
    try {
      if (await showNext()) showRest().catch(() => {}); // Another list is wanted by now
    } catch (err) {
      if (gen !== generation.current) return;
      if (!isStepUpRequiredError(err)) {
        onError(err);
        return;
      }
      setShown((before) => ({
        ...before,
        rest: before.rest === 'loading' ? 'waits' : before.rest,
        reading: readingAfter({ isShown: before.isLoaded }, err, isChanged),
      }));
      goOn.current = () => void load(readPage, onError);
    }
  }, [client, idOf]);

  useEffect(() => () => {
    generation.current += 1;
    goOn.current = undefined;
    setShown(NOTHING_LOADED);
  }, [client, place]);

  return { ...shown, idOf, load, goOn: () => goOn.current?.() };
}
