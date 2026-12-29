import { existsSync } from 'node:fs';
import { join, relative } from 'node:path';
import { escapesRelative, Pace } from '@goodvibes/sandbox';
import { readGit } from './file-names.ts';
import { discoverRepoLayout, type VcsContainmentOptions } from './index.ts';
import { isRepositoryDir } from './nested-repositories.ts';
import { canBeSparse } from './sparse-checkout.ts';

const list = async (folder: string, args: readonly string[], c: VcsContainmentOptions): Promise<string> => (await readGit(folder, args, c)).toString();

/** Paths in a folder below, as paths from the folder above it. */
const below = (names: string, folder: string): string => names && `${folder}/${names.slice(0, -1).replaceAll('\0', `\0${folder}/`)}\0`;

/** So many characters of a list are gone through at once, which takes a few milliseconds. */
const CHARS_AT_ONCE = 256 * 1024;

/** The files in a list with marks. A sparse checkout has files in Git that are not in the folder, and Git marks them with an S. */
async function thoseHere(marked: string): Promise<string> {
  const pace = new Pace();
  const parts: string[] = [];
  for (let start = 0, end; start < marked.length; start = end) {
    end = marked.indexOf('\0', start + CHARS_AT_ONCE) + 1 || marked.length;
    parts.push(marked.slice(start, end).replace(/(?<=^|\0)(?:S [^\0]*\0|[A-Z] )/g, ''));
    if (pace.isDue()) await pace.rest();
  }
  return parts.join('');
}

/** A folder with a repository of its own ends with a slash in a list. Git doesn't look into it. */
function withoutRepositories(names: string): { readonly files: string; readonly repositories: readonly string[] } {
  const parts: string[] = [];
  const repositories: string[] = [];
  let from = 0;
  for (let end; (end = names.indexOf('/\0', from)) > 0; from = end + 2) {
    const start = names.lastIndexOf('\0', end) + 1;
    parts.push(names.slice(from, start));
    repositories.push(names.slice(start, end));
  }
  return { files: parts.length > 0 ? `${parts.join('')}${names.slice(from)}` : names, repositories };
}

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
    list(folder, ['ls-files', ...(isSparse ? ['-t'] : []), '-z'], c).then(async (names) => {
      const here = isSparse ? await thoseHere(names) : names;
      if (here) onPart(here);
      return here;
    }),
    list(folder, ['ls-files', '--others', '--exclude-standard', '-z'], c),
    submoduleFolders(folder, top, c),
  ]);
  const { files, repositories } = withoutRepositories(others);
  if (files) onPart(files);
  for (const path of [...submodules, ...repositories]) await listFilesWithGit(join(folder, path), (names) => onPart(below(names, path)), c);
  return known !== '' || others !== '';
}
