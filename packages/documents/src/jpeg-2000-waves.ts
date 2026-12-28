/**
 * Puts the picture of a JPEG 2000 together out of a small copy of it and what makes that finer, step by step: with each step it
 * has twice as many lines and columns.
 */

/** Where a copy lies in the plane all of them go by. Its right and lower ends don't belong to it. */
export interface Area {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
}

export const widthOf = ({ left, right }: Area): number => right - left;
export const heightOf = ({ top, bottom }: Area): number => bottom - top;

/** So many lines or columns are made at once: beside one another they are in the fast memory together. */
const AT_ONCE = 16;
/** How far a number goes by its neighbours. Beyond an end they are the same as before it. */
const BEYOND = 4;

const ALPHA = -1.586134342059924;
const BETA = -0.052980118572961;
const GAMMA = 0.882911075530934;
const DELTA = 0.443506852043971;
const SCALE = 1.230174104914001;

type Numbers = Int32Array | Float32Array;

/** Takes from every second number so much of what stands on both sides of it, `from` and `to` being counted from the first one. */
function lift(room: Numbers, from: number, to: number, share: number): void {
  for (let i = (from + BEYOND) * AT_ONCE, end = (to + BEYOND) * AT_ONCE; i < end; i += 2 * AT_ONCE) {
    for (let at = i; at < i + AT_ONCE; at += 1) room[at] = room[at]! - share * (room[at - AT_ONCE]! + room[at + AT_ONCE]!);
  }
}

/** The same without losing anything. */
function liftExactly(room: Numbers, from: number, to: number, isFine: boolean): void {
  for (let i = (from + BEYOND) * AT_ONCE, end = (to + BEYOND) * AT_ONCE; i < end; i += 2 * AT_ONCE) {
    for (let at = i; at < i + AT_ONCE; at += 1) {
      const both = room[at - AT_ONCE]! + room[at + AT_ONCE]!;
      room[at] = isFine ? room[at]! + (both >> 1) : room[at]! - ((both + 2) >> 2);
    }
  }
}

interface Way {
  /** How far it is from a number to the next one in a line that is made, and from a line to the next. */
  readonly step: number;
  readonly lineStep: number;
  readonly count: number;
  readonly lines: number;
  /** How many of them are the smaller copy's, which come first, and whether the first one of the whole is not one of those. */
  readonly coarse: number;
  readonly beginsFine: boolean;
}

/** Makes lines of the coarse and the fine numbers, which come one after the other in turn. */
function together(numbers: Numbers, room: Numbers, { step, lineStep, count, lines, coarse, beginsFine }: Way, isExact: boolean): void {
  if (count === 0) return;
  const first = beginsFine ? 1 : 0;
  if (count === 1) {
    if (beginsFine) for (let line = 0, at = 0; line < lines; line += 1, at += lineStep) numbers[at] = numbers[at]! / 2;
    return;
  }
  for (let start = 0; start < lines; start += AT_ONCE) {
    const inUse = Math.min(AT_ONCE, lines - start);
    for (let i = 0; i < count; i += 1) {
      const from = start * lineStep + (((i + first) & 1) === 0 ? (i - first) >> 1 : coarse + ((i - 1 + first) >> 1)) * step;
      const to = (i + BEYOND) * AT_ONCE;
      for (let line = 0; line < inUse; line += 1) room[to + line] = numbers[from + line * lineStep]!;
    }
    const period = 2 * (count - 1);
    const copy = (to: number, place: number): void => {
      const from = (place < count ? place : period - place) + BEYOND;
      room.copyWithin((to + BEYOND) * AT_ONCE, from * AT_ONCE, (from + 1) * AT_ONCE);
    };
    for (let i = 1; i <= BEYOND; i += 1) {
      copy(-i, i % period);
      copy(count - 1 + i, (count - 1 + i) % period);
    }
    // Where the coarse ones stand, and the fine ones: at even and odd places of the plane.
    if (isExact) {
      liftExactly(room, first === 0 ? 0 : -1, count + 1, false);
      liftExactly(room, first === 0 ? 1 : 0, count, true);
    } else {
      for (let i = 0; i < count + 2 * BEYOND; i += 1) {
        const scale = ((i + first) & 1) === 0 ? SCALE : 1 / SCALE;
        for (let at = i * AT_ONCE; at < (i + 1) * AT_ONCE; at += 1) room[at] = room[at]! * scale;
      }
      lift(room, first === 0 ? -2 : -3, count + 3, DELTA);
      lift(room, first === 0 ? -1 : -2, count + 2, GAMMA);
      lift(room, first === 0 ? 0 : -1, count + 1, BETA);
      lift(room, first === 0 ? 1 : 0, count, ALPHA);
    }
    for (let i = 0; i < count; i += 1) {
      const to = start * lineStep + i * step;
      const from = (i + BEYOND) * AT_ONCE;
      for (let line = 0; line < inUse; line += 1) numbers[to + line * lineStep] = room[from + line]!;
    }
  }
}

/**
 * Makes the picture in the place of what it is made of: `areas` has its copies from the smallest to the picture itself. The
 * smallest stands at the first place, and beside and below each what makes it finer. A line has `inLine` numbers. One that
 * loses nothing has whole ones.
 */
export function undoWaves(numbers: Numbers, inLine: number, areas: readonly Area[], isExact: boolean): void {
  const longest = Math.max(...areas.flatMap((area) => [widthOf(area), heightOf(area)]));
  const size = (longest + 2 * BEYOND) * AT_ONCE;
  const room = isExact ? new Int32Array(size) : new Float32Array(size);
  for (let i = 1; i < areas.length; i += 1) {
    const [small, area] = [areas[i - 1]!, areas[i]!];
    const [width, height] = [widthOf(area), heightOf(area)];
    together(numbers, room, { step: 1, lineStep: inLine, count: width, lines: height, coarse: widthOf(small), beginsFine: (area.left & 1) === 1 }, isExact);
    together(numbers, room, { step: inLine, lineStep: 1, count: height, lines: width, coarse: heightOf(small), beginsFine: (area.top & 1) === 1 }, isExact);
  }
}
