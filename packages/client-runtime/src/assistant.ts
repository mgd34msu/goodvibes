/** The assistant, as the apps load and change it. */
import { ASSISTANT_CALLS, MACHINE_CALLS } from '@goodvibes/contracts/assistant-calls';
import type {
  AssistantItem,
  AssistantPicture,
  AssistantState,
  KnownProject,
  SaveItem,
  StartAssistant,
  WakeAnswer,
} from '@goodvibes/contracts';
import { chatNotHere } from './assistant-words.ts';
import type { GoodVibesClient } from './client.ts';
import type { ProgramRpcCall } from './program-models.ts';
import { isRefused, isUnknownMethod } from './rpc-error.ts';

export const loadAssistant = async (call: ProgramRpcCall): Promise<AssistantState> =>
  await call(ASSISTANT_CALLS.state, {}) as AssistantState;

/** Makes its chat. When there is one already, it is that one. */
export const startAssistant = async (call: ProgramRpcCall, chosen: StartAssistant): Promise<AssistantState> =>
  await call(ASSISTANT_CALLS.start, chosen) as AssistantState;

export const changeAssistant = async (call: ProgramRpcCall, changed: StartAssistant): Promise<AssistantState> =>
  await call(ASSISTANT_CALLS.change, changed) as AssistantState;

/** Null when it has a figure. */
export const loadAssistantPicture = async (call: ProgramRpcCall): Promise<AssistantPicture | null> =>
  await call(ASSISTANT_CALLS.picture, {}) as AssistantPicture | null;

export const setAssistantPicture = async (call: ProgramRpcCall, picture: AssistantPicture): Promise<AssistantState> =>
  await call(ASSISTANT_CALLS.setPicture, picture) as AssistantState;

/** The user has seen its messages up to this one. */
export const markAssistantRead = async (call: ProgramRpcCall, upTo: string): Promise<AssistantState> =>
  await call(ASSISTANT_CALLS.markRead, { upTo }) as AssistantState;

export const askForBriefing = async (call: ProgramRpcCall): Promise<AssistantState> =>
  await call(ASSISTANT_CALLS.briefNow, {}) as AssistantState;

/** What it has an eye on, the next first; with `over` what is done or dropped, the last first. */
export const loadAssistantItems = async (
  call: ProgramRpcCall,
  page: { readonly over?: boolean | undefined; readonly limit: number; readonly offset: number },
): Promise<{ readonly items: readonly AssistantItem[]; readonly total: number }> =>
  await call(ASSISTANT_CALLS.items, page) as { readonly items: readonly AssistantItem[]; readonly total: number };

export const saveAssistantItem = async (call: ProgramRpcCall, item: SaveItem): Promise<AssistantItem> =>
  await call(ASSISTANT_CALLS.saveItem, item) as AssistantItem;

export const setAssistantItemState = async (
  call: ProgramRpcCall,
  { id }: Pick<AssistantItem, 'id'>,
  state: 'open' | 'done' | 'dropped',
): Promise<AssistantItem> => await call(ASSISTANT_CALLS.setItemState, { id, state }) as AssistantItem;

/** The chat of an agent, which can be on another machine of the user. Fails with what to say when it is gone, or can't be reached. */
export async function findAgentChat(client: Pick<GoodVibesClient, 'call' | 'getState'>, id: string, state: AssistantState | undefined): Promise<string> {
  const chat = client.getState().sessions.find((session) => session.id === id);
  if (chat && !chat.machine) return id;
  try {
    return (await client.call<{ readonly sessionId: string }>(ASSISTANT_CALLS.chatOf, { id })).sessionId;
  } catch (err) {
    throw isRefused(err, 'SESSION_NOT_FOUND') || isUnknownMethod(err) ? new Error(chatNotHere('agent', state)) : err;
  }
}

/** The user's projects on all of their machines, also on those that are off. */
export const loadProjectsEverywhere = async (call: ProgramRpcCall): Promise<readonly KnownProject[]> =>
  (await call(MACHINE_CALLS.projectsEverywhere, {}) as { readonly projects: readonly KnownProject[] }).projects;

export const wakeMachine = async (call: ProgramRpcCall, nodeId: string): Promise<WakeAnswer> =>
  await call(MACHINE_CALLS.wake, { nodeId }) as WakeAnswer;
