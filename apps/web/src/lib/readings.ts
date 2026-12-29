/**
 * How it stands with something a screen reads by itself. A device away from home may need the passkey for it. Only what
 * the person does brings up that question; a reading that starts by itself says that it waits for a press.
 */
import { useEffect, useRef, useState } from 'react';
import { isRefused, refusalOf, whyNotLoaded, type GoodVibesClient, type ProgramRpcCall } from '@goodvibes/client-runtime';
import type { RefusalCode } from '@goodvibes/contracts';
import { askingInTurn, isPasskeyMissing, sayingAwaited, type Asker } from './asking-in-turn.ts';
import { useSwitchings } from './client-store.ts';
import { isRpcNotFound } from './rpc-helpers.ts';
import { isStepUpCancelledError, isStepUpRequiredError, unwrapStepUpRawClient } from './step-up-rpc.ts';
import { useIsShown, useOnChange } from './use-on-change.ts';
import { usePagedList, type PagedList } from './use-paged-list.ts';

export interface Reading {
  /** It was read once, and stays on the screen until it is read again. */
  readonly isShown: boolean;
  readonly problem?: string | undefined;
  /** The part of GoodVibes it comes from is switched off. */
  readonly isOff?: boolean | undefined;
  /** This device or sign-in may not see it. */
  readonly isRefused?: boolean | undefined;
  /** What kind of refusal the problem is, when it was refused. */
  readonly code?: RefusalCode | undefined;
  /** Why it waits for a press; `closed` when the person closed the question for the passkey. */
  readonly waits?: 'unread' | 'changed' | 'unsure' | 'more' | 'search' | 'closed' | undefined;
  /** It is being read, and this is what the person has to do so that the answer comes, such as to unlock 1Password. */
  readonly awaits?: string | undefined;
}

/** By what was read; missing for what has not been answered yet. */
export type Readings = Readonly<Record<string, Reading | undefined>>;

export const READ: Reading = { isShown: true };
const READ_NOT_YET: Reading = { isShown: false };

/** Whether it is known, as it was when it was read last. */
export const isRead = (reading: Reading | undefined): boolean => reading?.isShown === true && reading.problem === undefined;

/** The same, and nothing may have changed since, so that "there is none" is true. */
export const isUpToDate = (reading: Reading | undefined): boolean => isRead(reading) && reading?.waits === undefined;

/** How many there are, for a heading. Nothing for none, which may only mean that they are not read yet. */
export const countOf = (total: number, more = ''): string => (total > 0 ? ` (${total}${more})` : '');

/** After a reading that failed. `isChanged` says that something has changed for sure since the one before. */
export function readingAfter(before: Reading | undefined, err: unknown, isChanged: boolean): Reading {
  const isShown = before?.isShown === true;
  if (isStepUpCancelledError(err)) return { isShown, waits: 'closed' };
  if (!isStepUpRequiredError(err)) {
    return {
      isShown,
      problem: whyNotLoaded(err),
      isOff: isRpcNotFound(err),
      isRefused: isRefused(err, 'FORBIDDEN'),
      code: refusalOf(err),
    };
  }
  if (!isShown) return { isShown, waits: before?.waits ?? 'unread' };
  return { isShown, waits: isChanged || before?.waits === 'changed' ? 'changed' : 'unsure' };
}

/** While it is read: with what the answer waits for, or as it was when it waits for nothing any more. */
export function readingWhile(before: Reading | undefined, awaits: string | undefined): Reading | undefined {
  const { awaits: _no, ...known } = before ?? READ_NOT_YET;
  if (awaits !== undefined) return { ...known, awaits };
  return known.isShown || known.problem !== undefined || known.waits !== undefined ? known : undefined;
}

/**
 * `isByPerson` for a press, which may ask for the passkey; `isChanged` when it is known that something changed; `isOther`
 * when the screen shows something else since the reading before, such as another project.
 */
export interface WhyRead {
  readonly isByPerson?: boolean | undefined;
  readonly isChanged?: boolean | undefined;
  readonly isOther?: boolean | undefined;
}

/**
 * Reads a part of a screen in as many calls as it takes, all of them with `from`. What it throws stands at this part
 * then. False when the screen went on to something else meanwhile and shows nothing of it. `isNewest` says whether a
 * later reading is shown already.
 */
export type ReadPart = (from: Asker, isNewest: () => boolean) => Promise<boolean | void>;

/** For a page that counts what it reads in `turns`, each reading once: false when another one began since. */
export const asNewestOf = (turns: { readonly current: number }, work: (from: Asker) => Promise<void>): ReadPart => async (from) => {
  const turn = turns.current + 1;
  await work(from);
  return turns.current === turn;
};

/** What stands in for something that could not be read beside the rest. Not when only the passkey is missing for it. */
export const insteadOf = <T>(none: T) => (err: unknown): T => {
  if (isPasskeyMissing(err)) throw err;
  return none;
};

