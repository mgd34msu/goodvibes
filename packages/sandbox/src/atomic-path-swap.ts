import { dlopen, FFIType } from 'bun:ffi';
import { LIBRARIES } from './connection-checks.ts';

const isMac = process.platform === 'darwin';
/** `RENAME_SWAP` on macOS, `RENAME_EXCHANGE` on Linux. */
const BOTH_WAYS = 2;
/** `RENAME_EXCL` on macOS, `RENAME_NOREPLACE` on Linux. */
const ONLY_IF_FREE = isMac ? 4 : 1;
/** `AT_FDCWD` on Linux. With a whole path, the number of a folder says nothing. */
export const NO_FOLDER = -100;

/** The names are in opened folders, or whole paths, and end with a zero. */
type Rename = (folder: number, name: Uint8Array, other: number, to: Uint8Array, how: number) => number;

function loadRename(): Rename | null {
  const { i32, u32, ptr } = FFIType;
  for (const library of LIBRARIES) {
    try {
      return isMac
        ? dlopen(library, { renameatx_np: { args: [i32, ptr, i32, ptr, u32], returns: i32 } }).symbols.renameatx_np
        : dlopen(library, { renameat2: { args: [i32, ptr, i32, ptr, u32], returns: i32 } }).symbols.renameat2;
    } catch {
      // Not the library of this system, or an old one.
    }
  }
  return null;
}

let rename: Rename | null | undefined;

function isRenamed(...given: Parameters<Rename>): boolean {
  if (rename === undefined) rename = loadRename();
  return rename?.(...given) === 0;
}

/**
 * Has what is at two paths on one disk change places in one step, folders too: at no moment is one of them missing. Says
 * whether that was possible. Nothing has changed when it was not.
 */
export function exchangePaths(one: string | Buffer, other: string | Buffer): boolean {
  const path = (text: string | Buffer): Uint8Array => (typeof text === 'string' ? Buffer.from(`${text}\0`) : Buffer.concat([text, Buffer.alloc(1)]));
  return isRenamed(NO_FOLDER, path(one), NO_FOLDER, path(other), BOTH_WAYS);
}

/**
 * Gives an entry another name on the same disk, but only one that nothing has, which no other program can take in between. Says
 * whether that was possible. Nothing has changed when it was not: the name is taken, or the system or the disk can't do that.
 */
export function renameIfFree(folder: number, name: Uint8Array, other: number, to: Uint8Array): boolean {
  return isRenamed(folder, name, other, to, ONLY_IF_FREE);
}
