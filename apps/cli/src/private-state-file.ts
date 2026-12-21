import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname } from 'node:path';

const DEFAULT_MAX_PRIVATE_FILE_BYTES = 4 * 1024 * 1024;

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
 * Returns `null` if the file does not exist, is a symlink/non-regular file, or exceeds `maxBytes`.
 */
export function readRegularPrivateFile(
  filePath: string,
  maxBytes: number = DEFAULT_MAX_PRIVATE_FILE_BYTES,
): string | null {
  try {
    const lst = lstatSync(filePath);
    if (lst.isSymbolicLink() || !lst.isFile() || lst.size > maxBytes) {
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
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > maxBytes) {
      return null;
    }
    const chunks: Buffer[] = [];
    const buf = Buffer.allocUnsafe(Math.min(65536, maxBytes + 1));
    let total = 0;
    while (true) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      total += n;
      if (total > maxBytes) {
        return null;
      }
      chunks.push(Buffer.from(buf.subarray(0, n)));
    }
    return Buffer.concat(chunks).toString('utf8');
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

/**
 * Atomically write UTF-8 text to a private (`0600`) state file after refusing symlinked
 * parent directories and symlink/directory target paths, cleaning up any temporary file on error.
 */
export function writePrivateTextAtomic(filePath: string, content: string, label: string): void {
  ensurePrivateStateDir(dirname(filePath), label);
  assertNotSymlinkOrDir(filePath, label);
  const tmpPath = `${filePath}.tmp.${process.pid}.${randomUUID()}`;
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
