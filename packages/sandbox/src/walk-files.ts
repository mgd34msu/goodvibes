import type { HeldFolder } from './folder-handle.ts';
import { Pace } from './cooperative-scheduling.ts';

/** Something in a folder or below it. */
export interface FileBelow {
  /** From the topmost folder on, with `/` between the names. */
  readonly path: string;
  /** The folder it lies in, which is open until the next one is asked for. */
  readonly folder: HeldFolder;
  readonly name: string;
  /** Of folders, only those with nothing in them, and those that can't be looked into. */
  readonly kind: 'file' | 'link' | 'empty folder' | 'closed folder';
}

const hasCode = (err: unknown, codes: readonly string[]): boolean => err instanceof Error && 'code' in err && codes.includes(String(err.code));

/**
 * The files and links in a folder and in all folders below it, always in the same order. No link is followed, also none that
 * takes the place of a folder meanwhile. What `isLeftOut` says of a name counts for everything below it. However many there
 * are, everything else goes on in between.
 */
export async function* filesBelow(
  top: HeldFolder,
  isLeftOut: (name: string) => boolean,
  signal?: AbortSignal,
  above = '',
  pace = new Pace(),
): AsyncGenerator<FileBelow, void> {
  const entries = (await top.entries()).filter(({ name }) => !isLeftOut(name)).sort((a, b) => (a.name < b.name ? -1 : 1));
  for (const entry of entries) {
    signal?.throwIfAborted();
    if (pace.isDue()) await pace.rest();
    const { name } = entry;
    const path = `${above}${name}`;
    if (entry.isFile() || entry.isSymbolicLink()) {
      yield { path, folder: top, name, kind: entry.isFile() ? 'file' : 'link' };
      continue;
    }
    if (!entry.isDirectory()) continue;
    let folder: HeldFolder | undefined;
    try {
      folder = top.folder(name);
      let isEmpty = true;
      for await (const file of filesBelow(folder, isLeftOut, signal, `${path}/`, pace)) {
        isEmpty = false;
        yield file;
      }
      if (isEmpty) yield { path, folder: top, name, kind: 'empty folder' };
    } catch (err) {
      // It is gone, or something else has its name by now.
      if (hasCode(err, ['ENOENT', 'ENOTDIR', 'ELOOP'])) continue;
      if (!hasCode(err, ['EACCES', 'EPERM'])) throw err;
      yield { path, folder: top, name, kind: 'closed folder' };
    } finally {
      folder?.close();
    }
  }
}
