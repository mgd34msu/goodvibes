import { readFileSync } from 'node:fs';
import { dlopen, FFIType, type Pointer } from 'bun:ffi';
import { LIBRARIES } from './connection-checks.ts';

const MADV_DONTDUMP = 16;
/** Far more than Bun takes at a time for what is in use. */
const RESERVED_BYTES = 256 * 1024 * 1024;

type Madvise = (at: Pointer, size: number, advice: number) => number;

let madvise: Madvise | null | undefined;

function systemCall(): Madvise | null {
  for (const library of LIBRARIES) {
    try {
      return dlopen(library, { madvise: { args: [FFIType.ptr, FFIType.u64, FFIType.i32], returns: FFIType.i32 } }).symbols.madvise;
    } catch {
      // Not the library of this system.
    }
  }
  return null;
}

/**
 * After a crash Linux first writes down the memory of a program, and only when that is done can it be started again. Bun has
 * regions of gigabytes that hold a few megabytes, and with those it took up to a minute and more. They are left out, and the
 * rest, which says what has happened, takes a few seconds.
 *
 * The mark is on the region. So it holds for this process only and not for what it starts, and has to be set again for what
 * Bun reserves later, once a gigabyte of its own memory is full.
 */
export function shortenCrashFile(): void {
  if (process.platform !== 'linux') return;
  let regions: string;
  try {
    regions = readFileSync('/proc/self/maps', 'utf8');
  } catch {
    return;
  }
  if (madvise === undefined) madvise = systemCall();
  if (madvise === null) return;
  for (const region of regions.split('\n')) {
    // Private, and not of a file: a name in brackets is one that Bun has given it.
    const [, start, end] = /^([0-9a-f]+)-([0-9a-f]+) ...p \S+ \S+ 0 *(?:\[anon:.*)?$/.exec(region) ?? [];
    if (!start || !end) continue;
    const at = Number.parseInt(start, 16);
    const size = Number.parseInt(end, 16) - at;
    if (size >= RESERVED_BYTES) madvise(at as Pointer, size, MADV_DONTDUMP);
  }
}
