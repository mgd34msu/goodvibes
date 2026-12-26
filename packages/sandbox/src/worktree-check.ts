import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { readStart } from './fs-safety.ts';
import { FolderRights, isRefused, openForOwner, removeAllSync } from './rights.ts';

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
 * The rights a command has taken away are given back for that (see `rights.ts`). What can't be put right all the same is
 * said, and tried again before the next command and at the next start of GoodVibes. Until then, no other command takes it
 * for what was there before.
 */
const NAMES = ['commondir', 'gitdir', 'config.worktree'] as const;
type Name = (typeof NAMES)[number];
type Texts = Record<Name, string | null>;
/** The same as it was found: null is something else than a file that can be read, and nothing is undefined. */
type Found = Record<Name, string | null | undefined>;

/** What else Git can't do without in the folder of a worktree. */
const ALSO_NEEDED = ['HEAD', 'index'] as const;
const READ_AND_WRITE = 0o600;

const COMMON = '../..\n';
const MAX_BYTES = 1024 * 1024;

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
  /** Its `HEAD`, which Git replaces when the branch gets another name, so that it can't be closed. Only for such a one. */
  readonly head: string | null;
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
  readonly shared: ReadonlyMap<string, string | null>;
  readonly rights: FolderRights;
}

/** What the sandbox itself keeps as it is: all of a worktree, only its settings, or nothing. */
export type ClosedPart = 'all' | 'settings' | 'nothing';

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
 * The command decides what stands there, so nothing but a file is read, no link followed, and no more read than there was
 * when it was opened. Undefined if there is nothing, null if it is something else or can't be read.
 */
