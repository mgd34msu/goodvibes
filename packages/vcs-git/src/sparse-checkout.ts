import { canLeaveOutFiles } from '@goodvibes/sandbox';
import { isDamagedName } from './file-names.ts';
import { discoverRepoLayout } from './hardening.ts';
import { CHECKPOINT_LISTING_MAX_OUTPUT_BYTES, execHardenedGit, type GitExecOptions, type VcsContainmentOptions } from './index.ts';
import { filesHiddenFromStatus } from './submodules.ts';

/** So many characters of names surely fit on one command line. */
const MAX_NAMES_PER_CALL = 100_000;

/** Divides the arguments for any number of files among as many calls as they need. Each entry holds those for one file. */
export function* inCalls(names: readonly (readonly string[])[]): Generator<readonly string[]> {
  for (let at = 0; at < names.length;) {
    const args: string[] = [];
    for (let length = 0; at < names.length && length < MAX_NAMES_PER_CALL; at += 1) {
      args.push(...names[at]!);
      length += names[at]!.join(' ').length + 1;
    }
    yield args;
  }
}

/** Runs `git update-index` for any number of files. Each entry of `names` holds the arguments for one of them. */
export async function updateIndex(
  cwd: string,
  options: readonly string[],
  names: readonly (readonly string[])[],
  indexOptions: GitExecOptions,
): Promise<void> {
  for (const args of inCalls(names)) {
    const res = await execHardenedGit(cwd, ['update-index', ...options, ...args], indexOptions);
    if (!res.ok) throw new Error(`git update-index failed: ${res.stderr || res.stdout}`);
  }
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
  const list = async (args: readonly string[], options: GitExecOptions): Promise<string> => {
    const res = await execHardenedGit(top, ['ls-files', ...args, '--stage', '-z'], { ...options, maxOutputBytes: CHECKPOINT_LISTING_MAX_OUTPUT_BYTES });
    if (!res.ok || res.truncated) throw new Error(`The files that are left out of the checkout can't be listed: ${res.truncated ? 'there are too many' : res.stderr.trim()}`);
    return res.stdout;
  };
  const { leftOut } = filesHiddenFromStatus(top, await list(['-v'], containment));
  let files = [...leftOut].filter(([path]) => !isDamagedName(path));
  if (files.length === 0) return;
  const inThere = new Map((await list([], indexOptions)).split('\0').filter(Boolean).map((entry) => {
    const tab = entry.indexOf('\t');
    return [entry.slice(tab + 1), entry.slice(0, tab).split(' ').slice(0, 2).join(' ')] as const;
  }));
  if (asStaged) {
    const others = files.filter(([path, content]) => inThere.get(path) !== content);
    await updateIndex(top, ['--add', '--replace'], others.map(([path, content]) => ['--cacheinfo', `${content.replace(' ', ',')},${path}`]), indexOptions);
  } else {
    files = files.filter(([path]) => inThere.has(path));
  }
  await updateIndex(top, ['--skip-worktree', '--'], files.map(([path]) => [path]), indexOptions);
}
