import { closeSync, createReadStream, fstatSync, lstatSync, mkdirSync, openSync, readSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { pipeline } from 'node:stream';
import { createGunzip } from 'node:zlib';
import { syncDirectoryBestEffort } from '@goodvibes/sandbox';

const MAX_PAX_HEADER_BYTES = 64 * 1024;
const MAX_GNU_LONGNAME_BYTES = 4_096;
const PIECE_BYTES = 1024 * 1024;

export const RELEASE_PROGRAMS: ReadonlySet<string> = new Set([
  'goodvibes',
  'goodvibes-agent',
  'goodvibes-daemon',
]);

export interface UnpackedRelease {
  readonly binaries: ReadonlyArray<{ readonly name: string; readonly stagedPath: string }>;
  readonly webDistDir?: string | undefined;
  readonly sdkDir?: string | undefined;
}

const utf8Decoder = new TextDecoder('utf-8', { fatal: false });

/**
 * Strictly validates and normalizes an archive member path against the GoodVibes release allowlist:
 * - Only `goodvibes`, `goodvibes-agent`, `goodvibes-daemon` at archive root,
 *   and `web-dist/**` and `sdk/**` files/directories.
 * - Rejects absolute paths, `..` traversal, `.` interior segments, backslashes, drive letters,
 *   empty segments, control characters, and null bytes.
 * - Returns `null` solely for a bare root directory entry (`.` or `./`) when `isDirectory === true`.
 */
function normalizeAndValidateArchivePath(rawPath: string, isDirectory: boolean): string | null {
  if (rawPath.length === 0) {
    throw new Error('Refused empty archive entry path');
  }
  if (/[\x00-\x1f\x7f]/.test(rawPath)) {
    throw new Error(`Refused archive entry containing control/null characters: ${JSON.stringify(rawPath)}`);
  }
  if (rawPath.includes('\\')) {
    throw new Error(`Refused archive entry containing backslashes: "${rawPath}"`);
  }
  if (rawPath.startsWith('/')) {
    throw new Error(`Refused absolute archive entry path: "${rawPath}"`);
  }
  if (/^[A-Za-z]:/.test(rawPath)) {
    throw new Error(`Refused drive-qualified archive entry path: "${rawPath}"`);
  }

  let cleaned = rawPath;
  if (isDirectory && (cleaned === '.' || cleaned === './')) {
    return null;
  }
  if (cleaned.startsWith('./')) {
    cleaned = cleaned.slice(2);
  }
  if (isDirectory) {
    if (cleaned.endsWith('/')) {
      cleaned = cleaned.slice(0, -1);
    }
    if (cleaned === '') {
      return null;
    }
  } else if (cleaned.endsWith('/')) {
    throw new Error(`Refused regular file entry ending with slash: "${rawPath}"`);
  }

  const segments = cleaned.split('/');
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') {
      throw new Error(`Refused unsafe archive entry path: "${rawPath}"`);
    }
  }

  const normalized = segments.join('/');

  if (isDirectory) {
    if (
      normalized === 'web-dist'
      || normalized.startsWith('web-dist/')
      || normalized === 'sdk'
      || normalized.startsWith('sdk/')
    ) {
      return normalized;
    }
    throw new Error(`Refused unexpected directory entry in release archive: "${rawPath}"`);
  }

  if (RELEASE_PROGRAMS.has(normalized)) {
    return normalized;
  }
  if (normalized.startsWith('web-dist/') && normalized.length > 'web-dist/'.length) {
    return normalized;
  }
  if (normalized.startsWith('sdk/') && normalized.length > 'sdk/'.length) {
    return normalized;
  }
  throw new Error(`Refused unexpected file entry in release archive: "${rawPath}"`);
}

const isZero = (bytes: Uint8Array): boolean => bytes.every((byte) => byte === 0);

function readTarString(buf: Uint8Array, offset: number, length: number): string {
  let end = offset;
  const limit = offset + length;
  while (end < limit && buf[end] !== 0) {
    end += 1;
  }
  return utf8Decoder.decode(buf.subarray(offset, end));
}

