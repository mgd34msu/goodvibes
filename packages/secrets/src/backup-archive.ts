/*
 * The file of a backup: a tar, packed with gzip and sealed with AES-256-GCM. It is written and read piece by piece, so
 * that it may be of any size.
 */
import { createCipheriv, createDecipheriv, randomBytes, scrypt } from 'node:crypto';
import {
  chmodSync, closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, read, readlinkSync, readSync,
  type Stats,
} from 'node:fs';
import { open, type FileHandle } from 'node:fs/promises';
import { availableParallelism } from 'node:os';
import { posix, resolve, sep } from 'node:path';
import { pipeline, Readable } from 'node:stream';
import { setImmediate as othersFirst } from 'node:timers/promises';
import { promisify } from 'node:util';
import { constants as zlib, crc32, createGunzip, deflateRaw } from 'node:zlib';
import { z } from 'zod';
import { realPath } from '@goodvibes/sandbox';
import { zeroBuffer } from './os-keychain.ts';

export const GVBACKUP_MAGIC = 'GVBK0001';
export const GVBACKUP_FORMAT_VERSION = 1;
export const DEFAULT_BACKUP_SCRYPT_N = 32_768;
export const DEFAULT_BACKUP_SCRYPT_R = 8;
export const DEFAULT_BACKUP_SCRYPT_P = 1;
export const DEFAULT_BACKUP_SCRYPT_KEY_LEN = 32;
export const DEFAULT_BACKUP_SCRYPT_MAXMEM = 64 * 1024 * 1024;
export const MAX_BACKUP_HEADER_BYTES = 64 * 1024;

const MIN_ALLOWED_SCRYPT_N = 1_024;
const MAX_ALLOWED_SCRYPT_N = 131_072;
const AUTH_TAG_BYTES = 16;
const SALT_BYTES = 32;
const IV_BYTES = 12;
const TAR_BLOCK_BYTES = 512;
const PIECE_BYTES = 256 * 1024;
/** What fits into the field for the size in a tar; more is stated in a header of its own. */
const LARGEST_IN_TAR_FIELD = 0o77777777777;

/** AES-GCM seals at most 64 GiB in one go, and older versions know nothing else. */
const LARGEST_IN_ONE_GO = 60 * 2 ** 30;
/** Something larger is sealed in parts of this size. */
const PART_BYTES = 2 ** 30;
const SEALED_IN_PARTS = 2;

const BackupHeaderSchema = z.object({
  version: z.union([z.literal(GVBACKUP_FORMAT_VERSION), z.literal(SEALED_IN_PARTS)]),
  format: z.literal('gvbackup'),
  kdf: z.object({
    algorithm: z.literal('scrypt'),
    N: z.number().int().min(MIN_ALLOWED_SCRYPT_N).max(MAX_ALLOWED_SCRYPT_N),
    r: z.literal(DEFAULT_BACKUP_SCRYPT_R),
    p: z.literal(DEFAULT_BACKUP_SCRYPT_P),
    keyLen: z.literal(DEFAULT_BACKUP_SCRYPT_KEY_LEN),
    saltB64: z.string().min(1),
  }),
  cipher: z.object({
    algorithm: z.literal('aes-256-gcm'),
    ivB64: z.string().min(1),
    partBytes: z.number().int().positive().optional(),
  }),
  compression: z.literal('gzip'),
  createdAt: z.number().int().nonnegative(),
}).refine(({ version, cipher }) => (version === SEALED_IN_PARTS) === (cipher.partBytes !== undefined), 'the size of the parts does not go with the version');

export type BackupHeader = z.infer<typeof BackupHeaderSchema>;

function isPowerOfTwo(n: number): boolean {
  return Number.isInteger(n) && n > 0 && (n & (n - 1)) === 0;
}

export function validateKdfN(n: number): number {
  if (!isPowerOfTwo(n) || n < MIN_ALLOWED_SCRYPT_N || n > MAX_ALLOWED_SCRYPT_N) {
    throw new Error(
      `Invalid backup scrypt N parameter ${String(n)}: must be a power of 2 in [${MIN_ALLOWED_SCRYPT_N}, ${MAX_ALLOWED_SCRYPT_N}]`,
    );
  }
  return n;
}

export function ensurePrivateDirectory(dirPath: string): void {
  const abs = resolve(dirPath);
  if (existsSync(abs)) {
    const st = lstatSync(abs);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error(`Refused directory "${abs}": must be a non-symlink directory`);
    }
  } else {
    mkdirSync(abs, { recursive: true, mode: 0o700 });
  }
  try { chmodSync(abs, 0o700); } catch { /* ignore */ }
}

