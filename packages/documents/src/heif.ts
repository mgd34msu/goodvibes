/** Reads the pixels of a HEIC. A large one is made of tiles, and these are read one row after the other. */
import type { Heif } from 'libheif-js/libheif-wasm/libheif.js';
import { latin1 } from './picture-types.ts';
import { KeptPixels, ofUnknownKind, UnreadablePicture, type Pixels } from './pixels.ts';

/** The numbers the library has for red, green and blue, and for these and the alpha side by side in one plane. */
const RGB = 1;
const RGBA_TOGETHER = 11;
const TOGETHER = 10;
/** What one picture takes in the library for each pixel: as it is stored, and as it is shown. */
const TILE_BYTES = 8;
/** The longest answer it writes takes less. */
const ANSWER_BYTES = 256;

/** Says that a HEIF holds H.264, H.266, a JPEG, JPEG 2000 or bare pixels: a phone writes H.265. */
const OTHER_HEIF = /infe.{8,10}(?:avc1|vvc1|jpeg|j2k1|unci)/s;

/** What the library made of a tile, or of the whole picture. */
interface Shown {
  readonly width: number;
  readonly height: number;
  /** A copy of some of its lines. */
  line(y: number, from: number, to: number): Uint8Array;
}

/** The main picture of a file. Each file gets a library of its own, so nothing is handed back but the tiles. */
export function heicPixels(heif: Heif, file: Uint8Array, maxSide: number): Pixels {
  const answer = heif._malloc(ANSWER_BYTES);
  // The memory of the library moves when it grows.
  const answered = (nth: number): number => new DataView(heif.HEAPU8.buffer).getUint32(answer + nth * 4, true);
  const problem = heif._malloc(ANSWER_BYTES);
  const hasFailed = (): boolean => new DataView(heif.HEAPU8.buffer).getUint32(problem, true) !== 0;
  const damaged = (): UnreadablePicture => (OTHER_HEIF.test(latin1(file, 0, 4_096)) ? ofUnknownKind() : new UnreadablePicture('It is damaged.'));

  const context = heif._heif_context_alloc();
  const bytes = heif._malloc(file.length);
  if (context === 0 || bytes === 0) throw damaged();
  heif.HEAPU8.set(file, bytes);
  heif._heif_context_read_from_memory_without_copy(problem, context, bytes, file.length, 0);
  if (hasFailed()) throw damaged();
  heif._heif_context_get_primary_image_handle(problem, context, answer);
  if (hasFailed()) throw new UnreadablePicture('There is no picture in it.');
  const handle = answered(0);

  /** Shows a tile, or the whole picture when it has none, and lets go of it afterwards. */
  const withShown = (tile: readonly [number, number] | undefined, use: (shown: Shown) => void): void => {
    if (tile) heif._heif_image_handle_decode_image_tile(problem, handle, answer, RGB, RGBA_TOGETHER, 0, ...tile);
    else heif._heif_decode_image(problem, handle, answer, RGB, RGBA_TOGETHER, 0);
    if (hasFailed()) throw damaged();
    const image = answered(0);
    const plane = heif._heif_image_get_plane_readonly(image, TOGETHER, answer);
    if (plane === 0) throw damaged();
    const lineSize = answered(0);
    use({
      width: heif._heif_image_get_width(image, TOGETHER),
      height: heif._heif_image_get_height(image, TOGETHER),
      line: (y, from, to) => heif.HEAPU8.subarray(plane + y * lineSize + from * 4, plane + y * lineSize + to * 4),
    });
    heif._heif_image_release(image);
  };

  const width = heif._heif_image_handle_get_width(handle);
  const height = heif._heif_image_handle_get_height(handle);
  heif._heif_image_handle_get_image_tiling(problem, handle, 1, answer);
  const [columns, rows, tileWidth, tileHeight] = hasFailed() ? [1, 1, width, height] : [answered(1), answered(2), answered(3), answered(4)];
  // What is too much of the tiles stands at the right and below, but in a turned picture it can come first. The library says
  // where it does, with a wrong number.
  const [aboveIt, besideIt] = hasFailed() ? [0, 0]
    : [answered(7) === 0 ? 0 : rows * tileHeight - height, answered(8) === 0 ? 0 : columns * tileWidth - width];
  const isWhole = columns * rows === 1;

  const kept = new KeptPixels(width, height, { maxSide, otherBytes: (isWhole ? width * height : tileWidth * tileHeight) * TILE_BYTES });
  for (let row = 0; row < rows; row += 1) {
    const top = Math.max(0, row * tileHeight - aboveIt);
    const end = Math.min(height, (row + 1) * tileHeight - aboveIt);
    if (end <= top) continue;
    const lines = kept.next(end - top);
    for (let column = 0; column < columns; column += 1) {
      const left = Math.max(0, column * tileWidth - besideIt);
      const right = Math.min(width, (column + 1) * tileWidth - besideIt);
      if (right <= left) continue;
      withShown(isWhole ? undefined : [column, row], (shown) => {
        // The first tiles of a turned picture hold what is beside it too, or leave it out.
        const x = shown.width > right - left ? left - (column * tileWidth - besideIt) : 0;
        const y = shown.height > end - top ? top - (row * tileHeight - aboveIt) : 0;
        if (shown.width < x + right - left || shown.height < y + end - top) throw damaged();
        for (let line = 0; line < end - top; line += 1) lines.set(shown.line(y + line, x, x + right - left), (line * width + left) * 4);
      });
    }
    kept.add(lines);
  }
  return kept.pixels;
}
