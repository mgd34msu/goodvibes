/* Files are written under another name until they are whole. Who is ended by force meanwhile, or has no power any more, leaves that one behind. */
import { lstatSync, readdirSync, unlinkSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';

/** What a file is called until it is whole. Not with all of a long name, which may already be as long as a name can be. */
export const unfinishedName = (name: string): string => `${name.slice(0, 60)}.tmp.${process.pid}.${randomBytes(6).toString('hex')}`;

/** The number of the process that gave a file this unfinished name. */
export function writerOf(name: string): number | undefined {
  const pid = /\.tmp\.(\d+)\.[0-9a-f]{12}$/.exec(name)?.[1];
  return pid === undefined ? undefined : Number(pid);
}

/** The same for the other names that are given in GoodVibes' own folders. Anywhere else, such a file may be somebody's. */
function writerInOwnFolder(name: string): number | undefined {
  const [, first, second] = /\.(?:tmp[.-](\d+)[.-][0-9a-f][0-9a-f.-]*|(\d+)\.[0-9a-f-]+\.tmp)$/.exec(name) ?? [];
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

/** Whether nobody goes on with what has this unfinished name. Not for what this process may be in the middle of. */
export function isLeftBehind(name: string): boolean {
  const pid = writerOf(name);
  return pid !== undefined && (pid === process.pid || isGone(pid));
}

/** Whether it can't be one that this process is writing: with the same number, another one had that before. */
export const isFromBefore = (st: { readonly mtimeMs: number }): boolean => st.mtimeMs < performance.timeOrigin;

/** Deletes what is left in a folder of files that nobody is writing any more. */
export function removeUnfinishedFiles(folder: string, whose: 'own' | 'project' = 'own'): void {
  const writer = whose === 'own' ? writerInOwnFolder : writerOf;
  for (const name of readdirSync(folder)) {
    const pid = writer(name);
    if (!pid) continue;
    const path = join(folder, name);
    try {
      if (pid === process.pid ? isFromBefore(lstatSync(path)) : isGone(pid)) unlinkSync(path);
    } catch {
      // The next start tries again.
    }
  }
}

/** Hears of each folder before a file is written in it. */
export const folderListeners = new Set<(folder: string) => void>();
