/* Some file systems (btrfs, xfs, APFS) can keep a file a second time at once and without taking space, until one of the two changes. */
import { randomBytes } from 'node:crypto';
import { constants, copyFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** Says whether it could. Otherwise there is nothing at `to`. */
export function cloneFile(from: string, to: string): boolean {
  try {
    copyFileSync(from, to, constants.COPYFILE_FICLONE_FORCE);
    return true;
  } catch {
    rmSync(to, { force: true });
    return false;
  }
}

/** Whether a copy of a file in this folder, beside it, takes no space. */
export function canCloneIn(folder: string): boolean {
  // Named like every unfinished file, so that what a power cut leaves goes with those.
  const unusedPath = (): string => join(folder, `clone.tmp.${process.pid}.${randomBytes(6).toString('hex')}`);
  const [file, copy] = [unusedPath(), unusedPath()];
  try {
    writeFileSync(file, 'x', { flag: 'wx', mode: 0o600 });
    return cloneFile(file, copy);
  } catch {
    return false;
  } finally {
    rmSync(file, { force: true });
    rmSync(copy, { force: true });
  }
}
