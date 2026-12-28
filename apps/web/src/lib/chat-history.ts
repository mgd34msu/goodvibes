/** Going back in the open chat, by scrolling and by its search. */
import { useEffect, useRef, useState, type RefObject } from 'react';
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import type { MessageRecord } from '@goodvibes/contracts';
import { useOlderMessages, type OlderMessages } from './older-messages.ts';

/** How many screens above the shown messages stay loaded while a person scrolls up. */
const SCREENS_AHEAD = 2;

/** The older messages of the chat: they load before a person scrolling up gets to them. */
export function useChatHistory(params: {
  readonly client: GoodVibesClient | null;
  readonly sessionId: string | undefined;
  readonly messages: readonly MessageRecord[];
  readonly olderCount: number;
  readonly wantsAll: boolean;
  readonly search: string;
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

  return { isLoading, hasStopped, load, loadNearTop, messagesWith };
}

/** Keeps the match a person looks at when older messages bring matches before it. */
export function useKeptMatch(query: string, matches: readonly string[], move: (by: number) => void): void {
  const [seen, setSeen] = useState({ query, first: matches[0] });
  if (seen.query === query && seen.first === matches[0]) return;
  const by = seen.query === query && seen.first !== undefined ? matches.indexOf(seen.first) : 0;
  setSeen({ query, first: matches[0] });
  if (by > 0) move(by);
}
