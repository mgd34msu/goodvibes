import { closeSync, constants, existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, statSync, type BigIntStats, type Dirent, type Stats } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { runBackendSyncProbe } from './backends.ts';
import { isGitDir } from './git-dir.ts';
import type { Mount, WatchedFolder } from './mounts.ts';
import { isPathAtOrInside, isPathStrictlyInside, realPath, remembered, resolveRealOrParent } from './paths.ts';
import { changeIn } from './worktree-check.ts';

/** A Git folder outside of the folders a command is shown. */
export interface GitFolder {
  readonly path: string;
  /** The top folder of the files it belongs to here. */
  readonly top: string;
  readonly writable: boolean;
  /** Hooks, settings and what leads to them: not even writable if the folder is. */
  readonly fixed: readonly string[];
  /** Those of them that are links. Nothing takes their place, but what they lead to outside of the folder is as open as it would be without them. */
  readonly links: readonly string[];
  /** Would lead Git to other hooks and settings, so nothing of this name is there any more once the command has ended. */
  readonly missing: readonly string[];
  /** Folders on the way to a fixed file: they must not be moved away either. */
  readonly onTheWay: readonly string[];
  /**
   * For a command that works in another worktree of the repository: where Git notes a rebase in the main one, with the
   * programs it runs next.
   */
  readonly rebase?: string | undefined;
  /** The `.git` file that leads to it, if a command could lead Git elsewhere by changing it. */
  readonly pointer?: string | undefined;
  /** Whether it is the one of a submodule and lies in a fixed folder of another one. */
  readonly isInFixed?: boolean | undefined;
  /**
   * For a repository with submodules, whose Git folders all lie in this one: the one that this real path belongs to, if the
   * command may write to it.
   */
  readonly submoduleAt?: ((path: string) => GitFolder | null) | undefined;
}

/**
 * The Git folder of a submodule that a command may write to. A repository can have thousands, and every command starts with all
 * of them, so what is found out about one is kept for the next command.
 */
export interface Submodule extends GitFolder {
  /** The Git folder of the repository that it is one of. */
  readonly project: string;
  /** What lies directly in it. Links aren't in either list. */
  readonly folders: readonly string[];
  readonly files: readonly string[];
  readonly mode: number;
  /** What was known about the folder itself, see `isUnchanged`. */
  readonly then: Stats;
}

/**
 * What is closed in a writable Git folder with Bubblewrap, whether it is there or not. What is `missing` goes when the command has
 * ended. Nothing can be mounted on the links, so there the helper sees to it that they stay.
 */
export const closedByMounts = (git: GitFolder): readonly string[] => [...git.fixed, ...(git.rebase ? [git.rebase] : [])];

/** The same with Landlock and on macOS, besides the links. What is `missing` can't be made there. */
export const closedIn = (git: GitFolder): readonly string[] => [...closedByMounts(git), ...git.missing];

/** The names directly in a Git folder that a command must not make or change there. */
export const closedNamesIn = (git: GitFolder): readonly string[] =>
  [...git.fixed, ...git.links, ...git.missing].filter((path) => dirname(path) === git.path).map((path) => basename(path));

/** The folder with the worktrees of a repository. Each one has a folder of its own in there. */
export const worktreesOf = (git: Pick<GitFolder, 'path'>): string => join(git.path, 'worktrees');
/** The name of the worktree a command works in, among those of the repository, or nothing if it isn't in one. */
export const ownWorktreeIn = (git: GitFolder): string => (git.onTheWay.length > 0 ? basename(git.onTheWay.at(-1) ?? '') : '');

/** The settings of a Git folder. Which remote branch belongs to a branch is all of it that a command can change. */
export const settingsFileOf = (git: GitFolder): string => join(git.path, 'config');

/**
 * What a command sees of a writable Git folder. Each folder with something fixed in it is read-only as a whole, and only
 * the folders in it are writable: the protection of a single file would be gone as soon as another program puts a new
 * file in its place, as Git does each time it saves settings. What Git makes beside the fixed files, the helper makes. And
 * what a command does with the other worktrees of the repository goes through the helper as well (see `worktree-helper-scripts.ts`).
 */
export function gitFolderView(git: GitFolder): { readonly mounts: readonly Mount[]; readonly watched: readonly WatchedFolder[] } {
  const never = new Map<string, Set<string>>([[git.path, new Set(['worktrees', ...(git.rebase ? [basename(git.rebase)] : [])])]]);
  for (const path of [...git.fixed, ...git.links]) never.set(dirname(path), (never.get(dirname(path)) ?? new Set()).add(basename(path)));
  const bind = (path: string): Mount => ({ kind: 'bind', source: path, path, folder: true });
  const mounts: Mount[] = [];
  for (const [folder, names] of never) {
    mounts.push({ kind: 'ro-bind', source: folder, path: folder, folder: true });
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      if (entry.isDirectory() && !names.has(entry.name)) mounts.push(bind(join(folder, entry.name)));
    }
  }
  return {
    mounts,
    watched: [...never].map(([folder, names]) => ({ seenAt: folder, target: folder, never: [...names], ownWorktree: folder === git.path ? ownWorktreeIn(git) : undefined })),
  };
}

