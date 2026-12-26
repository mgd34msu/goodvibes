/* Where a backup is put together and written: a private folder for the copies of the databases, and a file that is there only when it is whole. */
import { randomBytes } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { open, rename, unlink, type FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { freeSpaceIn, liesInMemory, sizeText, syncDirectoryBestEffort } from '@goodvibes/sandbox';
import { assertNotSymlinkIfExists } from './backup-archive.ts';
import { processOfStage, stageFolderName } from './backup-content.ts';

const UNFINISHED_FILE = /^unfinished-backup-(\d+)-[0-9a-f]+\.gvbackup$/;

/** What this process is working with now. Everything else that has its number is left from a former one. */
const inUse = new Set<string>();

function isLeftOver(path: string, pid: number | undefined): boolean {
  if (pid === undefined || inUse.has(path)) return false;
  if (pid !== process.pid) {
    try {
      process.kill(pid, 0);
      return false;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ESRCH') return false;
    }
  }
  const there = lstatSync(path, { throwIfNoEntry: false });
  return there !== undefined && (process.getuid === undefined || there.uid === process.getuid());
}

function clearLeftovers(folder: string, processOf: (name: string) => number | undefined): void {
  let names: string[];
  try {
    names = readdirSync(folder);
  } catch {
    return;
  }
  for (const name of names) {
    const path = join(folder, name);
    if (!isLeftOver(path, processOf(name))) continue;
    try {
      rmSync(path, { recursive: true, force: true });
    } catch {
      // The next one tries again.
    }
  }
}

const processOfUnfinished = (name: string): number | undefined => {
  const pid = UNFINISHED_FILE.exec(name)?.[1];
  return pid === undefined ? undefined : Number(pid);
};

/** The temporary folders that lie on a disk. `/tmp` is often in memory. */
const temporaryFolders = (): readonly string[] =>
  [...new Set([tmpdir(), '/var/tmp'])].filter((folder) => existsSync(folder) && !liesInMemory(folder));

/** Deletes the copies of databases that a backup has left which was cut off. */
export function clearBackupLeftovers(dataDir: string): void {
  for (const folder of [dataDir, ...temporaryFolders()]) clearLeftovers(folder, processOfStage);
}

/** `where` begins with a word like "in". */
export const notEnoughSpace = (what: string, where: string, needed: number, free: number): Error => new Error(
  `There is not enough space on the disk: ${what} needs ${sizeText(needed)} ${where}, and ${sizeText(free)} are free, so ${sizeText(needed - free)} are missing.`,
);

/** Throws when there is less space than is needed for something. */
export function expectSpace(folder: string, needed: number, what: string): void {
  const free = freeSpaceIn(folder);
  if (free !== undefined && free < needed) throw notEnoughSpace(what, `in "${folder}"`, needed, free);
}

/** The same in plain words for the error of a disk that got full meanwhile. */
export function saidPlainly(err: unknown, folder: string): unknown {
  const code = err instanceof Error && 'code' in err ? err.code : undefined;
  if (code !== 'ENOSPC' && code !== 'EDQUOT' && code !== 'SQLITE_FULL') return err;
  const free = freeSpaceIn(folder);
  return new Error(`The disk with "${folder}" got full${free === undefined ? '' : `: ${sizeText(free)} are free now`}. Make some space and try again.`);
}

/** Makes a folder for `what`, so many bytes that only the user can read, where there is space for them. */
export function makeStageFolder(dataDir: string, needed: number, what: string): string {
  clearBackupLeftovers(dataDir);
  let best: { readonly folder: string; readonly free: number } | undefined;
  for (const folder of [dataDir, ...temporaryFolders()]) {
    const free = freeSpaceIn(folder);
    if (free !== undefined && free < needed) {
      if (!best || free > best.free) best = { folder, free };
      continue;
    }
    const stage = join(folder, stageFolderName(randomBytes(6).toString('hex')));
    try {
      mkdirSync(stage, { mode: 0o700 });
    } catch (err) {
      if (folder === dataDir && !['EACCES', 'EROFS', 'EPERM'].includes((err as NodeJS.ErrnoException).code ?? '')) throw err;
      continue;
    }
    inUse.add(stage);
    return stage;
  }
  if (best) throw notEnoughSpace(what, `in "${best.folder}"`, needed, best.free);
  throw new Error(`No folder could be made for ${what}, neither in "${dataDir}" nor in the temporary folder.`);
}

export function dropStageFolder(stage: string): void {
  try {
    rmSync(stage, { recursive: true, force: true });
  } catch {
    // The next backup or the next start of the service tries again.
  }
  inUse.delete(stage);
}

/** Where a backup goes. Throws when something other than a file is there. */
export function placeForBackup(outFile: string): string {
  const wanted = resolve(outFile);
  const path = existsSync(dirname(wanted)) ? join(realpathSync(dirname(wanted)), basename(wanted)) : wanted;
  const there = assertNotSymlinkIfExists(path);
  if (there && !there.isFile()) throw new Error(`"${path}" is not a file, so no backup can be written there`);
  return path;
}

export async function writeFully(file: FileHandle, bytes: Uint8Array): Promise<void> {
  for (let at = 0; at < bytes.byteLength;) at += (await file.write(bytes, at, bytes.byteLength - at)).bytesWritten;
}

/**
 * Writes a backup beside the place it is for and puts it there once it is whole. What is there already stays until then,
 * and nothing is left of one that was not finished. `check` looks at the finished file first.
 */
export async function writeBackupFile(
  outFile: string,
  pieces: AsyncIterable<Uint8Array>,
  check?: (path: string) => Promise<unknown>,
): Promise<{ readonly path: string; readonly bytes: number }> {
  mkdirSync(dirname(resolve(outFile)), { recursive: true, mode: 0o700 });
  const path = placeForBackup(outFile);
  const folder = dirname(path);
  clearLeftovers(folder, processOfUnfinished);
  const unfinished = join(folder, `unfinished-backup-${process.pid}-${randomBytes(6).toString('hex')}.gvbackup`);
  inUse.add(unfinished);
  let bytes = 0;
  try {
    const file = await open(unfinished, 'wx', 0o600);
    try {
      for await (const piece of pieces) {
        await writeFully(file, piece);
        bytes += piece.byteLength;
      }
      await file.sync();
    } finally {
      await file.close();
    }
    await check?.(unfinished);
    await rename(unfinished, path);
    syncDirectoryBestEffort(folder);
    return { path, bytes };
  } catch (err) {
    await unlink(unfinished).catch(() => {});
    throw saidPlainly(err, folder);
  } finally {
    inUse.delete(unfinished);
  }
}
