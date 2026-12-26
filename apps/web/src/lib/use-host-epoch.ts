import { useEffect, useRef } from 'react';
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import { useIsThere } from './use-on-change.ts';

export interface HostEpochToken {
  readonly client: GoodVibesClient | null;
  readonly epoch: number;
}

export interface HostEpochGuard {
  /** Capture the active (client, epoch) pair before starting an async RPC. */
  readonly capture: () => HostEpochToken;
  /** True iff mounted, client reference is unchanged, and epoch has not advanced. */
  readonly isCurrent: (token: HostEpochToken) => boolean;
}

/**
 * Shared staleness guard for operator panels across host switches and session switches.
 * Advances the epoch and invokes `onReset` whenever `client` or `scopeKey` changes, and
 * invalidates all in-flight completions on unmount so stale Host A responses never bleed into Host B.
 * What comes back while another tab is shown still counts.
 */
export function useHostEpoch(
  client: GoodVibesClient | null,
  scopeKey?: string | undefined,
  onReset?: (() => void) | undefined,
): HostEpochGuard {
  const epochRef = useRef(0);
  const mountedRef = useIsThere(() => { epochRef.current += 1; });
  const clientRef = useRef<GoodVibesClient | null>(client);
  const prevClientRef = useRef<GoodVibesClient | null>(client);
  const prevScopeRef = useRef<string | undefined>(scopeKey);
  const onResetRef = useRef(onReset);

  clientRef.current = client;
  onResetRef.current = onReset;

  useEffect(() => {
    if (prevClientRef.current !== client || prevScopeRef.current !== scopeKey) {
      // Nothing on the page is from another computer yet when it gets its first client.
      const isFirst = !prevClientRef.current && prevScopeRef.current === scopeKey;
      prevClientRef.current = client;
      prevScopeRef.current = scopeKey;
      epochRef.current += 1;
      if (!isFirst) onResetRef.current?.();
    }
  }, [client, scopeKey]);

  const guardRef = useRef<HostEpochGuard | null>(null);
  if (!guardRef.current) {
    guardRef.current = {
      capture: (): HostEpochToken => ({
        client: clientRef.current,
        epoch: epochRef.current,
      }),
      isCurrent: (token: HostEpochToken): boolean =>
        mountedRef.current
        && clientRef.current === token.client
        && epochRef.current === token.epoch,
    };
  }

  return guardRef.current;
}