export function assertNotSymlinkIfExists(filePath: string): Stats | null {
  const st = lstatSync(filePath, { throwIfNoEntry: false });
  if (!st) return null;
  if (st.isSymbolicLink()) throw new Error(`Refused symlink path "${filePath}"`);
  return st;
}

/** Not over a link, and not waiting: a pipe that has just taken the place of the file would hold up everything. */
const ONLY_THE_FILE = constants.O_RDONLY
  | (process.platform !== 'win32' && constants.O_NOFOLLOW !== undefined ? constants.O_NOFOLLOW | constants.O_NONBLOCK : 0);

/** Lets everything else that waits have its turn, when this has gone on for a while. */
function takingTurns(): () => Promise<void> {
  let since = performance.now();
  return async () => {
    if (performance.now() - since < 8) return;
    await othersFirst();
    since = performance.now();
  };
}

// ---------------------------------------------------------------------------
// Tar, written
// ---------------------------------------------------------------------------

/** What goes into an archive under one name. */
export type ArchiveEntry = { readonly path: string; readonly mode: number } & (
  | { readonly type: 'directory' }
  | { readonly type: 'data'; readonly data: Buffer }
  /** It is read when its turn comes, and only when it lies in `folder` then, which has to be a path without links. */
  | { readonly type: 'file'; readonly file: string; readonly folder: string }
);

function writeOctalField(target: Buffer, offset: number, length: number, value: number): void {
  const oct = Math.max(0, Math.floor(value)).toString(8);
  const padded = oct.padStart(length - 1, '0');
  if (padded.length > length - 1) {
    throw new Error(`Tar octal field overflow for value ${value} in width ${length}`);
  }
  target.write(padded, offset, length - 1, 'ascii');
  target[offset + length - 1] = 0;
}

function writeTarHeaderChecksum(header: Buffer): void {
  header.fill(0x20, 148, 156);
  let sum = 0;
  for (let i = 0; i < TAR_BLOCK_BYTES; i += 1) {
    sum += header[i] ?? 0;
  }
  const oct = sum.toString(8).padStart(6, '0');
  header.write(oct, 148, 6, 'ascii');
  header[154] = 0;
  header[155] = 0x20;
}

function buildPaxRecord(key: string, value: string): Buffer {
  const tail = ` ${key}=${value}\n`;
  const tailBytes = Buffer.byteLength(tail, 'utf8');
  let len = String(tailBytes + 1).length + tailBytes;
  for (;;) {
    const candidate = `${len}${tail}`;
    const actualBytes = Buffer.byteLength(candidate, 'utf8');
    if (actualBytes === len) return Buffer.from(candidate, 'utf8');
    len = actualBytes;
  }
}

function buildUstarHeader(nameField: string, mode: number, size: number, mtimeSec: number, typeflag: '0' | '5' | 'x'): Buffer {
  const header = Buffer.alloc(TAR_BLOCK_BYTES, 0);
  header.write(nameField.slice(0, 100), 0, 100, 'utf8');
  writeOctalField(header, 100, 8, mode & 0o777);
  writeOctalField(header, 108, 8, 0);
  writeOctalField(header, 116, 8, 0);
  writeOctalField(header, 124, 12, size);
  writeOctalField(header, 136, 12, mtimeSec);
  header.write(typeflag, 156, 1, 'ascii');
  header.write('ustar\0', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');
  writeTarHeaderChecksum(header);
  return header;
}

const paddingFor = (bytes: number): Buffer => Buffer.alloc((TAR_BLOCK_BYTES - (bytes % TAR_BLOCK_BYTES)) % TAR_BLOCK_BYTES, 0);

/** All that comes before the content of an entry. */
function startOfEntry(path: string, size: number, mode: number, mtimeSec: number, index: number, isFolder: boolean): Buffer {
  const typeflag = isFolder ? '5' : '0';
  const isLarge = size > LARGEST_IN_TAR_FIELD;
  if (Buffer.byteLength(path, 'utf8') <= 99 && !/[^\x20-\x7e]/.test(path) && !isLarge) return buildUstarHeader(path, mode, size, mtimeSec, typeflag);
  const records = Buffer.concat([buildPaxRecord('path', path), ...(isLarge ? [buildPaxRecord('size', String(size))] : [])]);
  return Buffer.concat([
    buildUstarHeader(`PaxHeaders/entry-${index}`, 0o600, records.byteLength, mtimeSec, 'x'),
    records,
    paddingFor(records.byteLength),
    buildUstarHeader(`pax-entry-${index}`, mode, isLarge ? 0 : size, mtimeSec, typeflag),
  ]);
}

/** More than an entry ever takes up in the archive before it is packed. */
export const roomForEntry = (path: string, bytes: number): number => bytes + 4 * TAR_BLOCK_BYTES + 3 * Buffer.byteLength(path, 'utf8');

/** Opens a file that lies in `folder`. Throws when the way there leads out of it, over a link that something put there just then. */
function openInside(file: string, folder: string): { readonly fd: number; readonly size: number } {
  const fd = openSync(file, ONLY_THE_FILE);
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new Error('it is not a file any more');
    const actual = process.platform === 'linux' ? readlinkSync(`/proc/self/fd/${fd}`) : realPath(file);
    if (!actual.startsWith(`${folder}${sep}`)) throw new Error('the way to it leads out of its folder');
    return { fd, size: st.size };
  } catch (err) {
    closeSync(fd);
    throw err;
  }
}

