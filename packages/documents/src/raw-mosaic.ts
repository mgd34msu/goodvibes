/** Works out the colours a camera didn't see: each of its cells has a filter before it, and sees only red, green or blue. */
import { UnreadablePicture } from './pixels.ts';

/** How the filters lie, which is the same again and again. */
export interface Mosaic {
  readonly across: number;
  readonly down: number;
  /** What each cell sees, one line after the other: 0 for red, 1 for green, 2 for blue. */
  readonly cells: readonly number[];
}

/** How much a neighbour counts for a colour. */
interface Neighbour {
  readonly x: number;
  readonly y: number;
  readonly share: number;
}

const RED = 0;
const GREEN = 1;
const BLUE = 2;

export const colourOf = ({ across, down, cells }: Mosaic, x: number, y: number): number => cells[(y % down) * across + (x % across)]!;

/** The filters nearly every camera has: green on every other cell. */
function isUsual({ across, down, cells: [a, b, c, d] }: Mosaic): boolean {
  return across === 2 && down === 2 && ((a === GREEN && d === GREEN && b !== GREEN && b! + c! === BLUE) || (b === GREEN && c === GREEN && a !== GREEN && a! + d! === BLUE));
}

const beside = (share: number, ...places: readonly (readonly [number, number])[]): readonly Neighbour[] => places.map(([x, y]) => ({ x, y, share }));

/**
 * The neighbours for the usual filters. Where a cell saw more or less than the next ones of its colour, the other colours are
 * taken to change with it: so edges stay sharp. These are the shares Malvar, He and Cutler worked out.
 */
function usualNeighbours(mosaic: Mosaic, x: number, y: number, colour: number): readonly Neighbour[] {
  const own = colourOf(mosaic, x, y);
  const corners = [[-1, -1], [1, -1], [-1, 1], [1, 1]] as const;
  const [left, right, above, below] = [[-1, 0], [1, 0], [0, -1], [0, 1]] as const;
  const [farLeft, farRight, farAbove, farBelow] = [[-2, 0], [2, 0], [0, -2], [0, 2]] as const;
  if (colour === GREEN) return [...beside(1 / 2, [0, 0]), ...beside(1 / 4, left, right, above, below), ...beside(-1 / 8, farLeft, farRight, farAbove, farBelow)];
  if (own !== GREEN) return [...beside(3 / 4, [0, 0]), ...beside(1 / 4, ...corners), ...beside(-3 / 16, farLeft, farRight, farAbove, farBelow)];
  const isInLine = colourOf(mosaic, x + 1, y) === colour;
  const near = isInLine ? [left, right] : [above, below];
  const along = isInLine ? [farLeft, farRight] : [farAbove, farBelow];
  const other = isInLine ? [farAbove, farBelow] : [farLeft, farRight];
  return [...beside(5 / 8, [0, 0]), ...beside(1 / 2, ...near), ...beside(-1 / 8, ...along, ...corners), ...beside(1 / 16, ...other)];
}

/** The neighbours of a colour for any other filters: the nearer one is, the more it counts. */
function anyNeighbours(mosaic: Mosaic, x: number, y: number, colour: number, reach: number): readonly Neighbour[] {
  const found: Neighbour[] = [];
  for (let down = -reach; down <= reach; down += 1) {
    for (let across = -reach; across <= reach; across += 1) {
      const isIt = colourOf(mosaic, x + across + mosaic.across * reach, y + down + mosaic.down * reach) === colour;
      if (isIt) found.push({ x: across, y: down, share: 1 / (across * across + down * down) ** 1.5 });
    }
  }
  const all = found.reduce((sum, { share }) => sum + share, 0);
  return found.map((one) => ({ ...one, share: one.share / all }));
}

interface Neighbours {
  /** How far away the farthest is. */
  readonly reach: number;
  /** For each cell of the filters and each colour. */
  readonly of: readonly (readonly (readonly Neighbour[])[])[];
}

function neighboursOf(mosaic: Mosaic): Neighbours {
  const { across, down, cells } = mosaic;
  const isKnown = cells.length === across * down && cells.length > 0 && [RED, GREEN, BLUE].every((colour) => cells.includes(colour));
  if (!isKnown) throw new UnreadablePicture('It is damaged.');
  const isOfUsual = isUsual(mosaic);
  for (let reach = 2; ; reach += 1) {
    const of = cells.map((own, i) => {
      const [x, y] = [i % across, Math.floor(i / across)];
      return [RED, GREEN, BLUE].map((colour) => (colour === own ? beside(1, [0, 0])
        : isOfUsual ? usualNeighbours(mosaic, x + across, y + down, colour) : anyNeighbours(mosaic, x, y, colour, reach)));
    });
    if (of.every((colours) => colours.every((found) => found.length > 0))) return { reach, of };
  }
}

/**
 * Gives the three colours of each pixel of a line. `lights` gives what the cells of a line saw, and can use the same place for
 * the next one. The lines are asked for from the first to the last.
 */
export function mosaicColours(mosaic: Mosaic, width: number, height: number, lights: (y: number) => Float32Array): (y: number) => Float32Array {
  const { across, down } = mosaic;
  const { reach, of } = neighboursOf(mosaic);
  if (width < across || height < down) throw new UnreadablePicture('It is damaged.');
  /** Outside of the picture lies what is inside of it, moved so that the filters go on. */
  const inside = (at: number, size: number, period: number): number =>
    (at < 0 ? at + Math.ceil(-at / period) * period : at >= size ? at - Math.ceil((at - size + 1) / period) * period : at);
  const slots = 2 * reach + 1;
  const inSlot = width + 2 * reach;
  const near = new Float32Array(slots * inSlot);
  const slotOf = (y: number): number => ((y + reach) % slots) * inSlot;
  const fill = (y: number): void => {
    const slot = slotOf(y);
    near.set(lights(inside(y, height, down)), slot + reach);
    for (let x = -reach; x < 0; x += 1) near[slot + reach + x] = near[slot + reach + inside(x, width, across)]!;
    for (let x = width; x < width + reach; x += 1) near[slot + reach + x] = near[slot + reach + inside(x, width, across)]!;
  };
  let filled = -Infinity;
  const colours = new Float32Array(width * 3);
  return (y) => {
    for (let next = Math.max(filled + 1, y - reach); next <= y + reach; next += 1) fill(next);
    filled = y + reach;
    colours.fill(0);
    for (let x = 0; x < across; x += 1) {
      of[(y % down) * across + x]!.forEach((neighbours, colour) => {
        for (const { x: aside, y: away, share } of neighbours) {
          const from = slotOf(y + away) + reach + aside;
          for (let at = x; at < width; at += across) colours[at * 3 + colour] = colours[at * 3 + colour]! + near[from + at]! * share;
        }
      });
    }
    return colours;
  };
}
