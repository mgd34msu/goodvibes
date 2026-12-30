/** Waits until nothing is at work in a chat. */
import type { EventSink } from '@goodvibes/kernel';

type Chats = Pick<EventSink, 'getSession' | 'subscribe'>;

/** One that is gone or closed has nothing at work either. */
export function isIdle(sink: Pick<Chats, 'getSession'>, sessionId: string): boolean {
  const session = sink.getSession(sessionId);
  return !session || session.status === 'closed' || (session.status === 'idle' && !session.activeTurnId);
}

export function untilIdle(sink: Chats, sessionId: string): Promise<void> {
  return new Promise((resolve) => {
    const stop = sink.subscribe((envelope) => {
      if (envelope.sessionId === sessionId) look();
    });
    const look = (): void => {
      if (!isIdle(sink, sessionId)) return;
      stop();
      resolve();
    };
    look();
  });
}
