/** What a call does in its chat: what was said goes the way of a typed message, and the answers are heard as they are written. */
import { noSuchChat } from '@goodvibes/contracts';
import type { EventSink, ModuleRegistry } from '@goodvibes/kernel';
import type { ChatsOfCalls } from '@goodvibes/mod-voice';
import { requestPrincipalStorage } from './auth-principals.ts';
import { assertPrincipalCanAccessSession } from './principal-isolation.ts';

export function chatsOfCalls({ sink, registry }: { readonly sink: EventSink; readonly registry: ModuleRegistry }): ChatsOfCalls {
  return {
    send: async (sessionId, content) => {
      const sent = await registry.invoke('turn.steer', { sessionId, content });
      if (!sent.ok) throw new Error(sent.message);
      return { isTakenIn: (sent.result as { readonly steeredInPlace?: boolean }).steeredInPlace === true };
    },
    follow: (sessionId, onEvent) => {
      const session = sink.getSession(sessionId);
      if (!session) throw noSuchChat();
      assertPrincipalCanAccessSession(requestPrincipalStorage.getStore(), session);
      // The words of a reply come live first, and once more when they are stored
      const stops = [sink.subscribeLiveDelta, sink.subscribe].map((subscribe) => subscribe.call(sink, (envelope) => {
        if (envelope.sessionId === sessionId) onEvent(envelope.event);
      }));
      return () => { for (const stop of stops) stop(); };
    },
  };
}