function readAll(fd: number, size: number): Buffer {
  const bytes = Buffer.allocUnsafe(size);
  let filled = 0;
  while (filled < size) {
    const count = readSync(fd, bytes, filled, size - filled, null);
    if (count === 0) break;
    filled += count;
  }
  return bytes.subarray(0, filled);
}

const readSome = (fd: number, length: number): Promise<Buffer> => new Promise((done, failed) => {
  const bytes = Buffer.allocUnsafe(length);
  read(fd, bytes, 0, length, null, (err, count) => (err ? failed(err) : done(bytes.subarray(0, count))));
});

/**
 * The tar of a backup, piece by piece. `notWhole` hears of a file that is there and could not be read, or that got
 * shorter while it was. One that has been deleted is simply not in it. `afterword` is asked at the end for what is to stand
 * behind the entries, where 4.4.0 and older don't look.
 */
export async function* tarOf(
  entries: AsyncIterable<ArchiveEntry>,
  mtimeSec: number,
  notWhole: (path: string, reason: string) => void,
  afterword: () => string,
): AsyncGenerator<Buffer> {
  const breathe = takingTurns();
  // Small things go on together: each piece costs a way to the thread that packs, and back.
  let waiting: Buffer[] = [];
  let waitingBytes = 0;
  const add = (bytes: Buffer): void => {
    waiting.push(bytes);
    waitingBytes += bytes.byteLength;
  };
  const collected = (): Buffer => {
    const all = waiting.length === 1 ? waiting[0]! : Buffer.concat(waiting);
    waiting = [];
    waitingBytes = 0;
    return all;
  };
  let index = 0;
  for await (const entry of entries) {
    const { path, mode } = entry;
    index += 1;
    if (entry.type === 'directory') {
      add(startOfEntry(path, 0, mode, mtimeSec, index, true));
    } else if (entry.type === 'data') {
      add(startOfEntry(path, entry.data.byteLength, mode, mtimeSec, index, false));
      yield collected();
      if (entry.data.byteLength > 0) yield entry.data;
      add(paddingFor(entry.data.byteLength));
    } else {
      let opened: ReturnType<typeof openInside>;
      try {
        opened = openInside(entry.file, entry.folder);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') notWhole(path, `it could not be read (${err instanceof Error ? err.message : String(err)})`);
        continue;
      }
      const { fd, size } = opened;
      try {
        if (size <= PIECE_BYTES) {
          const bytes = readAll(fd, size);
          add(startOfEntry(path, bytes.byteLength, mode, mtimeSec, index, false));
          add(bytes);
        } else {
          add(startOfEntry(path, size, mode, mtimeSec, index, false));
          yield collected();
          let left = size;
          while (left > 0) {
            let bytes = await readSome(fd, Math.min(PIECE_BYTES, left));
            if (bytes.byteLength === 0) {
              notWhole(path, 'it got shorter while it was read, so its end is missing');
              // The size has been stated already.
              while (left > PIECE_BYTES) {
                yield Buffer.alloc(PIECE_BYTES);
                left -= PIECE_BYTES;
              }
              bytes = Buffer.alloc(left);
            }
            yield bytes;
            left -= bytes.byteLength;
          }
        }
        add(paddingFor(size <= PIECE_BYTES ? waiting.at(-1)!.byteLength : size));
      } finally {
        closeSync(fd);
      }
    }
    if (waitingBytes >= PIECE_BYTES) yield collected();
    await breathe();
  }
  add(Buffer.alloc(END_BYTES, 0));
  const last = Buffer.from(afterword(), 'utf8');
  add(last);
  if (last.byteLength > 0 && !hasAfterword(last.byteLength)) add(Buffer.from('\n'));
  yield collected();
}

/** What marks the end of the entries. */
const END_BYTES = 2 * TAR_BLOCK_BYTES;
/** Entries fill whole blocks, so the size alone tells whether something stands behind them. */
export const hasAfterword = (unpackedBytes: number): boolean => unpackedBytes % TAR_BLOCK_BYTES !== 0;

