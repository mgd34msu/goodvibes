import { randomUUID } from 'node:crypto';
import { constants, writeSync } from 'node:fs';
import { open, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { freeSpaceIn, sizeText } from './free-space.ts';

const NEW_LINE = 10;
const MANY_BYTES = 4 * 1024 * 1024;
const SMALL_PIECE_BYTES = 2048;

export const amountText = (bytes: number): string => (bytes < 1e6 ? `${Math.ceil(bytes / 1e3)} KB` : sizeText(bytes));

/** Four bytes at once, since files of any size are counted through. */
export function newLinesIn(bytes: Uint8Array): number {
  const first = Math.min(bytes.length, (4 - (bytes.byteOffset % 4)) % 4);
  const many = (bytes.length - first) >> 2;
  // Even an array of none has to begin at a multiple of four.
  const fours = many > 0 ? new Int32Array(bytes.buffer, bytes.byteOffset + first, many) : [];
  let count = 0;
  for (let at = 0; at < first; at += 1) if (bytes[at] === NEW_LINE) count += 1;
  for (let i = 0; i < fours.length; i += 1) {
    const four = fours[i]! ^ 0x0a0a0a0a;
    // The highest bit of each byte that is now zero, and no other.
    const found = ~(((four & 0x7f7f7f7f) + 0x7f7f7f7f) | four | 0x7f7f7f7f);
    if (found !== 0) count += ((found >>> 7) & 1) + ((found >>> 15) & 1) + ((found >>> 23) & 1) + (found >>> 31);
  }
  for (let at = first + fours.length * 4; at < bytes.length; at += 1) if (bytes[at] === NEW_LINE) count += 1;
  return count;
}

/** Adds to the pieces of an output. What comes line by line is put together, so that there are never very many of them. */
function putLast(pieces: Uint8Array[], piece: Uint8Array): void {
  const last = pieces.at(-1);
  if (last && last.length + piece.length <= SMALL_PIECE_BYTES) pieces[pieces.length - 1] = Buffer.concat([last, piece]);
  else pieces.push(piece);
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
  /** From how many bytes on there is a file, for whoever also shows less than all that is kept in memory. */
  readonly from?: number | undefined;
}

/** How much of what is shown of something long is its beginning. The rest is its end. */
export const startSizeOf = (shown: number): number => Math.floor(shown * 0.6);

/** What is shown of the beginning and the end that were kept: whole lines, unless they are so long that little would be left. */
export function shownParts(start: Buffer, end: Buffer): { readonly first: Buffer; readonly last: Buffer; readonly beginsLine: boolean } {
  const lastLine = start.lastIndexOf(NEW_LINE) + 1;
  const until = lastLine > start.length / 2 ? lastLine : wholeCharacters(start);
  const nextLine = end.indexOf(NEW_LINE) + 1;
  const beginsLine = nextLine > 0 && nextLine < end.length / 2;
  let from = beginsLine ? nextLine : 0;
  while (from < 3 && ((end[from] ?? 0) & 0xc0) === 0x80) from += 1;
  return { first: start.subarray(0, until), last: end.subarray(from), beginsLine };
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
  private readonly fileFrom: number;
  private readonly name = `output-${randomUUID().slice(0, 8)}.txt`;
  private hasBegunFile = false;
  /** Null once nothing more can be written. */
  private file: FileHandle | null | undefined;
  private inFile = 0;
  private writing: Promise<void> = Promise.resolve();

  /** Up to `shown` bytes are shown. Without a place, the rest is only counted. */
  constructor(private readonly shown: number, private readonly place?: OutputPlace | undefined) {
    this.startSize = startSizeOf(shown);
    this.endSize = shown - this.startSize;
    this.fileFrom = Math.min(place?.from ?? shown, shown);
  }

  /** Whoever waits for what this returns is not faster than the disk. */
  add(piece: Uint8Array): Promise<void> {
    if (piece.length === 0) return this.writing;
    this.bytes += piece.length;
    this.newLines += newLinesIn(piece);
    this.isInLine = piece.at(-1) !== NEW_LINE;
    if (this.end) this.addToEnd(this.end, piece);
    else putLast(this.start, piece);
    if (this.hasBegunFile) void this.write(piece);
    else if (this.bytes > this.fileFrom) this.beginFile();
    if (!this.end && this.bytes > this.shown) {
      const all = Buffer.concat(this.start);
      this.start = [Buffer.from(all.subarray(0, this.startSize))];
      this.end = [];
      this.addToEnd(this.end, all.subarray(this.startSize));
    }
    return this.writing;
  }

  /** While all that has come is still in `start`. */
  private beginFile(): void {
    this.hasBegunFile = true;
    void this.write(Buffer.concat(this.start));
  }

  /** Has the file from the start, empty until something comes, and returns its name. Undefined when it can't be made. */
  async begin(): Promise<string | undefined> {
    this.beginFile();
    await this.writing;
    return this.file ? this.name : undefined;
  }

  /** Has all of it in the file, also when it is short enough to be shown. After `finish`. */
  async keep(): Promise<void> {
    if (this.hasBegunFile) return;
    this.beginFile();
    await this.finish();
  }

  private addToEnd(end: Uint8Array[], piece: Uint8Array): void {
    // Copied, so that the rest of a large piece doesn't stay in memory.
    const kept = piece.length > this.endSize ? Buffer.from(piece.subarray(piece.length - this.endSize)) : piece;
    putLast(end, kept);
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
    if (this.hasBegunFile) await this.close();
  }

  /** Undefined when all of it is shown. */
  get whole(): WholeOutput | undefined {
    return this.end && this.all;
  }

  /** How much there is, and where: with a path once there is a file. */
  get all(): WholeOutput {
    const { bytes, newLines, isInLine } = this;
    const path = this.place && this.inFile > 0 ? join(this.place.shownAs, this.name) : undefined;
    return { bytes, lines: linesOf({ newLines, isInLine }), path };
  }

  /** How much of it can be read in the file by now. */
  get bytesInFile(): number {
    return this.inFile;
  }

  /**
   * All of it, or its beginning and its end, and between them what is missing there and where it can be read: in the file,
   * or as `elsewhere` says.
   */
  text(shown = this.shown, elsewhere?: string): string {
    const kept = Buffer.concat(this.start);
    if (this.bytes <= Math.min(shown, this.shown)) return kept.toString('utf8');
    const startSize = Math.min(startSizeOf(shown), this.startSize);
    const start = kept.subarray(0, startSize);
    const end = (this.end ? Buffer.concat(this.end) : kept).subarray(-Math.min(shown - startSize, this.endSize));
    const { bytes, newLines, isInLine, inFile } = this;
    return shownOutput({ start, end, bytes, newLines, isInLine, inFile, path: this.all.path, elsewhere });
  }
}

/** What there is of an output that is too long to be shown, wherever it was kept. */
export interface OutputParts {
  readonly start: Buffer;
  readonly end: Buffer;
  /** How long all of it is. */
  readonly bytes: number;
  readonly newLines: number;
  /** Whether it ends in the middle of a line. */
  readonly isInLine: boolean;
  /** The file with all of it, and how much of it is in there. */
  readonly path?: string | undefined;
  readonly inFile: number;
  /** A sentence about where all of it is, when that isn't a file. */
  readonly elsewhere?: string | undefined;
}

const linesOf = ({ newLines, isInLine }: Pick<OutputParts, 'newLines' | 'isInLine'>): number => newLines + (isInLine ? 1 : 0);

/** The beginning and the end of a long output, and between them what is missing there and where it can be read. */
export function shownOutput(output: OutputParts): string {
  const { start, end, bytes, newLines, path, inFile } = output;
  const { first, last, beginsLine } = shownParts(start, end);
  const lines = linesOf(output);
  const from = newLinesIn(first) + 1;
  const to = Math.max(from, newLines - newLinesIn(last) + (beginsLine ? 0 : 1));
  const missing = `${amountText(bytes - first.length - last.length)} of ${amountText(bytes)}`;
  const what = lines === 1 ? `${missing}, all in one line` : `lines ${from} to ${to} of ${lines}, ${missing}`;
  const where = !path ? output.elsewhere ?? 'The rest could not be kept'
    : inFile < bytes ? `Only the first ${amountText(inFile)} of it are in ${path}, because the disk has no room for more`
    : `All of it is in ${path}${lines === 1 ? '' : `, which goes on from line ${from}`}`;
  return `${first.toString('utf8').replace(/\n$/, '')}\n[Left out here: ${what}. ${where}.]\n${last.toString('utf8')}`;
}

/** What several streams of a command write, as one output. None of them cuts into a line of another. */
export class JoinedOutput extends LongOutput {
  /** The begun line of each stream, which is kept back until it ends or gets long. */
  private readonly begunLines: Buffer[] = [];

  addFrom(stream: number, piece: Uint8Array): Promise<void> {
    const all = Buffer.concat([this.begunLines[stream] ?? new Uint8Array(), piece]);
    const lines = all.lastIndexOf(NEW_LINE) + 1;
    const end = all.length - lines > 8192 ? wholeCharacters(all) : lines;
    this.begunLines[stream] = all.subarray(end);
    return this.add(all.subarray(0, end));
  }

  /** When nothing more comes from a stream. */
  endOf(stream: number): Promise<void> {
    const last = this.begunLines[stream] ?? new Uint8Array();
    this.begunLines[stream] = Buffer.alloc(0);
    return this.add(last);
  }

  /** With the lines that have only begun. */
  override text(shown?: number): string {
    return super.text(shown) + this.begunLines.map((line) => line.toString('utf8')).join('');
  }
}
