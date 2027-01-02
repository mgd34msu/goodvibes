/** Where a chat stands in the list: pinned above the others, only among the archived ones, and in which project, and which projects are on it. The service keeps it for all apps. */
import type { ProjectRecord, SessionRecord } from '@goodvibes/contracts';
import type { ProgramRpcCall } from './program-models.ts';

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

/** Adds a folder to the list. One that isn't there is only made with `isMade`, and refused as `NO_FOLDER` without it. */
export const addProject = async (call: ProgramRpcCall, path: string, isMade = false): Promise<ProjectRecord> =>
  await call('project.upsert', {
    name: path.split('/').filter(Boolean).at(-1) ?? 'Repo',
    path,
    ...(isMade ? { createFolder: true } : {}),
  }) as ProjectRecord;

export const ABOUT_UNLISTING = 'The folder and its chats stay, and what runs in it goes on. Add the folder again to bring it back.';

/** Takes a project off the list and says so. */
export async function unlistProject(call: ProgramRpcCall, { id, name }: Pick<ProjectRecord, 'id' | 'name'>): Promise<string> {
  await call('project.unlist', { projectId: id });
  return `"${name}" is off the list. Its folder and its chats are still there.`;
}
