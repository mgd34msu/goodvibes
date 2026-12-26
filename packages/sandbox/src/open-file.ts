/**
 * On macOS, an empty file which a program and all it starts keep open. The system hides the variables of its own programs
 * there, such as `sh` and `sleep`, but not this. Some programs close it for what they start.
 */
import { closeSync, constants, openSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** The file of the program with this id. */
export const openFileOf = (id: string): string | undefined =>
  (process.platform === 'darwin' ? join(tmpdir(), `goodvibes-program-${id}`) : undefined);

function create(id: string): number | undefined {
  const path = openFileOf(id);
  if (path === undefined) return undefined;
  try {
    // Nobody can write into it through what is open: only an empty one is looked for.
    return openSync(path, constants.O_RDONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
  } catch {
    return undefined;
  }
}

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
    return start([file]);
  } catch (err) {
    void forgetOpenFile(id);
    throw err;
  } finally {
    closeSync(file);
  }
}

/** After the last look at who has it open. */
export async function forgetOpenFile(id: string): Promise<void> {
  const path = openFileOf(id);
  if (path) await rm(path, { force: true }).catch(() => {});
}
