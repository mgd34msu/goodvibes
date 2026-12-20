import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
} from 'node:fs';

/**
 * Read a regular file without following a final symlink (`O_NOFOLLOW` on POSIX, `lstatSync`
 * refusal on Windows), rejecting non-regular files (directories, FIFOs, sockets, devices) and
 * enforcing an optional byte ceiling.
 */
export function readFileNoFollowSync(
  filePath: string,
  options?: { readonly maxBytes?: number | undefined },
): Buffer {
  const maxBytes = options?.maxBytes;
  let fd: number;
  if (process.platform !== 'win32' && constants.O_NOFOLLOW !== undefined) {
    const flags = constants.O_RDONLY | constants.O_NOFOLLOW | (constants.O_NONBLOCK ?? 0);
    fd = openSync(filePath, flags);
  } else {
    const lst = lstatSync(filePath);
    if (lst.isSymbolicLink()) {
      const err = new Error(`ELOOP: refused to follow symbolic link "${filePath}"`) as NodeJS.ErrnoException;
      err.code = 'ELOOP';
      throw err;
    }
    if (!lst.isFile()) {
      throw new Error(`Refused to read non-regular file "${filePath}"`);
    }
    fd = openSync(filePath, 'r');
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) {
      throw new Error(`Refused to read non-regular file "${filePath}"`);
    }
    if (maxBytes !== undefined && st.size > maxBytes) {
      throw new Error(`File "${filePath}" exceeds maximum allowed size of ${maxBytes} bytes`);
    }
    const chunks: Buffer[] = [];
    let total = 0;
    const chunkSize = 65_536;
    for (;;) {
      const buf = Buffer.allocUnsafe(chunkSize);
      const n = readSync(fd, buf, 0, chunkSize, null);
      if (n <= 0) break;
      total += n;
      if (maxBytes !== undefined && total > maxBytes) {
        throw new Error(`File "${filePath}" exceeds maximum allowed size of ${maxBytes} bytes`);
      }
      chunks.push(n === chunkSize ? buf : buf.subarray(0, n));
    }
    return chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, total);
  } finally {
    closeSync(fd);
  }
}

/** Read a UTF-8 regular file without following a final symlink. */
export function readTextFileNoFollowSync(
  filePath: string,
  options?: { readonly maxBytes?: number | undefined },
): string {
  return readFileNoFollowSync(filePath, options).toString('utf8');
}
