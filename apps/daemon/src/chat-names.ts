/** A chat that has no name yet gets one from the first message that is written in it. */
import { isWrittenByUser } from '@goodvibes/contracts';
import { UNNAMED_SESSION } from '@goodvibes/kernel';
import type { DaemonContext } from './daemon-context.ts';
import { conversationTitle } from './turn-driver.ts';

export function nameChats({ sink, engine }: Pick<DaemonContext, 'sink' | 'engine'>): void {
  sink.subscribe(({ event }) => {
    if (event.type !== 'message.upserted' || !isWrittenByUser(event.message)) return;
    const { message } = event;
    const isUnnamed = (): boolean => {
      const session = sink.getSession(message.sessionId);
      return session?.title === UNNAMED_SESSION && session.status !== 'closed';
    };
    const title = isUnnamed() ? conversationTitle(UNNAMED_SESSION, () => [message]) : undefined;
    if (title) sink.whenAllTold(() => { if (isUnnamed()) engine.updateSession(message.sessionId, { title }); });
  });
}
