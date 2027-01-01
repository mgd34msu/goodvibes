/*
 * What Git can't take in from other repositories in the project. One without a commit, as a new app that someone has set
 * up there, keeps it from adding anything else either. A file in one it passes over without a word.
 */
import { join, relative } from 'node:path';
import { isDamagedName, listAllGit, listGit, look, nameText, placeOf } from './file-names.ts';
import { discoverRepoLayout, readHashSize } from './hardening.ts';
import { execHardenedGit, type VcsContainmentOptions } from './index.ts';
import { createNestedRepositoryLookup } from './nested-repositories.ts';
import { readCommitOf } from './submodule-commits.ts';

/** So many names stand in a sentence. */
const NAMED = 5;

export const listNames = (names: readonly string[]): string => {
  const more = names.length - NAMED;
  return `${names.slice(0, NAMED).map((name) => `"${name}"`).join(', ')}${more > 0 ? ` and ${more} more` : ''}`;
};

export const describeWithoutCommit = (names: readonly string[]): string => (names.length === 1
  ? `${listNames(names)} was left out, because it is a Git repository of its own that has no commit yet.`
  : `${listNames(names)} were left out, because they are Git repositories of their own that have no commit yet.`);

export const describePassedOver = (names: readonly string[]): string => (names.length === 1
  ? `${listNames(names)} was left out, because it is in another Git repository.`
  : `${listNames(names)} were left out, because they are in other Git repositories.`);

/** Those in `cwd` that Git doesn't ignore, as `listGit` gives names: from the top of the repository. */
export async function findWithoutCommit(cwd: string, c: VcsContainmentOptions): Promise<readonly string[]> {
  const { worktreeRoot, gitDir, commonDir } = discoverRepoLayout(cwd);
  if (worktreeRoot === undefined || gitDir === undefined) return [];
  const hashSize = readHashSize(gitDir, commonDir);
  const names: string[] = [];
  await listGit(cwd, ['ls-files', '--others', '--exclude-standard', '--full-name', '-z'], c, (name) => {
    if (name.endsWith('/')) names.push(name.replace(/\/+$/, ''));
  });
  const found: string[] = [];
  for (const name of names) {
    if (readCommitOf(placeOf(worktreeRoot, name), hashSize) !== undefined) continue;
    const text = nameText(name);
    // Git can only be started where the name is one that can be written.
    if (isDamagedName(text) || !(await execHardenedGit(join(worktreeRoot, text), ['rev-parse', '--verify', '--quiet', 'HEAD'], c)).ok) found.push(name);
  }
  return found;
}

/** Those of `names` that Git was to add and that are not in the index of the repository at `top`, as they are in another one. */
export async function findPassedOver(top: string, names: readonly string[], c: VcsContainmentOptions): Promise<readonly string[]> {
  const repositories = createNestedRepositoryLookup(top);
  const passed: string[] = [];
  for (const name of names) {
    if (repositories.around(name) === undefined || !look(placeOf(top, name)) || isDamagedName(nameText(name))) continue;
    // It can be one that the project had before the other repository was made around it.
    if ((await listAllGit(top, ['--literal-pathspecs', 'ls-files', '-z', '--', nameText(name)], c)).length === 0) passed.push(name);
  }
  return passed;
}

/** The same names, as they read from `cwd`. */
export function namesFrom(cwd: string, names: readonly string[]): string[] {
  const { worktreeRoot = cwd } = discoverRepoLayout(cwd);
  const below = relative(worktreeRoot, cwd);
  return names.map((name) => nameText(name).slice(below === '' ? 0 : below.length + 1));
}
