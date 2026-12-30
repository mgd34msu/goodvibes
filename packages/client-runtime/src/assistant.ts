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
import type { ProgramRpcCall } from './program-models.ts';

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

/** The user's projects on all of their machines, also on those that are off. */
export const loadProjectsEverywhere = async (call: ProgramRpcCall): Promise<readonly KnownProject[]> =>
  (await call(MACHINE_CALLS.projectsEverywhere, {}) as { readonly projects: readonly KnownProject[] }).projects;

export const wakeMachine = async (call: ProgramRpcCall, nodeId: string): Promise<WakeAnswer> =>
  await call(MACHINE_CALLS.wake, { nodeId }) as WakeAnswer;
