import { fsyncSync } from 'node:fs';
import { dlopen, FFIType } from 'bun:ffi';
import { LIBRARIES } from './connection-checks.ts';

/** `SYNC_FILE_RANGE_WAIT_BEFORE`, `SYNC_FILE_RANGE_WRITE` and `SYNC_FILE_RANGE_WAIT_AFTER`. */
const UNTIL_WRITTEN = 7;

type WritePages = (fd: number) => number;

function loadWritePages(): WritePages | null {
  if (process.platform !== 'linux') return null;
  for (const library of LIBRARIES) {
    try {
      const { sync_file_range: write } = dlopen(library, {
        sync_file_range: { args: [FFIType.i32, FFIType.i64, FFIType.i64, FFIType.u32], returns: FFIType.i32 },
      }).symbols;
      // A length of 0 goes to the end.
      return (fd) => write(fd, 0, 0, UNTIL_WRITTEN);
    } catch {
      // Not the library of this system.
    }
  }
  return null;
}

let writePages: WritePages | null | undefined;

/**
 * Has what was written to a new file on the disk before the file gets its name. Otherwise a power cut can leave the name with
 * nothing in it. It can still take the file as a whole, which only `fsync` prevents, and that takes many times as long.
 */
export function writeOut(fd: number): void {
  writePages ??= loadWritePages();
  if (writePages?.(fd) !== 0) fsyncSync(fd);
}
