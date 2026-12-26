import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto';
import {
  chmodSync, closeSync, constants, existsSync, fchmodSync, fstatSync, fsyncSync, lstatSync,
  mkdirSync, openSync, readlinkSync, readSync, realpathSync, renameSync, unlinkSync, writeSync, type Stats,
} from 'node:fs';
import { dirname, join, posix, resolve, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createGzip, gunzipSync } from 'node:zlib';
import { z } from 'zod';
import { zeroBuffer } from './os-keychain.ts';

export const GVBACKUP_MAGIC = 'GVBK0001';
export const GVBACKUP_FORMAT_VERSION = 1;
export const DEFAULT_BACKUP_SCRYPT_N = 32_768;
export const DEFAULT_BACKUP_SCRYPT_R = 8;
export const DEFAULT_BACKUP_SCRYPT_P = 1;
export const DEFAULT_BACKUP_SCRYPT_KEY_LEN = 32;
export const DEFAULT_BACKUP_SCRYPT_MAXMEM = 64 * 1024 * 1024;
export const MAX_BACKUP_HEADER_BYTES = 64 * 1024;
export const MAX_BACKUP_ENTRIES = 5_000;
export const MAX_BACKUP_DECOMPRESSED_BYTES = 512 * 1024 * 1024;

const MIN_ALLOWED_SCRYPT_N = 1_024;
const MAX_ALLOWED_SCRYPT_N = 131_072;
const AUTH_TAG_BYTES = 16;
const SALT_BYTES = 32;
const IV_BYTES = 12;
const TAR_BLOCK_BYTES = 512;
const COPY_CHUNK_BYTES = 256 * 1024;

const BackupHeaderSchema = z.object({
  version: z.literal(GVBACKUP_FORMAT_VERSION),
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
  }),
  compression: z.literal('gzip'),
  createdAt: z.number().int().nonnegative(),
});

export type BackupHeader = z.infer<typeof BackupHeaderSchema>;

export interface TarEntryInput {
  readonly path: string;
  /** Without it, the entry is a file. */
  readonly type?: 'directory' | undefined;
  readonly data: Buffer;
  readonly mode: number;
  readonly mtimeSec: number;
}

export interface ParsedTarEntry {
  readonly path: string;
  readonly type: 'file' | 'directory';
  readonly data: Buffer;
  readonly mode: number;
}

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

function writeAllToFd(fd: number, buf: Uint8Array): void {
  let offset = 0;
  while (offset < buf.byteLength) {
    const written = writeSync(fd, buf, offset, buf.byteLength - offset);
    if (written <= 0) {
      throw new Error(`Short write to fd ${fd}: wrote ${offset}/${buf.byteLength} bytes`);
    }
    offset += written;
  }
}

export function syncDirBestEffort(dirPath: string): void {
  try {
    const fd = openSync(dirPath, 'r');
    try { fsyncSync(fd); } finally { closeSync(fd); }
  } catch {
    // Best-effort
  }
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
  try {
    const st = lstatSync(filePath);
    if (st.isSymbolicLink()) {
      throw new Error(`Refused symlink path "${filePath}"`);
    }
    return st;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') return null;
    throw err;
  }
}

/** Throws when the way to an open file has led out of the folder, over a link that something put there just then. */
function assertOpenedInside(fd: number, filePath: string, folder: string): void {
  const actual = process.platform === 'linux' ? readlinkSync(`/proc/self/fd/${fd}`) : realpathSync(filePath);
  if (!actual.startsWith(`${folder}${sep}`)) throw new Error(`"${filePath}" leads out of its folder`);
}

/** With `folder`, which has to be a path without links, only a file that lies in there is read. */
export function readRegularFileNoFollow(filePath: string, maxBytes: number, folder?: string): Buffer {
  const st = assertNotSymlinkIfExists(filePath);
  if (!st || !st.isFile()) {
    throw new Error(`Expected regular file at "${filePath}"`);
  }
  // Not waiting: a pipe that has just taken the place of the file would hold up everything.
  const flags = constants.O_RDONLY
    | (process.platform !== 'win32' && constants.O_NOFOLLOW !== undefined ? constants.O_NOFOLLOW | constants.O_NONBLOCK : 0);
  const fd = openSync(filePath, flags);
  try {
    const fst = fstatSync(fd);
    if (!fst.isFile()) {
      throw new Error(`Expected regular file at "${filePath}"`);
    }
    if (folder !== undefined) assertOpenedInside(fd, filePath, folder);
    if (fst.size > maxBytes) {
      throw new Error(`File "${filePath}" exceeds maximum allowed size (${fst.size} > ${maxBytes} bytes)`);
    }
    const chunks: Buffer[] = [];
    let total = 0;
    const scratch = Buffer.allocUnsafe(COPY_CHUNK_BYTES);
    for (;;) {
      const n = readSync(fd, scratch, 0, scratch.byteLength, null);
      if (n <= 0) break;
      total += n;
      if (total > maxBytes) {
        throw new Error(`File "${filePath}" exceeded maximum allowed size (${maxBytes} bytes) during read`);
      }
      chunks.push(Buffer.from(scratch.subarray(0, n)));
    }
    return Buffer.concat(chunks, total);
  } finally {
    closeSync(fd);
  }
}

