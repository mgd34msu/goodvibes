import {
  accessSync,
  chownSync,
  closeSync,
  constants,
  futimesSync,
  linkSync,
  lstatSync,
  lutimesSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
  type Stats,
} from 'node:fs';
import { rm } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { MostAtOnce } from './concurrency-peak.ts';
import { BESIDE, BesideClosed, STORE, type HelpBeside, type RightsBeside } from './landlock-sibling-access.ts';
import { giveLinkTimes, setWholeMode } from './file-metadata-copy.ts';
import { FoldersOnDisk, type HeldOnDisk } from './disk-backed-folders.ts';
import { GIT_COMMAND_FOLDER, GitFolderCopy, watchGits, writeGitCommand, type GitCommand, type GitInMounts } from './git-command.ts';
import { EmptyGitFolders, LaterGitFolders } from './git-lazy-folders.ts';
import { GATES, GitReports } from './git-reports.ts';
import { GitSettingsCopy, SHOWN_AT, type AfterLook } from './git-settings.ts';
import { PROGRAMS } from './git-in-submodules.ts';
import { finishSave, isNoteOfSave } from './git-settings-file.ts';
import { GitSteps, STEPS } from './git-landlock-steps.ts';
import { GIVES_GROUP, openOrMakeFolder } from './folder-handle.ts';
import { HelperQuestions } from './helper-ipc.ts';
import { rightsInSubmodule } from './landlock.ts';
import { runningIn } from './mac-process-tree.ts';
import { MOUNT_POINT_TIME } from './mount-helper.ts';
import type { Mount, WatchedFolder } from './mounts.ts';
import { freeNameBeside, moveBeside, moveToFreeName, nameBeside, savedBeside } from './safe-move.ts';
import { doAtOnce, type Steps } from './cooperative-scheduling.ts';
import { isPathAtOrInside, isStandInContentPath, listStandInRoots, remembered } from './paths.ts';
import { isProcessRunning, processName } from './process-start.ts';
import { FolderRights, giveBackMode, modeOf, openForOwner, OWNER, removeAllSync, removeIfPossible, setMode, whileOpen } from './file-permission-repair.ts';
import { MADE, removeMadeFolders, RULES } from './seatbelt-start.ts';
import { hasUnfinishedName } from './partial-files.ts';
import { openWorktrees, rightsOfWorktrees, withoutPointer, WorktreeCheck } from './worktree-check.ts';
import { closedNamesIn, type GitFolder, settingsFileOf, type Submodule, worktreesOf } from './worktree-git.ts';

/**
 * New files a contained command makes directly in a folder that holds protected entries.
 *
 * Such a folder (the home folder with `~/.ssh` and `~/.bashrc`, `~/.config` with `gh`) can't be mounted as it is: an entry
 * that doesn't exist yet can only be kept from the command by a mount on top of it, and that would first create it for
 * real. So the command sees a folder of its own in its place, with the real entries mounted into it one by one.
 *
 * That folder lies on disk, and what the command makes in it is carried over to the real one: while the command runs, a
 * file as a second name of the same data and a folder as a link; when it ends, for good. What a crash leaves behind is
 * carried over at the next start. What the command does with the real entries themselves, such as deleting one, the
 * helper in its sandbox does in both folders at once (see `mounts.ts`).
 *
 * Other commands may rename things in the same places at that moment, so the real folders are only ever reached through
 * an open handle and never through a link. Otherwise a link put there in time could lead a file into `~/.ssh`.
 */

interface StandInFolder {
  /** The folder on disk that the command sees. For one on another disk than GoodVibes' data, what leads to the open folder. */
  readonly path: string;
  /** Set for such a one (`disk-backed-folders.ts`). */
  readonly held?: HeldOnDisk | undefined;
  /** The real folder. It may not exist yet. */
  readonly target: string;
  /** Only in lists of GoodVibes 4.4.0 and before: names of real entries that were mounted into the folder. */
  readonly bound: readonly string[];
  /** Names with a protection mounted on them. Nothing of that name is ever carried over. */
  readonly covered: readonly string[];
  /** Links of the real folder that were put into this one, with where they lead. */
  readonly links: Readonly<Record<string, string>>;
  /** Protected paths below the folder that nothing is mounted on. They are never carried over either. */
  readonly hidden: readonly string[];
}

type CarriedOver =
  | { readonly kind: 'file'; readonly id: string }
  | { readonly kind: 'folder' | 'link'; readonly to: string };

/** What everybody else calls such a folder. */
const nameOf = ({ path, held }: StandInFolder): string => held?.name ?? path;

/** An open folder: the path to use for it, and the one to call it by. */
interface OpenFolder {
  readonly at: string;
  readonly name: string;
}

const LIST_NAME = 'folders.json';
const KEPT_NAME = 'mounts';
/** Where the folders on other disks are. */
const ON_DISKS_NAME = 'on-disks.json';
/** What the worktrees of a repository were like when the command started. */
const WORKTREES_NAME = 'worktrees.json';
/** The permissions in worktrees, where a helper decides about everything else. */
const WORKTREE_RIGHTS_NAME = 'worktree-rights.json';
/** What goes from its Git folder when the command has ended. */
const POINTERS_NAME = 'pointers.json';
/** The empty folders that were made for the command in the Git folders of submodules. */
const IN_SUBMODULES_NAME = 'in-submodules.json';
/** Names the process that goes on with the folders when GoodVibes is killed. */
const USER_NAME = 'used-by';
/** On macOS: the id of the sandbox the command runs in. It goes on there when GoodVibes is killed. */
const SANDBOX_NAME = 'sandbox';
/** Names the GoodVibes that looks after such a command since. */
const LOOKED_AFTER_NAME = 'looked-after-by';
/** Empty folders to show the copies of Git's settings in. */
const SETTINGS_PLACES = 'settings';
const LOOK_EVERY_MS = 500;
/** The name under which the helper prepares what it is about to show. Nothing of that name is carried over. */
const HELPER_NAME = '.goodvibes-next';

function lstatOrNull(path: string): Stats | null {
  try {
    return lstatSync(path);
  } catch {
    return null;
  }
}

function namesIn(path: string): string[] {
  try {
    return readdirSync(path);
  } catch {
    return [];
  }
}

/** The number alone isn't enough: some file systems give the number of a deleted file to the next one at once. */
function fileId(st: Stats): string {
  return `${st.dev}:${st.ino}:${st.birthtimeMs}`;
}

/**
 * The permissions of what is only there to have something mounted on it. Nobody could use a file or folder like that. The
 * folder can be listed, so that it can be deleted like any other. Its time tells it from what the command makes.
 */
const MOUNT_POINT_MODE = { folder: 0o400, file: 0o100 } as const;

function makeMountPoint(path: string, isFolder: boolean): void {
  if (isFolder) {
    mkdirSync(path, { mode: MOUNT_POINT_MODE.folder });
    lutimesSync(path, MOUNT_POINT_TIME, MOUNT_POINT_TIME);
    return;
  }
  const fd = openSync(path, 'wx', MOUNT_POINT_MODE.file);
  try {
    futimesSync(fd, MOUNT_POINT_TIME, MOUNT_POINT_TIME);
  } finally {
    closeSync(fd);
  }
}

function isMountPoint(path: string): boolean {
  const st = lstatOrNull(path);
  if (st === null) return false;
  const isAsMade = st.mtimeMs === MOUNT_POINT_TIME * 1000;
  // The helper writes to the one of a file now and then, but nobody reads it.
  return st.isDirectory() ? isAsMade : st.isFile() && st.size === 0 && (isAsMade || st.atimeMs === MOUNT_POINT_TIME * 1000);
}

/** Deletes a link, or a file or folder with nothing in it. */
function removeEmpty(path: string): void {
  const st = lstatOrNull(path);
  try {
    if (st?.isDirectory()) rmdirSync(path);
    else if (st?.isSymbolicLink() || (st?.isFile() && st.size === 0)) unlinkSync(path);
  } catch {
    // Not empty.
  }
}

/**
 * What the system says of a folder, or null if it doesn't exist. It is an error if nothing can be put into it, unless a command
 * may change that: in the project, it can.
 */
function ifUsable(folder: string, isInProject: boolean): Stats | null {
  const st = lstatOrNull(folder);
  if (st && (!isInProject || st.uid !== process.getuid?.())) accessSync(folder, constants.W_OK | constants.X_OK);
  return st;
}

function linkTargetOrNull(path: string): string | null {
  try {
    return readlinkSync(path);
  } catch {
    return null;
  }
}

/** Opens a folder, but not through a link, and calls `use` with a path that stays this folder whatever is renamed. */
function withFolder<T>(path: string, use: (at: string) => T): T {
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    return use(`/proc/self/fd/${fd}`);
  } finally {
    closeSync(fd);
  }
}

