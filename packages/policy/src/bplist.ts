import {
  DEFAULT_MAX_MANAGED_POLICY_BYTES,
  FORBIDDEN_PLIST_KEYS,
  MAX_PLIST_NESTING_DEPTH,
  ManagedPolicyError,
} from './managed-policy-error.ts';

/**
 * Pure TypeScript, zero-dependency, zero-subprocess Apple Binary Property List (`bplist00`) parser.
 *
 * Designed for fail-closed enterprise macOS MDM managed policy loading
 * (`/Library/Managed Preferences/com.goodvibes.app.plist`).
 *
 * Security invariants:
 * - Only `bplist00` is accepted; other `bplist..` versions throw `UNSUPPORTED_BINARY_PLIST`.
 * - Enforces byte-size cap, object-count cap, decoded-node cap (DAG expansion protection),
 *   nesting-depth cap, cycle detection, duplicate dict-key rejection, and prototype-pollution
 *   key blocking (`__proto__`, `constructor`, `prototype`).
 * - Supports standard CoreFoundation plist value types including `<date>` (`0x33`) and
 *   `<data>` (`0x4n`), matching `parseXmlPlist` parity. Unsupported markers (`UID`, `set`,
 *   unknown markers) fail closed with `MALFORMED_PLIST`.
 */

export const MAX_PLIST_BYTES = DEFAULT_MAX_MANAGED_POLICY_BYTES;
export const MAX_PLIST_OBJECTS = 4096;

/** Seconds between Unix epoch (1970-01-01T00:00:00Z) and Apple CoreFoundation epoch (2001-01-01T00:00:00Z). */
const APPLE_CF_EPOCH_OFFSET_SECONDS = 978_307_200;

const HEADER_BYTES = 8;
const TRAILER_BYTES = 32;
const MIN_BPLIST_BYTES = HEADER_BYTES + TRAILER_BYTES;
const MAX_DECODED_NODES = MAX_PLIST_OBJECTS * 2;
const MIN_SAFE_BIGINT = BigInt(Number.MIN_SAFE_INTEGER);
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

const BPLIST_MAGIC_PREFIX = [0x62, 0x70, 0x6c, 0x69, 0x73, 0x74] as const; // "bplist"

const utf16beDecoder = new TextDecoder('utf-16be', { fatal: true });
const utf8Decoder = new TextDecoder('utf-8', { fatal: true });

type IntByteSize = 1 | 2 | 4 | 8;

function isValidIntByteSize(n: number): n is IntByteSize {
  return n === 1 || n === 2 || n === 4 || n === 8;
}

/** Return true if `bytes` begins with the 6-byte ASCII `'bplist'` magic prefix. */
export function isBinaryPlistBytes(bytes: Uint8Array): boolean {
  if (bytes.byteLength < BPLIST_MAGIC_PREFIX.length) return false;
  for (let i = 0; i < BPLIST_MAGIC_PREFIX.length; i += 1) {
    if (bytes[i] !== BPLIST_MAGIC_PREFIX[i]) return false;
  }
  return true;
}

function formatVersionBytes(b6: number, b7: number): string {
  const formatOne = (b: number): string =>
    b >= 0x20 && b <= 0x7e ? String.fromCharCode(b) : `\\x${b.toString(16).padStart(2, '0')}`;
  return `${formatOne(b6)}${formatOne(b7)}`;
}

function readUnsignedBigIntBE(view: DataView, offset: number, byteSize: IntByteSize): bigint {
  switch (byteSize) {
    case 1:
      return BigInt(view.getUint8(offset));
    case 2:
      return BigInt(view.getUint16(offset, false));
    case 4:
      return BigInt(view.getUint32(offset, false));
    case 8:
      return view.getBigUint64(offset, false);
  }
}

class BinaryPlistParser {
  private readonly view: DataView;
  private readonly objectOffsets: readonly number[];
  private readonly objectRefSize: IntByteSize;
  private readonly dataEnd: number;
  private readonly topObject: number;
  private readonly visiting = new Set<number>();
  private decodedNodes = 0;

