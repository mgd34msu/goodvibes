/* Files are written under another name until they are whole. Who is ended by force meanwhile, or has no power any more, leaves that one behind. */
import { existsSync, lstatSync, readdirSync, unlinkSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { basename, dirname, join } from 'node:path';
import { firstChars } from '@goodvibes/contracts';
import { processStartedAt } from './process-start.ts';

/**
 * What a file is called until it is whole. Not with all of a long name, which may already be as long as a name can be,
 * and so that no other program can have called it that.
 */
export const unfinishedName = (name: string): string => `${firstChars(name, 60)}.goodvibes.tmp.${process.pid}.${randomBytes(6).toString('hex')}`;

const UNFINISHED_NAME = /\.goodvibes\.tmp\.(\d+)\.[0-9a-f]{12}$/;

export const hasUnfinishedName = (path: string): boolean => UNFINISHED_NAME.test(path);

/** The number of the process that gave a file this unfinished name. */
export function writerOf(name: string): number | undefined {
  const pid = UNFINISHED_NAME.exec(name)?.[1];
  return pid === undefined ? undefined : Number(pid);
}

/**
 * The same for the other names that are given in GoodVibes' own folders. Version 4.4.0 and earlier ones gave them in
 * projects too, but there they stay: other programs name their unfinished files the same way.
 */
function writerInOwnFolder(name: string): number | undefined {
  const [, first, second] = /\.(?:tmp[.-](\d+)[.-][0-9a-f][0-9a-f.-]{11,}|(\d+)\.[0-9a-f]{8}-[0-9a-f-]{27}\.tmp)$/.exec(name) ?? [];
  const pid = first ?? second;
  return pid === undefined ? undefined : Number(pid);
}

function isGone(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

/**
 * Whether the process with this number can be the one that made this file or folder. Once the computer was started again, the
 * numbers belong to others, and those began after the last change. The time of that also changes with the name.
 */
export function isMakerRunning(pid: number, path: string): boolean {
  const startedAt = processStartedAt(pid);
  return startedAt === undefined ? !isGone(pid) : startedAt <= lstatSync(path).ctimeMs;
}

/** Whether nobody goes on with what has this unfinished name. Not for what this process may be in the middle of. */
export function isLeftBehind(path: string): boolean {
  const pid = writerInOwnFolder(basename(path));
  return pid !== undefined && (pid === process.pid || !isMakerRunning(pid, path));
}

/** Deletes what is left in a folder of files that nobody is writing any more. `own` only where GoodVibes names all files. */
export function removeUnfinishedFiles(folder: string, whose: 'own' | 'project' = 'own'): void {
  const writer = whose === 'own' ? writerInOwnFolder : writerOf;
  for (const name of readdirSync(folder)) {
    const pid = writer(name);
    if (!pid) continue;
    const path = join(folder, name);
    try {
      if (!isMakerRunning(pid, path)) unlinkSync(path);
    } catch {
      // The next start tries again.
    }
  }
}

function isInRepository(path: string): boolean {
  const folder = dirname(path);
  return folder !== path && (isTopOfRepository(folder) || isInRepository(folder));
}

/** `.git` is a folder or a file. Git passes over an empty folder of that name and looks further up. */
function isTopOfRepository(folder: string): boolean {
  const own = join(folder, '.git');
  return existsSync(join(own, 'HEAD')) || (existsSync(own) && !existsSync(`${own}/`));
}

/**
 * For whoever comes across a file of a project anyway: deletes it if an earlier run of GoodVibes was writing it when that
 * was ended, and says so. After a power cut nothing else may tell of it. In a repository only for the one who knows that
 * it was not committed (`isUntracked`).
 */
export function removeIfUnfinished(path: string, isUntracked = false): boolean {
  const pid = writerOf(path);
  if (pid === undefined || (!isUntracked && isInRepository(path))) return false;
  try {
    // In a shared folder, another computer may be writing it now.
    if (lstatSync(path).ctimeMs >= performance.timeOrigin || isMakerRunning(pid, path)) return false;
    unlinkSync(path);
    return true;
  } catch {
    return false;
  }
}

/** Hears of each folder before a file is written in it. */
export const folderListeners = new Set<(folder: string) => void>();
