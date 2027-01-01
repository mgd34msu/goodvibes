import {
  chmodSync, closeSync, constants, copyFileSync, fchmodSync, fstatSync, futimesSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, renameSync, symlinkSync, unlinkSync,
  writeFileSync, type FSWatcher,
} from 'node:fs';
import { basename, join } from 'node:path';
import { haveSameEntries } from './git-index.ts';
import { readFileAt } from './git-settings.ts';
import { openPlace } from './folder-handle.ts';
import type { LongStep, Steps } from './cooperative-scheduling.ts';
import { watchFolder } from './paths.ts';
import { removeAllSync, removeIfPossible } from './file-permission-repair.ts';

/**
 * The files that Git keeps directly in the folder of a repository, such as `index` and `HEAD`, for a command with Landlock
 * alone. To change one, Git makes a new file beside it. That can't be allowed there, because the settings and the hooks lie
 * in the same folder. So a Git that changes something works in the second folder of `git-command.ts`.
 *
 * Copies of the files are there from the moment such a Git starts until it has ended. For as long as it can change what is
 * checked out, GoodVibes has the lock of the index in the real folder, as Git itself would: another Git there says that it is
 * taken, and while another one has it, the Git of the command is shown it and says the same. What it has changed is then
 * put into the real folder, but never in the place of something that another program has changed since.
 *
 * Cleaning a repository and giving a branch another name go on meanwhile, as beside any Git. They put branches into the list of
 * the packed ones, and change `HEAD`. So a Git that can change that list where it is has a link to it, and what another program
 * changes in a copy's place comes into the copy.
 *
 * GoodVibes can be killed at any moment, and the command goes on. So `HEAD` comes last into the second folder and is the first
 * to go: without one it is no repository to Git, which then changes nothing. With one, everything else is there and is noted.
 * What a Git has changed by then is put into the real folder at the next start, once none works there any more.
 */

/** What a Git may change: only what belongs to branches, or also what is checked out. */
export type GitUse = 'branches' | 'all';

/** Folders that Git makes and deletes there while it is in the middle of something. */
const STATE_FOLDERS = new Set(['rebase-merge', 'rebase-apply', 'sequencer']);
/** What stands for all that is checked out. It comes into the real folder last, one after the other. */
const LAST = ['HEAD', 'index'];
const HEAD_LOCK = 'HEAD.lock';
/** The branches and tags that have no file of their own. */
const PACKED = 'packed-refs';
/** Git itself waits this long for the lock of a branch or of `HEAD` when it isn't told otherwise. */
const BRANCH_LOCK_WAIT_MS = 100;

/** Whether only a Git that changes what is checked out needs this one. An index can say that most of it is in another file. */
const isCheckedOut = (name: string): boolean => name === 'index' || name.startsWith('sharedindex.') || STATE_FOLDERS.has(name);

/** A handle on the place of a folder. Node has no name for the first one. */
const PLACE = 0o10000000 | constants.O_RDONLY | (constants.O_DIRECTORY ?? 0);

const codeOf = (err: unknown): unknown => (err instanceof Error && 'code' in err ? err.code : undefined);

const isThere = (path: string): boolean => lstatSync(path, { throwIfNoEntry: false }) !== undefined;
const isLink = (path: string): boolean => lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() === true;

const pause = new Int32Array(new SharedArrayBuffer(4));
const A_MOMENT: LongStep = {
  now: () => { Atomics.wait(pause, 0, 0, 1); },
  aside: () => new Promise((resolve) => setTimeout(resolve, 1)),
};

/**
 * A folder that is opened step by step, from one that the command can't put anything in the place of. A path that starts at
 * `at` stays in it, whatever the command moves or links meanwhile.
 */
export class OpenedFolder {
  readonly at: string;

  private constructor(private readonly fd: number) {
    this.at = `/proc/self/fd/${fd}`;
  }

