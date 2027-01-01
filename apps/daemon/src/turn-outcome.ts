import { writtenOf, type MessageRecord } from '@goodvibes/contracts';
import type { TurnOutcome } from '@goodvibes/contracts/chunked-rpc';
import type { EventSink, SessionEngine } from '@goodvibes/kernel';
import type { CutOffWork } from './interrupted-work-resume.ts';

interface TurnOutcomeDeps {
  readonly sink: EventSink;
  readonly engine: Pick<SessionEngine, 'isCutOffByPause'>;
  readonly cutOffWork: Pick<CutOffWork, 'turnAfter'>;
}

/**
 * How the reply to a message stands, with those that went on with it. For a client that was away while the events said it.
 * While GoodVibes starts it waits, because only then is it known which of the replies that were cut off go on.
 */
export async function turnOutcome({ sink, engine, cutOffWork }: TurnOutcomeDeps, sessionId: string, messageId: string): Promise<TurnOutcome> {
  const isQueued = (id: string): boolean => sink.listQueued(sessionId).some((item) => item.id === id);
  const replies: MessageRecord[] = [];
  const as = (state: TurnOutcome['state'], more: Pick<TurnOutcome, 'error' | 'isCutOff'> = {}): TurnOutcome => ({
    state,
    replies: replies.map((reply) => ({ turnId: reply.turnId ?? reply.id, messageId: reply.id, content: writtenOf(reply), ...(reply.tools?.length ? { tools: reply.tools } : {}) })),
    ...more,
  });
  if (isQueued(messageId)) return as('waiting');
  const message = sink.getMessage(messageId);
  if (message?.sessionId !== sessionId) return as('gone');
  for (let { turnId } = message; turnId !== undefined;) {
    const after = await cutOffWork.turnAfter(sessionId, turnId);
    const parts = sink.partsOfReply(sessionId, turnId);
    const reply = parts.at(-1);
    if (!reply) return as('gone');
    // One that was written into the reply is answered below it.
    const below = turnId === message.turnId ? parts.filter(({ createdAt }) => createdAt >= message.createdAt) : [];
    replies.push(...(below.length > 0 ? below : parts));
    // One whose session waits for a signal or a time is written so far.
    if (sink.getSession(sessionId)?.activeTurnId === turnId || reply.deliveryState === 'streaming') return as('running');
    if (reply.deliveryState === 'failed') return as('failed', { error: reply.error });
    if (reply.deliveryState !== 'cancelled') return as('completed');
    if (engine.isCutOffByPause(sessionId, turnId)) return as('waiting');
    const next = after ?? sink.turnResumedFrom(sessionId, turnId) ?? (reply.isSteered ? sink.sentAfter(reply)?.turnId : undefined);
    if (next === undefined) {
      // The instruction it was stopped for comes next.
      if (reply.isSteered && sink.listQueued(sessionId).length > 0) return as('waiting');
      return as('cancelled', sink.wasCutOff(sessionId, turnId) ? { isCutOff: true } : {});
    }
    turnId = next;
  }
  return as('gone');
}
