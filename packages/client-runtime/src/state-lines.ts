/** What a screen says of a session from the state. Keeping the state needs none of this, so the web app gets it with the chat. */
import {
  mayCall,
  type FleetNodeRecord,
  type LimitedRights,
  type NextMessageSuggestion,
  type OneUseSecretPromptRecord,
  type SessionRecord,
} from '@goodvibes/contracts';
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

/** Says between two replies what the session's program goes on with by itself; nothing when it does not. */
export function backgroundWorkLine(state: ClientRuntimeState, sessionId: string): string | undefined {
  const background = getOwn(state.activityBySession, sessionId)?.background;
  if (!background || state.sessions.find((session) => session.id === sessionId)?.activeTurnId) return undefined;
  const names = nameProgramWork(background.work);
  return `${background.program} still works in the background${names && `: ${names}`}`;
}

/** How a row of the fleet stands, in one word. One that waits, though nobody is asked anything, is paused. */
export function fleetNodeStatus(state: ClientRuntimeState, { sessionId, status, hostNodeId }: FleetNodeRecord): FleetNodeRecord['status'] | 'paused' {
  if (status !== 'waiting' || !sessionId) return status;
  if (hostNodeId) return elsewhereLine(state, sessionId) ? 'paused' : status;
  const session = state.sessions.find(({ id }) => id === sessionId);
  return session?.status === 'idle' || session?.status === 'running' ? 'paused' : status;
}

/** On a connection that isn't given the questions of the agent: that a chat waits for the answer to one. */
export function askedElsewhereLine(rights: LimitedRights | undefined, session: Pick<SessionRecord, 'status'> | undefined): string | undefined {
  if (mayCall(rights, 'approval.resolve') || session?.status !== 'waiting_approval') return undefined;
  return 'The agent waits for your answer on the computer GoodVibes runs on, or on a device with full rights.';
}

/** What a Stop or Pause of the session's agent has come to on the machine it works on. */
export function elsewhereLine(state: ClientRuntimeState, sessionId: string): string | undefined {
  return getOwn(state.activityBySession, sessionId)?.elsewhere;
}
