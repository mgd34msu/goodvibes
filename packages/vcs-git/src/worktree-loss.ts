import { createHash } from 'node:crypto';
import type { WorktreeLoss } from '@goodvibes/contracts';
import { listAllGit, listChangedFiles, nameText } from './file-names.ts';
import { execHardenedGit, type GitWorktreeInfo, type VcsContainmentOptions } from './index.ts';
import { describeSubmoduleWork, findWorkNotInStatus } from './submodules.ts';
import { onlyInCopy, sharedWithFolder } from './worktree-copies.ts';

const NAMES_SHOWN = 5;
const COMMITS_SHOWN = 3;

function listed(count: number, names: readonly string[], shown: number, separator: string): string {
  const more = count - Math.min(names.length, shown);
  return `${names.slice(0, shown).join(separator)}${more > 0 ? ` and ${more} more` : ''}`;
}

/** A worktree that is not the main one, with the others of its repository. */
export interface LinkedWorktree {
  readonly worktree: GitWorktreeInfo;
  /** Whether the folder at its path is its own. Another one can be there by now, and it stays. */
  readonly folder: 'own' | 'foreign' | 'gone';
  readonly others: readonly GitWorktreeInfo[];
}

/**
 * Looks at what would be lost with a linked worktree. Its branch stays, unless `branchGoesToo`. What can't be told is a
 * line of its own.
 */
export async function inspectWorktreeLoss(
  repoRoot: string,
  { worktree, folder, others }: LinkedWorktree,
  options?: VcsContainmentOptions & { readonly branchGoesToo?: boolean | undefined },
): Promise<WorktreeLoss> {
  const { branchGoesToo, ...c } = options ?? {};
  const { path, branch, headSha } = worktree;
  const isDetached = branch === 'detached';
  const lost: string[] = [];
  const notes: string[] = [];
  let files: string[] = [];
  const git = (cwd: string, args: readonly string[]) => execHardenedGit(cwd, args, c);
  const cannotTell = (what: string, why: string): void => {
    lost.push(`${what} can't be looked at, so there may be more: ${why.trim()}`);
  };

  const shared = folder === 'own' ? await sharedWithFolder(path, c) : undefined;
  if (folder === 'own') {
    const asError = (err: unknown): Error => (err instanceof Error ? err : new Error(String(err)));
    const [changed, other, ignored] = await Promise.all([
      // Every new file by itself, also when the user's Git leaves them out of `git status`.
      listChangedFiles(path, ['status', '--untracked-files=all', '--ignore-submodules=dirty'], c)
        .then((names) => (shared === undefined ? names : onlyInCopy(path, names, shared, c))).catch(asError),
      findWorkNotInStatus(path, c).catch(asError),
      listAllGit(path, ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z'], c).catch(asError),
    ]);
    if (changed instanceof Error) cannotTell('Its files', changed.message);
    files = [...changed instanceof Error ? [] : changed.map(nameText), ...other instanceof Error ? [] : other.files];
    if (files.length > 0) {
      lost.push(`${files.length === 1 ? '1 file that is' : `${files.length} files that are`} in no commit: ${listed(files.length, files, NAMES_SHOWN, ', ')}`);
    }
    if (other instanceof Error) cannotTell('Its submodules', other.message);
    else for (const submodule of other.submodules) lost.push(submodule.problem ?? describeSubmoduleWork(submodule));
    if (ignored instanceof Error) cannotTell('The files in it that Git ignores', ignored.message);
    else if (ignored.length > 0) notes.push(`Files that Git ignores go with it: ${listed(ignored.length, ignored.slice(0, NAMES_SHOWN).map(nameText), NAMES_SHOWN, ', ')}`);
  } else {
    notes.push(folder === 'gone' ? 'Its folder is not there any more.' : 'The folder there does not belong to it any more, so the folder stays.');
  }

  const isCommit = (sha: string): boolean => /[1-9a-f]/.test(sha);
  if ((isDetached || branchGoesToo) && isCommit(headSha)) {
    const onlyThere = [
      headSha, '--not', ...(isDetached ? [] : [`--exclude=${branch}`]), '--branches', '--remotes', '--tags',
      ...others.flatMap((one) => (isCommit(one.headSha) ? [one.headSha] : [])),
      ...(shared === undefined ? [] : [shared]),
    ];
    const [counted, named] = await Promise.all([
      git(repoRoot, ['rev-list', '--count', ...onlyThere]),
      git(repoRoot, ['log', '--no-show-signature', `--max-count=${COMMITS_SHOWN}`, '--format=%h %s', ...onlyThere]),
    ]);
    const count = Number.parseInt(counted.stdout, 10);
    if (!counted.ok || !named.ok || !Number.isInteger(count)) {
      cannotTell('Its commits', counted.stderr || named.stderr);
    } else if (count > 0) {
      const commits = listed(count, named.stdout.split('\n').filter(Boolean), COMMITS_SHOWN, '; ');
      lost.push(`${count === 1 ? '1 commit that is' : `${count} commits that are`} on no ${isDetached ? '' : 'other '}branch: ${commits}`);
    }
  }
  if (!isDetached && !branchGoesToo) notes.push(`The branch "${branch}" stays, with its commits.`);
  if (worktree.locked) notes.push(worktree.lockReason ? `It is locked: ${worktree.lockReason}` : 'It is locked.');
  const state = createHash('sha256').update(JSON.stringify([path, branch, folder, files, lost, worktree.locked ?? false])).digest('hex');
  return { path, branch, lost, notes, state };
}
