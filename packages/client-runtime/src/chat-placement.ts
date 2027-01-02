/** Where a chat stands in the list: pinned above the others, only among the archived ones, and in which project. The service keeps it for all apps. */
import type { ProjectRecord, SessionRecord } from '@goodvibes/contracts';
import type { ProgramRpcCall } from './program-models.ts';
import { isUnknownMethod } from './rpc-error.ts';

export interface ChatPlace {
  readonly pinned?: boolean | undefined;
  readonly archived?: boolean | undefined;
}

const TOO_OLD = 'GoodVibes on that computer is too old to keep this. Update it there first.';

/** Pins or archives a chat, or takes that back. An older service answers as if it had done it. */
export async function placeChat(call: ProgramRpcCall, sessionId: string, place: ChatPlace): Promise<void> {
  const told = await call('session.update', { sessionId, ...place }) as SessionRecord;
  if ((place.pinned && !told.pinned) || (place.archived && !told.archived)) throw new Error(TOO_OLD);
}

/** Moves a chat to another project and says what came of it: one at work moves once that is done. */
export async function moveChat(call: ProgramRpcCall, sessionId: string, project: Pick<ProjectRecord, 'id' | 'name'>): Promise<string> {
  const { projectId, notice } = await call('session.update', { sessionId, projectId: project.id }) as SessionRecord & { readonly notice?: string };
  if (notice) return notice;
  if (projectId !== project.id) throw new Error(TOO_OLD);
  return `The chat is in "${project.name}" now.`;
}

/** Takes a project off the list and says what is still there. How it comes back is for the app to add: each has its own way to do that. */
export async function takeProjectOffList(call: ProgramRpcCall, { id, name }: Pick<ProjectRecord, 'id' | 'name'>): Promise<string> {
  try {
    await call('project.takeOffList', { id });
  } catch (err) {
    throw isUnknownMethod(err) ? new Error(TOO_OLD) : err;
  }
  return `"${name}" is off the list. Its folder and its chats are still there.`;
}
