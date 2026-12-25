import { basename } from 'node:path';
import type { GoodVibesClient } from '@goodvibes/client-runtime';

type Client = Pick<GoodVibesClient, 'getState' | 'getActiveRoute'>;

export interface StartedIn {
  readonly id: string;
  /** The folder of the project. */
  readonly path: string;
  /** The folder new sessions work in, when it is not the project's own. */
  readonly startIn?: string | undefined;
}

/** The project for work that is started in this folder: the one it is in already, or a new one. */
export function projectToStartIn(client: Pick<GoodVibesClient, 'call'>, folder: string): Promise<StartedIn> {
  return client.call<StartedIn>('project.upsert', { name: basename(folder) || 'workspace', path: folder, orProjectAbove: true });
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