/** The same for work in steps. The folder stays open until it is done. */
function* workInFolder(path: string, work: (at: string) => Steps<void>): Steps<void> {
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    yield* work(`/proc/self/fd/${fd}`);
  } finally {
    closeSync(fd);
  }
}

/** Makes a folder known by its real path if it doesn't exist. What this returns refuses one that is no longer there. */
function realFolder(path: string): (at: string) => string {
  if (!lstatOrNull(path)) openOrMakeFolder(path).close();
  return (at) => {
    if (readlinkSync(at) !== path) throw new Error(`${path} is not the same folder any more`);
    return at;
  };
}

/** The same as `withFolder` for a folder known by its real path. */
function withRealFolder<T>(path: string, use: (at: string) => T): T {
  const checked = realFolder(path);
  return withFolder(path, (at) => use(checked(at)));
}

/** A file takes the place of another one in two steps. After a crash between the two, it still has the name that it had for that. */
function removeSecondNames({ path, target }: StandInFolder): void {
  const names = namesIn(path);
  if (names.length === 0) return;
  const removeIn = (folders: readonly string[]): void => {
    for (const name of names) {
      for (const at of folders) {
        const second = join(at, nameBeside(`.${name}`));
        const st = lstatOrNull(second);
        if (!st?.isFile()) continue;
        const files = folders.map((folder) => lstatOrNull(join(folder, name)));
        if (files.some((file) => file?.isFile() && fileId(file) === fileId(st))) unlinkSync(second);
      }
    }
  };
  try {
    // A command that has made nothing in a missing folder leaves none there.
    if (lstatOrNull(target)) withRealFolder(target, (real) => removeIn([path, real]));
    else removeIn([path]);
  } catch {
    // The folder can't be reached. Whoever carries the files over says so.
  }
}

/**
 * Carries one entry over for good. Nothing of the person's is replaced: with a name taken twice, both are kept. `note`: see
 * `moveToFreeName`.
 */
function* settle(from: OpenFolder, to: OpenFolder, name: string, notes: string[], note: (part?: string) => void): Steps<void> {
  const source = join(from.at, name);
  const target = join(to.at, name);
  const st = lstatOrNull(source);
  if (!st) return;
  const move = (as: string): Steps<boolean> => moveToFreeName(source, to.at, as, st, note);
  if (!lstatOrNull(target) && (yield* move(name))) return;
  const there = lstatOrNull(target);
  if (st.isDirectory()) {
    if (there?.isSymbolicLink() && linkTargetOrNull(target) === join(from.name, name)) {
      unlinkSync(target);
      if (yield* move(name)) return;
    }
    if (there?.isDirectory()) {
      openForOwner(source, OWNER);
      yield* workInFolder(source, (sourceAt) => workInFolder(target, function* (targetAt) {
        const inner = { at: sourceAt, name: join(from.name, name) };
        for (const child of readdirSync(sourceAt)) {
          yield* settle(inner, { at: targetAt, name: join(to.name, name) }, child, notes, note);
          yield;
        }
      }));
      rmdirSync(source);
      return;
    }
  } else if (st.isFile() && there?.isFile() && fileId(st) === fileId(there)) {
    unlinkSync(source);
    return;
  } else if (st.isSymbolicLink() && linkTargetOrNull(source) === linkTargetOrNull(target)) {
    giveLinkTimes(target, lstatSync(source, { bigint: true }));
    unlinkSync(source);
    return;
  } else if (!st.isFile() && !st.isSymbolicLink()) {
    unlinkSync(source);
    return;
  }
  const beside = yield* moveBeside(name, move);
  notes.push(savedBeside(join(to.name, name), beside));
}

/** Deletes what the command has made at a protected path below `folder`, unless a link leads to it. Whether there was something. */
function removeProtected(folder: string, rel: string): boolean {
  const [name = '', ...inside] = rel.split('/');
  const at = join(folder, name);
  const st = lstatSync(at, { throwIfNoEntry: false });
  if (!st) return false;
  if (inside.length > 0) return st.isDirectory() && whileOpen(at, () => removeProtected(at, inside.join('/')));
  removeAllSync(at);
  return true;
}

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

const firstPart = (rel: string): string => (rel.includes('/') ? rel.slice(0, rel.indexOf('/')) : rel);

/** A real folder, and where the command sees what stands in for it. */
export interface StandInPlace {
  readonly target: string;
  readonly seenAt: string;
  /** Whether it is a folder of the project: see `WatchedFolder`. */
  readonly isInProject: boolean;
  /** Whether it is a Git folder: see `WatchedFolder`. */
  readonly isInGit?: boolean;
  /** Where what stands in for it lies if that can't lie with GoodVibes' data (`placesOnOtherDisks`). */
  readonly place?: string | undefined;
}

/** When a folder last changed, as the helper reads it. */
function lastChange(folder: string): string {
  const st = lstatSync(folder, { bigint: true, throwIfNoEntry: false });
  return st ? `${st.mtimeNs / 1_000_000_000n}.${st.mtimeNs % 1_000_000_000n}` : '';
}

/** Whether something is a folder. Undefined when it isn't there any more. */
function isFolder(path: string): boolean | undefined {
  try {
    return statSync(path).isDirectory();
  } catch {
    return undefined;
  }
}

const isSameMount = (one: Mount, other: Mount | undefined): boolean =>
  one.path === other?.path && one.source === other.source && one.kind === other.kind && one.folder === other.folder;

export class StandInFolders {
  private readonly carried = new Map<string, CarriedOver>();
  private readonly lastLook = new Map<string, { readonly mtimeMs: number; readonly at: number }>();
  /** Where the command sees each folder. */
  private readonly seenAt = new Map<string, string>();
  private readonly inProject = new Set<string>();
  private readonly inGit = new Set<string>();
  /** The folders of this command on other disks, by their place there. */
  private readonly onDisks = new Map<string, FoldersOnDisk>();
  /** These places, also after a crash. */
  private placesOnDisks: readonly string[] = [];
  /** What closes one of those folders that was found after a crash, by its path. */
  private readonly found = new Map<string, () => void>();
  /** The folders are still needed. */
  private isSettling = false;
  /** The mount points of each folder, and which of them are folders. They stay for the next command: making them takes longest. */
  private readonly points = new Map<string, Map<string, boolean>>();
  /** When each real folder last changed before its entries were read. */
  private readonly readAt = new Map<string, string>();
  /** When each folder last changed before the command started. Only known where the helper makes the mounts. */
  private readonly changedAt = new Map<string, number>();
  private readonly written = new Map<string, string>();
  /** The permissions of the real folders when the command started. */
  private readonly modes = new Map<string, number>();
  /** For each folder that was closed to its owner then: when it was last changed before the command could do that. */
  private readonly closedAt = new Map<string, number>();
  /** Those of the folders above these ones, which a command can reach where nothing is mounted. */
  private rights = new FolderRights();
  private gitSettings: GitSettingsCopy[] = [];
  /** The numbers of those that have a folder in `SETTINGS_PLACES` already. */
  private readonly places = new Set<number>();
  private gitFolders: GitFolderCopy[] = [];
  private gitReports: GitReports | undefined;
  private gitSteps: GitSteps | undefined;
  private besideClosed: BesideClosed | undefined;
  /** Those of submodules, which come to the others as soon as a Git needs them. */
  private laterGitFolders: LaterGitFolders | undefined;
  private worktrees: WorktreeCheck | undefined;
  /** See `takeAwayAtEnd`. */
  private pointers: readonly string[] = [];
  private questions: HelperQuestions | undefined;
  /** For the submodules that were asked about: the permissions of their worktrees at that moment, by the folder with those. */
  private readonly rightsLater = new Map<string, FolderRights>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private isLeftToHelper = false;
  private folders: StandInFolder[];
  /** What `arrange` was last given, what it had to look up for that, and what it returned. Only while the folders are still like that. */
  private last: {
    readonly mounts: readonly Mount[]; readonly protectedPaths: readonly string[];
    readonly isFolder: ReadonlyMap<string, boolean | undefined>; readonly left: readonly Mount[];
  } | undefined;

  /** `key` says for which places the folders are. Without it they are what another process has left behind. */
  private constructor(
    private readonly dir: string, private readonly key: string | null, folders: readonly StandInFolder[] = [], private readonly emptyGitFolders = new EmptyGitFolders(dir),
  ) {
    this.folders = [...folders];
  }

  /** Whether GoodVibes can have folders for a command here at all. */
  static areUsable(homeDir: string): boolean {
    return listStandInRoots(homeDir).length > 0 && (ownName ??= processName(process.pid)) !== null;
  }

