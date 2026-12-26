import { canLeaveOutFiles } from '@goodvibes/sandbox';
import { listAllGit, readGit } from './file-names.ts';
import { discoverRepoLayout } from './hardening.ts';
import type { GitExecOptions, VcsContainmentOptions } from './index.ts';
import { filesHiddenFromStatus } from './submodules.ts';

/** Runs `git update-index` for any number of files. */
export async function updateIndex(cwd: string, options: readonly string[], names: readonly string[], indexOptions: GitExecOptions): Promise<void> {
  if (names.length === 0) return;
  await readGit(cwd, ['update-index', '-z', ...options, '--stdin'], { ...indexOptions, input: Buffer.from(names.join('\0'), 'latin1') });
}

/** Puts files into an index, each with its mode and the name of its contents. */
export async function addToIndex(cwd: string, files: Iterable<readonly [name: string, content: string]>, indexOptions: GitExecOptions): Promise<void> {
  const lines = Array.from(files, ([name, content]) => `${content}\t${name}\0`);
  if (lines.length === 0) return;
  await readGit(cwd, ['update-index', '--replace', '-z', '--index-info'], { ...indexOptions, input: Buffer.from(lines.join(''), 'latin1') });
}

/** Whether files can be left out of the checkout at `cwd`. */
export const canBeSparse = (cwd: string): boolean => canLeaveOutFiles(discoverRepoLayout(cwd).gitDir);

/**
 * Marks the files that a sparse checkout leaves out in the temporary index of `indexOptions` as well. Git would take
 * them for deleted otherwise. With `asStaged` they are in there with what is staged of them, too.
 */
export async function keepLeftOutFiles(
  cwd: string,
  containment: VcsContainmentOptions,
  indexOptions: GitExecOptions,
  asStaged: boolean,
): Promise<void> {
  if (!canBeSparse(cwd)) return;
  const top = discoverRepoLayout(cwd).worktreeRoot ?? cwd;
  let files = [...filesHiddenFromStatus(top, await listAllGit(top, ['ls-files', '-v', '--stage', '-z'], containment)).leftOut];
  if (files.length === 0) return;
  const inThere = new Map((await listAllGit(top, ['ls-files', '--stage', '-z'], indexOptions)).map((entry) => {
    const tab = entry.indexOf('\t');
    return [entry.slice(tab + 1), entry.slice(0, tab).split(' ').slice(0, 2).join(' ')] as const;
  }));
  if (asStaged) {
    await addToIndex(top, files.filter(([name, content]) => inThere.get(name) !== content), indexOptions);
  } else {
    files = files.filter(([name]) => inThere.has(name));
  }
  await updateIndex(top, ['--skip-worktree'], files.map(([name]) => name), indexOptions);
}
