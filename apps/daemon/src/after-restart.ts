import { firstChars, lastChars, type MessageRecord, type SessionRecord } from '@goodvibes/contracts';
import { GO_ON_AFTER_PAUSE, type EventSink, type SessionEngine } from '@goodvibes/kernel';

/** What a session hears when it goes on with work that a restart cut off. */
export const GO_ON_AFTER_RESTART =
  'GoodVibes was restarted while you worked on this. Go on from where you stopped, and do not do again what is already done.';

/**
 * Where a session stands whose work a restart may have cut off. `stillToCome`: its turn had not begun yet and begins
 * by itself, it waits and goes on when it is woken, or it is paused. Otherwise `lastReply` is how far it got.
 */
export function leftOff(
  engine: SessionEngine,
  session: SessionRecord,
): { readonly stillToCome: boolean; readonly lastReply?: MessageRecord | undefined } {
  if (session.activeTurnId || session.status === 'suspended' || engine.isCutOffByPause(session.id)) return { stillToCome: true };
  return { stillToCome: false, lastReply: engine.sink.listMessages(session.id).findLast((m) => m.role === 'assistant') };
}

/** What an agent gets of the text another one has written for it: all, or the beginning and the end. */
export function shortenAgentText(text: string): string {
  if (text.length <= 32 * 1024) return text;
  const head = firstChars(text, 18 * 1024);
  const tail = lastChars(text, 12 * 1024);
  return `${head}\n\n... [${text.length - 30 * 1024} chars omitted] ...\n\n${tail}`;
}

/** The text of a session's last reply, with what was written of it before the user paused it. */
export function lastReplyText(sink: EventSink, sessionId: string): string {
  const messages = sink.listMessages(sessionId).filter((m) => m.role !== 'system');
  let at = messages.findLastIndex((m) => m.role === 'assistant');
  let text = messages[at]?.content ?? '';
  while (messages[at - 1]?.content === GO_ON_AFTER_PAUSE && messages[at - 2]?.role === 'assistant') {
    at -= 2;
    text = [messages[at]?.content.trimEnd(), text].filter(Boolean).join('\n\n');
  }
  return text;
}
