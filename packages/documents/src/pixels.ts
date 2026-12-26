/** What the readers of pictures have in common. */
import { inflateSync } from 'node:zlib';

export interface Pixels {
  readonly width: number;
  readonly height: number;
  readonly rgba: Uint8Array;
}

/** While it is read, a pixel takes about ten bytes of memory. */
const MAX_PIXELS = 150_000_000;

/** Its message is what a person is told. Every other error means that the file is damaged. */
export class UnreadablePicture extends Error {}

/** `what` names the kind, so that it goes after "It is". */
export const ofUnknownKind = (what?: string): UnreadablePicture =>
  new UnreadablePicture(what === undefined ? "It is of a kind that can't be read here." : `It is ${what}, which can't be read here.`);

export function checkSize(width: number, height: number): void {
  if (!(width > 0 && height > 0)) throw new UnreadablePicture('It is damaged.');
  if (width * height > MAX_PIXELS) throw new UnreadablePicture(`It is too large: ${width} x ${height} pixels.`);
}

/** The pixels of a picture `Bun.Image` reads. It hands out no pixels, but writes a PNG, which holds them line by line. */
export async function pixelsIn(picture: Uint8Array): Promise<Pixels> {
  const image = new Bun.Image(picture, { autoOrient: false, maxPixels: MAX_PIXELS });
  const png = await image.png({ compressionLevel: 0 }).buffer();
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  const isColour = (png[25]! & 2) !== 0;
  const hasAlpha = (png[25]! & 4) !== 0;
  const size = (isColour ? 3 : 1) + (hasAlpha ? 1 : 0);
  const packed: Buffer[] = [];
  for (let at = 8; at + 8 <= png.length;) {
    const end = at + 8 + png.readUInt32BE(at);
    if (png.toString('latin1', at + 4, at + 8) === 'IDAT') packed.push(png.subarray(at + 8, end));
    at = end + 4;
  }
  const lineSize = width * size;
  const lines = inflateSync(Buffer.concat(packed), { maxOutputLength: (lineSize + 1) * height });
  const rgba = new Uint8Array(width * height * 4);
  let above: Uint8Array = new Uint8Array(lineSize);
  for (let y = 0; y < height; y += 1) {
    const from = y * (lineSize + 1);
    const line = lines.subarray(from + 1, from + 1 + lineSize);
    undoFilter(line, above, size, lines[from]!);
    above = line;
    for (let x = 0; x < width; x += 1) {
      const to = (y * width + x) * 4;
      const at = x * size;
      rgba[to] = line[at]!;
      rgba[to + 1] = line[isColour ? at + 1 : at]!;
      rgba[to + 2] = line[isColour ? at + 2 : at]!;
      rgba[to + 3] = hasAlpha ? line[at + size - 1]! : 255;
    }
  }
  return { width, height, rgba };
}

/** Adds to the bytes of a line what its neighbours let expect: the pixel before, the one above, both, or whichever of three is nearest. */
function undoFilter(line: Uint8Array, above: Uint8Array, size: number, filter: number): void {
  if (filter === 0) return;
  for (let i = 0; i < line.length; i += 1) {
    const left = i < size ? 0 : line[i - size]!;
    const up = above[i]!;
    const corner = i < size ? 0 : above[i - size]!;
    let expected = filter === 1 ? left : filter === 2 ? up : (left + up) >> 1;
    if (filter === 4) {
      const toLeft = Math.abs(up - corner);
      const toUp = Math.abs(left - corner);
      const toCorner = Math.abs(left + up - 2 * corner);
      expected = toLeft <= toUp && toLeft <= toCorner ? left : toUp <= toCorner ? up : corner;
    }
    line[i] = line[i]! + expected;
  }
}