  static open(top: string, inside = '', isMade = false): OpenedFolder {
    // The command of another session can have put something else there.
    let folder = new OpenedFolder(openPlace(top));
    for (const name of inside.split('/').filter(Boolean)) {
      const above = folder;
      try {
        const next = join(above.at, name);
        if (isMade && !isThere(next)) mkdirSync(next, { mode: 0o700 });
        folder = new OpenedFolder(openSync(next, PLACE | constants.O_NOFOLLOW));
      } finally {
        above.close();
      }
    }
    return folder;
  }

  /** Shows something by a link, unless there is something with this name. */
  link(to: string, name: string): void {
    if (!isThere(join(this.at, name))) symlinkSync(to, join(this.at, name));
  }

  close(): void {
    closeSync(this.fd);
  }
}

/** Another text for everything else that could stand there. Null for nothing. */
type Stamp = string | null;

function stampOf(path: string): Stamp {
  const st = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!st) return null;
  if (st.isSymbolicLink()) return `link ${readlinkSync(path)}`;
  if (st.isDirectory()) return `folder ${readdirSync(path).sort().map((name) => `${name} ${stampOf(join(path, name))}\n`).join('')}`;
  return `${st.isFile() ? 'file' : 'other'} ${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}`;
}

/** Nothing if there is nothing. The command decides what stands in its folder, so no link in there is followed. */
function copyTo(to: string, from: string): void {
  const link = lstatSync(from, { throwIfNoEntry: false })?.isSymbolicLink() ? readlinkSync(from) : undefined;
  // Git once made its `HEAD` like that.
  if (link?.startsWith('refs/')) return symlinkSync(link, to);
  let fd: number;
  try {
    fd = openSync(from, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (err) {
    if (codeOf(err) === 'ENOENT') return;
    throw err;
  }
  let copy: number | undefined;
  try {
    const [st, at] = [fstatSync(fd, { bigint: true }), `/proc/self/fd/${fd}`];
    if (st.isDirectory()) {
      mkdirSync(to, { mode: 0o700 });
      copy = openSync(to, constants.O_RDONLY | constants.O_NOFOLLOW | (constants.O_DIRECTORY ?? 0));
      for (const entry of readdirSync(at, { withFileTypes: true })) {
        if (entry.isFile() || entry.isDirectory()) copyTo(join(`/proc/self/fd/${copy}`, entry.name), join(at, entry.name));
      }
    } else if (st.isFile()) {
      copy = openSync(to, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
      copyFileSync(at, `/proc/self/fd/${copy}`, constants.COPYFILE_FICLONE);
      // Git takes a file as unchanged if it was changed before the index and looks the same. So a copy of an index must not
      // seem newer than it is. Times are given in seconds here, which is a little less than exact.
      const seconds = Number(st.mtimeNs / 1000n - 1n) / 1e6;
      futimesSync(copy, seconds, seconds);
    } else {
      throw new Error('that is no file');
    }
    fchmodSync(copy, Number(st.mode & 0o777n));
  } finally {
    closeSync(fd);
    if (copy !== undefined) closeSync(copy);
  }
}

/** Whether the same stands in both. */
function isEqual(a: string, b: string): boolean {
  const [x, y] = [lstatSync(a, { throwIfNoEntry: false }), lstatSync(b, { throwIfNoEntry: false })];
  if (!x || !y) return x === y;
  if (x.isSymbolicLink() && y.isSymbolicLink()) return readlinkSync(a) === readlinkSync(b);
  if (x.isDirectory() && y.isDirectory()) {
    const names = readdirSync(a);
    return names.length === readdirSync(b).length && names.every((name) => isEqual(join(a, name), join(b, name)));
  }
  return x.isFile() && y.isFile() && x.size === y.size && readFileAt(a).text.equals(readFileAt(b).text);
}

/** The lines about each branch and tag. */
function packedRefs(file: string): { readonly head: string; readonly refs: Map<string, string> } {
  const refs = new Map<string, string>();
  let [head, last] = ['', ''];
  for (const line of isThere(file) ? readFileAt(file).text.toString('latin1').split(/(?<=\n)/) : []) {
    if (line.startsWith('#')) head += line;
    else if (line.startsWith('^')) refs.set(last, `${refs.get(last) ?? ''}${line}`);
    else refs.set(last = line.slice(line.indexOf(' ') + 1).trimEnd(), line);
  }
  return { head, refs };
}

/** Whether this process waits for another one that it has started, such as a hook or an editor. */
function hasChild(pid: number): boolean {
  try {
    return readFileSync(`/proc/${pid}/task/${pid}/children`, 'utf8').trim() !== '';
  } catch {
    return true;
  }
}

/** The Git that watches a worktree for the others. It only ends when somebody ends it. */
export const GIT_THAT_STAYS = 'fsmonitor--daemon';

/** Whether a Git works in a second folder of this command. Other programs that it has started, such as an agent for keys, may stay. */
export function isGitAtWork(dir: string): boolean {
  const told = `GIT_DIR=${Buffer.from(dir).toString('latin1')}/git-`;
  return readdirSync('/proc').some((pid) => {
    if (!/^\d+$/.test(pid)) return false;
    try {
      const read = (what: string): string => readFileSync(`/proc/${pid}/${what}`, 'latin1');
      return read('environ').includes(told) && read('comm').startsWith('git') && !read('cmdline').includes(GIT_THAT_STAYS);
    } catch {
      return false; // It has ended, or is somebody else's
    }
  });
}

interface Same {
  readonly real: Stamp;
  readonly copy: Stamp;
}

const NEITHER: Same = { real: null, copy: null };

/** Which folders belong together. */
export interface GitPlaces {
  /** The one of the repository, and the second one of it. The command can't put anything in the place of them. */
  readonly real: string;
  readonly folder: string;
  /** For a linked worktree, where its folder is in each of the two. */
  readonly insideReal?: string;
  readonly insideFolder?: string;
  /** What the names of the files begin with in which GoodVibes notes something. The command can't reach them. */
  readonly notes: string;
  /** Whether the command must not change what has this name. */
  readonly isClosed: (name: string) => boolean;
}

/** Those that have the locks of a folder. */
const holders = new Map<string, GitFiles>();

export class GitFiles {
  /** The real folder, and the two as they were opened. */
  private readonly real: string;
  private readonly there: OpenedFolder;
  private readonly here: OpenedFolder;
  /** The Gits that work in the second folder now, by their process. */
  private readonly users = new Map<number, GitUse>();
  /** Each file as it was when both sides had the same one. */
  private readonly same = new Map<string, Same>();
  /** The same for those that are just being put back, once that is done. */
  private readonly coming = new Map<string, Same>();
  /** The locks of others that the command is shown. */
  private readonly shown = new Map<string, Stamp>();
  private readonly notes = new Set<string>();
  /** Where its locks are noted. For those that are left in a folder, that is another file: `AFTER_END` still knows the first one. */
  private lockNote = 'locks';
  /** `HEAD` is with the notes, so that no Git begins to work in the second folder. */
  private isTaken = false;
  /** Those that could not come into the real folder yet because others had the lock. */
  private readonly waiting = new Set<string>();
  /** From the first Git on: hears what other programs change in the real folder. */
  private watcher: FSWatcher | undefined;

  private constructor(private readonly places: GitPlaces) {
    this.real = join(places.real, places.insideReal ?? '');
    this.there = OpenedFolder.open(places.real, places.insideReal);
    try {
      this.here = OpenedFolder.open(places.folder, places.insideFolder, true);
    } catch (err) {
      this.there.close();
      throw err;
    }
  }

  /** For a new command. */
  static make(places: GitPlaces): GitFiles {
    const files = new GitFiles(places);
    writeFileSync(files.noteOn('files'), '[]', { mode: 0o600 });
    return files;
  }

  /**
   * The ones that a command of a GoodVibes that is no longer running had, if it had any. No Git can begin to work there now.
   * `takeOver` or `leave` comes next, once it is known whether one still does.
   */
  static leftIn(places: GitPlaces): GitFiles | undefined {
    if (!isThere(`${places.notes}.files`)) return undefined;
    const files = new GitFiles(places);
    const [head, taken] = [join(files.here.at, 'HEAD'), files.noteOn('HEAD')];
    if (isThere(head) && !isThere(taken)) renameSync(head, taken);
    files.isTaken = true;
    return files;
  }

  /** Reads what is noted about them. `finish` puts what has changed into the real folder. */
  takeOver(): void {
    this.release();
    this.lockNote = 'again';
    this.release();
    if (!isThere(this.copyOf('HEAD'))) {
      // No Git has worked with what is there, or it is in the real folder already.
      for (const name of readdirSync(this.here.at)) if (this.isOne(name)) removeAllSync(this.copyOf(name));
      return;
    }
    const noted: unknown = JSON.parse(readFileSync(this.noteOn('files'), 'utf8'));
    for (const entry of Array.isArray(noted) ? noted as readonly unknown[] : []) {
      const [name, ...stamps] = Array.isArray(entry) ? entry as readonly unknown[] : [];
      const [ofReal = null, ofCopy = null, nextReal = null, nextCopy = null] = stamps.map((stamp) => (typeof stamp === 'string' ? stamp : null));
      if (typeof name !== 'string') continue;
      const now = stamps.length > 2 ? stampOf(join(this.there.at, name)) : undefined;
      // It was in its place already, and only the note about it wasn't. Or it was a folder, and the old one had just gone.
      if (now === nextReal) this.same.set(name, { real: nextReal, copy: nextCopy });
      else this.same.set(name, { real: now === null && ofReal?.startsWith('folder ') ? null : ofReal, copy: ofCopy });
    }
  }

  /** Lets the command go on with them. */
  leave(): void {
    const head = join(this.here.at, 'HEAD');
    if (isThere(this.noteOn('HEAD')) && !isThere(head)) renameSync(this.noteOn('HEAD'), head);
    this.close();
  }

  private copyOf(name: string): string {
    return this.isTaken && name === 'HEAD' ? this.noteOn(name) : join(this.here.at, name);
  }

  /** Whether this is one of them, going by what is there. */
  isOne(name: string): boolean {
    if (/\.(?:lock|goodvibes)$/.test(name) || this.places.isClosed(name)) return false;
    if (name === 'HEAD' || STATE_FOLDERS.has(name)) return true;
    const st = lstatSync(join(this.there.at, name), { throwIfNoEntry: false }) ?? lstatSync(join(this.here.at, name), { throwIfNoEntry: false });
    return st ? st.isFile() : this.same.has(name);
  }

  /** Shows everything else that is in the real folder by links. */
  linkOthers(except: readonly string[] = []): void {
    for (const name of readdirSync(this.there.at)) {
      if (!name.endsWith('.lock') && !except.includes(name) && !this.isOne(name)) this.here.link(join(this.real, name), name);
    }
  }

  /**
   * For a Git that starts, before it goes on. False if it has to wait because another one has the lock. `isLast`: it has
   * waited for as long as Git does. A command of GoodVibes is waited for until it has ended, unless a hook or an editor runs.
   * `canPack`: it can change the list of packed branches in the real folder.
   */
  begin(pid: number, use: GitUse, isLast: boolean, canPack = false): boolean {
    const holder = holders.get(this.real);
    if (use === 'all' && holder !== this && !this.takeLock()) {
      if (!isLast || (holder && ![...holder.users].some(([user, its]) => its === 'all' && hasChild(user)))) return false;
      this.show('index.lock');
    }
    this.users.set(pid, use);
    try {
      this.listen();
      // Others have that one only for a moment, and Git waits for it when it needs it. `takeNews` says when it is gone.
      if (this.watcher && isThere(join(this.there.at, HEAD_LOCK))) this.show(HEAD_LOCK);
      if (this.places.insideReal === undefined) this.showPacked(canPack);
      this.fill(use);
    } catch (err) {
      // Git must not take what is missing for something that nobody has. Without this one it does nothing at all.
      removeIfPossible(join(this.here.at, 'HEAD'));
      this.same.delete('HEAD');
      this.notes.add(`A Git of the command could not work in ${this.real} (${err instanceof Error ? err.message : String(err)}).`);
    }
    return true;
  }

  /** Once a Git has ended. Whether it has worked here. */
  end(pid: number): boolean {
    if (!this.users.delete(pid)) return false;
    // Not in the middle of a larger change that a Git makes by starting others.
    if (!this.isChanging()) this.giveBack();
    return true;
  }

  /** Before `finish`: others only have a lock for a moment, but may need what else GoodVibes does for them to be done with it. */
  *waitForLocks(): Steps<void> {
    const until = performance.now() + BRANCH_LOCK_WAIT_MS;
    const isWaiting = (): boolean => {
      try {
        return [...this.same].some(([name, { copy }]) => isThere(`${join(this.there.at, name)}.lock`)
          && !(name === 'index' && holders.get(this.real) === this) && stampOf(this.copyOf(name)) !== copy);
      } catch {
        // The command has closed the folder. Only after this, it is opened again.
        return false;
      }
    };
    while (isWaiting() && performance.now() < until) yield A_MOMENT;
  }

  /** Once the command has ended. Returns what the person or the model should know, and the names that are kept here for now. */
  finish(): { readonly notes: readonly string[]; readonly late: ReadonlyMap<string, unknown> } {
    this.users.clear();
    const late = this.giveBack();
    this.close();
    return { notes: [...this.notes], late };
  }

  private listen(): void {
    if (this.watcher) return;
    try {
      this.watcher = watchFolder(this.real, {}, () => this.takeNews());
      this.watcher.on('error', () => this.stopListening());
    } catch {
      // The person's programs watch as many folders already as the system lets them.
    }
  }

  private stopListening(): void {
    this.watcher?.close();
    this.watcher = undefined;
    this.hide(HEAD_LOCK);
  }

  private isChanging(): boolean {
    return [...this.users.values()].includes('all');
  }

  /** What another program has changed comes into the copy at once, unless a Git here has changed that. Bun names only the first of several files. */
  private takeNews(): void {
    const isLocked = (name: string): boolean => isThere(`${join(this.there.at, name)}.lock`);
    try {
      if (!isLocked('HEAD')) this.hide(HEAD_LOCK);
      if (this.waiting.size > 0 && !this.isChanging() && ![...this.waiting].some(isLocked)) this.giveBack();
      if (this.users.size === 0) return;
      if (this.places.insideReal === undefined && this.take(PACKED)) this.note();
      // Without one, no Git works here (see `begin`).
      if (this.same.has('HEAD')) this.take('HEAD');
    } catch {
      // It is being changed again.
    }
  }

  private close(): void {
    this.stopListening();
    this.there.close();
    this.here.close();
  }

  private noteOn(what: string): string {
    return `${this.places.notes}.${what}`;
  }

  /** Before they are made, so that they are found if GoodVibes is killed (see `git-reports.ts`). */
  private noteLocks(names: Iterable<string>): void {
    const next = this.noteOn('next');
    writeFileSync(next, Array.from(names, (name) => `${join(this.real, name)}.lock\n`).join(''), { mode: 0o600 });
    renameSync(next, this.noteOn(this.lockNote));
  }

  /** Whose it is has to stand in it from the first moment on, or it would stay there for good if GoodVibes is killed just then. */
  private lock(name: string): void {
    const lock = `${join(this.there.at, name)}.lock`;
    const [next, owner] = [`${lock}.goodvibes`, `${this.noteOn(this.lockNote)}\n`];
    removeIfPossible(next);
    writeFileSync(next, owner, { flag: 'wx', mode: 0o600 });
    try {
      linkSync(next, lock);
    } catch (err) {
      // Some drives know no second names.
      if (!['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EMLINK'].includes(String(codeOf(err)))) throw err;
      writeFileSync(lock, owner, { flag: 'wx', mode: 0o600 });
    } finally {
      removeIfPossible(next);
    }
  }

  /** The one of the index. False if somebody else has it. */
  private takeLock(): boolean {
    this.noteLocks(['index']);
    try {
      this.lock('index');
    } catch (err) {
      if (codeOf(err) === 'EEXIST') return this.release(), false;
    }
    holders.set(this.real, this);
    return true;
  }

  private release(): void {
    const owner = this.noteOn(this.lockNote);
    let noted = '';
    try {
      noted = readFileSync(owner, 'utf8');
    } catch {
      // There are none.
    }
    for (const line of noted.split('\n').filter(Boolean)) {
      const lock = join(this.there.at, basename(line));
      if (this.isTaken) for (const left of [`${lock}.goodvibes`, `${lock.slice(0, -'.lock'.length)}.goodvibes`]) removeIfPossible(left);
      try {
        if (readFileAt(lock).text.toString() === `${owner}\n`) unlinkSync(lock);
      } catch {
        // It is gone.
      }
    }
    removeIfPossible(owner);
    if (holders.get(this.real) === this) holders.delete(this.real);
  }

  private show(name: string): void {
    const copy = join(this.here.at, name);
    if (isThere(copy)) return;
    writeFileSync(copy, '', { flag: 'wx', mode: 0o600 });
    this.shown.set(name, stampOf(copy));
  }

  /** Unless something else stands there now. */
  private hide(name: string): void {
    const [copy, stamp] = [join(this.here.at, name), this.shown.get(name)];
    if (stamp !== undefined && stampOf(copy) === stamp) removeIfPossible(copy);
    this.shown.delete(name);
  }

  /** Git itself makes a new list beside the one that such a link leads to. It is there before the list is. */
  private showPacked(canPack: boolean): void {
    if (!canPack && isLink(join(this.here.at, PACKED))) unlinkSync(join(this.here.at, PACKED));
    else if (canPack && !this.same.has(PACKED)) this.here.link(join(this.real, PACKED), PACKED);
  }

  /** Copies everything that Git may change, unless it is there. */
  private fill(use: GitUse): void {
    for (const name of STATE_FOLDERS) {
      // Git would not make a folder where a link for reading still stands.
      const copy = join(this.here.at, name);
      if (use === 'all' && isLink(copy) && !isThere(join(this.there.at, name))) unlinkSync(copy);
    }
    const others = [...new Set([...this.same.keys(), ...readdirSync(this.there.at)])].filter((name) => name !== 'HEAD' && this.isOne(name));
    let isNoted = false;
    for (const name of [...others, 'HEAD']) {
      if (!this.same.has(name) && use === 'branches' && isCheckedOut(name)) {
        // To be read. Git can't change it by way of a link.
        this.here.link(join(this.real, name), name);
      } else if (this.take(name)) isNoted = name === 'HEAD';
    }
    if (!isNoted) this.note();
  }

  /** Copies one of them, unless it is there. Then `HEAD` is noted, and with it all that came before. */
  private take(name: string): boolean {
    const [real, copy, last, next] = [join(this.there.at, name), join(this.here.at, name), this.same.get(name), this.noteOn('next')];
    if (name === PACKED && isLink(copy)) return false;
    const now = stampOf(real);
    // If both have changed, `giveBack` says what becomes of it. The same goes for one that a Git here has made.
    if (last ? now === last.real || stampOf(copy) !== last.copy : now === null || (isThere(copy) && !isLink(copy))) return false;
    removeIfPossible(next);
    copyTo(next, real);
    const [stamp, had] = [stampOf(next), lstatSync(copy, { throwIfNoEntry: false })];
    if (name === PACKED) {
      removeIfPossible(this.noteOn(name));
      copyTo(this.noteOn(name), next);
    } else if (name === 'index') {
      this.keepIndex(real, next);
    } else if (name === 'HEAD') {
      this.same.set(name, { real: now, copy: stamp });
      this.note();
    }
    if (had && (stamp === null || had.isDirectory())) removeAllSync(copy);
    if (stamp !== null) renameSync(next, copy);
    this.same.set(name, { real: now, copy: stamp });
    return true;
  }

  /** To tell later what another program has changed in it. Git always makes a new file for it, so a second name keeps the old one. */
  private keepIndex(real: string, copy: string): void {
    const kept = this.noteOn('index');
    removeIfPossible(kept);
    try {
      linkSync(real, kept);
    } catch {
      // It is on another drive, there is none, or the drive knows no second names.
      copyTo(kept, copy);
    }
  }

  /** Whether another program has only noted in the index when files were last changed, as `git status` does. */
  private isSameIndex(real: string, last: Stamp): boolean {
    const [kept, inode] = [this.noteOn('index'), (stamp: Stamp) => /^file \d+:\d+:/.exec(stamp ?? '')?.[0]];
    const now = stampOf(kept);
    // Not every program makes a new file for it. Then the second name leads to what has been changed.
    if (now === null || (now !== last && inode(now) === inode(last))) return false;
    const copy = this.noteOn('index.now');
    removeIfPossible(copy);
    try {
      copyTo(copy, real);
      return haveSameEntries(this.real, kept, copy);
    } finally {
      removeIfPossible(copy);
    }
  }

  private note(): void {
    const next = this.noteOn('files.next');
    const entries = [...new Set([...this.same.keys(), ...this.coming.keys()])].map((name) => {
      const [{ real, copy }, coming] = [this.same.get(name) ?? NEITHER, this.coming.get(name)];
      return [name, real, copy, ...(coming ? [coming.real, coming.copy] : [])];
    });
    writeFileSync(next, JSON.stringify(entries), { mode: 0o600 });
    renameSync(next, this.noteOn('files'));
  }

  /** Puts what has changed into the real folder. Returns the names for which that isn't possible now, with the reason. */
  private giveBack(): ReadonlyMap<string, unknown> {
    const late = new Map<string, unknown>();
    const isHolding = holders.get(this.real) === this;
    this.waiting.clear();
    try {
      const names = [...new Set([...this.same.keys(), ...readdirSync(this.here.at)])].filter((name) => this.isOne(name));
      const changed = names.flatMap((name) => {
        const [last, now] = [this.same.get(name) ?? NEITHER, stampOf(this.copyOf(name))];
        // Without a `HEAD` there is no repository any more.
        return now === last.copy || (now === null && name === 'HEAD') || now?.startsWith('link /') ? [] : [{ name, last, now }];
      });
      // Everything beside it first, so that a full disk doesn't leave half of it there.
      const next = (name: string): string => `${join(this.there.at, name)}.goodvibes`;
      try {
        if (changed.length > 0) this.noteLocks(new Set(['index', ...changed.map(({ name }) => name)]));
        for (const { name, now } of changed) {
          removeIfPossible(next(name));
          copyTo(next(name), this.copyOf(name));
          this.coming.set(name, { real: stampOf(next(name)), copy: now });
        }
        if (changed.length > 0) this.note();
        for (const change of changed.sort((a, b) => LAST.indexOf(a.name) - LAST.indexOf(b.name))) {
          try {
            // The one belongs to the other.
            if (change.name === 'index' && late.has('HEAD')) throw late.get('HEAD');
            this.put(change.name, next(change.name), change.last, change.now, isHolding && change.name === 'index');
          } catch (err) {
            late.set(change.name, err);
            if (codeOf(err) === 'EEXIST') this.waiting.add(change.name);
          }
        }
      } catch (err) {
        for (const { name } of changed) late.set(name, err);
      } finally {
        this.coming.clear();
        for (const { name } of changed) removeIfPossible(next(name));
      }
      if (late.size === 0) this.tidyUp(names);
      if (this.users.size === 0) {
        for (const name of [...this.shown.keys()]) this.hide(name);
      }
      if (changed.length > 0 || this.users.size === 0) this.note();
    } catch (err) {
      // The command has closed the folder to itself.
      late.set('index', err);
    } finally {
      this.release();
    }
    return late;
  }

  /** Once everything is in the real folder: no Git may begin with copies that somebody has changed there meanwhile. */
  private tidyUp(names: readonly string[]): void {
    if (this.users.size === 0) {
      for (const name of new Set(['HEAD', ...names])) {
        removeAllSync(this.copyOf(name));
        this.same.delete(name);
      }
      return;
    }
    // A Git is still there that only reads what is checked out.
    const old = names.filter((name) => isCheckedOut(name) && this.same.delete(name));
    if (old.length === 0) return;
    this.note();
    const next = this.noteOn('next');
    for (const name of old) {
      const [copy, isGone] = [join(this.here.at, name), !isThere(join(this.there.at, name))];
      if (isGone || lstatSync(copy, { throwIfNoEntry: false })?.isDirectory()) removeAllSync(copy);
      if (isGone) continue;
      removeIfPossible(next);
      symlinkSync(join(this.real, name), next);
      renameSync(next, copy);
    }
  }

  /** Puts what is at `next` in the place of the real one, as Git does it: whoever makes `<file>.lock` may do that. */
  private put(name: string, next: string, last: Same, copy: Stamp, isLocked: boolean): void {
    const [real, lock] = [join(this.there.at, name), `${join(this.there.at, name)}.lock`];
    if (!isLocked) this.lock(name);
    try {
      let isDeleted = copy === null;
      const now = stampOf(real);
      if (now !== last.real) {
        if (isEqual(real, next)) {
          this.same.set(name, { real: now, copy });
          return;
        }
        if (name === PACKED) {
          this.mergePackedRefs(next, real);
          isDeleted = false;
        } else if (name !== 'index' || !this.isSameIndex(real, last.real)) {
          this.notes.add(`Another program has changed ${join(this.real, name)} meanwhile, so what a Git of the command has written there was not saved.`);
          // The next Git finds what the other program has written.
          this.same.set(name, { real: '', copy });
          return;
        }
      }
      const stamp = stampOf(next);
      if (stamp === null && !isDeleted) throw new Error('what is new of it has gone');
      if (isDeleted || lstatSync(real, { throwIfNoEntry: false })?.isDirectory()) removeAllSync(real);
      if (!isDeleted) renameSync(next, real);
      this.same.set(name, { real: stamp, copy });
    } finally {
      if (!isLocked) unlinkSync(lock);
    }
  }

  /** Each branch and tag stands for itself: makes one list of what the command has changed in it, and what others have. */
  private mergePackedRefs(next: string, real: string): void {
    const [before, now, { head, refs }] = [packedRefs(this.noteOn(PACKED)).refs, packedRefs(next).refs, packedRefs(real)];
    for (const name of new Set([...before.keys(), ...now.keys()])) {
      const [had, has] = [before.get(name), now.get(name)];
      if (had === has || refs.get(name) !== had) continue;
      if (has === undefined) refs.delete(name);
      else refs.set(name, has);
    }
    const merged = this.noteOn('next');
    removeIfPossible(merged);
    writeFileSync(merged, head + [...refs].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, lines]) => lines).join(''), { encoding: 'latin1', mode: 0o600 });
    chmodSync(merged, (lstatSync(real, { throwIfNoEntry: false })?.mode ?? 0o644) & 0o777);
    removeAllSync(next);
    copyTo(next, merged);
  }
}
