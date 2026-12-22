import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { gunzipSync } from 'node:zlib';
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

export type ReleaseArchiveFormat = 'tar.gz';
export type ArchiveTargetPlatform = 'posix';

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
  readonly sdkFiles: ReadonlyMap<string, Uint8Array>;
  readonly entryCount: number;
  readonly totalBytes: number;
}

export interface StagedArchiveResult {
  readonly binaries: ReadonlyArray<{ readonly name: string; readonly stagedPath: string }>;
  readonly webDistDir?: string | undefined;
  readonly sdkDir?: string | undefined;
}

const utf8Decoder = new TextDecoder('utf-8', { fatal: false });

export function allowedBinariesForPlatform(_platform: ArchiveTargetPlatform = 'posix'): ReadonlySet<string> {
  return ALLOWED_POSIX_BINARIES;
}

/**
 * Strictly validates and normalizes an archive member path against the GoodVibes release allowlist:
 * - Only `goodvibes`, `goodvibes-agent`, `goodvibes-daemon` at archive root,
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

  if (allowedBins.has(normalized)) {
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
  const sdkFiles = new Map<string, Uint8Array>();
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
      } else if (normalized.startsWith('sdk/')) {
        sdkFiles.set(normalized, fileData);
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
    sdkFiles,
    entryCount,
    totalBytes,
  };
}

export function extractReleaseArchive(
  archiveBytes: Uint8Array,
  options: ExtractArchiveOptions,
): ExtractedReleaseArchive {
  const platform: ArchiveTargetPlatform = options.platform ?? 'posix';
  const maxEntries = Math.max(1, options.maxEntries ?? DEFAULT_MAX_ARCHIVE_ENTRIES);
  const maxTotalBytes = Math.max(1, options.maxTotalBytes ?? DEFAULT_MAX_DECOMPRESSED_BYTES);
  return extractTarGzArchive(archiveBytes, platform, maxEntries, maxTotalBytes);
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

  let sdkDir: string | undefined;
  if (extracted.sdkFiles.size > 0) {
    sdkDir = join(stagingDir, 'sdk');
    assertPathContainedInStage(stagingDir, sdkDir);
    mkdirSync(sdkDir, { recursive: true, mode: 0o755 });
    for (const [relPath, bytes] of extracted.sdkFiles) {
      const targetPath = join(stagingDir, ...relPath.split('/'));
      assertPathContainedInStage(stagingDir, targetPath);
      mkdirSync(dirname(targetPath), { recursive: true, mode: 0o755 });
      writeNewFileStrict(targetPath, bytes, 0o644);
    }
    syncDirectoryBestEffort(sdkDir);
  }

  syncDirectoryBestEffort(stagingDir);
  return {
    binaries,
    ...(webDistDir !== undefined ? { webDistDir } : {}),
    ...(sdkDir !== undefined ? { sdkDir } : {}),
  };
}
