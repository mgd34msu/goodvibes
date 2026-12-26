/** What tells one state of a file from another. */
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, type Stats } from 'node:fs';
import { open } from 'node:fs/promises';

/** Of a larger file only its size and the time it was written are compared. */
export const LARGEST_READ = 16 * 1024 * 1024;
const PIECE = 64 * 1024;
// A link in its place isn't followed, and a pipe doesn't hold anybody up
const FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

export function lookAt(path: string): Stats | undefined {
  try {
    return lstatSync(path, { throwIfNoEntry: false });
  } catch {
    return undefined;
  }
}

export const sizeAndTime = ({ size, mtimeMs }: Stats): string => `${size} bytes from ${mtimeMs}`;

/** Its hash, null when it is no file any more, and nothing when it can't be read. Somebody else can go on at each step. */
export function* contentOf(path: string): Generator<void, string | null | undefined> {
  let file: number | undefined;
  try {
    file = openSync(path, FLAGS);
    if (!fstatSync(file).isFile()) return null;
    const hash = createHash('sha256');
    const piece = Buffer.allocUnsafe(PIECE);
    for (let size = 0; size <= LARGEST_READ;) {
      const read = readSync(file, piece, 0, PIECE, null);
      if (read === 0) return hash.digest('hex');
      size += read;
      hash.update(piece.subarray(0, read));
      yield;
    }
    return undefined;
  } catch (err) {
    return ['ENOENT', 'ENOTDIR', 'ELOOP'].includes((err as NodeJS.ErrnoException).code ?? '') ? null : undefined;
  } finally {
    if (file !== undefined) closeSync(file);
  }
}

/** The same for one that nobody waits for. A slow disk holds up nothing else. */
export async function hashOf(path: string): Promise<string | undefined> {
  const file = await open(path, FLAGS).catch(() => undefined);
  if (!file) return undefined;
  try {
    if (!(await file.stat()).isFile()) return undefined;
    const hash = createHash('sha256');
    const piece = Buffer.allocUnsafe(PIECE);
    for (let size = 0; size <= LARGEST_READ;) {
      const { bytesRead } = await file.read(piece, 0, PIECE, null);
      if (bytesRead === 0) return hash.digest('hex');
      size += bytesRead;
      hash.update(piece.subarray(0, bytesRead));
    }
    return undefined;
  } catch {
    return undefined;
  } finally {
    await file.close().catch(() => {});
  }
}
