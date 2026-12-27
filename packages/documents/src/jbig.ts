/** Reads JBIG, a compression for scanned pages, also with several sizes of a page of which each builds on the smaller one. */
import { ArithmeticBits } from './arithmetic-bits.ts';
import { UnreadablePicture } from './pixels.ts';

const damaged = (): UnreadablePicture => new UnreadablePicture('It is damaged.');

const HEAD_SIZE = 20;
/** What the head says about the order of the pieces. */
const LARGEST_FIRST = 8;
/** What it says about how they are packed. */
const IS_FROM_TWO_LINES = 0x40;
const HAS_SAME_AS_SMALLER = 0x10;
const HAS_SAME_AS_ABOVE = 8;
const HAS_PREDICTIONS = 4;
const HAS_OWN_PREDICTIONS = 2;
const HAS_PREDICTIONS_OF_BEFORE = 1;

/** What stands between the pieces, each after a byte of 255. */
const NOTHING = 0;
const END_OF_PIECE = 2;
const END_AND_RESET = 3;
const ABORT = 4;
const NEW_LENGTH = 5;
const MOVE = 6;
const COMMENT = 7;

/** How many pixels are kept free on both sides of a line, so that one can look past its end. */
const BESIDE = 4;
/** The contexts in which it is stored that a line is like the one above, from three lines and from two, and that a line is like that of the smaller picture. */
const SAME_FROM_THREE = 0x0e5;
const SAME_FROM_TWO = 0x195;
const SAME_AS_SMALLER = 0xc3f;

/** Which colour a pixel gets in the smaller picture, by itself, the eight around it, and the three made before it. */
const SMALLER = 'EXP//zP///8Bd///N////zf///99////N/////99//8BN/3/P////zd//39/f3//Nf/3/99//////////////wEjBTsRI3H/'
  + 'AXU7fwBT/v8BQX//Cbf//wBTf/uTef//AQBz/zETdf8AQbfuASH8/wCTdf8Ra/X/6ff/+7f/+/8BIwE/EQF3/wF1a38AU/7/'
  + 'AWF//yk3//8Acz97kn3//wEAe/4vG3//AEE3/gk3fn8A0n//G2///wB1f3cnf3t/AQMBCREBQZMBdSFVAFGA9wFBaxMBAPv/'
  + 'AFEBcwBBt/8BAGGBJwkevwBAAVYIABB/AIAhdwMBP/9o0POzANP7/wEDN/8zN3//AXd//xF7//8B93//P//9/xL3/////f9/'
  + 'ARJ9/z9///8AYv9/Pz9//xD/9/9//3////////////8BIwEbESN3/wF1K3cAQb7/AcFbfwkzff8AUTf7qbH//wEAcbchA3X/'
  + 'AEAXbwABff8AwXX/AatR/+jT//u7//v/ASMBGzEBU38BdSl/AFG2/wHge/8KO3//AHF/+4h1/38BAGH2Pwl//wBAF38IE35/'
  + 'AIB3/ysvf38AcX93K387fwEDAQkRAUEBAXUhVQBRgFMBQUkBCQABEwBRAFOAQRN/AQBhgCEBARMAQABAAAAAEwCAABMBAVF/'
  + 'AFAAcwFUMXc=';
/** For each of 13 pixels, by which some of the larger picture are sure, its bit in the place for the table above. The fourth is the one of the smaller picture. */
const AROUND = [11, 10, 9, -1, 8, 7, 6, 5, 4, 3, 2, 1, 0] as const;
/** The pixel that is asked for, in each of the four places a pixel of the larger picture can have in one of the smaller. Those before it are known. */
const ASKED = [8, 9, 11, 12] as const;
const NOT_SURE = 2;

/** For each of the four places what a pixel has to be, by those that are known. */
type Predictions = readonly Uint8Array[];

let usualPredictions: Predictions | undefined;

