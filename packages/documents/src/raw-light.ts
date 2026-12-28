/** Works out how strong the light was from the numbers a camera stored, with 0 for none and 1 for the most it could tell. */
import { UnreadablePicture } from './pixels.ts';
import { tag, type Page } from './tiff-entries.ts';
import { FLOAT, type NumberKind } from './tiff-numbers.ts';

const CURVE = 50_712;
const DARK_SIZE = 50_713;
const DARK = 50_714;
const DARK_OF_COLUMNS = 50_715;
const DARK_OF_LINES = 50_716;
const BRIGHTEST = 50_717;
/** What is to be done with the light: before the missing colours are worked out, and after it. */
const STEPS_BEFORE = 51_009;
const STEPS_AFTER = 51_022;

/** The numbers the format has for these steps. The others move pixels, or mend single cells. */
const DARKER_CORNERS = 3;
const BY_TABLE = 7;
const BY_POWERS = 8;
const BY_MAP = 9;
const ADD_TO_LINES = 10;
const ADD_TO_COLUMNS = 11;
const TIMES_LINES = 12;
const TIMES_COLUMNS = 13;

const LIGHTS = 65_535;

/** What the cells saw that lie in the picture. */
export interface RawCells {
  readonly width: number;
  readonly height: number;
  /** How many numbers a pixel has: one when each cell sees one colour. */
  readonly perPixel: number;
  readonly kind: NumberKind;
  /** The numbers of a line of the picture. */
  line(y: number): Uint16Array | Float32Array;
  /** Which of the colours a number is. */
  colourAt(x: number, y: number, place: number): number;
}

type Step = (line: Float32Array, y: number) => void;

const inRange = (light: number): number => (light > 0 ? Math.min(light, 1) : 0);

const damaged = (): UnreadablePicture => new UnreadablePicture('It is damaged.');

/** Reads what a step holds, one number after the other. */
class StepReader {
  private at = 0;

  constructor(private readonly view: DataView) {}

  whole(): number {
    this.at += 4;
    return this.view.getUint32(this.at - 4);
  }

  /** With 8 bytes. */
  exact(): number {
    this.at += 8;
    return this.view.getFloat64(this.at - 8);
  }

  floats(count: number): Float32Array {
    const start = this.at;
    this.at += count * 4;
    if (this.at > this.view.byteLength) throw damaged();
    return Float32Array.from({ length: count }, (_, i) => this.view.getFloat32(start + i * 4));
  }

  shorts(count: number): Uint16Array {
    const start = this.at;
    this.at += count * 2;
    if (this.at > this.view.byteLength) throw damaged();
    return Uint16Array.from({ length: count }, (_, i) => this.view.getUint16(start + i * 2));
  }
}

/** Which numbers a step is for. */
interface Area {
  readonly top: number;
  readonly left: number;
  readonly bottom: number;
  readonly right: number;
  readonly firstColour: number;
  readonly colours: number;
  /** Only every so many lines and columns. */
  readonly everyLine: number;
  readonly everyColumn: number;
}

function areaOf(read: StepReader, { width, height }: RawCells): Area {
  const [top, left, bottom, right, firstColour, colours, everyLine, everyColumn] = [
    read.whole(), read.whole(), Math.min(read.whole(), height), Math.min(read.whole(), width), read.whole(), read.whole(), Math.max(1, read.whole()), Math.max(1, read.whole()),
  ];
  return { top, left, bottom, right, firstColour, colours, everyLine, everyColumn };
}

/** Makes the lights in an area new, each from what it is, the place it has in the line, and which one of the colours of the area it is. */
function inArea(cells: RawCells, area: Area, isAfter: boolean, change: (y: number) => (light: number, x: number, colour: number) => number): Step {
  const { perPixel } = cells;
  const { top, left, bottom, right, firstColour, colours, everyLine, everyColumn } = area;
  // Before the colours are worked out, the cells are all of one kind.
  const isByCell = perPixel === 1 && isAfter;
  return (line, y) => {
    if (y < top || y >= bottom || (y - top) % everyLine !== 0) return;
    const changed = change(y);
    for (let place = 0; place < perPixel; place += 1) {
      if (!isByCell && (place < firstColour || place >= firstColour + colours)) continue;
      for (let x = left; x < right; x += everyColumn) {
        const colour = (isByCell ? cells.colourAt(x, y, place) : place) - firstColour;
        if (colour < 0 || colour >= colours) continue;
        const i = x * perPixel + place;
        line[i] = inRange(changed(line[i]!, x, colour));
      }
    }
  };
}

