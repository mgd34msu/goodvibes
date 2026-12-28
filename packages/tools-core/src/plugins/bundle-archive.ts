/** The archive of a plugin between its source and its folder. It lies on the disk and is read in pieces, so it can be of any size. */
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, mkdirSync, openSync, readSync, unlinkSync, write } from 'node:fs';
import { promisify } from 'node:util';
import { freeSpaceIn, isDiskFull, openUnseen, roomAndWhy, whyDiskFull, whyNoRoom, writeAllSync, type LongStep, type Steps } from '@goodvibes/sandbox';

const writeSome = promisify(write);

/** So much is read or written in one go. */
export const PIECE_BYTES = 256 * 1024;

export interface BundleBytes {
  readonly size: number;
  read(at: number, length: number): Uint8Array;
}

/** A file in it. */
export interface BundleFile {
  readonly size: number;
  pieces(): Iterable<Uint8Array>;
}

export const bytesInMemory = (bytes: Uint8Array): BundleBytes => ({
  size: bytes.byteLength,
  read: (at, length) => bytes.subarray(at, at + length),
});

export const fileIn = (archive: BundleBytes, at: number, size: number): BundleFile => ({
  size,
  *pieces() {
    for (let done = 0; done < size; done += PIECE_BYTES) yield archive.read(at + done, Math.min(PIECE_BYTES, size - done));
  },
});

export const allOf = (file: BundleFile): Buffer => Buffer.concat([...file.pieces()]);

/** Reading is quick, but a disk can hold up who writes a lot. */
const writeStep = (file: number, piece: Uint8Array, at: number): LongStep => ({
  now: () => writeAllSync(file, piece, at),
  aside: async () => {
    for (let done = 0; done < piece.byteLength;) {
      done += (await writeSome(file, piece, done, piece.byteLength - done, at + done)).bytesWritten;
    }
  },
});

export function* writeFileInSteps(path: string, content: BundleFile): Steps<void> {
  const file = openSync(path, 'wx');
  try {
    let at = 0;
    for (const piece of content.pieces()) {
      yield writeStep(file, piece, at);
      at += piece.byteLength;
    }
  } finally {
    closeSync(file);
  }
  yield;
}

const noRoom = (why: string): Error => new Error(`There is no ${roomAndWhy(why)}.`);

/** What to throw when something of `needed` bytes could not be written into the folder. */
export const whyNotWritten = (err: unknown, folder: string, needed: number): unknown =>
  (isDiskFull(err) ? noRoom(whyDiskFull(err, folder, needed)) : err);

/** The same for something nobody knows the size of. What was written of it is deleted already, so it was more than is free now. */
export const whyNotAllWritten = (err: unknown, folder: string): unknown =>
  (isDiskFull(err) ? noRoom(whyDiskFull(err, folder, freeSpaceIn(folder), false)) : err);

export function assertRoom(folder: string, bytes: number): void {
  const why = whyNoRoom(folder, bytes);
  if (why !== undefined) throw noRoom(why);
}

/** One that comes in. Its file has no name: nobody else can change it, and none is left when GoodVibes is ended meanwhile. */
export class ArrivingBundle implements BundleBytes {
  private file: number;
  private readonly hash = createHash('sha256');
  private bytes = 0;
  private isOpen = true;

  constructor(private readonly folder: string) {
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    try {
      this.file = openUnseen(folder);
    } catch (err) {
      throw whyNotAllWritten(err, folder);
    }
  }

  get size(): number {
    return this.bytes;
  }

  /** The SHA-256 of all that has come. */
  digest(): string {
    return this.hash.copy().digest('hex');
  }

  /** Fails when there is no room for one of this size and for the files in it. */
  expect(bytes: number): void {
    assertRoom(this.folder, bytes * 2);
  }

  *add(piece: Uint8Array): Steps<void> {
    try {
      yield writeStep(this.file, piece, this.bytes);
    } catch (err) {
      // What it took up is free again then.
      this.close();
      throw whyNotAllWritten(err, this.folder);
    }
    this.bytes += piece.byteLength;
    this.hash.update(piece);
  }

  /** Takes a file of the same disk, which loses its name, as all there is. */
  *take(path: string): Steps<void> {
    const file = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    closeSync(this.file);
    this.file = file;
    unlinkSync(path);
    this.bytes = fstatSync(file).size;
    for (const piece of fileIn(this, 0, this.bytes).pieces()) {
      this.hash.update(piece);
      yield;
    }
  }

  read(at: number, length: number): Uint8Array {
    const piece = Buffer.allocUnsafe(Math.max(0, Math.min(length, this.bytes - at)));
    let done = 0;
    while (done < piece.byteLength) {
      const read = readSync(this.file, piece, done, piece.byteLength - done, at + done);
      if (read === 0) break;
      done += read;
    }
    return piece.subarray(0, done);
  }

  close(): void {
    if (this.isOpen) closeSync(this.file);
    this.isOpen = false;
  }
}