/** Follows from how the smaller picture is made of the larger one: where only one colour leads to what is there, it is sure. */
function predictionsOf(smaller: Uint8Array): Predictions {
  return ASKED.map((asked) => {
    const seen = new Uint8Array(1 << asked);
    for (let place = 0; place < 4096; place += 1) {
      let known = 0;
      AROUND.forEach((bit, i) => { known |= (bit === -1 ? (smaller[place >> 3]! >> (7 - (place & 7))) & 1 : (place >> bit) & 1) << i; });
      seen[known & ((1 << asked) - 1)]! |= 1 << ((known >> asked) & 1);
    }
    return seen.map((one) => (one === 1 ? 0 : one === 2 ? 1 : NOT_SURE));
  });
}

/** Those a file brings along, with two bits for each. */
function ownPredictions(bytes: Uint8Array): Predictions {
  let from = 0;
  return ASKED.map((asked) => {
    const start = from;
    from += 1 << asked;
    return Uint8Array.from({ length: 1 << asked }, (_, i) => Math.min(NOT_SURE, (bytes[(start + i) >> 2]! >> (6 - ((start + i) & 3) * 2)) & 3));
  });
}

/** Some lines of a picture in one size. */
interface Piece {
  readonly start: number;
  /** Whether what comes after it begins as at the top. */
  readonly isReset: boolean;
  /** From which line on another pixel counts for the context, and which one. */
  readonly moves: readonly { readonly line: number; readonly left: number; readonly up: number }[];
}

function piecesOf(bytes: Uint8Array, at: number): { readonly pieces: readonly Piece[]; readonly height: number | undefined } {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  const pieces: Piece[] = [];
  let height: number | undefined;
  let start = at;
  let moves: Piece['moves'][number][] = [];
  for (let i = bytes.indexOf(0xff, at); i !== -1 && i + 1 < bytes.length; i = bytes.indexOf(0xff, i)) {
    const marker = bytes[i + 1]!;
    if (marker === NOTHING) {
      i += 2;
    } else if (marker === END_OF_PIECE || marker === END_AND_RESET) {
      pieces.push({ start, isReset: marker === END_AND_RESET, moves });
      moves = [];
      i += 2;
      start = i;
    } else if (marker === ABORT) {
      break;
    } else {
      if (i + 6 > bytes.length) break;
      const number = view.getUint32(i + 2);
      if (marker === NEW_LENGTH) height = number;
      if (marker === MOVE) {
        if (i + 8 > bytes.length) break;
        moves.push({ line: number, left: view.getInt8(i + 6), up: bytes[i + 7]! });
      } else if (marker !== NEW_LENGTH && marker !== COMMENT) {
        throw damaged();
      }
      i += marker === MOVE ? 8 : marker === COMMENT ? 6 + number : 6;
      start = i;
    }
  }
  return { pieces, height };
}

interface Way {
  readonly isFromTwoLines: boolean;
  readonly hasSameAsAbove: boolean;
  readonly hasSameAsSmaller: boolean;
  readonly predictions: Predictions | undefined;
}

/** A picture in one size, with a byte for each pixel. */
class Layer {
  private readonly contexts = new Uint8Array(4096);
  private readonly rows: (Uint8Array | undefined)[] = [];
  private readonly blank: Uint8Array;
  /** The first line after everything began anew. */
  private top = 0;
  private nextIsReset = false;
  /** Whether the last line was not the same as the one above it. */
  private isOther = 1;
  private left = 0;
  private up = 0;

  /** `made` gets each line of the largest one, of which only the last ones are kept. */
  constructor(
    private readonly width: number,
    private readonly height: number,
    private readonly linesAtOnce: number,
    private readonly smaller: Layer | undefined,
    private readonly made: ((row: Uint8Array, y: number) => void) | undefined,
  ) {
    this.blank = new Uint8Array(width + 2 * BESIDE);
  }

