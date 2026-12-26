import { closeSync, fstatSync, lstatSync, openSync, readSync, type BigIntStats } from 'node:fs';
import { dirname, join } from 'node:path';

/** The bytes of a commit's name in a repository: SHA-1 or SHA-256. */
export type HashSize = 20 | 32;

/** So many bytes are read at a time. */
export const PIECE = 1024 * 1024;
/** Where the mode of an entry is. The name of its content comes after the times, the numbers of the file and its size. */
const MODE_AT = 24;
const CONTENT_AT = 40;
const HAS_MORE_FLAGS = 0x4000;
const SUBMODULE = 0o160000;

/** One file in an index. */
export interface IndexEntry {
  readonly mode: number;
  /** The content's name in the repository, in hex. */
  sha(): string;
  /** The path from the top of the repository, each byte as one character. */
  name(): string;
  /** When and as what the file was read, and what it contains, byte for byte as it is in the index. */
  readonly state: Buffer;
  /** Where in the index it begins. */
  readonly at: number;
}

/**
 * The entries of an index one after another, read in pieces of the file, so that its size doesn't matter. An entry is
 * only good until the next one. Nothing for a file that is no index; Git says what is wrong with it. An index can be
 * split: then this returns the name of the file beside it that has the other entries.
 */
export function* indexEntries(file: string, hashSize: HashSize): Generator<IndexEntry, string | undefined, undefined> {
  const fd = openSync(file, 'r');
  try {
    const { size } = fstatSync(fd);
    /** How far the file is read, and the piece of it that is held. */
    let position = 0;
    let piece = Buffer.alloc(0);
    let at = 0;
    /** Sees to it that `bytes` can be read at `at`. */
    const have = (bytes: number): boolean => {
      while (piece.length - at < bytes) {
        const more = Buffer.allocUnsafe(Math.max(0, Math.min(PIECE, size - position)));
        const read = more.length === 0 ? 0 : readSync(fd, more, 0, more.length, position);
        if (read === 0) return false;
        position += read;
        piece = Buffer.concat([piece.subarray(at), more.subarray(0, read)]);
        at = 0;
      }
      return true;
    };

    if (!have(12) || piece.toString('latin1', 0, 4) !== 'DIRC') return undefined;
    const version = piece.readUInt32BE(4);
    if (version < 2 || version > 4) return undefined;
    const count = piece.readUInt32BE(8);
    at = 12;
    /** The name before, of which version 4 stores only what is different. */
    let last = '';
    for (let i = 0; i < count; i += 1) {
      let nameAt = CONTENT_AT + hashSize + 2;
      if (!have(nameAt + 2)) return undefined;
      if (version > 2 && (piece.readUInt16BE(at + nameAt - 2) & HAS_MORE_FLAGS) !== 0) nameAt += 2;
      if (version === 4) {
        let cut = -1;
        for (let more = true; more; nameAt += 1) {
          if (!have(nameAt + 1)) return undefined;
          const byte = piece[at + nameAt]!;
          cut = ((cut + 1) << 7) | (byte & 0x7f);
          more = (byte & 0x80) !== 0;
        }
        last = last.slice(0, Math.max(0, last.length - cut));
      }
      let end = piece.indexOf(0, at + nameAt);
      while (end < 0) {
        // No path is that long, so this is no index either.
        if (piece.length - at > PIECE || !have(piece.length - at + 1)) return undefined;
        end = piece.indexOf(0, at + nameAt);
      }
      const [bytes, start, from, to] = [piece, at, at + nameAt, end];
      if (version === 4) last += bytes.toString('latin1', from, to);
      yield {
        mode: bytes.readUInt32BE(start + MODE_AT),
        state: bytes.subarray(start, start + CONTENT_AT + hashSize),
        at: position - bytes.length + start,
        sha: () => bytes.toString('hex', start + CONTENT_AT, start + CONTENT_AT + hashSize),
        name: () => (version === 4 ? last : bytes.toString('latin1', from, to)),
      };
      // All versions but the fourth fill an entry up to a multiple of eight. Those bytes can lie in the next piece.
      const length = version === 4 ? to + 1 - start : (to - start + 8) & ~7;
      if (!have(length)) return undefined;
      at += length;
    }

    // After the entries come more parts, each with four letters and its length, and the hash of it all.
    while (have(8 + hashSize)) {
      if (piece.toString('latin1', at, at + 4) === 'link') {
        const others = piece.toString('hex', at + 8, at + 8 + hashSize);
        return /^0+$/.test(others) ? undefined : `sharedindex.${others}`;
      }
      at += 8 + piece.readUInt32BE(at + 4);
      if (at > piece.length) {
        position += at - piece.length;
        [piece, at] = [Buffer.alloc(0), 0];
      }
    }
    return undefined;
  } finally {
    closeSync(fd);
  }
}

/** File systems keep times to the second at worst. */
const TIMES_APART_MS = 1000;

/** What changes whenever a file does. */
export const fileStamp = ({ dev, ino, size, mtimeNs, ctimeNs }: BigIntStats): string => [dev, ino, size, mtimeNs, ctimeNs].join(' ');

/** A file that has only just been written can change once more without its times telling. */
export const isSettled = ({ ctimeNs }: BigIntStats, now: number): boolean => Number(ctimeNs / 1_000_000n) + TIMES_APART_MS < now;

const knownSubmodules = new Map<string, { readonly stamp: string; readonly paths: readonly string[] }>();

/** Where the index of a repository has other repositories (submodules). It is read again only when it has changed. */
export function readSubmodulePaths(file: string, hashSize: HashSize): readonly string[] {
  const now = Date.now();
  const st = lstatSync(file, { bigint: true });
  const stamp = `${hashSize} ${fileStamp(st)}`;
  const known = knownSubmodules.get(file);
  if (known?.stamp === stamp) return known.paths;
  const paths: string[] = [];
  const read = (from: string): string | undefined => {
    const entries = indexEntries(from, hashSize);
    let step = entries.next();
    for (; !step.done; step = entries.next()) {
      if (step.value.mode === SUBMODULE) paths.push(Buffer.from(step.value.name(), 'latin1').toString('utf8'));
    }
    return step.value;
  };
  const others = read(file);
  // The name of that file is the hash of what is in it.
  if (others !== undefined) read(join(dirname(file), others));
  if (isSettled(st, now)) knownSubmodules.set(file, { stamp, paths });
  else knownSubmodules.delete(file);
  return paths;
}
