import { statfsSync } from 'node:fs';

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

/** Whether something failed because the disk, or the user's share of it, is full. SQLite says it in its own way. */
export const isDiskFull = (err: unknown): boolean =>
  /ENOSPC|EDQUOT|SQLITE_FULL|database or disk is full/.test(`${(err as { readonly code?: unknown } | undefined)?.code} ${String(err)}`);

/** Whether a folder, as `/tmp` often does, takes up memory instead of a disk. */
export function liesInMemory(folder: string): boolean {
  try {
    // Bun gives the number with a sign.
    return process.platform === 'linux' && IN_MEMORY.has(statfsSync(folder).type >>> 0);
  } catch {
    return false;
  }
}

/** Rounded up, so that something never reads as nothing. */
export const sizeText = (bytes: number): string =>
  (bytes < 1e9 ? `${Math.ceil(bytes / 1e6)} MB` : `${(Math.ceil(bytes / 1e8) / 10).toFixed(1)} GB`);