  constructor(
    private readonly bytes: Uint8Array,
    private readonly sourcePath?: string,
    maxBytes: number = MAX_PLIST_BYTES,
  ) {
    if (bytes.byteLength > maxBytes) {
      throw new ManagedPolicyError(
        'FILE_TOO_LARGE',
        `Binary plist (${bytes.byteLength} bytes) exceeds maximum allowed size (${maxBytes} bytes).`,
        sourcePath,
      );
    }

    if (!isBinaryPlistBytes(bytes)) {
      throw new ManagedPolicyError('MALFORMED_PLIST', 'Not a binary plist (missing "bplist" header).', sourcePath);
    }
    if (bytes.byteLength < HEADER_BYTES) {
      throw new ManagedPolicyError('MALFORMED_PLIST', 'Truncated binary plist header.', sourcePath);
    }

    const v0 = bytes[6]!;
    const v1 = bytes[7]!;
    if (v0 !== 0x30 || v1 !== 0x30) {
      throw new ManagedPolicyError(
        'UNSUPPORTED_BINARY_PLIST',
        `Unsupported binary plist version "bplist${formatVersionBytes(v0, v1)}"; only bplist00 is supported.`,
        sourcePath,
      );
    }

    if (bytes.byteLength < MIN_BPLIST_BYTES) {
      throw new ManagedPolicyError(
        'MALFORMED_PLIST',
        `Truncated binary plist (${bytes.byteLength} bytes; minimum is ${MIN_BPLIST_BYTES} bytes).`,
        sourcePath,
      );
    }

    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const trailerOffset = bytes.byteLength - TRAILER_BYTES;

    const rawOffsetSize = this.view.getUint8(trailerOffset + 6);
    const rawObjectRefSize = this.view.getUint8(trailerOffset + 7);
    if (!isValidIntByteSize(rawOffsetSize)) {
      throw new ManagedPolicyError(
        'MALFORMED_PLIST',
        `Invalid binary plist trailer offsetSize (${rawOffsetSize}); expected 1, 2, 4, or 8.`,
        sourcePath,
      );
    }
    if (!isValidIntByteSize(rawObjectRefSize)) {
      throw new ManagedPolicyError(
        'MALFORMED_PLIST',
        `Invalid binary plist trailer objectRefSize (${rawObjectRefSize}); expected 1, 2, 4, or 8.`,
        sourcePath,
      );
    }
    this.objectRefSize = rawObjectRefSize;

    const numObjectsBig = this.view.getBigUint64(trailerOffset + 8, false);
    const topObjectBig = this.view.getBigUint64(trailerOffset + 16, false);
    const offsetTableOffsetBig = this.view.getBigUint64(trailerOffset + 24, false);

    if (numObjectsBig === 0n) {
      throw new ManagedPolicyError('MALFORMED_PLIST', 'Binary plist trailer declares zero objects.', sourcePath);
    }
    if (numObjectsBig > BigInt(MAX_PLIST_OBJECTS)) {
      throw new ManagedPolicyError(
        'MALFORMED_PLIST',
        `Binary plist object count (${numObjectsBig}) exceeds limit (${MAX_PLIST_OBJECTS}).`,
        sourcePath,
      );
    }
    if (topObjectBig >= numObjectsBig) {
      throw new ManagedPolicyError(
        'MALFORMED_PLIST',
        `Binary plist topObject index (${topObjectBig}) out of bounds for numObjects (${numObjectsBig}).`,
        sourcePath,
      );
    }

    const trailerOffsetBig = BigInt(trailerOffset);
    if (offsetTableOffsetBig < BigInt(HEADER_BYTES) || offsetTableOffsetBig > trailerOffsetBig) {
      throw new ManagedPolicyError(
        'MALFORMED_PLIST',
        `Binary plist offsetTableOffset (${offsetTableOffsetBig}) is out of bounds.`,
        sourcePath,
      );
    }

    const offsetTableBytesBig = numObjectsBig * BigInt(rawOffsetSize);
    if (offsetTableOffsetBig + offsetTableBytesBig > trailerOffsetBig) {
      throw new ManagedPolicyError(
        'MALFORMED_PLIST',
        'Binary plist offset table extends past trailer boundary.',
        sourcePath,
      );
    }

    const numObjects = Number(numObjectsBig);
    const offsetTableOffset = Number(offsetTableOffsetBig);
    this.topObject = Number(topObjectBig);
    this.dataEnd = offsetTableOffset;

    const offsets: number[] = new Array<number>(numObjects);
    for (let i = 0; i < numObjects; i += 1) {
      const entryOffset = offsetTableOffset + i * rawOffsetSize;
      const objOffsetBig = readUnsignedBigIntBE(this.view, entryOffset, rawOffsetSize);
      if (objOffsetBig < BigInt(HEADER_BYTES) || objOffsetBig >= offsetTableOffsetBig) {
        throw new ManagedPolicyError(
          'MALFORMED_PLIST',
          `Binary plist object ${i} offset (${objOffsetBig}) is outside object data range [${HEADER_BYTES}, ${offsetTableOffset}).`,
          sourcePath,
        );
      }
      offsets[i] = Number(objOffsetBig);
    }
    this.objectOffsets = offsets;
  }

