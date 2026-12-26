/** Reads BMP files and icons, in all the ways Windows has written them. */
import { checkSize, KeptPixels, ofUnknownKind, type Pixels } from './pixels.ts';

const BITFIELDS = 3;
const ALPHA_BITFIELDS = 6;

/** The colour of a pixel out of a value that holds all of them. */
function part(value: number, mask: number): number {
  if (mask === 0) return 0;
  const lowest = mask & -mask;
  return Math.round((((value & mask) >>> 0) / (lowest >>> 0) / ((mask >>> 0) / (lowest >>> 0))) * 255);
}

/** The numbers of the colours of a picture that has runs of them, in the order of the file. */
function unpacked(data: Uint8Array, start: number, width: number, height: number, bits: number): Uint8Array {
  const out = new Uint8Array(width * height);
  let x = 0;
  let y = 0;
  const put = (byte: number, i: number): void => {
    if (x < width && y < height) out[y * width + x] = bits === 8 ? byte : (i & 1) === 0 ? byte >> 4 : byte & 15;
    x += 1;
  };
  for (let at = start; at + 1 < data.length;) {
    const count = data[at]!;
    const value = data[at + 1]!;
    at += 2;
    if (count > 0) {
      for (let i = 0; i < count; i += 1) put(value, i);
    } else if (value === 0) {
      x = 0;
      y += 1;
    } else if (value === 1) {
      break;
    } else if (value === 2) {
      x += data[at] ?? 0;
      y += data[at + 1] ?? 0;
      at += 2;
    } else {
      for (let i = 0; i < value; i += 1) put(data[at + (bits === 8 ? i : i >> 1)] ?? 0, i);
      const size = bits === 8 ? value : Math.ceil(value / 2);
      at += size + (size & 1);
    }
  }
  return out;
}

/** `data` begins with the head of the picture. Without `pixelsAt` it is of an icon, with a mask after the pixels. */
function pixelsOf(data: Uint8Array, maxSide: number, pixelsAt?: number): Pixels {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const isIcon = pixelsAt === undefined;
  const headSize = view.getUint32(0, true);
  const isFirstKind = headSize === 12;
  const width = isFirstKind ? view.getUint16(4, true) : view.getInt32(4, true);
  const lines = isFirstKind ? view.getUint16(6, true) : view.getInt32(8, true);
  // The height of an icon counts its mask too.
  const height = isIcon ? Math.floor(lines / 2) : Math.abs(lines);
  const bits = view.getUint16(isFirstKind ? 10 : 14, true);
  const packing = isFirstKind ? 0 : view.getUint32(16, true);
  const isPacked = (packing === 1 && bits === 8) || (packing === 2 && bits === 4);
  const hasMasks = (packing === BITFIELDS || packing === ALPHA_BITFIELDS) && (bits === 16 || bits === 32);
  if (![1, 2, 4, 8, 16, 24, 32].includes(bits) || (packing !== 0 && !isPacked && !hasMasks)) throw ofUnknownKind();
  checkSize(width, height, isPacked ? width * height : 0);
  if (width * height > data.length * 1024) throw new Error('It is damaged.');

  const [red, green, blue] = hasMasks
    ? [view.getUint32(40, true), view.getUint32(44, true), view.getUint32(48, true)] as const
    : bits === 16 ? [0x7c00, 0x3e0, 0x1f] as const : [0xff0000, 0xff00, 0xff] as const;
  const alpha = hasMasks && (headSize >= 56 || packing === ALPHA_BITFIELDS) ? view.getUint32(52, true) : isIcon && bits === 32 ? 0xff000000 : 0;
  const tableAt = headSize + (hasMasks && headSize === 40 ? (packing === ALPHA_BITFIELDS ? 16 : 12) : 0);
  const entry = isFirstKind ? 3 : 4;
  const colours = bits > 8 ? 0 : (isFirstKind ? 0 : view.getUint32(32, true)) || 1 << bits;
  const start = pixelsAt ?? tableAt + colours * entry;
  const line = Math.ceil((width * bits) / 32) * 4;
  const numbers = isPacked ? unpacked(data, start, width, height, bits) : undefined;
  const maskLine = Math.ceil(width / 32) * 4;
  const mask = isIcon ? start + line * height : undefined;

  const valueAt = (at: number): number =>
    (data[at] ?? 0) | ((data[at + 1] ?? 0) << 8) | (bits === 32 ? ((data[at + 2] ?? 0) << 16) | ((data[at + 3] ?? 0) << 24) : 0);
  const alphaAt = (at: number): number => (alpha === 0xff000000 ? data[at + 3] ?? 0 : part(valueAt(at), alpha));
  /** Some files have a place for how much of a pixel is seen, and say nothing there. */
  const saysAlpha = (): boolean => {
    for (let y = 0; y < height && alpha !== 0; y += 1) {
      for (let x = 0; x < width; x += 1) if (alphaAt(start + y * line + ((x * bits) >> 3)) !== 0) return true;
    }
    return false;
  };
  const hasAlpha = saysAlpha();

  const kept = new KeptPixels(width, height, { maxSide });
  for (let y = 0; y < height; y += 1) {
    const from = lines < 0 ? y : height - 1 - y;
    const rgba = kept.next(1);
    for (let x = 0, to = 0; x < width; x += 1, to += 4) {
      const at = start + from * line + ((x * bits) >> 3);
      if (bits <= 8) {
        const number = numbers ? numbers[from * width + x]! : ((data[at] ?? 0) >> (8 - bits - ((x * bits) & 7))) & ((1 << bits) - 1);
        const colour = tableAt + number * entry;
        rgba[to] = data[colour + 2] ?? 0;
        rgba[to + 1] = data[colour + 1] ?? 0;
        rgba[to + 2] = data[colour] ?? 0;
      } else if (bits === 24 || !hasMasks && bits === 32) {
        rgba[to] = data[at + 2] ?? 0;
        rgba[to + 1] = data[at + 1] ?? 0;
        rgba[to + 2] = data[at] ?? 0;
      } else {
        const value = valueAt(at);
        rgba[to] = part(value, red);
        rgba[to + 1] = part(value, green);
        rgba[to + 2] = part(value, blue);
      }
      const isHidden = mask !== undefined && (((data[mask + (height - 1 - y) * maskLine + (x >> 3)] ?? 0) >> (7 - (x & 7))) & 1) === 1;
      rgba[to + 3] = hasAlpha ? alphaAt(at) : isHidden ? 0 : 255;
    }
    kept.add(rgba);
  }
  return kept.pixels;
}

export function bmpPixels(bytes: Uint8Array, maxSide: number): Pixels {
  const pixelsAt = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(10, true);
  return pixelsOf(bytes.subarray(14), maxSide, pixelsAt - 14);
}

/** The largest picture of an icon file, which holds the same one in several sizes: the pixels, or a whole PNG. */
export function iconPicture(bytes: Uint8Array, maxSide: number): Pixels | { readonly png: Uint8Array } {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const entries = Array.from({ length: view.getUint16(4, true) }, (_, i) => {
    const at = 6 + i * 16;
    return { width: view.getUint8(at) || 256, size: view.getUint32(at + 8, true), offset: view.getUint32(at + 12, true) };
  });
  const { size, offset } = entries.reduce((a, b) => (b.width > a.width || (b.width === a.width && b.size > a.size) ? b : a));
  const data = bytes.subarray(offset, offset + size);
  return data[0] === 0x89 ? { png: data.slice() } : pixelsOf(data, maxSide);
}