/**
 * What nothing may be made of in the folder of a worktree that the command can't change: what says where it is and which settings
 * it has, and the folders by which Git takes something for begun and goes on with it, or where submodules have their settings.
 */
const CLOSED_IN_OTHERS = ['commondir', 'gitdir', 'config.worktree', 'rebase-merge', 'rebase-apply', 'sequencer', 'modules'] as const;
export const closedInOther = (folder: string): readonly string[] => CLOSED_IN_OTHERS.map((name) => join(folder, name));

/**
 * What is seen to before Linux 5.9 where the command writes to the Git folder itself: that of a submodule, and one on another
 * disk than the folders of the command. Nobody can make a file for it there, so each thing that is fixed is closed by a mount
 * of its own. What isn't there can't be. So the helper sees to it that nothing gets such a name, and deletes at once what the
 * command makes there all the same: `missing`, all of it for worktrees that the command can't change. `others` are their folders.
 */
export function freeGitFolder(git: GitFolder | Submodule, others: readonly string[]): FreeGitFolder {
  const known = others.length === 0 ? knownFree.get(git) : undefined;
  if (known) return known;
  const closed = [...closedByMounts(git), ...others.flatMap(closedInOther)];
  const isThere = (path: string): boolean => lstatSync(path, { throwIfNoEntry: false }) !== undefined;
  const never = [...closed, ...git.links];
  const folders = [...new Set(never.map((path) => dirname(path)))];
  const free: FreeGitFolder = {
    path: git.path,
    watched: folders.map((folder) => (
      { seenAt: folder, target: folder, isFree: true, never: never.flatMap((path) => (dirname(path) === folder ? [basename(path)] : [])) }
    )),
    fixed: closed.filter(isThere),
    missing: closed.filter((path) => !isThere(path)),
  };
  // A submodule is described anew when something has come or gone directly in it.
  if ('then' in git && others.length === 0 && folders.every((folder) => folder === git.path)) knownFree.set(git, free);
  return free;
}

const knownFree = new WeakMap<GitFolder, FreeGitFolder>();

export interface FreeGitFolder {
  readonly path: string;
  readonly watched: readonly WatchedFolder[];
  /** What is there and closed. Another one in its place is closed as well. */
  readonly fixed: readonly string[];
  readonly missing: readonly string[];
}

export interface GitAccess {
  readonly folders: readonly GitFolder[];
  /** Those of the submodules in these repositories, unless somebody asks about each one later. */
  readonly submodules: readonly Submodule[];
  /**
   * The repositories the shown folders are a part of. They are shown too, but never writable: without them, Git would
   * take every other file for deleted, and the next commit would delete it.
   */
  readonly around: readonly string[];
}

const smallFile = (path: string): string | null => {
  const st = lstatSync(path);
  return st.isFile() && st.size <= 4096 ? readFileSync(path, 'utf8').trim() : null;
};

/** Whether each worktree of a repository has settings of its own as well, in a file `config.worktree`. */
export const hasSeparateSettings = (project: string): boolean =>
  /^\s*(?:\[[^\]\n]*\]\s*)?worktreeconfig\b(?!\s*=\s*(?:false|no|off|0)\b)/im.test(readFileSync(join(project, 'config'), 'utf8'));

const endOfLine = (text: string, from: number): number => {
  const end = text.indexOf('\n', from);
  return end === -1 ? text.length : end;
};

const ESCAPED: Readonly<Record<string, string>> = { n: '\n', t: '\t', b: '\b' };

/** What Git takes for the value of a setting: without quotation marks, a comment, or the spaces around it. `from` is behind the `=`. */
function valueAt(text: string, from: number): { readonly value: string; readonly end: number } {
  let [value, kept, isQuoted, at] = ['', 0, false, from];
  for (; at < text.length && text[at] !== '\n'; at += 1) {
    const char = text[at] ?? '';
    if (!isQuoted && (char === '#' || char === ';')) return { value: value.slice(0, kept), end: endOfLine(text, at) };
    if (!isQuoted && /\s/.test(char)) {
      if (value !== '') value += char;
      continue;
    }
    if (char === '"') isQuoted = !isQuoted;
    else if (char === '\\') {
      at += 1;
      const next = text[at] ?? '';
      // At the end of a line it goes on in the next one.
      if (next === '\n') continue;
      value += ESCAPED[next] ?? next;
    } else value += char;
    kept = value.length;
  }
  return { value: value.slice(0, kept), end: at };
}

