/*
 * The database of a browser is read where it lies while the browser goes on: it is neither locked nor waited for, and only
 * what the browser hasn't put into it yet is copied.
 */
import { constants, Database } from 'bun:sqlite';
import { closeSync, copyFileSync, existsSync, fstatSync, linkSync, lstatSync, mkdirSync, readSync, realpathSync, rmSync } from 'node:fs';
import { basename, join } from 'node:path';
import { cloneFile, isDiskFull, openInPlace, unfinishedName, whyDiskFull, whyNoRoom } from '@goodvibes/sandbox';

/** How often it is read at most when the browser has changed it each time meanwhile. Only one that writes without any pause for seconds comes to that. */
const MOST_ROUNDS = 30;
/** The second file begins with this many bytes, which change when SQLite fills it from the beginning again. */
const WAL_HEAD_BYTES = 32;

const changedMeanwhile = Symbol('changed meanwhile');
type MaybeChanged<T> = T | typeof changedMeanwhile;

/** Opens a file of a browser. Some people have its folder elsewhere, for example in memory, and a link in its place. */
export function openBrowserFile(path: string): number {
  const fd = openInPlace(realpathSync(path));
  if (fstatSync(fd).isFile()) return fd;
  closeSync(fd);
  throw new Error('it is no file');
}

/** What a file looks like now. That changes as soon as the browser writes to it. Empty when it is missing or empty. */
function stateOf(path: string): string {
  const s = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  return s?.isFile() && s.size > 0n ? `${s.dev} ${s.ino} ${s.size} ${s.mtimeNs}` : '';
}

function headOf(path: string, bytes: number): Buffer {
  const fd = openInPlace(realpathSync(path));
  try {
    const head = Buffer.alloc(bytes);
    return head.subarray(0, readSync(fd, head, 0, bytes, 0));
  } finally {
    closeSync(fd);
  }
}

/**
 * The number that SQLite gave the change that is underway, or was when the browser ended without warning. Empty when there
 * is none: after a change the browser leaves the file empty, or with zeros at its start.
 */
function changeIn(journal: string): string {
  const head = stateOf(journal) === '' ? undefined : headOf(journal, 16);
  return head?.[0] ? head.toString('hex', 12) : '';
}

function works(what: () => void): boolean {
  try {
    what();
    return true;
  } catch {
    return false;
  }
}

const whyNotCopied = (noRoom: string): string => `the browser is using it, so it has to be copied first, and ${noRoom}`;

/** Takes neither time nor room where the file system can keep a file a second time. `to` is in a new folder in `ownFolder`. */
function copy(from: string, to: string, ownFolder: string): void {
  if (cloneFile(from, to)) return;
  const noRoom = whyNoRoom(ownFolder, lstatSync(from).size);
  if (noRoom !== undefined) throw new Error(whyNotCopied(noRoom));
  copyFileSync(from, to);
}

/** Has the system keep a file in memory. SQLite asks for one page after the other, and from the disk that takes ten times as long. */
function fetchWhole(path: string): void {
  const fd = openInPlace(realpathSync(path));
  try {
    const piece = Buffer.allocUnsafe(2 ** 20);
    while (readSync(fd, piece) > 0);
  } finally {
    closeSync(fd);
  }
}

/** `isChanged` is asked when it was read: then what was found, or why it failed, may only come from the change. */
function readWith<T>(path: string, open: () => Database, read: (db: Database) => T, isChanged: () => boolean): MaybeChanged<T> {
  try {
    fetchWhole(path);
    const db = open();
    try {
      const result = read(db);
      return isChanged() ? changedMeanwhile : result;
    } finally {
      db.close();
    }
  } catch (err) {
    if (isChanged()) return changedMeanwhile;
    throw err;
  }
}

/** `how` SQLite opens the file: without locks, because the browser may keep it locked all the time. */
const openAt = (path: string, how: string): Database =>
  new Database(`file:${encodeURI(path).replace(/[?#]/g, encodeURIComponent)}?${how}`, constants.SQLITE_OPEN_READONLY | constants.SQLITE_OPEN_URI);

/** `inPlace`: not from a copy, unless that costs nothing. */
function readOnce<T>(path: string, ownFolder: string, inPlace: boolean, read: (db: Database) => T): MaybeChanged<T> {
  const [wal, journal] = [`${path}-wal`, `${path}-journal`];
  const state = (): string => [path, wal, journal].map(stateOf).join(' | ');
  const before = state();
  const change = changeIn(journal);
  const isHalfDone = change !== '';
  const hasLatest = !isHalfDone && stateOf(wal) !== '';
  if (inPlace && !isHalfDone && !hasLatest) return readWith(path, () => openAt(path, 'immutable=1'), read, () => state() !== before);

  const folder = join(ownFolder, unfinishedName('history'));
  const own = join(folder, 'copy');
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  try {
    if (!hasLatest) {
      copy(path, own, ownFolder);
      if (isHalfDone) copyFileSync(journal, `${own}-journal`);
      // While it is one and the same change, the journal has all that was there before it, however far the change has come.
      if (isHalfDone ? changeIn(journal) !== change : state() !== before) return changedMeanwhile;
      // SQLite undoes what was only half done, which it can't in a file that belongs to the browser.
      return readWith(own, () => (isHalfDone ? new Database(own) : openAt(own, 'immutable=1')), read, () => false);
    }
    // The latest pages are only in the second file so far, and SQLite looks for that one beside the first. A second name for
    // the first one takes no room either.
    const [first, head] = [stateOf(path), headOf(wal, WAL_HEAD_BYTES)];
    const isLinked = inPlace && !cloneFile(path, own) && works(() => linkSync(path, own));
    if (stateOf(own) === '') copy(path, own, ownFolder);
    copyFileSync(wal, `${own}-wal`);
    if (stateOf(path) !== first || !headOf(wal, WAL_HEAD_BYTES).equals(head)) return changedMeanwhile;
    const open = (): Database => {
      const db = openAt(own, 'vfs=unix-none');
      db.exec('PRAGMA locking_mode = EXCLUSIVE');
      return db;
    };
    return readWith(own, open, read, () => isLinked && stateOf(path) !== first);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

/**
 * What `read` finds in a database of a browser. It must be done with the database when it comes back, and may be asked again.
 * What has to be copied goes into `ownFolder`. When that is on the same disk as the browser's folder, nothing large does as
 * long as the browser doesn't write.
 */
export function readBrowserDatabase<T>(path: string, ownFolder: string, read: (db: Database) => T): T {
  closeSync(openBrowserFile(path));
  // SQLite has its second file beside the real one.
  const real = realpathSync(path);
  for (let round = 0; round < MOST_ROUNDS; round += 1) {
    try {
      const result = readOnce(real, ownFolder, round === 0, read);
      if (result !== changedMeanwhile) return result as T;
    } catch (err) {
      if (isDiskFull(err)) throw new Error(whyNotCopied(whyDiskFull(err, ownFolder)));
      // The browser has deleted one of the two files beside it meanwhile.
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT' || !existsSync(real)) throw err;
    }
  }
  throw new Error(`the browser is writing to ${basename(path)} all the time`);
}
