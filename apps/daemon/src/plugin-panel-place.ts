/** Which project a page of a plugin works in. */
import { basename } from 'node:path';
import { z } from 'zod';
import { notAllowed, RefusedError } from '@goodvibes/contracts';
import { isPathAtOrInside } from '@goodvibes/sandbox';
import { assertPrincipalCanAccessSession, isPrincipalAllowedProject, NOT_IN_ITS_PROJECTS, type AuthPrincipal } from './auth-principals.ts';
import type { DaemonContext } from './daemon-context.ts';
import { projectOfFolder, projectToStartIn } from './folder-project-lookup.ts';

/** Where a page is open: beside a chat, in a project, or on the command line in a folder. */
export const PANEL_PLACE_FIELDS = {
  sessionId: z.string().min(1).optional(),
  projectId: z.string().min(1).optional(),
  workspaceRoot: z.string().min(1).optional(),
} as const;

export interface AskedPanelPlace {
  readonly sessionId?: string | undefined;
  readonly projectId?: string | undefined;
  readonly workspaceRoot?: string | undefined;
}

export interface PanelPlace {
  readonly workspaceRoot: string;
  /** The name of the project, or the folder when it is in none. */
  readonly worksIn: string;
}

const inWorktree = (project: string, folder: string): string => `${project} (worktree ${basename(folder)})`;

/** The folder a page works in when the command line is in `given`. Nothing for one nobody may work in, such as `/`. */
function folderOfCommandLine({ sink, containment }: DaemonContext, given: string): string | undefined {
  const worktree = sink.listSessions().find(({ worktreePath }) => worktreePath && isPathAtOrInside(given, worktreePath))?.worktreePath;
  try {
    return containment.assertContainedInRegisteredProject(worktree ?? projectToStartIn(given, sink)?.path ?? given);
  } catch (err) {
    if (err instanceof RefusedError) throw err;
    return undefined;
  }
}

/**
 * The project of the chat the page stands beside. Without one it is the project that was named, then that of the folder, and
 * then the one that was worked in last. A chat that isn't here any more counts as none.
 */
export function placeOfPanel(daemon: DaemonContext, { sessionId, projectId, workspaceRoot }: AskedPanelPlace, caller: AuthPrincipal | undefined): PanelPlace {
  const { sink, pluginHost } = daemon;
  const chat = sessionId === undefined ? undefined : sink.getSession(sessionId);
  const ofChat = chat && sink.getProject(chat.projectId);
  if (chat && ofChat) {
    assertPrincipalCanAccessSession(caller, chat);
    return {
      workspaceRoot: chat.worktreePath ?? ofChat.path,
      worksIn: chat.worktreePath ? inWorktree(ofChat.name, chat.worktreePath) : ofChat.name,
    };
  }
  const project = projectId === undefined ? undefined : sink.getProject(projectId);
  if (project) {
    if (!isPrincipalAllowedProject(caller, project.id)) throw notAllowed(NOT_IN_ITS_PROJECTS);
    return { workspaceRoot: project.path, worksIn: project.name };
  }
  const folder = (workspaceRoot === undefined ? undefined : folderOfCommandLine(daemon, workspaceRoot)) ?? pluginHost.workspaceRootNow();
  const own = projectOfFolder(folder, sink.listProjects(), []);
  const ofWorktree = own ? undefined : projectOfFolder(folder, sink.listProjects(), sink.listSessions());
  return { workspaceRoot: folder, worksIn: own?.name ?? (ofWorktree ? inWorktree(ofWorktree.name, folder) : folder) };
}
