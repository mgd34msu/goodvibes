/** Nothing is told by itself of the assistant's agents that are on the user's other computers, so its chat asks for them. */
import { useEffect } from 'react';
import { agentsToAskFor, type GoodVibesClient } from '@goodvibes/client-runtime';
import { useClientStore, type ClientStore } from './client-store.ts';
import { unwrapStepUpRawClient } from './step-up-rpc.ts';

/** Keeps how these agents stand while the chat `sessionId` of the assistant is shown. For any other chat that is undefined. */
export function useAgentsElsewhere(client: GoodVibesClient | null, store: ClientStore, isConnected: boolean, sessionId: string | undefined): void {
  const wanted = useClientStore(store, (state) => (sessionId === undefined ? '' : agentsToAskFor(state, sessionId).join(' ')));
  const changes = useClientStore(store, (state) => state.listChanges?.assistant);
  useEffect(() => {
    if (!client || !isConnected || sessionId === undefined || !wanted) return;
    unwrapStepUpRawClient(client).loadAgentsElsewhere(sessionId, wanted.split(' ')).catch(() => { /* They stand as they did, and are asked for again with the next change */ });
  }, [client, isConnected, sessionId, wanted, changes]);
}
