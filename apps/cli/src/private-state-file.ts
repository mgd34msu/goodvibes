import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname } from 'node:path';

/** Whether a folder is there. Refuses a symlink, and what is no folder. */
export function isPrivateStateDir(dirPath: string, label: string): boolean {
  const dirSt = lstatSync(dirPath, { throwIfNoEntry: false });
  // A symlink isn't followed here, so it is no folder either.
  if (dirSt && !dirSt.isDirectory()) throw new Error(`Refusing symlink or non-directory ${label} dir at ${dirPath}`);
  return dirSt !== undefined;
}

/**
 * Ensure `dirPath` exists as a private (`0700`) real directory, refusing symlinks or
 * non-directories both before and after `mkdirSync`.
 */
export function ensurePrivateStateDir(dirPath: string, label: string): void {
  isPrivateStateDir(dirPath, label);
  mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  isPrivateStateDir(dirPath, label);
}

/**
 * Refuse overwriting an existing symbolic link or directory at `filePath`.
 */
export function assertNotSymlinkOrDir(filePath: string, label?: string): void {
  try {
    const fileSt = lstatSync(filePath);
    if (fileSt.isSymbolicLink() || fileSt.isDirectory()) {
      const suffix = label ? ` (${label})` : '';
      throw new Error(`Refusing to overwrite symlink or directory${suffix} at ${filePath}`);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
}

/**
 * Read a local private regular file without following symlinks or blocking on FIFOs/devices.
 * Returns `null` if the file does not exist or is a symlink/non-regular file. It has no limit of size: whoever writes these files
 * reads them first, and one that was not read would be written anew without what is in it.
 */
export function readRegularPrivateFile(filePath: string): string | null {
  try {
    return textOf(filePath) ?? null;
  } catch {
    return null;
  }
}

/** `undefined` when there is no such file. Throws when it can't be read. */
function textOf(filePath: string): string | undefined {
  const st = lstatSync(filePath, { throwIfNoEntry: false });
  if (!st) return undefined;
  if (st.isSymbolicLink()) throw new Error('it is only a link to another file');
  if (!st.isFile()) throw new Error('it is not a file');
  const fd = openSync(filePath, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0));
  try {
    if (!fstatSync(fd).isFile()) throw new Error('it is not a file');
    return readFileSync(fd, 'utf8');
  } finally {
    try {
      closeSync(fd);
    } catch {
      // ignore close errors
    }
  }
}

export interface PrivateJson<T> {
  /** Not there when there is no such file either. */
  readonly value?: T | undefined;
  /** Why it can't be read. */
  readonly problem?: string | undefined;
}

/** What a private JSON file holds. `take` gives nothing for what was not written by GoodVibes. */
export function readPrivateJson<T>(filePath: string, take: (value: unknown) => T | undefined): PrivateJson<T> {
  try {
    const text = textOf(filePath);
    if (text === undefined) return {};
    const value = take(JSON.parse(text));
    return value === undefined ? { problem: 'it is not in the form that GoodVibes writes' } : { value };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return { problem: err instanceof SyntaxError ? `it is not valid JSON (${reason})` : reason };
  }
}

/** The name under which a file that can't be read is kept when a new one takes its place. A backup holds it too. */
export const putAsideName = (filePath: string): string => `${filePath}.corrupt.${Date.now()}`;

/** What is said where the contents of such a file should be, when it can't be read. `take` as in `readPrivateJson`. */
export function whyNotReadable(filePath: string, take: (value: unknown) => unknown): string | undefined {
  const { problem } = readPrivateJson(filePath, take);
  if (problem === undefined) return undefined;
  const isFile = lstatSync(filePath, { throwIfNoEntry: false })?.isFile() ?? false;
  return `${filePath} can't be read: ${problem}.${isFile ? ' What is saved next begins a new file, and this one is kept beside it.' : ''}`;
}

const unfinishedPath = (filePath: string): string => `${filePath}.tmp.${process.pid}.${randomUUID()}`;

/**
 * Atomically write UTF-8 text to a private (`0600`) state file after refusing symlinked
 * parent directories and symlink/directory target paths, cleaning up any temporary file on error.
 */
export function writePrivateTextAtomic(filePath: string, content: string, label: string): void {
  ensurePrivateStateDir(dirname(filePath), label);
  assertNotSymlinkOrDir(filePath, label);
  const tmpPath = unfinishedPath(filePath);
  try {
    writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    try {
      chmodSync(tmpPath, 0o600);
    } catch {
      /* ignore on win32 */
    }
    renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      /* ignore cleanup error */
    }
    throw err;
  }
}

/**
 * Atomically persist serialized JSON to a private (`0600`) state file with pre/post `lstatSync`
 * parent-directory and target-file symlink guards.
 */
export function writePrivateJsonAtomic(filePath: string, serialized: string, label: string): void {
  writePrivateTextAtomic(filePath, serialized, label);
}

/** The same for a file that others may have changed by hand: what can't be read of it isn't lost. `take` as in `readPrivateJson`. */
export function replacePrivateJson(filePath: string, serialized: string, label: string, take: (value: unknown) => unknown): void {
  assertNotSymlinkOrDir(filePath, label);
  if (readPrivateJson(filePath, take).problem !== undefined) renameSync(filePath, putAsideName(filePath));
  writePrivateJsonAtomic(filePath, serialized, label);
}
