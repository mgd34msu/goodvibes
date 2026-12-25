import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import type { MessageRecord } from '@goodvibes/contracts';

/** How many screens above the shown messages stay loaded while a person scrolls up. */
const SCREENS_AHEAD = 2;

export interface OlderMessages {
  readonly isLoading: boolean;
  /** Loads the next part. False when nothing came. */
  readonly load: () => Promise<boolean>;
}

/** A large session opens with its newest messages. This loads the ones before, part by part, and all of them while `wantsAll`. */
export function useOlderMessages(params: {
  readonly client: GoodVibesClient | null;
  readonly sessionId: string | undefined;
  /** How many messages are not loaded. */
  readonly olderCount: number;
  readonly wantsAll: boolean;
  readonly onError: (err: unknown) => void;
}): OlderMessages & { readonly hasStopped: boolean } {
  const { client, sessionId, olderCount, wantsAll } = params;
  const onErrorRef = useRef(params.onError);
  onErrorRef.current = params.onError;
  const [status, setStatus] = useState<{
    readonly client: GoodVibesClient | null;
    readonly sessionId: string | undefined;
    readonly isLoading: boolean;
    /** Nothing came while this many messages were missing, so only a person tries again. */
    readonly stoppedAt?: number;
  }>({ client, sessionId, isLoading: false });
  const isCurrent = status.client === client && status.sessionId === sessionId;
  const isLoading = isCurrent && status.isLoading;
  const hasStopped = isCurrent && status.stoppedAt === olderCount;

  const load = useCallback(async (): Promise<boolean> => {
    if (!client || !sessionId) return false;
    const setForThis = (next: { readonly isLoading: boolean; readonly stoppedAt?: number }): void =>
      setStatus((now) => (now.client === client && now.sessionId === sessionId ? { client, sessionId, ...next } : now));
    setStatus({ client, sessionId, isLoading: true });
    try {
      const came = await client.loadOlderMessages(sessionId);
      setForThis(came ? { isLoading: false } : { isLoading: false, stoppedAt: olderCount });
      return came;
    } catch (err) {
      setForThis({ isLoading: false, stoppedAt: olderCount });
      onErrorRef.current(err);
      return false;
    }
  }, [client, sessionId, olderCount]);

  useEffect(() => {
    if (wantsAll && olderCount > 0 && !isLoading && !hasStopped) void load();
  }, [wantsAll, olderCount, isLoading, hasStopped, load]);

  return { isLoading, hasStopped, load };
}

/** The older messages of the chat: they load before a person scrolling up gets to them. */
export function useChatHistory(params: {
  readonly client: GoodVibesClient | null;
  readonly sessionId: string | undefined;
  readonly messages: readonly MessageRecord[];
  readonly olderCount: number;
  readonly wantsAll: boolean;
  readonly scrollRef: RefObject<HTMLElement | null>;
  readonly pinnedToBottomRef: RefObject<boolean>;
  readonly onError: (err: unknown) => void;
}): OlderMessages & {
  readonly loadNearTop: () => void;
  /** The session's messages once `isEnough` of them are loaded, or null when they cannot be loaded. */
  readonly messagesWith: (isEnough: (messages: readonly MessageRecord[]) => boolean) => Promise<readonly MessageRecord[] | null>;
} {
  const { client, sessionId, messages, olderCount, scrollRef, pinnedToBottomRef } = params;
  const { isLoading, hasStopped, load } = useOlderMessages(params);

  const loadNearTop = (): void => {
    const box = scrollRef.current;
    if (!box || olderCount === 0 || isLoading || hasStopped) return;
    const above = pinnedToBottomRef.current ? box.scrollHeight - box.clientHeight : box.scrollTop;
    if (above < box.clientHeight * SCREENS_AHEAD) void load();
  };
  const loadNearTopRef = useRef(loadNearTop);
  loadNearTopRef.current = loadNearTop;
  useEffect(() => loadNearTopRef.current(), [messages.length, olderCount, isLoading]);

  const messagesWith = async (
    isEnough: (list: readonly MessageRecord[]) => boolean,
  ): Promise<readonly MessageRecord[] | null> => {
    if (olderCount === 0 || !client || !sessionId) return messages;
    for (;;) {
      const state = client.getState();
      const list = state.messagesBySession[sessionId] ?? [];
      if (!state.olderMessagesBySession?.[sessionId] || isEnough(list)) return list;
      if (!(await load())) return null;
    }
  };

  return { isLoading, load, loadNearTop, messagesWith };
}

