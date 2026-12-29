import { closeSync, fstatSync, lstatSync, openSync, readSync, type BigIntStats } from 'node:fs';
import { dirname, join } from 'node:path';

/** The bytes of a commit's name in a repository: SHA-1 or SHA-256. */
export type HashSize = 20 | 32;

/** So many bytes are read at a time. */
export const PIECE = 1024 * 1024;
/** Where the mode of an entry is. The name of its content comes after the times, the numbers of the file and its size. */
const MODE_AT = 24;
const CONTENT_AT = 40;
/** The flags come after that name. Each of these is in their first byte, or in the first of those that can follow. */
export const MARK = 0x80;
const VERSIONS = 0x30;
const LEFT_OUT = 0x40;
const HAS_MORE_FLAGS = 0x4000;
/** The last bits of the flags say how long the name is. They are like this for one of this length and for all longer ones. */
const LONG_NAME = 0xfff;
export const SUBMODULE_MODE = 0o160000;

/** Where in the index the mark of the entry is that begins there. */
export const markPlace = (at: number, hashSize: HashSize): number => at + CONTENT_AT + hashSize;

/** One file in an index. */
export interface IndexEntry {
  readonly mode: number;
  /** The content's name in the repository, in hex. */
  sha(): string;
  /** The path from the top of the repository, each byte as one character. */
  name(): string;
  /** Whether Git takes it as unchanged without looking at it (assume-unchanged). */
  isMarked(): boolean;
  /** Whether it is one of the versions that a merge could not bring together. */
  isInConflict(): boolean;
  /** Whether a sparse checkout leaves it out (skip-worktree). */
  isLeftOut(): boolean;
  /** When and as what the file was read, and what it contains, byte for byte as it is in the index. */
  readonly state: Buffer;
  /** Where in the index it begins. */
  readonly at: number;
}

/** What an index says after its entries. */
export interface IndexEnd {
  /** An index can be split: then this is the name of the file beside it that has the other entries. */
  readonly others?: string | undefined;
  /** The tree that all its files make, as Git last wrote it down. It isn't there once a file has been staged. */
  readonly tree?: string | undefined;
}

/** The part with the trees begins with the one of the top folder: an empty name, how many files and folders it has, and its hash. */
const TOP_TREE = /^\0\d+ \d+\n/;

/**
 * Passes over up to `most` entries of another mode than `only`, not in the fourth version. It stops at one that isn't in this
 * piece as a whole or that it isn't sure of. The walk through each of them takes many times as long.
 */
function passOver(piece: Buffer, from: number, most: number, hashSize: HashSize, only: number): { readonly at: number; readonly entries: number } {
  const flagsAt = CONTENT_AT + hashSize;
  let at = from;
  let entries = 0;
  for (; entries < most && at + flagsAt + 2 <= piece.length; entries += 1) {
    const modeAt = at + MODE_AT;
    if (((piece[modeAt]! << 24) | (piece[modeAt + 1]! << 16) | (piece[modeAt + 2]! << 8) | piece[modeAt + 3]!) === only) break;
    const flags = (piece[at + flagsAt]! << 8) | piece[at + flagsAt + 1]!;
    const nameLength = flags & LONG_NAME;
    const end = at + flagsAt + ((flags & HAS_MORE_FLAGS) === 0 ? 2 : 4) + nameLength;
    const next = at + ((end - at + 8) & ~7);
    if (nameLength === LONG_NAME || next > piece.length || piece[end] !== 0) break;
    at = next;
  }
  return { at, entries };
}

/**
 * The entries of an index one after another, read in pieces of the file, so that its size doesn't matter. An entry is
 * only good until the next one. Nothing for a file that is no index; Git says what is wrong with it. With `only`, those of
 * another mode are passed over, which takes a fraction of the time.
 */