interface PartUnderWay {
  /** Which reading began last, and which one is shown. */
  begun: number;
  taken: number;
  /** The person asked, and the answer or the passkey is still to come. */
  isAsked: boolean;
  /** What is read after the answer: something changed since the person asked, or the screen shows something else. */
  next?: { readonly work: ReadPart; readonly isOther: boolean } | undefined;
}

/** A screen that shows several things, each read by itself. What is shown stays when it can't be read again. */
export function useReadings(client: GoodVibesClient | null): {
  readonly readings: Readings;
  readonly read: <T>(
    part: string,
    method: string,
    params: Record<string, unknown>,
    take: (answer: T) => void,
    why?: WhyRead,
  ) => Promise<void>;
  readonly load: (part: string, work: ReadPart, why?: WhyRead) => Promise<void>;
  /** It is known by another answer, or could not be read there. */
  readonly note: (part: string, err?: unknown) => void;
} {
  const [readings, setReadings] = useState<Readings>({});
  const host = useRef({ client, parts: new Map<string, PartUnderWay>() });
  if (host.current.client !== client) host.current = { client, parts: new Map() };
  const isOnScreen = useIsShown();
  useOnChange([client], () => setReadings({}));

  const end = (part: string, err: unknown, isChanged: boolean): void => {
    setReadings((all) => ({ ...all, [part]: err === undefined ? READ : readingAfter(all[part], err, isChanged) }));
  };
  const load = async (part: string, work: ReadPart, { isByPerson: isPressed = false, isChanged = false, isOther = false }: WhyRead = {}): Promise<void> => {
    // Who went to another page meanwhile isn't asked for the passkey there
    const isByPerson = isPressed && isOnScreen.current;
    const at = host.current;
    if (!client || at.client !== client) return;
    const now: PartUnderWay = at.parts.get(part) ?? { begun: 0, taken: 0, isAsked: false };
    at.parts.set(part, now);
    // The answer to the press comes after the passkey, so it holds what a reading by itself would bring now.
    if (now.isAsked) {
      if (isChanged || isOther) now.next = { work, isOther: isOther || now.next?.isOther === true };
      return;
    }
    now.begun += 1;
    now.isAsked = isByPerson;
    const turn = now.begun;
    const isNewest = (): boolean => host.current === at && turn >= now.taken;
    const from = sayingAwaited(isByPerson ? askingInTurn(client, () => { if (!now.next?.isOther) now.next = undefined; }) : unwrapStepUpRawClient(client), (awaits) => {
      if (host.current === at && now.begun === turn) setReadings((all) => ({ ...all, [part]: readingWhile(all[part], awaits) }));
    });
    try {
      const isTaken = await work(from, isNewest);
      if (isTaken !== false && isNewest() && (isTaken === true || now.begun === turn)) {
        now.taken = turn;
        end(part, undefined, false);
      }
    } catch (err) {
      if (host.current === at && now.begun === turn) end(part, err, isChanged);
    }
    if (!isByPerson) return;
    now.isAsked = false;
    const { next } = now;
    now.next = undefined;
    if (next && host.current === at) await load(part, next.work);
  };
  return {
    readings,
    load,
    note: (part, err) => end(part, err, false),
    read: <T>(part: string, method: string, params: Record<string, unknown>, take: (answer: T) => void, why?: WhyRead) => (
      load(part, async (from, isNewest) => {
        const answer = await from.call<T>(method, params);
        if (!isNewest()) return false;
        take(answer);
        return true;
      }, why)
    ),
  };
}

/**
 * Reads when a screen comes up or shows something else, and again whenever `changes` is another one, the connection is back,
 * or a part of GoodVibes was switched on or off somewhere. Another `again` reads it once more, though nothing is known to
 * have changed.
 */
export function useReadingByItself(
  client: GoodVibesClient | null,
  isConnected: boolean,
  changes: number | string | undefined,
  load: (why: WhyRead) => void,
  shown = '',
  again = 0,
): void {
  const before = useRef({ client, changes, shown });
  const switchings = useSwitchings();
  useEffect(() => {
    const isOther = before.current.shown !== shown;
    const isChanged = before.current.client === client && !isOther && before.current.changes !== changes;
    before.current = { client, changes, shown };
    if (isConnected) load({ isChanged, isOther });
  }, [client, isConnected, changes, shown, again, switchings]);
}

/** Tells the page around a tab that the part it reads is switched off. */
export function useModuleOff(reading: Reading | undefined, onModuleOff: () => void): void {
  /** What the tab held when it was opened. The part may have been switched on since, and is read again anyway. */
  const atOpening = useRef<Reading>(undefined);
  useEffect(() => { atOpening.current = reading; }, []);
  useEffect(() => {
    if (reading?.isOff && reading !== atOpening.current) onModuleOff();
  }, [reading]);
}

export interface ListReading<T, A = undefined> {
  readonly list: PagedList<T, A>;
  readonly reading: Reading | undefined;
  /**
   * Reads the list again, and says whether that worked. With `start` it is another list that is wanted, such as another
   * folder, and that begins at once.
   */
  readonly load: (why?: WhyRead, start?: () => Promise<boolean>) => Promise<boolean>;
}

