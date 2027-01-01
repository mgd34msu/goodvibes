import { closeSync, existsSync, openSync, statfsSync, unlinkSync } from 'node:fs';
import { constants } from 'node:os';
import { dirname, join } from 'node:path';
import { dlopen, FFIType } from 'bun:ffi';
import { LIBRARIES } from './connection-checks.ts';
import { writeAllSync } from './folder-handle.ts';
import { unfinishedName } from './partial-files.ts';

/** The numbers Linux gives file systems that lie in memory: tmpfs and ramfs. */
const IN_MEMORY: ReadonlySet<number> = new Set([0x01021994, 0x858458f6]);

/** What is free for the user on the disk of a folder. Some network disks do not tell. */
export function freeSpaceIn(folder: string): number | undefined {
  try {
    const { bavail, blocks, bsize } = statfsSync(folder);
    return blocks > 0 ? bavail * bsize : undefined;
  } catch {
    return undefined;
  }
}

/** More than GoodVibes consists of with all of its packages. */
const MANY_FILES = 100_000;

/** How many files more the disk of a folder can keep. btrfs and some others don't tell. */
function filesFreeIn(folder: string): number | undefined {
  try {
    const { files, ffree } = statfsSync(folder);
    return files > 0 ? ffree : undefined;
  } catch {
    return undefined;
  }
}

/** Whether something failed because the disk, or the user's share of it, is full. SQLite says it in its own way, and so do the commands. */
export const isDiskFull = (err: unknown): boolean =>
  /ENOSPC|EDQUOT|SQLITE_FULL|database or disk is full|no space left on device|disk quota exceeded/i.test(`${(err as { readonly code?: unknown } | undefined)?.code} ${String(err)}`);

/** Nothing can be written or read at the moment, and the same can go through later. What SQLite refuses for good is none of these. */
export const isStorageError = (err: unknown): boolean =>
  isDiskFull(err) || /^SQLITE_(?!CONSTRAINT|ERROR|MISMATCH|MISUSE|RANGE|SCHEMA|TOOBIG)/.test(String((err as { readonly code?: unknown } | null | undefined)?.code));

/** Whether the same can be stored later. A damaged part of the database stays damaged. */
export const canBeStoredLater = (err: unknown): boolean =>
  isStorageError(err) && !/^SQLITE_(?:CORRUPT|NOTADB)/.test(String((err as { readonly code?: unknown } | null | undefined)?.code));

/** So much is written at most by whoever doesn't say how much it is. */
const SMALL_FILES = 1e6;

/** Opens a file nobody sees. It takes up its place for as long as it is open. */
export function openUnseen(folder: string): number {
  const path = join(folder, unfinishedName('.room'));
  const file = openSync(path, 'wx+', 0o600);
  unlinkSync(path);
  return file;
}

/** More files than an update or a start makes before it could say itself that there is no room. */
const FILES_TO_TRY = 32;

/** Throws when the folder doesn't take a few files more. `job` gets one of them, open for writing. */
function withNewFiles<T>(folder: string, job: (file: number) => T): T {
  const tried = [openUnseen(folder)];
  try {
    while (tried.length < FILES_TO_TRY) tried.push(openUnseen(folder));
    return job(tried[0]!);
  } finally {
    for (const file of tried) closeSync(file);
  }
}

function takesFiles(folder: string): boolean {
  try {
    return withNewFiles(folder, () => true);
  } catch (err) {
    return !isDiskFull(err);
  }
}

const NOT_ENOUGH = 'there is not enough space on the disk: ';

/**
 * Why something could not be written into a folder, for the user, within a sentence. `needed` are the bytes of it, if they
 * are known, or without `isAll` those that were too many already. A disk can take no more files while there is a lot of space
 * on it: file systems keep the names of all files in a part of its own.
 */
export function whyDiskFull(err: unknown, folder: string, needed?: number, isAll = true): string {
  if (/EDQUOT|disk quota exceeded/i.test(`${(err as { readonly code?: unknown } | undefined)?.code} ${String(err)}`)) {
    return `your share of the disk with ${folder} is used up`;
  }
  const free = freeSpaceIn(folder);
  if (free === undefined) return `the disk with ${folder} is full`;
  if (needed !== undefined && free <= needed) {
    return `${NOT_ENOUGH}it needs ${isAll ? sizeText(needed) : `more than ${freeText(needed)}`} in ${folder}, and ${freeText(free)} are free`;
  }
  if (free > SMALL_FILES && !takesFiles(folder)) {
    return `the disk with ${folder} takes no more files, although ${freeText(free)} are free, because its list of files is full. Deleting files makes room`;
  }
  // Whatever was written may be deleted again already, so either of the two can have been too little.
  const files = free > SMALL_FILES ? filesFreeIn(folder) : MANY_FILES;
  const more = files === undefined ? '. It may take only a few files more' : files < MANY_FILES ? `, and no more than ${files} files can be added` : '';
  return `${NOT_ENOUGH}${freeText(free)} are free in ${folder}${more}`;
}

