/**
 * A file with several names (hard links) has to stay the same one, or the others go on with what it was before. So nothing takes
 * its place, as `putWholeIn` does it, but the new content is written into it. What it held and what it gets are whole on the
 * disk before that, in GoodVibes' own folder: when GoodVibes is ended in the middle, whoever looks next finishes it, and
 * when the new content can't be saved, the old one is put back. If the file isn't found any more, a conversation says so, and
 * both contents stay there.
 */
import {
  closeSync, constants, existsSync, fchmodSync, fstatSync, fsync, ftruncateSync, lstatSync, mkdirSync, mkdtempSync, openSync, read, readdirSync, readFileSync, renameSync,
  write, writeFileSync, type Stats,
} from 'node:fs';
import { rm } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { whyDiskFull } from './free-space.ts';
import { syncDirectoryBestEffort } from './fs-safety.ts';
import { openFolder, putWholeIn, TO_READ, type HeldFolder } from './folder-handle.ts';
import { Pace } from './cooperative-scheduling.ts';
import { inDataFolder } from './private-folder.ts';
import { isProcessRunning, serviceName } from './process-start.ts';

const [readSome, writeSome, syncFile] = [promisify(read), promisify(write), promisify(fsync)];

const AT_ONCE = 1024 * 1024;
/** A disk takes this much as a whole, also when the power goes, and the system no less from a program that is ended meanwhile. */
const SECTOR = 512;
const OWNER_WRITES = 0o200;

const codeOf = (err: unknown): string => (err instanceof Error && 'code' in err && typeof err.code === 'string' ? err.code : '');
/** Said by the system itself: what is told to a person already says why. */
const isFull = (err: unknown): boolean => ['ENOSPC', 'EDQUOT'].includes(codeOf(err));

interface Content {
  readonly size: number;
  /** Shorter only at the end. */
  readonly piece: (at: number, length: number) => Promise<Buffer>;
}

const inMemory = (bytes: Uint8Array): Content => ({
  size: bytes.byteLength,
  piece: async (at, length) => Buffer.from(bytes.buffer, bytes.byteOffset + at, Math.min(length, bytes.byteLength - at)),
});

const inFile = (fd: number): Content => ({
  size: fstatSync(fd).size,
  piece: async (at, length) => {
    const piece = Buffer.allocUnsafe(length);
    let filled = 0;
    for (let count = -1; count !== 0 && filled < length; filled += count) count = (await readSome(fd, piece, filled, length - filled, at + filled)).bytesRead;
    return piece.subarray(0, filled);
  },
});

async function copy(from: Content, to: number, start: number, end: number): Promise<void> {
  for (let at = start; at < end;) {
    const piece = await from.piece(at, Math.min(AT_ONCE, end - at));
    if (piece.length === 0) throw new Error(`Only ${at} of ${from.size} bytes could be read.`);
    for (let done = 0; done < piece.length;) done += (await writeSome(to, piece, done, piece.length - done, at + done)).bytesWritten;
    at += piece.length;
  }
}

/** Gives an opened file this content. What is behind its old end comes first: only that needs more room, and without it nothing has changed yet. */
async function fill(fd: number, content: Content): Promise<void> {
  const { size } = fstatSync(fd);
  if (content.size < size) ftruncateSync(fd, content.size);
  try {
    await copy(content, fd, size, content.size);
  } catch (err) {
    ftruncateSync(fd, size);
    throw err;
  }
  await copy(content, fd, 0, Math.min(size, content.size));
  await syncFile(fd);
}

/** Whether a file has the old or the new content, `some` of both and nothing else, or something `other`. */
async function whatIsIn(now: Content, old: Content, next: Content): Promise<'old' | 'new' | 'some' | 'other'> {
  const least = Math.min(old.size, next.size);
  if (now.size < least || now.size > Math.max(old.size, next.size)) return 'other';
  let [isOld, isNew] = [now.size === old.size, now.size === next.size];
  for (let at = 0; at < now.size; at += AT_ONCE) {
    const [is, was, will] = await Promise.all([now.piece(at, AT_ONCE), old.piece(at, AT_ONCE), next.piece(at, AT_ONCE)]);
    for (let from = 0, end = 0; from < is.length; from = end) {
      // Where the shorter content ends, the longer one goes on in the same sector, or nothing yet.
      end = Math.min(from + SECTOR - (from % SECTOR), is.length);
      if (at + from < least) end = Math.min(end, least - at);
      const isLike = (other: Buffer): boolean =>
        (from < other.length ? is.compare(other, from, end, from, end) === 0 : is.subarray(from, end).every((byte) => byte === 0));
      const [asOld, asNew] = [isLike(was), isLike(will)];
      if (!asOld && !asNew) return 'other';
      [isOld, isNew] = [isOld && asOld, isNew && asNew];
    }
  }
  return isNew ? 'new' : isOld ? 'old' : 'some';
}

