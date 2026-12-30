import { listAllGit, listChangedFiles, nameText } from './file-names.ts';
import { pickContainment, type VcsContainmentOptions } from './index.ts';

/** What a folder of a repository has that no remote has: another copy of the repository may lack it. */
export interface WorkOnlyHere {
  /** The branches that end in a commit no remote has, the newest first. */
  readonly branches: readonly { readonly name: string; readonly sha: string; readonly at: number }[];
  /** How many files are changed and in no commit. */
  readonly files: number;
}

const HEADS = 'refs/heads/';
/** More branches than anybody has at work. Old ones that nobody has deleted can be hundreds. */
const MAX_BRANCHES = 50;

export async function workOnlyHere(folder: string, containment?: VcsContainmentOptions): Promise<WorkOnlyHere> {
  const c = pickContainment(containment);
  const [ends, files] = await Promise.all([
    listAllGit(folder, [
      'log', '--branches', '--not', '--remotes', '--simplify-by-decoration', '--decorate=full', `--decorate-refs=${HEADS}`,
      '--format=%H %ct %D', `--max-count=${MAX_BRANCHES}`,
    ], c, '\n'),
    listChangedFiles(folder, ['status', '--ignore-submodules=all'], c),
  ]);
  return {
    branches: ends.flatMap((line) => {
      const [, sha = '', at = '', names = ''] = /^([0-9a-f]+) (\d+) (.*)$/.exec(line) ?? [];
      return names.split(', ').flatMap((name) => {
        const ref = name.slice(name.lastIndexOf(' ') + 1);
        return ref.startsWith(HEADS) ? [{ name: nameText(ref.slice(HEADS.length)), sha, at: Number(at) * 1000 }] : [];
      });
    }),
    files: files.length,
  };
}
