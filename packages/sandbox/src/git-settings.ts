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
  rmSync,
  symlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { freemem } from 'node:os';
import { dirname, join } from 'node:path';
import { runBackendSyncProbe } from './backends.ts';
import type { Mount } from './mounts.ts';

/**
 * Git's settings of a repository, for a command that may use it but not set it up: the one of its worktree, for example.
 *
 * Git keeps which remote branch belongs to a branch in the same file as hooks, aliases and filters, and it always writes
 * the whole file anew. So the command sees a link in its place that leads to a copy of its own. What changes in the copy
 * about the remote branches is put into the real file, while the command runs and when it ends, and nothing else is.
 */
const SHOWN_AT = '/run/goodvibes-git-settings';
const FILE_NAME = 'config';
/** The settings are held several times while they are compared. A command can make its copy as large as it wants. */
const MEMORY_SHARE = 16;
const NAMED_SETTINGS = 20;

/** The values of each setting. Null is a setting without a value. */
export type Settings = Map<string, readonly (string | null)[]>;

export function askGit(...args: readonly string[]): string | null {
  const res = runBackendSyncProbe(
    ['env', '-i', `PATH=${process.env['PATH'] ?? '/usr/bin:/bin'}`, 'HOME=/', 'git', '-C', '/', ...args],
    { stdout: 'pipe', stderr: 'ignore' },
  );
  return res.exitCode === 0 ? new TextDecoder().decode(res.stdout) : null;
}

function settingsIn(file: string): Settings {
  const listed = askGit('config', '--file', file, '--no-includes', '-z', '--list');
  if (listed === null) throw new Error('Git can not read them');
  const settings: Settings = new Map();
  for (const entry of listed.split('\0')) {
    if (!entry) continue;
    const cut = entry.indexOf('\n');
    const key = cut < 0 ? entry : entry.slice(0, cut);
    settings.set(key, [...(settings.get(key) ?? []), cut < 0 ? null : entry.slice(cut + 1)]);
  }
  return settings;
}

const sameValues = (a: readonly (string | null)[] | undefined, b: readonly (string | null)[] | undefined): boolean =>
  (a?.length ?? 0) === (b?.length ?? 0) && (a ?? []).every((value, i) => value === b?.[i]);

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

const remotesIn = (settings: Settings): ReadonlySet<string | undefined> =>
  new Set([...settings.keys()].map((key) => /^remote\.([^]+)\.[^.]+$/.exec(key)?.[1]));

/** What of the changes is to be saved, and what not. */
function sortChanges(before: Settings, now: Settings, hasBranch: (name: string) => boolean): { readonly saved: Settings; readonly refused: string[] } {
  const saved: Settings = new Map();
  const refused: string[] = [];
  const withSettings = new Set([...now.keys()].map((key) => ofBranch(key)?.[0]));
  // A remote that the command has added or renamed isn't saved, so no branch may lead to it either.
  const [remotes, remotesBefore] = [remotesIn(now), remotesIn(before)];
  const isOnlyInCopy = (values: readonly (string | null)[]): boolean => values.some((name) => name !== null && remotes.has(name) && !remotesBefore.has(name));
  // Something else has been written over the file, or it is only half there, or the remote was removed, which isn't saved.
  const hasLostOthers = [...before.keys()].some((key) => !ofBranch(key) && !now.has(key));
  const gone = new Map<string, boolean>();
  const isGone = (branch: string): boolean => {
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
  for (const key of new Set([...before.keys(), ...now.keys()])) {
    const values = now.get(key) ?? [];
    if (sameValues(before.get(key), values)) continue;
    const [branch, name] = ofBranch(key) ?? [];
    const isSaved = branch !== undefined && name !== undefined && !key.includes('\uFFFD') && !(hasLostOthers && values.length === 0) && (
      (isAboutRemoteBranch(name, values) && !(/remote$/.test(name) && isOnlyInCopy(values)))
      // A deleted branch takes all its settings with it, and a renamed one keeps them.
      || (values.length === 0
        ? isGone(branch)
        : !before.has(key) && branchesWith(name, values).some(isGone))
    );
    if (isSaved) saved.set(key, values);
    else refused.push(key);
  }
  return { saved, refused };
}

interface FileNow {
  readonly text: Buffer;
  readonly stamp: string;
}

const stampOf = (path: string): string | null => {
  try {
    const st = lstatSync(path, { bigint: true });
    return st.isFile() ? `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}` : null;
  } catch {
    return null;
  }
};

/** The command decides what stands at the place of its copy, so nothing but a file is opened there. */
export function readFileAt(path: string): FileNow {
  const stamp = stampOf(path);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = fstatSync(fd);
    if (stamp === null || !st.isFile()) throw new Error('that is no settings file');
    if (st.size > freemem() / MEMORY_SHARE) throw new Error(`there is not enough memory free for ${Math.ceil(st.size / 1024 ** 2).toLocaleString('en-US')} MB of settings`);
    return { text: readFileSync(fd), stamp };
  } finally {
    closeSync(fd);
  }
}

