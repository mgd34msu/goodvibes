import { randomUUID } from 'node:crypto';
import { close, constants, mkdirSync, openSync, readSync, rm, rmSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { freeSpaceIn, liesInMemory } from '@goodvibes/sandbox';

/** Where a service keeps what its clients have not read yet. Nothing of `runtime` is in a backup. */
export const waitingFolder = (dataDir: string): string => join(dataDir, 'runtime', 'unread');

/** Deletes what a service has left there that was ended by force. */
export function clearWaiting(dataDir: string): void {
  rmSync(waitingFolder(dataDir), { recursive: true, force: true });
}

const FILE_BYTES = 4 * 1024 * 1024;
/** So much stays free, for the database and everybody else. */
export const SPACE_LEFT_BYTES = 256 * 1024 * 1024;
/** In front of each text, for its length. */
const LENGTH_BYTES = 4;

interface WaitingFile {
  readonly path: string;
  readonly fd: number;
  written: number;
  read: number;
}

/** Texts that wait for one client, in files of a few megabytes each, which go as soon as they are read. */
export class WaitingOnDisk {
  private readonly files: WaitingFile[] = [];

  constructor(private readonly folder: string) {}

  /** Puts a text behind the others. False when there is no room for it, or it can't be written. */
  add(text: string): boolean {
    const bytes = Buffer.allocUnsafe(LENGTH_BYTES + Buffer.byteLength(text));
    bytes.writeUInt32LE(bytes.length - LENGTH_BYTES);
    bytes.write(text, LENGTH_BYTES);
    try {
      let file = this.files.at(-1);
      if (!file || (file.written > 0 && file.written + bytes.length > FILE_BYTES)) {
        // In a folder in memory it would only take up more of that.
        mkdirSync(this.folder, { recursive: true, mode: 0o700 });
        if (liesInMemory(this.folder) || (freeSpaceIn(this.folder) ?? Infinity) < Math.max(FILE_BYTES, bytes.length) + SPACE_LEFT_BYTES) return false;
        file = this.begin();
      }
      for (let done = 0; done < bytes.length;) {
        const count = writeSync(file.fd, bytes, done, bytes.length - done, file.written + done);
        if (count === 0) return false;
        done += count;
      }
      file.written += bytes.length;
      return true;
    } catch {
      return false;
    }
  }

  /** Takes the first of them out. */
  next(): string {
    const [file] = this.files;
    if (!file) throw new Error('Nothing is waiting on the disk');
    const text = this.read(file, this.read(file, LENGTH_BYTES).readUInt32LE()).toString('utf8');
    if (file.read === file.written) {
      if (this.files.length > 1) this.remove(this.files.shift()!);
      else file.read = file.written = 0;
    }
    return text;
  }

  clear(): void {
    for (const file of this.files.splice(0)) this.remove(file);
  }

  private begin(): WaitingFile {
    const path = join(this.folder, randomUUID());
    const fd = openSync(path, constants.O_CREAT | constants.O_EXCL | constants.O_RDWR | (constants.O_NOFOLLOW ?? 0), 0o600);
    const file = { path, fd, written: 0, read: 0 };
    this.files.push(file);
    try {
      // Open, it goes on without its name, and nothing is left of it when the service is ended by force. Windows doesn't allow it.
      rmSync(path);
    } catch {
      // It goes when it is closed.
    }
    return file;
  }

  private read(file: WaitingFile, length: number): Buffer {
    const bytes = Buffer.allocUnsafe(length);
    for (let done = 0; done < length;) {
      const count = readSync(file.fd, bytes, done, length - done, file.read);
      if (count === 0) throw new Error('A text that waited on the disk is not whole');
      done += count;
      file.read += count;
    }
    return bytes;
  }

  /** Beside everything else: with its last name gone, the disk gives its room back when it is closed, which takes a while. */
  private remove({ path, fd }: WaitingFile): void {
    close(fd, () => rm(path, { force: true }, () => {}));
  }
}
