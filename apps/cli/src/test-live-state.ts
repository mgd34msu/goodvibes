import { applyEnvelope, type ClientRuntimeState } from '@goodvibes/client-runtime';
import type { EventEnvelope } from '@goodvibes/contracts';

/**
 * For the clients tests make up: the state after an event, kept the way the real client keeps it.
 * A test may send what happened in a turn without saying that the turn started; it is started here.
 */
export function followEvent(state: ClientRuntimeState, env: EventEnvelope): ClientRuntimeState {
  const apply = (from: ClientRuntimeState, event: EventEnvelope['event']): ClientRuntimeState =>
    applyEnvelope(from, { ...env, event, seq: env.seq === 0 ? 0 : Math.max(env.seq, from.cursor + 1) });
  const { event } = env;
  if (!event.type.startsWith('turn.') || event.type === 'turn.started' || !('turnId' in event) || !event.turnId || !('sessionId' in event) || !event.sessionId) {
    return apply(state, event);
  }
  const { turnId, sessionId } = event;
  if (state.messagesBySession[sessionId]?.some((m) => m.turnId === turnId)) return apply(state, event);
  return apply(apply(state, {
    type: 'turn.started',
    sessionId,
    turnId,
    driverId: 'native',
    userMessageId: `asked-${turnId}`,
    assistantMessageId: 'assistantMessageId' in event ? event.assistantMessageId : `reply-${turnId}`,
  }), event);
}
