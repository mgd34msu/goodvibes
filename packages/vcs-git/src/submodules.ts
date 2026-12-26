import { copyFileSync, existsSync, lstatSync, readdirSync, readFileSync, realpathSync, type Dirent } from 'node:fs';
import { join } from 'node:path';
import { removeTreeSync } from '@goodvibes/sandbox';
import { folderOf, listAllGit, listChangedFiles, listGit, look, nameText, placeOf, readGit } from './file-names.ts';
import { discoverRepoLayout } from './hardening.ts';
import {
  createTempCheckpointIndexDir,
  execHardenedGit,
  type GitExecOptions,
  type VcsContainmentOptions,
} from './index.ts';
import { updateIndex } from './sparse-checkout.ts';

/** What lies in a submodule of a worktree and nowhere else. */
export interface SubmoduleWork {
  /** From the top of the worktree, also for a submodule inside another one. */
  readonly path: string;
  /** Its own Git folder, when that could be looked at. */
  readonly gitDir?: string | undefined;
  /** Changed, new and staged files. */
  readonly files: number;
  /** Commits, at its place and on its branches, that none of its remotes has. */
  readonly commits: number;
  readonly stashed: boolean;
  /** Some files are marked so that Git does not say when they change. */
  readonly hidesChanges: boolean;
  /** Why that can't be told. */
  readonly problem?: string | undefined;
}

const SUBMODULES_AT_A_TIME = 8;
const NOTHING = { files: 0, commits: 0, stashed: false, hidesChanges: false } as const;

const HIDDEN_FROM_STATUS = /^([Sa-z]) (\d+ [0-9a-f]+) \d\t/;
const SUBMODULE = /^(\S) 160000 [^\t]*\t/;

/**
 * The submodules in the index of `top`, and the files that it marks so that Git leaves them out of its status, as
 * `git ls-files -v --stage` says them. Names are as `listGit` gives them.
 */
export async function listMarkedFiles(top: string, options: GitExecOptions): Promise<readonly string[]> {
  const found: string[] = [];
  await listGit(top, ['ls-files', '-v', '--stage', '-z'], options, (entry) => {
    if (HIDDEN_FROM_STATUS.test(entry) || SUBMODULE.test(entry)) found.push(entry);
  });
  return found;
}

export interface FilesHiddenFromStatus {
  /** What a sparse checkout does not put on disk, each with its mode and content. */
  readonly leftOut: ReadonlyMap<string, string>;
  /** The ones that are on disk. */
  readonly mayHaveChanged: readonly string[];
}

/** The files that Git leaves out of its status, among the entries of `listMarkedFiles`: skip-worktree is `S`, assume-unchanged a small letter. */
export function filesHiddenFromStatus(top: string, entries: Iterable<string>): FilesHiddenFromStatus {
  const isFolderThere = new Map<string, boolean>();
  const isThere = (name: string): boolean => {
    const folder = folderOf(name);
    let there = folder === '' || isFolderThere.get(folder);
    if (there === undefined) {
      there = isThere(folder);
      isFolderThere.set(folder, there);
    }
    return there && look(placeOf(top, name)) !== undefined;
  };
  const leftOut = new Map<string, string>();
  const mayHaveChanged: string[] = [];
  for (const entry of entries) {
    const [, mark, content] = HIDDEN_FROM_STATUS.exec(entry) ?? [];
    if (content === undefined) continue;
    const name = entry.slice(entry.indexOf('\t') + 1);
    if (mark === 'S' && !isThere(name)) leftOut.set(name, content);
    else mayHaveChanged.push(name);
  }
  return { leftOut, mayHaveChanged };
}

/** The changed files that Git keeps quiet about, because the index marks them so. `entries` as above. */
async function findChangesNotShown(top: string, entries: readonly string[], c: VcsContainmentOptions | undefined): Promise<readonly string[]> {
  const marked = filesHiddenFromStatus(top, entries).mayHaveChanged;
  const { gitDir } = discoverRepoLayout(top);
  if (marked.length === 0 || gitDir === undefined) return [];
  // Without the marks, and in a copy of the index: the user's own keeps them.
  const dir = await createTempCheckpointIndexDir(top, c);
  try {
    const copy: GitExecOptions = { ...c, env: { GIT_INDEX_FILE: join(dir, 'index') }, extraRwBinds: [dir] };
    copyFileSync(join(gitDir, 'index'), join(dir, 'index'));
    await updateIndex(top, ['--no-assume-unchanged'], marked, copy);
    await updateIndex(top, ['--no-skip-worktree'], marked, copy);
    const isMarked = new Set(marked);
    const changed = await listAllGit(top, ['diff', '--no-ext-diff', '--no-textconv', '--ignore-submodules=dirty', '--name-only', '-z'], copy);
    return changed.filter((name) => isMarked.has(name));
  } finally {
    removeTreeSync(dir);
  }
}