/** Lenses let less light through to the corners. How much more it has to be goes by the powers of the distance from the middle. */
function darkerCorners(read: StepReader, { width, height, perPixel }: RawCells): Step {
  const powers = Array.from({ length: 5 }, () => read.exact());
  const middleX = read.exact() * width;
  const middleY = read.exact() * height;
  const most = Math.max(middleX, width - middleX) ** 2 + Math.max(middleY, height - middleY) ** 2;
  if (!(most > 0)) return () => {};
  const parts = 4_096;
  const more = Float32Array.from({ length: parts + 1 }, (_, i) => 1 + powers.reduce((sum, power, nth) => sum + power * (i / parts) ** (nth + 1), 0));
  return (line, y) => {
    const down = (y + 0.5 - middleY) ** 2;
    for (let x = 0, i = 0; x < width; x += 1) {
      const by = more[Math.round((((x + 0.5 - middleX) ** 2 + down) / most) * parts)] ?? 1;
      for (let place = 0; place < perPixel; place += 1, i += 1) line[i] = inRange(line[i]! * by);
    }
  };
}

/** A small map that says for places of the picture how much more light it has to be. In between it is worked out from its neighbours. */
function byMap(read: StepReader, cells: RawCells, isAfter: boolean): Step {
  const area = areaOf(read, cells);
  const [lines, columns] = [read.whole(), read.whole()];
  const [stepDown, stepAcross, top, left] = [read.exact(), read.exact(), read.exact(), read.exact()];
  const colours = read.whole();
  const map = read.floats(lines * columns * colours);
  if (map.length === 0) throw damaged();
  /** Where a place of the picture lies between the points of the map. */
  const placeOf = (at: number, size: number, start: number, step: number, count: number): number => {
    const place = ((at + 0.5) / size - start) / step;
    return place > 0 ? Math.min(place, count - 1) : 0;
  };
  const places = Float32Array.from({ length: cells.width }, (_, x) => placeOf(x, cells.width, left, stepAcross, columns));
  const own = new Float32Array(columns * colours);
  return inArea(cells, area, isAfter, (y) => {
    const place = placeOf(y, cells.height, top, stepDown, lines);
    const above = Math.floor(place);
    const below = Math.min(above + 1, lines - 1);
    const inLine = columns * colours;
    for (let i = 0; i < inLine; i += 1) own[i] = map[above * inLine + i]! * (1 - (place - above)) + map[below * inLine + i]! * (place - above);
    return (light, x, colour) => {
      const across = places[x]!;
      const before = Math.floor(across);
      const after = Math.min(before + 1, columns - 1);
      const nth = Math.min(colour, colours - 1);
      return light * (own[before * colours + nth]! * (1 - (across - before)) + own[after * colours + nth]! * (across - before));
    };
  });
}

function stepOf(id: number, view: DataView, cells: RawCells, isAfter: boolean): Step | undefined {
  const read = new StepReader(view);
  if (id === DARKER_CORNERS) return darkerCorners(read, cells);
  if (id === BY_MAP) return byMap(read, cells, isAfter);
  if (id === BY_TABLE) {
    const area = areaOf(read, cells);
    const table = read.shorts(read.whole());
    if (table.length === 0) throw damaged();
    return inArea(cells, area, isAfter, () => (light) => table[Math.min(Math.round(light * LIGHTS), table.length - 1)]! / LIGHTS);
  }
  if (id === BY_POWERS) {
    const area = areaOf(read, cells);
    const factors = Array.from({ length: Math.min(read.whole(), 8) + 1 }, () => read.exact());
    const table = Float32Array.from({ length: LIGHTS + 1 }, (_, i) => factors.reduceRight((sum, factor) => sum * (i / LIGHTS) + factor, 0));
    return inArea(cells, area, isAfter, () => (light) => table[Math.round(light * LIGHTS)]!);
  }
  if (id !== ADD_TO_LINES && id !== ADD_TO_COLUMNS && id !== TIMES_LINES && id !== TIMES_COLUMNS) return undefined;
  const area = areaOf(read, cells);
  const given = read.floats(read.whole());
  const isOfLines = id === ADD_TO_LINES || id === TIMES_LINES;
  const isAdded = id === ADD_TO_LINES || id === ADD_TO_COLUMNS;
  const rest = isAdded ? 0 : 1;
  return inArea(cells, area, isAfter, (y) => (light, x) => {
    const by = given[isOfLines ? (y - area.top) / area.everyLine : (x - area.left) / area.everyColumn] ?? rest;
    return isAdded ? light + by : light * by;
  });
}