export function* indexEntries(file: string, hashSize: HashSize, only?: number): Generator<IndexEntry, IndexEnd | undefined, undefined> {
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
      if (only !== undefined && version < 4) {
        const passed = passOver(piece, at, count - i, hashSize, only);
        at = passed.at;
        i += passed.entries;
        if (i === count) break;
      }
      let nameAt = CONTENT_AT + hashSize + 2;
      if (!have(nameAt + 2)) return undefined;
      const hasMoreFlags = version > 2 && (piece.readUInt16BE(at + nameAt - 2) & HAS_MORE_FLAGS) !== 0;
      if (hasMoreFlags) nameAt += 2;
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
      const mode = bytes.readUInt32BE(start + MODE_AT);
      if (only === undefined || mode === only) {
        yield {
          mode,
          state: bytes.subarray(start, start + CONTENT_AT + hashSize),
          at: position - bytes.length + start,
          sha: () => bytes.toString('hex', start + CONTENT_AT, start + CONTENT_AT + hashSize),
          isMarked: () => (bytes[start + CONTENT_AT + hashSize]! & MARK) !== 0,
          isInConflict: () => (bytes[start + CONTENT_AT + hashSize]! & VERSIONS) !== 0,
          isLeftOut: () => hasMoreFlags && (bytes[start + CONTENT_AT + hashSize + 2]! & LEFT_OUT) !== 0,
          name: () => (version === 4 ? last : bytes.toString('latin1', from, to)),
        };
      }
      // All versions but the fourth fill an entry up to a multiple of eight. Those bytes can lie in the next piece.
      const length = version === 4 ? to + 1 - start : (to - start + 8) & ~7;
      if (!have(length)) return undefined;
      at += length;
    }

    // After the entries come more parts, each with four letters and its length, and the hash of it all.
    let others: string | undefined;
    let tree: string | undefined;
    while (have(8 + hashSize)) {
      const part = piece.toString('latin1', at, at + 4);
      const length = piece.readUInt32BE(at + 4);
      if (part === 'link') {
        const name = piece.toString('hex', at + 8, at + 8 + hashSize);
        if (!/^0+$/.test(name)) others = `sharedindex.${name}`;
      } else if (part === 'TREE' && have(8 + Math.min(length, 64))) {
        const [start] = TOP_TREE.exec(piece.toString('latin1', at + 8, at + 8 + Math.min(length, 64))) ?? [];
        const from = at + 8 + (start?.length ?? 0);
        if (start !== undefined && start.length + hashSize <= length) tree = piece.toString('hex', from, from + hashSize);
      }
      at += 8 + length;
      if (at > piece.length) {
        position += at - piece.length;
        [piece, at] = [Buffer.alloc(0), 0];
      }
    }
    return { others, tree };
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

/** Each with its commit, or nothing for one in conflict and in an index that is split. */
export type Submodules = ReadonlyMap<string, string>;

const knownSubmodules = new Map<string, { readonly stamp: string; readonly submodules: Submodules }>();

/** Where the index of a repository has other repositories (submodules). It is read again only when it has changed. */
export function readSubmodules(file: string, hashSize: HashSize): Submodules {
  const now = Date.now();
  const st = lstatSync(file, { bigint: true });
  const stamp = `${hashSize} ${fileStamp(st)}`;
  const known = knownSubmodules.get(file);
  if (known?.stamp === stamp) return known.submodules;
  const submodules = new Map<string, string>();
  const read = (from: string): string | undefined => {
    const entries = indexEntries(from, hashSize, SUBMODULE_MODE);
    let step = entries.next();
    for (; !step.done; step = entries.next()) {
      const entry = step.value;
      const name = entry.name();
      // In a split index, one that takes the place of another has no name of its own.
      if (name !== '') submodules.set(Buffer.from(name, 'latin1').toString('utf8'), entry.isInConflict() ? '' : entry.sha());
    }
    return step.value?.others;
  };
  const others = read(file);
  if (others !== undefined) {
    // The name of that file is the hash of what is in it.
    read(join(dirname(file), others));
    for (const name of submodules.keys()) submodules.set(name, '');
  }
  if (isSettled(st, now)) knownSubmodules.set(file, { stamp, submodules });
  else knownSubmodules.delete(file);
  return submodules;
}