/** The last value of a setting of the section `core` in the text of a settings file. */
function lastInCore(text: string, name: string): string | undefined {
  let last: string | undefined;
  for (const { 0: section, index } of text.matchAll(/^\ufeff?[ \t]*\[core\]/gim)) {
    // A setting can stand on the line of its section as well.
    for (let at = index + section.length; at < text.length && text[at] !== '[';) {
      if (/\s/.test(text[at] ?? '')) {
        at += 1;
        continue;
      }
      const line = text.slice(at, endOfLine(text, at));
      const [before = '', key = ''] = /^([\w-]*)[ \t]*/.exec(line) ?? [];
      const isSet = line[before.length] === '=';
      const { value, end } = isSet ? valueAt(text, at + before.length + 1) : { value: 'true', end: at + line.length };
      if (key.toLowerCase() === name) last = value;
      at = end;
    }
  }
  return last;
}

/**
 * A setting of the section `core` of a Git folder. Git moves the first two to `config.worktree` when it starts to use that file.
 * `worktree` is the folder in there of a linked worktree that it is about.
 */
export function coreSetting(own: string, name: 'worktree' | 'bare' | 'hookspath', worktree = own): string | null {
  const separate = join(worktree, 'config.worktree');
  for (const file of [...(hasSeparateSettings(own) && existsSync(separate) ? [separate] : []), join(own, 'config')]) {
    const value = lastInCore(readFileSync(file, 'utf8').replaceAll('\r\n', '\n'), name);
    if (value) return value;
  }
  return null;
}

/** Where a repository says that its hooks are, for the worktree with its top folder here. Null if it doesn't say so. */
export function hooksPathOf(own: string, top: string): string | null {
  const found = hasSeparateSettings(own) ? repositoryAt(top, () => false) : undefined;
  return coreSetting(own, 'hookspath', found?.project === own ? found.own : own);
}

/** The folder whose files a submodule's Git folder keeps, as its settings say. */
function filesOfSubmodule(own: string): string | null {
  const value = coreSetting(own, 'worktree');
  return value === null ? null : realPath(resolve(own, value));
}

/** The folder a Git folder belongs to, if its settings name one, as the ones of a submodule do. */
export function folderOfGitFolder(own: string): string | null {
  try {
    return filesOfSubmodule(own);
  } catch {
    return null;
  }
}

/** Whether the `.git` in this folder is this Git folder, or leads to it. */
function leadsTo(folder: string, own: string): boolean {
  const pointer = join(folder, '.git');
  if (statSync(pointer).isDirectory()) return realPath(pointer) === own;
  const target = /^gitdir: (.+)$/.exec(smallFile(pointer) ?? '')?.[1];
  return target !== undefined && realPath(resolve(folder, target)) === own;
}

/**
 * Whether a `core.worktree` names the very folder that Git has set it for. Any other one would have Git work on files
 * that are not the ones of the folder it was opened in.
 */
export function isOwnWorktreeSetting(setting: {
  /** The settings file it stands in, and the folder it names. */
  readonly file: string;
  readonly named: string;
  /** Whether that file turns on separate settings for each worktree. */
  readonly separateSettings: boolean;
  /** Where Git was opened. */
  readonly opened: { readonly worktreeRoot: string; readonly gitDir: string; readonly commonDir?: string | undefined };
}): boolean {
  const { file, named, opened } = setting;
  try {
    const own = realPath(dirname(file));
    const isOfOther = opened.commonDir !== undefined && own === realPath(opened.commonDir) && own !== realPath(opened.gitDir)
      && !(setting.separateSettings && basename(file) === 'config');
    if (!isOfOther) return realPath(named) === realPath(opened.worktreeRoot);
    // It is about the submodule this worktree was made from, and Git passes over it here.
    if (existsSync(join(named, '.git'))) return leadsTo(named, own);
    // The files of the submodule have been taken away meanwhile.
    const project = own.slice(0, Math.max(0, own.indexOf('/.git/modules/')));
    return project !== '' && isPathStrictlyInside(resolve(named), project);
  } catch {
    return false;
  }
}

const isGitFolder = (path: string): boolean =>
  statSync(join(path, 'HEAD')).isFile() && ['objects', 'refs'].every((name) => statSync(join(path, name)).isDirectory()) && !existsSync(join(path, 'commondir'));

/** Whether a Git folder is one without files, or the one of the folder it lies in. */
const isOfOtherFiles = (own: string): boolean =>
  /^(?:true|yes|on|1)$/i.test(coreSetting(own, 'bare') ?? '') || (basename(own) === '.git' && readdirSync(dirname(own)).length > 1);

