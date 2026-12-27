import { closeSync, constants, fchmodSync, fstatSync, lstatSync, readdirSync, readFileSync, realpathSync, type Stats } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { shortTitle } from '@goodvibes/contracts';
import { freeMemory } from './free-memory.ts';
import { readStart } from './fs-safety.ts';
import { MEMORY_SHARE } from './git-settings.ts';
import { openFolder, openInPlace, writeAllSync, type HeldFolder } from './held-folder.ts';
import { KeptWorktree } from './kept-worktree.ts';
import { isInOneOf, isPathAtOrInside, isStandInContentPath } from './paths.ts';
import { FolderRights, giveBackMode, isRefused, openForOwner, OWNER, setMode } from './rights.ts';
import { hasChanged, submoduleNow, worktreesOf, type GitFolder, type Submodule, type SubmoduleThen } from './worktree-git.ts';

/**
 * The worktrees of a repository, where nobody can decide for each call of a command what it may do with them: on macOS, on
 * Linux before 5.9, and with Landlock alone. (Elsewhere the helpers do, see `tree-answers.ts`.)
 *
 * What can be closed beforehand is: everything of a worktree whose files the command can't change either, and the settings
 * of all others. The rest is open, because `git worktree add`, `move`, `remove` and `repair` write there. So GoodVibes looks
 * at it while the command runs and when it has ended, and puts right what Git would not have written: `commondir` always
 * says the same, `gitdir` leads to files that lead back here, and `config.worktree` holds nothing the repository doesn't
 * have already. In the Git folder of the repository itself, there is never a `commondir`.
 *
 * A worktree that somebody else makes while the command runs can't be closed any more. When a rebase is begun in it that runs a
 * program, nobody can tell who began it. So it stays as it is, and is told.
 *
 * The rights a command has taken away are given back for that (see `rights.ts`). What can't be put right all the same is
 * said, and tried again before the next command and at the next start of GoodVibes. Until then, no other command takes it
 * for what was there before.
 */
const NAMES = ['commondir', 'gitdir', 'config.worktree'] as const;
type Name = (typeof NAMES)[number];

/** Something that can't be read or is no file, such as a link, with what tells whether it is still the same. */
interface Unread {
  readonly stamp: string;
}
/** What stands in a file, a character for each byte, so that it can be written again as it was. */
type Text = string | Unread;
/** Null is nothing. */
type Texts = Record<Name, Text | null>;
type Found = Record<Name, Text | undefined>;

const isUnread = (text: Text | null | undefined): text is Unread => typeof text === 'object' && text !== null;
const plain = (text: Text | null | undefined): string | null => (typeof text === 'string' ? text : null);
const isSame = (now: Text | null | undefined, before: Text | null | undefined): boolean =>
  (isUnread(now) && isUnread(before) ? now.stamp === before.stamp : (now ?? null) === (before ?? null));
const bytesOf = (text: string): Buffer => Buffer.from(text, 'latin1');

/** Where a command can write, in real paths. Kept for what comes while it runs. */
export interface Reach {
  readonly open: readonly string[];
  readonly closed: readonly string[];
  /** Folders of the person that are open as well, and what is closed in those. */
  readonly around: readonly string[];
  readonly closedAround: readonly string[];
}

function mayWriteTo({ open, closed, around, closedAround }: Reach): (path: string) => boolean {
  const never = new Set(closed);
  const isIn = (path: string, folders: readonly string[]): boolean => folders.some((folder) => isPathAtOrInside(path, folder));
  return (path) => !isInOneOf(path, never) && (isIn(path, open) || (isIn(path, around) && !isIn(path, closedAround)));
}

/** By this folder in the one of a worktree, Git takes a rebase for begun. */
const REBASE = 'rebase-merge';
/** In there: the steps that are left, and those that are done. */
const STEPS = ['git-rebase-todo', 'done'] as const;

/** One that was begun in a worktree which somebody else has made while the command ran. */
interface Rebase {
  readonly at: string;
  /** The folder with the files of the worktree. */
  readonly top: string;
  /** What Git runs for it, as far as that can be read. */
  readonly commands: readonly string[];
}

/** The commands among the steps of a rebase, as they stand in its files. No other step runs a program. */
const commandsIn = (steps: string): readonly string[] => Array.from(steps.matchAll(/(?:^|\n)[ \t]*(?:exec|x)[ \t]+([^\n]+)/g), ([, command = '']) => command);

/** One of them to be read by a person. With Landlock alone, `git-command.ts` puts something of its own before each. */
function commandToRead(inFile: string): string {
  const command = bytesOf(inFile).toString();
  const [own = '', path = ''] = /^\[ ! -f '([^']+)' \] \|\| \. '\1'; /.exec(command) ?? [];
  return shortTitle(command.slice(isStandInContentPath(path) ? own.length : 0).replace(/\p{Cc}/gu, ' ').trim(), 200);
}

/** What else Git can't do without in the folder of a worktree. */
const ALSO_NEEDED = ['HEAD', 'index'] as const;
const READ_AND_WRITE = 0o600;

/** Notes the permissions of the folder of a worktree and of what Git needs in there. */
function noteWorktree(rights: FolderRights, folder: string): void {
  rights.note(folder);
  for (const name of [...NAMES, ...ALSO_NEEDED]) rights.noteFile(join(folder, name));
}

