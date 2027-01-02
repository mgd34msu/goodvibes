/** What is only in the worktrees of a chat and its agents here, once the chat has moved to another computer. */
import { existsSync } from 'node:fs';
import type { SessionRecord } from '@goodvibes/contracts';
import { describeUnsavedWork, inspectWorktreeSafety, listWorktrees, resolveGitRepoRoot } from '@goodvibes/vcs-git';
import type { DaemonContext } from './daemon-context.ts';
import { containment, real } from './handoff-folders.ts';

export interface WorkLeft {
  readonly sessionId: string;
  readonly dirtyFilesCount: number;
  readonly unmergedCommitsCount: number;
  /** One sentence about it, with its folder. */
  readonly said: string;
}

/** `went` are the tops of the worktrees that went along with their files. */
export async function workLeftInWorktrees(
  daemon: Pick<DaemonContext, 'sink' | 'policy'>,
  sessions: readonly SessionRecord[],
  went: readonly string[],
): Promise<WorkLeft[]> {
  const c = containment(daemon);
  const seen = new Set(went);
  const left: WorkLeft[] = [];
  for (const session of sessions) {
    for (const { worktreePath, branchName } of [session, ...daemon.sink.listSessionWorkspaces(session.id)]) {
      if (!worktreePath || !existsSync(worktreePath)) continue;
      const top = real((await resolveGitRepoRoot(worktreePath, c)) ?? worktreePath);
      if (seen.has(top)) continue;
      seen.add(top);
      const main = (await listWorktrees(top, c).catch(() => [])).find(({ isMain }) => isMain)?.path;
      const report = await inspectWorktreeSafety(main ?? top, top, branchName, c).catch(() => undefined);
      if (report?.safeToDelete) continue;
      left.push({
        sessionId: session.id,
        dirtyFilesCount: report?.dirtyFilesCount ?? 0,
        unmergedCommitsCount: report?.unmergedCommitsCount ?? 0,
        said: !report || report.error ? `What is in ${top} stayed on this computer.` : `This stayed on this computer, in ${top}: ${describeUnsavedWork(report)}.`,
      });
    }
  }
  return left;
}
