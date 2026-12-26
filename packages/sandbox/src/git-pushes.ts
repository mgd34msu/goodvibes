import { existsSync, mkdirSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { removeTree } from './fs-safety.ts';
import { readReport, type GitPush } from './git-reports.ts';
import { readFileAt } from './git-settings.ts';
import { Pace } from './pace.ts';
import type { WrappedCommand } from './wrap.ts';

let made = 0;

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
  if (pushes) return async () => pushes;
  made += 1;
  // Once the outer folder is gone, a Git that is still running finds no place to write to.
  const inTmp = join(`.goodvibes-git-${process.pid}-${made}`, 'reports');
  const tmp = join(sessionFolder, 'tmp');
  const reports = join(tmp, inTmp);
  try {
    mkdirSync(reports, { recursive: true, mode: 0o700 });
  } catch {
    // The command runs without it as well.
    return undefined;
  }
  env['GIT_TRACE2'] = sandboxedWithBwrap ? join('/tmp', inTmp) : reports;
  env['GIT_TRACE2_BRIEF'] = '1';
  return async () => {
    try {
      const found = await readPushes(reports);
      return sandboxedWithBwrap ? found.map((push) => ({ ...push, worktree: outside(push.worktree, tmp) })) : found;
    } finally {
      await removeTree(dirname(reports)).catch(() => {});
    }
  };
}

/** With Bubblewrap, a repository that was cloned into `/tmp` is in the folder of the session. */
function outside(worktree: string, tmp: string): string {
  const there = worktree.startsWith('/tmp/') ? join(tmp, worktree.slice('/tmp/'.length)) : worktree;
  return existsSync(there) ? there : worktree;
}

async function readPushes(folder: string): Promise<readonly GitPush[]> {
  const pushes: GitPush[] = [];
  const pace = new Pace();
  // They are called after the time at which each Git began.
  for (const name of (await readdir(folder).catch((): string[] => [])).sort()) {
    try {
      const report = readReport(name, readFileAt(join(folder, name)).text.toString());
      if (report?.command === 'push') pushes.push(report);
    } catch {
      // That is no report.
    }
    if (pace.isDue()) await pace.rest();
  }
  return pushes;
}
