/**
 * How GoodVibes writes the settings file of a repository. The person's own Git reads it at any moment, and stops at a file that is
 * only half there. So a new file takes the place of the old one wherever that can be, and what is left when GoodVibes is ended by
 * force is finished by the next start.
 *
 * Everything else waits meanwhile, so nothing here waits for the drive: that gets it right after that.
 */
import { closeSync, constants, fstatSync, fsync, ftruncateSync, openSync, readFileSync, renameSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { detectBubblewrapPath } from './backends.ts';
import { openFolder, TO_READ, writeAllSync, writeBeside, type HeldFolder } from './folder-handle.ts';
import { detectMountHelper } from './mounts.ts';
import { processName } from './process-start.ts';
import { removeIfPossible } from './file-permission-repair.ts';

const HOOKS = 'hooks';
const NEW_LINE = 10;
const PIECE = 64 * 1024;
/** What a lock of GoodVibes holds. */
export const NOT_EMPTY = Buffer.from('\n');
/** In the name of the note about a save, after that of the process, beside the folders of the commands. */
const SAVING = '-saving-';
let ownName: string | undefined;
let saves = 0;

export const isNoteOfSave = (name: string): boolean => name.includes(SAVING);

/** How far two texts are the same. */
export function sameStart(one: Buffer, other: Buffer): number {
  const shorter = Math.min(one.length, other.length);
  let same = 0;
  while (same + PIECE <= shorter && one.compare(other, same, same + PIECE, same, same + PIECE) === 0) same += PIECE;
  while (same < shorter && one[same] === other[same]) same += 1;
  return same;
}

/**
 * Whether a new file may take the place of the old one. Where commands can write to the folder around it, Bubblewrap closes the
 * settings with a mount of their own. That goes with the old file, and a command could write to the new one.
 */
function mayBeNewFile(): boolean {
  const bwrap = detectBubblewrapPath();
  return bwrap === null || detectMountHelper(bwrap)?.canMake === true;
}

const synced = promisify(fsync);

async function syncFile(path: string): Promise<void> {
  const folder = openFolder(dirname(path));
  try {
    const fd = folder.open(basename(path), TO_READ);
    try {
      await synced(fd);
    } finally {
      closeSync(fd);
    }
  } finally {
    folder.close();
  }
}

/**
 * The settings that the drive is taking just now, and the notes about later saves, or null for those without one. These come next,
 * all at once.
 */
const onTheWay = new Map<string, (string | null)[]>();

/**
 * Has the drive take the settings. Until it has, only the memory holds them, and that goes with the power. A note comes before them
 * and goes after that.
 */
async function syncSoon(file: string, note: string | null): Promise<void> {
  const others = onTheWay.get(file);
  if (others) {
    others.push(note);
    return;
  }
  const next = [note];
  onTheWay.set(file, next);
  while (next.length > 0) {
    const notes = next.splice(0).filter((one): one is string => one !== null);
    for (const path of [...notes, file]) {
      try {
        await syncFile(path);
      } catch {
        // It is gone or closed by now.
      }
    }
    for (const one of notes) removeIfPossible(one);
  }
  onTheWay.delete(file);
}

/** New settings for a repository. What takes long comes before the lock, because the Git of a person fails while that is there. */
export class SettingsWrite {
  /** What the next start needs when this one doesn't come to its end. */
  private readonly note: string;
  /** The new file, until it takes the place of the old one. */
  private waiting: { readonly beside: HeldFolder; readonly name: string } | undefined;
  private text: Buffer = Buffer.alloc(0);
  private before: Buffer = Buffer.alloc(0);
  private hasTexts = false;
  private isHalf = false;

  /** `root` is where the folders of the commands are. Throws for settings that the person has closed to be written. */
  constructor(private readonly folder: HeldFolder, private readonly file: string, private readonly root: string) {
    closeSync(folder.open(basename(file), constants.O_WRONLY));
    saves += 1;
    this.note = join(root, `${ownName ??= processName(process.pid) ?? `${process.pid}-0`}${SAVING}${saves}`);
  }

  /** Gets it ready that `text` takes the place of `before`. */
  prepare(text: Buffer, before: Buffer): void {
    this.dropWaiting();
    [this.text, this.before] = [text, before];
    this.noteDown(!mayBeNewFile() || !this.writeAside());
  }

  /**
   * The new file waits in the folder of the hooks. No command can write there, as in the settings themselves. In the folder around
   * them, one could open it before it takes their place, and write to it afterwards. Where the hooks are a link to elsewhere, it
   * waits with the notes, which mostly lie on the same drive.
   */
  private writeAside(): boolean {
    for (const open of [() => this.folder.folder(HOOKS), () => openFolder(this.root)]) {
      let beside: HeldFolder | undefined;
      try {
        beside = open();
        this.waiting = { beside, name: writeBeside(this.folder, basename(this.file), { bytes: this.text, isSynced: false }, beside) };
        return true;
      } catch {
        beside?.close();
      }
    }
    return false;
  }

  /** `hasTexts`: the old settings are to be written over. */
  private noteDown(hasTexts: boolean): void {
    this.hasTexts = hasTexts;
    const [before, text] = hasTexts ? [this.before, this.text] : [Buffer.alloc(0), Buffer.alloc(0)];
    // Another one is there already when it comes to be written over after all.
    const next = `${this.note}.next`;
    const fd = openSync(next, 'w', 0o600);
    try {
      const head = Buffer.from(`${JSON.stringify({ file: this.file, before: before.length, text: text.length })}\n`);
      writeAllSync(fd, Buffer.concat([head, before, text]));
    } finally {
      closeSync(fd);
    }
    renameSync(next, this.note);
  }

  /** Once the lock is there. `folder` is the one with the lock. */
  put(folder: HeldFolder): void {
    const name = basename(this.file);
    if (this.waiting) {
      try {
        this.waiting.beside.rename(this.waiting.name, name, folder);
        this.waiting.beside.close();
        this.waiting = undefined;
        return;
      } catch {
        // It lies on another drive.
        this.noteDown(true);
      }
    }
    this.isHalf = true;
    writeOver(folder, name, this.text, this.before, () => { this.isHalf = false; });
  }

  /** Once the lock is gone again. */
  end(): void {
    this.dropWaiting();
    if (this.isHalf) return;
    if (!this.hasTexts) removeIfPossible(this.note);
    void syncSoon(this.file, this.hasTexts ? this.note : null);
  }

  private dropWaiting(): void {
    if (!this.waiting) return;
    const { beside, name } = this.waiting;
    this.waiting = undefined;
    try {
      beside.remove(name);
    } catch {
      // The next start does it.
    } finally {
      beside.close();
    }
  }
}

/**
 * Writes over the old settings, for where a new file can't take their place. `isWhole` is called once they are the new ones, or the
 * old ones again after an error.
 *
 * The system writes what lies in one page of memory whole or not at all, also when this process is ended meanwhile. So what is the
 * same isn't written, and until the file is cut off, there are lines without anything where the old text was longer.
 */
function writeOver(folder: HeldFolder, name: string, text: Buffer, before: Buffer, isWhole?: () => void): void {
  const same = sameStart(before, text);
  const fd = folder.open(name, constants.O_WRONLY);
  try {
    try {
      writeAllSync(fd, Buffer.concat([text.subarray(same), Buffer.alloc(Math.max(0, before.length - text.length), NEW_LINE)]), same);
      ftruncateSync(fd, text.length);
    } catch (err) {
      // On a full drive, what was not written yet is still there.
      ftruncateSync(fd, before.length);
      writeAllSync(fd, before.subarray(same), same);
      isWhole?.();
      throw err;
    }
    isWhole?.();
  } finally {
    closeSync(fd);
  }
}

function readIn(folder: HeldFolder, name: string): { readonly text: Buffer; readonly changedAt: number } | undefined {
  let fd: number;
  try {
    fd = folder.open(name, TO_READ);
  } catch (err) {
    if (err instanceof Error && 'code' in err && err.code === 'ENOENT') return undefined;
    throw err;
  }
  try {
    return { text: readFileSync(fd), changedAt: fstatSync(fd).ctimeMs };
  } finally {
    closeSync(fd);
  }
}

/** Whether a lock is one that GoodVibes has left. It is empty for a moment, and so is Git's: that one goes again by itself. */
function isLeftLock(folder: HeldFolder, lock: string): boolean {
  const held = readIn(folder, lock);
  if (held === undefined) return false;
  if (held.text.length > 0) return held.text.equals(NOT_EMPTY);
  if (held.changedAt >= performance.timeOrigin) throw new Error(`${lock} is there: another program may be changing the settings`);
  return true;
}

/** Whether only a part of `text` has been written over `before`. Not when somebody has changed the settings since. */
function isPartOf(now: Buffer, text: Buffer, before: Buffer): boolean {
  if (now.equals(before) || now.equals(text)) return false;
  if (now.length < Math.min(before.length, text.length) || now.length > Math.max(before.length, text.length)) return false;
  // After the power has gone, zeros can stand for what was still to come.
  return now.every((byte, i) => byte === text[i] || byte === before[i] || byte === 0 || (byte === NEW_LINE && i >= text.length));
}

function readNote(note: string): { readonly file: string; readonly before: Buffer; readonly text: Buffer } | undefined {
  const all = readFileSync(note);
  const start = all.indexOf(NEW_LINE) + 1;
  let head: unknown;
  try {
    head = JSON.parse(all.toString('utf8', 0, start));
  } catch {
    return undefined; // It isn't whole itself, so nothing has been written yet.
  }
  if (typeof head !== 'object' || head === null || !('file' in head) || !('before' in head) || !('text' in head)) return undefined;
  const { file, before, text } = head;
  if (typeof file !== 'string' || typeof before !== 'number' || typeof text !== 'number' || all.length !== start + before + text) return undefined;
  return { file, before: all.subarray(start, start + before), text: all.subarray(start + before) };
}

/**
 * Finishes what a GoodVibes that is no longer running was writing: takes away its lock, which would keep everybody from changing the
 * settings for good, and makes settings whole that are only half there. Throws while another program has the lock.
 */
export function finishSave(note: string): void {
  const save = readNote(note);
  if (save) {
    const [name, folder] = [basename(save.file), openFolder(dirname(save.file))];
    const lock = `${name}.lock`;
    try {
      let isLocked = isLeftLock(folder, lock);
      try {
        const now = save.text.length + save.before.length > 0 ? readIn(folder, name)?.text : undefined;
        if (now && isPartOf(now, save.text, save.before)) {
          if (!isLocked) closeSync(folder.open(lock, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL));
          isLocked = true;
          writeOver(folder, name, save.text, now);
        }
      } finally {
        if (isLocked) folder.removeNow(lock);
      }
    } finally {
      folder.close();
    }
  }
  removeIfPossible(note);
}