/**
 * Git's own lock for a settings file: whoever makes `<file>.lock` may write. Throws while another program has it. If `use`
 * returns text, it becomes the file, and the stamp of that is returned.
 */
function whileLocked(file: string, use: () => Buffer | undefined): string | null {
  const lock = `${file}.lock`;
  const fd = openSync(lock, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    const text = use();
    if (text) {
      writeFileSync(fd, text);
      const stamp = stampOf(lock);
      renameSync(lock, file);
      return stamp;
    }
  } catch (err) {
    rmSync(lock, { force: true });
    throw err;
  } finally {
    closeSync(fd);
  }
  rmSync(lock, { force: true });
  return null;
}

/** Writes over the text of a file. A new file in its place would take the protection off it in every running sandbox. */
function writeOver(path: string, text: Buffer, before: Buffer): void {
  const fd = openSync(path, constants.O_WRONLY | constants.O_NOFOLLOW);
  const write = (what: Buffer): void => {
    for (let at = 0; at < what.length;) at += writeSync(fd, what, at, what.length - at, at);
    ftruncateSync(fd, what.length);
  };
  try {
    write(text);
  } catch (err) {
    write(before);
    throw err;
  } finally {
    closeSync(fd);
  }
}

export class GitSettingsCopy {
  /** The settings the copy began with, with what has been saved since. */
  private known: Settings | undefined;
  private copyStamp: string | null = null;
  private realStamp: string | null = null;
  private refused: readonly string[] = [];
  private isShown = false;
  /** The folder that the command sees. What it doesn't see lies beside it, under the same name with an ending. */
  readonly folder: string;
  private readonly copy: string;

  constructor(dir: string, private readonly index: number, readonly file: string) {
    this.folder = join(dir, `git-${index}`);
    this.copy = join(this.folder, FILE_NAME);
  }

  /** The copies that a GoodVibes that is no longer running has left behind. */
  static leftIn(dir: string): readonly GitSettingsCopy[] {
    return readdirSync(dir).flatMap((name) => {
      const [, index] = /^git-(\d+)$/.exec(name) ?? [];
      try {
        return index ? [new GitSettingsCopy(dir, Number(index), readFileSync(join(dir, `${name}.of`), 'utf8'))] : [];
      } catch {
        // The command never started.
        rmSync(join(dir, name), { recursive: true, force: true });
        return [];
      }
    });
  }

  /** Saves what the commands of that GoodVibes have set. */
  static finishAbandoned(dir: string): readonly string[] {
    return GitSettingsCopy.leftIn(dir).flatMap((left) => {
      left.isShown = true;
      const notes = left.finish();
      left.remove();
      return notes;
    });
  }

  /** Makes the copy for the next command, or leaves the one of the last command if it is still right. */
  prepare(): boolean {
    this.isShown = false;
    try {
      if (!this.isRight()) this.write();
    } catch {
      this.remove();
      return false;
    }
    this.isShown = true;
    return true;
  }

  begin(): readonly Mount[] {
    if (!this.prepare()) return [];
    return [
      { kind: 'bind', source: this.folder, path: `${SHOWN_AT}/${this.index}`, folder: true },
      { kind: 'link', source: `${this.folder}.link`, path: this.file, folder: false },
    ];
  }

  private isRight(): boolean {
    return this.refused.length === 0
      && this.realStamp !== null && stampOf(this.file) === this.realStamp
      && this.copyStamp !== null && stampOf(this.copy) === this.copyStamp
      && readdirSync(this.folder).length === 1;
  }

  private write(): void {
    this.remove();
    const real = readFileAt(this.file);
    mkdirSync(this.folder, { mode: 0o700 });
    writeFileSync(this.copy, real.text, { mode: 0o600 });
    symlinkSync(`${SHOWN_AT}/${this.index}/${FILE_NAME}`, `${this.folder}.link`);
    writeFileSync(`${this.folder}.before`, real.text, { mode: 0o600 });
    writeFileSync(`${this.folder}.of`, this.file, { mode: 0o600 });
    this.known = undefined;
    this.refused = [];
    this.realStamp = real.stamp;
    this.copyStamp = stampOf(this.copy);
  }

