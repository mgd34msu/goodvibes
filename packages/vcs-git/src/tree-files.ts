import { listGit, nameText, textName } from './file-names.ts';
import type { GitExecOptions } from './index.ts';

/** Of an entry in a tree or an index, `mode sha`: what it begins with when it is another repository, or a folder. */
export const SUBMODULE = '160000 ';
export const FOLDER = '040000 ';

/** The names as arguments of a command. Nothing when that are too many, or when one is no text: then Git lists everything. */
function asArguments(names: ReadonlySet<string>, most: number): readonly string[] | undefined {
  if (names.size > most) return undefined;
  const texts = Array.from(names, nameText);
  let bytes = 0;
  for (const name of names) bytes += name.length + 1;
  return bytes <= 128 * 1024 && texts.every((text) => names.has(textName(text))) ? texts : undefined;
}

/** What a tree or commit has at each of these names, as `mode sha`. All names here are as `listGit` gives them. */
export async function findInTree(top: string, tree: string, names: Iterable<string>, options: GitExecOptions): Promise<ReadonlyMap<string, string>> {
  const wanted = new Set(names);
  const found = new Map<string, string>();
  if (wanted.size === 0 || !tree) return found;
  // Git goes only into the folders on the way to them.
  const few = asArguments(wanted, 1000);
  await listGit(top, ['--literal-pathspecs', 'ls-tree', '-t', '-z', '--full-tree', ...(few ? ['--', tree, ...few] : ['-r', '--', tree])], options, (entry) => {
    const tab = entry.indexOf('\t');
    const name = entry.slice(tab + 1);
    if (!wanted.has(name)) return;
    const [mode, , sha] = entry.slice(0, tab).split(' ');
    found.set(name, `${mode} ${sha}`);
  });
  return found;
}

/** Which of these names are in the index. */
export async function findInIndex(top: string, names: Iterable<string>, options: GitExecOptions): Promise<ReadonlySet<string>> {
  const wanted = new Set(names);
  const found = new Set<string>();
  if (wanted.size === 0) return found;
  // Git compares every file with each of them.
  const few = asArguments(wanted, 20);
  await listGit(top, ['--literal-pathspecs', 'ls-files', '--cached', '-z', ...(few ? ['--', ...few] : [])], options, (name) => {
    if (wanted.has(name)) found.add(name);
  });
  return found;
}

/** Files that are not the same in two places, each as `mode sha`. Null where there is none. */
export type Differences = ReadonlyMap<string, { readonly head: string | null; readonly now: string | null }>;

/** Reads what a Git command writes with `--raw -z --no-renames`. */
export async function listDifferences(top: string, command: readonly string[], options: GitExecOptions, below = ''): Promise<Differences> {
  const differences = new Map<string, { head: string | null; now: string | null }>();
  let how: { head: string | null; now: string | null } | undefined;
  const where = below ? ['--', nameText(below)] : ['--'];
  await listGit(top, ['--literal-pathspecs', ...command, '--raw', '-z', '--no-renames', '--ignore-submodules=none', ...where], options, (part) => {
    if (how === undefined) {
      const [headMode, mode, headSha, sha] = part.slice(1).split(' ');
      const content = (itsMode: string | undefined, itsSha: string | undefined): string | null => (itsMode === '000000' ? null : `${itsMode} ${itsSha}`);
      how = { head: content(headMode, headSha), now: content(mode, sha) };
    } else {
      // The folder itself can have been a file.
      if (below === '' || part !== below) differences.set(part, how);
      how = undefined;
    }
  });
  return differences;
}
