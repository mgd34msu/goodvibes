/* Why Git has not committed or staged, for a person. Only what the repository itself shows is said here: everything else keeps Git's own words. */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { listAllGit, nameText } from './file-names.ts';
import type { GitExecResult } from './git-runner.ts';
import { discoverRepoLayout } from './hardening.ts';
import { execHardenedGit, folderInRepository, getGitStatus, type VcsContainmentOptions } from './index.ts';
import { describeWithoutCommit, findWithoutCommit, listNames, namesFrom } from './uncommittable-entries.ts';

/** Undefined when no other Git is changing the index or the branch. */
export function whoHasLocked(cwd: string): string | undefined {
  try {
    const { gitDir, commonDir = gitDir } = discoverRepoLayout(cwd);
    if (!gitDir || !commonDir) return undefined;
    const branch = /^ref: (.+)$/m.exec(readFileSync(join(gitDir, 'HEAD'), 'utf8'))?.[1];
    const lock = [join(gitDir, 'index.lock'), join(gitDir, 'HEAD.lock'), ...(branch ? [join(commonDir, `${branch}.lock`)] : [])].find((file) => existsSync(file));
    return lock && `Another Git is changing something in this repository. Try again when it has ended. If no Git is running, delete the file it has left behind: "${lock}".`;
  } catch {
    return undefined;
  }
}

/** `what` is the change that Git has not made. It ends with 128 when it can't get to work at all. */
export const failedGit = (cwd: string, what: string, res: GitExecResult): Error =>
  new Error((res.exitCode === 128 ? whoHasLocked(cwd) : undefined) ?? `${what} failed: ${res.stderr || res.stdout}`);

async function whichFilesAreInConflict(cwd: string, c: VcsContainmentOptions): Promise<string | undefined> {
  const entries = await listAllGit(cwd, ['ls-files', '--unmerged', '-z', '--', ':/'], c);
  const names = [...new Set(entries.map((entry) => nameText(entry.slice(entry.indexOf('\t') + 1))))];
  if (names.length === 0) return undefined;
  return names.length === 1
    ? `${listNames(names)} is still in conflict. Solve the conflict and stage the file, then commit again.`
    : `These files are still in conflict: ${listNames(names)}. Solve the conflicts and stage the files, then commit again.`;
}

async function whatIsMissingOfPerson(cwd: string, c: VcsContainmentOptions): Promise<string | undefined> {
  if ((await execHardenedGit(cwd, ['var', 'GIT_COMMITTER_IDENT'], c)).ok) return undefined;
  const missing: string[] = [];
  const commands: string[] = [];
  for (const [key, what, example] of [['user.name', 'name', 'Your Name'], ['user.email', 'email address', 'you@example.com']] as const) {
    if ((await execHardenedGit(cwd, ['config', '--get', key], c)).stdout.trim()) continue;
    missing.push(what);
    commands.push(`git config --global ${key} "${example}"`);
  }
  if (missing.length === 0) return undefined;
  const them = missing.length > 1 ? 'them' : 'it';
  return `Git doesn't know your ${missing.join(' and ')} yet, and every commit needs ${them}. Set ${them} once in a terminal with ${commands.join(' and ')}, then commit again.`;
}

async function whatIsNotStaged(cwd: string, c: VcsContainmentOptions): Promise<string | undefined> {
  if (!(await execHardenedGit(cwd, ['diff', '--cached', '--quiet', '--no-ext-diff', '--no-textconv', '--', '.'], c)).ok) return undefined;
  const { files } = await getGitStatus(cwd, c);
  if (files.length > 0) {
    const without = files.every(({ worktreeStatus }) => worktreeStatus === '?') ? await findWithoutCommit(cwd, c) : [];
    const others = without.length > 0 ? await listAllGit(cwd, ['ls-files', '--others', '--exclude-standard', '--full-name', '-z'], c) : [];
    return without.length > 0 && others.every((name) => without.includes(name.replace(/\/+$/, '')))
      ? `Nothing is staged. ${describeWithoutCommit(namesFrom(cwd, without))}`
      : 'Nothing is staged. Stage the changes that you want to commit, then commit again.';
  }
  if (!(await execHardenedGit(cwd, ['rev-parse', '--verify', '--quiet', 'HEAD'], c)).ok) return 'There are no files to commit yet.';
  return `Nothing was changed${await folderInRepository(cwd, c) ? ' in this folder' : ''} since the last commit.`;
}

/** `git commit` ends with 1 when there was nothing to commit or a hook refused it, and with 128 when it could not. */
export async function failedCommit(cwd: string, res: GitExecResult, c: VcsContainmentOptions): Promise<Error> {
  try {
    const why = res.exitCode === 1
      ? await whatIsNotStaged(cwd, c)
      : res.exitCode === 128 ? whoHasLocked(cwd) ?? await whichFilesAreInConflict(cwd, c) ?? await whatIsMissingOfPerson(cwd, c) : undefined;
    if (why !== undefined) return new Error(why);
  } catch {
    // Then Git's own words are what is known.
  }
  return failedGit(cwd, 'git commit', res);
}