/** The files that are being written into just now, each until it is whole. */
const beingWritten = new Map<string, Promise<void>>();
const keyOf = ({ dev, ino }: Stats): string => `${dev}:${ino}`;

async function alone<T>(file: Stats, work: () => Promise<T>): Promise<T> {
  const key = keyOf(file);
  for (let other = beingWritten.get(key); other; other = beingWritten.get(key)) await other;
  const { promise, resolve } = Promise.withResolvers<void>();
  beingWritten.set(key, promise);
  try {
    return await work();
  } finally {
    beingWritten.delete(key);
    resolve();
  }
}

/** Opens a file to write into it. One that is for reading only, and the person's own, is so again as soon as it is open. */
function openToWrite(folder: HeldFolder, name: string, there: number): number {
  const { mode, uid } = fstatSync(there);
  try {
    return folder.open(name, constants.O_RDWR);
  } catch (err) {
    if (codeOf(err) !== 'EACCES' || uid !== process.geteuid?.() || mode & OWNER_WRITES) throw err;
  }
  fchmodSync(there, (mode & 0o7777) | OWNER_WRITES);
  try {
    return folder.open(name, constants.O_RDWR);
  } finally {
    fchmodSync(there, mode & 0o7777);
  }
}

const isSame = (one: number, other: number): boolean => keyOf(fstatSync(one)) === keyOf(fstatSync(other));

const CHANGES = 'file-changes';
/**
 * What there is in the folder of a change. The content that could not be saved is called `REFUSED`, and then the old one is put
 * back. `SAID` is there once a conversation has said that the file isn't found.
 */
const [OLD, NEW, REFUSED, NOTE, SAID] = ['old', 'new', 'refused', 'note', 'said'];

interface Note {
  readonly path: string;
  /** The number of its disk can be another one when the computer was started again. */
  readonly ino: number;
  readonly mode: number;
}

/** What a change has to do with a file. Undefined when nothing was written into it yet, or when all of it was, and the folder was being deleted. */
function noteIn(aside: string): Note & { readonly old: string; readonly next: string; readonly isRefused: boolean } | undefined {
  try {
    const note: unknown = JSON.parse(readFileSync(join(aside, NOTE), 'utf8'));
    if (typeof note !== 'object' || note === null || !('path' in note && 'ino' in note && 'mode' in note)) return undefined;
    const { path, ino, mode } = note;
    const isRefused = existsSync(join(aside, REFUSED));
    const [old, next] = [join(aside, OLD), join(aside, isRefused ? REFUSED : NEW)];
    if (typeof path !== 'string' || typeof ino !== 'number' || typeof mode !== 'number' || !existsSync(old) || !existsSync(next)) return undefined;
    return { path, ino, mode, old, next, isRefused };
  } catch {
    return undefined;
  }
}

async function writeNew(path: string, content: Content): Promise<number> {
  const fd = openSync(path, 'wx+', 0o600);
  try {
    await copy(content, fd, 0, content.size);
    await syncFile(fd);
    return fd;
  } catch (err) {
    closeSync(fd);
    throw err;
  }
}

