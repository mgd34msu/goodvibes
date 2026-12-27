/** Reads the kinds of JPEG other programs leave out: scan by scan, and of a picture that is stored in several sizes one after the other. */
import { codesOf } from './jpeg-bits.ts';
import { ExactJpeg } from './jpeg-exact.ts';
import { besideOneAnother, type JpegFrame, type JpegPlane } from './jpeg-planes.ts';
import { BOUNDS, codesIn, frameIn, GROW, isExact, isFrame, QUANTIZATION, RESTART_INTERVAL, SCAN, SIZES, type Segment } from './jpeg-segments.ts';
import { WaveJpeg } from './jpeg-waves.ts';
import { checkSize, UnreadablePicture } from './pixels.ts';

const damaged = (): UnreadablePicture => new UnreadablePicture('It is damaged.');

/** Twice as many numbers in a line, or lines: between two that are there stands their mean. */
function grown(plane: JpegPlane, isWider: boolean, isHigher: boolean): JpegPlane {
  const { id, columns, lines, inLine, numbers } = plane;
  if (!isWider && !isHigher) return plane;
  const width = isWider ? columns * 2 : columns;
  const height = isHigher ? lines * 2 : lines;
  const larger = new Int32Array(width * height);
  for (let line = 0; line < lines; line += 1) {
    const to = (isHigher ? line * 2 : line) * width;
    for (let x = 0; x < width; x += 1) {
      const column = isWider ? x >> 1 : x;
      const number = numbers[line * inLine + column]!;
      larger[to + x] = isWider && x % 2 === 1 ? (number + numbers[line * inLine + Math.min(columns - 1, column + 1)]!) >> 1 : number;
    }
  }
  for (let line = 1; isHigher && line < height; line += 2) {
    const below = line + 1 < height ? width : -width;
    for (let at = line * width; at < (line + 1) * width; at += 1) larger[at] = (larger[at - width]! + larger[at + below]!) >> 1;
  }
  return { id, columns: width, lines: height, inLine: width, numbers: larger };
}

/** A size, made of the one before and the difference to it. */
function sumOf(before: JpegPlane | undefined, { id, columns, lines, inLine, numbers }: JpegPlane, bits: number): JpegPlane {
  if (!before || before.columns < columns || before.lines < lines) throw damaged();
  const sums = new Int32Array(columns * lines);
  for (let y = 0; y < lines; y += 1) {
    for (let x = 0; x < columns; x += 1) {
      // They are counted with 16 bits. Of fewer some are left for those below zero.
      const sum = before.numbers[y * before.inLine + x]! + numbers[y * inLine + x]!;
      sums[y * columns + x] = bits === 16 ? sum & 0xffff : sum << 16 >> 16;
    }
  }
  return { id, columns, lines, inLine: columns, numbers: sums };
}

/** The numbers of all pixels, those of one pixel beside one another. `whole` is what the picture says of itself. */
export function numbersOfFrames(segments: readonly Segment[], bytes: Uint8Array, whole: JpegFrame): Uint8Array | Uint16Array {
  const quantization = new Map<number, Uint16Array>();
  const codes = new Map<number, Uint16Array>();
  const bounds = new Map<number, number>();
  let restartInterval = 0;
  const isInSizes = segments.some(({ marker }) => marker === SIZES);
  /** What there is of each colour, in the largest size so far. */
  const done = new Map<number, JpegPlane>();
  let frame: JpegFrame | undefined;
  let jpeg: WaveJpeg | ExactJpeg | undefined;
  let growth = 0;
  const finishFrame = (): void => {
    if (!frame || !jpeg) return;
    const { isDifference, bits } = frame;
    for (const plane of jpeg.planes()) {
      const before = done.get(plane.id);
      done.set(plane.id, isDifference ? sumOf(before && grown(before, growth >> 4 === 1, (growth & 15) === 1), plane, bits) : plane);
    }
    growth = 0;
  };

  for (const segment of segments) {
    const { marker, bytes: head, end } = segment;
    for (const { id, lengths, values } of codesIn(segment)) codes.set(id, codesOf(lengths, values));
    if (marker === RESTART_INTERVAL) {
      restartInterval = (head[4] ?? 0) << 8 | (head[5] ?? 0);
    } else if (marker === BOUNDS) {
      for (let at = 4; at + 1 < head.length; at += 2) bounds.set(head[at]!, head[at + 1]!);
    } else if (marker === QUANTIZATION) {
      for (let at = 4; at < head.length;) {
        const size = head[at]! >> 4 === 0 ? 1 : 2;
        const from = at + 1;
        quantization.set(head[at]! & 15, Uint16Array.from({ length: 64 }, (_, i) =>
          (size === 1 ? head[from + i] ?? 0 : (head[from + i * 2] ?? 0) << 8 | (head[from + i * 2 + 1] ?? 0))));
        at = from + 64 * size;
      }
    } else if (marker === GROW) {
      // It stands between two frames, and belongs to the later one.
      finishFrame();
      jpeg = undefined;
      growth = head[4] ?? 0;
    } else if (isFrame(segment)) {
      finishFrame();
      frame = frameIn(segment);
      const { width, height, colours } = frame;
      // The numbers it is made of, those of a plane, and the picture itself.
      checkSize(width, height, width * height * colours.length * (isInSizes ? 12 : frame.bits > 8 ? 4 : 3));
      jpeg = isExact(segment) ? new ExactJpeg(frame, isInSizes) : new WaveJpeg(frame);
    } else if (marker === SCAN) {
      if (!jpeg) throw damaged();
      jpeg.addScan(head, bytes, end, { quantization, codes, bounds, restartInterval });
    }
  }
  if (!jpeg) throw damaged();
  if (!isInSizes) return (jpeg instanceof ExactJpeg && jpeg.numbers) || besideOneAnother(jpeg.planes(), whole);
  finishFrame();
  return besideOneAnother(done.values(), whole);
}