/** A list that is read when the screen comes up, and again as with `useReadingByItself`. */
export function useListReading<T extends { readonly id: string }, A = undefined>(
  client: GoodVibesClient | null,
  isConnected: boolean,
  changes: number | string | undefined,
  readPage: (
    call: ProgramRpcCall,
    page: { readonly query: string; readonly limit: number; readonly offset: number },
  ) => Promise<{ readonly items: readonly T[]; readonly total: number; readonly about?: A | undefined }>,
  /** The person opened this very list with a press, so the first reading may ask for the passkey. */
  isOpenedByPress = false,
  /** Whether all that has changed was changed on this page, which put it into the list. Nothing is said then when only the passkey is missing. */
  isAllShown?: () => Promise<boolean>,
): ListReading<T, A> {
  const [reading, setReading] = useState<Reading>();
  const isOnScreen = useIsShown();
  const switchings = useSwitchings();
  const now = useRef({
    client,
    changes,
    /** Counts the readings; only the newest says how it stands. */
    turn: 0,
    isOpening: isOpenedByPress && isConnected,
    /** The person asked, and the answer or the passkey is still to come. */
    isAsked: false,
    /** Asks for the passkey where it is needed. */
    asker: undefined as Asker | undefined,
    /** This list was refused without the passkey. */
    isLocked: false,
    /** Something changed since the person asked. */
    isDue: false,
    byItself: undefined as Promise<unknown> | undefined,
  }).current;

  const list = usePagedList<T, A>(
    client,
    async (from, page) => {
      const { asker = unwrapStepUpRawClient(from), turn } = now;
      const { call } = sayingAwaited(asker, (awaits) => {
        if (now.client === from && now.turn === turn) setReading((before) => readingWhile(before, awaits));
      });
      const answer = await readPage(call, page);
      if (now.client === from) setReading(READ);
      return answer;
    },
    // What is typed is looked for by itself, and more of the list is read when its end comes into view.
    (err) => {
      now.isLocked ||= isStepUpRequiredError(err);
      setReading((before) => {
        if (!isStepUpRequiredError(err) || !before?.isShown) return readingAfter(before, err, false);
        if (list.query.trim() !== list.shownQuery) return { isShown: true, waits: 'search' };
        // The press that brings what has changed brings the rest too
        return before.waits && before.waits !== 'search' ? before : { isShown: true, waits: 'more' };
      });
    },
    () => now.asker !== undefined && now.isLocked,
  );

  const read = async (
    { isByPerson: isPressed = false, isChanged = false }: WhyRead, start?: () => Promise<boolean>, again = list.reload,
  ): Promise<boolean> => {
    const isByPerson = isPressed && isOnScreen.current;
    if (now.isAsked && !start) {
      now.isDue ||= isChanged;
      return false;
    }
    now.turn += 1;
    const { turn, byItself } = now;
    now.isAsked = isByPerson;
    // The list is read once at a time, and the refusal of the one before must not become the answer to the press.
    if (isByPerson && !start) await byItself?.catch(() => {});
    if (turn !== now.turn) return false;
    now.asker = isByPerson && client ? askingInTurn(client, () => {
      now.isDue = false;
      now.isLocked = true;
    }) : undefined;
    const reload = (start ?? again)();
    if (!isByPerson) now.byItself = reload;
    let hasWorked = true;
    try {
      await reload;
    } catch (err) {
      hasWorked = false;
      now.isLocked ||= isStepUpRequiredError(err);
      const isKnown = isChanged && !isByPerson && isPasskeyMissing(err) && await isAllShown?.() === true;
      if (turn === now.turn) setReading((before) => (isKnown && before ? before : readingAfter(before, err, isChanged)));
    }
    if (!isByPerson || turn !== now.turn) return hasWorked;
    now.isAsked = false;
    now.asker = undefined;
    if (!now.isDue) return hasWorked;
    now.isDue = false;
    void read({});
    return hasWorked;
  };

  useEffect(() => {
    const isOther = now.client !== client;
    const isChanged = now.changes !== changes;
    now.client = client;
    now.changes = changes;
    if (isOther) {
      now.turn += 1;
      now.isOpening = false;
      now.isAsked = false;
      now.asker = undefined;
      now.isLocked = false;
      now.isDue = false;
      now.byItself = undefined;
      setReading(undefined);
    }
    if (!client || !isConnected) return;
    const isByPerson = now.isOpening;
    now.isOpening = false;
    void read({ isByPerson, isChanged });
  }, [client, isConnected, changes, switchings]);

  /** What is shown is known to be right, so a press at its end needs only what follows. */
  const isCurrent = reading?.problem === undefined && (reading?.waits === undefined || reading.waits === 'more');
  return {
    list: {
      ...list,
      loadMore: (isByPerson = false) => {
        if (isByPerson) void read({ isByPerson }, undefined, isCurrent ? list.readOn : list.reload);
        else list.loadMore();
      },
    },
    reading,
    load: (why = { isByPerson: true }, start?) => read(why, start),
  };
}
