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
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { open } from 'node:fs/promises';
import { dirname } from 'node:path';

/**
 * Ensure `dirPath` exists as a private (`0700`) real directory, refusing symlinks or
 * non-directories both before and after `mkdirSync`.
 */
export function ensurePrivateStateDir(dirPath: string, label: string): void {
  try {
    const dirSt = lstatSync(dirPath);
    if (dirSt.isSymbolicLink() || !dirSt.isDirectory()) {
      throw new Error(`Refusing symlink or non-directory ${label} dir at ${dirPath}`);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  const postDirSt = lstatSync(dirPath);
  if (postDirSt.isSymbolicLink() || !postDirSt.isDirectory()) {
    throw new Error(`Refusing symlink or non-directory ${label} dir at ${dirPath}`);
  }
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
    const lst = lstatSync(filePath);
    if (lst.isSymbolicLink() || !lst.isFile()) {
      return null;
    }
  } catch {
    return null;
  }

  const openFlags = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0);
  let fd: number;
  try {
    fd = openSync(filePath, openFlags);
  } catch {
    return null;
  }

  try {
    if (!fstatSync(fd).isFile()) {
      return null;
    }
    return readFileSync(fd, 'utf8');
  } catch {
    return null;
  } finally {
    try {
      closeSync(fd);
    } catch {
      // ignore close errors
    }
  }
}

const unfinishedPath = (filePath: string): string => `${filePath}.tmp.${process.pid}.${randomUUID()}`;

const PART_CHARS = 1024 * 1024;

/**
 * Writes a long text while other work goes on, under the name of an unfinished file in the same folder. Whoever has a use
 * for it gives it its own name. In one piece, 20 MB hold up the window for 0.2 s on a busy disk.
 */
export async function writePrivateTextAside(filePath: string, text: string, label: string, onPart = (_part: string): void => {}): Promise<string> {
  ensurePrivateStateDir(dirname(filePath), label);
  const tmpPath = unfinishedPath(filePath);
  try {
    // Bun's `createWriteStream` leaves out what a full disk didn't take, without an error.
    const file = await open(tmpPath, 'wx', 0o600);
    try {
      for (let from = 0, to = 0; from < text.length; from = to) {
        to = from + PART_CHARS;
        // A character of two halves stays whole.
        if (/[\ud800-\udbff]/.test(text.charAt(to - 1))) to += 1;
        const part = text.slice(from, to);
        onPart(part);
        await file.appendFile(part);
      }
    } finally {
      await file.close();
    }
    return tmpPath;
  } catch (err) {
    rmSync(tmpPath, { force: true });
    throw err;
  }
}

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
