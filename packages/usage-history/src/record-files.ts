/** Finding the files of a program and reading the lines in them, from where the last reading ended. */
import { createHash } from 'node:crypto';
import type { Stats } from 'node:fs';
import { lstat, open, readdir, readFile, realpath, stat, type FileHandle } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { inBackground, isThreadEnding } from '@goodvibes/sandbox/worker-thread-state';

export interface RecordFile {
  readonly path: string;
  readonly size: number;
  readonly changedAt: number;
  readonly inode: number;
}

/** Also where a link leads nowhere, or to itself. */
export function isMissing(err: unknown): boolean {
  const { code } = (err ?? {}) as { readonly code?: unknown };
  return code === 'ENOENT' || code === 'ENOTDIR' || code === 'ELOOP';
}

/** `look`: with `lstat`, what is said of a link is about itself and not about where it leads. */
export async function recordFile(path: string, look: (path: string) => Promise<Stats> = stat): Promise<RecordFile | undefined> {
  try {
    const { size, mtimeMs, ino } = await inBackground(() => look(path));
    return { path, size, changedAt: mtimeMs, inode: ino };
  } catch (err) {
    if (isMissing(err)) return undefined;
    throw err;
  }
}

/** The files below a folder whose name is wanted. A folder that is not there has none. */
export async function filesBelow(folder: string, isWanted: (name: string) => boolean): Promise<readonly RecordFile[]> {
  let entries;
  try {
    entries = await inBackground(() => readdir(folder, { withFileTypes: true }));
  } catch (err) {
    if (isMissing(err)) return [];
    throw err;
  }
  const found: RecordFile[] = [];
  for (const entry of entries) {
    const path = join(folder, entry.name);
    if (entry.isDirectory()) found.push(...await filesBelow(path, isWanted));
    else if (entry.isFile() && isWanted(entry.name)) {
      const file = await recordFile(path);
      if (file) found.push(file);
    }
  }
  return found;
}

/**
 * The paths of such files, for a program that can put links there from a sandbox, while GoodVibes runs in none. No link is
 * followed: the path of one in the place of a file, or of the folder, is among them, and whoever opens it has to refuse it.
 */
export async function filesAndLinksBelow(folder: string, isWanted: (name: string) => boolean): Promise<readonly string[]> {
  let entries;
  try {
    const found = await inBackground(() => lstat(folder));
    if (found.isSymbolicLink()) return [folder];
    entries = await inBackground(() => readdir(folder, { withFileTypes: true }));
  } catch (err) {
    if (isMissing(err)) return [];
    throw err;
  }
  const files = await Promise.all(entries.map((entry): readonly string[] | Promise<readonly string[]> => {
    const path = join(folder, entry.name);
    if (entry.isDirectory()) return filesAndLinksBelow(path, isWanted);
    return (entry.isFile() || entry.isSymbolicLink()) && isWanted(entry.name) ? [path] : [];
  }));
  return files.flat();
}

export interface SourceFolder {
  readonly path: string;
  /** The same for everybody who reads this very folder, on whatever way. */
  readonly source: string;
}

/** A folder by its real path; `undefined` when it is not there. A link below `within` stays in the path, so that it can be refused. */
export async function sourceFolder(program: string, folder: string, within = folder): Promise<SourceFolder | undefined> {
  try {
    const path = join(await inBackground(() => realpath(within)), relative(within, folder));
    const { ino, birthtimeNs } = await inBackground(() => stat(path, { bigint: true }));
    const source = createHash('sha256').update([program, path, ino, birthtimeNs].join('\n')).digest('hex').slice(0, 16);
    return { path, source };
  } catch (err) {
    if (isMissing(err)) return undefined;
    throw err;
  }
}

const NEW_LINE = 10;
const READ_BYTES = 1024 * 1024;
const TAIL_BYTES = 64;

/** Has a file open for as long as `read` needs it. */
function withFile<T>(path: string, read: (file: FileHandle) => Promise<T>): Promise<T> {
  return inBackground(async () => {
    const file = await open(path, 'r');
    try {
      return await read(file);
    } finally {
      await file.close();
    }
  });
}

async function bytesAt(file: FileHandle, position: number, length: number): Promise<Buffer> {
  const { buffer, bytesRead } = await file.read(Buffer.allocUnsafe(length), 0, length, position);
  return buffer.subarray(0, bytesRead);
}

/** The last bytes before a place in a file, by which it is known again. */
async function tailBefore(file: FileHandle, offset: number): Promise<Buffer> {
  const length = Math.min(TAIL_BYTES, offset);
  return length === 0 ? Buffer.alloc(0) : await bytesAt(file, offset - length, length);
}

export interface LinePlace {
  readonly offset: number;
  readonly tail: Uint8Array;
}

/** Whether a file still has the same content up to there, so that reading can go on. */
export function goesOnFrom(path: string, place: LinePlace): Promise<boolean> {
  return withFile(path, async (file) => (await tailBefore(file, place.offset)).equals(place.tail));
}

/**
 * Hands over the complete lines from `start` on, in pieces of the file; `after` is called behind each
 * piece with how far it went. What stands behind the last line break is still being written.
 */
export function readLines(
  path: string,
  start: number,
  onLine: (line: Buffer) => void,
  after: (place: LinePlace) => void,
): Promise<void> {
  return withFile(path, async (file) => {
    let offset = start;
    let position = start;
    /** What is read of a line that has not ended yet. */
    let begun: Buffer[] = [];
    while (!isThreadEnding()) {
      const piece = await bytesAt(file, position, READ_BYTES);
      if (piece.length === 0) return;
      position += piece.length;
      begun.push(piece);
      if (piece.indexOf(NEW_LINE) < 0) continue;
      const bytes = begun.length > 1 ? Buffer.concat(begun) : piece;
      let from = 0;
      for (let end = bytes.indexOf(NEW_LINE); end >= 0; end = bytes.indexOf(NEW_LINE, from)) {
        if (end > from) onLine(bytes.subarray(from, end));
        from = end + 1;
      }
      offset += from;
      begun = from < bytes.length ? [bytes.subarray(from)] : [];
      after({ offset, tail: await tailBefore(file, offset) });
    }
  });
}

/** The lines of a file that was packed once it was finished. */
export async function packedLines(path: string): Promise<readonly Buffer[]> {
  const bytes = await inBackground(async () => Bun.zstdDecompress(await readFile(path)));
  const lines: Buffer[] = [];
  for (let from = 0; from < bytes.length;) {
    const end = bytes.indexOf(NEW_LINE, from);
    const to = end < 0 ? bytes.length : end;
    if (to > from) lines.push(bytes.subarray(from, to));
    from = to + 1;
  }
  return lines;
}

export function isPacked(path: string): boolean {
  return path.endsWith('.zst');
}

/** The first line of a file; `undefined` when it has none yet. */
export async function firstLine(path: string): Promise<string | undefined> {
  if (isPacked(path)) return (await packedLines(path))[0]?.toString('utf8');
  return withFile(path, async (file) => {
    const pieces: Buffer[] = [];
    for (let position = 0; position < READ_BYTES;) {
      const piece = await bytesAt(file, position, TAIL_BYTES * 1024);
      if (piece.length === 0) return undefined;
      const end = piece.indexOf(NEW_LINE);
      pieces.push(end < 0 ? piece : piece.subarray(0, end));
      if (end >= 0) return Buffer.concat(pieces).toString('utf8');
      position += piece.length;
    }
    return undefined;
  });
}