/** False when another file has this name by now. */
async function writeInto(folder: HeldFolder, name: string, there: number, bytes: Uint8Array, check: () => void): Promise<boolean> {
  const root = inDataFolder(CHANGES);
  const path = join(folder.path, name);
  const opened: number[] = [];
  let aside: string | undefined;
  try {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    aside = mkdtempSync(join(root, `${serviceName()}-`));
    const at = aside;
    const before = fstatSync(there);
    let old: number;
    try {
      old = await writeNew(join(at, OLD), inFile(there));
      opened.push(old);
      opened.push(await writeNew(join(at, NEW), inMemory(bytes)));
      const note: Note = { path, ino: before.ino, mode: before.mode & 0o7777 };
      opened.push(await writeNew(join(at, NOTE), inMemory(Buffer.from(JSON.stringify(note)))));
      syncDirectoryBestEffort(at);
      syncDirectoryBestEffort(root);
    } catch (err) {
      if (!isFull(err)) throw err;
      throw new Error(`"${path}" could not be saved. It has several names, so GoodVibes first keeps a copy of it, and there is no room for that: ${whyDiskFull(err, root)}. Nothing was changed.`, { cause: err });
    }
    check();
    const fd = openToWrite(folder, name, there);
    opened.push(fd);
    if (!isSame(fd, there)) return false;
    const now = fstatSync(fd);
    if (now.size !== before.size || now.mtimeMs !== before.mtimeMs) {
      // It is overwritten whatever has come of it. What can be put back is what it holds now.
      ftruncateSync(old, 0);
      await copy(inFile(there), old, 0, now.size);
      await syncFile(old);
    }
    try {
      await fill(fd, inMemory(bytes));
    } catch (err) {
      renameSync(join(at, NEW), join(at, REFUSED));
      try {
        await fill(fd, inFile(old));
      } catch {
        const has = await whatIsIn(inFile(fd), inFile(old), inMemory(bytes));
        // It was only cut off, and nothing else had to be written.
        if (has === 'new') return true;
        if (has !== 'old') {
          left.set(at, path);
          aside = undefined;
          const why = isFull(err) ? whyDiskFull(err, folder.path) : err instanceof Error ? err.message : String(err);
          throw new Error(`"${path}" could not be saved: ${why}. Only a part of it is there now. It is put back as soon as that can be done; until then, what it was before is in "${join(at, OLD)}".`, { cause: err });
        }
      }
      throw err;
    }
    return true;
  } finally {
    for (const fd of opened) closeSync(fd);
    if (aside !== undefined) await rm(aside, { recursive: true, force: true });
  }
}

/** The file with this number, which has this name or another one in the same folder. */
async function openNumbered(folder: HeldFolder, name: string, ino: number): Promise<{ readonly name: string; readonly fd: number } | undefined> {
  const isIt = (one: string): boolean => lstatSync(join(folder.path, one), { throwIfNoEntry: false })?.ino === ino;
  let found = isIt(name) ? name : undefined;
  if (found === undefined) {
    const pace = new Pace();
    for (const one of folder.names()) {
      if (isIt(one)) {
        found = one;
        break;
      }
      if (pace.isDue()) await pace.rest();
    }
  }
  if (found === undefined) return undefined;
  const fd = folder.open(found, TO_READ);
  if (fstatSync(fd).ino === ino) return { name: found, fd };
  closeSync(fd);
  return undefined;
}

/**
 * Finishes at `place` what a GoodVibes that was ended has begun, or puts it back, and says where the file is whole now, that it
 * isn't found there, or that something else has changed it since. Throws when it can't be done yet.
 */
async function finish(note: NonNullable<ReturnType<typeof noteIn>>, place: string): Promise<'gone' | 'changed' | { readonly wholeAt: string }> {
  let folder: HeldFolder;
  try {
    folder = openFolder(dirname(place));
  } catch (err) {
    if (['ENOENT', 'ENOTDIR'].includes(codeOf(err))) return 'gone';
    throw err;
  }
  const opened: number[] = [];
  try {
    const found = await openNumbered(folder, basename(place), note.ino);
    if (!found) return 'gone';
    const { name, fd: there } = found;
    opened.push(there);
    return await alone(fstatSync(there), async () => {
      if (!(note.mode & OWNER_WRITES) && (fstatSync(there).mode & 0o7777) === (note.mode | OWNER_WRITES)) fchmodSync(there, note.mode);
      const [old, next] = [openSync(note.old, 'r'), openSync(note.next, 'r')];
      opened.push(old, next);
      const has = await whatIsIn(inFile(there), inFile(old), inFile(next));
      if (has === 'other') return 'changed';
      if (has === 'some') {
        const fd = openToWrite(folder, name, there);
        opened.push(fd);
        if (!isSame(fd, there)) return 'gone';
        await fill(fd, inFile(note.isRefused ? old : next));
      }
      return { wholeAt: join(folder.path, name) };
    });
  } finally {
    for (const fd of opened) closeSync(fd);
    folder.close();
  }
}

/** The folders of changes that were not finished, and where the file was seen last if that isn't known from there. */
const left = new Map<string, string | undefined>();
/** The same for files that were not found, by their number: whoever opens one under another name finds it. */
const lost = new Map<number, string>();
/** What is to be said of them. */
const unsaid = new Map<string, string>();
const looked = new Set<string>();
let finishing: Promise<void> | undefined;

function lookFor(root: string): void {
  if (looked.has(root)) return;
  looked.add(root);
  try {
    for (const entry of readdirSync(root)) if (!isProcessRunning(entry)) left.set(join(root, entry), undefined);
  } catch {
    // There is no such folder yet.
  }
}