function stepsOf(page: Page, id: number, cells: RawCells): readonly Step[] {
  const bytes = Uint8Array.from(tag(page, id) ?? []);
  if (bytes.length < 4) return [];
  const view = new DataView(bytes.buffer);
  const steps: Step[] = [];
  for (let at = 4, left = view.getUint32(0); left > 0 && at + 16 <= bytes.length; left -= 1) {
    const size = Math.min(view.getUint32(at + 12), bytes.length - at - 16);
    const step = stepOf(view.getUint32(at), new DataView(bytes.buffer, at + 16, size), cells, id === STEPS_AFTER);
    if (step) steps.push(step);
    at += 16 + size;
  }
  return steps;
}

/** Gives the lights of a line. Each time it is asked, it makes them in the same place. */
export function lightsOf(page: Page, cells: RawCells): (y: number) => Float32Array {
  const { width, height, perPixel, kind } = cells;
  const curve = kind.format === FLOAT ? undefined : tag(page, CURVE);
  const [downDark = 1, acrossDark = 1] = tag(page, DARK_SIZE) ?? [];
  const dark = tag(page, DARK) ?? [0];
  const ofColumns = tag(page, DARK_OF_COLUMNS) ?? [];
  const ofLines = tag(page, DARK_OF_LINES) ?? [];
  const brightest = tag(page, BRIGHTEST) ?? [];
  const inLine = width * perPixel;
  if (downDark < 1 || acrossDark < 1) throw damaged();
  const darkLines = Array.from({ length: Math.min(downDark, height) }, (_, y) => Float32Array.from({ length: inLine }, (_, i) => {
    const x = Math.floor(i / perPixel);
    const place = (y * acrossDark + (x % acrossDark)) * perPixel + (i % perPixel);
    return (dark[place] ?? dark[i % perPixel] ?? dark[0]!) + (ofColumns[x] ?? 0);
  }));
  const most = (numbers: readonly number[]): number => numbers.reduce((greatest, number) => Math.max(greatest, number), numbers.length > 0 ? -Infinity : 0);
  const shares = Array.from({ length: perPixel }, (_, place) => {
    const darkest = most(dark.filter((_, i) => i % perPixel === place || dark.length < perPixel)) + most(ofColumns) + most(ofLines);
    const range = (brightest[place] ?? brightest[0] ?? (kind.format === FLOAT ? 1 : 2 ** kind.bits - 1)) - darkest;
    if (!(range > 0)) throw damaged();
    return 1 / range;
  });
  const steps = [...stepsOf(page, STEPS_BEFORE, cells), ...stepsOf(page, STEPS_AFTER, cells)];
  const table = curve && Float32Array.from({ length: LIGHTS + 1 }, (_, number) => curve[Math.min(number, curve.length - 1)]!);
  const lights = new Float32Array(inLine);
  return (y) => {
    const numbers = cells.line(y);
    const darkLine = darkLines[y % darkLines.length]!;
    const ofLine = ofLines[y] ?? 0;
    for (let place = 0; place < perPixel; place += 1) {
      const share = shares[place]!;
      for (let i = place; i < inLine; i += perPixel) lights[i] = inRange(((table ? table[numbers[i]!]! : numbers[i]!) - darkLine[i]! - ofLine) * share);
    }
    for (const step of steps) step(lights, y);
    return lights;
  };
}
