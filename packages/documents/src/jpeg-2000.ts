/** Reads a JPEG 2000: the colours of its pixels as they were stored, with whichever of them has fewer numbers made as large as the others. */
import { BlockReader, IS_FAST, type BandKind } from './jpeg-2000-blocks.ts';
import { whatJpeg2000Says } from './jpeg-2000-heads.ts';
import { coloursOfTile, type TileColour } from './jpeg-2000-tiles.ts';
import { heightOf, undoWaves, widthOf } from './jpeg-2000-waves.ts';
import { checkSize, ofUnknownKind, UnreadablePicture } from './pixels.ts';

export interface Jpeg2000Samples {
  readonly width: number;
  readonly height: number;
  readonly perPixel: number;
  readonly bits: number;
  readonly numbers: Uint8Array | Uint16Array | Uint32Array;
  /** Whether some colours have fewer numbers than others, as it is done with the two differences to the brightness. */
  readonly isShared: boolean;
  /** Whether the first three were stored as brightness and two differences to it. Here they are colours again. */
  readonly wasMixed: boolean;
  readonly comments: readonly string[];
}

/** Whether nothing was lost when it was made. */
export const isJpeg2000Exact = (file: Uint8Array): boolean => whatJpeg2000Says(file).tiles[0]?.colours[0]?.making.isExact ?? false;

type Numbers = Int32Array | Float32Array;

/** The numbers of a colour in a tile, before they are mixed with others. */
function numbersOfColour({ area, copies, bands, isExact, style, shift }: TileColour): Numbers {
  const inLine = widthOf(area);
  const size = Math.max(0, inLine * heightOf(area));
  const numbers = isExact ? new Int32Array(size) : new Float32Array(size);
  if (size === 0) return numbers;
  if ((style & IS_FAST) !== 0) throw ofUnknownKind('compressed with the JPEG 2000 made for speed (HTJ2K)');
  const readers = new Map<BandKind, BlockReader>();
  // What was raised lies above everything else. The last bit is for the half of what was cut off.
  const raised = shift > 0 ? 2 ** (shift + 1) : Infinity;
  for (const { kind, bits, step, blocks } of bands) {
    const reader = readers.get(kind) ?? new BlockReader(kind, style);
    readers.set(kind, reader);
    for (const { at, width, height, segments, missing = 0 } of blocks) {
      if (segments.length === 0) continue;
      reader.read({ width, height, segments, bits: bits - missing });
      const { sizes } = reader;
      for (let y = 0, i = 0; y < height; y += 1) {
        for (let x = 0, to = at + y * inLine; x < width; x += 1, i += 1, to += 1) {
          const read = sizes[i]!;
          if (read === 0) continue;
          const twice = read >= raised ? read >> shift : read;
          const number = isExact ? twice >> 1 : twice * 0.5 * step;
          numbers[to] = reader.isNegative(x, y) ? -number : number;
        }
      }
    }
  }
  undoWaves(numbers, inLine, copies, isExact);
  return numbers;
}

/** Makes three colours of brightness and two differences to it. */
function unmix([first, second, third]: readonly Numbers[], isExact: boolean): void {
  if (!first || !second || !third || first.length !== second.length || first.length !== third.length) throw new UnreadablePicture('It is damaged.');
  for (let i = 0; i < first.length; i += 1) {
    const [light, blue, red] = [first[i]!, second[i]!, third[i]!];
    if (isExact) {
      const green = light - ((blue + red) >> 2);
      first[i] = red + green;
      second[i] = green;
      third[i] = blue + green;
    } else {
      first[i] = light + 1.402 * red;
      second[i] = light - 0.344136 * blue - 0.714136 * red;
      third[i] = light + 1.772 * blue;
    }
  }
}

export function readJpeg2000(file: Uint8Array): Jpeg2000Samples {
  const { frame, tiles, tileCount, comments } = whatJpeg2000Says(file);
  const { left, top, right, bottom, tileWidth, tileHeight, colours } = frame;
  // One pixel is as large as a number of the colour that has the most of them.
  const [across, down] = [Math.min(...colours.map((colour) => colour.across)), Math.min(...colours.map((colour) => colour.down))];
  const [firstColumn, firstLine] = [Math.ceil(left / across), Math.ceil(top / down)];
  const width = Math.ceil(right / across) - firstColumn;
  const height = Math.ceil(bottom / down) - firstLine;
  const perPixel = colours.length;
  const bits = Math.max(...colours.map((colour) => colour.bits));
  if (bits > 32) throw new UnreadablePicture('It is damaged.');
  const inNumber = bits <= 8 ? 1 : bits <= 16 ? 2 : 4;
  checkSize(width, height, width * height * perPixel * inNumber + Math.min(width, tileWidth) * Math.min(height, tileHeight) * perPixel * 4);
  if (tiles.length < tileCount || tiles.some(({ nth }) => nth >= tileCount)) throw new UnreadablePicture('It is damaged.');
  const count = width * height * perPixel;
  const numbers = bits <= 8 ? new Uint8Array(count) : bits <= 16 ? new Uint16Array(count) : new Uint32Array(count);
  for (const said of tiles) {
    const read = coloursOfTile(frame, said);
    const made = read.map(numbersOfColour);
    if (said.making.isMixed) unmix(made, read[0]?.isExact ?? true);
    read.forEach(({ area }, place) => {
      const colour = colours[place]!;
      const own = made[place]!;
      const inLine = widthOf(area);
      if (own.length === 0) return;
      const most = 2 ** colour.bits - 1;
      const middle = 2 ** (colour.bits - 1);
      const share = (2 ** bits - 1) / most;
      // A colour can have fewer numbers than there are pixels. The numbers of a tile are for those that begin in it.
      const [stepAcross, stepDown] = [colour.across / across, colour.down / down];
      const columns = [Math.ceil(area.left * stepAcross), Math.min(firstColumn + width, Math.ceil(area.right * stepAcross))] as const;
      const lines = [Math.ceil(area.top * stepDown), Math.min(firstLine + height, Math.ceil(area.bottom * stepDown))] as const;
      // Where a tile begins between two of them, the first pixels go by the nearest one.
      const [fromColumn, fromLine] = [columns[0] - firstColumn < stepAcross ? firstColumn : columns[0], lines[0] - firstLine < stepDown ? firstLine : lines[0]];
      for (let line = fromLine; line < lines[1]; line += 1) {
        const from = Math.max(0, Math.floor(line / stepDown) - area.top) * inLine;
        let to = ((line - firstLine) * width + fromColumn - firstColumn) * perPixel + place;
        for (let column = fromColumn; column < columns[1]; column += 1, to += perPixel) {
          const number = Math.round(own[from + (stepAcross === 1 ? column - area.left : Math.max(0, Math.floor(column / stepAcross) - area.left))]!);
          const stored = colour.isSigned ? Math.max(-middle, Math.min(middle - 1, number)) & most : Math.max(0, Math.min(most, number + middle));
          numbers[to] = share === 1 ? stored : Math.round(stored * share);
        }
      }
    });
  }
  return {
    width, height, perPixel, bits, numbers, comments,
    isShared: colours.some((colour) => colour.across !== across || colour.down !== down), wasMixed: tiles[0]?.making.isMixed ?? false,
  };
}