  /** A line as the piece sees it that begins the lines from `top` on. */
  private row(y: number, top: number): Uint8Array {
    return y < top ? this.blank : this.rows[y] ?? this.blank;
  }

  /** Reads the lines of the piece with this number. */
  read(bytes: Uint8Array, piece: Piece, nth: number, way: Way): void {
    const first = nth * this.linesAtOnce;
    const last = Math.min(first + this.linesAtOnce, this.height) - 1;
    if (this.nextIsReset) {
      this.contexts.fill(0);
      this.isOther = 1;
      this.left = 0;
      this.up = 0;
      this.top = first;
    }
    this.nextIsReset = piece.isReset;
    const input = new ArithmeticBits(bytes, piece.start);
    let isOther = 1;
    for (let y = first; y <= last; y += 1) {
      for (const move of piece.moves) {
        if (move.line !== y - first) continue;
        this.left = move.left;
        this.up = move.up;
      }
      const row = this.made ? this.rows[y - 256]?.fill(0) ?? new Uint8Array(this.blank.length) : new Uint8Array(this.blank.length);
      if (this.made) this.rows[y - 256] = undefined;
      this.rows[y] = row;
      if (this.smaller) {
        if ((y & 1) === 0 && way.hasSameAsSmaller) isOther = input.bit(this.contexts, SAME_AS_SMALLER);
        this.readFromSmaller(input, row, y, { smaller: this.smaller, last: last >> 1, isLike: way.hasSameAsSmaller && isOther === 0, predictions: way.predictions });
      } else {
        this.readLine(input, row, y, way);
      }
      this.made?.(row, y);
    }
  }

  private readLine(input: ArithmeticBits, row: Uint8Array, y: number, { isFromTwoLines, hasSameAsAbove }: Way): void {
    const { contexts, width, left, up, top } = this;
    const above = this.row(y - 1, top);
    if (hasSameAsAbove) {
      this.isOther = 1 - (input.bit(contexts, isFromTwoLines ? SAME_FROM_TWO : SAME_FROM_THREE) ^ this.isOther);
      if (this.isOther === 0) {
        row.set(above);
        return;
      }
    }
    const isMoved = left !== 0 || up !== 0;
    const other = up === 0 ? row : this.row(y - up, top);
    const higher = this.row(y - 2, top);
    // Those before the pixel, those around the one above it, and those around the one above that.
    let own = 0;
    let near = above[BESIDE]! << 1 | above[BESIDE + 1]!;
    let far = higher[BESIDE]!;
    for (let at = BESIDE; at < BESIDE + width; at += 1) {
      let context = 0;
      if (isFromTwoLines) {
        near = (near << 1 | above[at + 2]!) & 63;
        context = near << 4 | own;
        if (isMoved) context = (context & ~16) | (other[at - left] ?? 0) << 4;
      } else {
        near = (near << 1 | above[at + 2]!) & 31;
        far = (far << 1 | higher[at + 1]!) & 7;
        context = far << 7 | near << 2 | own;
        if (isMoved) context = (context & ~4) | (other[at - left] ?? 0) << 2;
      }
      const pixel = input.bit(contexts, context);
      row[at] = pixel;
      own = (own << 1 | pixel) & (isFromTwoLines ? 15 : 3);
    }
  }

