/** Which chats belong in a list. The assistant has a place of its own above them, and what it looks at by itself is in the work tree only. */
import type { ProjectRecord, SessionRecord } from '@goodvibes/contracts';

/** The state of a client, or a snapshot of the service, in which the assistant's folder is among the projects. */
interface Known {
  readonly sessions: readonly SessionRecord[];
  readonly projects?: readonly ProjectRecord[] | undefined;
  readonly assistantProject?: ProjectRecord | undefined;
}

const assistantFolder = ({ projects, assistantProject }: Known): string | undefined => (assistantProject ?? projects?.find(({ assistant }) => assistant))?.id;

/** Whether it is the assistant's own chat, or one of an agent in the assistant's folder. A chat that was forked from the assistant's is one like any other. */
const isAssistantsOwn = ({ assistant, agent, projectId }: SessionRecord, folder: string | undefined): boolean =>
  assistant === true || (agent === true && projectId === folder);

const listed = new WeakMap<Known['sessions'], { readonly folder: string | undefined; readonly chats: readonly SessionRecord[] }>();

/** The chats to list, the newest first. For the same state it is the same list. */
export function listedChats(known: Known): readonly SessionRecord[] {
  const { sessions } = known;
  const folder = assistantFolder(known);
  const before = listed.get(sessions);
  if (before && before.folder === folder) return before.chats;
  const others = sessions.filter((session) => !isAssistantsOwn(session, folder));
  const chats = others.length === sessions.length ? sessions : others;
  listed.set(sessions, { folder, chats });
  return chats;
}

/**
 * The chat to go on with when none is named. An archived one was put away, that of the assistant has a place of its own,
 * and one of an agent is somebody's only when there is nothing else.
 */
export function lastChat(known: Known): SessionRecord | undefined {
  const chats = listedChats(known).filter(({ archived }) => !archived);
  return chats.find(({ agent }) => !agent) ?? chats[0];
}

export const assistantsChat = ({ sessions }: Pick<Known, 'sessions'>): SessionRecord | undefined => sessions.find(({ assistant }) => assistant);

/** Where work can begin: all projects but the assistant's folder. */
export const usersProjects = (projects: readonly ProjectRecord[]): readonly ProjectRecord[] => projects.filter(({ assistant }) => !assistant);

const inList = new WeakMap<readonly ProjectRecord[], readonly ProjectRecord[]>();

/**
 * The projects to list and to choose from: those the user didn't take off the list. Anything else about a project, such as
 * its name for a chat, is found among all of them. For the same projects it is the same list.
 */
export function listedProjects(projects: readonly ProjectRecord[]): readonly ProjectRecord[] {
  const before = inList.get(projects);
  if (before) return before;
  const others = projects.filter(({ offList }) => !offList);
  const found = others.length === projects.length ? projects : others;
  inList.set(projects, found);
  return found;
}

/** Where a chat begins when nothing says where. On a connection that may not add a project it can be one off the list. */
export const projectToBeginIn = (projects: readonly ProjectRecord[], mayAddOne: boolean): ProjectRecord | undefined =>
  listedProjects(projects)[0] ?? (mayAddOne ? undefined : projects[0]);

/** The same with those that are chosen already, by their ID or folder. The user may have taken one off the list since. */
export const projectsToChoose = (projects: readonly ProjectRecord[], ...chosen: readonly (string | undefined)[]): readonly ProjectRecord[] =>
  projects.filter(({ id, path, offList }) => !offList || chosen.includes(id) || chosen.includes(path));

/** The folder a chat works in: its worktree, or else its project. Undefined when neither is known. */
export function folderOfChat(session: Pick<SessionRecord, 'projectId' | 'worktreePath'> | undefined, { projects, assistantProject }: Omit<Known, 'sessions'>): string | undefined {
  if (!session) return undefined;
  const { projectId, worktreePath } = session;
  return worktreePath ?? (assistantProject?.id === projectId ? assistantProject : projects?.find(({ id }) => id === projectId))?.path;
}