// ---------------------------------------------------------------------------
// Tar, read
// ---------------------------------------------------------------------------

function isZeroBlock(block: Buffer): boolean {
  for (let i = 0; i < block.byteLength; i += 1) {
    if (block[i] !== 0) return false;
  }
  return true;
}

function readCString(buf: Buffer, start: number, end: number): string {
  const slice = buf.subarray(start, end);
  const nul = slice.indexOf(0);
  return (nul >= 0 ? slice.subarray(0, nul) : slice).toString('utf8');
}

function parseOctalField(buf: Buffer, start: number, end: number, fieldName: string): number {
  const raw = readCString(buf, start, end).trim();
  if (raw.length === 0) return 0;
  if (!/^[0-7]+$/.test(raw)) throw new Error(`Invalid tar octal ${fieldName} field: "${raw}"`);
  const value = parseInt(raw, 8);
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`Tar ${fieldName} field out of range`);
  return value;
}

function verifyTarChecksum(header: Buffer): void {
  const expected = parseOctalField(header, 148, 156, 'checksum');
  let unsignedSum = 0;
  for (let i = 0; i < TAR_BLOCK_BYTES; i += 1) {
    unsignedSum += i >= 148 && i < 156 ? 0x20 : (header[i] ?? 0);
  }
  if (unsignedSum !== expected) {
    throw new Error(`Tar header checksum mismatch (expected ${expected}, got ${unsignedSum})`);
  }
}

const MAX_PAX_HEADER_BYTES = 64 * 1024;

function parsePaxHeader(payload: Buffer): { readonly path?: string | undefined; readonly size?: number | undefined } {
  let offset = 0;
  let pathVal: string | undefined;
  let sizeVal: number | undefined;
  while (offset < payload.byteLength) {
    const spaceIdx = payload.indexOf(0x20, offset);
    if (spaceIdx <= offset) throw new Error('Malformed PAX extended header record');
    const lenStr = payload.subarray(offset, spaceIdx).toString('ascii');
    if (!/^\d+$/.test(lenStr)) throw new Error('Malformed PAX record length');
    const recLen = Number(lenStr);
    if (!Number.isSafeInteger(recLen) || recLen <= spaceIdx - offset + 1 || offset + recLen > payload.byteLength) {
      throw new Error('Out-of-bounds PAX record length');
    }
    const recEnd = offset + recLen;
    if (payload[recEnd - 1] !== 0x0a) throw new Error('PAX record missing trailing newline');
    const kv = payload.subarray(spaceIdx + 1, recEnd - 1).toString('utf8');
    const eqIdx = kv.indexOf('=');
    if (eqIdx <= 0) throw new Error('Malformed PAX key=value record');
    const key = kv.slice(0, eqIdx);
    const val = kv.slice(eqIdx + 1);
    if (key === 'path') {
      pathVal = val;
    } else if (key === 'size') {
      if (!/^\d+$/.test(val)) throw new Error('Invalid PAX size value');
      const parsedSize = Number(val);
      if (!Number.isSafeInteger(parsedSize) || parsedSize < 0) throw new Error('PAX size out of range');
      sizeVal = parsedSize;
    } else if (key === 'linkpath') {
      throw new Error('Refused PAX linkpath in backup archive');
    }
    offset = recEnd;
  }
  return {
    ...(pathVal !== undefined ? { path: pathVal } : {}),
    ...(sizeVal !== undefined ? { size: sizeVal } : {}),
  };
}

export function validateAndNormalizeTarPath(rawPath: string, isDirectory: boolean): string {
  if (rawPath.length === 0) throw new Error('Refused backup tar entry with empty path');
  if (rawPath.includes('\0')) throw new Error('Refused backup tar entry containing NUL byte');
  if (rawPath.includes('\\')) throw new Error(`Refused backup tar entry with backslash: "${rawPath}"`);
  if (rawPath.startsWith('/') || /^[A-Za-z]:/.test(rawPath)) {
    throw new Error(`Refused backup tar entry with absolute path: "${rawPath}"`);
  }
  const stripped = isDirectory ? rawPath.replace(/\/+$/, '') : rawPath;
  if (stripped.length === 0 || stripped.endsWith('/')) {
    throw new Error(`Refused backup tar entry with invalid trailing slash: "${rawPath}"`);
  }
  for (const seg of stripped.split('/')) {
    if (seg.length === 0 || seg === '.' || seg === '..') {
      throw new Error(`Refused backup tar entry with unsafe path segment: "${rawPath}"`);
    }
  }
  const normalized = posix.normalize(stripped);
  if (normalized !== stripped || normalized.startsWith('/') || normalized === '..' || normalized.startsWith('../')) {
    throw new Error(`Refused non-normalized backup tar path: "${rawPath}"`);
  }
  return normalized;
}

