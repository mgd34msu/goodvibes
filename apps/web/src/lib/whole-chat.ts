/** A chat of which all is needed and not only its end, such as one that is compared with another. */
import { useEffect, useRef, useState } from 'react';
import type { GoodVibesClient, MessageHere } from '@goodvibes/client-runtime';
import { useIsSessionCurrent } from './chat-state.ts';
import { useConnectionState, useOlderMessageCount, useSessionMessages, type ClientStore } from './client-store.ts';

export interface WholeChat {
  /** All of them, and from then on as the chat goes on. Missing until they are here. */
  readonly messages: readonly MessageHere[] | undefined;
  /** Why they could not be loaded. */
  readonly problem: unknown;
  readonly loadAgain: () => void;
}

async function loadEarlier(client: GoodVibesClient, sessionId: string, isOver: () => boolean): Promise<void> {
  while (!isOver() && client.getState().olderMessagesBySession?.[sessionId]) {
    // Nothing came because the chat was changed meanwhile, so its end is another one now
    if (!await client.loadOlderMessages(sessionId) && !isOver()) await client.loadBeside(sessionId);
  }
}

/** `isOpenOne`: it is the open chat, whose end the app loads by itself. */
export function useWholeChat(store: ClientStore, sessionId: string | undefined, isOpenOne = false): WholeChat {
  const client = store.getClient();
  const messages = useSessionMessages(store, sessionId);
  const isConnected = useConnectionState(store) === 'connected';
  const isEndHere = useIsSessionCurrent(store, sessionId);
  const isWhole = useOlderMessageCount(store, sessionId) === 0 && isEndHere;
  const [failed, setFailed] = useState<{ readonly sessionId: string; readonly why: unknown }>();
  const [tries, setTries] = useState(0);

  useEffect(() => {
    if (!client || !sessionId || !isConnected || isWhole || (isOpenOne && !isEndHere)) return undefined;
    let isOver = false;
    setFailed(undefined);
    const load: Promise<unknown> = isEndHere ? loadEarlier(client, sessionId, () => isOver) : client.loadBeside(sessionId);
    void load.catch((why: unknown) => { if (!isOver) setFailed({ sessionId, why }); });
    return () => { isOver = true; };
  }, [client, sessionId, isConnected, isEndHere, isWhole, isOpenOne, tries]);

  // After the connection was gone the chat is loaded once more. What was here until then stays meanwhile.
  const here = useRef<{ readonly sessionId: string | undefined; readonly messages: readonly MessageHere[] }>(undefined);
  if (isWhole) here.current = { sessionId, messages };
  return {
    messages: here.current?.sessionId === sessionId ? here.current?.messages : undefined,
    problem: failed?.sessionId === sessionId ? failed?.why : undefined,
    loadAgain: () => setTries((n) => n + 1),
  };
}
