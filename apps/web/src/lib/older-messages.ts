import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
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
  readonly isAtEnd: () => boolean;
  readonly onError: (err: unknown) => void;
}): OlderMessages & {
  readonly loadNearTop: () => void;
  /** The session's messages once `isEnough` of them are loaded, or null when they cannot be loaded. */
  readonly messagesWith: (isEnough: (messages: readonly MessageRecord[]) => boolean) => Promise<readonly MessageRecord[] | null>;
} {
  const { client, sessionId, messages, olderCount, scrollRef, isAtEnd } = params;
  const { isLoading, hasStopped, load } = useOlderMessages(params);

  const loadNearTop = (): void => {
    const box = scrollRef.current;
    if (!box || olderCount === 0 || isLoading || hasStopped) return;
    const above = isAtEnd() ? box.scrollHeight - box.clientHeight : box.scrollTop;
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

/** Keeps the match a person looks at when older messages bring matches before it. */
export function useKeptMatch(query: string, matches: readonly string[], move: (by: number) => void): void {
  const [seen, setSeen] = useState({ query, first: matches[0] });
  if (seen.query === query && seen.first === matches[0]) return;
  const by = seen.query === query && seen.first !== undefined ? matches.indexOf(seen.first) : 0;
  setSeen({ query, first: matches[0] });
  if (by > 0) move(by);
}
