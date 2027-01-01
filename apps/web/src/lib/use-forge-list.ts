import { useMemo, useSyncExternalStore } from 'react';
import { whyNotLoaded, type GoodVibesClient } from '@goodvibes/client-runtime';
import { eachListPage, type ListPage } from '@goodvibes/contracts/paged-list';
import { isPasskeyMissing, sayingAwaited, type Asker } from './sequential-passkey.ts';
import { readingAfter, readingWhile, type Reading, type WhyRead } from './use-readings.ts';
import { unwrapStepUpRawClient } from './step-up-rpc.ts';

interface ShownForgeList<T> {
  readonly items: readonly T[];
  readonly isLoaded: boolean;
  /** It is on its way for the first time. */
  readonly isLoading: boolean;
  /** What is missing after the last item: nothing, the next page, or a page that is on its way, did not come, or needs the passkey. */
  readonly rest: 'none' | 'more' | 'loading' | 'failed' | 'waits';
  /** Why the page that is missing did not come. */
  readonly problem?: string | undefined;
  /** Why the list isn't there or may be out of date. */
  readonly reading?: Reading | undefined;
}

/** The page that `cursor` asks for, read with `from`. */
export type ReadForgePage<T> = (from: Asker, cursor: string) => Promise<ListPage<T>>;

export interface ForgeList<T> extends ShownForgeList<T> {
  readonly idOf: (item: T) => string | number;
  /**
   * Reads the first page. Only a reading that the person asked for may ask for the passkey, with `asker` when one press
   * asks for several lists.
   */
  readonly load: (readPage: ReadForgePage<T>, why?: WhyRead, asker?: Asker) => Promise<void>;
  /** Reads what is missing: the next page, or the list itself. After a page that did not come it is for a press. */
  readonly goOn: () => void;
  /** Shows an item as it is now, in each list that has it. A search at the service may know of the change only later. */
  readonly replace: (item: T) => void;
}

const NOTHING: ShownForgeList<never> = { items: [], isLoaded: false, isLoading: false, rest: 'none' };

/** GitHub says of its answers that they are good for this long, and counts how often it is asked. */
const FRESH_MS = 60_000;

/** Issues or pull requests of a forge or tracker, which the service hands out page by page. */
class PagesOfForge<T> {
  private shown: ShownForgeList<T> = NOTHING;
  private readonly listeners = new Set<() => void>();
  /** Counts up whenever the list is read again from its start. */
  private turn = 0;
  private reads: 'by itself' | 'by person' | undefined;
  private readAt = -Infinity;
  private next: (() => void) | undefined;
  /** The items of the pages that came since the list was read from its start. */
  private come: readonly T[] = [];

  constructor(private readonly client: GoodVibesClient, private readonly idOf: (item: T) => string | number) {}

  readonly read = (): ShownForgeList<T> => this.shown;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  readonly goOn = (): void => this.next?.();

  replace(item: T, idOf: (item: T) => string | number): void {
    if (idOf !== this.idOf) return;
    const id = idOf(item);
    const replaced = (items: readonly T[]): readonly T[] => items.map((one) => (idOf(one) === id ? item : one));
    this.come = replaced(this.come);
    this.set({ items: replaced(this.shown.items) });
  }

  private set(change: Partial<ShownForgeList<T>>): void {
    this.shown = { ...this.shown, ...change };
    for (const listener of this.listeners) listener();
  }

  private isEnough({ isByPerson = false, isChanged = false }: WhyRead): boolean {
    if (isChanged) return false;
    if (isByPerson) return this.reads === 'by person';
    return this.reads !== undefined || (!this.shown.reading && performance.now() - this.readAt < FRESH_MS);
  }

