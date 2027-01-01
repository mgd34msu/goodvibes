import {
  closeSync,
  constants,
  fstatSync,
  ftruncateSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  symlinkSync,
  writeFileSync,
  type BigIntStats,
  type Stats,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { runBackendSyncProbe } from './backends.ts';
import { freeMemory } from './free-memory.ts';
import { readStart } from './fs-safety.ts';
import { boxGit, hasGitBox, type GitReach } from './git-sandbox.ts';
import { lineFor } from './git-identity.ts';
import { NOT_EMPTY, sameStart, SettingsWrite } from './git-settings-file.ts';
import { isPiecedTogether } from './git-config-continuation.ts';
import { openFolder, TO_READ, writeAllSync, writeWholeIn, type HeldFolder } from './folder-handle.ts';
import { ASIDE } from './mount-helper.ts';
import type { Mount } from './mounts.ts';
import { realPath } from './paths.ts';
import { FolderRights, giveBackMode, openForOwner, OWNER, removeIfPossible } from './file-permission-repair.ts';
import { whileUnopened } from './file-lease.ts';
import { isUnchanged, settledStats, type Submodule } from './worktree-git.ts';

/**
 * Git's settings of a repository, for a command that may use it but not set it up: the one of its worktree, for example.
 *
 * Git keeps which remote branch belongs to a branch in the same file as hooks, aliases and filters, and it always writes
 * the whole file anew. So the command sees a link in its place that leads to a copy of its own. What changes in the copy
 * about the remote branches is put into the real file, while the command runs and when it ends, and nothing else is.
 */
export const SHOWN_AT = '/run/goodvibes-git-settings';
const FILE_NAME = 'config';
/** The settings are held several times while they are compared. A command can make its copy as large as it wants. */
export const MEMORY_SHARE = 16;
const NAMED_SETTINGS = 20;
/** Found open so often in a row, the copy is changed all the same. */
const TIMES_OPEN = 10;

/** The values of each setting. Null is a setting without a value. */
export type Settings = Map<string, readonly (string | null)[]>;

type Variables = Readonly<Record<string, string>>;

function answerOf(cmd: readonly string[], env: Variables = {}): Uint8Array | null {
  // Whatever it is asked, Git gives up when the settings of the computer are broken, and none of this is about them.
  const all = { PATH: process.env['PATH'] ?? '/usr/bin:/bin', HOME: '/', GIT_CONFIG_NOSYSTEM: '1', ...env };
  const res = runBackendSyncProbe(['env', '-i', ...Object.entries(all).map(([name, value]) => `${name}=${value}`), ...cmd], { stdout: 'pipe', stderr: 'ignore' });
  return res.exitCode === 0 ? res.stdout : null;
}

const textOf = (answer: Uint8Array | null): string | null => answer && new TextDecoder().decode(answer);

/** Only for files that no command can change meanwhile. */
export const askGit = (...args: readonly string[]): string | null => textOf(answerOf(['git', '-C', '/', ...args]));

/**
 * The same in a repository where a command may still be at work. What it changes there stays in this Git folder, wherever a
 * link in it leads.
 */
export const askGitIn = (gitDir: string, ...args: readonly string[]): string | null => textOf(askGitForBytes(gitDir, {}, ...args));

/** The same for what is stored there, for a link can lead to that as well: Git finds nothing outside of these folders, and changes nothing. */
export const askGitWithin = (gitDir: string, { folders, links }: Shared, ...args: readonly string[]): string | null =>
  textOf(askGitReaching({ reads: folders, writes: [], links }, gitDir, {}, args));

/** The folders with what a repository has stored, by their real paths, and links that Git goes through to them. */
export interface Shared {
  readonly folders: readonly string[];
  readonly links: readonly string[];
}

/** The same as `askGitIn` with more variables, for names in any encoding. */
export const askGitForBytes = (gitDir: string, variables: Variables, ...args: readonly string[]): Uint8Array | null =>
  askGitReaching({ reads: [], writes: [gitDir], seesAll: true }, gitDir, variables, args);

function askGitReaching(reach: GitReach, gitDir: string, variables: Variables, args: readonly string[]): Uint8Array | null {
  const argv = ['git', '-C', '/', '--git-dir', gitDir, '-c', 'core.hooksPath=/dev/null', ...args];
  if (!hasGitBox()) return answerOf(argv, variables);
  const { cmd, env, ended } = boxGit(argv, '/', reach);
  try {
    return answerOf(cmd, { ...env, ...variables });
  } finally {
    ended();
  }
}

/** `file` is a copy in GoodVibes' own folder. */
function settingsIn(file: string): Settings {
  const listed = askGit('config', '--file', file, '--no-includes', '-z', '--list');
  if (listed === null) throw new Error('Git can not read them');
  const settings = new Map<string, (string | null)[]>();
  for (const entry of listed.split('\0')) {
    if (!entry) continue;
    const cut = entry.indexOf('\n');
    const key = cut < 0 ? entry : entry.slice(0, cut);
    const value = cut < 0 ? null : entry.slice(cut + 1);
    const values = settings.get(key);
    if (values) values.push(value);
    else settings.set(key, [value]);
  }
  return settings;
}

const sameValues = (a: readonly (string | null)[] | undefined, b: readonly (string | null)[] | undefined): boolean =>
  (a?.length ?? 0) === (b?.length ?? 0) && (a ?? []).every((value, i) => value === b?.[i]);

const differing = (a: Settings, b: Settings): readonly string[] => [...new Set([...a.keys(), ...b.keys()])].filter((key) => !sameValues(a.get(key), b.get(key)));

function put(settings: Settings, key: string, values: readonly (string | null)[] | undefined): void {
  if (values) settings.set(key, values);
  else settings.delete(key);
}

/** The branch and the name of one of its settings. */
const ofBranch = (key: string): readonly [branch: string, name: string] | null => {
  const [, branch, name] = /^branch\.([^]+)\.([^.]+)$/.exec(key) ?? [];
  return branch && name ? [branch, name] : null;
};

/** Which remote branch belongs to a branch. A remote like `ext::sh -c ...` would be a program for Git to run. */
function isAboutRemoteBranch(name: string, values: readonly (string | null)[]): boolean {
  if (values.some((value) => value === null || value.includes('\uFFFD'))) return false;
  if (name === 'remote' || name === 'pushremote') return !values.some((value) => /^-|^[\w.+-]+::/.test(value ?? ''));
  return name === 'merge' || name === 'rebase';
}

/** The remote and the name of one of its settings. */
const ofRemote = (key: string): readonly [remote: string, name: string] | null => {
  const [, remote, name] = /^remote\.([^]+)\.([^.]+)$/.exec(key) ?? [];
  return remote && name ? [remote, name] : null;
};
/** Where a push goes that names no remote. */
const DEFAULT_REMOTE = 'remote.pushdefault';

/** The settings of each remote, by their names in it. */
function remotesIn(settings: Settings): ReadonlyMap<string, Settings> {
  const remotes = new Map<string, Settings>();
  for (const [key, values] of settings) {
    const [remote, name] = ofRemote(key) ?? [];
    if (remote === undefined || name === undefined) continue;
    const known = remotes.get(remote);
    if (known) known.set(name, values);
    else remotes.set(remote, new Map([[name, values]]));
  }
  return remotes;
}

/** Whether the settings of a `remote` are those that one of another name `had`. Git changes where it keeps the branches after that. */
const isSameRemote = (remote: string, had: Settings | undefined, settings: Settings): boolean =>
  had?.size === settings.size && [...had].every(([name, values]) => !values.includes(null)
    && (sameValues(values, settings.get(name)) || (name === 'fetch' && isSameFetch(remote, values, settings.get(name)))));

/** Whether a `remote` gets the same branches as before, and only keeps them under its own name now. */
const isSameFetch = (remote: string, had: readonly (string | null)[] | undefined, values: readonly (string | null)[] | undefined): boolean =>
  had?.length === values?.length && (values ?? []).every((value, i) => {
    const before = had?.[i];
    if (value === before) return true;
    const [from, kept, more] = value?.split(`:refs/remotes/${remote}/`) ?? [];
    return from !== undefined && kept !== undefined && more === undefined && !!before?.startsWith(`${from}:refs/remotes/`)
      && before.slice(`${from}:refs/remotes/`.length).endsWith(`/${kept}`);
  });

const NEW_LINE = 10;
const PIECE = 64 * 1024;
/** As Git writes them. A value like `ext::sh -c ...` is none of these. */
const BRANCH_LINE = /^\[branch "[^"\\\x00-\x1f\x7f]+"\]$/;
const REMOTE_BRANCH_LINE = /^\t(?:remote|push[Rr]emote|merge|rebase) = [\w./@+][\w./@+-]*$/;

/** Where the line begins that has the byte before `at`. */
const startOfLine = (text: Buffer, at: number): number => (at <= 0 ? 0 : text.lastIndexOf(NEW_LINE, at - 1) + 1);

/**
 * Whether two texts of a settings file only differ in lines that say which remote branch belongs to a branch, written as
 * Git does it. False also when that can't be seen from the lines. To ask Git takes long with a large file.
 */
function differInRemoteBranchesOnly(before: Buffer, now: Buffer): boolean {
  const start = startOfLine(before, sameStart(before, now));
  let same = 0;
  const most = Math.min(before.length, now.length) - start;
  while (same + PIECE <= most
    && before.compare(now, now.length - same - PIECE, now.length - same, before.length - same - PIECE, before.length - same) === 0) same += PIECE;
  while (same < most && before[before.length - same - 1] === now[now.length - same - 1]) same += 1;
  const isLineStart = (text: Buffer): boolean => text.length - same === start || text[text.length - same - 1] === NEW_LINE;
  if (!isLineStart(before) || !isLineStart(now)) {
    const next = now.indexOf(NEW_LINE, now.length - same);
    same = next < 0 ? 0 : now.length - next - 1;
  }

  const lineAt = (text: Buffer, from: number): string => {
    const end = text.indexOf(NEW_LINE, from);
    return text.toString('latin1', from, end < 0 ? text.length : end);
  };
  /** The lines of the part that differs, and those behind it up to the next section. */
  const linesOf = (text: Buffer): readonly string[] => text.toString('latin1', start, text.length - same).split('\n').slice(0, -1);
  const [linesBefore, linesNow] = [linesOf(before), linesOf(now)];
  if ((same === 0 && [before, now].some((text) => text.length > start && text[text.length - 1] !== NEW_LINE))
    || ![...linesBefore, ...linesNow].every((line) => BRANCH_LINE.test(line) || REMOTE_BRANCH_LINE.test(line))) return false;

  // The section that they are in. A line that ends with a backslash goes on in the next one.
  let section: string | undefined;
  for (let end = start, isAtSection = false; end > 0 && !isAtSection;) {
    const from = startOfLine(before, end - 1);
    const line = before.toString('latin1', from, end - 1);
    if (/[\\\r]$/.test(line)) return false;
    isAtSection = section !== undefined;
    if (line.trimStart().startsWith('[')) section ??= line;
    end = from;
  }
  const isBranch = section !== undefined && BRANCH_LINE.test(section);
  if (!isBranch && [linesBefore, linesNow].some((lines) => lines.length > 0 && !BRANCH_LINE.test(lines[0]!))) return false;
  // The lines behind it may only come from one branch to another, and only if they are of the same kind.
  const branchAtEnd = (lines: readonly string[]): string | undefined => lines.findLast((line) => line.startsWith('[')) ?? section;
  if (branchAtEnd(linesBefore) === branchAtEnd(linesNow)) return true;
  const isBranchAtEnd = isBranch || (linesBefore.length > 0 && linesNow.length > 0);
  for (let at = now.length - same; at < now.length;) {
    const line = lineAt(now, at);
    if (line.startsWith('[')) return true;
    if (!isBranchAtEnd || !REMOTE_BRANCH_LINE.test(line)) return false;
    at += line.length + 1;
  }
  return true;
}

/** A command that has ended. Of these settings nobody knows whether it has taken them out itself (see `lookAndPutRealFirst`). */
interface Ended {
  readonly unseen: readonly string[];
}

interface SortedRemotes {
  /** Whether the command has added it. */
  readonly isNew: (remote: string) => boolean;
  /** Whether this change of a remote is to be saved. */
  readonly isSaved: (key: string) => boolean;
  /** Those that the command has taken out, and that stay. */
  readonly staying: readonly string[];
}

/**
 * What a command has done to the remotes. Another name for one is saved, for it leads nowhere else then. Git removes one in several
 * steps, and that one stands last in them. So it is saved when the command has `ended`, unless it could be there under another name.
 */
function sortRemotes(before: Settings, now: Settings, changed: readonly string[], ended?: Ended): SortedRemotes {
  const [had, has] = [remotesIn(before), remotesIn(now)];
  const renamed = new Map<string, string>();
  for (const [remote, settings] of has) {
    if (had.has(remote) || remote.includes('\uFFFD')) continue;
    const then = [...had.keys()].find((name) => isSameRemote(remote, had.get(name), settings) && !isSameRemote(name, had.get(name), has.get(name) ?? new Map()));
    if (then !== undefined) renamed.set(remote, then);
  }
  const names = new Set(renamed.values());
  const gone = [...had.keys()].filter((remote) => !has.has(remote));
  const isAllThere = changed.every((key) => {
    const [remote] = ofRemote(key) ?? [];
    return remote === undefined ? now.has(key) || key === DEFAULT_REMOTE || ofBranch(key) !== null : !has.has(remote) || had.has(remote) || renamed.has(remote);
  }) && ended?.unseen.every((key) => {
    const [remote] = ofRemote(key) ?? [];
    return remote === undefined || had.has(remote) || has.has(remote);
  });
  const removed = new Set(gone.filter((remote) => names.has(remote) || (ended && isAllThere)));
  const isKnown = (remote: string | null): boolean => remote !== null && has.has(remote) && (had.has(remote) || renamed.has(remote));
  return {
    isNew: (remote) => has.has(remote) && !had.has(remote) && !renamed.has(remote),
    isSaved: (key) => {
      const [remote, name] = ofRemote(key) ?? [];
      if (remote !== undefined) return renamed.has(remote) || removed.has(remote) || (name === 'fetch' && has.has(remote) && isSameFetch(remote, before.get(key), now.get(key)));
      if (key !== DEFAULT_REMOTE) return false;
      return now.get(key)?.every(isKnown) ?? (before.get(key) ?? []).every((value) => value !== null && removed.has(value));
    },
    staying: ended ? gone.filter((remote) => !removed.has(remote)) : [],
  };
}

/** What of the changes is to be saved, and what not. */
interface Sorted {
  readonly saved: Settings;
  readonly refused: string[];
  readonly staying: readonly string[];
}

function sortChanges(before: Settings, now: Settings, hasBranch: (name: string) => boolean, ended?: Ended): Sorted {
  const saved: Settings = new Map();
  const refused: string[] = [];
  const changed = [...before.keys()].filter((key) => !sameValues(before.get(key), now.get(key)));
  for (const key of now.keys()) if (!before.has(key)) changed.push(key);
  let remotes: SortedRemotes | undefined;
  const aboutRemotes = (): SortedRemotes => remotes ??= sortRemotes(before, now, changed, ended);
  // A remote that the command has added isn't saved, so no branch may lead to it either.
  const isOnlyInCopy = (values: readonly (string | null)[]): boolean => values.some((name) => name !== null && aboutRemotes().isNew(name));
  // Something else has been written over the file, or it is only half there, or a remote was removed and that isn't saved yet.
  const hasLostOthers = changed.some((key) => !ofBranch(key) && !now.has(key) && !aboutRemotes().isSaved(key));
  let withSettings: ReadonlySet<string | undefined> | undefined;
  const gone = new Map<string, boolean>();
  const isGone = (branch: string): boolean => {
    withSettings ??= new Set([...now.keys()].map((key) => ofBranch(key)?.[0]));
    const known = gone.get(branch) ?? (!withSettings.has(branch) && !hasBranch(branch));
    gone.set(branch, known);
    return known;
  };
  /** The branches that had a setting with these values. */
  let hadIt: Map<string, string[]> | undefined;
  const branchesWith = (name: string, values: readonly (string | null)[] | undefined): readonly string[] => {
    if (!hadIt) {
      hadIt = new Map();
      for (const [key, had] of before) {
        const [branch, setting] = ofBranch(key) ?? [];
        if (branch === undefined) continue;
        const it = JSON.stringify([setting, had]);
        const branches = hadIt.get(it);
        if (branches) branches.push(branch);
        else hadIt.set(it, [branch]);
      }
    }
    return hadIt.get(JSON.stringify([name, values])) ?? [];
  };
  for (const key of changed) {
    const values = now.get(key) ?? [];
    const [branch, name] = ofBranch(key) ?? [];
    const isSaved = branch === undefined ? key.startsWith('remote.') && aboutRemotes().isSaved(key) : name !== undefined && !key.includes('\uFFFD') && !(hasLostOthers && values.length === 0) && (
      (isAboutRemoteBranch(name, values) && !(/remote$/.test(name) && isOnlyInCopy(values)))
      // A deleted branch takes all its settings with it, and a renamed one keeps them.
      || (values.length === 0
        ? isGone(branch)
        : !before.has(key) && branchesWith(name, values).some(isGone))
    );
    if (isSaved) saved.set(key, values);
    else refused.push(key);
  }
  return { saved, refused, staying: remotes?.staying ?? [] };
}

interface FileNow {
  readonly text: Buffer;
  readonly stamp: string;
}

/** What has become of the real file, and the stamp that it had before. */
interface Replaced {
  readonly before: string;
  readonly now: FileNow;
}

const stampFrom = (st: BigIntStats): string => `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}`;

const stampOf = (path: string): string | null => {
  try {
    const st = lstatSync(path, { bigint: true });
    return st.isFile() ? stampFrom(st) : null;
  } catch {
    return null;
  }
};

function stampIn(folder: HeldFolder, name: string): string {
  const fd = folder.open(name, TO_READ);
  try {
    return stampFrom(fstatSync(fd, { bigint: true }));
  } finally {
    closeSync(fd);
  }
}

/** Reads a file that was just opened, and closes it. */
export function readOpened(fd: number): FileNow {
  try {
    const st = fstatSync(fd, { bigint: true });
    if (!st.isFile()) throw new Error('that is no settings file');
    const size = Number(st.size);
    if (size > freeMemory() / MEMORY_SHARE) throw new Error(`there is not enough memory free for ${Math.ceil(size / 1024 ** 2).toLocaleString('en-US')} MB of settings`);
    return { text: readStart(fd, size), stamp: stampFrom(st) };
  } finally {
    closeSync(fd);
  }
}

/** The command decides what stands at the place of its copy, so nothing but a file is opened there. */
export const readFileAt = (path: string): FileNow => readOpened(openSync(path, TO_READ | constants.O_NOFOLLOW));

/** What the folder with a copy is called. */
export const folderOfCopy = (dir: string, index: number): string => join(dir, `git-${index}`);

/**
 * What the helper is told once GoodVibes has looked at a copy: nothing if all is saved, or that it has to be tried again while
 * another program changes the real file. With `aside`, what a program is to read now lies beside the copy.
 */
export type AfterLook = '' | 'again' | 'aside';

export class GitSettingsCopy {
  /** The settings the copy began with, with what has been saved since. */
  private known: Settings | undefined;
  /** The settings when the copy and the real file last held the same, apart from what isn't saved. */
  private began: Settings = new Map();
  /** What was in the copy when Git was last asked about it. */
  private last: { readonly text: Buffer; readonly stamp: string; readonly settings: Settings } | undefined;
  /** What a program has been given aside of what others have set. It may write that into the copy. */
  private givenAside: Buffer[] = [];
  private copyStamp: string | null = null;
  /** The real file when the copy last had what is in it. */
  private real: FileNow | undefined;
  /** The stamps of the copy that `putRealFirst` has written, and of the real file that it begins with. */
  private stampsThen: { readonly copy: string; readonly real: string } | undefined;
  private refused: readonly string[] = [];
  /** Those of them that a program may have taken out of the copy because it didn't see them (see `lookAndPutRealFirst`). */
  private unseen: readonly string[] = [];
  /** What the command has set at some moment is neither in the copy nor saved (see `settingsBeside`). */
  private isOneLost = false;
  /** The real file when the command began, and whether the command has ended. */
  private atStart: FileNow | undefined;
  private isOver = false;
  /** The remotes that the command has taken out, and that stay. */
  private staying: readonly string[] = [];
  private areFollowedAgain = false;
  private isShown = false;
  /** For those of a submodule: what was known about the files and the folder when the copy was last found right. */
  private then: { readonly submodule: Submodule; readonly real: Stats; readonly folder: Stats; readonly copy: Stats } | undefined;
  /** The permissions of the real file before the command. */
  private mode: number | undefined;
  /** The same of the folders on the way to it. */
  private rights = new FolderRights();
  /** Those of the two files for which a lock of this process is there. */
  private readonly locked = new Set<string>();
  /** How often in a row another program had the copy open when something was to be put into it. */
  private timesOpen = 0;
  /** The folder that the command sees. What it doesn't see lies beside it, under the same name with an ending. */
  readonly folder: string;
  /** The file in there that stands for the real one. */
  readonly copy: string;

  /** `isOpen`: the command can write to the folder already, before there is anything in it. */
  constructor(dir: string, readonly index: number, readonly file: string, private readonly isOpen = false) {
    this.folder = folderOfCopy(dir, index);
    this.copy = join(this.folder, FILE_NAME);
  }

  /** The copies that a GoodVibes that is no longer running has left behind. `finish` saves what its commands have set. */
  static leftIn(dir: string): readonly GitSettingsCopy[] {
    return readdirSync(dir).flatMap((name) => {
      const [, index] = /^git-(\d+)$/.exec(name) ?? [];
      if (!index) return [];
      let file = '';
      try {
        file = readFileSync(join(dir, `${name}.of`), 'utf8');
      } catch (err) {
        if (!(err instanceof Error && 'code' in err && err.code === 'ENOENT')) return [];
      }
      const left = new GitSettingsCopy(dir, Number(index), file);
      if (file === '') {
        // GoodVibes was ended before it had written there whose settings these are, so the command never started.
        left.remove();
        return [];
      }
      left.isShown = !left.isBehindLink();
      return [left];
    });
  }

  /**
   * Makes the copy for the next command, or leaves the one of the last command if it is still right. `rights` can be for several.
   * `submodule`: that of these settings. It is described anew as soon as anybody has changed them.
   */
  prepare(rights = new FolderRights(), submodule?: Submodule): boolean {
    this.isShown = false;
    this.isOver = false;
    this.staying = [];
    this.areFollowedAgain = false;
    this.timesOpen = 0;
    this.rights = rights;
    if (submodule && this.then?.submodule === submodule && this.isUntouched()) return this.isShown = true;
    this.then = undefined;
    try {
      this.mode = lstatSync(this.file).mode & 0o7777;
      this.rights.note(dirname(this.file));
      if (!this.isRight()) this.write();
      this.atStart = this.real;
      const [real, folder, copy] = submodule ? [this.file, this.folder, this.copy].map(settledStats) : [];
      if (submodule && real && folder && copy) this.then = { submodule, real, folder, copy };
    } catch {
      this.remove();
      return false;
    }
    return this.isShown = true;
  }

  /** Whether nobody has changed the copy of a submodule's settings since `then`. There can be thousands, so this looks at as little as it can. */
  private isUntouched(): boolean {
    if (!this.then || this.refused.length > 0 || this.locked.size > 0) return false;
    try {
      return isUnchanged(lstatSync(this.folder), this.then.folder) && isUnchanged(lstatSync(this.copy), this.then.copy);
    } catch {
      return false;
    }
  }

  /**
   * The same for a folder that a Git is told in place of the real one. Where the real settings are behind a link, they are as open to
   * the command as without it, so that is what such a Git finds, and there is nothing to save.
   */
  prepareForGit(): boolean {
    if (!this.isBehindLink()) return this.prepare();
    [this.isShown, this.real] = [false, undefined];
    this.remove();
    try {
      mkdirSync(this.folder, { mode: 0o700 });
      symlinkSync(realPath(this.file), this.copy);
      writeFileSync(`${this.folder}.of`, this.file, { mode: 0o600 });
      return true;
    } catch {
      this.remove();
      return false;
    }
  }

  private readonly isBehindLink = (): boolean => lstatSync(this.file, { throwIfNoEntry: false })?.isSymbolicLink() === true;

  /** What shows it to a command, once it is prepared. */
  mounts(): readonly Mount[] {
    return [
      { kind: 'bind', source: this.folder, path: `${SHOWN_AT}/${this.index}`, folder: true },
      { kind: 'link', source: `${this.folder}.link`, path: this.file, folder: false },
    ];
  }

  private isRight(): boolean {
    return this.refused.length === 0
      && this.isAsKnown()
      && this.copyStamp !== null && stampOf(this.copy) === this.copyStamp
      && readdirSync(this.folder).length === 1;
  }

  /** Whether nobody has changed the real file since. */
  private isAsKnown(): boolean {
    return this.real !== undefined && stampOf(this.file) === this.real.stamp;
  }

  private write(): void {
    if (!this.isOpen) this.remove();
    const real = this.readReal();
    if (!this.isOpen) mkdirSync(this.folder, { mode: 0o700 });
    // Never through a link that the command has put there meanwhile.
    writeFileSync(this.copy, real.text, { mode: 0o600, flag: 'wx' });
    symlinkSync(`${SHOWN_AT}/${this.index}/${FILE_NAME}`, `${this.folder}.link`);
    this.noteBefore(real.text);
    writeFileSync(`${this.folder}.of`, this.file, { mode: 0o600 });
    this.known = undefined;
    this.last = undefined;
    this.givenAside = [];
    this.refused = [];
    this.unseen = [];
    this.isOneLost = false;
    this.real = real;
    this.copyStamp = stampOf(this.copy);
  }

  /** What the copy began with, or has had saved since: the next start goes by it when this one doesn't come to its end. */
  private noteBefore(text: Buffer): void {
    const next = `${this.folder}.next`;
    writeFileSync(next, text, { mode: 0o600 });
    renameSync(next, `${this.folder}.before`);
  }

  /**
   * Saves what the command has set so far, and shows it what others have set meanwhile. Returns whether it is done: while
   * another program changes the real file, it has to be tried again.
   */
  look(): boolean {
    if (!this.isShown) return true;
    try {
      if (this.isUntouched() && this.then && isUnchanged(lstatSync(this.file), this.then.real)) return true;
      for (const file of this.locked) this.unlock(file);
      this.save();
      this.refresh();
    } catch {
      // Another program is changing them now, or the command is. It is tried again, at the latest when the command ends.
    }
    return this.copyStamp !== null && stampOf(this.copy) === this.copyStamp && this.isAsKnown();
  }

  /**
   * For Landlock, where a program that asks how long the settings are is told it of the real file, and some read no more than
   * that from the copy. They would miss the end of it, and leave it out of what they write next. So this saves what there is to
   * save, and lets the copy begin with the real file. What isn't saved comes after that.
   */
  lookAndPutRealFirst(): AfterLook {
    const isDone = this.look();
    try {
      if (this.isShown && !this.putRealFirst()) return 'aside';
    } catch {
      return 'again'; // As in `look`.
    }
    return isDone ? '' : 'again';
  }

  /** Returns whether it is in the copy. A program that has the lock of the copy finds it aside. */
  private putRealFirst(): boolean {
    const [real, copy] = [this.readReal(), readFileAt(this.copy)];
    const isAsKnown = real.stamp === this.real?.stamp;
    // Nothing is missed in an empty one. A program that has emptied it is about to write it anew.
    if (copy.text.length === 0) return true;
    if (isAsKnown && (real.text.length === copy.text.length || (copy.stamp === this.stampsThen?.copy && real.stamp === this.stampsThen.real))) return true;
    // When others have changed it just now, nobody knows whether the program has asked how long it is before that or since. So it
    // gets the shorter one of the two, and lines without anything up to the length of the other one.
    const then = this.real ?? real;
    const [first, longer] = real.text.length < then.text.length ? [real.text, then.text] : [then.text, real.text];
    const known = this.known ?? this.settingsOf(then.text);
    const now = this.last?.stamp === copy.stamp ? this.last.settings : this.settingsOf(copy.text);
    const next = `${this.folder}.next`;
    writeFileSync(next, first, { mode: 0o600 });
    const others = differing(known, now);
    for (const key of others) if (known.has(key) || !isAsKnown) askGit('config', '--file', next, '--unset-all', key);
    const kept = readFileSync(next);
    const text = Buffer.concat([
      kept,
      Buffer.alloc(Math.max(longer.length - kept.length, others.length > 0 ? 1 : 0), '\n'),
      Buffer.from(others.flatMap((key) => (now.get(key) ?? []).map((value) => lineFor(key, value))).join('')),
    ]);
    // One that the command has taken out itself is no loss. Git does that to `core.worktree` of a submodule, and sets it again.
    this.unseen = this.refused.filter((key) => now.has(key) || !known.has(key));
    const stamp = isAsKnown ? this.putInCopy(text, copy.stamp) : null;
    if (stamp === null) {
      if (!isAsKnown) this.givenAside.push(real.text);
      // A new file: another program can be reading the last one.
      removeIfPossible(`${this.folder}${ASIDE}`);
      writeFileSync(`${this.folder}${ASIDE}`, text, { mode: 0o600 });
      return false;
    }
    this.noteBefore(real.text);
    this.beginWith(known);
    // What another program has kept from being saved is still to be.
    this.copyStamp = this.copyStamp === copy.stamp ? stamp : null;
    this.stampsThen = { copy: stamp, real: real.stamp };
    return true;
  }

  /** Not while a program of the command has the lock, or when one has changed the copy since `stamp`. Returns its new stamp. */
  private putInCopy(text: Buffer, stamp: string | null): string | null {
    const next = `${this.folder}.next`;
    writeFileSync(next, text, { mode: 0o600 });
    const nextStamp = stampOf(next);
    let isDone = false;
    // Before the lock: a Git of the command that finds it gives up.
    const beside = openFolder(dirname(next));
    try {
      const written = this.writeUnseen(text, stamp, (folder) => beside.rename(basename(next), FILE_NAME, folder));
      if (written !== undefined) return written;
      this.whileLocked(this.copy, (folder, hasLock) => {
        if (stampOf(this.copy) !== stamp || !hasLock()) return;
        beside.rename(basename(next), FILE_NAME, folder);
        isDone = true;
      });
    } catch {
      // A program has the lock.
    } finally {
      beside.close();
    }
    return isDone ? nextStamp : null;
  }

  /**
   * The same without a lock, which a Git of the command could find just then and give up. One that makes its own meanwhile waits
   * as it opens the settings. Undefined where this can't be. `putNew` puts a new file in the place of the copy.
   */
  private writeUnseen(text: Buffer, stamp: string | null, putNew: (folder: HeldFolder) => void): string | null | undefined {
    let folder: HeldFolder | undefined;
    let fd: number | undefined;
    try {
      const opened = folder = openFolder(this.folder);
      const isLocked = (): boolean => opened.has(`${FILE_NAME}.lock`);
      if (isLocked()) return null;
      const copy = fd = folder.open(FILE_NAME, constants.O_WRONLY | constants.O_NONBLOCK);
      const written = whileUnopened(copy, () => {
        const st = fstatSync(copy, { bigint: true });
        if (isLocked() || stampFrom(st) !== stamp || stampOf(this.copy) !== stamp) return null;
        // A second name can be one of another file.
        if (st.nlink !== 1n) return undefined;
        try {
          // In one step, so that it isn't half there when GoodVibes is ended just then.
          writeAllSync(copy, Buffer.concat([text, Buffer.alloc(Math.max(Number(st.size) - text.length, 0), '\n')]));
          ftruncateSync(copy, text.length);
          return stampFrom(fstatSync(copy, { bigint: true }));
        } catch {
          putNew(opened); // The disk is full.
          return stampOf(this.copy);
        }
      });
      // A Git that has it open may be about to lock it, so this is tried again a little later. A program can also keep it open.
      this.timesOpen = written === 'open' ? this.timesOpen + 1 : 0;
      return written !== 'open' ? written : this.timesOpen < TIMES_OPEN ? null : undefined;
    } catch {
      return undefined; // The command has closed it.
    } finally {
      if (fd !== undefined) closeSync(fd);
      folder?.close();
    }
  }

  /** Saves the rest once the command has ended. Returns what was not saved. */
  finish(): readonly string[] {
    if (!this.isShown || this.isUntouched()) return [];
    const notes: string[] = [];
    try {
      // The command can have closed them to itself.
      this.giveBackRights();
      openForOwner(this.folder, OWNER);
      openForOwner(this.copy, 0o600);
      for (const file of this.locked) this.unlock(file);
      this.timesOpen = TIMES_OPEN; // Not tried again after this.
      this.isOver = true;
      this.save();
      if (this.staying.length > 0) this.followAgain(this.staying);
    } catch (err) {
      const isLocked = err instanceof Error && 'code' in err && err.code === 'EEXIST';
      notes.push(`The new settings for Git in ${this.file} could not be saved: ${isLocked ? `${this.file}.lock is there, so another program is changing them` : err instanceof Error ? err.message : String(err)}.`);
      this.copyStamp = null;
    }
    if (this.isOneLost) notes.push(`Another program changed ${this.file} at the same moment as the command, so something that the command set there was lost. Try it again.`);
    if (this.refused.length > 0) {
      const others = this.refused.length - NAMED_SETTINGS;
      const names = this.refused.slice(0, NAMED_SETTINGS).join(', ') + (others > 0 ? ` and ${others.toLocaleString('en-US')} more` : '');
      notes.push(`${this.file} is protected: ${names} ${this.refused.length > 1 ? 'were' : 'was'} not saved.`);
    }
    for (const remote of this.staying) {
      notes.push(`So the remote "${remote}" is still there${this.areFollowedAgain ? ', and the branches that followed it do so again' : ''}. If Git no longer knows its branches, "git fetch ${remote}" gets them again.`);
    }
    return notes;
  }

  /** For remotes that stay: the branches follow them again that did so when the command began. Git lets go of these first. */
  private followAgain(remotes: readonly string[]): void {
    if (!this.atStart) return;
    const [then, now] = [this.settingsOf(this.atStart.text), this.settingsOf(this.readReal().text)];
    const again: Settings = new Map();
    for (const [key, values] of then) {
      const [branch] = ofBranch(key) ?? [];
      const remote = `branch.${branch}.remote`;
      if (branch === undefined || now.has(key) || now.has(remote) || !then.get(remote)?.some((name) => name !== null && remotes.includes(name))) continue;
      if (this.hasBranch(branch)) again.set(key, values);
    }
    if (again.size > 0) this.replace((real) => this.withValues(real, again));
    this.areFollowedAgain = again.size > 0;
  }

  /** With Landlock alone, a command can close the real file as well. After a crash, it isn't known what permissions it had. */
  giveBackRights(): void {
    if (this.mode === undefined) openForOwner(this.file, 0o400);
    else giveBackMode(this.file, this.mode);
  }

  /** Throws while the command has closed them, or a folder on the way: then Git doesn't find anything there. */
  checkIsOpen(): void {
    this.inRealFolder((folder) => {
      if (!this.isBehindLink()) closeSync(folder.open(basename(this.file), TO_READ));
    });
  }

  /**
   * Git before 2.48 writes into a new worktree where its folder is by way of the one that it was told. That goes with the
   * command, so such a worktree is led to the real one. Nothing but this very line is replaced.
   */
  correctWorktrees(): void {
    const all = join(dirname(this.file), 'worktrees');
    let names: readonly string[];
    try {
      names = readdirSync(all);
    } catch {
      return; // There are none.
    }
    for (const name of names) {
      try {
        const pointer = readFileAt(join(all, name, 'gitdir')).text.toString().trimEnd();
        const folder = openFolder(dirname(pointer));
        try {
          const line = readOpened(folder.open(basename(pointer), TO_READ)).text.toString().trimEnd();
          if (line !== `gitdir: ${join(realPath(this.folder), 'worktrees', name)}`) continue;
          writeWholeIn(folder, basename(pointer), Buffer.from(`gitdir: ${join(all, name)}\n`));
        } finally {
          folder.close();
        }
      } catch {
        // Its files are gone, or it is no worktree yet.
      }
    }
  }

  remove(): void {
    // The first one tells the next start that there is something to save. The second line is what `GitFiles` keeps there.
    for (const ending of [
      '.of', '', '.before', '.link', '.next', ASIDE, '.never', '.made', '.hooks',
      '.files', '.files.next', '.packed-refs', '.index', '.index.now', '.locks', '.again', '.HEAD', '.trees',
    ]) removeIfPossible(`${this.folder}${ending}`);
  }

  /** The command of another session can put something else in the place of a folder on the way to it, and what is there is not read or changed. */
  private inRealFolder<T>(use: (folder: HeldFolder) => T): T {
    const folder = openFolder(dirname(this.file));
    try {
      return use(folder);
    } finally {
      folder.close();
    }
  }

  private readReal(): FileNow {
    return this.inRealFolder((folder) => readOpened(folder.open(basename(this.file), TO_READ)));
  }

  /**
   * Git's own lock for a settings file: whoever makes `<file>.lock` may write. Throws while another program has it. Some look
   * whether it is there and then open it without asking for a new file, and so get into one that was made in between, which
   * empties it. Then it is theirs, and `hasLock` says so.
   */
  private whileLocked(file: string, use: (folder: HeldFolder, hasLock: () => boolean) => void): void {
    if (this.locked.has(file)) this.unlock(file);
    const folder = openFolder(dirname(file));
    try {
      const fd = folder.open(`${basename(file)}.lock`, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL);
      this.locked.add(file);
      const hasLock = (): boolean => fstatSync(fd).size > 0;
      let isMine = true;
      try {
        writeAllSync(fd, NOT_EMPTY);
        use(folder, hasLock);
        isMine = hasLock();
      } finally {
        closeSync(fd);
        if (isMine) this.unlockIn(folder, file);
        else this.locked.delete(file);
      }
    } finally {
      folder.close();
    }
  }

  private unlock(file: string): void {
    const folder = openFolder(dirname(file));
    try {
      this.unlockIn(folder, file);
    } finally {
      folder.close();
    }
  }

  /** The command can have closed the folder meanwhile. A lock that stays would keep everybody from changing the settings. */
  private unlockIn(folder: HeldFolder, file: string): void {
    this.rights.use(dirname(file), () => folder.removeNow(`${basename(file)}.lock`));
    this.locked.delete(file);
  }

  private save(): void {
    const stamp = stampOf(this.copy);
    // What has become of the remotes is only known in the end.
    if (stamp !== null && stamp === this.copyStamp && !(this.isOver && this.refused.length > 0)) return;
    const now = readFileAt(this.copy);
    // At once: while Git is asked below, others can change it again.
    const changed = this.isAsKnown() ? undefined : this.readReal();
    if (this.storeAsItIs(now.text)) {
      this.copyStamp = now.stamp;
      this.last = undefined;
      return;
    }
    const known = this.known ?? this.beginWith(settingsIn(`${this.folder}.before`));
    const settings = this.last?.stamp === now.stamp ? this.last.settings : changed ? this.settingsBeside(now, changed) : this.settingsOf(now.text);
    if (settings === undefined) return;
    if (changed) this.leaveToOthers(known, settings, now.text, changed.text);
    this.last = { ...now, settings };
    const { saved, refused, staying } = sortChanges(known, settings, (branch) => this.hasBranch(branch), this.isOver ? { unseen: this.unseen } : undefined);
    this.staying = staying;
    if (saved.size > 0) {
      const { before, now: after } = this.replace((real) => this.withValues(real, saved)) ?? {};
      for (const [key, values] of saved) put(known, key, values.length > 0 ? values : undefined);
      // After a crash, what is saved now isn't saved again.
      this.noteBefore(now.text);
      if (before === this.real?.stamp) {
        this.real = after;
        this.beginWith(known);
      }
    }
    this.refused = [...new Set([...this.unseen.filter((key) => !saved.has(key)), ...refused])];
    this.copyStamp = now.stamp;
  }

  private settingsOf(text: Buffer): Settings {
    const next = `${this.folder}.next`;
    writeFileSync(next, text, { mode: 0o600 });
    return settingsIn(next);
  }

  /**
   * The settings in the copy when others have changed the real ones meanwhile. When a Git of the command has put it together out of
   * both of them, the copy goes back to what it was before that, with what others have set, and there is nothing to be saved.
   */
  private settingsBeside(now: FileNow, changed: FileNow): Settings | undefined {
    let settings: Settings | undefined;
    let fault: unknown;
    try {
      settings = this.settingsOf(now.text);
    } catch (err) {
      fault = err;
    }
    // Git makes a new file. One that is written in its place can be half there.
    const isNewFile = this.copyStamp?.split(':', 2).join() !== now.stamp.split(':', 2).join();
    const isWhole = !isNewFile || (settings !== undefined && !isPiecedTogether(now.text, this.last?.text ?? readFileSync(`${this.folder}.before`), changed.text));
    if (!isWhole) {
      if (!this.beginAgain(changed, now.stamp)) throw new Error('a program is changing them');
      this.isOneLost = true;
      return undefined;
    }
    if (settings === undefined) throw fault;
    return settings;
  }

  private beginWith(settings: Settings): Settings {
    this.known = settings;
    this.began = new Map(settings);
    return settings;
  }

  /**
   * What others have set in the real file since is no change of the command. When another file has taken its place, the command
   * can have read it for a moment instead of its copy. Then what it had set itself is missing in what it has written. That isn't
   * so when what was there before is still the start of it: then a program had written only that much, and now the rest.
   */
  private leaveToOthers(known: Settings, now: Settings, text: Buffer, changed: Buffer): void {
    let hasRead = false;
    const isOfCommand = (key: string): boolean => this.last !== undefined && !sameValues(this.last.settings.get(key), known.get(key));
    for (const read of [...this.givenAside, changed]) {
      const real = this.settingsOf(read);
      for (const key of differing(real, known)) {
        if (!sameValues(real.get(key), now.get(key))) {
          // Others have changed it more than once, and the command has read what it was in between.
          if (sameValues(now.get(key), known.get(key)) || ofBranch(key) || isOfCommand(key)) continue;
          put(now, key, real.get(key));
        }
        put(known, key, real.get(key));
        hasRead = true;
      }
    }
    if (!hasRead || !this.last || text.subarray(0, this.last.text.length).equals(this.last.text)) return;
    for (const key of differing(this.began, this.last.settings)) if (sameValues(now.get(key), this.began.get(key))) put(now, key, this.last.settings.get(key));
  }

  /** Without Git, if the copy began as the real file is now and nothing in it has changed but what is saved. */
  private storeAsItIs(text: Buffer): boolean {
    if (this.refused.length > 0) return false;
    const before = readFileSync(`${this.folder}.before`);
    if (text.equals(before)) return true;
    if (!differInRemoteBranchesOnly(before, text)) return false;
    let stored: Replaced | undefined;
    try {
      stored = this.replace((now) => (now.equals(before) ? text : undefined));
    } catch {
      return false; // Then `save` notes what there is to be saved.
    }
    if (stored === undefined) return false;
    this.real = stored.now;
    this.noteBefore(text);
    this.known = undefined;
    return true;
  }

  /**
   * Changes the real file for a Git that could not: only what is saved for a command at all. The copy follows. `edit` returns the
   * branches that this Git had something to set for. Of these, `same` are those that had it already.
   */
  change(edit: (settings: Settings) => readonly string[]): { readonly changed: readonly string[]; readonly same: readonly string[] } {
    const next = `${this.folder}.next`;
    writeFileSync(next, this.readReal().text, { mode: 0o600 });
    const before = settingsIn(next);
    const now = new Map(before);
    const asked = edit(now);
    const { saved, refused } = sortChanges(before, now, (branch) => this.hasBranch(branch));
    if (saved.size > 0) this.replace((real) => this.withValues(real, saved));
    const branchesOf = (keys: Iterable<string>): Set<string> => new Set([...keys].map((key) => ofBranch(key)?.[0] ?? ''));
    const [changed, left] = [branchesOf(saved.keys()), branchesOf(refused)];
    return { changed: [...changed], same: [...new Set(asked)].filter((branch) => !changed.has(branch) && !left.has(branch)) };
  }

  /** Puts what `textFor` makes of the real settings in their place, unless it makes nothing of them. */
  private replace(textFor: (real: Buffer) => Buffer | undefined): Replaced | undefined {
    return this.inRealFolder((opened) => {
      const name = basename(this.file);
      const read = (folder: HeldFolder): FileNow => readOpened(folder.open(name, TO_READ));
      // The Git of a person fails while the lock is there, so what takes long comes before that. Mostly nobody changes it meanwhile.
      const then = read(opened);
      const ahead = textFor(then.text);
      if (ahead === undefined) return undefined;
      if (ahead.equals(then.text)) return { before: then.stamp, now: then };
      const write = new SettingsWrite(opened, this.file, dirname(dirname(this.folder)));
      let replaced: Replaced | undefined;
      try {
        write.prepare(ahead, then.text);
        this.whileLocked(this.file, (folder) => {
          const real = read(folder);
          const isAsThen = real.stamp === then.stamp;
          const text = isAsThen ? ahead : textFor(real.text);
          if (text === undefined) return;
          if (!isAsThen) write.prepare(text, real.text);
          write.put(folder);
          replaced = { before: real.stamp, now: { text, stamp: stampIn(folder, name) } };
        });
      } finally {
        write.end();
      }
      return replaced;
    });
  }

  private withValues(text: Buffer, saved: Settings): Buffer {
    const next = `${this.folder}.next`;
    writeFileSync(next, text, { mode: 0o600 });
    for (const [setting, values] of saved) {
      const key = setting.replace(/pushremote$/, 'pushRemote').replace(/^remote\.pushdefault$/, 'remote.pushDefault');
      const [first, ...others] = values;
      if (first === undefined || first === null) {
        askGit('config', '--file', next, '--unset-all', key);
        continue;
      }
      const isDone = askGit('config', '--file', next, '--replace-all', key, first) !== null
        && others.every((value) => askGit('config', '--file', next, '--add', key, value ?? '') !== null);
      if (!isDone) throw new Error(`Git can not write ${key}`);
    }
    return readFileSync(next);
  }

  private refresh(): void {
    const stamp = stampOf(this.file);
    // A program that has emptied the copy is about to write it anew.
    if (stamp === null || stamp === this.real?.stamp || this.last?.text.length === 0) return;
    this.beginAgain(this.readReal(), this.copyStamp);
  }

  /**
   * Lets the copy, which has this stamp, hold the real settings anew. What the command has set that isn't saved stays, behind them.
   * Returns false when a program of the command has the lock, or has changed it.
   */
  private beginAgain(real: FileNow, stamp: string | null): boolean {
    const { known, last } = this;
    const own = known && last ? differing(known, last.settings).map((key) => [key, last.settings.get(key) ?? []] as const) : [];
    const [before, text] = own.length > 0 ? [this.settingsOf(real.text), this.withOwn(real.text, own)] : [undefined, real.text];
    const settings = before && this.settingsOf(text);
    const fresh = this.putInCopy(text, stamp);
    if (fresh === null) return false;
    this.noteBefore(real.text);
    this.known = undefined;
    if (before) this.beginWith(before);
    this.last = settings && { text, stamp: fresh, settings };
    this.givenAside = [];
    this.unseen = this.refused;
    this.copyStamp = fresh;
    this.real = real;
    return true;
  }

  private withOwn(text: Buffer, own: ReadonlyArray<readonly [key: string, values: readonly (string | null)[]]>): Buffer {
    const next = `${this.folder}.next`;
    writeFileSync(next, text, { mode: 0o600 });
    for (const [key] of own) askGit('config', '--file', next, '--unset-all', key);
    const kept = readFileSync(next);
    const isEnded = kept.length === 0 || kept[kept.length - 1] === NEW_LINE;
    return Buffer.concat([kept, Buffer.from(`${isEnded ? '' : '\n'}${own.flatMap(([key, values]) => values.map((value) => lineFor(key, value))).join('')}`)]);
  }

  private hasBranch(name: string): boolean {
    return askGit('--git-dir', dirname(this.file), 'show-ref', '--verify', '--quiet', `refs/heads/${name}`) !== null;
  }
}
