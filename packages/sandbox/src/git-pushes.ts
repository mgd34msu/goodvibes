import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { readReport, REPORTS, type GitPush } from './git-reports.ts';
import { readOpened } from './git-settings.ts';
import { openFolder, openOrMakeFolder, TO_READ, type HeldFolder } from './folder-handle.ts';
import { Pace } from './cooperative-scheduling.ts';
import { removeWithContents } from './session-folder.ts';
import type { WrappedCommand } from './wrap.ts';

/**
 * Has every Git of a command write down what it does (`GIT_TRACE2`), to learn from that what was pushed: also from a
 * script, by an alias, or by a program that calls Git. The command could write such a report itself, so nothing may come
 * of one but that the checks of a branch are looked at.
 *
 * `env` gets the variables. Call what comes back once the command has ended and been released. Undefined when nothing can
 * be learned, as when the person has these reports written to a place of their own.
 */
export function listenForPushes(
  wrapped: Pick<WrappedCommand, 'sandboxedWithBwrap' | 'pushes'>,
  sessionFolder: string | undefined,
  env: Record<string, string | undefined>,
): (() => Promise<readonly GitPush[]>) | undefined {
  if (sessionFolder === undefined || env['GIT_TRACE2'] !== undefined) return undefined;
  const { pushes, sandboxedWithBwrap } = wrapped;
  const tmp = join(sessionFolder, 'tmp');
  const whereTheyAre = (found: readonly GitPush[]): readonly GitPush[] =>
    (sandboxedWithBwrap ? found.map((push) => ({ ...push, worktree: outside(push.worktree, tmp) })) : found);
  if (pushes) return async () => whereTheyAre(pushes);
  // The session's commands write to the same `/tmp`, so one could have put a link under a name that can be guessed.
  // Once the outer folder is gone, a Git that is still running finds no place to write to.
  const inTmp = join(`.goodvibes-git-${randomUUID()}`, REPORTS);
  const reports = join(tmp, inTmp);
  try {
    openOrMakeFolder(reports).close();
  } catch {
    // The command runs without it as well.
    return undefined;
  }
  env['GIT_TRACE2'] = sandboxedWithBwrap ? join('/tmp', inTmp) : reports;
  env['GIT_TRACE2_BRIEF'] = '1';
  return async () => {
    try {
      return whereTheyAre(await readPushes(reports));
    } finally {
      await removeWithContents(dirname(reports)).catch(() => {});
    }
  };
}

/** With Bubblewrap, a repository that was cloned into `/tmp` is in the folder of the session. */
function outside(worktree: string, tmp: string): string {
  const there = worktree.startsWith('/tmp/') ? join(tmp, worktree.slice('/tmp/'.length)) : worktree;
  return existsSync(there) ? there : worktree;
}

async function readPushes(path: string): Promise<readonly GitPush[]> {
  const pushes: GitPush[] = [];
  let folder: HeldFolder | undefined;
  try {
    folder = openFolder(path);
    const names = (await folder.entries()).map((entry) => entry.name);
    const pace = new Pace();
    // They are called after the time at which each Git began.
    for (const name of names.sort()) {
      try {
        const report = readReport(name, readOpened(folder.open(name, TO_READ)).text.toString());
        if (report?.command === 'push') pushes.push(report);
      } catch {
        // That is no report.
      }
      if (pace.isDue()) await pace.rest();
    }
  } catch {
    // The command has taken the folder away, or put a link in its place, which is not followed.
  } finally {
    folder?.close();
  }
  return pushes;
}
