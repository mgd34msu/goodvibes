import { goingOn, type MessageRecord, type SessionRecord } from '@goodvibes/contracts';
import { GO_ON_AFTER_PAUSE, type EventSink, type SessionEngine } from '@goodvibes/kernel';
import { replyOf } from './cluster-agent-replies.ts';

/** What the user reads of a message with which a session goes on after a restart. */
export const WORK_GOES_ON = goingOn('GoodVibes was restarted, and the reply goes on');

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
  return { stillToCome: false, lastReply: engine.sink.lastMessage(session.id, (m) => m.role === 'assistant' && !m.isUnasked) };
}

/**
 * The text of a session's last reply, with what was written of it before the user paused it, or wrote something into it. For
 * an agent on another machine it is all it wrote for the same work, since nothing was written to it from here.
 */
export function lastReplyText(sink: EventSink, sessionId: string): string {
  const messages = sink.listMessages(sessionId).filter((m) => m.role !== 'system' && !m.unasked);
  const last = messages.findLastIndex((m) => m.role === 'assistant');
  let text = messages[last]?.content ?? '';
  let turnId = messages[last]?.turnId;
  let jobId = replyOf(messages[last]?.id)?.jobId;
  let hadPause = false;
  for (const message of messages.slice(0, Math.max(last, 0)).reverse()) {
    if (message.role !== 'assistant') {
      hadPause ||= message.content === GO_ON_AFTER_PAUSE;
      if (!hadPause && (turnId === undefined || message.turnId !== turnId)) break;
      jobId = undefined;
      continue;
    }
    const isOfSameWork = jobId !== undefined && replyOf(message.id)?.jobId === jobId;
    if (!hadPause && !isOfSameWork && (turnId === undefined || message.turnId !== turnId)) break;
    ({ turnId } = message);
    jobId = replyOf(message.id)?.jobId;
    hadPause = false;
    text = [message.content.trimEnd(), text].filter(Boolean).join('\n\n');
  }
  return text;
}
