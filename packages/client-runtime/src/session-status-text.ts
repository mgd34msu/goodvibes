/** What a screen says of a session from the state. Keeping the state needs none of this, so the web app gets it with the chat. */
import {
  mayCall,
  type AgentRunRecord,
  type FleetNodeRecord,
  type LimitedRights,
  type MessageRecord,
  type NextMessageSuggestion,
  type OneUseSecretPromptRecord,
  type SessionRecord,
} from '@goodvibes/contracts';
import { agentOfCall, startedSessions } from '@goodvibes/contracts/message-parts';
import { nameProgramWork } from '@goodvibes/contracts/programs';
import { getOwn, type ClientRuntimeState } from './state-reducer.ts';

/** What the lists of sessions say of one whose agent waits for a secret. */
export const SECRET_WANTED = 'Waiting for a secret';

/** How a request for a secret ended that wasn't answered in this window. */
export const secretEndText = (status: Exclude<OneUseSecretPromptRecord['status'], 'pending'>): string =>
  ({ submitted: 'given somewhere else', expired: 'the time ran out', cancelled: 'no longer wanted' })[status];

/** The first secret that is asked for in a session, by its agent or by one that agent started. */
export function secretPromptIn(
  prompts: readonly OneUseSecretPromptRecord[],
  sessionId: string | undefined,
): OneUseSecretPromptRecord | undefined {
  return sessionId === undefined
    ? undefined
    : prompts.find((prompt) => prompt.sessionId === sessionId || prompt.userSessionId === sessionId);
}

/** What the program expects the user to say next, while the reply it follows is the last word in the session. */
export function suggestedNextMessage(state: ClientRuntimeState, sessionId: string): NextMessageSuggestion | undefined {
  const suggestion = getOwn(state.suggestionBySession, sessionId);
  if (!suggestion?.text) return undefined;
  const last = getOwn(state.messagesBySession, sessionId)?.at(-1);
  const isOver = last?.id === suggestion.messageId && last.deliveryState === 'sent';
  return isOver && !state.sessions.find((session) => session.id === sessionId)?.activeTurnId ? suggestion : undefined;
}

/** Whether the user has stopped something in the session that has not ended yet. */
export function isStopping(state: ClientRuntimeState, sessionId: string): boolean {
  return getOwn(state.activityBySession, sessionId)?.isStopping === true;
}

const isBusy = ({ status }: Pick<SessionRecord | AgentRunRecord, 'status'>): boolean => status === 'running' || status === 'waiting_approval';

/** The chats of the agents that a session has started, first those at work and then the newest. */
export const agentsStartedBy = (state: ClientRuntimeState, sessionId: string): readonly SessionRecord[] =>
  state.sessions.filter((one) => one.agent && one.parentSessionId === sessionId)
    .sort((a, b) => Number(isBusy(b)) - Number(isBusy(a)) || b.createdAt - a.createdAt);

/** The chat of an agent, or how one gets on whose chat is on another machine. */
export type KnownAgent = SessionRecord | AgentRunRecord;

const isRun = (agent: KnownAgent): agent is AgentRunRecord => 'sessionId' in agent;
export const beganAt = (agent: KnownAgent): number => (isRun(agent) ? agent.startedAt : agent.createdAt);

/** Whether all that happens in this chat is told here. That of an agent on another machine has to be loaded for that. */
const isTold = (state: ClientRuntimeState, { id, machine }: SessionRecord): boolean =>
  !machine || (!machine.isAway && getOwn(state.loadedSessions, id) === true);

/** The agents that the messages of a session have started and of which nothing is told here by itself, as they are on other machines. */
export function agentsToAskFor(state: ClientRuntimeState, sessionId: string): string[] {
  const told = new Set(state.sessions.filter((one) => isTold(state, one)).map(({ id }) => id));
  return [...new Set((getOwn(state.messagesBySession, sessionId) ?? []).flatMap(startedSessions))].filter((id) => !told.has(id));
}

