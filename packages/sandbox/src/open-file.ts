/**
 * An empty file which a program and all it starts keep open. That says whose they are when they don't have their variables
 * any more, and on macOS, where the system hides those of its own programs, such as `sh` and `sleep`. Some programs close
 * it for what they start.
 */
import { closeSync, constants, openSync, readlinkSync, rmSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';

const nameOf = (id: string): string => `goodvibes-program-${id}`;
export const openFileOf = (id: string): string => join(tmpdir(), nameOf(id));

function create(id: string): number | undefined {
  if (process.platform !== 'darwin' && process.platform !== 'linux') return undefined;
  try {
    // Nobody can write into it through what is open: only an empty one is looked for.
    return openSync(openFileOf(id), constants.O_RDONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
  } catch {
    return undefined;
  }
}

/** For a program that opens it itself, as 3. */
export function makeOpenFile(id: string): string | undefined {
  const file = create(id);
  if (file === undefined) return undefined;
  closeSync(file);
  return openFileOf(id);
}

/** Starts a program, which gets the descriptors `start` is called with beside the usual three. */
export function startWithOpenFile<T>(id: string | undefined, start: (descriptors: readonly number[]) => T): T {
  const file = id === undefined ? undefined : create(id);
  if (id === undefined || file === undefined) return start([]);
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
    return ids.find((id) => name === nameOf(id));
  } catch {
    // It has ended, or has nothing there.
    return undefined;
  }
}

/** After the last look at who has it open. */
export async function forgetOpenFile(id: string): Promise<void> {
  await rm(openFileOf(id), { force: true }).catch(() => {});
}