/** A change that was not finished, `gone` when the file wasn't found, and the two contents that are put aside for it. */
export interface UnfinishedChange {
  readonly how: 'whole' | 'gone' | 'changed';
  readonly path: string;
  readonly isRefused: boolean;
  readonly old: string;
  readonly next: string;
}

/** `computer`: the one it is on, if that isn't this one. */
export function textOnChange({ how, path, isRefused, old, next }: UnfinishedChange, computer?: string): string {
  const file = `"${path}"${computer === undefined ? '' : ` on ${computer}`}`;
  if (how === 'whole') return `${file} is whole again.`;
  const what = how === 'gone'
    ? 'The file no longer has this name, and under its other names it may hold only a part of the new content.'
    : 'Something else has changed the file since, and it may hold only a part of the new content.';
  return `GoodVibes ${isRefused ? 'could not save' : 'was ended while it saved'} ${file}. ${what} All of that is in "${next}", and what was there before in "${old}".`;
}

async function finishOne(aside: string, place: string | undefined): Promise<void> {
  const note = noteIn(aside);
  const wasSaid = existsSync(join(aside, SAID));
  const how = note && await finish(note, place ?? note.path);
  if (!note || typeof how !== 'string') {
    await rm(aside, { recursive: true, force: true });
    unsaid.delete(aside);
    if (note && how && typeof how === 'object' && wasSaid) unsaid.set(aside, textOnChange({ ...note, how: 'whole', path: how.wholeAt }));
    return;
  }
  lost.set(note.ino, aside);
  if (!wasSaid && !unsaid.has(aside)) unsaid.set(aside, textOnChange({ ...note, how }));
}

async function finishAll(): Promise<void> {
  lookFor(inDataFolder(CHANGES));
  for (const [aside, place] of left) {
    try {
      await finishOne(aside, place);
      left.delete(aside);
    } catch {
      // There is no room for it yet. The next one who looks tries again.
    }
  }
}

/** What a GoodVibes that was ended has begun to write into files is finished. The service does it when it starts, or the first one who looks at such a file. */
export function finishChanges(): Promise<void> {
  finishing ??= finishAll().finally(() => { finishing = undefined; });
  return finishing;
}

/** What a conversation has to say of files that could not be finished. Each is said once. */
export function notesOnChanges(): readonly string[] {
  const notes = [...unsaid];
  unsaid.clear();
  for (const [aside] of notes) {
    try {
      writeFileSync(join(aside, SAID), '');
    } catch {
      // It is finished by now.
    }
  }
  return notes.map(([, note]) => note);
}

/** What the file opened from `place` is like when nobody is writing into it, so that no half of a content is read. */
export async function whenWhole(fd: number, place: string): Promise<Stats> {
  const file = fstatSync(fd);
  const aside = lost.get(file.ino);
  if (aside !== undefined) {
    lost.delete(file.ino);
    left.set(aside, place);
  }
  if (finishing || left.size > 0 || (file.nlink > 1 && !looked.has(inDataFolder(CHANGES)))) await finishChanges();
  for (let other = beingWritten.get(keyOf(file)); other; other = beingWritten.get(keyOf(file))) await other;
  return fstatSync(fd);
}

/** The file with this name, if it has others too. */
function withSeveralNames(folder: HeldFolder, name: string): number | undefined {
  let fd: number;
  try {
    fd = folder.open(name, TO_READ);
  } catch {
    // There is none, or it can't be opened.
    return undefined;
  }
  const file = fstatSync(fd);
  if (file.isFile() && file.nlink > 1) return fd;
  closeSync(fd);
  return undefined;
}

/**
 * Saves a file of the person's, new or changed, so that it is there whole or not at all. `check` runs at the very last moment,
 * and when it throws, nothing changes.
 */
export async function saveIn(folder: HeldFolder, name: string, bytes: Uint8Array, check: () => void): Promise<void> {
  const path = join(folder.path, name);
  try {
    for (;;) {
      const there = withSeveralNames(folder, name);
      if (there === undefined) return await putWholeIn(folder, name, bytes, check);
      try {
        const file = await whenWhole(there, path);
        if (await alone(file, () => writeInto(folder, name, there, bytes, check))) return;
      } finally {
        closeSync(there);
      }
    }
  } catch (err) {
    throw isFull(err) ? new Error(`"${path}" could not be saved: ${whyDiskFull(err, folder.path, bytes.byteLength)}. Nothing was changed.`, { cause: err }) : err;
  }
}
