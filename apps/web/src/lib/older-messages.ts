import { useCallback, useEffect, useRef, useState } from 'react';
import type { GoodVibesClient } from '@goodvibes/client-runtime';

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
