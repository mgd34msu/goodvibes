import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

/**
 * The worktrees of a repository, where nobody can decide for each call of a command what it may do with them: on macOS, on
 * Linux before 5.9, and with Landlock alone. (Elsewhere the helpers do, see `tree-answers.ts`.)
 *
 * What can be closed beforehand is: everything of a worktree whose files the command can't change either, and the settings
 * of all others. The rest is open, because `git worktree add`, `move`, `remove` and `repair` write there. So GoodVibes looks
 * at it while the command runs and when it has ended, and puts right what Git would not have written: `commondir` always
 * says the same, `gitdir` leads to files that lead back here, and `config.worktree` holds nothing the repository doesn't
 * have already.
 */
const NAMES = ['commondir', 'gitdir', 'config.worktree'] as const;
type Name = (typeof NAMES)[number];
type Texts = Readonly<Record<Name, string | null>>;

const COMMON = '../..\n';
const MAX_BYTES = 1024 * 1024;

export interface KnownWorktree {
  /** Its folder in `worktrees`. */
  readonly folder: string;
  readonly texts: Texts;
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
}

/** Those of the three files that a worktree has. */
export const filesOfWorktree = ({ folder, texts }: KnownWorktree): readonly string[] => NAMES.flatMap((name) => (texts[name] === null ? [] : [join(folder, name)]));

/** What the sandbox itself keeps as it is: all of a worktree, only its settings, or nothing. */
export type ClosedPart = 'all' | 'settings' | 'nothing';

const orNull = <T>(ask: () => T): T | null => {
  try {
    return ask();
  } catch {
    return null;
  }
};

/** The command decides what stands there, so nothing but a file is read, and no link followed. */
const textOf = (path: string): string | null => orNull(() => {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = fstatSync(fd);
    return st.isFile() && st.size <= MAX_BYTES ? readFileSync(fd, 'utf8') : null;
  } finally {
    closeSync(fd);
  }
});