/** The submodules among the entries, without those that a sparse checkout leaves out. */
function submodulesIn(top: string, entries: readonly string[]): string[] {
  return entries.flatMap((entry) => {
    const mark = SUBMODULE.exec(entry)?.[1];
    // A folder that is not in UTF-8 is not one that Git can be started in.
    const path = nameText(entry.slice(entry.indexOf('\t') + 1));
    return mark === undefined || (mark === 'S' && !existsSync(join(top, path))) ? [] : [path];
  });
}

/**
 * The commits a submodule was put at before anything was made in it. They came with it, also when none of its remote
 * branches has them: a release that only a tag names, or the one commit of a shallow submodule. `onlyThose` says that
 * nothing was made in it at all.
 */
function commitsItCameWith(gitDir: string): { readonly shas: readonly string[]; readonly onlyThose: boolean } {
  let log: string;
  try {
    log = readFileSync(join(gitDir, 'logs', 'HEAD'), 'utf8');
  } catch {
    return { shas: [], onlyThose: false };
  }
  const shas = new Set<string>();
  for (const line of log.split('\n').filter(Boolean)) {
    const [, sha, doing] = /^[0-9a-f]+ ([0-9a-f]{40,64}) [^\t]*\t(.*)$/.exec(line) ?? [];
    if (!sha || !doing || !(doing.startsWith('clone: ') || (doing.startsWith('checkout: ') && doing.endsWith(` to ${sha}`)))) {
      return { shas: [...shas], onlyThose: false };
    }
    shas.add(sha);
  }
  return { shas: [...shas], onlyThose: shas.size > 0 };
}

/** How many commits of the submodule at `folder` none of its remotes has, or undefined when that can't be told. `of` says which count. */
export async function countCommitsOnlyHere(
  folder: string,
  of: readonly ('HEAD' | '--branches')[],
  containment?: VcsContainmentOptions,
): Promise<number | undefined> {
  const { gitDir } = discoverRepoLayout(folder);
  const known = gitDir === undefined ? [] : commitsItCameWith(gitDir).shas;
  const res = await execHardenedGit(folder, ['rev-list', '--count', ...of, '--not', '--remotes', ...known], containment);
  const count = Number.parseInt(res.stdout, 10);
  return res.ok && Number.isInteger(count) ? count : undefined;
}

async function inspectOne(folder: string, path: string, c: VcsContainmentOptions | undefined): Promise<SubmoduleWork[]> {
  let names: string[];
  try {
    if (!lstatSync(folder).isDirectory() || realpathSync.native(folder) !== folder) {
      return [{ ...NOTHING, path, problem: `The submodule "${path}" is not a folder of its own any more` }];
    }
    names = readdirSync(folder);
  } catch {
    return [{ ...NOTHING, path, problem: `The folder of the submodule "${path}" can't be read` }];
  }
  if (!names.includes('.git')) {
    if (names.length === 0) return [];
    return [{ ...NOTHING, path, problem: `There are files in the folder of the submodule "${path}", but it is not checked out: they are in no commit` }];
  }
  try {
    const [changed, marked, stash, commits] = await Promise.all([
      // Of the submodules inside it, Git compares only the commits: it would run what their settings say to look at their files.
      listChangedFiles(folder, ['-c', 'status.showUntrackedFiles=normal', 'status', '--ignore-submodules=dirty'], c),
      listMarkedFiles(folder, c ?? {}),
      readGit(folder, ['for-each-ref', '--format=%(refname)', 'refs/stash'], c ?? {}),
      countCommitsOnlyHere(folder, ['HEAD', '--branches'], c),
    ]);
    if (commits === undefined) return [{ ...NOTHING, path, problem: `The submodule "${path}" can't be checked: its commits can't be listed` }];
    const { gitDir } = discoverRepoLayout(folder);
    return [
      {
        path,
        ...(gitDir !== undefined ? { gitDir } : {}),
        files: changed.length + (await findChangesNotShown(folder, marked, c)).length,
        commits,
        stashed: stash.length > 0,
        hidesChanges: marked.some((entry) => HIDDEN_FROM_STATUS.test(entry)),
      },
      ...await inspectListed(folder, marked, c, `${path}/`),
    ];
  } catch (err) {
    return [{ ...NOTHING, path, problem: `The submodule "${path}" can't be checked: ${err instanceof Error ? err.message : String(err)}` }];
  }
}

