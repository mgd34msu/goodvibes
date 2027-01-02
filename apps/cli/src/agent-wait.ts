/** `goodvibes ps wait`: waits until an agent is no longer at work, and says how its work ended. */
import { stateWords, type GoodVibesClient } from '@goodvibes/client-runtime';
import { isOnlyWatched, watchOutsideAgents } from '@goodvibes/client-runtime/agent-list';
import { isAtWork, type FleetNodeRecord, type MessageRecord, type SessionRecord } from '@goodvibes/contracts';
import { endAsInterrupted, endSignals } from '@goodvibes/sandbox';

interface Ending {
  readonly code: number;
  /** In a sentence. */
  readonly text: string;
  /** Missing when the work was done. */
  readonly stopReason?: 'cancelled' | 'disconnected' | 'failed' | 'timeout' | undefined;
}

type State = FleetNodeRecord['status'] | 'removed';

interface Chat {
  readonly session: Pick<SessionRecord, 'status'>;
  readonly messages?: readonly MessageRecord[];
}

/** How the work of an agent ended that is in this state. Nothing when it goes on with the next message already. */
async function endingOf(client: GoodVibesClient, agent: FleetNodeRecord, state: State): Promise<Ending | undefined> {
  const { label, sessionId } = agent;
  // One that was started outside GoodVibes leaves the list when it ends, and nobody knows how it did.
  if (state === 'removed') {
    return isOnlyWatched(agent)
      ? { code: 0, text: `"${label}" is no longer at work.` }
      : { code: 130, text: `"${label}" was removed before it was done.`, stopReason: 'cancelled' };
  }
  const chat = sessionId === undefined
    ? undefined
    : await client.call<Chat>('session.detail', { sessionId, maxChars: 1 }, { isRepeatable: true }).catch(() => undefined);
  if (chat?.session.status === 'running' || chat?.session.status === 'waiting_approval') return undefined;
  // An agent that rests doesn't say why. Its last reply does.
  const reply = chat?.messages?.findLast(({ role }) => role === 'assistant');
  if (state === 'error' || reply?.deliveryState === 'failed') {
    return { code: 1, text: reply?.error ? `"${label}" failed: ${reply.error}` : `"${label}" failed.`, stopReason: 'failed' };
  }
  if (reply?.deliveryState === 'cancelled') return { code: 130, text: `"${label}" was stopped.`, stopReason: 'cancelled' };
  return { code: 0, text: `"${label}" is no longer at work: ${stateWords(state)}.` };
}

/** `find` gives the agent, or why there is none to wait for. `wasAtWork` false: it had ended already. */
export async function waitForAgent(
  client: GoodVibesClient,
  find: () => Promise<FleetNodeRecord | { readonly problem: string }>,
  timeoutMs: number | undefined,
): Promise<{ readonly problem: string } | (Ending & { readonly agent: FleetNodeRecord; readonly wasAtWork: boolean })> {
  let over = Promise.withResolvers<State | Ending>();
  let agent: FleetNodeRecord | undefined;
  /** What was told before it was known which agent is meant. */
  const early: Array<{ readonly isOf: (one: FleetNodeRecord) => boolean; readonly state: State }> = [];
  const tell = (state: State, isOf: (one: FleetNodeRecord) => boolean): void => {
    if (!agent) early.push({ isOf, state });
    else if (isOf(agent) && (state === 'removed' || !isAtWork({ status: state }))) over.resolve(state);
  };
  // Before the list is asked for, so that nothing is missed that happens in between.
  const unsubEvents = client.subscribeEvents(({ event }) => {
    if (event.type === 'fleet.upserted') tell(event.node.status, ({ id }) => id === event.node.id);
    else if (event.type === 'fleet.removed') tell('removed', ({ id }) => id === event.nodeId);
    else if (event.type === 'session.deleted') tell('removed', ({ sessionId }) => sessionId === event.sessionId);
  });
  const unsubState = client.subscribeState(({ connection }) => {
    if (connection === 'disconnected') over.resolve({ code: 3, text: 'The connection to GoodVibes was lost while waiting.', stopReason: 'disconnected' });
  });
  const onSignal = (signal: NodeJS.Signals): void => {
    endAsInterrupted(signal);
    over.resolve({ code: 130, text: 'Stopped waiting. The agent goes on.', stopReason: 'cancelled' });
  };
  for (const signal of endSignals()) process.on(signal, onSignal);
  const timer = timeoutMs && timeoutMs > 0
    ? setTimeout(() => over.resolve({ code: 124, text: 'The time is over. The agent is not done and goes on.', stopReason: 'timeout' }), timeoutMs)
    : undefined;
  let endWatch: (() => void) | undefined;
  try {
    const found = await find();
    if ('problem' in found) return found;
    agent = found;
    const wasAtWork = isAtWork(found);
    if (!wasAtWork) over.resolve(found.status);
    for (const { state, isOf } of early) tell(state, isOf);
    if (wasAtWork && isOnlyWatched(found)) endWatch = watchOutsideAgents(client);
    for (;;) {
      const ended = await over.promise;
      // What happens from here on counts for the next round.
      over = Promise.withResolvers();
      const ending = typeof ended === 'string' ? await endingOf(client, found, ended) : ended;
      if (ending) return { agent: found, wasAtWork, ...ending };
    }
  } finally {
    endWatch?.();
    clearTimeout(timer);
    for (const signal of endSignals()) process.off(signal, onSignal);
    unsubEvents();
    unsubState();
  }
}
