import { dlopen, FFIType } from 'bun:ffi';
import { LIBRARIES } from './connection-checks.ts';

/** `RENAME_SWAP` on macOS, `RENAME_EXCHANGE` on Linux. */
const BOTH_WAYS = 2;
/** `AT_FDCWD` on Linux. The paths are whole, so it says nothing. */
const FROM_HERE = -100;

type Exchange = (one: Uint8Array, other: Uint8Array) => number;

function loadExchange(): Exchange | undefined {
  const { i32, u32, ptr } = FFIType;
  for (const library of LIBRARIES) {
    try {
      if (process.platform === 'darwin') {
        const { renamex_np: rename } = dlopen(library, { renamex_np: { args: [ptr, ptr, u32], returns: i32 } }).symbols;
        return (one, other) => rename(one, other, BOTH_WAYS);
      }
      const { renameat2: rename } = dlopen(library, { renameat2: { args: [i32, ptr, i32, ptr, u32], returns: i32 } }).symbols;
      return (one, other) => rename(FROM_HERE, one, FROM_HERE, other, BOTH_WAYS);
    } catch {
      // Not the library of this system.
    }
  }
  return undefined;
}

let exchange: Exchange | undefined;

/**
 * Has what is at two paths on one disk change places in one step, folders too: at no moment is one of them missing. Says
 * whether that was possible. Nothing has changed when it was not.
 */
export function exchangePaths(one: string, other: string): boolean {
  exchange ??= loadExchange();
  const path = (text: string): Uint8Array => Buffer.from(`${text}\0`);
  return exchange?.(path(one), path(other)) === 0;
}