/** The agent that a call of the session starts or waits for, as long as it is at work. */
export function agentAtWork(state: ClientRuntimeState, sessionId: string, label: string): KnownAgent | undefined {
  const here = agentsStartedBy(state, sessionId).filter((one) => isTold(state, one));
  const elsewhere = (getOwn(state.agentRunsBySession, sessionId) ?? []).filter((run) => run.machine && !here.some(({ id }) => id === run.sessionId));
  const agents = [...here, ...elsewhere]
    .sort((a, b) => Number(isBusy(b)) - Number(isBusy(a)) || beganAt(b) - beganAt(a))
    .map((agent) => ({ id: isRun(agent) ? agent.sessionId : agent.id, title: agent.title, agent }));
  const found = agentOfCall(label, agents)?.agent;
  return found && isBusy(found) ? found : undefined;
}

/** How an agent at work gets on, in a few words. */
export function workWord(agent: KnownAgent): 'working' | 'waiting for you' | 'out of reach' {
  if (agent.machine?.isAway) return 'out of reach';
  return agent.status === 'waiting_approval' || (isRun(agent) && agent.machine?.asksUser) ? 'waiting for you' : 'working';
}

/** Says between two replies what the session's program goes on with by itself; nothing when it does not. */
export function backgroundWorkLine(state: ClientRuntimeState, sessionId: string): string | undefined {
  const background = getOwn(state.activityBySession, sessionId)?.background;
  if (!background || state.sessions.find((session) => session.id === sessionId)?.activeTurnId) return undefined;
  const names = nameProgramWork(background.work);
  return `${background.program} is working in the background${names && `: ${names}`}`;
}

/** How a row of the fleet stands, in one word. One that waits, though nobody is asked anything, is paused. */
export function fleetNodeStatus(state: ClientRuntimeState, { sessionId, status, hostNodeId }: FleetNodeRecord): FleetNodeRecord['status'] | 'paused' {
  if (status !== 'waiting' || !sessionId) return status;
  if (hostNodeId) return getOwn(state.activityBySession, sessionId)?.elsewhere ? 'paused' : status;
  const session = state.sessions.find(({ id }) => id === sessionId);
  return session?.status === 'idle' || session?.status === 'running' ? 'paused' : status;
}

/** On a connection that isn't given the questions of the agent: that a chat waits for the answer to one. */
export function askedElsewhereLine(rights: LimitedRights | undefined, session: Pick<SessionRecord, 'status'> | undefined): string | undefined {
  if (mayCall(rights, 'approval.resolve') || session?.status !== 'waiting_approval') return undefined;
  return 'The agent waits for your answer on the computer GoodVibes runs on, or on a device with full rights.';
}

/** Below the question of a workflow step on a connection that can't answer it. */
export const STEP_ANSWERED_ELSEWHERE = 'You answer this on the computer GoodVibes runs on, or on a device with full rights.';

/** The replies that nothing more is heard of, as they are shown meanwhile. */
const unheard = new WeakMap<MessageRecord, MessageRecord>();

/** A message as far as it is known here: one still being written is cut off while the computer with its chat can't be reached. */
export function asKnownHere<M extends MessageRecord>(message: M, chat: Pick<SessionRecord, 'machine'> | undefined): M {
  if (!chat?.machine?.isAway || message.deliveryState !== 'streaming') return message;
  const known = (unheard.get(message) as M | undefined) ?? { ...message, deliveryState: 'cancelled' as const, isCutOff: true as const };
  unheard.set(message, known);
  return known;
}

/** That the computer with this chat is out of reach, or what a Stop or Pause of its agent has come to on the machine it works on. */
export function elsewhereLine(state: ClientRuntimeState, sessionId: string): string | undefined {
  const machine = state.sessions.find(({ id }) => id === sessionId)?.machine;
  return machine?.isAway
    ? `This chat is on ${machine.name}, which can't be reached right now.`
    : getOwn(state.activityBySession, sessionId)?.elsewhere;
}