export function writeFileAtomicPrivateNoFollow(filePath: string, content: Uint8Array, mode = 0o600): void {
  const abs = resolve(filePath);
  const existing = assertNotSymlinkIfExists(abs);
  if (existing && existing.isDirectory()) {
    throw new Error(`Refused to overwrite directory "${abs}" with backup file`);
  }
  const parent = dirname(abs);
  if (!existsSync(parent)) {
    mkdirSync(parent, { recursive: true, mode: 0o700 });
  }
  const tmpPath = join(parent, `.gvbackup.tmp.${process.pid}.${randomBytes(6).toString('hex')}`);
  const flags =
    constants.O_CREAT
    | constants.O_EXCL
    | constants.O_WRONLY
    | (process.platform !== 'win32' && constants.O_NOFOLLOW !== undefined ? constants.O_NOFOLLOW : 0);
  try {
    const fd = openSync(tmpPath, flags, mode);
    try {
      writeAllToFd(fd, content);
      try { fchmodSync(fd, mode); } catch { /* ignore */ }
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    assertNotSymlinkIfExists(abs);
    renameSync(tmpPath, abs);
    syncDirBestEffort(parent);
  } catch (err) {
    try { unlinkSync(tmpPath); } catch { /* ignore */ }
    throw err;
  }
}

export function copyFileNoFollow(srcPath: string, dstPath: string): void {
  const data = readRegularFileNoFollow(srcPath, MAX_BACKUP_DECOMPRESSED_BYTES);
  writeFileAtomicPrivateNoFollow(dstPath, data, 0o600);
}

// ---------------------------------------------------------------------------
// Pure-TS POSIX USTAR / PAX Tar Encoder & Strict Validating Decoder
// ---------------------------------------------------------------------------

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

function padTarDataBlocks(data: Buffer): Buffer {
  const rem = data.byteLength % TAR_BLOCK_BYTES;
  return rem === 0 ? data : Buffer.concat([data, Buffer.alloc(TAR_BLOCK_BYTES - rem, 0)]);
}

/** More than an entry ever takes up in the archive and in its list of files, so that both fit when this has been counted. */
export function roomForEntry(path: string, bytes: number): number {
  return bytes + 4 * TAR_BLOCK_BYTES + 3 * Buffer.byteLength(path, 'utf8');
}

/** The archive piece by piece. It ends with two empty blocks. */
function* posixTar(entries: readonly TarEntryInput[]): Generator<Buffer> {
  for (let idx = 0; idx < entries.length; idx += 1) {
    const entry = entries[idx]!;
    const nameBytes = Buffer.byteLength(entry.path, 'utf8');
    const needsPax = nameBytes > 99 || /[^\x20-\x7e]/.test(entry.path) || entry.data.byteLength > 0o77777777777;
    if (needsPax) {
      const paxParts: Buffer[] = [buildPaxRecord('path', entry.path)];
      if (entry.data.byteLength > 0o77777777777) {
        paxParts.push(buildPaxRecord('size', String(entry.data.byteLength)));
      }
      const paxPayload = Buffer.concat(paxParts);
      yield buildUstarHeader(`PaxHeaders/entry-${idx}`, 0o600, paxPayload.byteLength, entry.mtimeSec, 'x');
      yield padTarDataBlocks(paxPayload);
    }
    const shortName = needsPax ? `pax-entry-${idx}` : entry.path;
    const ustarSize = entry.data.byteLength > 0o77777777777 ? 0 : entry.data.byteLength;
    yield buildUstarHeader(shortName, entry.mode, ustarSize, entry.mtimeSec, entry.type === 'directory' ? '5' : '0');
    if (entry.data.byteLength > 0) yield entry.data;
    const rest = entry.data.byteLength % TAR_BLOCK_BYTES;
    if (rest > 0) yield Buffer.alloc(TAR_BLOCK_BYTES - rest, 0);
  }
  yield Buffer.alloc(TAR_BLOCK_BYTES * 2, 0);
}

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

function parsePaxHeader(payload: Buffer): { readonly path?: string | undefined; readonly size?: number | undefined } {
  if (payload.byteLength > 64 * 1024) throw new Error('Oversized PAX extended header in backup archive');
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

export function decodeAndValidatePosixTar(tarBuf: Buffer): ParsedTarEntry[] {
  if (tarBuf.byteLength > MAX_BACKUP_DECOMPRESSED_BYTES) {
    throw new Error(`Backup tar exceeds maximum decompressed size (${MAX_BACKUP_DECOMPRESSED_BYTES} bytes)`);
  }
  const entries: ParsedTarEntry[] = [];
  const seenPaths = new Set<string>();
  let offset = 0;
  let totalFileBytes = 0;
  let pendingPax: { readonly path?: string | undefined; readonly size?: number | undefined } | null = null;

  while (offset + TAR_BLOCK_BYTES <= tarBuf.byteLength) {
    const header = tarBuf.subarray(offset, offset + TAR_BLOCK_BYTES);
    offset += TAR_BLOCK_BYTES;
    if (isZeroBlock(header)) {
      if (pendingPax !== null) throw new Error('Dangling PAX extended header at end of backup tar');
      break;
    }

    verifyTarChecksum(header);
    const typeByte = header[156] ?? 0;
    const typeChar = typeByte === 0 ? '0' : String.fromCharCode(typeByte);
    const linkName = readCString(header, 157, 257);
    if (linkName.length > 0) throw new Error(`Refused backup tar entry with linkname "${linkName}"`);

    const rawSize = parseOctalField(header, 124, 136, 'size');
    const size = pendingPax?.size ?? rawSize;
    const paddedSize = Math.ceil(size / TAR_BLOCK_BYTES) * TAR_BLOCK_BYTES;
    if (size < 0 || offset + paddedSize > tarBuf.byteLength) {
      throw new Error('Truncated or out-of-bounds entry in backup tar');
    }

    const payload = tarBuf.subarray(offset, offset + size);
    offset += paddedSize;

    if (typeChar === 'x') {
      if (pendingPax !== null) throw new Error('Refused consecutive PAX extended headers in backup tar');
      pendingPax = parsePaxHeader(payload);
      continue;
    }
    if (typeChar !== '0' && typeChar !== '5') {
      throw new Error(`Refused disallowed tar entry type "${typeChar}" (symlinks, hardlinks, and special files are forbidden)`);
    }

    const isDirectory = typeChar === '5';
    const rawName = readCString(header, 0, 100);
    const rawPrefix = readCString(header, 345, 500);
    const combinedRaw = pendingPax?.path ?? (rawPrefix.length > 0 ? `${rawPrefix}/${rawName}` : rawName);
    pendingPax = null;

    const normalizedPath = validateAndNormalizeTarPath(combinedRaw, isDirectory);
    if (seenPaths.has(normalizedPath)) throw new Error(`Refused duplicate entry path in backup tar: "${normalizedPath}"`);
    seenPaths.add(normalizedPath);

    if (entries.length >= MAX_BACKUP_ENTRIES) {
      throw new Error(`Backup archive exceeds maximum entry count (${MAX_BACKUP_ENTRIES})`);
    }
    totalFileBytes += size;
    if (totalFileBytes > MAX_BACKUP_DECOMPRESSED_BYTES) {
      throw new Error(`Backup archive exceeds maximum total extracted size (${MAX_BACKUP_DECOMPRESSED_BYTES} bytes)`);
    }

    const mode = parseOctalField(header, 100, 108, 'mode');
    entries.push({
      path: normalizedPath,
      type: isDirectory ? 'directory' : 'file',
      data: isDirectory ? Buffer.alloc(0) : Buffer.from(payload),
      mode: isDirectory || (mode & 0o100) !== 0 ? 0o700 : 0o600,
    });
  }

  return entries;
}

// ---------------------------------------------------------------------------
// AEAD .gvbackup Envelope Seal & Authenticate-Before-Decompress Unseal
// ---------------------------------------------------------------------------

/** Works piece by piece: a service that makes a backup goes on answering, and holds no second and third copy of all of it. */
export async function sealEncryptedBackupArchive(
  entries: readonly TarEntryInput[],
  passphrase: string,
  kdfN: number,
  createdAt: number,
): Promise<Buffer> {
  let derivedKey: Buffer | null = null;
  try {
    const salt = randomBytes(SALT_BYTES);
    const iv = randomBytes(IV_BYTES);
    const header: BackupHeader = {
      version: GVBACKUP_FORMAT_VERSION,
      format: 'gvbackup',
      kdf: {
        algorithm: 'scrypt',
        N: kdfN,
        r: DEFAULT_BACKUP_SCRYPT_R,
        p: DEFAULT_BACKUP_SCRYPT_P,
        keyLen: DEFAULT_BACKUP_SCRYPT_KEY_LEN,
        saltB64: salt.toString('base64'),
      },
      cipher: {
        algorithm: 'aes-256-gcm',
        ivB64: iv.toString('base64'),
      },
      compression: 'gzip',
      createdAt,
    };

    const magicBuf = Buffer.from(GVBACKUP_MAGIC, 'ascii');
    const headerJsonBuf = Buffer.from(JSON.stringify(header), 'utf8');
    const headerLenBuf = Buffer.alloc(4);
    headerLenBuf.writeUInt32BE(headerJsonBuf.byteLength, 0);
    const aad = Buffer.concat([magicBuf, headerLenBuf, headerJsonBuf]);

    derivedKey = scryptSync(passphrase, salt, DEFAULT_BACKUP_SCRYPT_KEY_LEN, {
      N: kdfN,
      r: DEFAULT_BACKUP_SCRYPT_R,
      p: DEFAULT_BACKUP_SCRYPT_P,
      maxmem: Math.max(DEFAULT_BACKUP_SCRYPT_MAXMEM, 256 * kdfN * DEFAULT_BACKUP_SCRYPT_R),
    });

    const cipher = createCipheriv('aes-256-gcm', derivedKey, iv);
    cipher.setAAD(aad);
    const sealed: Buffer[] = [aad];
    await pipeline(posixTar(entries), createGzip({ level: 6 }), async (packed: AsyncIterable<Buffer>) => {
      for await (const piece of packed) {
        sealed.push(cipher.update(piece));
        zeroBuffer(piece);
      }
    });
    sealed.push(cipher.final(), cipher.getAuthTag());
    return Buffer.concat(sealed);
  } finally {
    zeroBuffer(derivedKey);
  }
}

export function unsealEncryptedBackupArchive(raw: Buffer, passphrase: string): ParsedTarEntry[] {
  if (raw.byteLength < 8 + 4 + AUTH_TAG_BYTES) {
    throw new Error('Invalid backup archive: file is too small');
  }
  if (raw.subarray(0, 8).toString('ascii') !== GVBACKUP_MAGIC) {
    throw new Error(`Invalid backup archive magic: expected "${GVBACKUP_MAGIC}"`);
  }
  const headerLen = raw.readUInt32BE(8);
  if (headerLen <= 0 || headerLen > MAX_BACKUP_HEADER_BYTES || 12 + headerLen + AUTH_TAG_BYTES > raw.byteLength) {
    throw new Error('Invalid backup archive header length');
  }

  let parsedHeaderRaw: unknown;
  try {
    parsedHeaderRaw = JSON.parse(raw.subarray(12, 12 + headerLen).toString('utf8'));
  } catch {
    throw new Error('Invalid backup archive header JSON');
  }
  const headerRes = BackupHeaderSchema.safeParse(parsedHeaderRaw);
  if (!headerRes.success) {
    throw new Error(`Invalid backup archive header metadata: ${headerRes.error.message}`);
  }
  const header = headerRes.data;
  validateKdfN(header.kdf.N);

  const salt = Buffer.from(header.kdf.saltB64, 'base64');
  const iv = Buffer.from(header.cipher.ivB64, 'base64');
  if (salt.byteLength !== SALT_BYTES || iv.byteLength !== IV_BYTES) {
    throw new Error('Invalid backup archive salt or IV length');
  }

  const aad = raw.subarray(0, 12 + headerLen);
  const ciphertext = raw.subarray(12 + headerLen, raw.byteLength - AUTH_TAG_BYTES);
  const authTag = raw.subarray(raw.byteLength - AUTH_TAG_BYTES);

  let derivedKey: Buffer | null = null;
  let gzippedBuf: Buffer | null = null;
  let tarBuf: Buffer | null = null;
  try {
    derivedKey = scryptSync(passphrase, salt, header.kdf.keyLen, {
      N: header.kdf.N,
      r: header.kdf.r,
      p: header.kdf.p,
      maxmem: Math.max(DEFAULT_BACKUP_SCRYPT_MAXMEM, 256 * header.kdf.N * header.kdf.r),
    });

    const decipher = createDecipheriv('aes-256-gcm', derivedKey, iv);
    decipher.setAAD(aad);
    decipher.setAuthTag(authTag);
    try {
      gzippedBuf = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    } catch {
      throw new Error('Backup archive authentication failed: wrong passphrase or tampered ciphertext');
    }

    tarBuf = gunzipSync(gzippedBuf, { maxOutputLength: MAX_BACKUP_DECOMPRESSED_BYTES });
    return decodeAndValidatePosixTar(tarBuf);
  } finally {
    zeroBuffer(derivedKey);
    zeroBuffer(gzippedBuf);
    zeroBuffer(tarBuf);
  }
}
