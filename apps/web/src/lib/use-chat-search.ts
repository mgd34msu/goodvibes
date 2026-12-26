import { useCallback, useEffect, useRef, useState } from 'react';
import { searchChats, searchProblem, type GoodVibesClient } from '@goodvibes/client-runtime';
import type { FoundChat } from '@goodvibes/contracts/search-text';

/** Few at first, because other things stand below them. */
const FIRST_CHATS = 8;
const MORE_CHATS = 25;
const TYPING_PAUSE_MS = 120;

export interface ChatSearch {
  /** The words these chats belong to. They follow what is typed after a short pause. */
  readonly query: string;
  readonly chats: readonly FoundChat[];
  /** How many more there are. */
  readonly left: number;
  readonly problem?: string | undefined;
  readonly showMore: () => void;
}

interface Shown {
  readonly query: string;
  readonly chats: readonly FoundChat[];
  readonly read: number;
  readonly total: number;
  readonly problem?: string | undefined;
}

const NOTHING: Shown = { query: '', chats: [], read: 0, total: 0 };

/** The chats whose title or messages hold the typed words, some at a time. */
export function useChatSearch(client: GoodVibesClient | null, typed: string): ChatSearch {
  const [shown, setShown] = useState(NOTHING);
  // The pages of one search. What comes for another one is not wanted any more.
  const search = useRef<{ isReading: boolean; readonly signal: AbortSignal } | null>(null);
  const query = typed.trim();

  const read = useCallback((from: GoodVibesClient, before: Shown, limit: number): void => {
    const own = search.current;
    if (!own || own.isReading) return;
    own.isReading = true;
    void searchChats(from, before.query, { offset: before.read, limit, signal: own.signal }).then(({ chats, total }) => {
      if (own.signal.aborted) return;
      const known = new Set(before.chats.map(({ sessionId }) => sessionId));
      const readNow = before.read + chats.length;
      setShown({
        query: before.query,
        chats: [...before.chats, ...chats.filter(({ sessionId }) => !known.has(sessionId))],
        read: readNow,
        total: chats.length > 0 ? total : readNow,
      });
    }).catch((err: unknown) => {
      if (!own.signal.aborted) setShown({ ...before, problem: searchProblem(err) });
    }).finally(() => { own.isReading = false; });
  }, []);

  useEffect(() => {
    if (!client || !query) {
      setShown(NOTHING);
      return;
    }
    const ending = new AbortController();
    search.current = { isReading: false, signal: ending.signal };
    const pause = setTimeout(() => read(client, { ...NOTHING, query }, FIRST_CHATS), TYPING_PAUSE_MS);
    return () => {
      clearTimeout(pause);
      search.current = null;
      ending.abort();
    };
  }, [client, query, read]);

  const showMore = useCallback((): void => {
    if (client) read(client, shown, MORE_CHATS);
  }, [client, read, shown]);
  return { query: shown.query, chats: shown.chats, left: Math.max(0, shown.total - shown.read), problem: shown.problem, showMore };
}
