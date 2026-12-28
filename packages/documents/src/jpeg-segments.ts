/** Takes a JPEG apart into its segments. Each begins with a marker, which says of what kind it is. */
import type { JpegFrame } from './jpeg-planes.ts';
import { UnreadablePicture } from './pixels.ts';

export const START = 0xd8;
export const END = 0xd9;
export const QUANTIZATION = 0xdb;
export const HUFFMAN = 0xc4;
/** What counts as small and as large in arithmetic coding. */
export const BOUNDS = 0xcc;
export const RESTART_INTERVAL = 0xdd;
export const FRAME = 0xc0;
export const EXACT_FRAME = 0xc3;
/** Begins a picture that is stored in several sizes, each as the difference to the smaller one before it. */
export const SIZES = 0xde;
/** Doubles what is there before the next difference. */
export const GROW = 0xdf;
/** Begins the pixels. */
export const SCAN = 0xda;
export const COMMENT = 0xfe;
export const ADOBE = 0xee;

/** Each of these begins the frame of another kind. The others have rounded numbers, are in codes, or are no difference. */
const EXACT: ReadonlySet<number> = new Set([EXACT_FRAME, 0xc7, 0xcb, 0xcf]);
const ARITHMETIC: ReadonlySet<number> = new Set([0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);
const DIFFERENCES: ReadonlySet<number> = new Set([0xc5, 0xc6, 0xc7, 0xcd, 0xce, 0xcf]);

export interface Segment {
  readonly marker: number;
  /** With its marker, and for a scan without what comes after its head. */
  readonly bytes: Uint8Array;
  /** Where what comes after it begins. */
  readonly end: number;
}

export const isFrame = ({ marker }: Segment): boolean => marker >= 0xc0 && marker <= 0xcf && ![HUFFMAN, 0xc8, BOUNDS].includes(marker);
export const isExact = ({ marker }: Segment): boolean => EXACT.has(marker);
export const isArithmetic = ({ marker }: Segment): boolean => ARITHMETIC.has(marker);

export interface Jpeg {
  readonly segments: readonly Segment[];
  /** Where it ends, without the marker for that. */
  readonly end: number;
}

/** Takes a JPEG, or the pieces of one, apart. It can go on after the end. */
export function jpegIn(bytes: Uint8Array): Jpeg {
  const segments: Segment[] = [];
  let at = 0;
  while (at + 1 < bytes.length && bytes[at] === 0xff) {
    const marker = bytes[at + 1]!;
    if (marker === 0xff) {
      at += 1;
    } else if (marker === START) {
      at += 2;
    } else if (marker === 0 || marker === END) {
      break;
    } else {
      const end = at + 2 + ((bytes[at + 2] ?? 0) << 8 | (bytes[at + 3] ?? 0));
      segments.push({ marker, bytes: bytes.subarray(at, end), end });
      at = Math.min(end, bytes.length);
      if (marker !== SCAN) continue;
      // The pixels go on until a marker that is not one of theirs.
      for (at = bytes.indexOf(0xff, at); at !== -1; at = bytes.indexOf(0xff, at + 1)) {
        const next = bytes[at + 1] ?? 0;
        if (next !== 0 && (next < 0xd0 || next > 0xd7)) break;
      }
      if (at === -1) at = bytes.length;
    }
  }
  return { segments, end: at };
}

export const segmentOf = (marker: number, content: readonly number[]): Uint8Array =>
  Uint8Array.from([0xff, marker, (content.length + 2) >> 8, (content.length + 2) & 0xff, ...content]);

/** The tables of codes a piece has: for each how many codes there are of each length, and what they stand for. */
export function codesIn({ marker, bytes }: Segment): readonly { readonly id: number; readonly lengths: Uint8Array; readonly values: Uint8Array }[] {
  if (marker !== HUFFMAN) return [];
  const tables = [];
  for (let at = 4; at + 17 <= bytes.length;) {
    const lengths = bytes.subarray(at + 1, at + 17);
    const end = at + 17 + lengths.reduce((sum, count) => sum + count, 0);
    tables.push({ id: bytes[at]!, lengths, values: bytes.subarray(at + 17, end) });
    at = end;
  }
  return tables;
}

/** What a frame says. The segment for a picture in several sizes says it in the same way. */
export function frameIn(segment: Segment): JpegFrame {
  const { bytes } = segment;
  const count = bytes[9] ?? 0;
  if (count === 0 || bytes.length < 10 + count * 3) throw new UnreadablePicture('It is damaged.');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  return {
    bits: view.getUint8(4),
    height: view.getUint16(5),
    width: view.getUint16(7),
    colours: Array.from({ length: count }, (_, i) => {
      const [id = 0, shares = 0, table = 0] = bytes.subarray(10 + i * 3);
      return { id, across: shares >> 4, down: shares & 15, table };
    }),
    isArithmetic: isArithmetic(segment),
    isDifference: DIFFERENCES.has(segment.marker),
  };
}