const COMMON = '../..\n';
/** What Git writes there is a path, or settings it has from elsewhere. So a command makes nothing longer than those and this. */
const MORE_BYTES = 1024 * 1024;

export interface KnownWorktree {
  /** Its folder in `worktrees`. */
  readonly folder: string;
  readonly texts: Readonly<Texts>;
  /** The `.git` of its files, if that leads back to the folder. */
  readonly pointer: string | null;
  /** Whether it is the one the command works in. */
  readonly isOwn: boolean;
  /** Whether it has files, and the command can't change them: the one of another session, for example. */
  readonly isOfAnother: boolean;
  /** The number of the folder: under another name it is still the same. */
  readonly number: string;
  /** Only for a folder that could not be read: when it was last changed. */
  readonly closedSince?: number | undefined;
}

/** What the worktrees of some repositories were like when a command started. */
export interface Worktrees {
  /** The folder `worktrees` of each repository. */
  readonly folders: readonly string[];
  readonly all: readonly KnownWorktree[];
  /** For the Git folder of each repository: the settings for its own files alone, if there are any. */
  readonly shared: ReadonlyMap<string, Text | null>;
  readonly rights: FolderRights;
  /** Submodules without worktrees. A repository can have thousands, so only those that something changes in are looked at. */
  readonly submodules: readonly SubmoduleThen[];
  readonly reach: Reach;
}

/** What the sandbox itself keeps as it is: all of a worktree, only its settings, or nothing. */
const CLOSED_PARTS = ['all', 'settings', 'nothing'] as const;
export type ClosedPart = (typeof CLOSED_PARTS)[number];

const orNull = <T>(ask: () => T): T | null => {
  try {
    return ask();
  } catch {
    return null;
  }
};

/** What is at a place, if anything is. That a folder on the way is closed is an error: it doesn't mean that nothing is there. */
const lookAtPlace = (path: string) => {
  try {
    return lstatSync(path, { throwIfNoEntry: false });
  } catch (err) {
    if (isRefused(err)) throw err;
    return undefined;
  }
};

/**
 * It is another one, or changed, if any of this is. For something of another user, the last time doesn't count: it changes
 * with a new name as well, and only the owner could set back when the content was changed.
 */
const stampFrom = (st: Stats): string => [st.ino, st.size, st.mtimeMs, st.uid === process.getuid?.() ? st.ctimeMs : 'theirs'].join(':');

/**
 * The command decides what stands there, so nothing but a file is read, no link followed, and no more read than there was
 * when it was opened. Undefined if there is nothing.
 */
function textOf(path: string, longest = MORE_BYTES): Text | undefined {
  const there = lookAtPlace(path);
  if (!there) return undefined;
  const unread: Unread = { stamp: stampFrom(there) };
  if (!there.isFile()) return unread;
  let fd: number;
  try {
    fd = openInPlace(path);
  } catch (err) {
    return err instanceof Error && 'code' in err && err.code === 'ENOENT' ? undefined : unread;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > longest || (st.size > MORE_BYTES && st.size > freeMemory() / MEMORY_SHARE)) return unread;
    return readStart(fd, st.size).toString('latin1');
  } catch {
    return unread;
  } finally {
    closeSync(fd);
  }
}

const textsIn = (folder: string, longest: number): Found => ({
  commondir: textOf(join(folder, 'commondir'), longest),
  gitdir: textOf(join(folder, 'gitdir'), longest),
  'config.worktree': textOf(join(folder, 'config.worktree'), longest),
});

/** The number of a folder with the time it was made, as a deleted one gives its number to the next. Nothing if there is none. */
const numberOf = (path: string): string => {
  const st = lookAtPlace(path);
  return st?.isDirectory() ? `${st.dev}:${st.ino}:${st.birthtimeMs}` : '';
};
const stampOf = (path: string): string => {
  const st = lookAtPlace(path);
  return st ? stampFrom(st) : '';
};
const stampsIn = (folder: string): string => NAMES.map((name) => stampOf(join(folder, name))).join();
const changeOf = (path: string): number => orNull(() => lstatSync(path).ctimeMs) ?? 0;
/** The same for the next start: the number of a disk can change with it. */
const birthOf = (path: string): string => orNull(() => {
  const st = lstatSync(path);
  return `${st.ino}:${st.birthtimeMs}`;
}) ?? '';

/** Where the `.git` of the files is, as the folder of a worktree says. */
const pointerIn = (folder: string, text: Text | null | undefined): string | null => {
  const [, path] = /^([^\n]*\/\.git)\n?$/.exec(plain(text) ?? '') ?? [];
  return path === undefined ? null : orNull(() => join(realpathSync(dirname(resolve(folder, bytesOf(path).toString()))), '.git'));
};

/** The folder that such a `.git` leads to. */
const ledTo = (pointer: string): string | null => orNull(() => {
  const [, path] = /^gitdir: ([^\n]+)\n?$/.exec(plain(textOf(pointer)) ?? '') ?? [];
  return path === undefined ? null : realpathSync(resolve(dirname(pointer), bytesOf(path).toString()));
});

/** Whether it leads there, or can't be read any more. That it is gone, as after `git worktree move`, is something else. */
const stillLeadsTo = (pointer: string, folder: string): boolean => {
  try {
    return ledTo(pointer) === folder || (lookAtPlace(pointer)?.isFile() === true && isUnread(textOf(pointer)));
  } catch {
    return true;
  }
};

