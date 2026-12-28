/** What the readers of pictures have in common. */
import { inflateSync } from 'node:zlib';
import { freeMemory } from '@goodvibes/sandbox/free-memory';

export interface Pixels {
  readonly width: number;
  readonly height: number;
  readonly rgba: Uint8Array;
}

/** What a pixel takes that is kept: a PNG is made of them, and read again, each with four bytes for one. */
const KEPT_BYTES = 14;
/** A picture with more pixels is made smaller while it is read. The file itself stays as it is. */
export const MOST_KEPT = 150_000_000;
/** With little memory it is made smaller too, but not than this. */
const LEAST_KEPT = 16_000_000;
/** What a pixel takes that `pixelsIn` reads: what `Bun.Image` makes of it, the PNG, its lines, and what is handed out. */
const PASSED_BYTES = 16;
/** `Bun.Image` refuses a picture with more pixels than it is told. What counts here is the free memory. */
export const ANY_SIZE = { maxPixels: Number.MAX_SAFE_INTEGER } as const;
/** For less it isn't worth asking how much is free. */
const SMALL_BYTES = 32_000_000;
/** Less of a line than this is only a fault of counting. */
const NOTHING = 1e-6;

/** Its message is what a person is told. Every other error means that the file is damaged. */
export class UnreadablePicture extends Error {}

/** There is too little free memory for it. */
export class TooLargePicture extends UnreadablePicture {}

/** `what` names the kind, so that it goes after "It is". */
export const ofUnknownKind = (what?: string): UnreadablePicture =>
  new UnreadablePicture(what === undefined ? "It is of a kind that can't be read here." : `It is ${what}, which can't be read here.`);

const gigabytes = (bytes: number): string => `${(Math.ceil(bytes / 1e8) / 10).toLocaleString('en-US')} GB`;

/** Fails when a picture has no pixels, or when there is less free memory than reading it takes. */
export function checkSize(width: number, height: number, neededBytes: number): void {
  if (!(width > 0 && height > 0)) throw new UnreadablePicture('It is damaged.');
  if (neededBytes < SMALL_BYTES || neededBytes <= freeMemory()) return;
  const [across, down] = [width.toLocaleString('en-US'), height.toLocaleString('en-US')];
  throw new TooLargePicture(`It is too large for the free memory of this computer: ${across} x ${down} pixels need about ${gigabytes(neededBytes)}.`);
}

/** How a picture is kept that is read from its first line to its last. */
export interface KeptSize {
  /** The most pixels a side needs to have. */
  readonly maxSide: number;
  /** What else is in memory while it is read. */
  readonly otherBytes?: number;
}

/** In which size a picture is kept. Fails when there is too little free memory for it. */
function sizeToKeep(width: number, height: number, { maxSide, otherBytes = 0 }: KeptSize): readonly [number, number] {
  const most = Math.min(MOST_KEPT, Math.max(LEAST_KEPT, (freeMemory() - otherBytes) / 2 / KEPT_BYTES));
  const isKept = width * height <= most;
  const share = isKept ? 1 : Math.min(Math.sqrt(most / (width * height)), maxSide / Math.max(width, height));
  const [keptWidth, keptHeight] = [Math.max(1, Math.round(width * share)), Math.max(1, Math.round(height * share))];
  checkSize(width, height, keptWidth * keptHeight * KEPT_BYTES + otherBytes);
  return [keptWidth, keptHeight];
}

/**
 * Takes a picture from its first line to its last. One that is too large to be kept as it is becomes smaller on the way:
 * each pixel that is kept is the mean of those that lie in its place.
 */
export class KeptPixels {
  readonly pixels: Pixels;
  /** How many pixels of a line, and how many lines, go into one that is kept. */
  private readonly across: number;
  private readonly down: number;
  private readonly isSmaller: boolean;
  /** For each pixel of the line that is being made: its three colours, each as strong as it is seen, and how much of it is seen. */
  private readonly sums: Float64Array;
  private readonly line: Float64Array;
  private room = new Uint8Array(0);
  private linesTaken = 0;
  private linesMade = 0;

  constructor(private readonly width: number, private readonly height: number, size: KeptSize) {
    const [keptWidth, keptHeight] = sizeToKeep(width, height, size);
    this.pixels = { width: keptWidth, height: keptHeight, rgba: new Uint8Array(keptWidth * keptHeight * 4) };
    this.across = width / keptWidth;
    this.down = height / keptHeight;
    this.isSmaller = keptWidth < width || keptHeight < height;
    this.sums = new Float64Array(this.isSmaller ? keptWidth * 4 : 0);
    this.line = new Float64Array(this.sums.length);
  }

  /** Where the next lines can be made, with four bytes for a pixel, all of them 0. They count once `add` gets them. */
  next(lines: number): Uint8Array {
    const size = this.width * 4;
    if (!this.isSmaller) return this.pixels.rgba.subarray(this.linesTaken * size, (this.linesTaken + lines) * size);
    if (this.room.length < lines * size) this.room = new Uint8Array(lines * size);
    return this.room.subarray(0, lines * size).fill(0);
  }

  /** Takes the next whole lines. */
  add(rgba: Uint8Array): void {
    const size = this.width * 4;
    if (this.isSmaller) {
      for (let from = 0; from < rgba.length; from += size) this.addLine(rgba, from);
      return;
    }
    if (rgba.buffer !== this.pixels.rgba.buffer) this.pixels.rgba.set(rgba, this.linesTaken * size);
    this.linesTaken += rgba.length / size;
  }

