/**
 * An empty file which a program and all it starts keep open. That says whose they are on macOS, where the system hides the
 * variables of its own programs, such as `sh` and `sleep`, and on Linux where a program can't be given a number (see
 * "lock-limit.ts"). Some programs close it for what they start; on macOS, "mac-process-tree.ts" finds that.
 */
import { closeSync, constants, openSync, readlinkSync, rmSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { basename } from 'node:path';
import { leftFileOf, openFileNameOf, openFileOf } from './mac-orphan-record.ts';
import { forgetFamily } from './mac-process-tree.ts';

function create(id: string): number | undefined {
  if (process.platform !== 'darwin' && process.platform !== 'linux') return undefined;
  try {
    // Nobody can write into it through what is open: only an empty one is looked for.
    return openSync(openFileOf(id), constants.O_RDONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
  } catch {
    return undefined;
  }
}

/** Starts a program, which gets the descriptors `start` is called with beside its others. */
export function startWithOpenFile<T>(id: string, start: (descriptors: readonly number[]) => T): T {
  const file = create(id);
  if (file === undefined) return start([]);
  try {
    // Linux tells its name even then.
    if (process.platform === 'linux') rmSync(openFileOf(id), { force: true });
    return start([file]);
  } catch (err) {
    void forgetOpenFile(id);
    throw err;
  } finally {
    closeSync(file);
  }
}

/** On Linux, which of these programs a process belongs to by what it has open as 3. */
export function openFileIn(pid: number, ids: readonly string[]): string | undefined {
  try {
    const name = basename(readlinkSync(`/proc/${pid}/fd/3`)).replace(/ \(deleted\)$/, '');
    return ids.find((id) => name === openFileNameOf(id));
  } catch {
    // It has ended, or has nothing there.
    return undefined;
  }
}

/** After the last look at whose a process is. On Linux, the file was gone at once. */
export async function forgetOpenFile(id: string): Promise<void> {
  forgetFamily(id);
  if (process.platform === 'linux') return;
  await Promise.all([openFileOf(id), leftFileOf(id)].map((file) => rm(file, { force: true }).catch(() => {})));
}