interface Setting {
  readonly section: string;
  readonly line: string;
}

/** The lines of a settings file with the section each one stands in. A section starts itself. */
function settingsIn(text: string): readonly (Setting & { readonly text: string })[] {
  let section = '';
  return text.split(/(?<=\n)/).map((whole) => {
    const line = whole.trim();
    if (line.startsWith('[')) section = line;
    return { section, line, text: whole };
  });
}

const keyOf = ({ section, line }: Setting): string => `${section}\n${line}`;
const setsAnything = (text: string): boolean => /^\s*[^\s[]/m.test(text);

/** What of the settings of a worktree stays: what is known, and what Git notes when only some of the files are to be there. */
function settingsToKeep(text: string, known: ReadonlySet<string>, isNew: boolean): string {
  let isLeftOut = false;
  let kept = '';
  for (const setting of settingsIn(text)) {
    const { section, line } = setting;
    const isPlain = /^\[(?:core|index)\]$/i.test(section);
    const isStart = line === section;
    const isSaved = line === '' || known.has(keyOf(setting)) || (isPlain && (isStart || /^sparse(?:checkout(?:cone)?)?\s*=\s*(?:true|false)$/i.test(line)));
    if (isStart) isLeftOut = !isSaved;
    // Where another worktree has its files is no setting for this one. Git leaves that out as well.
    const isOfAnother = isNew && /^\[core\]/i.test(section) && /^(?:\[core\]\s*)?(?:bare|worktree)\s*(?:=|$)/i.test(line);
    if (isSaved && !isLeftOut && !isOfAnother && !line.endsWith('\\')) kept += setting.text;
  }
  return kept;
}

/** What has to stand in a file instead of what does. Without a text, it is to be gone. */
interface Correction {
  readonly name: Name;
  readonly text: string | null;
  readonly isTold: boolean;
}

/** The command can put a link in the place of a folder at any time, so it is changed as it was opened. */
export function changeIn(path: string, change: (folder: HeldFolder) => void): void {
  const folder = openFolder(path);
  try {
    change(folder);
  } finally {
    folder.close();
  }
}

function writeNew(folder: HeldFolder, name: string, text: string, mode: number | undefined): void {
  const fd = folder.open(name, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o666);
  try {
    writeAllSync(fd, bytesOf(text));
    if (mode !== undefined) fchmodSync(fd, mode);
  } finally {
    closeSync(fd);
  }
}

/** Puts a file there with this text, and the permissions it had, if it isn't new. Without a text, there is none any more. */
const put = (path: string, text: string | null, mode?: number): void => changeIn(dirname(path), (folder) => {
  const name = basename(path);
  const next = `${name}.goodvibes`;
  folder.removeNow(next);
  if (text === null) return folder.removeNow(name);
  try {
    writeNew(folder, next, text, mode);
  } catch (err) {
    // The disk is full, for example. What is wrong goes all the same, and perhaps there is room then.
    folder.removeNow(next);
    folder.removeNow(name);
    try {
      writeNew(folder, name, text, mode);
    } catch {
      folder.removeNow(name);
      throw err;
    }
    return;
  }
  if (lookAtPlace(path)?.isDirectory()) folder.removeNow(name);
  folder.rename(next, name);
});

/** What stays the same for GoodVibes and its next start: `worktrees.json`. */
interface Noted {
  /** With those of the submodules that nothing has changed in, which are the last ones. */
  readonly folders: readonly string[];
  readonly unchanged: number;
  readonly worktrees: readonly (Pick<KnownWorktree, 'folder' | 'texts' | 'pointer' | 'isOfAnother' | 'number'> & { readonly birth: string; readonly closed: ClosedPart })[];
  /** Those of the repositories that had settings for their own files. */
  readonly shared: readonly (readonly [repository: string, text: Text])[];
  readonly modes: readonly (readonly [path: string, mode: number])[];
  readonly since: number;
  readonly reach: Reach;
  /** Null as long as the command runs. */
  readonly leftWrong: readonly string[] | null;
}

export class WorktreeCheck {
  /** Those of the commands that run, and of others after which something could not be put right yet. */
  private static readonly open = new Set<WorktreeCheck>();

  private readonly known = new Map<string, KnownWorktree>();
  /** What stood in each `config.worktree` when the command started, and its lines once they are needed. */
  private readonly settingsBefore: readonly string[];
  private linesBefore: ReadonlySet<string> | undefined;
  /** A longer file can't be right. */
  private readonly longest: number;
  /** What the three files of each folder were when they were last found right. */
  private readonly seen = new Map<string, string>();
  private readonly notes = new Set<string>();
  /** What could not be put right the last time. */
  private readonly failed = new Map<string, unknown>();
  /**
   * Once the command has ended: the folders that could not be put right. In all others, the person may have changed the
   * settings since.
   */
  private leftWrong: ReadonlySet<string> | undefined;
  /** Whether GoodVibes has ended since. Nobody knows then when the command did, or who has changed the settings. */
  private isLate = false;
  /** What to do once everything is right, if that isn't when the command ends. */
  whenRight: (() => void) | undefined;

  /** What stays of those the command can't change, where the sandbox can't keep it from deleting anything there. */
  private readonly kept = new Map<string, KeptWorktree>();
  /** The repositories that are looked at, as in `Worktrees`, and the submodules in which nothing has changed yet. */
  private readonly folders: string[];
  private readonly shared: Map<string, Text | null>;
  private readonly submodules: Set<SubmoduleThen>;
  private readonly mayWrite: (path: string) => boolean;
  /**
   * For worktrees that were made while the command ran, by the number of their folder: where the files are, or null if the command
   * can change those. Once a place is known it stays, as the command can change what says it.
   */
  private readonly newOnes = new Map<string, string | null>();
  /** The rebases that were begun in those and run something, and what the files with the steps were when they were last read. */
  private readonly rebases = new Map<string, Rebase>();
  private readonly stepsSeen = new Map<string, string>();

  /** `closed` says what the sandbox itself keeps of a worktree that was there when the command started. `mayDelete`: see `KeptWorktree`. */
  constructor(private readonly worktrees: Worktrees, private readonly closed: (worktree: KnownWorktree) => ClosedPart, mayDelete = false) {
    [this.folders, this.shared, this.submodules] = [[...worktrees.folders], new Map(worktrees.shared), new Set(worktrees.submodules)];
    this.mayWrite = mayWriteTo(worktrees.reach);
    for (const worktree of worktrees.all) {
      this.known.set(worktree.folder, worktree);
      if (mayDelete && worktree.isOfAnother && worktree.pointer) this.kept.set(worktree.folder, KeptWorktree.open(worktree.folder, worktree.pointer));
    }
    this.settingsBefore = [...worktrees.shared.values(), ...worktrees.all.map(({ texts }) => texts['config.worktree'])].flatMap((text) => plain(text) ?? []);
    this.longest = MORE_BYTES + this.settingsBefore.reduce((most, text) => Math.max(most, text.length), 0);
  }

  private get settings(): ReadonlySet<string> {
    this.linesBefore ??= new Set(this.settingsBefore.flatMap(settingsIn).filter(({ line }) => line !== '').map(keyOf));
    return this.linesBefore;
  }

  begin(): void {
    WorktreeCheck.open.add(this);
  }

  /** Looks from now on at those of the submodules in which something has changed. */
  private findChanged(): void {
    for (const git of this.submodules) {
      if (!hasChanged(git)) continue;
      this.submodules.delete(git);
      this.folders.push(worktreesOf(git));
      this.shared.set(git.path, null);
    }
  }

  /** The worktrees of these repositories. `own` are the ones the command works in, and `reach` says what else it can change. */
  static worktreesIn(repositories: readonly GitFolder[], submodules: readonly Submodule[], own: ReadonlySet<string>, reach: Reach): Worktrees {
    const mayWrite = mayWriteTo(reach);
    const isWithout = ({ folders, files, mode }: Submodule): boolean => !folders.includes('worktrees') && !files.includes('config.worktree') && (mode & OWNER) === OWNER;
    const folders = [...repositories, ...submodules.filter((git) => !isWithout(git))].map(worktreesOf);
    const isHere = new Set(WorktreeCheck.open.size === 0 ? [] : [...repositories, ...submodules].map(({ path }) => path));
    const others = [...WorktreeCheck.open].filter((check) => check.folders.some((folder) => isHere.has(dirname(folder))) || [...check.submodules].some(({ path }) => isHere.has(path)));
    for (const check of others) {
      // Something may have been in the way after the last command that no longer is.
      if (check.leftWrong) check.finish();
      else check.findChanged();
    }
    const rights = new FolderRights(others.map((check) => check.worktrees.rights));
    const without = submodules.filter(isWithout);
    for (const { path, mode } of without) {
      rights.noteAs(path, mode);
      rights.note(dirname(path));
    }
    const all = folders.flatMap((parent) => {
      rights.note(parent);
      return (orNull(() => rights.use(parent, () => readdirSync(parent), true)) ?? []).flatMap((id): readonly KnownWorktree[] => {
        const folder = join(parent, id);
        const number = orNull(() => numberOf(folder));
        if (!number) return [];
        noteWorktree(rights, folder);
        const isOwn = own.has(folder);
        const texts: Texts = { commondir: null, gitdir: null, 'config.worktree': null };
        try {
          rights.use(folder, () => {
            // A command that still runs may just have closed or changed them.
            if (others.length > 0) for (const name of NAMES) rights.giveBackFile(join(folder, name));
            const found = textsIn(folder, Infinity);
            for (const check of others) for (const { name, text } of check.wrongIn(folder, found, true)) found[name] = text ?? undefined;
            for (const name of NAMES) texts[name] = found[name] ?? null;
          }, true);
        } catch {
          return [{ folder, texts, pointer: null, isOwn, isOfAnother: false, number, closedSince: changeOf(folder) }];
        }
        const there = pointerIn(folder, texts.gitdir);
        const pointer = there !== null && ledTo(there) === folder ? there : null;
        const isOfAnother = !isOwn && pointer !== null && !mayWrite(pointer);
        return [{ folder, texts, pointer, isOwn, isOfAnother, number }];
      });
    });
    const shared = new Map(folders.map(dirname).map((repository) => {
      const text = orNull(() => textOf(join(repository, 'config.worktree'), Infinity)) ?? null;
      const before = text === null ? undefined : others.find((check) => check.isWrongForAll(repository, text));
      return [repository, before ? before.shared.get(repository) ?? null : text];
    }));
    return { folders, all, shared, rights, submodules: without, reach };
  }

  /** Puts right what is wrong. Until the command has ended, Git may be about to write one of the files. */
  look(isLast = false): void {
    this.failed.clear();
    this.findChanged();
    for (const parent of this.folders) {
      const repository = dirname(parent);
      this.attempt(repository, () => this.lookAtRepository(repository, isLast));
      let names: readonly string[] = [];
      this.attempt(parent, () => {
        if (isLast) this.worktrees.rights.giveBackOne(parent);
        names = numberOf(parent) && realpathSync(parent) === parent ? readdirSync(parent) : [];
      });
      let back: readonly string[] = [];
      this.attempt(parent, () => {
        back = this.moveBack(parent, names);
      });
      for (const id of new Set([...names, ...back])) this.attempt(join(parent, id), () => this.lookAt(join(parent, id), isLast));
    }
  }

  /** What a folder on the way is closed for is opened. Everything else that fails is looked at again, at the latest when the command ends. */
  private attempt(path: string, act: () => void): void {
    try {
      this.worktrees.rights.use(path, act);
    } catch (err) {
      // Unless it is gone, as after `git worktree remove`.
      if (isRefused(err) || orNull(() => lstatSync(path))) this.failed.set(path, err);
    }
  }

  private lookAtRepository(repository: string, isLast: boolean): void {
    if (isLast) this.worktrees.rights.giveBackOne(repository);
    if (!numberOf(repository)) return;
    const pointer = join(repository, 'commondir');
    if (lookAtPlace(pointer)) {
      put(pointer, null);
      this.notes.add(`${pointer} was deleted: it would lead Git to another repository.`);
    }
    const path = join(repository, 'config.worktree');
    // One that was there is closed. Git makes one for the files of the repository itself in the same way as for a worktree.
    const before = this.shared.get(repository);
    if (!this.areSettingsOfCommand(repository) || typeof before === 'string') return;
    // One that is new and that the command has closed. One that was closed before stays so.
    if (before === null) this.worktrees.rights.giveBackFile(path);
    const text = textOf(path, this.longest);
    if (text !== undefined && this.isWrongForAll(repository, text)) {
      const kept = settingsToKeep(plain(text) ?? '', this.settings, false);
      this.notes.add(`${path} was put back: only what git worktree writes there is saved.${this.keepBeside(path, text, before)}`);
      put(path, setsAnything(kept) ? kept : null);
    }
    if (isLast) this.noteIfLost(path, before);
  }

  /** What could not be read before the command can't be written again. `git worktree` changes no such file. */
  private noteIfLost(path: string, before: Text | null | undefined): void {
    if (!this.isLate && isUnread(before) && stampOf(path) !== before.stamp) {
      this.notes.add(`${path} was changed or deleted by this command, and can't be put back: GoodVibes could not read it before.`);
    }
  }

  /** Settings that may be the person's are taken out, but not lost. Git doesn't read a file of this name. */
  private keepBeside(path: string, text: Text | undefined, before: Text | null | undefined): string {
    if (!(this.isLate || isUnread(before)) || typeof text !== 'string') return '';
    const mode = this.worktrees.rights.before(path);
    put(`${path}.before`, text, mode === undefined ? undefined : mode | READ_AND_WRITE);
    return ` What it held is in ${path}.before.`;
  }

  /** Whether nobody but the command can have changed the settings there. `path` is the folder of a worktree or of a repository. */
  private areSettingsOfCommand(path: string): boolean {
    const { leftWrong } = this;
    return !leftWrong || [path, dirname(path), dirname(dirname(path))].some((one) => leftWrong.has(one));
  }

  /** Whether the settings for all worktrees of a repository have become others than Git would write. */
  private isWrongForAll(repository: string, text: Text): boolean {
    return this.shared.has(repository) && !isSame(text, this.shared.get(repository))
      && (isUnread(text) || settingsToKeep(text, this.settings, false).trim() !== text.trim());
  }

  /** Git gives none of these folders another name, and the files of its worktree lead to the old one. Returns the ones that have it back. */
  private moveBack(parent: string, names: readonly string[]): readonly string[] {
    const missing = this.worktrees.all.filter(({ folder, number }) => dirname(folder) === parent && number && numberOf(folder) !== number);
    if (missing.length === 0) return [];
    const now = new Map(names.map((name) => [numberOf(join(parent, name)), name]));
    const back: string[] = [];
    for (const { folder, number } of missing) {
      const name = now.get(number);
      if (name === undefined) continue;
      this.attempt(join(parent, name), () => {
        const own = basename(folder);
        changeIn(parent, (held) => {
          if (lookAtPlace(folder)?.isSymbolicLink()) held.remove(own);
          // Something else may have the name now.
          if (held.has(own)) return;
          held.rename(name, own);
          back.push(own);
          this.notes.add(`${folder} has its name back: only git worktree changes what is in there.`);
        });
      });
    }
    return back;
  }

  private lookAt(folder: string, isLast: boolean): void {
    // Git makes no links here, and would delete another worktree for being there twice.
    if (lookAtPlace(folder)?.isSymbolicLink()) return changeIn(dirname(folder), (parent) => parent.remove(basename(folder)));
    if (!numberOf(folder)) return;
    const known = this.known.get(folder);
    const { rights } = this.worktrees;
    // One that was closed before, and that nobody has touched.
    if (known?.closedSince !== undefined ? known.closedSince === changeOf(folder) : !known && rights.isStillClosed(folder)) return;
    if (isLast) {
      rights.giveBackOne(folder);
      for (const name of [...NAMES, ...ALSO_NEEDED]) rights.giveBackFile(join(folder, name));
    }
    if (known?.number === numberOf(folder) && this.kept.get(folder)?.look()) {
      this.notes.add(`${folder} was put back: it belongs to a worktree that this command can't change.`);
    }
    if (known && this.closed(known) === 'all') return;
    this.lookForRebase(folder, known);
    if (!isLast && this.seen.get(folder) === stampsIn(folder)) return;
    const closedBefore = this.openFiles(folder, known);
    let wrong: readonly Correction[] = [];
    let before = '';
    try {
      before = stampsIn(folder);
      const found = textsIn(folder, this.longest);
      wrong = this.wrongIn(folder, found, isLast);
      for (const { name, text, isTold } of wrong) {
        const path = join(folder, name);
        const mode = rights.before(path);
        const beside = isTold && name === 'config.worktree' ? this.keepBeside(path, found[name], known?.texts[name]) : '';
        put(path, text, mode);
        if (isTold) this.notes.add(`${path} was put back: only what git worktree writes there is saved.${beside}`);
      }
    } finally {
      for (const [path, mode] of closedBefore) if (lookAtPlace(path)?.isFile()) setMode(path, mode);
    }
    // Under the same name there can be another worktree now.
    if (isLast && known?.number === numberOf(folder)) {
      for (const name of ['gitdir', 'config.worktree'] as const) this.noteIfLost(join(folder, name), known.texts[name]);
    }
    if (wrong.length === 0) this.seen.set(folder, closedBefore.length > 0 ? stampsIn(folder) : before);
  }

  /**
   * Notes a rebase that runs something in a worktree that was made while the command ran, and that the command can't change. The
   * person or another chat can have begun it, or the command has made it up.
   */
  private lookForRebase(folder: string, known: KnownWorktree | undefined): void {
    // Once the command has ended, it is not about that any more.
    if (this.leftWrong) return;
    const number = numberOf(folder);
    const wasThere = known !== undefined && (known.number === '' || known.number === number);
    // One without files can just have been in the making when the command started. All others were closed, or are the command's.
    if (wasThere && (known?.isOwn || known?.pointer !== null)) return;
    const at = join(folder, REBASE);
    const begun = lookAtPlace(at);
    let top = this.newOnes.get(number);
    if (top === undefined || (top === null && begun)) {
      const pointer = pointerIn(folder, textOf(join(folder, 'gitdir')));
      if (pointer === null || ledTo(pointer) !== folder) return;
      top = this.mayWrite(pointer) ? null : dirname(pointer);
      this.newOnes.set(number, top);
    }
    if (!begun || top === null || (wasThere && begun.ctimeMs < this.worktrees.rights.since)) return;
    const files = STEPS.map((name) => join(at, name));
    const stamp = orNull(() => files.map(stampOf).join()) ?? 'closed';
    if (this.stepsSeen.get(number) === stamp) return;
    this.stepsSeen.set(number, stamp);
    // Null if the command has closed the folder.
    const texts = files.map((file) => orNull(() => textOf(file, Infinity) ?? ''));
    const commands = texts.flatMap((text) => commandsIn(plain(text) ?? ''));
    if (commands.length > 0 || texts.some((text) => typeof text !== 'string')) this.rebases.set(number, { at, top, commands });
  }

  /** What to say about each of them. */
  private rebaseNotes(): readonly string[] {
    return Array.from(this.rebases.values(), ({ at, top, commands }) => {
      const isThere = orNull(() => lstatSync(at)) !== null;
      const command = commandToRead(commands[0] ?? '');
      const steps = commands.length === 0
        ? `GoodVibes ${isThere ? "can't" : 'could not'} read its steps.`
        : commands.length === 1
          ? `One of its steps ${isThere ? 'is' : 'was'} to run "${command}".`
          : `${commands.length} of its steps ${isThere ? 'are' : 'were'} to run commands, such as "${command}".`;
      return `While this command ran, a rebase was begun in ${top}, a worktree that this command does not work in${isThere ? '' : '. It is over by now'}. ${steps}${
        isThere ? ' If neither you nor another chat began it, end it there with "git rebase --quit", which runs nothing.' : ''}`;
    });
  }

  /**
   * Opens what the command has closed in there, or it couldn't be told whether it is right. A file that was closed before is
   * only open for the look, if the command has changed anything about it: returns these with the permissions to give them again.
   */
  private openFiles(folder: string, known: KnownWorktree | undefined): readonly (readonly [path: string, mode: number])[] {
    const { rights } = this.worktrees;
    return NAMES.flatMap((name) => {
      const path = join(folder, name);
      const text = known?.texts[name];
      if (rights.giveBackFile(path) || (isUnread(text) && text.stamp === stampOf(path))) return [];
      const mode = rights.before(path);
      return mode === undefined || openForOwner(path, READ_AND_WRITE, rights.since) === undefined ? [] : [[path, mode] as const];
    });
  }

  private wrongIn(folder: string, found: Found, isLast: boolean): readonly Correction[] {
    const noted = this.known.get(folder);
    const known = noted?.closedSince === undefined ? noted : undefined;
    const closed = known ? this.closed(known) : 'nothing';
    if (closed === 'all') return [];
    const wrong: Correction[] = [];
    // While the command runs, a file that is missing or empty is about to be written.
    const isChanged = (name: Name): boolean => (isLast || Boolean(found[name])) && (!known || !isSame(found[name], known.texts[name]));

    const { commondir, gitdir } = found;
    if (isChanged('commondir') && plain(commondir)?.trim() !== COMMON.trim()) wrong.push({ name: 'commondir', text: COMMON, isTold: commondir !== undefined });

    if (isChanged('gitdir')) {
      const was = known?.pointer ?? null;
      const now = pointerIn(folder, gitdir);
      const to = now === null ? null : ledTo(now);
      if (isUnread(gitdir) || (was !== null && now !== was && stillLeadsTo(was, folder))) {
        wrong.push({ name: 'gitdir', text: plain(known?.texts.gitdir), isTold: true });
      } else if (to !== null && to !== folder && basename(dirname(to)) === 'worktrees') {
        wrong.push({ name: 'gitdir', text: null, isTold: true });
      }
    }

    const text = found['config.worktree'];
    const old = plain(known?.texts['config.worktree']);
    if (!isChanged('config.worktree') || !this.areSettingsOfCommand(folder)) return wrong;
    if (typeof text !== 'string') {
      if (isUnread(text) || old !== null) wrong.push({ name: 'config.worktree', text: old, isTold: true });
    } else if (closed === 'nothing') {
      const kept = settingsToKeep(text, this.settings, !known);
      // Git leaves none that sets nothing.
      if (kept.trim() !== text.trim() || (isLast && old === null && !setsAnything(text))) {
        wrong.push({ name: 'config.worktree', text: setsAnything(kept) ? kept : old, isTold: settingsToKeep(text, this.settings, false).trim() !== text.trim() });
      }
    }
    return wrong;
  }

  /** Once the command has ended. A second time, if something could not be put right the first time. */
  finish(): readonly string[] {
    this.look(true);
    // Another program may have been at work there.
    if (this.failed.size > 0) this.look(true);
    const notes = [...this.notes, ...this.rebaseNotes(), ...[...this.failed].map(([path, err]) =>
      `What this command has changed in ${path} could not be put right (${err instanceof Error ? err.message : String(err)}), and Git may follow it. It is tried again before the next command.`)];
    this.notes.clear();
    this.rebases.clear();
    this.leftWrong = new Set(this.failed.keys());
    if (this.failed.size === 0) {
      WorktreeCheck.open.delete(this);
      for (const kept of this.kept.values()) kept.close();
      this.kept.clear();
      this.whenRight?.();
    }
    return notes;
  }

  /** Whether nothing was left that could not be put right. */
  isRight(): boolean {
    return this.failed.size === 0;
  }

  /** For the next start: if GoodVibes ends before the command, or something could not be put right. */
  toText(): string {
    const noted: Noted = {
      folders: [...this.folders, ...[...this.submodules].map(worktreesOf)],
      unchanged: this.submodules.size,
      worktrees: this.worktrees.all.filter(({ closedSince }) => closedSince === undefined).map((worktree) => {
        const { folder, texts, pointer, isOfAnother, number } = worktree;
        return { folder, texts, pointer, isOfAnother, number, birth: birthOf(folder), closed: this.closed(worktree) };
      }),
      shared: [...this.shared].flatMap(([repository, text]) => (text === null ? [] : [[repository, text] as const])),
      modes: this.worktrees.rights.noted(),
      since: this.worktrees.rights.since,
      reach: this.worktrees.reach,
      leftWrong: this.leftWrong ? [...this.leftWrong] : null,
    };
    return JSON.stringify(noted);
  }

  /** Gives back what such a command has closed to its owner, before anything looks for what it has left in there. */
  static openAbandoned(file: string): void {
    // A folder comes before what is in it.
    const modes = orNull(() => [...readNoted(readFileSync(file, 'utf8')).modes].sort(([a], [b]) => a.length - b.length)) ?? [];
    for (const [path, mode] of modes) orNull(() => giveBackMode(path, mode));
  }

  /**
   * What a command of a GoodVibes that is no longer running has left, if it was noted: `finish` puts it right. `goesOn`: that command
   * still runs, in the same sandbox, so all that was known of the worktrees still counts.
   */
  static abandoned(file: string, goesOn = false): WorktreeCheck | undefined {
    const noted = orNull(() => readNoted(readFileSync(file, 'utf8')));
    if (noted === null) return undefined;
    const rights = FolderRights.from(noted.modes, noted.since);
    const closed = new Map(noted.worktrees.map((worktree) => [worktree.folder, worktree.closed]));
    const { folders, submodules } = goesOn ? withoutUnchanged(noted) : { folders: noted.folders, submodules: [] };
    const check = new WorktreeCheck({
      folders,
      all: noted.worktrees.map(({ folder, texts, pointer, birth, isOfAnother, number }) => ({
        folder,
        // Another worktree may have been made there since, without settings of its own.
        texts: birthOf(folder) === birth ? texts : { ...texts, 'config.worktree': null },
        pointer,
        isOwn: false,
        isOfAnother: goesOn && isOfAnother,
        number: goesOn ? number : '',
      })),
      shared: new Map([...noted.folders.map((folder) => [dirname(folder), null] as const), ...noted.shared]),
      submodules,
      rights,
      reach: noted.reach,
    }, ({ folder }) => (goesOn && closed.get(folder)) || 'nothing', goesOn);
    check.leftWrong = noted.leftWrong ? new Set(noted.leftWrong) : undefined;
    check.isLate = true;
    check.begin();
    return check;
  }
}

/** The folders to look at from the start, and the submodules that are still as Git leaves them when they have no worktrees. */
function withoutUnchanged({ folders, unchanged }: Noted): Pick<Worktrees, 'folders' | 'submodules'> {
  const [looked, submodules]: [string[], SubmoduleThen[]] = [[], []];
  for (const [i, folder] of folders.entries()) {
    const path = dirname(folder);
    const now = i < folders.length - unchanged ? null : orNull(() => {
      const found = submoduleNow(path);
      return ['worktrees', 'commondir', 'config.worktree'].some((name) => lookAtPlace(join(path, name))) ? null : found;
    });
    if (now) submodules.push(now);
    else looked.push(folder);
  }
  return { folders: looked, submodules };
}

function readNoted(text: string): Noted {
  const parsed: unknown = JSON.parse(text);
  const valueIn = (from: unknown, name: string): unknown => (typeof from === 'object' && from !== null ? Object.entries(from).find(([key]) => key === name)?.[1] : undefined);
  const textIn = (from: unknown, name: string): string | null => {
    const value = valueIn(from, name);
    return typeof value === 'string' ? value : null;
  };
  const listIn = (name: string): readonly unknown[] => {
    const value = valueIn(parsed, name);
    if (!Array.isArray(value)) throw new Error(`there is no ${name}`);
    return value;
  };
  const isText = (value: unknown): value is string => typeof value === 'string';
  const isNoted = (value: unknown): value is Text => isText(value) || textIn(value, 'stamp') !== null;
  const notedIn = (from: unknown, name: Name): Text | null => {
    const value = valueIn(from, name);
    return isNoted(value) ? value : null;
  };
  const pairsIn = <T>(name: string, is: (value: unknown) => value is T): readonly (readonly [string, T])[] => listIn(name).flatMap((entry) => {
    const [path, value]: readonly unknown[] = Array.isArray(entry) ? entry : [];
    return isText(path) && is(value) ? [[path, value] as const] : [];
  });
  const reached = (name: keyof Reach): readonly string[] => {
    const value = valueIn(valueIn(parsed, 'reach'), name);
    return Array.isArray(value) ? value.filter(isText) : [];
  };
  return {
    folders: listIn('folders').filter(isText),
    unchanged: Number(valueIn(parsed, 'unchanged') ?? 0),
    worktrees: listIn('worktrees').flatMap((entry) => {
      const [folder, texts] = [textIn(entry, 'folder'), valueIn(entry, 'texts')];
      return folder === null ? [] : [{
        folder,
        pointer: textIn(entry, 'pointer'),
        isOfAnother: valueIn(entry, 'isOfAnother') === true,
        number: textIn(entry, 'number') ?? '',
        birth: textIn(entry, 'birth') ?? '',
        closed: CLOSED_PARTS.find((part) => part === valueIn(entry, 'closed')) ?? 'nothing',
        texts: { commondir: notedIn(texts, 'commondir'), gitdir: notedIn(texts, 'gitdir'), 'config.worktree': notedIn(texts, 'config.worktree') },
      }];
    }),
    shared: pairsIn('shared', isNoted),
    modes: pairsIn('modes', (value): value is number => typeof value === 'number'),
    since: Number(valueIn(parsed, 'since') ?? 0),
    reach: { open: reached('open'), closed: reached('closed'), around: reached('around'), closedAround: reached('closedAround') },
    leftWrong: valueIn(parsed, 'leftWrong') === null ? null : listIn('leftWrong').filter(isText),
  };
}

/** The permissions of all worktrees in these folders. */
export function rightsOfWorktrees(folders: readonly string[]): FolderRights {
  const rights = new FolderRights();
  for (const parent of folders) {
    rights.note(parent);
    for (const id of orNull(() => readdirSync(parent)) ?? []) noteWorktree(rights, join(parent, id));
  }
  return rights;
}

/**
 * Where a helper decides what a command does there, the command can still change the permissions of what it may read. So
 * the other worktrees get theirs back when it has ended.
 */
export function openWorktrees(folders: readonly string[], rights: FolderRights): void {
  for (const parent of folders) {
    orNull(() => rights.giveBackOne(dirname(parent)));
    orNull(() => rights.giveBackOne(parent));
    for (const id of orNull(() => readdirSync(parent)) ?? []) {
      const folder = join(parent, id);
      // One that is just being deleted has no need of it.
      orNull(() => {
        rights.giveBackOne(folder);
        for (const name of [...NAMES, ...ALSO_NEEDED]) rights.giveBackFile(join(folder, name));
      });
    }
  }
}