  parse(): unknown {
    return this.decodeObject(this.topObject, 0);
  }

  private malformed(message: string): never {
    throw new ManagedPolicyError('MALFORMED_PLIST', message, this.sourcePath);
  }

  private readObjectRef(pos: number): number {
    if (pos < HEADER_BYTES || pos + this.objectRefSize > this.dataEnd) {
      this.malformed('Binary plist object reference extends out of bounds.');
    }
    const refBig = readUnsignedBigIntBE(this.view, pos, this.objectRefSize);
    if (refBig >= BigInt(this.objectOffsets.length)) {
      this.malformed(
        `Binary plist object reference (${refBig}) out of bounds (numObjects=${this.objectOffsets.length}).`,
      );
    }
    return Number(refBig);
  }

  private readCount(markerOffset: number, lowNibble: number): { readonly count: number; readonly nextOffset: number } {
    if (lowNibble < 0x0f) {
      return { count: lowNibble, nextOffset: markerOffset + 1 };
    }
    const intMarkerOffset = markerOffset + 1;
    if (intMarkerOffset >= this.dataEnd) {
      this.malformed('Truncated binary plist extended length marker.');
    }
    const intMarker = this.bytes[intMarkerOffset]!;
    if ((intMarker & 0xf0) !== 0x10) {
      this.malformed(
        `Expected integer marker after 0x0F extended length, got 0x${intMarker.toString(16).padStart(2, '0')}.`,
      );
    }
    const intInfo = intMarker & 0x0f;
    if (intInfo > 3) {
      this.malformed(`Unsupported extended length integer size 2^${intInfo} bytes.`);
    }
    const byteLen = (1 << intInfo) as IntByteSize;
    const valueOffset = intMarkerOffset + 1;
    if (valueOffset + byteLen > this.dataEnd) {
      this.malformed('Truncated binary plist extended length integer.');
    }

    let countBig: bigint;
    if (byteLen === 8) {
      countBig = this.view.getBigInt64(valueOffset, false);
      if (countBig < 0n) {
        this.malformed('Negative extended length in binary plist.');
      }
    } else {
      countBig = readUnsignedBigIntBE(this.view, valueOffset, byteLen);
    }

    if (countBig > BigInt(this.dataEnd)) {
      this.malformed(`Binary plist extended length (${countBig}) exceeds object data bounds.`);
    }
    return { count: Number(countBig), nextOffset: valueOffset + byteLen };
  }

  private decodeInteger(offset: number, lowNibble: number): number {
    if (lowNibble > 4) {
      this.malformed(`Unsupported binary plist integer width (2^${lowNibble} bytes).`);
    }
    const byteLen = 1 << lowNibble;
    const payloadOffset = offset + 1;
    if (payloadOffset + byteLen > this.dataEnd) {
      this.malformed('Truncated binary plist integer.');
    }

    switch (byteLen) {
      case 1:
        return this.view.getUint8(payloadOffset);
      case 2:
        return this.view.getUint16(payloadOffset, false);
      case 4:
        return this.view.getUint32(payloadOffset, false);
      case 8: {
        const val = this.view.getBigInt64(payloadOffset, false);
        if (val < MIN_SAFE_BIGINT || val > MAX_SAFE_BIGINT) {
          this.malformed(`Out-of-range 64-bit integer (${val}) in binary plist.`);
        }
        return Number(val);
      }
      case 16: {
        const hi = this.view.getBigInt64(payloadOffset, false);
        const lo = this.view.getBigUint64(payloadOffset + 8, false);
        const val = (hi << 64n) + lo;
        if (val < MIN_SAFE_BIGINT || val > MAX_SAFE_BIGINT) {
          this.malformed(`Out-of-range 128-bit integer (${val}) in binary plist.`);
        }
        return Number(val);
      }
      default:
        this.malformed(`Unsupported binary plist integer width (${byteLen} bytes).`);
    }
  }

