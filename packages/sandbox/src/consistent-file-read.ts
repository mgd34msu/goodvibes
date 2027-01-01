/** A file that is read piece by piece can be written meanwhile. What comes of it is still the file as it was at one time. */
import { fstat, read, type Stats } from 'node:fs';
import { promisify } from 'node:util';

const readPiece = promisify(read);
const stateOf = promisify(fstat);

/** The bytes from one place up to another, or to the end if that comes first. */
async function readAt(fd: number, from: number, to: number): Promise<Buffer> {
  const bytes = Buffer.allocUnsafe(to - from);
  let length = 0;
  for (let isEnd = false; !isEnd && length < bytes.length;) {
    const { bytesRead } = await readPiece(fd, bytes, length, bytes.length - length, from + length);
    length += bytesRead;
    isEnd = bytesRead === 0;
  }
  return bytes.subarray(0, length);
}

export interface ReadAsItWas {
  /** The error for a file that has become another one since it was opened. */
  readonly changed: () => Error;
  /** What is added to the end meanwhile, as to a log, is left out and does no harm. Otherwise a file that grows has changed, too. */
  readonly mayGrow: boolean;
}

/**
 * Reads an open file from one place up to another, piece by piece from its beginning to where it ended when it was `opened`.
 * It throws as soon as the size tells that the file has changed, and with the last piece when something in it is different.
 */
export function fileAsItWas(
  fd: number,
  opened: Pick<Stats, 'size' | 'mtimeMs' | 'ctimeMs'>,
  { changed, mayGrow }: ReadAsItWas,
): (from: number, to: number) => Promise<Buffer> {
  const given = new Map<number, { readonly to: number; readonly hash: bigint }>();
  const isStillThere = async (): Promise<boolean> => {
    for (const [from, { to, hash }] of given) if (Bun.hash.xxHash3(await readAt(fd, from, to)) !== hash) return false;
    return true;
  };
  return async (from, to) => {
    const bytes = await readAt(fd, from, to);
    const { size, mtimeMs, ctimeMs } = await stateOf(fd);
    if (bytes.length < to - from || size < opened.size || (size > opened.size && !mayGrow)) throw changed();
    given.set(from, { to, hash: Bun.hash.xxHash3(bytes) });
    const isUntouched = mtimeMs === opened.mtimeMs && ctimeMs === opened.ctimeMs;
    if (to >= opened.size && !isUntouched && !(await isStillThere())) throw changed();
    return bytes;
  };
}
