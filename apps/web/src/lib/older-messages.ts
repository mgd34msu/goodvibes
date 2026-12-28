import { useCallback, useEffect, useRef, useState } from 'react';
import type { GoodVibesClient } from '@goodvibes/client-runtime';

export interface OlderMessages {
  readonly isLoading: boolean;
  /** Nothing more came, so that it goes on only when a person asks for it: with `load`, or with another search. */
  readonly hasStopped: boolean;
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
  /** The words that are searched for in all of them. */
  readonly search?: string | undefined;
  readonly onError: (err: unknown) => void;
}): OlderMessages {
  const { client, sessionId, olderCount, wantsAll, search } = params;
  const onErrorRef = useRef(params.onError);
  onErrorRef.current = params.onError;
  const searchRef = useRef(search);
  searchRef.current = search;
  const [status, setStatus] = useState<{
    readonly client: GoodVibesClient | null;
    readonly sessionId: string | undefined;
    readonly isLoading: boolean;
    /** Nothing came while this many messages were missing and this was searched for. */
    readonly stoppedAt?: { readonly olderCount: number; readonly search: string | undefined };
  }>({ client, sessionId, isLoading: false });
  const isCurrent = status.client === client && status.sessionId === sessionId;
  const isLoading = isCurrent && status.isLoading;
  const hasStopped = isCurrent && status.stoppedAt?.olderCount === olderCount && (!search || status.stoppedAt.search === search);

  const load = useCallback(async (): Promise<boolean> => {
    if (!client || !sessionId) return false;
    const setForThis = (next: Pick<typeof status, 'isLoading' | 'stoppedAt'>): void =>
      setStatus((now) => (now.client === client && now.sessionId === sessionId ? { client, sessionId, ...next } : now));
    const stop = (): void => setForThis({ isLoading: false, stoppedAt: { olderCount, search: searchRef.current } });
    setStatus({ client, sessionId, isLoading: true });
    try {
      const came = await client.loadOlderMessages(sessionId);
      if (came) setForThis({ isLoading: false });
      else stop();
      return came;
    } catch (err) {
      stop();
      onErrorRef.current(err);
      return false;
    }
  }, [client, sessionId, olderCount]);

  useEffect(() => {
    if (wantsAll && olderCount > 0 && !isLoading && !hasStopped) void load();
  }, [wantsAll, olderCount, isLoading, hasStopped, load]);

  return { isLoading, hasStopped, load };
}
