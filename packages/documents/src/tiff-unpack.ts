/** Undoes the compressions of a TIFF that are about its bits and bytes, whatever those mean. */
import { inflateRawSync, zstdDecompressSync } from 'node:zlib';
import { jbigLines } from './jbig.ts';
import { unxz } from './lzma.ts';
import { UnreadablePicture } from './pixels.ts';
import {
  BITS,
  COLOURS,
  COMPRESSION,
  FAX_OPTIONS,
  FILL_ORDER,
  first,
  HEIGHT,
  ROWS_PER_STRIP,
  SAMPLES,
  STRIP_SIZES,
  STRIPS,
  tag,
  WIDTH,
  type Page,
  type Part,
} from './tiff-entries.ts';
import type { JpegDecoder } from './tiff-jpegs.ts';

/** What the library is told about a part of a page. It adds the unpacked `data`. */
interface Tags {
  [tag: string]: string[] | number[] | number | Uint8Array | undefined;
  data?: Uint8Array;
}

type FaxCodes = Readonly<Record<string, number | undefined>>;

export interface Utif {
  decodeImage(file: ArrayBuffer, page: Tags): void;
  readonly JpegDecoder: JpegDecoder;
  /** How long a white and a black piece of a line are, by the bits of their code. */
  readonly decode: { readonly _lens: readonly [FaxCodes, FaxCodes] };
}

export const PLAIN = 1;
/** The last one begins each line at an even byte. */
const FAX_BY_PAIRS = 32_771;
const FAX: ReadonlySet<number> = new Set([2, 3, 4, FAX_BY_PAIRS]);
const NEXT = 32_766;
const THUNDERSCAN = 32_809;
/** The first is that of a fax. */
const JBIG: ReadonlySet<number> = new Set([9, 34_661]);
const LZW = 5;
const LZMA = 34_925;
const ZSTANDARD: ReadonlySet<number> = new Set([50_000, 34_926]);
const DEFLATE: ReadonlySet<number> = new Set([8, 32_946]);
/** Only with these can a number be the difference to the one before it. */
export const PREDICTABLE: ReadonlySet<number> = new Set([LZW, LZMA, ...DEFLATE, ...ZSTANDARD]);
export const OF_BYTES: ReadonlySet<number> = new Set([PLAIN, 32_773, NEXT, THUNDERSCAN, ...FAX, ...JBIG, ...PREDICTABLE]);

const REVERSED = Uint8Array.from({ length: 256 }, (_, byte) => {
  let reversed = 0;
  for (let bit = 0; bit < 8; bit += 1) if ((byte & (1 << bit)) !== 0) reversed |= 0x80 >> bit;
  return reversed;
});

const damaged = (): UnreadablePicture => new UnreadablePicture('It is damaged.');

/** Lines of black and white, each by the lengths of its pieces. They begin with white, at an even byte. */
function faxByPairs(codes: Utif['decode']['_lens'], bytes: Uint8Array, columns: number, lines: number): Uint8Array {
  const lineSize = Math.ceil(columns / 8);
  const out = new Uint8Array(lineSize * lines);
  let at = 0;
  for (let y = 0; y < lines && at < bytes.length * 8; y += 1) {
    let length: number | undefined;
    // From 64 on the rest of the length has a code of its own, also when there is none.
    for (let x = 0, colour: 0 | 1 = 0; x < columns || (length ?? 0) >= 64;) {
      length = undefined;
      for (let code = ''; length === undefined;) {
        if (code.length > 13 || at >= bytes.length * 8) throw damaged();
        code += (bytes[at >> 3]! >> (7 - (at & 7))) & 1;
        at += 1;
        length = codes[colour][code];
      }
      const end = Math.min(columns, x + length);
      if (colour === 1) for (; x < end; x += 1) out[y * lineSize + (x >> 3)]! |= 0x80 >> (x & 7);
      x = end;
      if (length < 64) colour = colour === 0 ? 1 : 0;
    }
    at = Math.ceil(at / 16) * 16;
  }
  return out;
}

/** Four grays, by the lengths of their pieces, as the computers of NeXT wrote them. */
function nextLines(bytes: Uint8Array, lineSize: number, lines: number): Uint8Array {
  const out = new Uint8Array(lineSize * lines).fill(0xff);
  let at = 0;
  const byte = (): number => {
    const one = bytes[at];
    if (one === undefined) throw damaged();
    at += 1;
    return one;
  };
  for (let y = 0; y < lines && at < bytes.length; y += 1) {
    const line = out.subarray(y * lineSize, (y + 1) * lineSize);
    const kind = byte();
    if (kind === 0 || kind === 0x40) {
      const from = kind === 0 ? 0 : byte() << 8 | byte();
      const size = kind === 0 ? lineSize : byte() << 8 | byte();
      if (from + size > lineSize || at + size > bytes.length) throw damaged();
      line.set(bytes.subarray(at, at + size), from);
      at += size;
      continue;
    }
    for (let x = 0, piece = kind; ;) {
      for (const end = Math.min(x + (piece & 63), lineSize * 4); x < end; x += 1) {
        const shift = 6 - (x & 3) * 2;
        line[x >> 2] = (line[x >> 2]! & ~(3 << shift)) | (piece >> 6) << shift;
      }
      if (x >= lineSize * 4) break;
      piece = byte();
    }
  }
  return out;
}

