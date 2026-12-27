import { existsSync } from 'node:fs';
import { join, relative } from 'node:path';
import { escapesRelative } from '@goodvibes/sandbox';
import { readGit } from './file-names.ts';
import { discoverRepoLayout, type VcsContainmentOptions } from './index.ts';
import { isRepositoryDir } from './nested-repositories.ts';
import { canBeSparse } from './sparse-checkout.ts';

const list = async (folder: string, args: readonly string[], c: VcsContainmentOptions): Promise<string> => (await readGit(folder, args, c)).toString();

/** Paths in a folder below, as paths from the folder above it. */
const below = (names: string, folder: string): string => names && `${folder}/${names.slice(0, -1).replaceAll('\0', `\0${folder}/`)}\0`;

/** The submodules in a folder. Their files are in no list of the repository around them. */
async function submoduleFolders(folder: string, top: string, c: VcsContainmentOptions): Promise<readonly string[]> {
  if (!existsSync(join(top, '.gitmodules'))) return [];
  const listed = await list(top, ['config', '-z', '--file', '.gitmodules', '--get-regexp', String.raw`^submodule\..*\.path$`], c).catch(() => '');
  return listed.split('\0')
    .map((entry) => relative(folder, join(top, entry.slice(entry.indexOf('\n') + 1))))
    .filter((path) => path !== '' && !escapesRelative(path) && isRepositoryDir(join(folder, path)));
}

/**
 * The files of a folder that Git has or does not ignore, and those of the repositories in it. `onPart` gets them as paths
 * that each end with a zero byte: first those Git has, then the new ones, for which Git looks through all folders.
 * Tells whether Git knows any: a folder in no repository, or one that the repository around it ignores, has none.
 */
export async function listFilesWithGit(folder: string, onPart: (names: string) => void, c: VcsContainmentOptions): Promise<boolean> {
  const top = discoverRepoLayout(folder).worktreeRoot;
  if (!top) return false;
  const isSparse = canBeSparse(folder);
  const [known, others, submodules] = await Promise.all([
    list(folder, ['ls-files', ...(isSparse ? ['-t'] : []), '-z'], c).then((names) => {
      // A sparse checkout has files in Git that are not in the folder. Git marks them with an S.
      const here = isSparse ? names.replace(/(?<=^|\0)(?:S [^\0]*\0|[A-Z] )/g, '') : names;
      if (here) onPart(here);
      return here;
    }),
    list(folder, ['ls-files', '--others', '--exclude-standard', '-z'], c),
    submoduleFolders(folder, top, c),
  ]);
  // A folder with a repository of its own ends with a slash. Git doesn't look into it.
  const repositories: string[] = [];
  const files = others.replace(/([^\0]+)\/\0/g, (_, path: string) => {
    repositories.push(path);
    return '';
  });
  if (files) onPart(files);
  for (const path of [...submodules, ...repositories]) await listFilesWithGit(join(folder, path), (names) => onPart(below(names, path)), c);
  return known !== '' || others !== '';
}
