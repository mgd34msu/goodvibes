/**
 * Copies of a chat's files for the agent's commands and for outside programs. The files themselves lie among GoodVibes'
 * own data, which nothing may touch unasked. A copy lies outside of it, so that a program can open, change, move or
 * delete it: when it is named again, it is made again if it is not there as it was.
 */
import { createHash } from 'node:crypto';
import { constants, mkdirSync } from 'node:fs';
import { copyFile, chmod, readdir, rename, rm, stat, utimes } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, resolve } from 'node:path';
import { unfinishedPath } from '@goodvibes/documents/whole-files';

/** On the disk, unlike `/tmp`, and mostly on the one of GoodVibes' data, where a copy of any size takes no time and no room. */
function copiesOf(dataDir: string): string {
  const stated = process.env['XDG_CACHE_HOME']?.trim();
  const cache = stated && isAbsolute(stated) ? stated : join(process.env['HOME']?.trim() || homedir(), '.cache');
  // Several services can run for one user, each with its own data.
  return join(cache, 'goodvibes', 'files', createHash('sha256').update(resolve(dataDir)).digest('hex').slice(0, 8));
}

/** The folder with the copies of a session, made if it is not there. Undefined where that isn't possible. */
export function workingCopiesDir(dataDir: string, sessionId: string): string | undefined {
  const dir = join(copiesOf(dataDir), encodeURIComponent(sessionId).replaceAll('.', '%2E'));
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
  } catch {
    return undefined;
  }
}

const making = new Map<string, Promise<string>>();

async function make(from: string, dir: string): Promise<string> {
  const { size, mtimeMs, mtime } = await stat(from);
  const [, hash = '', name = basename(from)] = /^([0-9a-f]{16})-(.+)$/s.exec(basename(from)) ?? [];
  // One that has been changed belongs to who changed it, so the next one gets another name.
  for (let nth = 1; ; nth += 1) {
    const path = join(dir, hash ? `${hash}${nth > 1 ? `_${nth}` : ''}-${name}` : `${nth > 1 ? `${nth}-` : ''}${name}`);
    const there = await stat(path).catch(() => undefined);
    if (there?.isFile() && there.size === size && Math.abs(there.mtimeMs - mtimeMs) < 1) return path;
    if (there) continue;
    const unfinished = unfinishedPath(path);
    try {
      await copyFile(from, unfinished, constants.COPYFILE_FICLONE);
      await chmod(unfinished, 0o600);
      await utimes(unfinished, mtime, mtime);
      await rename(unfinished, path);
    } catch (err) {
      await rm(unfinished, { force: true }).catch(() => {});
      throw err;
    }
    return path;
  }
}

/** The path of a copy of `from`, which is one of the session's files and stays as it is. */
export async function workingCopy(dataDir: string, sessionId: string, from: string): Promise<string> {
  const dir = workingCopiesDir(dataDir, sessionId);
  if (dir === undefined) return from;
  const key = `${dir}\n${from}`;
  const known = making.get(key);
  if (known) return known;
  // Without a copy, for example because the drive is full, the program can still read the file itself.
  const made = make(from, dir).catch((err: unknown) => {
    console.error(`[goodvibes-daemon] ${basename(from)} could not be copied for commands: ${err instanceof Error ? err.message : String(err)}`);
    return from;
  }).finally(() => making.delete(key));
  making.set(key, made);
  return made;
}

export async function removeWorkingCopies(dataDir: string, sessionId: string): Promise<void> {
  await rm(join(copiesOf(dataDir), encodeURIComponent(sessionId).replaceAll('.', '%2E')), { recursive: true, force: true });
}

/** Removes the copies of sessions that are gone. */
export async function removeOldWorkingCopies(dataDir: string, sessionIds: () => ReadonlySet<string>): Promise<void> {
  const all = copiesOf(dataDir);
  const names = await readdir(all).catch(() => []);
  if (names.length === 0) return;
  const kept = new Set([...sessionIds()].map((id) => encodeURIComponent(id).replaceAll('.', '%2E')));
  await Promise.all(names.filter((name) => !kept.has(name)).map((name) => rm(join(all, name), { recursive: true, force: true }).catch(() => {})));
}