function parseTarOctal(buf: Uint8Array, offset: number, length: number): number | null {
  const raw = readTarString(buf, offset, length).trim();
  if (raw.length === 0) return 0;
  if (!/^[0-7]+$/.test(raw)) return null;
  const parsed = Number.parseInt(raw, 8);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

function parseTarSize(buf: Uint8Array, offset: number): number {
  const firstByte = buf[offset] ?? 0;
  // POSIX/GNU base-256 binary encoding when high bit is set
  if ((firstByte & 0x80) !== 0) {
    if ((firstByte & 0x40) !== 0) {
      throw new Error('Refused negative base-256 tar entry size');
    }
    let value = firstByte & 0x7f;
    for (let i = 1; i < 12; i += 1) {
      value = value * 256 + (buf[offset + i] ?? 0);
      if (!Number.isSafeInteger(value)) {
        throw new Error('Refused overflowing tar entry size');
      }
    }
    return value;
  }
  const parsed = parseTarOctal(buf, offset, 12);
  if (parsed === null) {
    throw new Error('Refused invalid octal tar entry size');
  }
  return parsed;
}

function verifyTarHeaderChecksum(header: Uint8Array): void {
  const expected = parseTarOctal(header, 148, 8);
  if (expected === null) {
    throw new Error('Invalid tar header checksum field');
  }
  let unsignedSum = 0;
  let signedSum = 0;
  for (let i = 0; i < 512; i += 1) {
    const b = i >= 148 && i < 156 ? 0x20 : (header[i] ?? 0);
    unsignedSum += b;
    signedSum += b >= 128 ? b - 256 : b;
  }
  if (unsignedSum !== expected && signedSum !== expected) {
    throw new Error(`Invalid tar header checksum (expected ${expected}, got ${unsignedSum})`);
  }
}

interface PaxHeaderOverrides {
  path?: string | undefined;
  size?: number | undefined;
}

function parsePaxRecords(payload: Uint8Array): PaxHeaderOverrides {
  const overrides: PaxHeaderOverrides = {};
  let pos = 0;
  while (pos < payload.byteLength) {
    let spaceIdx = pos;
    while (spaceIdx < payload.byteLength && payload[spaceIdx] !== 0x20) {
      spaceIdx += 1;
    }
    if (spaceIdx === pos || spaceIdx >= payload.byteLength) {
      throw new Error('Malformed PAX extended header record');
    }
    const lenStr = utf8Decoder.decode(payload.subarray(pos, spaceIdx));
    if (!/^\d+$/.test(lenStr)) {
      throw new Error(`Invalid PAX record length "${lenStr}"`);
    }
    const recordLen = Number.parseInt(lenStr, 10);
    if (!Number.isSafeInteger(recordLen) || recordLen <= spaceIdx - pos + 1 || pos + recordLen > payload.byteLength) {
      throw new Error('Out-of-bounds PAX extended header record');
    }
    if (payload[pos + recordLen - 1] !== 0x0a) {
      throw new Error('PAX extended header record missing trailing newline');
    }
    const body = utf8Decoder.decode(payload.subarray(spaceIdx + 1, pos + recordLen - 1));
    const eqIdx = body.indexOf('=');
    if (eqIdx <= 0) {
      throw new Error('PAX extended header record missing key=value separator');
    }
    const key = body.slice(0, eqIdx);
    const val = body.slice(eqIdx + 1);
    if (key === 'linkpath') {
      throw new Error('Refused PAX extended header containing linkpath');
    }
    if (key === 'path') {
      overrides.path = val;
    } else if (key === 'size') {
      if (!/^\d+$/.test(val)) {
        throw new Error(`Invalid PAX size value "${val}"`);
      }
      const parsedSize = Number.parseInt(val, 10);
      if (!Number.isSafeInteger(parsedSize) || parsedSize < 0) {
        throw new Error(`Overflowing PAX size value "${val}"`);
      }
      overrides.size = parsedSize;
    }
    pos += recordLen;
  }
  return overrides;
}

/** The size of what is in a gzip file of `size` bytes, as its last four bytes state it; they leave out whole times 4 GiB. */
export function unpackedSizeIn(lastFour: Buffer, size: number): number {
  let unpacked = lastFour.readUInt32LE(0);
  // A release never becomes much bigger by being packed.
  while (unpacked < size * 0.9) unpacked += 2 ** 32;
  return unpacked;
}

export function unpackedSize(archivePath: string): number {
  const file = openSync(archivePath, 'r');
  try {
    const { size } = fstatSync(file);
    const end = Buffer.alloc(4);
    readSync(file, end, 0, 4, Math.max(0, size - 4));
    return unpackedSizeIn(end, size);
  } finally {
    closeSync(file);
  }
}

/** What is in a gzip file, piece by piece: a release is never held in memory as a whole. */
class Unzipped {
  private piece: Uint8Array = new Uint8Array(0);
  private readonly pieces: AsyncIterator<Uint8Array>;

  constructor(archivePath: string) {
    const unzip = createGunzip({ chunkSize: PIECE_BYTES });
    // The end of the one is handed on to the other; a failure is thrown where the pieces are read.
    pipeline(createReadStream(archivePath, { highWaterMark: PIECE_BYTES }), unzip, () => {});
    this.pieces = unzip[Symbol.asyncIterator]() as AsyncIterator<Uint8Array>;
  }

  /** The next bytes, at most so many; none at the end. */
  async next(most: number): Promise<Uint8Array> {
    while (this.piece.byteLength === 0) {
      let next: IteratorResult<Uint8Array>;
      try {
        next = await this.pieces.next();
      } catch (err) {
        throw new Error(`Failed to gunzip release archive: ${err instanceof Error ? err.message : String(err)}`);
      }
      if (next.done) return this.piece;
      this.piece = next.value;
    }
    const taken = this.piece.subarray(0, most);
    this.piece = this.piece.subarray(taken.byteLength);
    return taken;
  }

  /** Hands over so many bytes. Throws when it ends before. */
  async each(length: number, what: string, use: (bytes: Uint8Array) => Promise<void> | void): Promise<void> {
    let left = length;
    while (left > 0) {
      const bytes = await this.next(left);
      if (bytes.byteLength === 0) throw new Error(`Truncated ${what} in tar archive`);
      await use(bytes);
      left -= bytes.byteLength;
    }
  }

  /** So many bytes at once, for the small parts between the files. */
  async take(length: number, what: string): Promise<Uint8Array> {
    const taken = new Uint8Array(length);
    let filled = 0;
    await this.each(length, what, (bytes) => {
      taken.set(bytes, filled);
      filled += bytes.byteLength;
    });
    return taken;
  }

  async close(): Promise<void> {
    await this.pieces.return?.().catch(() => {});
  }
}

function assertPathContainedInStage(stageRoot: string, targetPath: string): void {
  const absRoot = resolve(stageRoot);
  const absTarget = resolve(targetPath);
  const prefix = absRoot.endsWith(sep) ? absRoot : `${absRoot}${sep}`;
  if (!absTarget.startsWith(prefix)) {
    throw new Error(`Refused write outside staging directory: "${targetPath}"`);
  }
}

/** Writes the next file of the archive. It may not be there yet, not even as a link. */
async function writeNewFile(filePath: string, unzipped: Unzipped, size: number, mode: number): Promise<void> {
  const file = await open(filePath, 'wx', mode);
  try {
    await unzipped.each(size, `payload of ${JSON.stringify(filePath)}`, async (bytes) => {
      let written = 0;
      while (written < bytes.byteLength) written += (await file.write(bytes, written)).bytesWritten;
    });
    await file.sync();
  } finally {
    await file.close();
  }
}

/**
 * Unpacks the archive of a release into a new folder. How big it may be is not limited here: call it only for an archive
 * whose checksum is right, and look for the room first (`unpackedSize`). It writes nothing outside the folder; when it
 * throws, the folder is to be removed.
 */
export async function unpackReleaseArchive(archivePath: string, stagingDir: string): Promise<UnpackedRelease> {
  mkdirSync(stagingDir, { recursive: true, mode: 0o700 });
  const stageStat = lstatSync(stagingDir);
  if (stageStat.isSymbolicLink() || !stageStat.isDirectory()) {
    throw new Error(`Refused staging directory that is not a real directory: "${stagingDir}"`);
  }
  const unzipped = new Unzipped(archivePath);
  try {
    return await unpackTar(unzipped, stagingDir);
  } finally {
    await unzipped.close();
  }
}

async function unpackTar(unzipped: Unzipped, stagingDir: string): Promise<UnpackedRelease> {
  const binaries: Array<{ readonly name: string; readonly stagedPath: string }> = [];
  const folders = new Set<string>();
  const seenLowerPaths = new Set<string>();
  let pendingPax: PaxHeaderOverrides | null = null;
  let pendingGnuLongName: string | null = null;
  let globalPax: PaxHeaderOverrides = {};
  /** Every part is filled up to whole blocks. */
  const skipFilling = async (size: number): Promise<void> => { await unzipped.take((512 - (size % 512)) % 512, 'filling'); };

  while (true) {
    const first = await unzipped.next(512);
    if (first.byteLength === 0) break;
    const header = new Uint8Array(512);
    header.set(first);
    header.set(await unzipped.take(512 - first.byteLength, 'header'), first.byteLength);
    if (isZero(header)) {
      // Ensure no hidden non-zero garbage trails after the end-of-archive zero block
      for (let rest = await unzipped.next(PIECE_BYTES); rest.byteLength > 0; rest = await unzipped.next(PIECE_BYTES)) {
        if (!isZero(rest)) throw new Error('Invalid tar archive: unexpected non-zero data after end-of-archive block');
      }
      break;
    }

    verifyTarHeaderChecksum(header);

    const typeByte = header[156] ?? 0;
    const typeFlag = typeByte === 0 ? '\0' : String.fromCharCode(typeByte);
    const headerSize = parseTarSize(header, 124);
    const headerMode = parseTarOctal(header, 100, 8);
    const linkName = readTarString(header, 157, 100);
    const magic = readTarString(header, 257, 6);
    const nameField = readTarString(header, 0, 100);
    const prefixField = magic.startsWith('ustar') ? readTarString(header, 345, 155) : '';

    if (typeFlag === 'x' || typeFlag === 'g') {
      if (headerSize > MAX_PAX_HEADER_BYTES) {
        throw new Error(`Refused oversized PAX header (${headerSize} bytes)`);
      }
      const parsed = parsePaxRecords(await unzipped.take(headerSize, 'PAX extended header'));
      if (typeFlag === 'x') {
        pendingPax = { ...(pendingPax ?? {}), ...parsed };
      } else {
        globalPax = { ...globalPax, ...parsed };
      }
      await skipFilling(headerSize);
      continue;
    }

    if (typeFlag === 'L') {
      if (headerSize === 0 || headerSize > MAX_GNU_LONGNAME_BYTES) {
        throw new Error(`Refused oversized or empty GNU LongName header (${headerSize} bytes)`);
      }
      pendingGnuLongName = readTarString(await unzipped.take(headerSize, 'GNU LongName header'), 0, headerSize);
      await skipFilling(headerSize);
      continue;
    }

    if (linkName.length > 0) {
      throw new Error(`Refused tar entry with non-empty link target "${linkName}"`);
    }

    const effectiveSize = pendingPax?.size ?? globalPax.size ?? headerSize;
    const rawName =
      pendingPax?.path
      ?? pendingGnuLongName
      ?? (prefixField.length > 0 ? `${prefixField}/${nameField}` : nameField);
    pendingPax = null;
    pendingGnuLongName = null;

    let isDirectory = false;
    if (typeFlag === '5' || (typeFlag === '\0' && rawName.endsWith('/'))) {
      isDirectory = true;
    } else if (typeFlag === '0' || typeFlag === '\0') {
      isDirectory = false;
    } else if (typeFlag === '1') {
      throw new Error(`Refused unsafe tar entry type (hardlink): "${rawName}"`);
    } else if (typeFlag === '2') {
      throw new Error(`Refused unsafe tar entry type (symlink): "${rawName}"`);
    } else {
      throw new Error(`Refused unsafe tar entry type "${typeFlag}": "${rawName}"`);
    }

    // Fail-closed on disguised mode file-type bits (e.g. S_IFLNK / S_IFIFO / S_IFCHR / S_IFBLK / S_IFSOCK)
    if (headerMode !== null) {
      const modeType = headerMode & 0o170000;
      if (modeType !== 0) {
        if (isDirectory && modeType !== 0o040000) {
          throw new Error(`Refused tar directory entry with non-directory mode bits: "${rawName}"`);
        }
        if (!isDirectory && modeType !== 0o100000) {
          throw new Error(`Refused tar entry with non-regular file mode bits: "${rawName}"`);
        }
      }
    }

    const normalized = normalizeAndValidateArchivePath(rawName, isDirectory);
    if (isDirectory) {
      if (effectiveSize !== 0) {
        throw new Error(`Refused tar directory entry with non-zero payload: "${rawName}"`);
      }
      continue;
    }
    if (normalized === null) continue;
    const lower = normalized.toLowerCase();
    if (seenLowerPaths.has(lower)) {
      throw new Error(`Refused duplicate archive entry: "${normalized}"`);
    }
    seenLowerPaths.add(lower);

    const targetPath = join(stagingDir, ...normalized.split('/'));
    assertPathContainedInStage(stagingDir, targetPath);
    if (RELEASE_PROGRAMS.has(normalized)) {
      await writeNewFile(targetPath, unzipped, effectiveSize, 0o755);
      binaries.push({ name: normalized, stagedPath: targetPath });
    } else {
      for (let folder = dirname(normalized); folder !== '.'; folder = dirname(folder)) folders.add(folder);
      mkdirSync(dirname(targetPath), { recursive: true, mode: 0o755 });
      await writeNewFile(targetPath, unzipped, effectiveSize, 0o644);
    }
    await skipFilling(effectiveSize);
  }

  if (pendingPax !== null || pendingGnuLongName !== null) {
    throw new Error('Invalid tar archive: dangling extended header at end of archive');
  }
  if (binaries.length === 0) {
    throw new Error('Release archive did not contain any allowed GoodVibes binaries');
  }
  for (const folder of folders) syncDirectoryBestEffort(join(stagingDir, folder));
  syncDirectoryBestEffort(stagingDir);
  return {
    binaries,
    ...(folders.has('web-dist') ? { webDistDir: join(stagingDir, 'web-dist') } : {}),
    ...(folders.has('sdk') ? { sdkDir: join(stagingDir, 'sdk') } : {}),
  };
}
