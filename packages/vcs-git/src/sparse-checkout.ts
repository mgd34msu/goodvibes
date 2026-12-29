import { canLeaveOutFiles, Pace } from '@goodvibes/sandbox';
import { listGit, readGit } from './file-names.ts';
import { discoverRepoLayout } from './hardening.ts';
import type { GitExecOptions, VcsContainmentOptions } from './index.ts';
import { filesHiddenFromStatus, listMarkedFiles } from './submodules.ts';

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
  const { leftOut } = await filesHiddenFromStatus(top, await listMarkedFiles(top, containment));
  if (leftOut.size === 0) return;
  /** Those that are in there, and those of them that are in there in another way. */
  const [there, others] = [new Set<string>(), new Set<string>()];
  await listGit(top, ['ls-files', '--stage', '-z'], indexOptions, (entry) => {
    const tab = entry.indexOf('\t');
    const name = entry.slice(tab + 1);
    const content = leftOut.get(name);
    if (content === undefined) return;
    there.add(name);
    if (!entry.startsWith(`${content} `)) others.add(name);
  });
  const pace = new Pace();
  const toAdd: (readonly [name: string, content: string])[] = [];
  const toMark: string[] = [];
  for (const [name, content] of leftOut) {
    if (asStaged && (others.has(name) || !there.has(name))) toAdd.push([name, content]);
    if (asStaged || there.has(name)) toMark.push(name);
    if (pace.isDue()) await pace.rest();
  }
  await addToIndex(top, toAdd, indexOptions);
  await updateIndex(top, ['--skip-worktree'], toMark, indexOptions);
}