  private readFromSmaller(input: ArithmeticBits, row: Uint8Array, y: number, { smaller, last, isLike, predictions }: {
    readonly smaller: Layer;
    /** The last line of the smaller one that is there for this piece. */
    readonly last: number;
    readonly isLike: boolean;
    readonly predictions: Predictions | undefined;
  }): void {
    const { contexts, width, left, up, top } = this;
    const isMoved = left !== 0 || up !== 0;
    const other = up === 0 ? row : this.row(y - up, top);
    const [above, higher] = [this.row(y - 1, top), this.row(y - 2, top)];
    const line = y >> 1;
    const [small, smallAbove, smallBelow] = [smaller.row(line, 0), smaller.row(line - 1, top >> 1), smaller.row(Math.min(line + 1, last), 0)];
    const isLower = (y & 1) === 1;
    // The line above the pair of lines, and the first of the pair.
    const before = isLower ? higher : above;
    const upper = isLower ? above : row;
    for (let x = 0; x < width; x += 1) {
      const at = x + BESIDE;
      const own = (x >> 1) + BESIDE;
      const phase = (isLower ? 2 : 0) | (x & 1);
      const colour = small[own]!;
      if (isLike) {
        const sum = smallAbove[own - 1]! + smallAbove[own]! + smallAbove[own + 1]! + small[own - 1]! + colour + small[own + 1]!
          + smallBelow[own - 1]! + smallBelow[own]! + smallBelow[own + 1]!;
        if (sum === colour * 9) {
          row[at] = colour;
          continue;
        }
      }
      if (predictions) {
        const start = at - (x & 1);
        let known = smallAbove[own - 1]! | smallAbove[own]! << 1 | small[own - 1]! << 2 | colour << 3
          | before[start - 1]! << 4 | before[start]! << 5 | before[start + 1]! << 6 | upper[start - 1]! << 7;
        if (phase > 0) known |= upper[start]! << 8;
        if (phase > 1) known |= upper[start + 1]! << 9 | row[start - 1]! << 10;
        if (phase > 2) known |= row[start]! << 11;
        const sure = predictions[phase]![known]!;
        if (sure !== NOT_SURE) {
          row[at] = sure;
          continue;
        }
      }
      const beside = (x & 1) === 1 ? own + 1 : own - 1;
      row[at] = input.bit(contexts, phase << 10 | small[own]! << 6 | small[beside]! << 7 | smallBelow[own]! << 8 | smallBelow[beside]! << 9
        | row[at - 1]! | row[at - 2]! << 1 | above[at + 1]! << 2 | above[at]! << 3 | higher[at]! << 5
        | (isMoved ? other[at - left] ?? 0 : above[at - 1]!) << 4);
    }
  }
}

/** In which order the pieces stand, by what the head says: from the outermost of size, plane and place in the picture to the innermost. */
const ORDERS: Readonly<Record<number, string>> = { 0: 'pds', 2: 'dps', 3: 'dsp', 4: 'spd', 5: 'psd', 6: 'sdp' };