  private decodeReal(offset: number, lowNibble: number): number {
    const payloadOffset = offset + 1;
    let value: number;
    if (lowNibble === 2) {
      if (payloadOffset + 4 > this.dataEnd) {
        this.malformed('Truncated binary plist float32.');
      }
      value = this.view.getFloat32(payloadOffset, false);
    } else if (lowNibble === 3) {
      if (payloadOffset + 8 > this.dataEnd) {
        this.malformed('Truncated binary plist float64.');
      }
      value = this.view.getFloat64(payloadOffset, false);
    } else {
      this.malformed(`Unsupported binary plist real width (2^${lowNibble} bytes).`);
    }
    if (!Number.isFinite(value)) {
      this.malformed(`Non-finite real value (${value}) in binary plist.`);
    }
    return value;
  }

  private decodeDate(offset: number, lowNibble: number): string {
    if (lowNibble !== 3) {
      this.malformed(`Unsupported binary plist date width (0x3${lowNibble.toString(16)}).`);
    }
    const payloadOffset = offset + 1;
    if (payloadOffset + 8 > this.dataEnd) {
      this.malformed('Truncated binary plist date.');
    }
    const cfSeconds = this.view.getFloat64(payloadOffset, false);
    if (!Number.isFinite(cfSeconds)) {
      this.malformed(`Non-finite date value (${cfSeconds}) in binary plist.`);
    }
    const unixMs = Math.round((cfSeconds + APPLE_CF_EPOCH_OFFSET_SECONDS) * 1000);
    const dt = new Date(unixMs);
    if (Number.isNaN(dt.getTime())) {
      this.malformed(`Out-of-range date value (${cfSeconds}) in binary plist.`);
    }
    return dt.toISOString().replace(/\.000Z$/, 'Z');
  }

  private decodeData(offset: number, lowNibble: number): string {
    const { count, nextOffset } = this.readCount(offset, lowNibble);
    if (count > this.bytes.byteLength || nextOffset + count > this.dataEnd) {
      this.malformed('Truncated binary plist data object.');
    }
    const slice = this.bytes.subarray(nextOffset, nextOffset + count);
    return Buffer.from(slice.buffer, slice.byteOffset, slice.byteLength).toString('base64');
  }

  private decodeAsciiString(offset: number, lowNibble: number): string {
    const { count, nextOffset } = this.readCount(offset, lowNibble);
    if (nextOffset + count > this.dataEnd) {
      this.malformed('Truncated binary plist ASCII string.');
    }
    let out = '';
    for (let i = 0; i < count; i += 1) {
      const b = this.bytes[nextOffset + i]!;
      if (b > 0x7f) {
        this.malformed(`Non-ASCII byte (0x${b.toString(16).padStart(2, '0')}) inside binary plist ASCII string.`);
      }
      out += String.fromCharCode(b);
    }
    return out;
  }

  private decodeUtf16BeString(offset: number, lowNibble: number): string {
    const { count, nextOffset } = this.readCount(offset, lowNibble);
    const maxCodeUnits = Math.floor((this.dataEnd - nextOffset) / 2);
    if (count > maxCodeUnits) {
      this.malformed('Truncated binary plist UTF-16BE string.');
    }
    const slice = this.bytes.subarray(nextOffset, nextOffset + count * 2);
    try {
      return utf16beDecoder.decode(slice);
    } catch {
      this.malformed('Invalid UTF-16BE string in binary plist.');
    }
  }

  private decodeUtf8String(offset: number, lowNibble: number): string {
    const { count, nextOffset } = this.readCount(offset, lowNibble);
    if (nextOffset + count > this.dataEnd) {
      this.malformed('Truncated binary plist UTF-8 string.');
    }
    const slice = this.bytes.subarray(nextOffset, nextOffset + count);
    try {
      return utf8Decoder.decode(slice);
    } catch {
      this.malformed('Invalid UTF-8 string in binary plist.');
    }
  }

  private decodeArray(offset: number, lowNibble: number, depth: number): unknown[] {
    const { count, nextOffset } = this.readCount(offset, lowNibble);
    if (count > MAX_PLIST_OBJECTS) {
      this.malformed(`Binary plist array length (${count}) exceeds limit (${MAX_PLIST_OBJECTS}).`);
    }
    const maxItems = Math.floor((this.dataEnd - nextOffset) / this.objectRefSize);
    if (count > maxItems) {
      this.malformed('Truncated binary plist array.');
    }
    const items: unknown[] = [];
    for (let i = 0; i < count; i += 1) {
      const elemRef = this.readObjectRef(nextOffset + i * this.objectRefSize);
      items.push(this.decodeObject(elemRef, depth + 1));
    }
    return items;
  }

