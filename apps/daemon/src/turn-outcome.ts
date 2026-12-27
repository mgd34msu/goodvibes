import type { MessageRecord } from '@goodvibes/contracts';
import type { TurnOutcome } from '@goodvibes/contracts/rpc-parts';
import type { EventSink, SessionEngine } from '@goodvibes/kernel';
import type { CutOffWork } from './cut-off-work.ts';

interface TurnOutcomeDeps {
  readonly sink: EventSink;
  readonly engine: Pick<SessionEngine, 'isCutOffByPause'>;
  readonly cutOffWork: Pick<CutOffWork, 'turnAfter'>;
}

/** What was written of a reply, without the reason it failed for, which stands under it. */
function writtenOf({ content, error, deliveryState }: MessageRecord): string {
  if (deliveryState !== 'failed' || !error) return content;
  if (content === `Error: ${error}`) return '';
  const reason = `\n\n> **Error:** ${error}`;
  return content.endsWith(reason) ? content.slice(0, -reason.length) : content;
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
    replies: replies.map((reply) => ({ turnId: reply.turnId ?? reply.id, messageId: reply.id, content: writtenOf(reply) })),
    ...more,
  });
  if (isQueued(messageId)) return as('waiting');
  const message = sink.getMessage(messageId);
  if (message?.sessionId !== sessionId) return as('gone');
  for (let { turnId } = message; turnId !== undefined;) {
    const after = await cutOffWork.turnAfter(sessionId, turnId);
    const reply = sink.replyOfTurn(sessionId, turnId);
    if (!reply) return as('gone');
    replies.push(reply);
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
