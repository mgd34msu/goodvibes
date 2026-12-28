import { closeSync, fsyncSync, openSync, readdirSync, statfsSync } from 'node:fs';
import { join } from 'node:path';
import { dlopen, FFIType } from 'bun:ffi';
import { LIBRARIES } from './connection-checks.ts';
import { syncDirectoryBestEffort } from './fs-safety.ts';

/**
 * The numbers Linux gives the file systems that have everything on the disk when `syncfs` returns: btrfs, ext4 and its
 * forerunners, xfs, f2fs, bcachefs, ZFS, overlayfs, and tmpfs, which has nothing to do. Those that a program keeps up, such as
 * sshfs, may only have been told what to write.
 */
const KEEP_ALL: ReadonlySet<number> = new Set([
  0x9123683e, 0xef53, 0x58465342, 0xf2f52010, 0xca451a4e, 0x2fc12fc1, 0x794c7630, 0x01021994,
]);

/** Whether a folder lies on such a disk. Bun gives the number with a sign. */
export const keepsAll = (folder: string): boolean => KEEP_ALL.has(statfsSync(folder).type >>> 0);

type SyncFileSystem = (file: number) => number;

function loadSync(): SyncFileSystem | null {
  for (const library of process.platform === 'linux' ? LIBRARIES : []) {
    try {
      return dlopen(library, { syncfs: { args: [FFIType.i32], returns: FFIType.i32 } }).symbols.syncfs;
    } catch {
      // Not the library of this system.
    }
  }
  return null;
}

let sync: SyncFileSystem | null | undefined;

/** Brings everything on the disk of a folder to safety. False when that can't be done, or something could not be written. */
function syncDisk(folder: string): boolean {
  sync ??= loadSync();
  if (!sync || !keepsAll(folder)) return false;
  const file = openSync(folder, 'r');
  try {
    return sync(file) === 0;
  } finally {
    closeSync(file);
  }
}

export function syncFile(path: string): void {
  const file = openSync(path, 'r+');
  try { fsyncSync(file); } finally { closeSync(file); }
}

function syncEach(folder: string): void {
  for (const entry of readdirSync(folder, { withFileTypes: true })) {
    if (entry.isDirectory()) syncEach(join(folder, entry.name));
    else if (entry.isFile()) syncFile(join(folder, entry.name));
  }
  syncDirectoryBestEffort(folder);
}

/**
 * Brings everything that was written into a folder to safety, names included. All of it has to lie on one disk. Where the
 * system can do that for a whole disk, thousands of small files take a fraction of the time that they take one by one.
 */
export function syncTree(folder: string): void {
  // One by one it comes out which file could not be written.
  if (!syncDisk(folder)) syncEach(folder);
}
