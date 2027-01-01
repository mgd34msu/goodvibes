/** Tells a folder that is gone from one whose disk is only away, such as a USB drive or one in the network. */
import { realpathSync, statSync } from 'node:fs';
import { dirname } from 'node:path';

const isSameDisk = (one: string, other: string): boolean => statSync(one).dev === statSync(other).dev;

/** Where the disk begins that the folder is on. */
export function diskOf(folder: string): string {
  let top = realpathSync(folder);
  while (dirname(top) !== top && isSameDisk(top, dirname(top))) top = dirname(top);
  return top;
}

/** `disk`: where the one began that it was on. Without, nobody knows whether that is away. */
export function isFolderGone(folder: string, disk: string | undefined): boolean {
  try {
    statSync(folder);
    return false;
  } catch (err) {
    if (!['ENOENT', 'ENOTDIR'].includes((err as NodeJS.ErrnoException).code ?? '')) return false;
  }
  try {
    return disk !== undefined && diskOf(disk) === disk;
  } catch {
    return false;
  }
}