  async load(readPage: ReadForgePage<T>, why: WhyRead = { isByPerson: true }, asker: Asker = this.client): Promise<void> {
    if (this.isEnough(why)) return;
    const { isByPerson = false, isChanged = false } = why;
    this.turn += 1;
    const { turn } = this;
    const saying = (caller: Asker): Asker => sayingAwaited(caller, (awaits) => {
      if (turn !== this.turn) return;
      const { isLoaded, reading } = this.shown;
      const now = readingWhile(reading, awaits);
      this.set({ isLoading: !isLoaded && now === undefined, reading: now });
    });
    const quiet = saying(unwrapStepUpRawClient(this.client));
    const earlier = this.shown.items;
    let from: Asker = isByPerson ? saying(asker) : quiet;
    const pages = eachListPage(async (cursor) => {
      for (;;) {
        try {
          return await readPage(from, cursor);
        } catch (err) {
          if (cursor === '' || turn !== this.turn) throw err;
          const isWaiting = isPasskeyMissing(err);
          this.set({ rest: isWaiting ? 'waits' : 'failed', problem: isWaiting ? undefined : whyNotLoaded(err) });
          await new Promise<void>((resolve) => { this.next = resolve; });
          this.set({ rest: 'loading' });
          from = saying(this.client);
        }
      }
    }, this.idOf);
    this.come = [];
    const showNext = async (): Promise<void> => {
      const page = await pages.next();
      if (page.done || turn !== this.turn) return;
      const come = [...this.come, ...page.value.items];
      this.come = come;
      const isLast = page.value.nextCursor === undefined;
      this.next = isLast ? undefined : () => {
        this.next = undefined;
        from = quiet;
        this.set({ rest: 'loading' });
        showNext().catch(() => {}); // It is read from its start by now
      };
      // What was shown before stays behind the pages that were read again.
      const ids = new Set(come.map(this.idOf));
      this.set({
        items: isLast ? come : [...come, ...earlier.filter((item) => !ids.has(this.idOf(item)))],
        isLoaded: true,
        isLoading: false,
        rest: isLast ? 'none' : 'more',
        problem: undefined,
        reading: undefined,
      });
    };
    this.reads = isByPerson ? 'by person' : 'by itself';
    this.next = undefined;
    if (!this.shown.isLoaded && !this.shown.reading) this.set({ isLoading: true });
    try {
      await showNext();
      if (turn === this.turn) this.readAt = performance.now();
    } catch (err) {
      if (turn !== this.turn) return;
      this.next = () => void this.load(readPage);
      const { isLoaded: isShown, reading } = this.shown;
      this.set({ isLoading: false, reading: readingAfter({ ...reading, isShown }, err, isChanged) });
    } finally {
      if (turn === this.turn) this.reads = undefined;
    }
  }
}

const NEVER = (): (() => void) => () => {};
const readNothing = (): ShownForgeList<never> => NOTHING;

const lists = new WeakMap<GoodVibesClient, Map<string, PagesOfForge<unknown>>>();

function pagesAt<T>(client: GoodVibesClient, name: string, idOf: (item: T) => string | number): PagesOfForge<T> {
  const ofClient = lists.get(client) ?? new Map<string, PagesOfForge<unknown>>();
  lists.set(client, ofClient);
  const pages = ofClient.get(name) as PagesOfForge<T> | undefined ?? new PagesOfForge<T>(client, idOf);
  ofClient.set(name, pages as PagesOfForge<unknown>);
  return pages;
}

/**
 * `idOf` stays the same function. A list with a `name` is there at once where the same is shown again, and is read
 * again by itself once it is older than a minute. One without is gone with the part of the screen that shows it.
 */
export function useForgeList<T>(idOf: (item: T) => string | number, client: GoodVibesClient | null, name?: string): ForgeList<T> {
  const pages = useMemo(
    () => (client === null ? undefined : name === undefined ? new PagesOfForge<T>(client, idOf) : pagesAt(client, name, idOf)),
    [client, name, idOf],
  );
  const read = pages?.read ?? readNothing;
  const shown = useSyncExternalStore<ShownForgeList<T>>(pages?.subscribe ?? NEVER, read, read);
  return {
    ...shown,
    idOf,
    load: async (readPage, why, asker) => pages?.load(readPage, why, asker),
    goOn: () => pages?.goOn(),
    replace: (item) => {
      const named = client && name !== undefined ? lists.get(client)?.values() : undefined;
      for (const list of (named ? [...named] : [pages]) as readonly (PagesOfForge<T> | undefined)[]) list?.replace(item, idOf);
    },
  };
}
