/** The ZIP archives that `.docx`, `.xlsx` and `.pptx` files are, read without trusting what they say of themselves. */

export const MAX_DOCUMENT_BYTES = 16 * 1024 * 1024;
const MAX_ZIP_ENTRIES = 500;
const MAX_ZIP_ENTRY_BYTES = 8 * 1024 * 1024;
const MAX_ZIP_TOTAL_BYTES = 24 * 1024 * 1024;
const MAX_ZIP_RATIO = 100;

export class DocumentSafetyLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DocumentSafetyLimitError';
  }
}

export interface ArchiveOptions {
  /** Which files to unpack; all of them when it is not given. */
  readonly wants?: ((path: string) => boolean) | undefined;
  readonly maxEntries?: number | undefined;
  /** For one file. */
  readonly maxEntryBytes?: number | undefined;
  /** For all files that are unpacked. */
  readonly maxTotalBytes?: number | undefined;
  /** Needed in a thread that can be ended: `inBackground` of the sandbox. The web app reads files as well, and has none. */
  readonly inBackground?: (<T>(work: () => Promise<T>) => Promise<T>) | undefined;
}

export async function inflateStreamBytes(
  compressed: Uint8Array,
  format: 'deflate' | 'deflate-raw',
  maxOutputBytes: number,
): Promise<Uint8Array> {
  if (typeof DecompressionStream !== 'function') {
    throw new Error('DecompressionStream unavailable in current runtime');
  }
  const ds = new DecompressionStream(format);
  const writer = ds.writable.getWriter();
  const copy = new Uint8Array(compressed.byteLength);
  copy.set(compressed);
  const writePromise = writer.write(copy).then(() => writer.close());
  const reader = ds.readable.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxOutputBytes) {
          await reader.cancel().catch(() => {});
          throw new DocumentSafetyLimitError(`Decompressed stream exceeds safety cap (${maxOutputBytes} bytes)`);
        }
        chunks.push(value);
      }
    }
  } finally {
    await writePromise.catch(() => {});
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function isSafeZipEntryPath(name: string): boolean {
  if (!name || name.includes('\0') || name.startsWith('/') || name.startsWith('\\')) return false;
  if (name.includes('\\')) return false;
  const parts = name.split('/');
  for (const part of parts) {
    if (part === '..') return false;
  }
  return true;
}

/**
 * Hardened pure-TS ZIP archive reader for OOXML packages (`.docx`, `.xlsx`, `.pptx`)
 * enforcing entry-count, size, compression-ratio, and path-traversal limits.
 */
export async function parseSafeZipArchive(bytes: Uint8Array, options: ArchiveOptions = {}): Promise<Map<string, Uint8Array>> {
  const maxEntries = options.maxEntries ?? MAX_ZIP_ENTRIES;
  const maxEntryBytes = options.maxEntryBytes ?? MAX_ZIP_ENTRY_BYTES;
  const maxTotalBytes = options.maxTotalBytes ?? MAX_ZIP_TOTAL_BYTES;
  const inBackground: NonNullable<ArchiveOptions['inBackground']> = options.inBackground ?? ((work) => work());
  if (bytes.byteLength > MAX_DOCUMENT_BYTES) {
    throw new Error('Document exceeds 16 MB safety limit');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const decoder = new TextDecoder('utf-8', { fatal: false });
  const files = new Map<string, Uint8Array>();

  // Locate End of Central Directory (EOCD) record (0x06054b50)
  let eocdOffset = -1;
  const searchStart = Math.max(0, bytes.byteLength - 65_557);
  for (let i = bytes.byteLength - 22; i >= searchStart; i -= 1) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error('Invalid Office archive: missing ZIP end-of-central-directory record');
  }

  const totalEntries = view.getUint16(eocdOffset + 10, true);
  const cdSize = view.getUint32(eocdOffset + 12, true);
  const cdOffset = view.getUint32(eocdOffset + 16, true);
  if (totalEntries > maxEntries) {
    throw new Error(`Archive contains too many entries (${totalEntries} > ${maxEntries})`);
  }
  if (cdOffset + cdSize > bytes.byteLength) {
    throw new Error('Invalid Office archive: central directory out of bounds');
  }

  let cursor = cdOffset;
  let totalUncompressed = 0;
  let actualTotalInflated = 0;

  for (let idx = 0; idx < totalEntries; idx += 1) {
    if (cursor + 46 > bytes.byteLength || view.getUint32(cursor, true) !== 0x02014b50) {
      throw new Error('Invalid Office archive: malformed central directory entry');
    }
    const method = view.getUint16(cursor + 10, true);
    const compressedSize = view.getUint32(cursor + 20, true);
    const uncompressedSize = view.getUint32(cursor + 24, true);
    const nameLen = view.getUint16(cursor + 28, true);
    const extraLen = view.getUint16(cursor + 30, true);
    const commentLen = view.getUint16(cursor + 32, true);
    const localHeaderOffset = view.getUint32(cursor + 42, true);

    const nameStart = cursor + 46;
    const nameEnd = nameStart + nameLen;
    if (nameEnd > bytes.byteLength) {
      throw new Error('Invalid Office archive: entry filename out of bounds');
    }
    const entryName = decoder.decode(bytes.subarray(nameStart, nameEnd));
    cursor = nameEnd + extraLen + commentLen;

    if (entryName.endsWith('/')) continue;
    if (!isSafeZipEntryPath(entryName)) {
      throw new Error(`Refused unsafe archive path: ${entryName}`);
    }
    if (options.wants && !options.wants(entryName)) continue;
    if (uncompressedSize > maxEntryBytes) {
      throw new Error(`Archive entry "${entryName}" exceeds uncompressed size cap`);
    }
    if (compressedSize > 0 && uncompressedSize / compressedSize > MAX_ZIP_RATIO) {
      throw new Error(`Archive entry "${entryName}" rejected (suspicious compression ratio)`);
    }
    totalUncompressed += uncompressedSize;
    if (totalUncompressed > maxTotalBytes) {
      throw new Error('Archive total uncompressed size exceeds safety limit');
    }

    if (localHeaderOffset + 30 > bytes.byteLength || view.getUint32(localHeaderOffset, true) !== 0x04034b50) {
      throw new Error(`Invalid local file header for "${entryName}"`);
    }
    const localNameLen = view.getUint16(localHeaderOffset + 26, true);
    const localExtraLen = view.getUint16(localHeaderOffset + 28, true);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > bytes.byteLength) {
      throw new Error(`Archive entry "${entryName}" data out of bounds`);
    }

    const remainingBudget = maxTotalBytes - actualTotalInflated;
    if (remainingBudget <= 0) {
      throw new Error('Archive total decompressed size exceeds safety limit');
    }
    const slice = bytes.subarray(dataStart, dataEnd);
    if (method === 0) {
      if (slice.byteLength > maxEntryBytes || slice.byteLength > remainingBudget) {
        throw new Error(`Archive entry "${entryName}" exceeds safety size limit`);
      }
      actualTotalInflated += slice.byteLength;
      files.set(entryName, slice);
    } else if (method === 8) {
      const entryCap = Math.min(maxEntryBytes, remainingBudget);
      const inflated = await inBackground(() => inflateStreamBytes(slice, 'deflate-raw', entryCap));
      if (inflated.byteLength / Math.max(1, compressedSize) > MAX_ZIP_RATIO) {
        throw new Error(`Archive entry "${entryName}" rejected (suspicious actual compression ratio)`);
      }
      actualTotalInflated += inflated.byteLength;
      if (actualTotalInflated > maxTotalBytes) {
        throw new Error('Archive total decompressed size exceeds safety limit');
      }
      files.set(entryName, inflated);
    }
  }

  return files;
}