async function inspectListed(top: string, entries: readonly string[], c: VcsContainmentOptions | undefined, within: string): Promise<SubmoduleWork[]> {
  const found: SubmoduleWork[] = [];
  const paths = submodulesIn(top, entries);
  for (let at = 0; at < paths.length; at += SUBMODULES_AT_A_TIME) {
    const some = await Promise.all(paths.slice(at, at + SUBMODULES_AT_A_TIME).map((path) => inspectOne(join(top, path), `${within}${path}`, c)));
    found.push(...some.flat());
  }
  return found;
}

/**
 * All submodules in the worktree at `top`, also those inside others, with what is only in them.
 * `entries` is what `listMarkedFiles` says there.
 */
export async function inspectSubmodules(top: string, entries: readonly string[], containment?: VcsContainmentOptions): Promise<readonly SubmoduleWork[]> {
  return await inspectListed(top, entries, containment, '');
}

/** The Git folders of submodules below `modules`, also of those that the checked out commit does not have. */
function gitDirsBelow(modules: string): string[] {
  let entries: Dirent[];
  try {
    entries = readdirSync(modules, { withFileTypes: true });
  } catch (err) {
    if (existsSync(modules)) throw err;
    return [];
  }
  return entries.filter((entry) => entry.isDirectory()).flatMap((entry) => {
    const dir = join(modules, entry.name);
    return existsSync(join(dir, 'objects')) ? [dir, ...gitDirsBelow(join(dir, 'modules'))] : gitDirsBelow(dir);
  });
}

export interface WorkNotInStatus {
  /** Changed files that Git keeps quiet about. */
  readonly files: readonly string[];
  readonly submodules: readonly SubmoduleWork[];
}

/**
 * What would be gone with a worktree although `git status` does not name it: work in its submodules, and changed files
 * that are marked to be left out. `folder` is the worktree or a folder in it. Throws when that can't be told.
 */
export async function findWorkNotInStatus(folder: string, containment?: VcsContainmentOptions): Promise<WorkNotInStatus> {
  const { worktreeRoot: top = folder, gitDir: adminDir, commonDir } = discoverRepoLayout(folder);
  const marked = await listMarkedFiles(top, containment ?? {});
  const [notShown, all] = await Promise.all([findChangesNotShown(top, marked, containment), inspectSubmodules(top, marked, containment)]);
  const work = all.filter((submodule) => submodule.files > 0 || submodule.commits > 0 || submodule.stashed || submodule.problem !== undefined);
  const found = { files: notShown.map(nameText), submodules: work };
  // A linked worktree has its own part of the Git folder, which goes with it. The Git folders of its submodules are in there.
  if (adminDir === undefined || commonDir === undefined || commonDir === adminDir) return found;
  const modules = join(adminDir, 'modules');
  const looked = new Set(all.flatMap(({ gitDir }) => gitDir === undefined ? [] : [realpathSync(gitDir)]));
  for (const gitDir of gitDirsBelow(modules)) {
    if (looked.has(realpathSync(gitDir)) || commitsItCameWith(gitDir).onlyThose) continue;
    const path = gitDir.slice(modules.length + 1).replaceAll('/modules/', '/');
    if (work.some((submodule) => submodule.path === path)) continue;
    work.push({ ...NOTHING, path, problem: `The submodule "${path}" is not checked out any more, and its Git folder ${gitDir} can hold commits that were never pushed` });
  }
  return found;
}

/** What a worktree has: `2 uncommitted files and 1 commit that was never pushed in the submodule "lib"`. */
export function describeSubmoduleWork(work: SubmoduleWork): string {
  if (work.problem !== undefined) return `work that may be only there (${work.problem})`;
  const parts = [
    ...(work.files > 0 ? [`${work.files} uncommitted ${work.files === 1 ? 'file' : 'files'}`] : []),
    ...(work.commits > 0 ? [work.commits === 1 ? '1 commit that was never pushed' : `${work.commits} commits that were never pushed`] : []),
    ...(work.stashed ? ['stashed changes'] : []),
  ];
  return `${parts.join(' and ')} in the submodule "${work.path}"`;
}
