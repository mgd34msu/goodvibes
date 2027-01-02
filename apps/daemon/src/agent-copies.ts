/**
 * Agents that work in a copy of the project, because another one was at work in its folder when they began. What they do comes
 * into the project once it is brought in, by the user, by the agent that has started them or by a program.
 */
import { relative } from 'node:path';
import { noSuchChat, worksInCopy, type SessionRecord } from '@goodvibes/contracts';
import { escapesRelative } from '@goodvibes/sandbox';
import { bringBack, copiedFolder } from '@goodvibes/vcs-git';
import type { DaemonContext } from './daemon-context.ts';
import { isSameFolder, realFolder } from './folder-project-lookup.ts';
import { keepInSession } from './safety-checkpoints.ts';

/** So many files are named at most. */
const MOST_NAMED = 12;

/** For files that were changed in the project and by the agent: whose count. */
export type WhoseFiles = 'project' | 'agent';

export interface BroughtIn {
  /** Nothing has come in when it is false. */
  readonly ok: boolean;
  /** What came of it, for people. */
  readonly text: string;
  /** The files of the project that are otherwise now. */
  readonly files: readonly string[];
  /** Those that the project and the agent have changed so that they don't fit together. `WhoseFiles` settles them. */
  readonly conflicts: readonly string[];
  /** The folder of the agent. */
  readonly copy: string;
}

const named = (files: readonly string[]): string =>
  `${files.slice(0, MOST_NAMED).join(', ')}${files.length > MOST_NAMED ? ` and ${files.length - MOST_NAMED} more` : ''}`;

/** Whether an agent is at work in this folder, besides the one that starts another one there. */
export function isAgentAtWorkIn(
  { clusterBridges, delegatedChildSessions, live, resolveSessionCwd }: Pick<DaemonContext, 'clusterBridges' | 'delegatedChildSessions' | 'live' | 'resolveSessionCwd'>,
  folder: string,
  starterId: string | undefined,
): boolean {
  return [...delegatedChildSessions].some((id) => {
    // A chat in which the assistant looks at something changes nothing, and what works on another machine isn't in this folder.
    if (id === starterId || live.assistant?.isLook(id) || clusterBridges?.worksElsewhere(id)) return false;
    const its = resolveSessionCwd(id);
    return its !== undefined && isSameFolder(its, folder);
  });
}

/** What an agent in a copy is told of that. */
export const aboutCopy = (session: SessionRecord): string => (worksInCopy(session)
  ? 'This folder is a copy of the project, made for this work because other work goes on in the project\'s own folder. It began with the files as they were there, also those that are in no commit. '
    + 'What Git ignores is not in it, such as installed packages, and folders that are repositories of their own, such as submodules, are empty or missing. Leave the project\'s own folder alone. Your changes come into it once they are brought in, '
    + 'which whoever started you or the user does when you are done. You needn\'t commit them for that.'
  : '');

/** Brings what an agent has done in its copy into the folder that this is a copy of. */
export async function bringIn(daemon: Pick<DaemonContext, 'engine' | 'live' | 'policy' | 'sink'>, sessionId: string, conflicts?: WhoseFiles): Promise<BroughtIn> {
  const { engine, policy, sink } = daemon;
  const agent = sink.getSession(sessionId);
  if (!agent) throw noSuchChat();
  const { title, worktreePath } = agent;
  if (worktreePath === undefined || !worksInCopy(agent)) throw new Error(`"${title}" has no copy of the project: what it does is in the project at once.`);
  const folder = copiedFolder(worktreePath) ?? sink.getProject(agent.projectId)?.path;
  if (folder === undefined) throw new Error('The project of this agent is not there any more.');
  const chatId = engine.userSessionOf(sessionId);
  const brought = await bringBack({
    folder,
    worktreePath,
    preferred: conflicts === undefined ? undefined : conflicts === 'project' ? 'folder' : 'copy',
    sessionId: chatId,
    label: `Before the work of "${title}" came in`,
    keepSafetyCheckpoints: keepInSession(daemon, chatId),
    requireOsContainment: () => policy.requiresOsContainment(),
  });
  if (!brought.ok) {
    const text = brought.conflicts.length > 0
      ? `Nothing was brought in. These files were changed in the project and by "${title}", and the changes don't fit together: ${named(brought.conflicts)}. Choose whose files count for these. All others come in either way.`
      : `Nothing was brought in, because "${title}" has made files where the project has some that are not in Git: ${named(brought.inTheWay)}. Move or delete those in the project, then try again.`;
    return { ok: false, text, files: [], conflicts: brought.conflicts, copy: worktreePath };
  }
  const { files, repositories, ignored } = brought;
  const starter = agent.parentSessionId === undefined ? undefined : sink.getSession(agent.parentSessionId);
  // One that was started in a worktree has a copy of that.
  const holds = (path: string | undefined): boolean => path !== undefined && !escapesRelative(relative(realFolder(folder), realFolder(path)));
  const isOfStarter = starter?.worktreePath !== worktreePath && holds(starter?.worktreePath);
  // The chat and its agents may have been moved to another project since.
  const place = isOfStarter ? `the folder that "${starter?.title}" works in` : holds(sink.getProject(agent.projectId)?.path) ? 'the project' : folder;
  const isLeft = repositories.length + ignored.length > 0;
  return {
    ok: true,
    text: [
      files.length > 0 ? `What "${title}" has done is in ${place} now, as changes that are not committed: ${named(files)}.`
        : isLeft ? 'There is nothing new to bring in.'
          : `There is nothing new to bring in: all that "${title}" has done is in ${place} already.`,
      ...(repositories.length > 0 ? [`What was done in these folders stays in its copy, because they are repositories of their own: ${named(repositories)}.`] : []),
      ...(ignored.length > 0 ? [`What Git ignores stays in its copy: ${named(ignored)}.`] : []),
      ...(isLeft ? [`The copy is at ${worktreePath}.`] : []),
    ].join(' '),
    files,
    conflicts: [],
    copy: worktreePath,
  };
}

/** The same for the agent that has it brought in. */
export const toldOfBroughtIn = ({ text, conflicts, copy }: BroughtIn): string => (conflicts.length === 0 ? text
  : `${text}\nIts copy is at ${copy}. Look at the files there and in the project, then call \`delegate_bring\` again with \`conflicts\`: "project" or "agent". `
    + 'Or tell the agent what was changed in the project, so that it makes its files fit, and bring them in then.');