  private addLine(rgba: Uint8Array, from: number): void {
    this.makeNarrower(rgba, from);
    const line = this.linesTaken;
    this.linesTaken += 1;
    const isLast = this.linesTaken === this.height;
    const end = (this.linesMade + 1) * this.down;
    if (end - this.linesTaken > NOTHING && !isLast) return this.addToSums(1);
    this.addToSums(Math.min(1, end - line));
    this.finishLine();
    // The rest of it belongs to the next one.
    if (this.linesTaken - end > NOTHING && !isLast) this.addToSums(this.linesTaken - end);
  }

  /** Makes of a line one with as many pixels as are kept. */
  private makeNarrower(rgba: Uint8Array, from: number): void {
    const { line, across, width } = this;
    for (let to = 0, kept = 0; to < line.length; to += 4, kept += 1) {
      const start = kept * across;
      const end = Math.min(start + across, width);
      let red = 0;
      let green = 0;
      let blue = 0;
      let seen = 0;
      for (let x = Math.floor(start); x < end; x += 1) {
        const at = from + x * 4;
        const share = (Math.min(x + 1, end) - Math.max(x, start)) * rgba[at + 3]!;
        red += rgba[at]! * share;
        green += rgba[at + 1]! * share;
        blue += rgba[at + 2]! * share;
        seen += share;
      }
      line[to] = red;
      line[to + 1] = green;
      line[to + 2] = blue;
      line[to + 3] = seen;
    }
  }

  private addToSums(share: number): void {
    const { sums, line } = this;
    for (let i = 0; i < sums.length; i += 1) sums[i] = sums[i]! + line[i]! * share;
  }

  private finishLine(): void {
    const { sums, across, down, pixels: { width, rgba } } = this;
    const inOne = across * down;
    for (let i = 0, to = this.linesMade * width * 4; i < sums.length; i += 4, to += 4) {
      const seen = sums[i + 3]!;
      if (seen === 0) continue;
      const share = 1 / seen;
      // What is behind the point is dropped when it is stored.
      rgba[to] = sums[i]! * share + 0.5;
      rgba[to + 1] = sums[i + 1]! * share + 0.5;
      rgba[to + 2] = sums[i + 2]! * share + 0.5;
      rgba[to + 3] = seen / inOne + 0.5;
    }
    sums.fill(0);
    this.linesMade += 1;
  }
}

/** The same for a picture whose pixels are all there already. */
export function keptOf(all: Pixels, size: KeptSize): Pixels {
  const { width, height, rgba } = all;
  const [keptWidth, keptHeight] = sizeToKeep(width, height, size);
  if (keptWidth === width && keptHeight === height) return all;
  const kept = new KeptPixels(width, height, size);
  kept.add(rgba);
  return kept.pixels;
}

/** The pixels of a picture `Bun.Image` reads. It hands out no pixels, but writes a PNG, which holds them line by line. */
export async function pixelsIn(picture: Uint8Array): Promise<Pixels> {
  const image = new Bun.Image(picture, { ...ANY_SIZE, autoOrient: false });
  const said = await image.metadata();
  checkSize(said.width, said.height, said.width * said.height * PASSED_BYTES);
  const { width, height, perPixel, lines } = pngLines(await image.png({ compressionLevel: 0 }).buffer());
  const isColour = perPixel > 2;
  const hasAlpha = perPixel % 2 === 0;
  const rgba = new Uint8Array(width * height * 4);
  let to = 0;
  for (const line of lines) {
    for (let at = 0; at < line.length; at += perPixel, to += 4) {
      rgba[to] = line[at]!;
      rgba[to + 1] = line[isColour ? at + 1 : at]!;
      rgba[to + 2] = line[isColour ? at + 2 : at]!;
      rgba[to + 3] = hasAlpha ? line[at + perPixel - 1]! : 255;
    }
  }
  return { width, height, rgba };
}

export interface PngLines {
  readonly width: number;
  readonly height: number;
  /** One for gray and three for colours, and one more for how much is seen. */
  readonly perPixel: number;
  /** Those of a number, 8 or 16. */
  readonly bits: number;
  /** The bytes of its lines, from the first to the last. A number of 16 bits begins with the highest ones. */
  readonly lines: Iterable<Uint8Array>;
}

/** What is in a PNG that a program made for us: without a palette, and with its lines in their order. */
export function pngLines(png: Buffer): PngLines {
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  const bits = png[24]!;
  const perPixel = ((png[25]! & 2) !== 0 ? 3 : 1) + ((png[25]! & 4) !== 0 ? 1 : 0);
  const packed: Buffer[] = [];
  for (let at = 8; at + 8 <= png.length;) {
    const end = at + 8 + png.readUInt32BE(at);
    if (png.toString('latin1', at + 4, at + 8) === 'IDAT') packed.push(png.subarray(at + 8, end));
    at = end + 4;
  }
  const size = perPixel * (bits / 8);
  const lineSize = width * size;
  const all = inflateSync(Buffer.concat(packed), { maxOutputLength: (lineSize + 1) * height });
  const lines = function* (): Generator<Uint8Array> {
    let above: Uint8Array = new Uint8Array(lineSize);
    for (let from = 0; from < all.length; from += lineSize + 1) {
      const line = all.subarray(from + 1, from + 1 + lineSize);
      undoFilter(line, above, size, all[from]!);
      above = line;
      yield line;
    }
  };
  return { width, height, perPixel, bits, lines: lines() };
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
