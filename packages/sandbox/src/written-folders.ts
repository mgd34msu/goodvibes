import { closeSync, fdatasync, fstatSync, openSync, readFileSync, rmSync } from 'node:fs';
import { dirname } from 'node:path';
import { writeFileAtomic } from './fs-safety.ts';
import { openFolder, TO_READ, writeAllSync, type HeldFolder } from './held-folder.ts';
import { realPath } from './paths.ts';
import { folderListeners, writerOf } from './unfinished-files.ts';

const lineOf = (pid: number, folder: string): string => `\n${JSON.stringify([pid, folder])}`;

/** The folders in such a note, with the processes that wrote there. The last line may have been cut off. */
function foldersIn(file: string): Map<string, Set<number>> {
  const folders = new Map<string, Set<number>>();
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return folders;
  }
  for (const line of text.split('\n')) {
    let entry: unknown;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    const [pid, folder] = Array.isArray(entry) ? (entry as readonly unknown[]) : [];
    if (typeof pid !== 'number' || typeof folder !== 'string') continue;
    const writers = folders.get(folder);
    if (writers) writers.add(pid);
    else folders.set(folder, new Set([pid]));
  }
  return folders;
}

function isLeft(folder: HeldFolder, name: string, writers: ReadonlySet<number>): boolean {
  const pid = writerOf(name);
  if (pid === undefined || !writers.has(pid)) return false;
  if (pid !== process.pid) return true;
  const fd = folder.open(name, TO_READ);
  try {
    // Another one had this number before.
    return fstatSync(fd).ctimeMs < performance.timeOrigin;
  } finally {
    closeSync(fd);
  }
}

/**
 * The folders in which the service writes files, wherever they are, kept in a file while it runs. If it is ended by force,
 * the next one looks there for what was not whole yet. Each folder is noted once, before the first file in it: for the
 * others, it only takes a look at a list in memory.
 */
export class WrittenFolders {
  /** The line of each folder that was written to since the start. */
  private readonly own = new Map<string, string>();
  private readonly earlier: Map<string, Set<number>>;
  private fd: number;
  private isOpen = true;
  private isSyncing = false;
  private hasMore = false;

  /** `file` is one that no other process writes to. */
  constructor(private readonly file: string) {
    this.earlier = foldersIn(file);
    this.fd = openSync(file, 'a', 0o600);
    // This one is looked through at every start.
    this.own.set(dirname(file), '');
    folderListeners.add(this.note);
  }

  private readonly note = (folder: string): void => {
    if (this.own.has(folder)) return;
    try {
      const line = lineOf(process.pid, realPath(folder));
      writeAllSync(this.fd, Buffer.from(line));
      this.own.set(folder, line);
      this.sync();
    } catch {
      // The disk is full, for example. That is no reason not to write the file.
    }
  };

  /** For when the power goes. The file that is about to be written has the same way to the disk before it, so it doesn't wait for this. */
  private sync(): void {
    this.hasMore = this.isSyncing;
    if (this.isSyncing) return;
    this.isSyncing = true;
    fdatasync(this.fd, () => {
      this.isSyncing = false;
      if (this.hasMore && this.isOpen) this.sync();
    });
  }

  /** Deletes what earlier runs were writing when they were ended. */
  async clear(): Promise<void> {
    if (this.earlier.size === 0) return;
    for (const [path, writers] of [...this.earlier]) {
      try {
        const folder = openFolder(path);
        try {
          for (const { name } of await folder.entries()) if (isLeft(folder, name, writers)) folder.remove(name);
        } finally {
          folder.close();
        }
        this.earlier.delete(path);
      } catch {
        // The folder is gone, or its disk is not there now. The next start looks again.
      }
      if (!this.isOpen) return;
    }
    writeFileAtomic(this.file, [...this.linesOfEarlier(), ...this.own.values()].join(''));
    const former = this.fd;
    this.fd = openSync(this.file, 'a', 0o600);
    closeSync(former);
  }

  /** Once nothing is written any more. */
  close(): void {
    if (!this.isOpen) return;
    this.isOpen = false;
    folderListeners.delete(this.note);
    closeSync(this.fd);
    if (this.earlier.size === 0) rmSync(this.file, { force: true });
    else writeFileAtomic(this.file, this.linesOfEarlier().join(''));
  }

  private linesOfEarlier(): string[] {
    return [...this.earlier].flatMap(([folder, writers]) => [...writers].map((pid) => lineOf(pid, folder)));
  }
}
