import type { MessageRecord, SessionRecord } from '@goodvibes/contracts';
import type { EventSink } from '@goodvibes/kernel';

/** What a session hears when it goes on with work that a restart cut off. */
export const GO_ON_AFTER_RESTART =
  'GoodVibes was restarted while you worked on this. Go on from where you stopped, and do not do again what is already done.';

/** What a session hears when it goes on with work that a pause cut off. */
export const GO_ON_AFTER_PAUSE =
  'You were paused while you worked on this. Go on from where you stopped, and do not do again what is already done.';

/**
 * Where a session stands whose work a restart may have cut off. `stillToCome`: its turn had not begun yet and begins
 * by itself, or it waits and goes on when it is woken. Otherwise `lastReply` is how far it got.
 */
export function leftOff(
  sink: EventSink,
  session: SessionRecord,
): { readonly stillToCome: boolean; readonly lastReply?: MessageRecord | undefined } {
  if (session.activeTurnId || session.status === 'suspended') return { stillToCome: true };
  return { stillToCome: false, lastReply: sink.listMessages(session.id).findLast((m) => m.role === 'assistant') };
}