  private decodeDict(offset: number, lowNibble: number, depth: number): Record<string, unknown> {
    const { count, nextOffset } = this.readCount(offset, lowNibble);
    if (count > MAX_PLIST_OBJECTS) {
      this.malformed(`Binary plist dictionary size (${count}) exceeds limit (${MAX_PLIST_OBJECTS}).`);
    }
    const maxEntries = Math.floor((this.dataEnd - nextOffset) / (2 * this.objectRefSize));
    if (count > maxEntries) {
      this.malformed('Truncated binary plist dictionary.');
    }

    const out: Record<string, unknown> = {};
    const seenKeys = new Set<string>();
    const valuesStart = nextOffset + count * this.objectRefSize;

    for (let i = 0; i < count; i += 1) {
      const keyRef = this.readObjectRef(nextOffset + i * this.objectRefSize);
      const valRef = this.readObjectRef(valuesStart + i * this.objectRefSize);
      const rawKey = this.decodeObject(keyRef, depth + 1);
      if (typeof rawKey !== 'string') {
        this.malformed('Binary plist dictionary key must be a string.');
      }
      if (FORBIDDEN_PLIST_KEYS.has(rawKey)) {
        this.malformed(`Forbidden dictionary key "${rawKey}".`);
      }
      if (seenKeys.has(rawKey)) {
        this.malformed(`Duplicate dictionary key "${rawKey}".`);
      }
      seenKeys.add(rawKey);
      out[rawKey] = this.decodeObject(valRef, depth + 1);
    }
    return out;
  }

  private decodeObject(objRef: number, depth: number): unknown {
    if (depth > MAX_PLIST_NESTING_DEPTH) {
      this.malformed(`Plist nesting depth exceeded limit (${MAX_PLIST_NESTING_DEPTH}).`);
    }
    if (this.visiting.has(objRef)) {
      this.malformed(`Cyclic object reference detected at object index ${objRef}.`);
    }
    this.decodedNodes += 1;
    if (this.decodedNodes > MAX_DECODED_NODES) {
      this.malformed(`Binary plist decoded node count exceeded limit (${MAX_DECODED_NODES}).`);
    }

    const offset = this.objectOffsets[objRef];
    if (offset === undefined || offset < HEADER_BYTES || offset >= this.dataEnd) {
      this.malformed(`Binary plist object ${objRef} offset is out of bounds.`);
    }

    this.visiting.add(objRef);
    try {
      const marker = this.bytes[offset]!;
      const highNibble = marker & 0xf0;
      const lowNibble = marker & 0x0f;

      switch (highNibble) {
        case 0x00:
          if (marker === 0x00) return null;
          if (marker === 0x08) return false;
          if (marker === 0x09) return true;
          this.malformed(`Unsupported binary plist singleton marker 0x${marker.toString(16).padStart(2, '0')}.`);
        case 0x10:
          return this.decodeInteger(offset, lowNibble);
        case 0x20:
          return this.decodeReal(offset, lowNibble);
        case 0x30:
          return this.decodeDate(offset, lowNibble);
        case 0x40:
          return this.decodeData(offset, lowNibble);
        case 0x50:
          return this.decodeAsciiString(offset, lowNibble);
        case 0x60:
          return this.decodeUtf16BeString(offset, lowNibble);
        case 0x70:
          return this.decodeUtf8String(offset, lowNibble);
        case 0x80:
          this.malformed('Unsupported binary plist marker: UID.');
        case 0xa0:
          return this.decodeArray(offset, lowNibble, depth);
        case 0xc0:
          this.malformed('Unsupported binary plist marker: set.');
        case 0xd0:
          return this.decodeDict(offset, lowNibble, depth);
        default:
          this.malformed(`Unsupported binary plist marker 0x${marker.toString(16).padStart(2, '0')}.`);
      }
    } finally {
      this.visiting.delete(objRef);
    }
  }
}

/** Strictly parse an Apple binary property list (`bplist00`) in pure TypeScript. */
export function parseBinaryPlist(bytes: Uint8Array, sourcePath?: string, maxBytes: number = MAX_PLIST_BYTES): unknown {
  return new BinaryPlistParser(bytes, sourcePath, maxBytes).parse();
}