  /** Whether a file that a command makes in such a folder can have a second name in this one: only on the same disk. */
  static canLinkTo(homeDir: string, folder: string): boolean {
    let place = listStandInRoots(homeDir)[0];
    while (place !== undefined && !lstatOrNull(place) && place !== dirname(place)) place = dirname(place);
    return place !== undefined && lstatOrNull(place)?.dev === lstatOrNull(folder)?.dev;
  }

  /** The folders of one command for these places, or null where that isn't possible. */
  static open(homeDir: string, places: readonly StandInPlace[]): StandInFolders | null {
    const root = listStandInRoots(homeDir)[0];
    const service = (ownName ??= processName(process.pid));
    if (!root || service === null) return null;
    if (!checkedForAbandoned.has(root)) StandInFolders.finishAbandoned(homeDir);
    const key = JSON.stringify([root, places]);
    // The last ones, for which the next sandbox may have the mounts ready (see "prewarmed-sandbox.ts").
    const index = unused.findLastIndex((folders) => folders.key === key);
    const [again] = index < 0 ? [] : unused.splice(index, 1);
    if (again?.canBeUsedAgain()) return again;
    again?.remove();
    const ready = ahead.get(key);
    if (ready?.isReady) ahead.delete(key);
    const empty = ready?.isReady && lstatOrNull(ready.dir) ? ready : new EmptyGitFolders(join(root, `${service}-${nextNumber += 1}`));
    const { dir } = empty;
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const made = new StandInFolders(dir, key, [], empty);
      made.rights.note(dir);
      for (const place of places) made.addFolder(place);
      return made;
    } catch {
      return null;
    }
  }

  /** Path on disk of what the command sees there, or null when nothing could be written to the real folder anyway. */
  at(seenAt: string): string | null {
    const folder = this.folders.find(({ path }) => this.seenAt.get(path) === seenAt);
    return folder ? nameOf(folder) : null;
  }

  /** At this place, if it can be made there. */
  private makeFolder(name: string, place: string | undefined): Pick<StandInFolder, 'path' | 'held'> {
    if (place !== undefined) {
      try {
        let folders = this.onDisks.get(place);
        if (!folders) {
          this.placesOnDisks = [...new Set([...this.placesOnDisks, place])];
          // Written first, so that a crash leaves nothing whose place isn't known.
          this.write(ON_DISKS_NAME, JSON.stringify(this.placesOnDisks));
          folders = FoldersOnDisk.make(place, basename(this.dir));
          this.onDisks.set(place, folders);
        }
        return folders.add(name);
      } catch {
        // The disk is full, for example.
      }
    }
    const path = join(this.dir, name);
    mkdirSync(path);
    return { path };
  }

  private addFolder({ target, seenAt, isInProject, isInGit = false, place }: StandInPlace): void {
    try {
      const real = ifUsable(target, isInProject);
      const { path, held } = this.makeFolder(String(this.folders.length), place);
      this.giveRights(path, real);
      this.folders.push({ path, held, target, bound: [], covered: [], links: {}, hidden: [] });
      this.readAt.set(path, lastChange(target));
      this.seenAt.set(path, seenAt);
      if (isInProject) this.inProject.add(path);
      if (isInGit) this.inGit.add(path);
      this.points.set(path, new Map());
    } catch {
      // Not writable.
    }
  }

  /**
   * Gives a folder the permissions of the real one, and its group if that is given on to what is new in it. Its owner keeps his
   * until the command starts.
   */
  private giveRights(path: string, real: Stats | null): void {
    if (!real) return;
    const mode = modeOf(real);
    this.modes.set(path, mode);
    const own = lstatSync(path);
    if ((mode & GIVES_GROUP) !== 0 && own.gid !== real.gid) {
      try {
        chownSync(path, own.uid, real.gid);
      } catch {
        // The person isn't in this group.
      }
    }
    if (modeOf(own) !== (mode | OWNER)) setWholeMode(path, mode | OWNER);
  }

  private canBeUsedAgain(): boolean {
    try {
      for (const { path, target } of this.folders) {
        if (!lstatSync(path).isDirectory()) return false;
        this.giveRights(path, ifUsable(target, this.inProject.has(path)));
        this.readAt.set(path, lastChange(target));
      }
      this.rights = new FolderRights();
      this.rights.note(this.dir);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * The mounts that show the command a copy of its own in place of the settings of each of these Git folders, and the folders
   * with these copies. `mayBeMore`: also for others while it runs. Nobody can make a folder for them in its sandbox then, so it
   * sees one on disk where they are to be.
   */
  showGitSettings(
    gitFolders: readonly GitFolder[], submodules: readonly Submodule[], mayBeMore: boolean,
  ): { readonly mounts: readonly Mount[]; readonly folders: ReadonlyMap<string, string> } {
    const folders = this.copyGitSettings(gitFolders, submodules);
    const copies = this.gitSettings.filter(({ file }) => folders.has(dirname(file)));
    const places = join(this.dir, SETTINGS_PLACES);
    for (const { index } of mayBeMore ? copies : []) {
      if (this.places.has(index)) continue;
      mkdirSync(join(places, String(index)), { recursive: true });
      this.places.add(index);
    }
    if (mayBeMore && copies.length === 0) mkdirSync(places, { recursive: true });
    return {
      mounts: [
        ...(mayBeMore ? [{ kind: 'ro-bind', source: places, path: SHOWN_AT, folder: true } as const] : []),
        ...copies.flatMap((copy) => copy.mounts()),
      ],
      folders,
    };
  }

  /**
   * Lets the helper ask about the submodules of these repositories, each when the command first changes something in it.
   * `tell` says what there is to know about one that the command may write to. With `isOfSession`, it gets a copy of the
   * settings too. `save`: there are such copies already. The helper says when the command has written to one, and is
   * told what this returns. Returns where to ask, or nothing if there is nothing to ask about.
   */
  answerAbout(
    repositories: readonly GitFolder[],
    isOfSession: boolean,
    tell: (submodule: GitFolder, settings: GitSettingsCopy | undefined) => string,
    save: ((settings: GitSettingsCopy) => AfterLook) | undefined,
  ): string | undefined {
    const withSubmodules = repositories.filter((git) => git.submoduleAt);
    if (withSubmodules.length === 0 && !save) return undefined;
    const questions = new HelperQuestions(this.dir, (path) => {
      const written = this.gitSettings.find(({ folder }) => folder === path);
      if (written) return save?.(written) ?? '';
      for (const { submoduleAt } of withSubmodules) {
        const submodule = submoduleAt?.(path);
        if (!submodule) continue;
        this.takeAwayAtEnd([...this.pointers, ...submodule.missing]);
        const trees = worktreesOf(submodule);
        if (!this.rightsLater.has(trees)) this.rightsLater.set(trees, rightsOfWorktrees([trees]));
        return tell(submodule, isOfSession ? this.settingsLater(settingsFileOf(submodule)) : undefined);
      }
      return '';
    });
    if (!questions.begin()) return undefined;
    this.questions = questions;
    return questions.path;
  }

  /** The copy of a settings file for a command that runs already. */
  private settingsLater(file: string): GitSettingsCopy | undefined {
    const known = this.gitSettings.find((copy) => copy.file === file);
    if (known) {
      known.look();
      return known;
    }
    const copy = new GitSettingsCopy(this.dir, this.gitSettings.length, file);
    if (!copy.prepare()) return undefined;
    this.gitSettings.push(copy);
    const places = join(this.dir, SETTINGS_PLACES);
    if (lstatOrNull(places)) mkdirSync(join(places, String(copy.index)), { recursive: true });
    this.lookOften();
    return copy;
  }

  private setGitSettings(gitFolders: readonly string[]): void {
    const before = this.gitSettings;
    const files = gitFolders.map((folder) => `${folder}/config`);
    for (const [i, copy] of before.entries()) if (copy.file !== files[i]) copy.remove();
    this.gitSettings = files.map((file, i) => {
      const last = before[i];
      return last?.file === file ? last : new GitSettingsCopy(this.dir, i, file);
    });
  }

  /** For each of these Git folders, the folder with the copy of its settings that the helper uses instead. */
  copyGitSettings(gitFolders: readonly GitFolder[], submodules: readonly Submodule[] = []): ReadonlyMap<string, string> {
    const all: readonly (GitFolder | Submodule)[] = [...gitFolders, ...submodules];
    this.setGitSettings(all.map(({ path }) => path));
    const rights = new FolderRights();
    return new Map(this.gitSettings.flatMap((copy, i) => {
      const git = all[i];
      const submodule = git && 'then' in git ? git : undefined;
      if (submodule) {
        rights.noteAs(submodule.path, submodule.mode);
        rights.note(dirname(submodule.path));
      }
      return copy.prepare(rights, submodule) ? [[dirname(copy.file), copy.folder] as const] : [];
    }));
  }

  /**
   * The same where nothing can be mounted and nobody helps: a `git` for the command that uses these copies. For each
   * repository, its Git folder, the names in there that a command must not change, and a folder with files of its own.
   * `gitSettings` are the settings of the person for the command, and `openSettings` the person's own files that it can read.
   * `isAlone`: it can make no file in a folder with something closed in it, such as a Git folder. `inMounts`: with bubblewrap.
   * `hasOthers`: a repository has worktrees that the command can't change. No submodule has any then.
   */
  makeGitCommand(
    repositories: readonly { readonly real: string; readonly never: readonly string[]; readonly top: string; readonly hasOthers: boolean }[],
    submodules: readonly Submodule[],
    gitSettings: string,
    openSettings: ReadonlySet<string>,
    isAlone: boolean,
    inMounts?: GitInMounts | undefined,
  ): GitCommand | null {
    const copyAll = (all: readonly { readonly real: string; readonly never: readonly string[]; readonly top: string }[], first: number): void => {
      for (const [i, { real, never, top }] of all.entries()) {
        const copy = new GitFolderCopy(new GitSettingsCopy(this.dir, first + i, join(real, 'config')), real, never, top);
        try {
          if (!copy.begin(isAlone)) continue;
          this.gitFolders.push(copy);
          this.gitSettings.push(copy.settings);
        } catch {
          copy.settings.remove();
        }
      }
    };
    [this.gitFolders, this.gitSettings] = [[], []];
    // There can be more repositories than for the last command.
    this.emptyGitFolders.removeAtOnce(repositories.length);
    copyAll(repositories, 0);
    if (this.gitFolders.length === 0 && submodules.length === 0) return null;
    const steps = isAlone ? new GitSteps(this.dir, repositories) : null;
    const reports = new GitReports(this.dir, this.gitSettings, steps ? watchGits(this.gitFolders, steps) : undefined, inMounts?.socket);
    const gate = reports.begin();
    // Then no Git would wait for the files of the repositories.
    if (steps && !gate.isGated) {
      steps.finish();
      reports.finish();
      for (const settings of this.gitSettings) settings.remove();
      [this.gitFolders, this.gitSettings] = [[], []];
      return null;
    }
    steps?.begin(reports.stepsLibrary());
    // A new worktree of a submodule needs a folder that only a Git with the library can change if it comes later.
    const needed = steps ? ['logs', ...(steps.canHelp(Bun.which('git')) ? [] : ['worktrees'])] : [];
    const later = gate.isGated && submodules.length > 0
      ? new LaterGitFolders(this.dir, submodules, repositories.length, steps || inMounts ? { needed, isAlone } : null, this.emptyGitFolders, (copy, git) => {
          this.gitFolders.push(copy);
          this.gitSettings.push(copy.settings);
          if (!steps) return;
          const hasWorktrees = needed.includes('worktrees') || git.folders.includes('worktrees');
          steps.add({ real: git.path, top: git.top, hasOthers: !hasWorktrees }, rightsInSubmodule(git, hasWorktrees));
        })
      : undefined;
    if (later) {
      const text = later.toText();
      if (text !== undefined) this.write(IN_SUBMODULES_NAME, text);
      later.begin();
      reports.later = later;
    } else {
      this.emptyGitFolders.removeAtOnce();
      copyAll(submodules.map((git) => ({ real: git.path, never: closedNamesIn(git), top: git.top })), repositories.length);
    }
    this.laterGitFolders = later;
    this.gitReports = reports;
    this.gitSteps = steps ?? undefined;
    return writeGitCommand(this.dir, this.gitFolders, { reports, gate }, gitSettings, openSettings, steps, later, inMounts);
  }

  /** Has the worktrees of the command's repositories looked after as well, where no helper does. */
  watchWorktrees(check: WorktreeCheck): void {
    this.worktrees = check;
    this.write(WORKTREES_NAME, check.toText());
  }

  /** What would lead Git to another repository, and goes when the command has ended. After a crash, the next start does that. */
  takeAwayAtEnd(pointers: readonly string[]): void {
    this.pointers = [...new Set(pointers)];
    if (this.pointers.length > 0) this.write(POINTERS_NAME, JSON.stringify(this.pointers));
  }

  /**
   * Notes the permissions in these folders with worktrees, where a helper lets the command change them. `openWorktrees` gives
   * them back when it has ended, or the next start does if GoodVibes is killed before.
   */
  noteWorktreeRights(folders: readonly string[], rights: FolderRights): void {
    const places = rights.noted().filter(([path]) => folders.some((folder) => path === dirname(folder) || isPathAtOrInside(path, folder)));
    if (places.length > 0) this.write(WORKTREE_RIGHTS_NAME, JSON.stringify(places));
  }

  /**
   * Where Landlock is alone: does for the programs of the command what it can't allow in folders with something closed in them.
   * `gitFolders` are those of its repositories, which `makeGitCommand` looks after, and `gits` those with a `git` that come first
   * on its `PATH`. Null if no program can ask for it.
   */
  helpBesideClosed(homeDir: string, rights: RightsBeside, gitFolders: ReadonlySet<string>, gits: readonly string[]): HelpBeside | null {
    try {
      const begun = BesideClosed.begin(homeDir, this.dir, rights, gitFolders, gits);
      this.besideClosed = begun?.questions;
      return begun?.help ?? null;
    } catch {
      // Such as on a drive that has no pipes.
      return null;
    }
  }

  /** After a command of a GoodVibes that is no longer running. */
  private static giveBackAbandoned(file: string): void {
    try {
      const noted: unknown = JSON.parse(readFileSync(file, 'utf8'));
      for (const entry of Array.isArray(noted) ? noted : []) {
        const [path, mode]: readonly unknown[] = Array.isArray(entry) ? entry : [];
        if (typeof path === 'string' && typeof mode === 'number') giveBackMode(path, mode);
      }
    } catch {
      // It isn't there or not whole, or a folder above is closed.
    }
  }

  /**
   * Notes what is mounted into each folder, puts something there to mount it on, and starts carrying new files over.
   * `protectedPaths` are all paths the command must not write. With `isLeftToHelper`, the helper in the sandbox carries over
   * while the command runs: two of them would get in each other's way. Returns the mounts that are left to make.
   */
  begin(mounts: readonly Mount[], protectedPaths: readonly string[], isLeftToHelper = false): readonly Mount[] {
    const left = this.asLastTime(mounts, protectedPaths) ?? this.arrange(mounts, protectedPaths);
    this.closedAt.clear();
    for (const [path, mode] of this.modes) {
      if ((mode & OWNER) === OWNER) continue;
      setWholeMode(path, mode);
      this.closedAt.set(path, lstatSync(path).ctimeMs);
    }
    running.add(this);
    most.note(running.size);
    this.worktrees?.begin();
    this.isLeftToHelper = isLeftToHelper;
    if (!isLeftToHelper || this.gitSettings.length > 0 || this.worktrees) this.lookOften();
    return left;
  }

  /** The mounts that `arrange` has returned, if it would do the same again. That is so for most commands. */
  private asLastTime(mounts: readonly Mount[], protectedPaths: readonly string[]): readonly Mount[] | undefined {
    const { last } = this;
    if (
      !last || last.mounts.length !== mounts.length || last.protectedPaths.length !== protectedPaths.length
      || !last.mounts.every((one, i) => isSameMount(one, mounts[i])) || !last.protectedPaths.every((path, i) => path === protectedPaths[i])
      || ![...last.isFolder].every(([path, was]) => isFolder(path) === was)
    ) return undefined;
    for (const folder of this.folders) this.carryLinks(folder);
    return last.left;
  }

  /** Notes what is mounted into each folder, and puts something there to mount it on. Returns the mounts that are left to make. */
  private arrange(mounts: readonly Mount[], protectedPaths: readonly string[]): readonly Mount[] {
    this.last = undefined;
    const linked = new Set<Mount>();
    const wanted = new Map(this.folders.map((f) => [this.seenAt.get(f.path) ?? f.target, {
      bound: new Set<string>(),
      covered: new Set<string>(),
      links: new Map<string, string>(),
      points: new Map<string, boolean>(),
    }]));
    // Hundreds of mounts are in a few folders, so what is above each of these is only gone through once.
    const seen = new Set<string>();
    const known = new Map<string, boolean | undefined>();
    const isKnownFolder = (path: string): boolean | undefined => {
      if (!known.has(path)) known.set(path, isFolder(path));
      return known.get(path);
    };
    for (const mount of mounts) {
      const { path, kind, source } = mount;
      const cut = path.lastIndexOf('/');
      const above = path.slice(0, cut);
      const folder = wanted.get(above);
      const name = path.slice(cut + 1);
      if (kind === 'symlink') {
        if (!folder) continue;
        folder.links.set(name, source);
        linked.add(mount);
        continue;
      }
      if (folder) {
        (kind === 'bind-try' ? folder.bound : folder.covered).add(name);
        // Whether it is mounted on a folder or on a file.
        const point = kind === 'tmpfs' ? true : mount.folder ?? isKnownFolder(source);
        if (point !== undefined) folder.points.set(name, point);
      }
      for (let below = above; below !== '' && !seen.has(below); below = below.slice(0, below.lastIndexOf('/'))) {
        seen.add(below);
        const next = below.lastIndexOf('/');
        wanted.get(below.slice(0, next))?.covered.add(below.slice(next + 1));
      }
    }
    // What is protected in each folder, by its path there. There are many of those, so it goes up from each of them.
    const protectedIn = new Map(this.folders.flatMap((f) => [this.seenAt.get(f.path) ?? f.target, f.target].map((base) => [base, new Set<string>()])));
    const listsFor = remembered((above): readonly (readonly [begin: number, list: Set<string>])[] => {
      const list = protectedIn.get(above);
      const others = above === '' ? [] : listsFor(above.slice(0, above.lastIndexOf('/')));
      return list ? [[above.length + 1, list], ...others] : others;
    });
    for (const path of protectedPaths) for (const [begin, list] of listsFor(path.slice(0, path.lastIndexOf('/')))) list.add(path.slice(begin));
    const before = this.folders;
    this.folders = before.map((f) => {
      const seenAt = this.seenAt.get(f.path) ?? f.target;
      const { bound = new Set<string>(), covered = new Set<string>(), links = new Map<string, string>() } = wanted.get(seenAt) ?? {};
      const hidden = [...new Set([...protectedIn.get(seenAt) ?? [], ...protectedIn.get(f.target) ?? []])]
        .filter((path) => !covered.has(firstPart(path)) && !bound.has(firstPart(path)));
      return { ...f, covered: [...covered], links: Object.fromEntries(links), hidden };
    });
    this.folders.forEach((folder, i) => {
      this.prepare(folder, wanted.get(this.seenAt.get(folder.path) ?? folder.target)?.points ?? new Map(), before[i]?.links ?? {});
    });
    // Written before the command starts, so that a crash leaves nothing whose place isn't known. While mount points are made there is
    // no list: a crash can leave one that doesn't have its time yet.
    this.write(LIST_NAME, JSON.stringify(this.folders.map((folder) => ({ ...folder, path: nameOf(folder), held: folder.held?.number }))));
    const left = mounts.filter((mount) => !linked.has(mount));
    this.last = { mounts, protectedPaths, isFolder: known, left };
    return left;
  }

  private lookOften(): void {
    this.timer ??= setInterval(() => this.look(), LOOK_EVERY_MS);
    this.timer.unref();
  }

  /** What the helper has to know about the folders. */
  watched(): readonly WatchedFolder[] {
    return this.folders.map((folder) => ({ ...folder, name: nameOf(folder) })).map(({ path, name, held, target, covered, hidden }) => ({
      seenAt: this.seenAt.get(path) ?? target,
      target,
      standIn: { path: name, changed: this.readAt.get(path) ?? '', held: held && { number: held.number, note: this.noteOf(name) } },
      isInProject: this.inProject.has(path),
      isInGit: this.inGit.has(path),
      never: [...new Set([...covered, ...hidden.map(firstPart), HELPER_NAME])],
    }));
  }

  /** Where it is noted what of a copy to another disk has to go after a crash. Always here, out of reach of the commands. */
  private noteOf(folder: string): string {
    return join(this.dir, `${basename(folder)}.part`);
  }

  /** Writes a file beside the folders, unless it is there from the last command and still right. */
  private write(name: string, text: string): string {
    const path = join(this.dir, name);
    if (this.written.get(name) !== text) writeFileSync(path, text, { mode: 0o600 });
    this.written.set(name, text);
    return path;
  }

  /** Deletes such a file. */
  private forget(name: string): void {
    this.written.delete(name);
    removeIfPossible(join(this.dir, name));
  }

  /** Brings the mount points and links of a folder to what the next command needs. Nothing else is in it. */
  private prepare(folder: StandInFolder, wanted: ReadonlyMap<string, boolean>, links: Readonly<Record<string, string>>): void {
    const points = this.points.get(folder.path) ?? new Map<string, boolean>();
    this.points.set(folder.path, points);
    for (const [name, isFolder] of points) {
      if (wanted.get(name) === isFolder) continue;
      points.delete(name);
      if (isFolder) rmdirSync(join(folder.path, name));
      else unlinkSync(join(folder.path, name));
    }
    const isKept = (name: string): boolean => Object.hasOwn(links, name) && links[name] === folder.links[name];
    for (const name of Object.keys(links)) if (!isKept(name)) unlinkSync(join(folder.path, name));
    for (const [name, isFolder] of wanted) {
      if (points.has(name)) continue;
      if (this.written.has(LIST_NAME)) this.forget(LIST_NAME);
      makeMountPoint(join(folder.path, name), isFolder);
      points.set(name, isFolder);
    }
    for (const [name, to] of Object.entries(folder.links)) if (!isKept(name)) symlinkSync(to, join(folder.path, name));
    this.carryLinks(folder);
  }

  /** What the command does with a link, it does with the real one, unless that is protected. */
  private carryLinks({ path, links, hidden }: StandInFolder): void {
    for (const [name, to] of Object.entries(links)) if (!hidden.includes(name)) this.carried.set(join(path, name), { kind: 'link', to });
  }

  /** Keeps the helper's list beside the folders, until they are used again. */
  keep(list: string): string {
    const path = this.write(KEPT_NAME, list);
    // The helper takes away a mount point it has nothing to mount on, so every other one is out of the command's reach.
    for (const folder of this.folders) this.changedAt.set(folder.path, lstatSync(folder.path).mtimeMs);
    return path;
  }

  /** For a command that goes on when GoodVibes is killed: its folders stay as long as this process runs. */
  keepFor(pid: number): void {
    const name = processName(pid);
    if (name !== null) this.write(USER_NAME, name);
  }

  /** For every command on macOS, where none ends when GoodVibes is killed: the next start finds it by its sandbox and looks after it. */
  noteSandbox(id: string): void {
    this.write(SANDBOX_NAME, id);
  }

  /** Looks after a command that an earlier GoodVibes has started, until nothing of it runs any more. */
  private lookAfter(sandbox: string, found: readonly number[]): void {
    let pids = found;
    running.add(this);
    this.timer = setInterval(() => {
      this.look();
      pids = runningIn(sandbox, pids);
      if (pids.length === 0) finishLeft(this.dir, () => this.finishLate());
    }, LOOK_EVERY_MS);
    this.timer.unref();
  }

  private finishLate(): readonly string[] {
    for (const name of [SANDBOX_NAME, LOOKED_AFTER_NAME]) removeIfPossible(join(this.dir, name));
    return this.finish();
  }

  private newNames(folder: StandInFolder): string[] {
    const known = new Set([...folder.covered, ...folder.hidden]);
    return readdirSync(folder.path).filter((name) => !known.has(name) && !isMountPoint(join(folder.path, name)));
  }

  /** Whether nothing was made, renamed or deleted in the folder since it was prepared: true for nearly every command. */
  private isUntouched(folder: StandInFolder): boolean {
    const before = this.changedAt.get(folder.path);
    return before !== undefined && before === lstatOrNull(folder.path)?.mtimeMs;
  }

  private isOwnLink(key: string): boolean {
    const folder = this.folders.find((f) => join(f.path) === dirname(key));
    return folder !== undefined && Object.hasOwn(folder.links, basename(key));
  }

  /** Brings the real folders up to date with what the command has made, renamed and deleted so far. */
  look(isEnding = false): void {
    this.gitReports?.look();
    for (const settings of this.gitSettings) settings.look();
    // At the end, `finish` looks at all of them.
    if (!isEnding) this.worktrees?.look();
    if (this.isLeftToHelper) return;
    for (const folder of this.folders) {
      try {
        if (this.isUntouched(folder)) continue;
        const now = Date.now();
        const { mtimeMs } = statSync(folder.path);
        const prefix = `${join(folder.path)}/`;
        const mine = [...this.carried.keys()].filter((key) => key.startsWith(prefix));
        const last = this.lastLook.get(folder.path);
        if (last && last.mtimeMs === mtimeMs && last.at - mtimeMs > 50 && mine.every((key) => this.isOwnLink(key))) continue;
        this.lastLook.set(folder.path, { mtimeMs, at: now });
        const names = this.newNames(folder);
        if (mine.length === 0 && names.length === 0) continue;
        const present = new Set(names);
        withRealFolder(folder.target, (real) => {
          for (const key of mine) {
            const name = key.slice(prefix.length);
            if (!present.has(name)) this.takeBack(key, join(real, name));
          }
          for (const name of names) this.carryOver(folder, name, real);
        });
      } catch {
        // A folder that can't be read now is looked at again, at the latest when the command ends.
      }
    }
  }

  private carryOver(folder: StandInFolder, name: string, real: string): void {
    const from = join(folder.path, name);
    const target = join(real, name);
    const st = lstatOrNull(from);
    if (!st) return;
    let before = this.carried.get(from);
    if (
      before
      && (before.kind === 'file' ? !st.isFile()
        : before.kind === 'folder' ? !st.isDirectory()
        : linkTargetOrNull(from) !== before.to)
    ) {
      // Another kind of entry now stands under the same name.
      this.takeBack(from, target);
      before = undefined;
    }
    const there = lstatOrNull(target);
    try {
      if (st.isFile()) {
        const id = fileId(st);
        if (before?.kind === 'file' && before.id === id) {
          if (!there) {
            // Deleted or moved away by somebody else while the command runs.
            unlinkSync(from);
            this.carried.delete(from);
          } else if (there.isFile() && fileId(there) !== id) {
            // Saved anew by somebody else: the command goes on with that version.
            const fresh = join(folder.path, freeNameBeside(folder.path, `.${name}`));
            linkSync(target, fresh);
            renameSync(fresh, from);
            this.carried.set(from, { kind: 'file', id: fileId(there) });
          }
          return;
        }
        if (!there) {
          linkSync(from, target);
          this.carried.set(from, { kind: 'file', id });
        } else if (before?.kind === 'file' && there.isFile() && fileId(there) === before.id) {
          const fresh = join(real, freeNameBeside(real, `.${name}`));
          linkSync(from, fresh);
          renameSync(fresh, target);
          this.carried.set(from, { kind: 'file', id });
        }
        return;
      }
      if (there) return;
      if (before?.kind === 'link') {
        // Deleted by somebody else while the command runs.
        unlinkSync(from);
        this.carried.delete(from);
        return;
      }
      if (st.isDirectory()) {
        if (folder.hidden.some((h) => h.startsWith(`${name}/`))) return;
        const to = join(nameOf(folder), name);
        symlinkSync(to, target);
        this.carried.set(from, { kind: 'folder', to });
      } else if (st.isSymbolicLink()) {
        const to = readlinkSync(from);
        symlinkSync(to, target);
        this.carried.set(from, { kind: 'link', to });
      }
    } catch {
      // Not possible while the command runs (another disk, for example). It is moved when the command ends.
    }
  }

  /** The command has deleted or renamed something it had made: so is its other name in the real folder. */
  private takeBack(from: string, target: string): void {
    const before = this.carried.get(from);
    this.carried.delete(from);
    const there = lstatOrNull(target);
    if (!before || !there) return;
    const same =
      before.kind === 'file' ? there.isFile() && fileId(there) === before.id
      : linkTargetOrNull(target) === before.to;
    if (same) unlinkSync(target);
  }

  /**
   * Carries everything over for good. Call it once the command has ended; a second call does nothing.
   * Returns what the person or the model should know, such as a name that was taken twice.
   */
  finish(): readonly string[] {
    return doAtOnce(this.finishInSteps());
  }

  /** The same as work in steps: what goes to another disk can be large. */
  *finishInSteps(): Steps<readonly string[]> {
    for (const folder of this.gitFolders) yield* folder.waitForLocks();
    for (const name of [WORKTREE_RIGHTS_NAME, SANDBOX_NAME]) if (this.written.has(name)) this.forget(name);
    this.questions?.finish();
    this.questions = undefined;
    for (const [trees, rights] of this.rightsLater) openWorktrees([trees], rights);
    this.rightsLater.clear();
    clearInterval(this.timer);
    this.timer = undefined;
    this.isLeftToHelper = false;
    const opened = this.openAgain();
    if (this.key === null || this.written.has(USER_NAME)) this.forget(USER_NAME);
    if (running.delete(this)) this.look(true);
    // The worktrees first: a command that has closed a Git folder has closed it to the others as well.
    const finishAll = (all: readonly ({ readonly finish: () => Iterable<string> } | undefined)[]): readonly string[] => all.flatMap((each) => {
      try {
        return [...(each?.finish() ?? [])];
      } catch (err) {
        return [`Not all that this command has done with Git could be saved (${messageOf(err)}).`];
      }
    });
    this.besideClosed?.finish(() => this.remove());
    // It can be in a folder of the command's own as well, from where it would come back.
    const pointers = this.pointers.map((pointer) => ({
      finish: () => new Set([...this.folders.filter(({ target }) => target === dirname(pointer)).map(({ path }) => join(path, basename(pointer))), pointer].flatMap((path) => withoutPointer(path, pointer))),
    }));
    const notes: string[] = [...opened.notes, ...finishAll([...pointers, this.worktrees, this.gitReports, this.gitSteps])];
    if (this.pointers.length > 0) this.forget(POINTERS_NAME);
    this.pointers = [];
    // The reports can have been about a submodule that had no second folder yet.
    notes.push(...finishAll([...this.gitFolders, ...this.gitSettings, this.laterGitFolders]));
    this.gitReports = this.gitSteps = undefined;
    if (this.laterGitFolders) this.forget(IN_SUBMODULES_NAME);
    // Something the command has left running can still write to the folder of a repository, so the next one gets another.
    let isAsBefore = this.key !== null && this.gitFolders.length === 0 && !this.laterGitFolders && !this.besideClosed && this.onDisks.size === 0;
    this.isSettling = true;
    if (this.worktrees && !this.endWatch(this.worktrees)) isAsBefore = false;
    this.worktrees = undefined;
    for (const [i, folder] of this.folders.entries()) {
      if (this.isUntouched(folder)) continue;
      this.last = undefined;
      if (!lstatOrNull(folder.path)) {
        isAsBefore = false;
        continue;
      }
      this.removePart(folder);
      removeIfPossible(join(folder.path, HELPER_NAME));
      const kept = new Set([...folder.covered, HELPER_NAME]);
      const isOwnEntry = (name: string): boolean => {
        const path = join(folder.path, name);
        return isMountPoint(path) || (Object.hasOwn(folder.links, name) && linkTargetOrNull(path) === folder.links[name]);
      };
      for (const rel of folder.hidden) {
        if (Object.hasOwn(folder.links, rel) && isOwnEntry(rel)) continue;
        try {
          if (removeProtected(folder.path, rel)) notes.push(`${join(folder.target, rel)} is protected and was not saved.`);
        } catch (err) {
          const name = firstPart(rel);
          kept.add(name);
          notes.push(`${join(folder.target, name)} was not saved: ${join(folder.target, rel)} is protected, and what was made there could not be deleted (${messageOf(err)}). It is kept in ${join(nameOf(folder), name)}.`);
        }
      }
      if (this.key === null) this.clearMountPoints(folder);
      const names = namesIn(folder.path).filter((name) => !kept.has(name) && !isOwnEntry(name));
      if (names.length > 0) {
        const noted = this.noteOf(nameOf(folder));
        const note = (part?: string): void => {
          if (part === undefined) removeIfPossible(noted);
          else writeFileSync(noted, part, { mode: 0o600 });
        };
        try {
          const checked = realFolder(folder.target);
          yield* workInFolder(folder.target, function* (at) {
            const real = checked(at);
            for (const name of names) {
              try {
                yield* settle({ at: folder.path, name: nameOf(folder) }, { at: real, name: folder.target }, name, notes, note);
              } catch (err) {
                notes.push(`${join(folder.target, name)} could not be written (${messageOf(err)}). It is kept in ${join(nameOf(folder), name)}.`);
              }
              yield;
            }
          });
        } catch (err) {
          notes.push(`${folder.target} could not be written to (${messageOf(err)}). The new files are kept in ${nameOf(folder)}.`);
        }
      }
      this.removeDeadLinks(folder);
      const left = namesIn(folder.path);
      if (!left.every(isOwnEntry)) isAsBefore = false;
      if (!isAsBefore) continue;
      // The helper has taken away and renamed some, along with the real entries.
      const links = Object.fromEntries(Object.entries(folder.links).filter(([name]) => left.includes(name)));
      this.folders[i] = { ...folder, links };
      this.points.set(folder.path, new Map(left.flatMap((name) => (
        Object.hasOwn(links, name) ? [] : [[name, lstatSync(join(folder.path, name)).isDirectory()] as const]
      ))));
    }
    for (const [folder, mode] of opened.given) {
      try {
        if (lstatOrNull(folder)) setMode(folder, mode);
      } catch (err) {
        notes.push(`The permissions of ${folder} could not be changed (${messageOf(err)}).`);
      }
    }
    this.carried.clear();
    this.lastLook.clear();
    this.changedAt.clear();
    this.isSettling = false;
    if (isAsBefore) {
      StandInFolders.removeAtExit();
      unused.push(this);
      if (unused.length > Math.max(LEAST_UNUSED, most.lately)) unused.shift()?.remove();
    } else {
      this.remove();
      const numbers = this.laterGitFolders?.numbers ?? [];
      if (this.key !== null && numbers.length > 0) StandInFolders.makeAhead(this.key, dirname(this.dir), numbers);
    }
    return notes;
  }

  private static removeAtExit(): void {
    if (!removesAtExit) process.once('exit', StandInFolders.removeUnused);
    removesAtExit = true;
  }

  /** Makes the empty folders that the next command for the same places needs. */
  private static makeAhead(key: string, root: string, numbers: readonly number[]): void {
    if (ahead.has(key)) return;
    StandInFolders.removeAtExit();
    const next = new EmptyGitFolders(join(root, `${ownName}-${nextNumber += 1}`));
    ahead.set(key, next);
    const remove = (one: EmptyGitFolders): void => new StandInFolders(one.dir, null, [], one).remove();
    void next.makeAhead(numbers).then(() => {
      const oldest = ahead.size > LEAST_UNUSED ? [...ahead].find(([, one]) => one.isReady) : undefined;
      if (!oldest) return;
      ahead.delete(oldest[0]);
      remove(oldest[1]);
    }, () => {
      ahead.delete(key);
      remove(next);
    });
  }

  /**
   * Opens the folders again that the command has closed to itself. For a folder of the project, that is what the command
   * wanted: returns the permissions it has given those. No other real one has changed, and the notes say so.
   */
  private openAgain(): { readonly given: ReadonlyMap<string, number>; readonly notes: readonly string[] } {
    const given = new Map<string, number>();
    const others: string[] = [];
    try {
      this.rights.use(this.dir, () => accessSync(this.dir, constants.R_OK | constants.X_OK));
      for (const { path, target } of this.folders) {
        const st = lstatOrNull(path);
        if (!st) continue;
        if ((st.mode & OWNER) !== OWNER) openForOwner(path, OWNER);
        const mode = st.mode & 0o7777;
        const before = this.modes.get(path);
        if (before === undefined) continue;
        if (!this.inProject.has(path)) {
          if (mode !== before) others.push(target);
          continue;
        }
        // The command can have opened a closed one and closed it again. The helper has opened the real one with it.
        const closedAt = this.closedAt.get(path);
        if (mode === before && (closedAt === undefined || closedAt === st.ctimeMs)) continue;
        given.set(target, mode);
        // What is new has to get in, also when the folder was closed before.
        if (closedAt !== undefined) openForOwner(target, OWNER);
      }
    } catch {
      // What can't be carried over because of that says so.
    }
    return { given, notes: others.length > 0 ? [`The permissions of ${others.join(', ')} are as they were before: a command can't change them.`] : [] };
  }

  /** Whether everything about the worktrees is right again. If not, that is tried again, at the latest at the next start. */
  private endWatch(check: WorktreeCheck): boolean {
    const file = join(this.dir, WORKTREES_NAME);
    this.written.delete(WORKTREES_NAME);
    if (check.isRight()) return removeIfPossible(file);
    try {
      writeFileSync(file, check.toText(), { mode: 0o600 });
    } catch {
      // The one from the start of the command still says how everything was.
    }
    check.whenRight = () => {
      removeIfPossible(file);
      // At its end, `finish` does that itself.
      if (!this.isSettling) this.remove();
    };
    return false;
  }

  /** Takes away links to folders the command has made and moved or deleted again, if it was stopped at that moment. */
  private removeDeadLinks(folder: StandInFolder): void {
    if (!lstatOrNull(folder.target)) return;
    try {
      withRealFolder(folder.target, (real) => {
        for (const entry of readdirSync(real, { withFileTypes: true })) {
          const to = entry.isSymbolicLink() ? linkTargetOrNull(join(real, entry.name)) : null;
          if (to !== null && dirname(to) === nameOf(folder) && !lstatOrNull(join(folder.path, basename(to)))) unlinkSync(join(real, entry.name));
        }
      });
    } catch {
      // The folder can't be read now.
    }
  }

  /**
   * Where the folder lies on another disk, the helper copies what the command moves out of it, and GoodVibes what is left in it when
   * the command has ended. Takes away what a crash left of such a copy.
   */
  private removePart(folder: StandInFolder): void {
    const note = this.noteOf(nameOf(folder));
    try {
      const part = readFileSync(note, 'utf8');
      if ((/^\..*\.from-command$/.test(basename(part)) || hasUnfinishedName(part)) && lstatOrNull(part)) {
        withRealFolder(dirname(part), (real) => removeAllSync(join(real, basename(part))));
      }
      unlinkSync(note);
    } catch {
      // There is none.
    }
  }

  /** Removes the folders, except for what could not be carried over: the next start tries that again. */
  private remove(): void {
    const kept = new Set(this.gitFolders.flatMap((copy) => (copy.isSaved ? [] : [copy.settings])));
    for (const settings of this.gitSettings) if (!kept.has(settings)) settings.remove();
    // What the command has left running still asks there. Once that has ended, the rest is removed.
    const isAsked = this.besideClosed?.isOver === false;
    for (const name of [GIT_COMMAND_FOLDER, PROGRAMS, STEPS, SETTINGS_PLACES, ...(isAsked ? [] : [BESIDE])]) removeIfPossible(join(this.dir, name));
    HelperQuestions.remove(this.dir);
    for (const folder of this.folders) {
      this.clearMountPoints(folder);
      this.found.get(folder.path)?.();
      if (folder.held) continue;
      try {
        rmdirSync(folder.path);
      } catch {
        // Something is still in it.
      }
    }
    for (const folders of this.onDisks.values()) folders.close();
    this.onDisks.clear();
    this.found.clear();
    // Their paths lead to anything from now on.
    this.folders = this.folders.filter(({ held }) => !held);
    this.placesOnDisks = this.placesOnDisks.filter((place) => !FoldersOnDisk.removeEmpty(place, basename(this.dir)));
    if (this.placesOnDisks.length === 0) removeIfPossible(join(this.dir, ON_DISKS_NAME));
    const store = join(this.dir, STORE);
    const slow = [
      ...(!isAsked && lstatOrNull(store) ? [rm(store, { recursive: true, force: true })] : []),
      ...(this.emptyGitFolders.isEmpty ? [] : [this.emptyGitFolders.remove()]),
    ];
    if (slow.length === 0) return this.removeItself();
    // There is much of that, for which nobody has to wait.
    StandInFolders.removeAtExit();
    leaving.add(this);
    void Promise.allSettled(slow).then(() => {
      leaving.delete(this);
      this.removeItself();
    });
  }

  private removeItself(): void {
    if (namesIn(this.dir).some((name) => name !== LIST_NAME && name !== KEPT_NAME)) return;
    try {
      rmSync(join(this.dir, KEPT_NAME), { force: true });
      rmSync(join(this.dir, LIST_NAME), { force: true });
      rmdirSync(this.dir);
    } catch {
      // Left for the next start.
    }
  }

  /** Removes the empty folders that wait for the next command. */
  static removeUnused(): void {
    for (const folders of unused.splice(0)) folders.remove();
    for (const one of ahead.values()) leaving.add(new StandInFolders(one.dir, null, [], one));
    ahead.clear();
    for (const folders of leaving) {
      folders.emptyGitFolders.removeAtOnce();
      folders.removeItself();
    }
  }

  /** Removes the empty mount points and the copied links. What is no longer empty or the same is the command's. */
  private clearMountPoints(folder: StandInFolder): void {
    const known = new Set([...folder.bound, ...folder.covered]);
    for (const name of namesIn(folder.path)) {
      const path = join(folder.path, name);
      if (!lstatOrNull(path)?.isSymbolicLink() && (known.has(name) || isMountPoint(path))) removeEmpty(path);
    }
    for (const [name, to] of Object.entries(folder.links)) {
      const path = join(folder.path, name);
      if (linkTargetOrNull(path) === to) unlinkSync(path);
    }
  }

  /** Carries over what commands of a GoodVibes that is no longer running have left behind. */
  static finishAbandoned(homeDir?: string): void {
    for (const root of listStandInRoots(homeDir)) {
      checkedForAbandoned.add(root);
      const ids = namesIn(root);
      // Many of them have been left by the same one.
      const isStillThere = remembered(isProcessRunning);
      const isRunning = (id: string): boolean => isStillThere(id.split('-', 2).join('-'));
      // First of all: what follows needs Git, and that stops at settings that are only half there.
      for (const id of ids) if (isNoteOfSave(id) && !isRunning(id) && !StandInFolders.finishAbandonedSave(join(root, id))) checkedForAbandoned.delete(root);
      for (const id of ids) {
        if (!/^[^-]+-[^-]/.test(id) || isNoteOfSave(id) || isRunning(id)) continue;
        const dir = join(root, id);
        if (id.includes(MADE)) {
          if (removeMadeFolders(dir)) removeIfPossible(dir);
          continue;
        }
        if (id.endsWith(`-${GATES}`) || id.includes(RULES)) {
          removeIfPossible(dir);
          continue;
        }
        // Then the next command looks again.
        if (isNamedRunning(join(dir, USER_NAME)) || !finishLeft(dir, () => StandInFolders.finishAbandonedIn(dir))) checkedForAbandoned.delete(root);
      }
    }
  }

  /** Returns whether the next command doesn't have to try again. */
  private static finishAbandonedSave(note: string): boolean {
    try {
      finishSave(note);
      return true;
    } catch (err) {
      // The repository is gone, or on a drive that isn't there now. The next start looks again.
      return err instanceof Error && 'code' in err && err.code === 'ENOENT';
    }
  }

  /**
   * Returns what the person should know, or nothing if a Git of the command still works. A command that goes on itself is looked
   * after from now on, by one GoodVibes at a time.
   */
  private static finishAbandonedIn(dir: string): readonly string[] | undefined {
    if ([...running].some((folders) => folders.dir === dir)) return [];
    const [sandbox, lookedAfter] = [textIn(join(dir, SANDBOX_NAME)), join(dir, LOOKED_AFTER_NAME)];
    if (sandbox !== undefined && isNamedRunning(lookedAfter)) return undefined;
    const pids = sandbox === undefined ? [] : runningIn(sandbox);
    if (sandbox !== undefined && pids.length > 0) {
      const left = StandInFolders.leftIn(dir, true);
      if (!left) return undefined;
      writeFileSync(lookedAfter, (ownName ??= processName(process.pid)) ?? '', { mode: 0o600 });
      left.lookAfter(sandbox, pids);
      return [];
    }
    StandInFolders.giveBackAbandoned(join(dir, WORKTREE_RIGHTS_NAME));
    WorktreeCheck.openAbandoned(join(dir, WORKTREES_NAME));
    return StandInFolders.leftIn(dir, false)?.finishLate();
  }

  private static leftIn(dir: string, goesOn: boolean): StandInFolders | undefined {
    const gitSettings = [...GitSettingsCopy.leftIn(dir)];
    const gitFolders = GitFolderCopy.leftIn(dir, gitSettings);
    if (!gitFolders) return undefined;
    const placesOnDisks = pathsIn(join(dir, ON_DISKS_NAME));
    let folders: StandInFolder[] = [];
    let list: string | undefined;
    try {
      list = lstatOrNull(join(dir, LIST_NAME)) ? readFileSync(join(dir, LIST_NAME), 'utf8') : '';
      folders = readFolderList(list, dir);
    } catch {
      // Without a whole list, the command never started, so there are only mount points and links in the folders. One that can't be
      // read doesn't say that.
      for (const name of namesIn(dir)) {
        const path = join(dir, name);
        if (list !== undefined && /^\d+$/.test(name)) for (const one of namesIn(path)) removeEmpty(join(path, one));
        if (lstatOrNull(path)?.isDirectory()) removeEmpty(path);
      }
      for (const place of list === undefined ? [] : placesOnDisks) {
        FoldersOnDisk.removeEmpty(place, basename(dir), (folder) => { for (const one of namesIn(folder)) removeEmpty(join(folder, one)); });
      }
    }
    const closings = new Map<string, () => void>();
    const found = folders.flatMap((folder) => {
      if (!folder.held) return [folder];
      const open = FoldersOnDisk.find(folder.held);
      if (!open) return [];
      closings.set(open.path, open.close);
      return [{ ...folder, path: open.path }];
    });
    for (const folder of found) removeSecondNames(folder);
    const left = new StandInFolders(dir, null, found);
    for (const [path, close] of closings) left.found.set(path, close);
    left.placesOnDisks = placesOnDisks;
    left.worktrees = WorktreeCheck.abandoned(join(dir, WORKTREES_NAME), goesOn);
    if (!left.worktrees) removeIfPossible(join(dir, WORKTREES_NAME));
    removeIfPossible(join(dir, WORKTREE_RIGHTS_NAME));
    left.pointers = pointersIn(join(dir, POINTERS_NAME));
    if (left.pointers.length === 0) removeIfPossible(join(dir, POINTERS_NAME));
    left.laterGitFolders = LaterGitFolders.abandoned(join(dir, IN_SUBMODULES_NAME));
    if (!left.laterGitFolders) removeIfPossible(join(dir, IN_SUBMODULES_NAME));
    left.gitSettings = gitSettings;
    left.gitFolders = [...gitFolders];
    left.gitReports = new GitReports(dir, left.gitSettings);
    return left;
  }
}

/** Paths that were noted for after a crash. A command can't write there, but a crash can leave half of it. */
function pathsIn(file: string): readonly string[] {
  try {
    const noted: unknown = JSON.parse(readFileSync(file, 'utf8'));
    return Array.isArray(noted) ? noted.filter((path): path is string => typeof path === 'string') : [];
  } catch {
    return [];
  }
}

/** Only what `takeAwayAtEnd` can have noted. */
const pointersIn = (file: string): readonly string[] => pathsIn(file).filter((path) => basename(path) === 'commondir');

function textIn(file: string): string | undefined {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
}

const isNamedRunning = (file: string): boolean => isProcessRunning(textIn(file) ?? '');

/** Finishes what a command of an earlier GoodVibes has left in `dir`, and says what the person should know. Whether that is done. */
function finishLeft(dir: string, finish: () => readonly string[] | undefined): boolean {
  try {
    const notes = finish();
    for (const note of notes ?? []) console.warn(`[goodvibes:sandbox] ${note}`);
    return notes !== undefined;
  } catch (err) {
    // No reason for the next command not to start.
    console.warn(`[goodvibes:sandbox] What an earlier command has left in ${dir} could not all be saved (${messageOf(err)}).`);
    return true;
  }
}

function readFolderList(text: string, dir: string): StandInFolder[] {
  const parsed: unknown = JSON.parse(text);
  if (!Array.isArray(parsed)) throw new Error('not a list of folders');
  const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((s): s is string => typeof s === 'string') : []);
  return parsed.flatMap((entry: unknown) => {
    if (typeof entry !== 'object' || entry === null || !('path' in entry) || !('target' in entry)) return [];
    const { path, target } = entry;
    if (typeof path !== 'string' || typeof target !== 'string') return [];
    const held = 'held' in entry && typeof entry.held === 'string' ? { name: path, number: entry.held } : undefined;
    if (!held && dirname(path) !== dir) return [];
    const links: Record<string, string> = {};
    if ('links' in entry && typeof entry.links === 'object' && entry.links !== null) {
      for (const [name, to] of Object.entries(entry.links)) if (typeof to === 'string') links[name] = to;
    }
    return [{
      path,
      held,
      target,
      bound: strings('bound' in entry ? entry.bound : undefined),
      covered: strings('covered' in entry ? entry.covered : undefined),
      links,
      hidden: strings('hidden' in entry ? entry.hidden : undefined),
    }];
  });
}

let nextNumber = 0;
let ownName: string | null | undefined;
const running = new Set<StandInFolders>();
/** Folders of ended commands with nothing but mount points in them, for the next command that needs the same ones. */
const unused: StandInFolders[] = [];
/** So many of them stay in any case, for the projects somebody works in by turns. */
const LEAST_UNUSED = 4;
const most = new MostAtOnce();
/** What is ready for the next command with the same places where the last one can't leave its own (see `EmptyGitFolders`). */
const ahead = new Map<string, EmptyGitFolders>();
/** Those that are being removed at this moment. */
const leaving = new Set<StandInFolders>();
let removesAtExit = false;
const checkedForAbandoned = new Set<string>();

/** Brings the real folders up to date now, for a command or tool that is about to look at them. */
export function carryOverNewFiles(): void {
  for (const folders of running) folders.look();
}

/** Where a link in a real folder leads to when it stands for a folder a running command has made, or null. */
export function newFolderBehindLink(path: string): string | null {
  const target = linkTargetOrNull(path);
  return target !== null && isStandInContentPath(target) && basename(target) === basename(path) ? target : null;
}
