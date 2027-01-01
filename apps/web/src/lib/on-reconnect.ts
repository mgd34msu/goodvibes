import type { GoodVibesClient } from '@goodvibes/client-runtime';

/** Runs `again` each time the connection has come back, until what it returns is called. */
export function whenBack(client: GoodVibesClient, again: () => void): () => void {
  let isConnected = client.getState().connection === 'connected';
  return client.subscribeState(({ connection }) => {
    const wasConnected = isConnected;
    isConnected = connection === 'connected';
    if (isConnected && !wasConnected) again();
  });
}
