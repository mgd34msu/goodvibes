import type { GoodVibesClient } from '@goodvibes/client-runtime';

type Client = Pick<GoodVibesClient, 'getState' | 'getActiveRoute'>;

/** The project a session belongs to, or the window's when the session is not known. */
export function projectOfSession(client: Client, sessionId: string, windowProjectId: string): string {
  return client.getState().sessions.find((s) => s.id === sessionId)?.projectId ?? windowProjectId;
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