const SMALL_STEPS = [0, 1, 0, -1] as const;
const STEPS = [0, 1, 2, 3, 0, -3, -2, -1] as const;

/** Sixteen grays, each as the step from the one before it, as the scanner of that name wrote them. */
function thunderLines(bytes: Uint8Array, columns: number, lines: number): Uint8Array {
  const lineSize = Math.ceil(columns / 2);
  const out = new Uint8Array(lineSize * lines);
  let at = 0;
  for (let y = 0; y < lines && at < bytes.length; y += 1) {
    let x = 0;
    let gray = 0;
    const put = (next: number): void => {
      gray = next & 15;
      if (x < columns) out[y * lineSize + (x >> 1)]! |= gray << ((x & 1) === 0 ? 4 : 0);
      x += 1;
    };
    while (x < columns) {
      const byte = bytes[at];
      if (byte === undefined) throw damaged();
      at += 1;
      const kind = byte >> 6;
      if (kind === 0) for (let count = byte & 63; count > 0; count -= 1) put(gray);
      if (kind === 1) for (const step of [(byte >> 4) & 3, (byte >> 2) & 3, byte & 3]) if (step !== 2) put(gray + SMALL_STEPS[step]!);
      if (kind === 2) for (const step of [(byte >> 3) & 7, byte & 7]) if (step !== 4) put(gray + STEPS[step]!);
      if (kind === 3) put(byte);
    }
  }
  return out;
}

export interface Packed {
  readonly part: Part;
  readonly bitsInLine: number;
  readonly lines: number;
  /** How many bytes of it the page can't do without. */
  readonly needed: number;
}

/** Undoes the compression of the parts of a page. */
export function unpackerOf(utif: Utif, file: Uint8Array<ArrayBuffer>, page: Page, compression: number): (packed: Packed) => Uint8Array {
  const isReversed = first(page, FILL_ORDER, 1) === 2 && !FAX.has(compression) && !JBIG.has(compression);
  const reverse = (bytes: Uint8Array): void => bytes.forEach((byte, i) => { bytes[i] = REVERSED[byte]!; });
  return ({ part: { start, size, isCut }, bitsInLine, lines, needed }) => {
    // How long a part is that is not compressed is known without what the file says.
    const taken = compression === PLAIN ? needed : size;
    if (compression === PLAIN ? start + needed > file.length : isCut) throw damaged();
    const packed = file.subarray(start, start + taken);
    if (isReversed) reverse(packed);
    const length = Math.ceil(bitsInLine / 8) * lines;
    /** Fills up what is not needed. */
    const whole = (all: Uint8Array): Uint8Array => {
      if (all.length < needed) throw damaged();
      // Numbers of several bytes are read where they stand, so they have to begin at a round place.
      if (all.length >= length && all.byteOffset % 8 === 0) return new Uint8Array(all.buffer, all.byteOffset, length);
      const data = new Uint8Array(length);
      data.set(all.subarray(0, length));
      return data;
    };
    // A part can hold more than belongs to the page.
    if (ZSTANDARD.has(compression)) return whole(zstdDecompressSync(packed, { maxOutputLength: length * 2 }));
    if (DEFLATE.has(compression)) return whole(inflateRawSync(packed.subarray(2), { maxOutputLength: length * 2 }));
    if (compression === LZMA) return whole(unxz(packed, length));
    if (JBIG.has(compression)) {
      const bytes = packed.slice();
      // The number of planes stands third: the bits of a byte are turned round when it can't be.
      if (bytes[2] === 0x80) reverse(bytes);
      return whole(jbigLines(bytes, bitsInLine, lines));
    }
    if (compression === FAX_BY_PAIRS) {
      const bytes = packed.slice();
      if (first(page, FILL_ORDER, 1) === 2) reverse(bytes);
      return whole(faxByPairs(utif.decode._lens, bytes, bitsInLine, lines));
    }
    if (compression === NEXT) return whole(nextLines(packed, Math.ceil(bitsInLine / 8), lines));
    if (compression === THUNDERSCAN) return whole(thunderLines(packed, bitsInLine >> 2, lines));
    const options = tag(page, FAX_OPTIONS);
    const given: Tags = {
      [`t${WIDTH}`]: [bitsInLine],
      [`t${HEIGHT}`]: [lines],
      // What the bits mean is worked out by the one who asks.
      [`t${BITS}`]: [1],
      [`t${SAMPLES}`]: [1],
      [`t${COMPRESSION}`]: [compression],
      // Black is 0.
      [`t${COLOURS}`]: [1],
      [`t${FILL_ORDER}`]: [first(page, FILL_ORDER, 1)],
      [`t${ROWS_PER_STRIP}`]: [lines],
      [`t${STRIPS}`]: [start],
      [`t${STRIP_SIZES}`]: [taken],
      ...(options ? { [`t${FAX_OPTIONS}`]: [...options] } : {}),
    };
    utif.decodeImage(file.buffer, given);
    // Set only for a part that was read.
    if (!given.data) throw damaged();
    return given.data;
  };
}
