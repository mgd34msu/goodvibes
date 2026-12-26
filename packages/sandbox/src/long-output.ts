import { randomUUID } from 'node:crypto';
import { constants, writeSync } from 'node:fs';
import { open, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { freeSpaceIn, sizeText } from './free-space.ts';

const NEW_LINE = 10;
const MANY_BYTES = 4 * 1024 * 1024;

const amount = (bytes: number): string => (bytes < 1e6 ? `${Math.ceil(bytes / 1e3)} KB` : sizeText(bytes));

export function newLinesIn(bytes: Uint8Array): number {
  let count = 0;
  for (let at = 0; at < bytes.length; at += 1) if (bytes[at] === NEW_LINE) count += 1;
  return count;
}

/** How much of the bytes there is without a character of UTF-8 that is cut off at the end. */
export function wholeCharacters(bytes: Uint8Array): number {
  for (let back = 1; back <= 3 && back <= bytes.length; back += 1) {
    const byte = bytes[bytes.length - back] ?? 0;
    if ((byte & 0xc0) === 0x80) continue;
    const length = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : byte >= 0xc0 ? 2 : 1;
    return length > back ? bytes.length - back : bytes.length;
  }
  return bytes.length;
}

/** A long output of which only the beginning and the end are shown. */
export interface WholeOutput {
  readonly bytes: number;
  readonly lines: number;
  /** The file with all of it, by the path the commands and tools of the session have for it. */
  readonly path?: string | undefined;
}

/** Where the file goes. */
export interface OutputPlace {
  readonly folder: string;
  /** What the commands and tools of the session call that folder. */
  readonly shownAs: string;
}

/**
 * The output of a command, however long it is. Once it is longer than what is shown, only its beginning and its end stay
 * in memory, and all of it goes into a file.
 */
export class LongOutput {
  private bytes = 0;
  private newLines = 0;
  private isInLine = false;
  private start: Uint8Array[] = [];
  /** Undefined as long as nothing had to be left out. */
  private end: Uint8Array[] | undefined;
  private endBytes = 0;
  private readonly startSize: number;
  private readonly endSize: number;
  private readonly name = `output-${randomUUID().slice(0, 8)}.txt`;
  /** Null once nothing more can be written. */
  private file: FileHandle | null | undefined;
  private inFile = 0;
  private writing: Promise<void> = Promise.resolve();

  /** Up to `shown` bytes are shown. Without a place, the rest is only counted. */
  constructor(private readonly shown: number, private readonly place?: OutputPlace | undefined) {
    this.startSize = Math.floor(shown * 0.6);
    this.endSize = shown - this.startSize;
  }

  /** Whoever waits for what this returns is not faster than the disk. */
  add(piece: Uint8Array): Promise<void> {
    if (piece.length === 0) return this.writing;
    this.bytes += piece.length;
    this.newLines += newLinesIn(piece);
    this.isInLine = piece.at(-1) !== NEW_LINE;
    if (this.end) {
      this.addToEnd(this.end, piece);
      return this.write(piece);
    }
    this.start.push(piece);
    if (this.bytes <= this.shown) return this.writing;
    const all = Buffer.concat(this.start);
    this.start = [Buffer.from(all.subarray(0, this.startSize))];
    this.end = [];
    this.addToEnd(this.end, all.subarray(this.startSize));
    return this.write(all);
  }

  private addToEnd(end: Uint8Array[], piece: Uint8Array): void {
    // Copied, so that the rest of a large piece doesn't stay in memory.
    const kept = piece.length > this.endSize ? Buffer.from(piece.subarray(piece.length - this.endSize)) : piece;
    end.push(kept);
    this.endBytes += kept.length;
    for (let first = end[0]; first && this.endBytes - first.length >= this.endSize; first = end[0]) {
      this.endBytes -= first.length;
      end.shift();
    }
  }

  private write(piece: Uint8Array): Promise<void> {
    const { place } = this;
    if (!place || this.file === null) return this.writing;
    this.writing = this.writing.then(async () => {
      if (this.file === null) return;
      try {
        this.file ??= await open(join(place.folder, this.name), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
        // An output that never ends must not fill the disk: its file may only take up as much as it leaves free.
        if (this.inFile + piece.length > (freeSpaceIn(place.folder) ?? Infinity)) return await this.close();
        for (let at = 0; at < piece.length;) {
          // What the command writes meanwhile is kept in memory. Once that is much, everything waits for the disk, the command too.
          const written = piece.length > MANY_BYTES ? writeSync(this.file.fd, piece, at) : (await this.file.write(piece, at)).bytesWritten;
          at += written;
          this.inFile += written;
        }
      } catch {
        await this.close();
      }
    });
    return this.writing;
  }

  private async close(): Promise<void> {
    const { file } = this;
    this.file = null;
    await file?.close().catch(() => {});
  }

  /** Once all that has come so far is in the file. */
  settled(): Promise<void> {
    return this.writing;
  }

  /** When nothing more comes. */
  async finish(): Promise<void> {
    await this.writing;
    await this.close();
  }

  /** Undefined when all of it is shown. */
  get whole(): WholeOutput | undefined {
    if (!this.end) return undefined;
    const path = this.place && this.inFile > 0 ? join(this.place.shownAs, this.name) : undefined;
    return { bytes: this.bytes, lines: this.newLines + (this.isInLine ? 1 : 0), path };
  }

  /** All of it, or its beginning and its end, and between them what is missing there and where it can be read. */
  text(): string {
    const start = Buffer.concat(this.start);
    if (!this.end) return start.toString('utf8');
    const end = Buffer.concat(this.end).subarray(-this.endSize);
    // Whole lines, unless they are so long that little would be left.
    const lastLine = start.lastIndexOf(NEW_LINE) + 1;
    const until = lastLine > start.length / 2 ? lastLine : wholeCharacters(start);
    const nextLine = end.indexOf(NEW_LINE) + 1;
    const beginsLine = nextLine > 0 && nextLine < end.length / 2;
    let from = beginsLine ? nextLine : 0;
    while (from < 3 && ((end[from] ?? 0) & 0xc0) === 0x80) from += 1;
    const [first, last] = [start.subarray(0, until), end.subarray(from)];
    return `${first.toString('utf8').replace(/\n$/, '')}\n${this.note(first, last, beginsLine)}\n${last.toString('utf8')}`;
  }

  private note(first: Uint8Array, last: Uint8Array, beginsLine: boolean): string {
    const { bytes, whole } = this;
    const lines = whole?.lines ?? 0;
    const from = newLinesIn(first) + 1;
    const to = Math.max(from, this.newLines - newLinesIn(last) + (beginsLine ? 0 : 1));
    const missing = `${amount(bytes - first.length - last.length)} of ${amount(bytes)}`;
    const what = lines === 1 ? `${missing}, all in one line` : `lines ${from} to ${to} of ${lines}, ${missing}`;
    const where = !whole?.path ? 'The rest could not be kept'
      : this.inFile < bytes ? `Only the first ${amount(this.inFile)} of it are in ${whole.path}, because the disk has no room for more`
      : `All of it is in ${whole.path}${lines === 1 ? '' : `, which goes on from line ${from}`}`;
    return `[Left out here: ${what}. ${where}.]`;
  }
}