/** The number of a folder, or nothing if there is none. */
const numberOf = (path: string): string => orNull(() => {
  const st = lstatSync(path);
  return st.isDirectory() ? `${st.dev}:${st.ino}` : '';
}) ?? '';
const stampOf = (path: string): string => orNull(() => {
  const st = lstatSync(path);
  return `${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
}) ?? '';

/** Where the `.git` of the files is, as the folder of a worktree says. */
const pointerIn = (folder: string, text: string | null): string | null => {
  const [, path] = /^([^\n]*\/\.git)\n?$/.exec(text ?? '') ?? [];
  return path === undefined ? null : orNull(() => join(realpathSync(dirname(resolve(folder, path))), '.git'));
};

/** The folder that such a `.git` leads to. */
const ledTo = (pointer: string): string | null => {
  const [, path] = /^gitdir: ([^\n]+)\n?$/.exec(textOf(pointer) ?? '') ?? [];
  return path === undefined ? null : orNull(() => realpathSync(resolve(dirname(pointer), path)));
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

export class WorktreeCheck {
  private readonly known = new Map<string, KnownWorktree>();
  private readonly settings = new Set<string>();
  /** What the three files of each folder were when they were last found right. */
  private readonly seen = new Map<string, string>();
  private readonly notes = new Set<string>();
  private isLate = false;

  /** `closed` says what the sandbox itself keeps of a worktree that was there when the command started. */
  constructor(
    readonly folders: readonly string[],
    readonly worktrees: readonly KnownWorktree[],
    private readonly closed: (worktree: KnownWorktree) => ClosedPart,
  ) {
    for (const worktree of worktrees) {
      this.known.set(worktree.folder, worktree);
      this.learn(worktree.texts['config.worktree']);
    }
    for (const folder of folders) this.learn(textOf(join(folder, '../config.worktree')));
  }

  /** The worktrees in these folders. `own` are the ones the command works in, and `mayWrite` says what else it can change. */
  static worktreesIn(folders: readonly string[], own: ReadonlySet<string>, mayWrite: (path: string) => boolean): readonly KnownWorktree[] {
    return folders.flatMap((parent) => (orNull(() => readdirSync(parent)) ?? []).flatMap((id) => {
      const folder = join(parent, id);
      const number = numberOf(folder);
      if (!number) return [];
      const texts = { commondir: textOf(join(folder, 'commondir')), gitdir: textOf(join(folder, 'gitdir')), 'config.worktree': textOf(join(folder, 'config.worktree')) };
      const there = pointerIn(folder, texts.gitdir);
      const pointer = there !== null && ledTo(there) === folder ? there : null;
      const isOwn = own.has(folder);
      const isOfAnother = !isOwn && pointer !== null && !mayWrite(pointer);
      return [{ folder, texts, pointer, isOwn, isOfAnother, head: isOfAnother ? textOf(join(folder, 'HEAD')) : null, number }];
    }));
  }

  private learn(text: string | null): void {
    for (const setting of settingsIn(text ?? '')) if (setting.line !== '') this.settings.add(keyOf(setting));
  }

  /** Puts right what is wrong. Until the command has ended, Git may be about to write one of the files. */
  look(isLast = false): void {
    for (const parent of this.folders) {
      if (!numberOf(parent) || orNull(() => realpathSync(parent)) !== parent) continue;
      const names = orNull(() => readdirSync(parent)) ?? [];
      this.moveBack(parent, names);
      for (const id of names) {
        const folder = join(parent, id);
        const known = this.known.get(folder);
        const closed = known ? this.closed(known) : 'nothing';
        try {
          if (known?.head && !lstatSync(join(folder, 'HEAD'), { throwIfNoEntry: false })) writeFileSync(join(folder, 'HEAD'), known.head, { flag: 'wx' });
          if (closed === 'all') continue;
          if (numberOf(folder)) this.lookAt(folder, known, closed, isLast);
          // Git makes no links here, and would delete another worktree for being there twice.
          else if (lstatSync(folder).isSymbolicLink()) unlinkSync(folder);
        } catch {
          // It is gone, or it is looked at again, at the latest when the command ends.
        }
      }
    }
  }

  /** Git gives none of these folders another name, and the files of its worktree lead to the old one. */
  private moveBack(parent: string, names: readonly string[]): void {
    const missing = this.worktrees.filter(({ folder, number }) => dirname(folder) === parent && number && numberOf(folder) !== number);
    if (missing.length === 0) return;
    const now = new Map(names.map((name) => [numberOf(join(parent, name)), name]));
    for (const { folder, number } of missing) {
      const name = now.get(number);
      if (name === undefined) continue;
      try {
        if (lstatSync(folder, { throwIfNoEntry: false })?.isSymbolicLink()) unlinkSync(folder);
        renameSync(join(parent, name), folder);
        this.notes.add(`${folder} has its name back: only git worktree changes what is in there.`);
      } catch {
        // Something else has the name now.
      }
    }
  }

  private lookAt(folder: string, known: KnownWorktree | undefined, closed: ClosedPart, isLast: boolean): void {
    const stamp = (): string => NAMES.map((name) => stampOf(join(folder, name))).join();
    const before = stamp();
    if (!isLast && this.seen.get(folder) === before) return;
    let isRight = true;
    const put = (name: Name, text: string | null, isTold = true): void => {
      isRight = false;
      const path = join(folder, name);
      rmSync(path, { recursive: true, force: true });
      if (text !== null) {
        const next = `${path}.goodvibes`;
        rmSync(next, { recursive: true, force: true });
        writeFileSync(next, text, { flag: 'wx' });
        renameSync(next, path);
      }
      if (isTold) this.notes.add(`${path} was put back: only what git worktree writes there is saved.`);
    };
    const texts = Object.fromEntries(NAMES.map((name) => [name, textOf(join(folder, name))])) as Record<Name, string | null>;

    const { commondir, gitdir } = texts;
    const isChanged = (name: Name): boolean => !known || texts[name] !== known.texts[name];
    if (isChanged('commondir') && commondir?.trim() !== COMMON.trim() && (commondir || isLast)) put('commondir', COMMON, commondir !== null);

    if (isChanged('gitdir') && (gitdir || isLast)) {
      const was = known?.pointer ?? null;
      const now = pointerIn(folder, gitdir);
      const to = now === null ? null : ledTo(now);
      if (was !== null && now !== was && ledTo(was) === folder) put('gitdir', known?.texts.gitdir ?? null);
      else if (to !== null && to !== folder && basename(dirname(to)) === 'worktrees') put('gitdir', null);
    }

    const text = texts['config.worktree'];
    const old = known?.texts['config.worktree'] ?? null;
    if (text === null) {
      // Something else than a file can stand there.
      if (stampOf(join(folder, 'config.worktree')) !== '' || (old !== null && isLast)) put('config.worktree', old);
    } else if (text !== old && closed === 'nothing' && !this.isLate && (text !== '' || isLast)) {
      const kept = settingsToKeep(text, this.settings, !known);
      if (kept.trim() !== text.trim()) {
        put('config.worktree', /^\s*[^\s[]/m.test(kept) ? kept : old, settingsToKeep(text, this.settings, false).trim() !== text.trim());
      }
    }
    if (isRight) this.seen.set(folder, before);
  }

  finish(): readonly string[] {
    this.look(true);
    return [...this.notes];
  }

  /** For the next start, if GoodVibes ends before the command. */
  toText(): string {
    return JSON.stringify([...this.folders.map((folder) => [folder]), ...this.worktrees.map(({ folder, texts, pointer }) => [folder, texts.gitdir, pointer])]);
  }

  /**
   * Puts right what the last command of a GoodVibes that is no longer running has left wrong. The settings stay: the person
   * may have changed them since.
   */
  static finishAbandoned(file: string): readonly string[] {
    const text = textOf(file);
    if (text === null) return [];
    const parsed: unknown = orNull(() => JSON.parse(text));
    const lines = Array.isArray(parsed) ? parsed.map((line: unknown) => (Array.isArray(line) ? line.map((part: unknown) => (typeof part === 'string' ? part : null)) : [])) : [];
    const check = new WorktreeCheck(
      lines.flatMap(([folder, ...more]) => (folder && more.length === 0 ? [folder] : [])),
      lines.flatMap(([folder, gitdir, pointer]) => (folder && gitdir !== undefined
        ? [{ folder, texts: { commondir: null, gitdir, 'config.worktree': null }, pointer: pointer ?? null, isOwn: false, isOfAnother: false, head: null, number: '' }]
        : [])),
      () => 'settings',
    );
    check.isLate = true;
    const notes = check.finish();
    rmSync(file, { force: true });
    return notes;
  }
}