/** For a sentence that ends with what is waited for: "room", and why there is none. `why` is what `whyDiskFull` or `whyNoRoom` says. */
export const roomAndWhy = (why: string): string => (why.startsWith(NOT_ENOUGH) ? `room on the disk: ${why.slice(NOT_ENOUGH.length)}` : `room: ${why}`);

/** For the user, about a service that can't start yet. */
export const waitsForRoom = (why: string): string => `GoodVibes waits for ${roomAndWhy(why)}. As soon as there is room, it starts by itself.`;

/** A sentence about what did not work, with the reason. `what` comes without its end, and `folder` is where something was to be written. */
export function withReason(what: string, err: unknown, folder: string): string {
  const { code } = (err ?? {}) as { readonly code?: unknown };
  // SQLite may only say that it could not read or open a file.
  const noRoom = isDiskFull(err) ? whyDiskFull(err, folder) : String(code).startsWith('SQLITE_') ? whyNoRoom(folder) : undefined;
  return noRoom === undefined ? `${what}: ${err instanceof Error ? err.message : String(err)}` : `${what}, as ${noRoom}.`;
}

/**
 * Linux: has the disk keep room for a file without writing it. Gives the number of what is wrong, and nothing on a disk that
 * can't do it, such as NFS or exFAT.
 */
let reserve: ((file: number, bytes: number) => number | undefined) | null | undefined;

function reserveCall(): typeof reserve {
  if (reserve !== undefined) return reserve;
  reserve = null;
  for (const library of process.platform === 'linux' ? LIBRARIES : []) {
    try {
      const { fallocate, posix_fallocate } = dlopen(library, {
        fallocate: { args: [FFIType.i32, FFIType.i32, FFIType.i64, FFIType.i64], returns: FFIType.i32 },
        posix_fallocate: { args: [FFIType.i32, FFIType.i64, FFIType.i64], returns: FFIType.i32 },
      }).symbols;
      // Only the second one says what is wrong, but on a disk that can't do it, it writes the whole file.
      reserve = (file, bytes) => (fallocate(file, 0, 0, 1) === 0 ? posix_fallocate(file, 0, bytes) : undefined);
      break;
    } catch {
      // Not the library of this system.
    }
  }
  return reserve;
}

/**
 * Why a folder doesn't take `bytes` and a few files more at the moment, within a sentence. It is tried, as no file system
 * tells what is left of the user's share of it, and some don't tell how many files more they can keep. Nothing of that stays.
 * On a disk that can't keep room without writing, only a small part is tried: whether the share is too small for the rest
 * shows when it is written.
 */
export function whyNoRoom(folder: string, bytes = SMALL_FILES): string | undefined {
  // One that could not even be made would lie on the disk of the one above it.
  if (!existsSync(folder) && dirname(folder) !== folder) return whyNoRoom(dirname(folder), bytes);
  try {
    return withNewFiles(folder, (file) => {
      if ((freeSpaceIn(folder) ?? bytes) < bytes) return whyDiskFull('ENOSPC', folder, bytes);
      const problem = reserveCall()?.(file, bytes);
      if (problem === constants.errno.EDQUOT) return whyDiskFull('EDQUOT', folder, bytes);
      if (problem === constants.errno.ENOSPC) return whyDiskFull('ENOSPC', folder, bytes);
      if (problem !== 0) writeAllSync(file, Buffer.alloc(Math.min(bytes, SMALL_FILES)));
      return undefined;
    });
  } catch (err) {
    return isDiskFull(err) ? whyDiskFull(err, folder, bytes) : undefined;
  }
}

/** Whether a folder, as `/tmp` often does, takes up memory instead of a disk. */
export function liesInMemory(folder: string): boolean {
  try {
    // Bun gives the number with a sign.
    return process.platform === 'linux' && IN_MEMORY.has(statfsSync(folder).type >>> 0);
  } catch {
    return false;
  }
}

const textOf = (bytes: number, round: (value: number) => number): string =>
  (bytes < 1e9 ? `${round(bytes / 1e6)} MB` : `${(round(bytes / 1e8) / 10).toFixed(1)} GB`);

/** Rounded up, so that something never reads as nothing. */
export const sizeText = (bytes: number): string => textOf(bytes, Math.ceil);

/** What is free, rounded down, so that it never reads as enough when it isn't. */
export const freeText = (bytes: number): string => textOf(bytes, Math.floor);