/** What comes in pieces of any size, taken in the sizes that are wanted. */
class Bytes {
  private piece: Buffer = Buffer.alloc(0);

  constructor(private readonly pieces: AsyncIterator<Buffer>) {}

  /** The next ones, at most so many; none at the end. */
  async next(most: number): Promise<Buffer> {
    while (this.piece.byteLength === 0) {
      const { done, value } = await this.pieces.next();
      if (done) return this.piece;
      this.piece = value;
    }
    const taken = this.piece.subarray(0, most);
    this.piece = this.piece.subarray(taken.byteLength);
    return taken;
  }

  /** So many of them, piece by piece. */
  async* some(count: number): AsyncGenerator<Buffer> {
    for (let left = count; left > 0;) {
      const bytes = await this.next(left);
      if (bytes.byteLength === 0) throw new Error('Truncated or out-of-bounds entry in backup tar');
      left -= bytes.byteLength;
      yield bytes;
    }
  }

  async skip(count: number): Promise<void> {
    for await (const bytes of this.some(count)) void bytes;
  }

  /** So many at once. Takes the room for them as they come, so that a wrong size costs nothing. */
  async together(count: number): Promise<Buffer> {
    const all: Buffer[] = [];
    for await (const bytes of this.some(count)) all.push(bytes);
    return all.length === 1 ? all[0]! : Buffer.concat(all);
  }
}

export interface UnpackedEntry {
  readonly path: string;
  readonly type: 'file' | 'directory';
  readonly mode: number;
  readonly size: number;
  /** The content, piece by piece, as long as the next entry has not been asked for. */
  pieces(): AsyncGenerator<Buffer>;
  /** The content at once, for what is read as a text. */
  whole(): Promise<Buffer>;
}

/** Goes through a tar and gives back its afterword. A name, a kind of entry or a size that a backup never has ends it with an error. */
async function* entriesOf(tar: AsyncIterable<Buffer>): AsyncGenerator<UnpackedEntry, string> {
  const bytes = new Bytes(tar[Symbol.asyncIterator]());
  const seenPaths = new Set<string>();
  let pendingPax: { readonly path?: string | undefined; readonly size?: number | undefined } | null = null;
  for (;;) {
    let header = await bytes.next(TAR_BLOCK_BYTES);
    if (header.byteLength > 0 && header.byteLength < TAR_BLOCK_BYTES) header = Buffer.concat([header, await bytes.together(TAR_BLOCK_BYTES - header.byteLength)]);
    if (header.byteLength === 0 || isZeroBlock(header)) {
      if (pendingPax !== null) throw new Error('Dangling PAX extended header at end of backup tar');
      break;
    }

    verifyTarChecksum(header);
    const typeByte = header[156] ?? 0;
    const typeChar = typeByte === 0 ? '0' : String.fromCharCode(typeByte);
    const linkName = readCString(header, 157, 257);
    if (linkName.length > 0) throw new Error(`Refused backup tar entry with linkname "${linkName}"`);
    const size: number = pendingPax?.size ?? parseOctalField(header, 124, 136, 'size');
    const padding = paddingFor(size).byteLength;

    if (typeChar === 'x') {
      if (pendingPax !== null) throw new Error('Refused consecutive PAX extended headers in backup tar');
      if (size > MAX_PAX_HEADER_BYTES) throw new Error('Oversized PAX extended header in backup archive');
      pendingPax = parsePaxHeader(await bytes.together(size));
      await bytes.skip(padding);
      continue;
    }
    if (typeChar !== '0' && typeChar !== '5') {
      throw new Error(`Refused disallowed tar entry type "${typeChar}" (symlinks, hardlinks, and special files are forbidden)`);
    }

    const isDirectory = typeChar === '5';
    const rawName = readCString(header, 0, 100);
    const rawPrefix = readCString(header, 345, 500);
    const path = validateAndNormalizeTarPath(pendingPax?.path ?? (rawPrefix.length > 0 ? `${rawPrefix}/${rawName}` : rawName), isDirectory);
    pendingPax = null;
    if (seenPaths.has(path)) throw new Error(`Refused duplicate entry path in backup tar: "${path}"`);
    seenPaths.add(path);

    const mode = parseOctalField(header, 100, 108, 'mode');
    let left = size;
    async function* pieces(): AsyncGenerator<Buffer> {
      for await (const some of bytes.some(left)) {
        left -= some.byteLength;
        yield some;
      }
    }
    yield {
      path,
      type: isDirectory ? 'directory' : 'file',
      mode: isDirectory || (mode & 0o100) !== 0 ? 0o700 : 0o600,
      size,
      pieces,
      async whole() {
        const all: Buffer[] = [];
        for await (const some of pieces()) all.push(some);
        return Buffer.concat(all);
      },
    };
    await bytes.skip(left + padding);
  }
  // Only at the very end is it known that nothing has changed since it was checked.
  const rest: Buffer[] = [];
  for (let some = await bytes.next(PIECE_BYTES); some.byteLength > 0; some = await bytes.next(PIECE_BYTES)) rest.push(some);
  return Buffer.concat(rest).subarray(END_BYTES - TAR_BLOCK_BYTES).toString('utf8');
}