  /** Saves what the command has set so far, and shows it what others have set meanwhile. */
  look(): void {
    if (!this.isShown) return;
    try {
      this.save();
      this.refresh();
    } catch {
      // Another program is changing them now, or the command is. It is tried again, at the latest when the command ends.
    }
  }

  /** Saves the rest once the command has ended. Returns what was not saved. */
  finish(): readonly string[] {
    if (!this.isShown) return [];
    const notes: string[] = [];
    try {
      this.save();
    } catch (err) {
      const isLocked = err instanceof Error && 'code' in err && err.code === 'EEXIST';
      notes.push(`The new settings for Git in ${this.file} could not be saved: ${isLocked ? `${this.file}.lock is there, so another program is changing them` : err instanceof Error ? err.message : String(err)}.`);
      this.copyStamp = null;
    }
    if (this.refused.length > 0) {
      const others = this.refused.length - NAMED_SETTINGS;
      const names = this.refused.slice(0, NAMED_SETTINGS).join(', ') + (others > 0 ? ` and ${others.toLocaleString('en-US')} more` : '');
      notes.push(`${this.file} is protected: ${names} ${this.refused.length > 1 ? 'were' : 'was'} not saved.`);
    }
    return notes;
  }

  remove(): void {
    for (const ending of ['', '.of', '.before', '.link', '.next', '.never', '.hooks']) rmSync(`${this.folder}${ending}`, { recursive: true, force: true });
  }

  private save(): void {
    const stamp = stampOf(this.copy);
    if (stamp !== null && stamp === this.copyStamp) return;
    const now = readFileAt(this.copy);
    const next = `${this.folder}.next`;
    writeFileSync(next, now.text, { mode: 0o600 });
    const known = (this.known ??= settingsIn(`${this.folder}.before`));
    const { saved, refused } = sortChanges(known, settingsIn(next), (branch) => this.hasBranch(branch));
    if (saved.size > 0) {
      const before = this.store(saved);
      if (before === this.realStamp) this.realStamp = stampOf(this.file);
      for (const [key, values] of saved) {
        if (values.length > 0) known.set(key, values);
        else known.delete(key);
      }
      // After a crash, what is saved now isn't saved again.
      writeFileSync(`${this.folder}.before`, now.text);
    }
    this.refused = refused;
    this.copyStamp = now.stamp;
  }

  /**
   * Changes the real file for a Git that could not: only what is saved for a command at all. The copy follows. Returns the
   * branches it was about.
   */
  change(edit: (settings: Settings) => void): readonly string[] {
    const before = settingsIn(this.file);
    const now = new Map(before);
    edit(now);
    const { saved } = sortChanges(before, now, (branch) => this.hasBranch(branch));
    if (saved.size > 0) this.store(saved);
    return [...new Set([...saved.keys()].map((key) => ofBranch(key)?.[0] ?? ''))];
  }

  /** Puts these values into the real file. Returns the stamp it had before. */
  private store(saved: Settings): string {
    const next = `${this.folder}.next`;
    let before = '';
    whileLocked(this.file, () => {
      const real = readFileAt(this.file);
      before = real.stamp;
      writeFileSync(next, real.text, { mode: 0o600 });
      for (const [name, values] of saved) {
        const key = name.replace(/pushremote$/, 'pushRemote');
        const [first, ...others] = values;
        if (first === undefined || first === null) {
          askGit('config', '--file', next, '--unset-all', key);
          continue;
        }
        const isDone = askGit('config', '--file', next, '--replace-all', key, first) !== null
          && others.every((value) => askGit('config', '--file', next, '--add', key, value ?? '') !== null);
        if (!isDone) throw new Error(`Git can not write ${key}`);
      }
      writeOver(this.file, readFileSync(next), real.text);
      return undefined;
    });
    return before;
  }

  private refresh(): void {
    const stamp = stampOf(this.file);
    if (stamp === null || stamp === this.realStamp) return;
    const real = readFileAt(this.file);
    const fresh = whileLocked(this.copy, () => (stampOf(this.copy) === this.copyStamp ? real.text : undefined));
    if (fresh === null) return;
    writeFileSync(`${this.folder}.before`, real.text);
    this.known = undefined;
    this.copyStamp = fresh;
    this.realStamp = real.stamp;
  }

  private hasBranch(name: string): boolean {
    return askGit('--git-dir', dirname(this.file), 'show-ref', '--verify', '--quiet', `refs/heads/${name}`) !== null;
  }
}