export interface MessageWindow {
  readonly start: number;
  readonly end: number;
}

/** The rows a long chat renders, by their places in `messages`. Older messages put before them move the places along. */
export function useMessageWindow(
  messages: readonly MessageRecord[],
  size: number,
): readonly [MessageWindow, (next: MessageWindow) => void] {
  const firstIdRef = useRef(messages[0]?.id);
  firstIdRef.current = messages[0]?.id;
  const [kept, setKept] = useState<MessageWindow & { readonly firstId: string | undefined }>({
    start: 0,
    end: size,
    firstId: messages[0]?.id,
  });
  const moved = kept.firstId === messages[0]?.id ? 0 : Math.max(0, messages.findIndex((m) => m.id === kept.firstId));
  const shown = useMemo(() => ({ start: kept.start + moved, end: kept.end + moved }), [kept, moved]);
  const show = useCallback((next: MessageWindow): void => {
    const firstId = firstIdRef.current;
    setKept((now) => (now.start === next.start && now.end === next.end && now.firstId === firstId ? now : { ...next, firstId }));
  }, []);
  return [shown, show];
}

function isInSight(row: HTMLElement | null | undefined, box: DOMRect): boolean {
  const place = row?.getBoundingClientRect();
  return place !== undefined && place.bottom > box.top && place.top < box.bottom;
}

/** The place in `messages` of the topmost row in sight, or -1 when none is drawn there. */
export function firstInSight(
  messages: readonly MessageRecord[],
  box: HTMLElement,
  rows: Readonly<Record<string, HTMLElement | null>>,
): number {
  const place = box.getBoundingClientRect();
  return messages.findIndex(({ id }) => isInSight(rows[id], place));
}

/** Brings a row that is out of sight to the top of the box, at once or as soon as it is drawn: until then its place is only estimated. */
export function useRowInSight(
  scrollRef: RefObject<HTMLElement | null>,
  rowsRef: RefObject<Record<string, HTMLElement | null>>,
): (id: string) => void {
  const idRef = useRef<string | null>(null);
  const bring = useCallback((): void => {
    const row = idRef.current === null ? null : rowsRef.current[idRef.current];
    if (!row || !scrollRef.current) return;
    idRef.current = null;
    if (!isInSight(row, scrollRef.current.getBoundingClientRect())) row.scrollIntoView({ behavior: 'auto', block: 'start' });
  }, [scrollRef, rowsRef]);
  useLayoutEffect(bring);
  return useCallback((id: string): void => {
    idRef.current = id;
    bring();
  }, [bring]);
}

/** Keeps the row a person looks at in its place when older messages are put above it. */
export function useKeptPlace(
  messages: readonly MessageRecord[],
  scrollRef: RefObject<HTMLElement | null>,
  rowsRef: RefObject<Record<string, HTMLElement | null>>,
): void {
  const firstId = messages[0]?.id;
  const shownFirstIdRef = useRef(firstId);
  const placeRef = useRef<{ readonly id: string; readonly top: number } | null>(null);
  const box = scrollRef.current;
  const before = shownFirstIdRef.current;
  // The page still shows the rows as they were, so this is the last moment to see where they are.
  if (box && before !== undefined && before !== firstId && !placeRef.current && messages.some((m) => m.id === before)) {
    const id = messages[firstInSight(messages, box, rowsRef.current)]?.id;
    const row = id === undefined ? undefined : rowsRef.current[id];
    if (id !== undefined && row) placeRef.current = { id, top: row.getBoundingClientRect().top };
  }
  useLayoutEffect(() => {
    shownFirstIdRef.current = firstId;
    const place = placeRef.current;
    placeRef.current = null;
    const row = place && rowsRef.current[place.id];
    if (row && scrollRef.current) scrollRef.current.scrollTop += row.getBoundingClientRect().top - place.top;
  }, [firstId, rowsRef, scrollRef]);
}

/** Keeps the match a person looks at when older messages bring matches before it. */
export function useKeptMatch(query: string, matches: readonly string[], move: (by: number) => void): void {
  const [seen, setSeen] = useState({ query, first: matches[0] });
  if (seen.query === query && seen.first === matches[0]) return;
  const by = seen.query === query && seen.first !== undefined ? matches.indexOf(seen.first) : 0;
  setSeen({ query, first: matches[0] });
  if (by > 0) move(by);
}