// ---------------------------------------------------------------------------
// The sealed file
// ---------------------------------------------------------------------------

const keyFrom = (passphrase: string, salt: Buffer, { N, r, p, keyLen }: Omit<BackupHeader['kdf'], 'algorithm' | 'saltB64'>): Promise<Buffer> =>
  new Promise((done, failed) => {
    scrypt(passphrase, salt, keyLen, { N, r, p, maxmem: Math.max(DEFAULT_BACKUP_SCRYPT_MAXMEM, 256 * N * r) }, (err, key) => (err ? failed(err) : done(key)));
  });

/** The number a part is sealed under, which no two may share. The first one is the one of the header. */
function ivOf(iv: Buffer, part: number): Buffer {
  const own = Buffer.from(iv);
  own.writeUInt32BE((own.readUInt32BE(IV_BYTES - 4) ^ part) >>> 0, IV_BYTES - 4);
  return own;
}

/** What is sealed along with a part, so that none can be left out, moved or taken from another backup. */
function saidWith(head: Buffer, part: number, isEnd: boolean): Buffer {
  const place = Buffer.alloc(5);
  place.writeUInt32BE(part, 0);
  place[4] = isEnd ? 1 : 0;
  return Buffer.concat([head, place]);
}

/** So much is packed in one go. In larger parts it gets no smaller. */
const PACKED_AT_ONCE_BYTES = 512 * 1024;
/** Gzip never looks back further than this. */
const LOOKS_BACK_BYTES = 32 * 1024;
/** One percent larger than with the usual 6, in half of the time. */
const PACKING_LEVEL = 4;
/** What other programs and the conversations need meanwhile stays free. */
const PACKED_TOGETHER = Math.max(2, Math.floor(availableParallelism() / 2));

const packPart = promisify(deflateRaw);

/**
 * All the pieces as one gzip. Its parts are packed at the same time, each with the end of the one before it, so that they
 * fit together and get as small as in one go.
 */
async function* gzipOf(pieces: AsyncIterable<Buffer>): AsyncGenerator<Buffer> {
  let part = Buffer.allocUnsafe(PACKED_AT_ONCE_BYTES);
  let filled = 0;
  let before: Buffer | undefined;
  const pack = async (some: Buffer, isLast: boolean): Promise<Buffer> => {
    const dictionary = before;
    before = Buffer.from(some.subarray(-LOOKS_BACK_BYTES));
    try {
      const finishFlush = isLast ? zlib.Z_FINISH : zlib.Z_SYNC_FLUSH;
      return await packPart(some, { level: PACKING_LEVEL, finishFlush, ...(dictionary ? { dictionary } : {}) });
    } finally {
      zeroBuffer(some);
      zeroBuffer(dictionary);
    }
  };
  const packing: Promise<Buffer>[] = [];
  const begin = (some: Buffer, isLast: boolean): void => {
    const packed = pack(some, isLast);
    // Whoever has stopped taking the pieces does not wait for it any more.
    packed.catch(() => {});
    packing.push(packed);
  };
  let crc = 0;
  let size = 0;
  try {
    yield Buffer.from([0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 3]);
    for await (const piece of pieces) {
      crc = crc32(piece, crc);
      size += piece.byteLength;
      for (let from = 0; from < piece.byteLength;) {
        if (filled === part.byteLength) {
          begin(part, false);
          part = Buffer.allocUnsafe(PACKED_AT_ONCE_BYTES);
          filled = 0;
          if (packing.length >= PACKED_TOGETHER) yield await packing.shift()!;
        }
        const count = piece.copy(part, filled, from);
        filled += count;
        from += count;
      }
    }
    begin(part.subarray(0, filled), true);
    while (packing.length > 0) yield await packing.shift()!;
    const end = Buffer.alloc(8);
    end.writeUInt32LE(crc >>> 0, 0);
    end.writeUInt32LE(size % 2 ** 32, 4);
    yield end;
  } finally {
    zeroBuffer(part);
    zeroBuffer(before);
  }
}