let isTrustedByPerson: (folder: string) => boolean = () => false;

/** Sets how to find out whether the person trusts a folder. */
export function setTrustedFolderCheck(check: (folder: string) => boolean): void {
  isTrustedByPerson = check;
}

/** Whether the person trusts a folder. */
export const isTrustedFolder = (folder: string): boolean => isTrustedByPerson(folder);

interface Repository {
  readonly project: string;
  readonly own: string;
  /** The `.git` file, if nothing but it says that the Git folder belongs here. */
  readonly pointer?: string | undefined;
}

/**
 * The Git folder of the repository with its top here, and in it the one of the worktree if it is one. Undefined if Git
 * would go on looking further up, null if it wouldn't but can't be let in. A `.git` file says where the folder is, but
 * whatever runs beside the file can write it, so the Git folder has to name this place too. One made with
 * `--separate-git-dir` doesn't, so `mayFollow` decides.
 */
function repositoryAt(top: string, mayFollow: (own: string) => boolean): Repository | null | undefined {
  const pointer = join(top, '.git');
  try {
    lstatSync(pointer);
  } catch {
    // Nor further up than a Git folder itself, such as that of a submodule. `.git` belongs to the folder it is in.
    return basename(top) !== '.git' && isGitDir(top) ? null : undefined;
  }
  try {
    const found = statSync(pointer, { throwIfNoEntry: false });
    if (!found) return undefined; // A link to nothing
    if (found.isDirectory()) {
      const own = realPath(pointer);
      if (!isPathAtOrInside(own, top)) return null;
      if (!isGitDir(own)) return undefined;
      return isGitFolder(own) ? { project: own, own } : null;
    }
    const target = /^gitdir: (.+)$/.exec(smallFile(pointer) ?? '')?.[1];
    if (!target) return null;
    const own = realPath(resolve(top, target));
    if (basename(dirname(own)) === 'worktrees' && existsSync(join(own, 'gitdir'))) {
      const project = dirname(dirname(own));
      const back = smallFile(join(own, 'gitdir'));
      return back && realPath(resolve(own, back)) === realPath(pointer) && isGitFolder(project) ? { project, own } : null;
    }
    if (!isGitFolder(own)) return null;
    const files = filesOfSubmodule(own);
    if (files !== null) return files === realPath(top) ? { project: own, own } : null;
    return !isOfOtherFiles(own) && mayFollow(own) ? { project: own, own, pointer } : null;
  } catch {
    return null;
  }
}

/** The repository that Git works with in a folder, and `top`, where its files are. A Git folder somewhere else only counts when the person trusts the folder. */
export function repositoryAround(folder: string): Repository & { readonly top: string } | undefined {
  for (let top = folder; ; top = dirname(top)) {
    const found = repositoryAt(top, () => isTrustedByPerson(folder));
    if (found) return { ...found, top };
    if (found === null || top === dirname(top)) return undefined;
  }
}

