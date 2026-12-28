import { Suspense, type ReactNode } from 'react';
import type { ClientRuntimeState } from '@goodvibes/client-runtime';
import {
  useClientState,
  useOlderMessageCount,
  useSessionMessages,
  type ClientStore,
} from '../lib/client-store.ts';
import { lazy } from '../lib/lazy-part.ts';
import { useOlderMessages } from '../lib/older-messages.ts';
import { errMsg } from '../lib/rpc-helpers.ts';

const ArtifactsPanel = lazy(() =>
  import('../components/ArtifactsPanel.tsx').then((m) => ({ default: m.ArtifactsPanel })),
);

export function ClientStateBridge(props: {
  readonly store: ClientStore;
  readonly children: (state: ClientRuntimeState) => ReactNode;
}): ReactNode {
  const state = useClientState(props.store);
  return props.children(state);
}

export function ArtifactsPanelBridge(props: {
  readonly store: ClientStore;
  readonly sessionId: string | undefined;
  readonly activeCwd?: string | undefined;
  readonly onClose: () => void;
  readonly onNotify: (msg: string, tone?: 'info' | 'success' | 'error') => void;
}) {
  const messages = useSessionMessages(props.store, props.sessionId);
  const olderCount = useOlderMessageCount(props.store, props.sessionId);
  const { isLoading, hasStopped, load } = useOlderMessages({
    client: props.store.getClient(),
    sessionId: props.sessionId,
    olderCount,
    wantsAll: true,
    onError: (err) => props.onNotify(errMsg(err), 'error'),
  });
  return (
    <Suspense fallback={null}>
      <ArtifactsPanel
        open
        client={props.store.getClient()}
        messages={messages}
        isLoading={isLoading}
        onLoadRest={hasStopped && olderCount > 0 ? () => void load() : undefined}
        activeCwd={props.activeCwd}
        onClose={props.onClose}
        onNotify={props.onNotify}
      />
    </Suspense>
  );
}
