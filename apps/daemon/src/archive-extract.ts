import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { gunzipSync, inflateRawSync } from 'node:zlib';
import { syncDirectoryBestEffort, writeAllSync } from '@goodvibes/sandbox';

export const DEFAULT_MAX_ARCHIVE_ENTRIES = 2_000;
export const DEFAULT_MAX_DECOMPRESSED_BYTES = 256 * 1024 * 1024;

const MAX_PAX_HEADER_BYTES = 64 * 1024;
const MAX_GNU_LONGNAME_BYTES = 4_096;

export const ALLOWED_POSIX_BINARIES: ReadonlySet<string> = new Set([
  'goodvibes',
  'goodvibes-agent',
  'goodvibes-daemon',
]);

export const ALLOWED_WIN32_BINARIES: ReadonlySet<string> = new Set([
  'goodvibes.exe',
  'goodvibes-agent.exe',
  'goodvibes-daemon.exe',
]);

export type ReleaseArchiveFormat = 'tar.gz' | 'zip';
export type ArchiveTargetPlatform = 'posix' | 'win32';

export interface ExtractArchiveOptions {
  readonly format: ReleaseArchiveFormat;
  readonly platform?: ArchiveTargetPlatform | undefined;
  readonly maxEntries?: number | undefined;
  readonly maxTotalBytes?: number | undefined;
}

export interface ExtractedReleaseArchive {
  readonly format: ReleaseArchiveFormat;
  readonly binaries: ReadonlyMap<string, Uint8Array>;
  readonly webDistFiles: ReadonlyMap<string, Uint8Array>;
  readonly entryCount: number;
  readonly totalBytes: number;
}

export interface StagedArchiveResult {
  readonly binaries: ReadonlyArray<{ readonly name: string; readonly stagedPath: string }>;
  readonly webDistDir?: string | undefined;
}

const utf8Decoder = new TextDecoder('utf-8', { fatal: false });

export function allowedBinariesForPlatform(platform: ArchiveTargetPlatform): ReadonlySet<string> {
  return platform === 'win32' ? ALLOWED_WIN32_BINARIES : ALLOWED_POSIX_BINARIES;
}

/**
 * Strictly validates and normalizes an archive member path against the GoodVibes release allowlist:
 * - Only `goodvibes`, `goodvibes-agent`, `goodvibes-daemon` (with `.exe` on win32) at archive root,
 *   and `web-dist/**` files/directories.
 * - Rejects absolute paths, `..` traversal, `.` interior segments, backslashes, drive letters,
 *   empty segments, control characters, and null bytes.
 * - Returns `null` solely for a bare root directory entry (`.` or `./`) when `isDirectory === true`.
 */
export function normalizeAndValidateArchivePath(
  rawPath: string,
  isDirectory: boolean,
  platform: ArchiveTargetPlatform,
): string | null {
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
  const allowedBins = allowedBinariesForPlatform(platform);

  if (isDirectory) {
    if (normalized === 'web-dist' || normalized.startsWith('web-dist/')) {
      return normalized;
    }
    throw new Error(`Refused unexpected directory entry in release archive: "${rawPath}"`);
  }

  if (allowedBins.has(normalized)) {
    return normalized;
  }
  if (normalized.startsWith('web-dist/') && normalized.length > 'web-dist/'.length) {
    return normalized;
  }
  throw new Error(`Refused unexpected file entry in release archive: "${rawPath}"`);
}

function isZeroBlock(buf: Uint8Array, offset: number): boolean {
  const end = offset + 512;
  for (let i = offset; i < end; i += 1) {
    if (buf[i] !== 0) return false;
  }
  return true;
}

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