export interface SealOptions {
  readonly passphrase: string;
  readonly kdfN: number;
  readonly createdAt: number;
  /** At most so much comes, before it is packed. */
  readonly bytes: number;
  /** For trying it out with something small. */
  readonly partBytes?: number | undefined;
}

/** The file of a backup, piece by piece. The tar is asked for its next piece when there is room for it. */
export async function* sealedBackup(tar: AsyncIterable<Buffer>, { passphrase, kdfN, createdAt, bytes, partBytes: wanted }: SealOptions): AsyncGenerator<Buffer> {
  const [salt, iv] = [randomBytes(SALT_BYTES), randomBytes(IV_BYTES)];
  const partBytes = wanted ?? (bytes > LARGEST_IN_ONE_GO ? PART_BYTES : undefined);
  const kdf = { N: kdfN, r: DEFAULT_BACKUP_SCRYPT_R, p: DEFAULT_BACKUP_SCRYPT_P, keyLen: DEFAULT_BACKUP_SCRYPT_KEY_LEN } as const;
  const header: BackupHeader = {
    version: partBytes === undefined ? GVBACKUP_FORMAT_VERSION : SEALED_IN_PARTS,
    format: 'gvbackup',
    kdf: { algorithm: 'scrypt', ...kdf, saltB64: salt.toString('base64') },
    cipher: { algorithm: 'aes-256-gcm', ivB64: iv.toString('base64'), ...(partBytes === undefined ? {} : { partBytes }) },
    compression: 'gzip',
    createdAt,
  };
  const headerJson = Buffer.from(JSON.stringify(header), 'utf8');
  const start = Buffer.alloc(12);
  start.write(GVBACKUP_MAGIC, 0, 'ascii');
  start.writeUInt32BE(headerJson.byteLength, 8);
  const head = Buffer.concat([start, headerJson]);

  const key = await keyFrom(passphrase, salt, kdf);
  const begin = (part: number, isEnd = false): ReturnType<typeof createCipheriv> & { getAuthTag(): Buffer; setAAD(said: Buffer): unknown } => {
    const cipher = createCipheriv('aes-256-gcm', key, ivOf(iv, part));
    cipher.setAAD(partBytes === undefined ? head : saidWith(head, part, isEnd));
    return cipher;
  };
  try {
    yield head;
    let part = 0;
    let cipher = begin(part);
    let room = partBytes ?? Infinity;
    for await (const packed of gzipOf(tar)) {
      for (let rest = packed; rest.byteLength > 0;) {
        if (room === 0) {
          yield Buffer.concat([cipher.final(), cipher.getAuthTag()]);
          part += 1;
          cipher = begin(part);
          room = partBytes ?? Infinity;
        }
        const some = rest.byteLength > room ? rest.subarray(0, room) : rest;
        yield cipher.update(some);
        rest = rest.subarray(some.byteLength);
        room -= some.byteLength;
      }
      zeroBuffer(packed);
    }
    yield Buffer.concat([cipher.final(), cipher.getAuthTag()]);
    if (partBytes !== undefined) {
      const end = begin(part + 1, true);
      yield Buffer.concat([end.final(), end.getAuthTag()]);
    }
  } finally {
    zeroBuffer(key);
  }
}

interface Part {
  readonly from: number;
  readonly length: number;
  readonly iv: Buffer;
  readonly said: Buffer;
}

/** The file of a backup, opened with its passphrase. `check` comes first: it says whether all of it is whole. */
export class SealedBackup {
  private constructor(
    private readonly file: FileHandle,
    private readonly size: number,
    private readonly header: BackupHeader,
    /** The beginning of the file up to what is sealed. */
    private readonly head: Buffer,
    private readonly key: Buffer,
  ) {}

  static async open(filePath: string, passphrase: string): Promise<SealedBackup> {
    const st = assertNotSymlinkIfExists(filePath);
    if (!st?.isFile()) throw new Error(`Expected regular file at "${filePath}"`);
    const file = await open(filePath, ONLY_THE_FILE);
    try {
      const now = await file.stat();
      if (!now.isFile()) throw new Error(`Expected regular file at "${filePath}"`);
      if (now.size < 12 + AUTH_TAG_BYTES) throw new Error('Invalid backup archive: file is too small');
      const start = await readAt(file, 0, 12);
      if (start.subarray(0, 8).toString('ascii') !== GVBACKUP_MAGIC) {
        throw new Error(`Invalid backup archive magic: expected "${GVBACKUP_MAGIC}"`);
      }
      const headerLen = start.readUInt32BE(8);
      if (headerLen <= 0 || headerLen > MAX_BACKUP_HEADER_BYTES || 12 + headerLen + AUTH_TAG_BYTES > now.size) {
        throw new Error('Invalid backup archive header length');
      }
      const head = await readAt(file, 0, 12 + headerLen);
      const header = headerIn(head.subarray(12));
      const key = await keyFrom(passphrase, Buffer.from(header.kdf.saltB64, 'base64'), header.kdf);
      return new SealedBackup(file, now.size, header, head, key);
    } catch (err) {
      await file.close();
      throw err;
    }
  }