/** The lines of a picture, with so many bits in each. One that has less of them ends sooner. */
export function jbigLines(bytes: Uint8Array, bitsInLine: number, lines: number): Uint8Array {
  if (bytes.length < HEAD_SIZE) throw damaged();
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  const [least = 0, most = 0, planes = 0, , order = 0, options = 0] = [bytes[0], bytes[1], bytes[2], 0, bytes[18], bytes[19]];
  const width = view.getUint32(4);
  const linesAtOnce = view.getUint32(12);
  const hasOwn = (options & HAS_PREDICTIONS) !== 0 && (options & HAS_OWN_PREDICTIONS) !== 0;
  const nesting = ORDERS[order & 7];
  const isOdd = (options & HAS_PREDICTIONS_OF_BEFORE) !== 0 && hasOwn;
  if (least !== 0 || planes === 0 || width === 0 || width * planes > bitsInLine * 2 + 64 || linesAtOnce === 0 || nesting === undefined || isOdd) throw damaged();
  const start = HEAD_SIZE + (hasOwn ? 1728 : 0);
  const { pieces, height: newHeight } = piecesOf(bytes, start);
  const said = Math.min(view.getUint32(8), newHeight ?? Infinity);
  // Only the largest size can be read in part.
  if (most > 0 && said > lines * 2 + 64) throw damaged();
  const height = Math.min(said, most > 0 ? said : lines);
  const way: Way = {
    isFromTwoLines: (options & IS_FROM_TWO_LINES) !== 0,
    hasSameAsAbove: (options & HAS_SAME_AS_ABOVE) !== 0,
    hasSameAsSmaller: (options & HAS_SAME_AS_SMALLER) !== 0,
    predictions: (options & HAS_PREDICTIONS) === 0 || most === 0 ? undefined
      : hasOwn ? ownPredictions(bytes.subarray(HEAD_SIZE, start)) : usualPredictions ??= predictionsOf(new Uint8Array(Buffer.from(SMALLER, 'base64'))),
  };

  const lineSize = Math.ceil(bitsInLine / 8);
  const out = new Uint8Array(lineSize * lines);
  const inLine = Math.min(width, Math.floor(bitsInLine / planes));
  let made = 0;
  const [allHeight, largest] = [Math.ceil(said / 2 ** most), 2 ** most];
  const count = Math.ceil(allHeight / linesAtOnce);
  const all = Array.from({ length: planes }, (_, plane) => {
    const take = (row: Uint8Array, y: number): void => {
      if (y >= lines) return;
      const from = y * lineSize;
      // The first plane has the lowest bits.
      for (let x = 0, bit = planes - 1 - plane; x < inLine; x += 1, bit += planes) if (row[x + BESIDE] === 1) out[from + (bit >> 3)]! |= 0x80 >> (bit & 7);
      made = Math.max(made, y + 1);
    };
    const layers: Layer[] = [];
    for (let layer = 0; layer <= most; layer += 1) {
      const share = 2 ** (most - layer);
      layers.push(new Layer(Math.ceil(width / share), Math.ceil(height / share), linesAtOnce * 2 ** layer, layers.at(-1), layer === most ? take : undefined));
    }
    return layers;
  });

  const ranges: Readonly<Record<string, readonly number[]>> = {
    p: Array.from({ length: planes }, (_, i) => planes - 1 - i),
    d: Array.from({ length: most + 1 }, (_, i) => ((order & LARGEST_FIRST) !== 0 ? most - i : i)),
    // A picture of which only some lines are wanted has more pieces than are read.
    s: Array.from({ length: Math.min(count, Math.ceil(pieces.length / planes / (most + 1))) }, (_, i) => i),
  };
  const asked: { readonly piece: Piece; readonly p: number; readonly d: number; readonly s: number }[] = [];
  const [outer = '', middle = '', inner = ''] = nesting;
  let next = 0;
  for (const a of ranges[outer]!) for (const b of ranges[middle]!) for (const c of ranges[inner]!) {
    const piece = pieces[next];
    next += 1;
    if (!piece) throw damaged();
    const place = { [outer]: a, [middle]: b, [inner]: c };
    asked.push({ piece, p: place['p']!, d: place['d']!, s: place['s']! });
  }
  // A size can be read once the smaller one is there.
  if (most > 0) asked.sort((a, b) => a.d - b.d || a.s - b.s);
  for (const { piece, p, d, s } of asked) if (s * linesAtOnce * largest < height || most > 0) all[p]![d]!.read(bytes, piece, s, way);
  if (planes > 1) undoGray(out, lineSize, made, inLine, planes);
  return out.subarray(0, made * lineSize);
}

/** With several planes neighbouring numbers differ in one bit only. Makes the usual ones of them. */
function undoGray(out: Uint8Array, lineSize: number, lines: number, inLine: number, planes: number): void {
  for (let y = 0; y < lines; y += 1) {
    for (let x = 0, bit = y * lineSize * 8; x < inLine; x += 1) {
      let above = 0;
      for (let plane = 0; plane < planes; plane += 1, bit += 1) {
        const mask = 0x80 >> (bit & 7);
        above ^= (out[bit >> 3]! & mask) !== 0 ? 1 : 0;
        out[bit >> 3] = above === 1 ? out[bit >> 3]! | mask : out[bit >> 3]! & ~mask;
      }
    }
  }
}