function verifyTarHeaderChecksum(buf: Uint8Array, offset: number): void {
  const expected = parseTarOctal(buf, offset + 148, 8);
  if (expected === null) {
    throw new Error('Invalid tar header checksum field');
  }
  let unsignedSum = 0;
  let signedSum = 0;
  for (let i = 0; i < 512; i += 1) {
    const b = i >= 148 && i < 156 ? 0x20 : (buf[offset + i] ?? 0);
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

function isBombLimitError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const code = (err as NodeJS.ErrnoException).code;
  return code === 'ERR_BUFFER_TOO_LARGE' || /Cannot create a Buffer larger than|maxOutputLength/i.test(err.message);
}

function extractTarGzArchive(
  archiveBytes: Uint8Array,
  platform: ArchiveTargetPlatform,
  maxEntries: number,
  maxTotalBytes: number,
): ExtractedReleaseArchive {
  const headerOverhead = Math.min(4 * 1024 * 1024, Math.max(8 * 1024, Math.floor(maxTotalBytes * 0.25)));
  const maxTarStreamBytes = maxTotalBytes + headerOverhead;

  let tarBuf: Uint8Array;
  try {
    const decompressed = gunzipSync(archiveBytes, { maxOutputLength: maxTarStreamBytes });
    tarBuf = new Uint8Array(decompressed.buffer, decompressed.byteOffset, decompressed.byteLength);
  } catch (err) {
    if (isBombLimitError(err)) {
      throw new Error(`Archive decompressed size exceeded maximum limit (${maxTotalBytes} bytes)`);
    }
    throw new Error(`Failed to gunzip release archive: ${err instanceof Error ? err.message : String(err)}`);
  }

  if (tarBuf.byteLength === 0 || tarBuf.byteLength % 512 !== 0) {
    throw new Error('Invalid tar archive: decompressed stream is empty or not 512-byte aligned');
  }

  const binaries = new Map<string, Uint8Array>();
  const webDistFiles = new Map<string, Uint8Array>();
  const seenLowerPaths = new Set<string>();
  const allowedBins = allowedBinariesForPlatform(platform);

  let offset = 0;
  let entryCount = 0;
  let rawHeaderCount = 0;
  const maxRawHeaders = maxEntries * 3 + 16;
  let totalBytes = 0;
  let pendingPax: PaxHeaderOverrides | null = null;
  let pendingGnuLongName: string | null = null;
  let globalPax: PaxHeaderOverrides = {};

  while (offset + 512 <= tarBuf.byteLength) {
    if (isZeroBlock(tarBuf, offset)) {
      // Ensure no hidden non-zero garbage trails after the end-of-archive zero block
      for (let tail = offset + 512; tail + 512 <= tarBuf.byteLength; tail += 512) {
        if (!isZeroBlock(tarBuf, tail)) {
          throw new Error('Invalid tar archive: unexpected non-zero data after end-of-archive block');
        }
      }
      break;
    }

    rawHeaderCount += 1;
    if (rawHeaderCount > maxRawHeaders) {
      throw new Error(`Archive exceeded maximum entry limit (${maxEntries})`);
    }

    verifyTarHeaderChecksum(tarBuf, offset);

    const typeByte = tarBuf[offset + 156] ?? 0;
    const typeFlag = typeByte === 0 ? '\0' : String.fromCharCode(typeByte);
    const headerSize = parseTarSize(tarBuf, offset + 124);
    const headerMode = parseTarOctal(tarBuf, offset + 100, 8);
    const linkName = readTarString(tarBuf, offset + 157, 100);
    const magic = readTarString(tarBuf, offset + 257, 6);
    const nameField = readTarString(tarBuf, offset, 100);
    const prefixField = magic.startsWith('ustar') ? readTarString(tarBuf, offset + 345, 155) : '';

    const dataStart = offset + 512;

    if (typeFlag === 'x' || typeFlag === 'g') {
      if (headerSize > MAX_PAX_HEADER_BYTES) {
        throw new Error(`Refused oversized PAX header (${headerSize} bytes)`);
      }
      if (dataStart + headerSize > tarBuf.byteLength) {
        throw new Error('Truncated PAX extended header in tar archive');
      }
      const parsed = parsePaxRecords(tarBuf.subarray(dataStart, dataStart + headerSize));
      if (typeFlag === 'x') {
        pendingPax = { ...(pendingPax ?? {}), ...parsed };
      } else {
        globalPax = { ...globalPax, ...parsed };
      }
      offset = dataStart + Math.ceil(headerSize / 512) * 512;
      continue;
    }

    if (typeFlag === 'L') {
      if (headerSize === 0 || headerSize > MAX_GNU_LONGNAME_BYTES) {
        throw new Error(`Refused oversized or empty GNU LongName header (${headerSize} bytes)`);
      }
      if (dataStart + headerSize > tarBuf.byteLength) {
        throw new Error('Truncated GNU LongName header in tar archive');
      }
      pendingGnuLongName = readTarString(tarBuf, dataStart, headerSize);
      offset = dataStart + Math.ceil(headerSize / 512) * 512;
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

    entryCount += 1;
    if (entryCount > maxEntries) {
      throw new Error(`Archive exceeded maximum entry limit (${maxEntries})`);
    }

    if (dataStart + effectiveSize > tarBuf.byteLength) {
      throw new Error(`Truncated tar entry payload for "${rawName}"`);
    }

    const normalized = normalizeAndValidateArchivePath(rawName, isDirectory, platform);
    if (isDirectory) {
      if (effectiveSize !== 0) {
        throw new Error(`Refused tar directory entry with non-zero payload: "${rawName}"`);
      }
    } else if (normalized !== null) {
      const lower = normalized.toLowerCase();
      if (seenLowerPaths.has(lower)) {
        throw new Error(`Refused duplicate archive entry: "${normalized}"`);
      }
      seenLowerPaths.add(lower);

      totalBytes += effectiveSize;
      if (totalBytes > maxTotalBytes) {
        throw new Error(`Archive decompressed size exceeded maximum limit (${maxTotalBytes} bytes)`);
      }
      const fileData = tarBuf.slice(dataStart, dataStart + effectiveSize);
      if (allowedBins.has(normalized)) {
        binaries.set(normalized, fileData);
      } else {
        webDistFiles.set(normalized, fileData);
      }
    }

    offset = dataStart + Math.ceil(effectiveSize / 512) * 512;
  }

  if (pendingPax !== null || pendingGnuLongName !== null) {
    throw new Error('Invalid tar archive: dangling extended header at end of archive');
  }
  if (binaries.size === 0) {
    throw new Error('Release archive did not contain any allowed GoodVibes binaries');
  }

  return {
    format: 'tar.gz',
    binaries,
    webDistFiles,
    entryCount,
    totalBytes,
  };
}

function findZipEocdOffset(bytes: Uint8Array, view: DataView): number {
  if (bytes.byteLength < 22) {
    throw new Error('Invalid zip archive: file too short for EOCD record');
  }
  const minOffset = Math.max(0, bytes.byteLength - 65_557);
  for (let pos = bytes.byteLength - 22; pos >= minOffset; pos -= 1) {
    if (view.getUint32(pos, true) === 0x06054b50) {
      const commentLen = view.getUint16(pos + 20, true);
      if (pos + 22 + commentLen === bytes.byteLength) {
        return pos;
      }
    }
  }
  throw new Error('Invalid zip archive: End of Central Directory record not found');
}

function extractZipArchive(
  bytes: Uint8Array,
  platform: ArchiveTargetPlatform,
  maxEntries: number,
  maxTotalBytes: number,
): ExtractedReleaseArchive {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const eocdOffset = findZipEocdOffset(bytes, view);

  const diskNumber = view.getUint16(eocdOffset + 4, true);
  const cdStartDisk = view.getUint16(eocdOffset + 6, true);
  const entriesOnDisk = view.getUint16(eocdOffset + 8, true);
  const totalEntries = view.getUint16(eocdOffset + 10, true);
  const cdSize = view.getUint32(eocdOffset + 12, true);
  const cdOffset = view.getUint32(eocdOffset + 16, true);

  if (diskNumber !== 0 || cdStartDisk !== 0 || entriesOnDisk !== totalEntries) {
    throw new Error('Refused multi-disk zip archive');
  }
  if (totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    throw new Error('Refused unsupported Zip64 archive');
  }
  if (cdOffset + cdSize > eocdOffset) {
    throw new Error('Invalid zip archive: Central Directory extends past EOCD');
  }
  if (totalEntries > maxEntries) {
    throw new Error(`Archive exceeded maximum entry limit (${maxEntries})`);
  }

  const binaries = new Map<string, Uint8Array>();
  const webDistFiles = new Map<string, Uint8Array>();
  const seenLowerPaths = new Set<string>();
  const allowedBins = allowedBinariesForPlatform(platform);

  let cdCursor = cdOffset;
  const cdEnd = cdOffset + cdSize;
  let totalBytes = 0;

  for (let idx = 0; idx < totalEntries; idx += 1) {
    if (cdCursor + 46 > cdEnd) {
      throw new Error('Invalid zip archive: truncated Central Directory header');
    }
    if (view.getUint32(cdCursor, true) !== 0x02014b50) {
      throw new Error('Invalid zip archive: bad Central Directory header signature');
    }

    const versionMadeBy = view.getUint16(cdCursor + 4, true);
    const flags = view.getUint16(cdCursor + 8, true);
    const method = view.getUint16(cdCursor + 10, true);
    const expectedCrc32 = view.getUint32(cdCursor + 16, true);
    const compressedSize = view.getUint32(cdCursor + 20, true);
    const uncompressedSize = view.getUint32(cdCursor + 24, true);
    const fileNameLen = view.getUint16(cdCursor + 28, true);
    const extraLen = view.getUint16(cdCursor + 30, true);
    const commentLen = view.getUint16(cdCursor + 32, true);
    const externalAttrs = view.getUint32(cdCursor + 38, true);
    const localHeaderOffset = view.getUint32(cdCursor + 42, true);

    if ((flags & 0x0001) !== 0) {
      throw new Error('Refused encrypted zip archive entry');
    }
    if (compressedSize === 0xffffffff || uncompressedSize === 0xffffffff || localHeaderOffset === 0xffffffff) {
      throw new Error('Refused unsupported Zip64 entry');
    }
    if (cdCursor + 46 + fileNameLen + extraLen + commentLen > cdEnd) {
      throw new Error('Invalid zip archive: Central Directory entry extends past directory bounds');
    }

    const cdNameBytes = bytes.subarray(cdCursor + 46, cdCursor + 46 + fileNameLen);
    const rawName = utf8Decoder.decode(cdNameBytes);
    cdCursor += 46 + fileNameLen + extraLen + commentLen;

    // Inspect Unix file-type bits encoded in upper 16 bits of external attributes
    const creatorHost = (versionMadeBy >> 8) & 0xff;
    const unixMode = (externalAttrs >>> 16) & 0xffff;
    const unixFileType = unixMode & 0o170000;
    const dosAttrs = externalAttrs & 0xff;

    if (unixFileType !== 0) {
      if (unixFileType === 0o120000) {
        throw new Error(`Refused unsafe zip entry (symlink): "${rawName}"`);
      }
      if (unixFileType !== 0o100000 && unixFileType !== 0o040000) {
        throw new Error(`Refused unsafe zip entry (non-regular mode 0o${unixFileType.toString(8)}): "${rawName}"`);
      }
    }

    const isDirectory =
      rawName.endsWith('/')
      || unixFileType === 0o040000
      || (creatorHost === 0 && (dosAttrs & 0x10) !== 0);

    if (unixFileType === 0o100000 && rawName.endsWith('/')) {
      throw new Error(`Refused ambiguous zip entry marked as both regular file and directory: "${rawName}"`);
    }

    // Verify corresponding Local File Header matches Central Directory metadata
    if (localHeaderOffset + 30 > cdOffset) {
      throw new Error(`Invalid zip archive: local header out of bounds for "${rawName}"`);
    }
    if (view.getUint32(localHeaderOffset, true) !== 0x04034b50) {
      throw new Error(`Invalid zip archive: bad local file header signature for "${rawName}"`);
    }
    const localMethod = view.getUint16(localHeaderOffset + 8, true);
    if (localMethod !== method) {
      throw new Error(`Invalid zip archive: compression method mismatch for "${rawName}"`);
    }
    const localNameLen = view.getUint16(localHeaderOffset + 26, true);
    const localExtraLen = view.getUint16(localHeaderOffset + 28, true);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    if (dataStart > cdOffset || dataStart + compressedSize > cdOffset) {
      throw new Error(`Invalid zip archive: entry data out of bounds for "${rawName}"`);
    }
    if (localNameLen !== fileNameLen) {
      throw new Error(`Invalid zip archive: local/central filename mismatch for "${rawName}"`);
    }
    const localNameStart = localHeaderOffset + 30;
    for (let i = 0; i < fileNameLen; i += 1) {
      if (bytes[localNameStart + i] !== cdNameBytes[i]) {
        throw new Error(`Invalid zip archive: local/central filename mismatch for "${rawName}"`);
      }
    }

    const normalized = normalizeAndValidateArchivePath(rawName, isDirectory, platform);
    if (isDirectory) {
      if (compressedSize !== 0 || uncompressedSize !== 0) {
        throw new Error(`Refused zip directory entry with non-zero payload: "${rawName}"`);
      }
      continue;
    }
    if (normalized === null) continue;

    const lower = normalized.toLowerCase();
    if (seenLowerPaths.has(lower)) {
      throw new Error(`Refused duplicate archive entry: "${normalized}"`);
    }
    seenLowerPaths.add(lower);

    if (uncompressedSize > maxTotalBytes - totalBytes) {
      throw new Error(`Archive decompressed size exceeded maximum limit (${maxTotalBytes} bytes)`);
    }

    const compressedSlice = bytes.subarray(dataStart, dataStart + compressedSize);
    let fileBytes: Uint8Array;

    if (method === 0) {
      if (compressedSize !== uncompressedSize) {
        throw new Error(`Invalid stored zip entry size mismatch for "${normalized}"`);
      }
      fileBytes = compressedSlice.slice();
    } else if (method === 8) {
      const remainingBudget = maxTotalBytes - totalBytes;
      try {
        const inflated = inflateRawSync(compressedSlice, { maxOutputLength: remainingBudget });
        fileBytes = new Uint8Array(inflated.buffer, inflated.byteOffset, inflated.byteLength);
      } catch (err) {
        if (isBombLimitError(err)) {
          throw new Error(`Archive decompressed size exceeded maximum limit (${maxTotalBytes} bytes)`);
        }
        throw new Error(`Failed to inflate zip entry "${normalized}": ${err instanceof Error ? err.message : String(err)}`);
      }
      if (fileBytes.byteLength !== uncompressedSize) {
        throw new Error(
          `Invalid zip entry "${normalized}": inflated length ${fileBytes.byteLength} !== declared ${uncompressedSize}`,
        );
      }
    } else {
      throw new Error(`Refused unsupported zip compression method (${method}) for "${normalized}"`);
    }

    const actualCrc32 = Bun.hash.crc32(fileBytes) >>> 0;
    if (actualCrc32 !== (expectedCrc32 >>> 0)) {
      throw new Error(`CRC-32 mismatch for zip entry "${normalized}"`);
    }

    totalBytes += fileBytes.byteLength;
    if (totalBytes > maxTotalBytes) {
      throw new Error(`Archive decompressed size exceeded maximum limit (${maxTotalBytes} bytes)`);
    }

    if (allowedBins.has(normalized)) {
      binaries.set(normalized, fileBytes);
    } else {
      webDistFiles.set(normalized, fileBytes);
    }
  }

  if (cdCursor !== cdEnd) {
    throw new Error('Invalid zip archive: trailing bytes in Central Directory');
  }
  if (binaries.size === 0) {
    throw new Error('Release archive did not contain any allowed GoodVibes binaries');
  }

  return {
    format: 'zip',
    binaries,
    webDistFiles,
    entryCount: totalEntries,
    totalBytes,
  };
}

export function extractReleaseArchive(
  archiveBytes: Uint8Array,
  options: ExtractArchiveOptions,
): ExtractedReleaseArchive {
  const platform: ArchiveTargetPlatform =
    options.platform ?? (process.platform === 'win32' ? 'win32' : 'posix');
  const maxEntries = Math.max(1, options.maxEntries ?? DEFAULT_MAX_ARCHIVE_ENTRIES);
  const maxTotalBytes = Math.max(1, options.maxTotalBytes ?? DEFAULT_MAX_DECOMPRESSED_BYTES);

  if (options.format === 'tar.gz') {
    return extractTarGzArchive(archiveBytes, platform, maxEntries, maxTotalBytes);
  }
  return extractZipArchive(archiveBytes, platform, maxEntries, maxTotalBytes);
}

function assertPathContainedInStage(stageRoot: string, targetPath: string): void {
  const absRoot = resolve(stageRoot);
  const absTarget = resolve(targetPath);
  const prefix = absRoot.endsWith(sep) ? absRoot : `${absRoot}${sep}`;
  if (!absTarget.startsWith(prefix)) {
    throw new Error(`Refused write outside staging directory: "${targetPath}"`);
  }
}

function writeNewFileStrict(filePath: string, bytes: Uint8Array, mode: number): void {
  const fd = openSync(filePath, 'wx', mode);
  try {
    writeAllSync(fd, bytes);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/**
 * Materializes a validated `ExtractedReleaseArchive` into a fresh staging directory on disk.
 * Uses exclusive `wx` opens and strict staging containment so no symlinks or parent escapes are possible.
 */
export function writeExtractedArchiveToStagingDir(
  extracted: ExtractedReleaseArchive,
  stagingDir: string,
): StagedArchiveResult {
  mkdirSync(stagingDir, { recursive: true, mode: 0o700 });
  const stageStat = lstatSync(stagingDir);
  if (stageStat.isSymbolicLink() || !stageStat.isDirectory()) {
    throw new Error(`Refused staging directory that is not a real directory: "${stagingDir}"`);
  }

  const binaries: Array<{ readonly name: string; readonly stagedPath: string }> = [];
  for (const [name, bytes] of extracted.binaries) {
    const stagedPath = join(stagingDir, name);
    assertPathContainedInStage(stagingDir, stagedPath);
    writeNewFileStrict(stagedPath, bytes, 0o755);
    binaries.push({ name, stagedPath });
  }

  let webDistDir: string | undefined;
  if (extracted.webDistFiles.size > 0) {
    webDistDir = join(stagingDir, 'web-dist');
    assertPathContainedInStage(stagingDir, webDistDir);
    mkdirSync(webDistDir, { recursive: true, mode: 0o755 });
    for (const [relPath, bytes] of extracted.webDistFiles) {
      const targetPath = join(stagingDir, ...relPath.split('/'));
      assertPathContainedInStage(stagingDir, targetPath);
      mkdirSync(dirname(targetPath), { recursive: true, mode: 0o755 });
      writeNewFileStrict(targetPath, bytes, 0o644);
    }
    syncDirectoryBestEffort(webDistDir);
  }

  syncDirectoryBestEffort(stagingDir);
  return {
    binaries,
    ...(webDistDir !== undefined ? { webDistDir } : {}),
  };
}