  async close(): Promise<void> {
    zeroBuffer(this.key);
    await this.file.close();
  }

  private* parts(): Generator<Part> {
    const iv = Buffer.from(this.header.cipher.ivB64, 'base64');
    const { partBytes } = this.header.cipher;
    const from = this.head.byteLength;
    const end = this.size - AUTH_TAG_BYTES;
    if (partBytes === undefined) {
      yield { from, length: end - from, iv, said: this.head };
      return;
    }
    let part = 0;
    for (let at = from; at < end; part += 1) {
      const length = Math.min(partBytes, end - at - AUTH_TAG_BYTES);
      if (length <= 0) throw NOT_WHOLE();
      yield { from: at, length, iv: ivOf(iv, part), said: saidWith(this.head, part, false) };
      at += length + AUTH_TAG_BYTES;
    }
    yield { from: end, length: 0, iv: ivOf(iv, part), said: saidWith(this.head, part, true) };
  }

  /** What was sealed, still packed. Throws at the end of a part that is not as it was written. */
  private async* opened(): AsyncGenerator<Buffer> {
    for (const { from, length, iv, said } of this.parts()) {
      const decipher = createDecipheriv('aes-256-gcm', this.key, iv);
      decipher.setAAD(said);
      decipher.setAuthTag(await readAt(this.file, from + length, AUTH_TAG_BYTES));
      for (let at = 0; at < length;) {
        const bytes = await readAt(this.file, from + at, Math.min(4 * PIECE_BYTES, length - at));
        at += bytes.byteLength;
        yield decipher.update(bytes);
      }
      try {
        decipher.final();
      } catch {
        throw NOT_WHOLE();
      }
    }
  }

  /**
   * Reads all of it once and throws when it is not whole, or the passphrase is another one. Nothing is unpacked before
   * that. Gives the size its content has unpacked, which leaves out whole times 4 GiB.
   */
  async check(onRead?: (done: number, all: number) => void): Promise<number> {
    let end: Buffer = Buffer.alloc(0);
    let done = 0;
    for await (const bytes of this.opened()) {
      done += bytes.byteLength;
      onRead?.(done, this.size);
      end = Buffer.from(bytes.byteLength >= 4 ? bytes.subarray(-4) : Buffer.concat([end, bytes]).subarray(-4));
      zeroBuffer(bytes);
    }
    return end.byteLength === 4 ? end.readUInt32LE(0) : 0;
  }

  /** What stands behind the entries, once all of them have been gone through. */
  afterword = '';

  async* entries(): AsyncGenerator<UnpackedEntry> {
    const gunzip = createGunzip({ chunkSize: PIECE_BYTES });
    pipeline(Readable.from(this.opened(), { objectMode: false }), gunzip, () => {});
    try {
      this.afterword = yield* entriesOf(gunzip as AsyncIterable<Buffer>);
    } finally {
      gunzip.destroy();
    }
  }
}

const NOT_WHOLE = (): Error => new Error('Backup archive authentication failed: wrong passphrase or tampered ciphertext');

async function readAt(file: FileHandle, from: number, length: number): Promise<Buffer> {
  const bytes = Buffer.allocUnsafe(length);
  for (let filled = 0; filled < length;) {
    const { bytesRead } = await file.read(bytes, filled, length - filled, from + filled);
    if (bytesRead === 0) throw NOT_WHOLE();
    filled += bytesRead;
  }
  return bytes;
}

function headerIn(json: Buffer): BackupHeader {
  let raw: unknown;
  try {
    raw = JSON.parse(json.toString('utf8'));
  } catch {
    throw new Error('Invalid backup archive header JSON');
  }
  const { success, data, error } = BackupHeaderSchema.safeParse(raw);
  if (!success) throw new Error(`Invalid backup archive header metadata: ${error.message}`);
  validateKdfN(data.kdf.N);
  if (Buffer.from(data.kdf.saltB64, 'base64').byteLength !== SALT_BYTES || Buffer.from(data.cipher.ivB64, 'base64').byteLength !== IV_BYTES) {
    throw new Error('Invalid backup archive salt or IV length');
  }
  return data;
}