/** What has only just been written can change once more without its times telling. */
const TIMES_APART_MS = 2000;
const stampOf = (st: BigIntStats): string => `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
const isSettled = (st: BigIntStats | Stats): boolean => Number(st.ctimeMs) + TIMES_APART_MS < Date.now();
/**
 * Not any more as soon as something is made, renamed or deleted directly in a folder, a file is written, or its permissions change.
 * This is asked about thousands at a time, and whole numbers of any size would take half as long again.
 */
export const isUnchanged = (now: Stats, then: Stats): boolean =>
  now.ctimeMs === then.ctimeMs && now.mtimeMs === then.mtimeMs && now.ino === then.ino && now.size === then.size && now.dev === then.dev;
/** For `isUnchanged` later on. Undefined where that couldn't be told. */
export function settledStats(path: string): Stats | undefined {
  const st = lstatSync(path, { throwIfNoEntry: false });
  return st && isSettled(st) ? st : undefined;
}
const knownFiles = new Map<string, { readonly stamp: string; readonly files: string | null }>();

/** Where the files of a submodule should be. Null when its settings don't say it. */
function filesBySettings(own: string): string | null {
  const value = coreSetting(own, 'worktree');
  return value === null ? null : resolve(own, value);
}

/** The same without reading the settings again as long as they haven't changed. Undefined when there are none. */
function namedFilesOf(own: string): string | null | undefined {
  const st = lstatSync(join(own, 'config'), { bigint: true, throwIfNoEntry: false });
  if (!st?.isFile()) return undefined;
  const stamp = stampOf(st);
  const known = knownFiles.get(own);
  if (known?.stamp === stamp) return known.files;
  const files = filesBySettings(own);
  // With settings in two files, the times of one say nothing about the other.
  if (isSettled(st) && !hasSeparateSettings(own)) knownFiles.set(own, { stamp, files });
  return files;
}

/**
 * The Git folder of a submodule, if a command may write to it: its files lie where the command may write as well. If their folder is
 * gone, Git makes it again.
 */
function submodule(own: string, files: string | null, isWritable: (files: string) => boolean): GitFolder | null {
  if (files === null || !isWritable(files)) return null;
  const top = resolveRealOrParent(files);
  const closed = isWritable(top) && isGitFolder(own) ? fixedParts(own, own) : null;
  return closed && { path: own, top, writable: true, ...closed, missing: [join(own, 'commondir')], onTheWay: [], isInFixed: true };
}

/** The Git folder of the submodule that a real path belongs to, in the Git folder of a repository. */
function submoduleAt(project: string, path: string, isWritable: (files: string) => boolean): GitFolder | null {
  if (!isPathStrictlyInside(path, project)) return null;
  let found: { readonly own: string; readonly files: string | null } | null = null;
  // A submodule's name can be a path, and it can have submodules itself.
  let isInModules = false;
  let at = project;
  try {
    for (const name of path.slice(project.length + 1).split('/')) {
      at = join(at, name);
      if (!lstatSync(at).isDirectory()) return null;
      if (!isInModules) {
        if (name !== 'modules') break;
        isInModules = true;
        found = null;
        continue;
      }
      const files = namedFilesOf(at);
      if (files !== undefined) [found, isInModules] = [{ own: at, files }, false];
      else if (existsSync(join(at, 'objects'))) return null;
    }
    return found && submodule(found.own, found.files, isWritable);
  } catch {
    return null; // Its files are gone, for example.
  }
}

/** What is known about the Git folder of a submodule, for as long as neither its settings nor the folder itself changes. */
interface KnownSubmodule {
  readonly settings: Stats;
  readonly folder: Stats;
  /** Where its files should be, and the folder that this lies in. */
  readonly files: string | null;
  readonly filesIn: string;
  /**
   * Once a command could write there. `above` is the real path of the folder that its files lie in, and `then` what was known about
   * that one: as long as that is unchanged, no link has taken their place.
   */
  found?: { readonly above: string; readonly git: Submodule; readonly then: Stats | undefined } | undefined;
}

const knownSubmodules = new Map<string, KnownSubmodule>();

/** Undefined for a folder without settings. */
function knownSubmodule(own: string): KnownSubmodule | undefined {
  const settings = lstatSync(`${own}/config`, { throwIfNoEntry: false });
  if (!settings) return undefined;
  const folder = lstatSync(own);
  const last = knownSubmodules.get(own);
  if (last && isUnchanged(settings, last.settings) && isUnchanged(folder, last.folder)) return last;
  if (!settings.isFile()) return undefined;
  const files = filesBySettings(own);
  const known: KnownSubmodule = { settings, folder, files, filesIn: files === null ? '' : dirname(files) };
  if (isSettled(settings) && isSettled(folder) && !hasSeparateSettings(own)) knownSubmodules.set(own, known);
  else knownSubmodules.delete(own);
  return known;
}

/** Everything about it that doesn't depend on the command. */
function describeSubmodule(project: string, path: string, top: string, then: Stats): Submodule | null {
  const closed = isGitFolder(path) ? fixedParts(path, path) : null;
  if (!closed) return null;
  const [folders, files]: [string[], string[]] = [[], []];
  for (const entry of readdirSync(path, { withFileTypes: true })) {
    // Some file systems don't say in the list what an entry is.
    const kind = entry.isDirectory() || entry.isFile() || entry.isSymbolicLink() ? entry : lstatSync(join(path, entry.name), { throwIfNoEntry: false });
    if (kind?.isDirectory()) folders.push(entry.name);
    else if (kind?.isFile()) files.push(entry.name);
  }
  return { project, path, top, writable: true, ...closed, missing: [join(path, 'commondir')], onTheWay: [], isInFixed: true, folders, files, mode: then.mode & 0o7777, then };
}

/** What `hasChanged` goes by. */
export type SubmoduleThen = Pick<Submodule, 'path' | 'then'>;

/** The submodule with this Git folder, as it is now. */
export const submoduleNow = (path: string): SubmoduleThen => ({ path, then: lstatSync(path) });

/** Whether anything was made, renamed or deleted directly in it since the command was prepared, or its permissions have changed. */
export function hasChanged({ path, then }: SubmoduleThen): boolean {
  try {
    return !isUnchanged(lstatSync(path), then);
  } catch {
    return true;
  }
}

/** Works something out about a list of submodules, and only once for as long as `submodulesOf` finds the same ones. */
export function oncePerList<T>(work: (submodules: readonly Submodule[]) => T): (submodules: readonly Submodule[]) => T {
  const known = new WeakMap<readonly Submodule[], { readonly result: T }>();
  return (submodules) => {
    let found = known.get(submodules);
    if (!found) known.set(submodules, found = { result: work(submodules) });
    return found.result;
  };
}

/** Those of them that lie in a repository, or have a Git folder, of which this is so: the same list if that is all. */
export function thoseIn(submodules: readonly Submodule[], isOpen: (path: string) => boolean): readonly Submodule[] {
  const some = submodules.filter(({ project, path }) => isOpen(project) || isOpen(path));
  return some.length === submodules.length ? submodules : some;
}

/** The last lists, the newest first. Two sessions can be at work in different folders. */
let lastLists: readonly (readonly Submodule[])[] = [];

/**
 * The Git folders of the submodules, and of theirs, that a command may write to. As long as nothing has changed about any, it is the
 * same list as before. `areAllWritable`: whether the command may write to everything in a folder.
 */
function submodulesOf(project: string, isWritable: (files: string) => boolean, areAllWritable: (folder: string) => boolean): readonly Submodule[] {
  const found: Submodule[] = [];
  const folderNow = remembered((folder: string) => {
    const above = resolveRealOrParent(folder);
    return { above, now: settledStats(above) };
  });
  /** Null if the command can't write to its files, or it can't be let in. */
  const ofCommand = (own: string, files: string, known: KnownSubmodule): Submodule | null => {
    const { above, now } = folderNow(known.filesIn);
    const last = known.found?.above === above ? known.found : undefined;
    let git = last?.git ?? null;
    if (!last?.then || !now || !isUnchanged(now, last.then)) {
      const isLink = lstatSync(files, { throwIfNoEntry: false })?.isSymbolicLink() === true;
      if (!git || isLink) git = describeSubmodule(project, own, isLink ? resolveRealOrParent(files) : join(above, basename(files)), known.folder);
      // A link can lead somewhere else the next time, and what was missing may be there then.
      known.found = isLink || !git ? undefined : { above, git, then: now };
    }
    return git && (git.top === files || isWritable(git.top)) ? git : null;
  };
  const look = (folder: string): void => {
    let entries: Dirent[];
    try {
      entries = readdirSync(folder, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const own = `${folder}/${entry.name}`;
      let mayHoldOthers = true;
      try {
        const known = knownSubmodule(own);
        if (!known) {
          // A submodule's name can be a path.
          if (!existsSync(join(own, 'objects'))) look(own);
          continue;
        }
        if (known.files !== null) {
          // Its own submodules are among its files.
          if (!areAllWritable(known.filesIn) && !isWritable(known.files)) continue;
          const git = ofCommand(own, known.files, known);
          if (git) {
            found.push(git);
            mayHoldOthers = git.folders.includes('modules');
          }
        }
      } catch {
        // Its files are gone.
      }
      if (mayHoldOthers) look(join(own, 'modules'));
    }
  };
  look(join(project, 'modules'));
  if (found.length === 0) return found;
  const same = lastLists.find((last) => last.length === found.length && last.every((git, i) => git === found[i])) ?? found;
  lastLists = [same, ...lastLists.filter((last) => last !== same)].slice(0, 8);
  return same;
}

/** What Git runs or follows, or null if it can't be made sure that it stays as it is. */
function fixedParts(project: string, own: string): Pick<GitFolder, 'fixed' | 'links'> | null {
  try {
    const hooks = join(project, 'hooks');
    const config = join(project, 'config');
    const fixed = [hooks, config, ...(own === project ? [] : [join(own, 'commondir'), join(own, 'gitdir')])];
    const isLink = (path: string): boolean => lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() === true;
    // What is missing is made empty: a command could put its own there. One of another session may be at work there now.
    if (!existsSync(hooks) && !isLink(hooks)) changeIn(project, (folder) => folder.folder('hooks', 'make').close());
    const separateSettings = hasSeparateSettings(project);
    for (const each of new Set([project, own])) {
      const file = join(each, 'config.worktree');
      if (separateSettings) {
        if (!existsSync(file) && !isLink(file)) changeIn(each, (folder) => closeSync(folder.open('config.worktree', constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o666)));
        fixed.push(file);
      } else if (existsSync(file) && !isLink(file)) {
        // As long as Git doesn't go by it, a link is as good as none: the command could make that one as well.
        fixed.push(file);
      }
    }
    // The submodules have hooks and settings of their own in there.
    const modules = join(project, 'modules');
    if (existsSync(modules)) fixed.push(modules);
    const linked = fixed.filter(isLink);
    if (linked.length === 0) return { fixed, links: [] };
    // People keep their hooks and settings elsewhere, but not what says which repository this is.
    if ([modules, join(own, 'commondir'), join(own, 'gitdir')].some((path) => linked.includes(path))) return null;
    const all = [...new Set([...fixed, ...linked.flatMap((link) => leadsThrough(link, project, own))])];
    return { fixed: all.filter((path) => !isLink(path)), links: all.filter(isLink) };
  } catch {
    return null;
  }
}

/** The entries of a Git folder that a link in there leads through. With another one in the place of any, it would lead elsewhere. */
function leadsThrough(link: string, project: string, own: string): readonly string[] {
  const found: string[] = [];
  let path = link;
  // Nobody follows more links than that.
  for (let hops = 0; hops < 40; hops += 1) {
    // The folder of a worktree lies in the one of the project: only the entry in there, and not everything Git keeps for worktrees
    const folder = [own, project].find((each) => isPathStrictlyInside(path, each));
    if (folder) found.push(join(folder, path.slice(folder.length + 1).split('/')[0] ?? ''));
    const names = path.split('/');
    const upTo = (i: number): string => names.slice(0, i + 1).join('/');
    const at = names.findIndex((_, i) => i > 0 && lstatSync(upTo(i), { throwIfNoEntry: false })?.isSymbolicLink());
    if (at < 0) break;
    path = resolve(dirname(upTo(at)), readlinkSync(upTo(at)), ...names.slice(at + 1));
  }
  return found.filter((entry) => lstatSync(entry, { throwIfNoEntry: false }));
}

/** Whether the Git folder lies among the files at `top`, or says itself that it belongs to them. Else only the `.git` there says so. */
export const isGitFolderOf = (top: string, commonDir: string): boolean =>
  isPathAtOrInside(commonDir, top) || repositoryAt(top, () => false)?.project === commonDir;

/**
 * For a Git run of GoodVibes itself in the sandbox of the commands: what has to be shown for the worktree at `top` besides
 * what each command there gets. That is something only where nothing but the `.git` says that the Git folder belongs
 * there, or where the sandbox isn't told of `top` itself (`isTold`). `fixed` stays closed.
 */
export function gitFoldersToShow(
  top: string,
  gitDir: string,
  commonDir = gitDir,
  isTold = true,
): { readonly folders: readonly string[]; readonly fixed: readonly string[] } {
  if (isTold && isGitFolderOf(top, commonDir)) return { folders: [], fixed: [] };
  const found = fixedParts(commonDir, gitDir);
  return { folders: [...new Set([commonDir, gitDir])], fixed: found?.links.length === 0 ? found.fixed : [] };
}

/** Whether Git keeps any of some files. It counts as long as the index has this stamp, and only for a moment when a change might not tell. */
interface KeptAnswer {
  readonly stamp: string;
  readonly isSettled: boolean;
  readonly answeredAt: number;
  readonly isAny: boolean;
}

const keptAnswers = new Map<string, KeptAnswer>();

/** Thrown where a command is prepared for somebody who can wait (`withAnswers`): Git has to be asked first whether it keeps one of these files. */
export class QuestionToGit extends Error {
  readonly args: readonly string[];

  constructor(
    top: string,
    paths: readonly string[],
    /** The same for the same question. */
    readonly about: string,
    private readonly stamp: string | undefined,
    private readonly isSettled: boolean,
  ) {
    super(`Git has not said yet which files it keeps in ${top}.`);
    this.args = ['-C', top, '--literal-pathspecs', '-c', 'core.fsmonitor=false', 'ls-files', '-z', '--', ...paths];
  }

  /** If Git can't say, it counts as yes, and it is asked again the next time. */
  answered(exitCode: number, hasNamedAny: boolean): boolean {
    if (exitCode !== 0) return true;
    if (this.stamp !== undefined) keptAnswers.set(this.about, { stamp: this.stamp, isSettled: this.isSettled, answeredAt: performance.now(), isAny: hasNamedAny });
    return hasNamedAny;
  }
}

/** By `about`. While something is prepared for somebody who can wait. */
let answersSoFar: ReadonlyMap<string, boolean> | undefined;

/** Runs `prepare`, which throws a `QuestionToGit` instead of holding up everything else until Git has answered. */
export function withAnswers<T>(answers: ReadonlyMap<string, boolean>, prepare: () => T): T {
  const before = answersSoFar;
  answersSoFar = answers;
  try {
    return prepare();
  } finally {
    answersSoFar = before;
  }
}

/** The index of a worktree. Null when there is none, and undefined when it can't be looked at. */
function indexIn(own: string): BigIntStats | null | undefined {
  try {
    return statSync(join(own, 'index'), { bigint: true, throwIfNoEntry: false }) ?? null;
  } catch {
    return undefined;
  }
}

/** Whether Git keeps one of these files of the worktree at `top`, whose own Git folder is `own`. */
function keepsAny(own: string, top: string, paths: readonly string[]): boolean {
  const about = [own, ...paths].join('\0');
  const answer = answersSoFar?.get(about);
  if (answer !== undefined) return answer;
  const index = indexIn(own);
  // Nothing was ever added.
  if (index === null) return false;
  const stamp = index && stampOf(index);
  const known = keptAnswers.get(about);
  if (known && known.stamp === stamp && (known.isSettled || performance.now() - known.answeredAt < TIMES_APART_MS)) return known.isAny;
  const question = new QuestionToGit(top, paths, about, stamp, index !== undefined && isSettled(index));
  if (answersSoFar) throw question;
  const { exitCode, stdout } = runBackendSyncProbe(
    ['env', '-i', `PATH=${process.env['PATH'] ?? '/usr/bin:/bin'}`, 'HOME=/', 'git', ...question.args],
    { stdout: 'pipe', stderr: 'ignore' },
  );
  return question.answered(exitCode, stdout.length > 0);
}

/** What Git needs besides the folders a command is shown, so that it works in each of them. */
export function gitAccessFor(options: {
  readonly writable: readonly string[];
  readonly readOnly: readonly string[];
  /** Whether a repository with its top here may be shown around a folder in it. Without it, none is. */
  readonly mayShow?: ((top: string) => boolean) | undefined;
  /** What stays covered wherever it is. */
  readonly hidden: readonly string[];
  /** Folders that the command may write to as they are, whatever a `.git` file says. */
  readonly open?: readonly string[] | undefined;
  /**
   * Whether somebody asks about a submodule when the command first changes something in its Git folder (`submoduleAt`). Then they
   * aren't among the folders: a repository can have thousands, and to look at each one takes a millisecond.
   */
  readonly asksAboutSubmodules?: (() => boolean) | undefined;
}): GitAccess {
  const real = (paths: readonly string[]): string[] => paths.filter((path) => path && existsSync(path)).map((path) => resolveRealOrParent(path));
  const readOnlyRoots = real(options.readOnly);
  const roots = [...real(options.writable), ...readOnlyRoots];
  const isShown = (path: string): boolean => roots.some((root) => isPathAtOrInside(path, root));
  const folders = new Map<string, GitFolder>();
  const listsOfSubmodules: (readonly Submodule[])[] = [];
  const around = new Set<string>();
  const isWritable = (path: string): boolean => isShown(path) && !readOnlyRoots.some((other) => isPathAtOrInside(path, other));
  const areAllWritable = remembered((folder) => isWritable(folder) && !readOnlyRoots.some((other) => isPathStrictlyInside(other, folder)));
  for (const root of roots) {
    const mayFollow = (own: string): boolean =>
      options.mayShow !== undefined && ((options.open ?? []).some((folder) => isPathAtOrInside(own, folder)) || isTrustedByPerson(root));
    let top = root;
    let git = repositoryAt(top, mayFollow);
    while (git === undefined && options.mayShow && dirname(top) !== top) {
      top = dirname(top);
      git = repositoryAt(top, mayFollow);
    }
    if (!git || (top !== root && !options.mayShow?.(top))) continue;
    if (!isShown(top) && !around.has(top)) {
      // A repository that keeps something covered would give it away from its history, and take it for deleted.
      const covered = options.hidden.filter((path) => isPathStrictlyInside(path, top) && existsSync(path));
      if (covered.length > 0 && keepsAny(git.own, top, covered)) continue;
      around.add(top);
    }
    if (isShown(git.project) || folders.get(git.project)?.writable) continue;
    const closed = isWritable(root) ? fixedParts(git.project, git.own) : null;
    // A worktree has the Git folders of its submodules in its own one, which is open already.
    const { project } = git;
    const hasSubmodules = git.own === project && closed?.fixed.includes(join(project, 'modules'));
    const isAsked = hasSubmodules && options.asksAboutSubmodules?.();
    folders.set(git.project, {
      path: git.project,
      top,
      writable: closed !== null,
      ...(closed ?? { fixed: [], links: [] }),
      missing: [join(git.project, 'commondir')],
      onTheWay: git.own === git.project ? [] : [dirname(git.own), git.own],
      rebase: git.own === git.project ? undefined : join(git.project, 'rebase-merge'),
      pointer: git.pointer,
      submoduleAt: isAsked ? (path) => submoduleAt(project, path, isWritable) : undefined,
    });
    if (hasSubmodules && !isAsked) listsOfSubmodules.push(submodulesOf(project, isWritable, areAllWritable));
  }
  const [first = [], ...others] = listsOfSubmodules.filter((list) => list.length > 0);
  const submodules = others.length === 0 ? first : [...new Map([first, ...others].flat().map((each) => [each.path, each])).values()];
  // One that a command works in is a repository of its own as well.
  return { folders: [...folders.values()].filter(({ path }) => !submodules.some((each) => each.path === path)), submodules, around: [...around] };
}
