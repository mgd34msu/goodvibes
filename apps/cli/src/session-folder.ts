import { basename } from 'node:path';
import { limitedLine, type GoodVibesClient } from '@goodvibes/client-runtime';

type Client = Pick<GoodVibesClient, 'getState' | 'getActiveRoute'>;

export interface StartedIn {
  readonly id: string;
  /** The folder of the project. */
  readonly path: string;
  /** The folder new sessions work in, when it is not the project's own. */
  readonly startIn?: string | undefined;
}

type Worked = Pick<ReturnType<Client['getState']>, 'projects' | 'sessions'>;

const lastProject = ({ projects, sessions }: Worked): Worked['projects'][number] | undefined =>
  projects.find(({ id }) => id === sessions[0]?.projectId) ?? projects[0];

/** The chat to go on with when none is named. An archived one was put away. */
export const lastChat = (sessions: Worked['sessions']): Worked['sessions'][number] | undefined => sessions.find(({ archived }) => !archived);

/** The project for work that is started in this folder: the one it is in already, or a new one. */
export async function projectToStartIn(client: Pick<GoodVibesClient, 'call' | 'getState'>, folder: string): Promise<StartedIn> {
  const state = client.getState();
  if (state.rights === undefined) {
    return client.call<StartedIn>('project.upsert', { name: basename(folder) || 'workspace', path: folder, orProjectAbove: true });
  }
  // It may not add a project, and sees the folders of those there are without the name of the user in them.
  const last = lastProject(state);
  const project = last?.path === folder ? last : state.projects.find(({ path }) => path === folder) ?? last;
  if (!project) throw new Error(`${limitedLine(state.rights)} There is no project yet. Open one on the computer GoodVibes runs on.`);
  return project;
}

/**
 * Where work starts on another computer: in the same folder when it is there too (`isSame`), or else in the one that
 * was worked in last.
 */
export async function placeOnHost(
  client: Pick<GoodVibesClient, 'call' | 'getState'>,
  worked: Worked,
  folder: string,
): Promise<{ readonly folder: string; readonly isSame: boolean }> {
  const there = client.getState().rights !== undefined ? undefined : await client
    .call<{ path?: string; exists?: boolean; home?: string }>('workspace.trust.status', { path: folder, orProjectAbove: true })
    .catch(() => undefined);
  // GoodVibes before 4.5.0 only says which project the folder is in.
  if (there?.exists ?? worked.projects.some(({ path }) => path === there?.path)) return { folder, isSame: true };
  return { folder: lastProject(worked)?.path ?? there?.home ?? folder, isSame: false };
}

/** What a new session in it is made with. */
export function inStartFolder({ id, startIn }: Pick<StartedIn, 'id' | 'startIn'>): { readonly projectId: string; readonly worktreePath?: string } {
  return { projectId: id, ...(startIn ? { worktreePath: startIn } : {}) };
}

/** The project a session belongs to, or the window's when the session is not known, and where a new session in it starts. */
export function placeOfSession(
  client: Client,
  sessionId: string,
  window: StartedIn,
): { readonly projectId: string; readonly startIn?: string | undefined } {
  const projectId = client.getState().sessions.find((s) => s.id === sessionId)?.projectId ?? window.id;
  return { projectId, ...(projectId === window.id ? { startIn: window.startIn } : {}) };
}

/**
 * The folder a session works in: its worktree, or else its project. A window can show a session of another folder than
 * the one it was started in.
 */
export function folderOfSession(client: Client, sessionId: string, windowFolder: string): string {
  const { sessions, projects } = client.getState();
  const session = sessions.find((s) => s.id === sessionId);
  return session?.worktreePath ?? projects?.find((p) => p.id === session?.projectId)?.path ?? windowFolder;
}

export function isOnThisComputer(client: Client): boolean {
  return (client.getActiveRoute?.()?.kind ?? 'loopback') === 'loopback';
}

/** The same for what the window itself runs and reads. The folder of a session on another computer is not here. */
export function folderOfSessionHere(client: Client, sessionId: string, windowFolder: string): string {
  return isOnThisComputer(client) ? folderOfSession(client, sessionId, windowFolder) : windowFolder;
}