function textOf(path: string): string | null | undefined {
  const there = lookAtPlace(path);
  if (!there?.isFile()) return there ? null : undefined;
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (err) {
    return err instanceof Error && 'code' in err && err.code === 'ENOENT' ? undefined : null;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > MAX_BYTES) return null;
    return readStart(fd, st.size).toString('utf8');
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

const textsIn = (folder: string): Found => ({
  commondir: textOf(join(folder, 'commondir')),
  gitdir: textOf(join(folder, 'gitdir')),
  'config.worktree': textOf(join(folder, 'config.worktree')),
});

/** The number of a folder with the time it was made, as a deleted one gives its number to the next. Nothing if there is none. */
const numberOf = (path: string): string => {
  const st = lookAtPlace(path);
  return st?.isDirectory() ? `${st.dev}:${st.ino}:${st.birthtimeMs}` : '';
};
const stampOf = (path: string): string => {
  const st = lookAtPlace(path);
  return st ? `${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}` : '';
};
const changeOf = (path: string): number => orNull(() => lstatSync(path).ctimeMs) ?? 0;
/** The same for the next start: the number of a disk can change with it. */
const birthOf = (path: string): string => orNull(() => {
  const st = lstatSync(path);
  return `${st.ino}:${st.birthtimeMs}`;
}) ?? '';

/** Those of the three files that a worktree has. */
export const filesOfWorktree = ({ folder }: KnownWorktree): readonly string[] =>
  NAMES.map((name) => join(folder, name)).filter((path) => orNull(() => lookAtPlace(path)?.isFile()));

/** Where the `.git` of the files is, as the folder of a worktree says. */
const pointerIn = (folder: string, text: string | null | undefined): string | null => {
  const [, path] = /^([^\n]*\/\.git)\n?$/.exec(text ?? '') ?? [];
  return path === undefined ? null : orNull(() => join(realpathSync(dirname(resolve(folder, path))), '.git'));
};

/** The folder that such a `.git` leads to. */
const ledTo = (pointer: string): string | null => orNull(() => {
  const [, path] = /^gitdir: ([^\n]+)\n?$/.exec(textOf(pointer) ?? '') ?? [];
  return path === undefined ? null : realpathSync(resolve(dirname(pointer), path));
});

/** Whether it leads there, or can't be read any more. That it is gone, as after `git worktree move`, is something else. */
const stillLeadsTo = (pointer: string, folder: string): boolean => {
  try {
    return ledTo(pointer) === folder || (lookAtPlace(pointer)?.isFile() === true && textOf(pointer) === null);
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

function put(path: string, text: string | null): void {
  const next = `${path}.goodvibes`;
  removeAllSync(next);
  if (text !== null) {
    try {
      writeFileSync(next, text, { flag: 'wx' });
    } catch (err) {
      // The disk is full, for example. What is wrong goes all the same, and perhaps there is room then.
      removeAllSync(next);
      removeAllSync(path);
      try {
        writeFileSync(path, text, { flag: 'wx' });
      } catch {
        removeAllSync(path);
        throw err;
      }
      return;
    }
  }
  if (text === null || lookAtPlace(path)?.isDirectory()) removeAllSync(path);
  if (text !== null) renameSync(next, path);
}

/** What stays the same for GoodVibes and its next start: `worktrees.json`. */
interface Noted {
  readonly folders: readonly string[];
  readonly worktrees: readonly (Pick<KnownWorktree, 'folder' | 'texts' | 'pointer'> & { readonly birth: string })[];
  /** Those of the repositories that had settings for their own files. */
  readonly shared: readonly (readonly [repository: string, text: string])[];
  readonly modes: readonly (readonly [folder: string, mode: number])[];
  /** Null as long as the command runs. */
  readonly leftWrong: readonly string[] | null;
}

export class WorktreeCheck {
  /** Those of the commands that run, and of others after which something could not be put right yet. */
  private static readonly open = new Set<WorktreeCheck>();

  private readonly known = new Map<string, KnownWorktree>();
  /** Every line that stood in a `config.worktree` when the command started. */
  private readonly settings = new Set<string>();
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

  /** `closed` says what the sandbox itself keeps of a worktree that was there when the command started. */
  constructor(private readonly worktrees: Worktrees, private readonly closed: (worktree: KnownWorktree) => ClosedPart) {
    for (const worktree of worktrees.all) this.known.set(worktree.folder, worktree);
    for (const text of [...worktrees.shared.values(), ...worktrees.all.map(({ texts }) => texts['config.worktree'])]) {
      for (const setting of settingsIn(text ?? '')) if (setting.line !== '') this.settings.add(keyOf(setting));
    }
  }

  begin(): void {
    WorktreeCheck.open.add(this);
  }

  /** The worktrees in these folders. `own` are the ones the command works in, and `mayWrite` says what else it can change. */
  static worktreesIn(folders: readonly string[], own: ReadonlySet<string>, mayWrite: (path: string) => boolean): Worktrees {
    const others = [...WorktreeCheck.open].filter((check) => check.worktrees.folders.some((folder) => folders.includes(folder)));
    // Something may have been in the way after the last command that no longer is.
    for (const check of others) if (check.leftWrong) check.finish();
    const rights = new FolderRights(others.map((check) => check.worktrees.rights));
    const all = folders.flatMap((parent) => {
      rights.note(parent);
      return (orNull(() => rights.use(parent, () => readdirSync(parent))) ?? []).flatMap((id): readonly KnownWorktree[] => {
        const folder = join(parent, id);
        const number = orNull(() => numberOf(folder));
        if (!number) return [];
        rights.note(folder);
        const isOwn = own.has(folder);
        const texts: Texts = { commondir: null, gitdir: null, 'config.worktree': null };
        try {
          rights.use(folder, () => {
            const found = textsIn(folder);
            // A command that still runs may just have changed them.
            for (const check of others) for (const { name, text } of check.wrongIn(folder, found, true)) found[name] = text ?? undefined;
            for (const name of NAMES) texts[name] = found[name] ?? null;
          });
        } catch {
          return [{ folder, texts, pointer: null, isOwn, isOfAnother: false, head: null, number, closedSince: changeOf(folder) }];
        }
        const there = pointerIn(folder, texts.gitdir);
        const pointer = there !== null && ledTo(there) === folder ? there : null;
        const isOfAnother = !isOwn && pointer !== null && !mayWrite(pointer);
        const head = isOfAnother ? orNull(() => textOf(join(folder, 'HEAD'))) ?? null : null;
        return [{ folder, texts, pointer, isOwn, isOfAnother, head, number }];
      });
    });
    const shared = new Map(folders.map(dirname).map((repository) => {
      const text = orNull(() => textOf(join(repository, 'config.worktree'))) ?? null;
      const before = text === null ? undefined : others.find((check) => check.isWrongForAll(repository, text));
      return [repository, before ? before.worktrees.shared.get(repository) ?? null : text];
    }));
    return { folders, all, shared, rights };
  }

  /** Puts right what is wrong. Until the command has ended, Git may be about to write one of the files. */
  look(isLast = false): void {
    this.failed.clear();
    for (const parent of this.worktrees.folders) {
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
    if (!this.areSettingsOfCommand(repository) || typeof this.worktrees.shared.get(repository) === 'string') return;
    const text = textOf(path);
    if (text === undefined || (text !== null && !this.isWrongForAll(repository, text))) return;
    const kept = settingsToKeep(text ?? '', this.settings, false);
    this.notes.add(`${path} was put back: only what git worktree writes there is saved.${this.keepBeside(path, text)}`);
    put(path, setsAnything(kept) ? kept : null);
  }

  /** Settings that may be the person's are taken out, but not lost. Git doesn't read a file of this name. */
  private keepBeside(path: string, text: string | null | undefined): string {
    if (!this.isLate || typeof text !== 'string') return '';
    put(`${path}.before`, text);
    return ` What it held is in ${path}.before.`;
  }

  /** Whether nobody but the command can have changed the settings there. `path` is the folder of a worktree or of a repository. */
  private areSettingsOfCommand(path: string): boolean {
    const { leftWrong } = this;
    return !leftWrong || [path, dirname(path), dirname(dirname(path))].some((one) => leftWrong.has(one));
  }

  /** Whether the settings for all worktrees of a repository have become others than Git would write. */
  private isWrongForAll(repository: string, text: string): boolean {
    const { shared } = this.worktrees;
    return shared.has(repository) && shared.get(repository) !== text && settingsToKeep(text, this.settings, false).trim() !== text.trim();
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
        if (lookAtPlace(folder)?.isSymbolicLink()) unlinkSync(folder);
        // Something else may have the name now.
        if (lookAtPlace(folder)) return;
        renameSync(join(parent, name), folder);
        back.push(basename(folder));
        this.notes.add(`${folder} has its name back: only git worktree changes what is in there.`);
      });
    }
    return back;
  }

  private lookAt(folder: string, isLast: boolean): void {
    // Git makes no links here, and would delete another worktree for being there twice.
    if (lookAtPlace(folder)?.isSymbolicLink()) return unlinkSync(folder);
    if (!numberOf(folder)) return;
    const known = this.known.get(folder);
    // One that was closed before, and that nobody has touched.
    if (known?.closedSince !== undefined && known.closedSince === changeOf(folder)) return;
    if (isLast) {
      this.worktrees.rights.giveBackOne(folder);
      for (const name of [...NAMES, ...ALSO_NEEDED]) openForOwner(join(folder, name), READ_AND_WRITE);
    }
    if (known?.head && !lookAtPlace(join(folder, 'HEAD'))) writeFileSync(join(folder, 'HEAD'), known.head, { flag: 'wx' });
    if (known && this.closed(known) === 'all') return;
    const before = NAMES.map((name) => stampOf(join(folder, name))).join();
    if (!isLast && this.seen.get(folder) === before) return;
    const found = textsIn(folder);
    const wrong = this.wrongIn(folder, found, isLast);
    for (const { name, text, isTold } of wrong) {
      const path = join(folder, name);
      const beside = isTold && name === 'config.worktree' ? this.keepBeside(path, found[name]) : '';
      put(path, text);
      if (isTold) this.notes.add(`${path} was put back: only what git worktree writes there is saved.${beside}`);
    }
    if (wrong.length === 0) this.seen.set(folder, before);
  }

  private wrongIn(folder: string, found: Found, isLast: boolean): readonly Correction[] {
    const noted = this.known.get(folder);
    const known = noted?.closedSince === undefined ? noted : undefined;
    const closed = known ? this.closed(known) : 'nothing';
    if (closed === 'all') return [];
    const wrong: Correction[] = [];
    // While the command runs, a file that is missing or empty is about to be written.
    const isWritten = (name: Name): boolean => isLast || Boolean(found[name]) || found[name] === null;
    const isChanged = (name: Name): boolean => isWritten(name) && (found[name] === null || !known || (found[name] ?? null) !== known.texts[name]);

    const { commondir, gitdir } = found;
    if (isChanged('commondir') && commondir?.trim() !== COMMON.trim()) wrong.push({ name: 'commondir', text: COMMON, isTold: commondir !== undefined });

    if (isChanged('gitdir')) {
      const was = known?.pointer ?? null;
      const now = pointerIn(folder, gitdir);
      const to = now === null ? null : ledTo(now);
      if (gitdir === null || (was !== null && now !== was && stillLeadsTo(was, folder))) {
        wrong.push({ name: 'gitdir', text: known?.texts.gitdir ?? null, isTold: true });
      } else if (to !== null && to !== folder && basename(dirname(to)) === 'worktrees') {
        wrong.push({ name: 'gitdir', text: null, isTold: true });
      }
    }

    const text = found['config.worktree'];
    const old = known?.texts['config.worktree'] ?? null;
    if (typeof text !== 'string') {
      if (text === null || (old !== null && isLast)) wrong.push({ name: 'config.worktree', text: old, isTold: true });
    } else if (isChanged('config.worktree') && closed === 'nothing' && this.areSettingsOfCommand(folder)) {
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
    const notes = [...this.notes, ...[...this.failed].map(([path, err]) =>
      `What this command has changed in ${path} could not be put right (${err instanceof Error ? err.message : String(err)}), and Git may follow it. It is tried again before the next command.`)];
    this.notes.clear();
    this.leftWrong = new Set(this.failed.keys());
    if (this.failed.size === 0) {
      WorktreeCheck.open.delete(this);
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
      folders: this.worktrees.folders,
      worktrees: this.worktrees.all.filter(({ closedSince }) => closedSince === undefined).map(({ folder, texts, pointer }) => ({ folder, texts, pointer, birth: birthOf(folder) })),
      shared: [...this.worktrees.shared].flatMap(([repository, text]) => (text === null ? [] : [[repository, text] as const])),
      modes: this.worktrees.rights.noted(),
      leftWrong: this.leftWrong ? [...this.leftWrong] : null,
    };
    return JSON.stringify(noted);
  }

  /** What a command of a GoodVibes that is no longer running has left, if it was noted: `finish` puts it right. */
  static abandoned(file: string): WorktreeCheck | undefined {
    const noted = orNull(() => readNoted(readFileSync(file, 'utf8')));
    if (noted === null) return undefined;
    const rights = FolderRights.from(noted.modes);
    // So that it can be seen which of the worktrees are still the same.
    for (const folder of noted.folders) orNull(() => rights.use(folder, () => readdirSync(folder)));
    const check = new WorktreeCheck({
      folders: noted.folders,
      all: noted.worktrees.map(({ folder, texts, pointer, birth }) => ({
        folder,
        // Another worktree may have been made there since, without settings of its own.
        texts: birthOf(folder) === birth ? texts : { ...texts, 'config.worktree': null },
        pointer,
        isOwn: false,
        isOfAnother: false,
        head: null,
        number: '',
      })),
      shared: new Map([...noted.folders.map((folder) => [dirname(folder), null] as const), ...noted.shared]),
      rights,
    }, () => 'nothing');
    check.leftWrong = noted.leftWrong ? new Set(noted.leftWrong) : undefined;
    check.isLate = true;
    check.begin();
    return check;
  }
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
  const pairsIn = <T>(name: string, is: (value: unknown) => value is T): readonly (readonly [string, T])[] => listIn(name).flatMap((entry) => {
    const [path, value]: readonly unknown[] = Array.isArray(entry) ? entry : [];
    return isText(path) && is(value) ? [[path, value] as const] : [];
  });
  return {
    folders: listIn('folders').filter(isText),
    worktrees: listIn('worktrees').flatMap((entry) => {
      const [folder, texts] = [textIn(entry, 'folder'), valueIn(entry, 'texts')];
      return folder === null ? [] : [{
        folder,
        pointer: textIn(entry, 'pointer'),
        birth: textIn(entry, 'birth') ?? '',
        texts: { commondir: textIn(texts, 'commondir'), gitdir: textIn(texts, 'gitdir'), 'config.worktree': textIn(texts, 'config.worktree') },
      }];
    }),
    shared: pairsIn('shared', isText),
    modes: pairsIn('modes', (value): value is number => typeof value === 'number'),
    leftWrong: valueIn(parsed, 'leftWrong') === null ? null : listIn('leftWrong').filter(isText),
  };
}

/** The permissions of all worktrees in these folders. */
export function rightsOfWorktrees(folders: readonly string[]): FolderRights {
  const rights = new FolderRights();
  for (const parent of folders) {
    rights.note(parent);
    for (const id of orNull(() => readdirSync(parent)) ?? []) rights.note(join(parent, id));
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
        if (!rights.isClosed(folder)) for (const name of [...NAMES, ...ALSO_NEEDED]) openForOwner(join(folder, name), READ_AND_WRITE);
      });
    }
  }
}
