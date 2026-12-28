/** The automatic numbers of the paragraphs in PowerPoint, and in the shapes of Excel. */
import { listNumber } from './list-numbers.ts';
import { attribute, readXml } from './xml.ts';

/** How a paragraph begins: with a number, or with a sign or nothing. */
export type SlideMark = { readonly scheme: string; readonly startAt: number } | 'none';
/** By the level of the paragraphs, from 0 on. */
export type SlideMarks = readonly (SlideMark | undefined)[];

/** What a shape is the place for, such as the title. */
export interface Place {
  readonly type: string;
  /** Tells the places of one layout apart. */
  readonly index: string;
}

/** What an element says of how a paragraph begins, if it is one that does. */
export function markIn(name: string, tag: string): SlideMark | undefined {
  if (name === 'buAutoNum') return { scheme: attribute(tag, 'type') ?? '', startAt: Math.max(1, Number.parseInt(attribute(tag, 'startAt') ?? '1', 10) || 1) };
  return name === 'buNone' || name === 'buChar' || name === 'buBlip' ? 'none' : undefined;
}

/** The level of which an element such as `lvl1pPr` says how it looks. */
export function levelNamed(name: string): number | undefined {
  const level = /^lvl([1-9])pPr$/.exec(name)?.[1];
  return level === undefined ? undefined : Number(level) - 1;
}

export const placeIn = (tag: string): Place => ({ type: attribute(tag, 'type') ?? 'obj', index: attribute(tag, 'idx') ?? '0' });

/** The beginnings of the names of the schemes, the longer ones first. */
const WAYS: ReadonlyArray<readonly [begins: string, way: string]> = [
  ['alphaLc', 'lowerLetter'], ['alphaUc', 'upperLetter'], ['romanLc', 'lowerRoman'], ['romanUc', 'upperRoman'],
  ['arabicDb', 'decimalFullWidth'], ['arabic1', 'arabicAlpha'], ['arabic2', 'arabicAbjad'],
  ['circleNumWdBlack', 'blackCircle'], ['circleNum', 'decimalEnclosedCircle'],
  ['ea1Chs', 'chineseCountingThousand'], ['ea1Cht', 'taiwaneseCountingThousand'], ['ea1Jpn', 'japaneseCounting'],
  ['hebrew2', 'hebrew2'], ['thaiAlpha', 'thaiLetters'], ['thaiNum', 'thaiNumbers'],
  // In the ways for lists, each of these two has the letters of the other.
  ['hindiAlpha1', 'hindiVowels'], ['hindiAlpha', 'hindiConsonants'], ['hindiNum', 'hindiNumbers'],
];

function numberText(scheme: string, number: number): string {
  const said = listNumber(number, WAYS.find(([begins]) => scheme.startsWith(begins))?.[1] ?? 'decimal');
  if (scheme.endsWith('ParenBoth')) return `(${said})`;
  if (scheme.endsWith('ParenR')) return `${said})`;
  if (scheme.endsWith('Minus')) return `${said}-`;
  if (scheme.endsWith('Plain')) return said;
  return `${said}${scheme.endsWith('DbPeriod') ? '．' : '.'}`;
}

/** Counts the paragraphs of one shape, or of one cell. */
export class SlideNumbers {
  /** What the shape itself says for its paragraphs. */
  readonly own: Array<SlideMark | undefined> = [];
  /** For each level how far it is counted. */
  private readonly counted: Array<{ readonly scheme: string; readonly startAt: number; readonly number: number } | undefined> = [];

  /** `usual`: what the place of the shape says for them. */
  constructor(private readonly usual: SlideMarks) {}

  /**
   * What stands before the next paragraph; nothing when it has no number. One without a number ends the count on its level
   * and on those below it, which begin again behind each paragraph above them. An empty one doesn't show its number, and
   * the next one has it.
   */
  next(level: number, mark: SlideMark | undefined, isEmpty: boolean): string | undefined {
    const how = mark ?? this.own[level] ?? this.usual[level] ?? 'none';
    if (isEmpty && how !== 'none') return undefined;
    const last = this.counted[level];
    this.counted.length = level;
    if (how === 'none') return undefined;
    const { scheme, startAt } = how;
    const number = last?.scheme === scheme && last.startAt === startAt ? last.number + 1 : startAt;
    this.counted[level] = { scheme, startAt, number };
    return numberText(scheme, number);
  }
}

/** What a layout or a master says of its places, and a master also of all titles and all other texts. */
export interface PlaceMarks {
  readonly places: ReadonlyArray<Place & { readonly marks: SlideMarks }>;
  readonly titles: SlideMarks;
  readonly texts: SlideMarks;
}

export function placeMarks(xml: string): PlaceMarks {
  const places: Array<Place & { marks: Array<SlideMark | undefined> }> = [];
  const titles: Array<SlideMark | undefined> = [];
  const texts: Array<SlideMark | undefined> = [];
  /** That of the shape that is being read, if it is a place. */
  let ofShape: Array<SlideMark | undefined> | undefined;
  /** Those of what is being read. */
  let marks: Array<SlideMark | undefined> | undefined;
  let level: number | undefined;
  readXml(xml, {
    wantsText: false,
    open: (name, tag) => {
      if (name === 'p' || name === 'otherStyle') return false;
      if (name === 'ph') places.push({ ...placeIn(tag), marks: ofShape = [] });
      else if (name === 'lstStyle') marks = ofShape;
      else if (name === 'titleStyle') marks = titles;
      else if (name === 'bodyStyle') marks = texts;
      else if (levelNamed(name) !== undefined) level = levelNamed(name);
      else if (marks && level !== undefined) marks[level] = markIn(name, tag) ?? marks[level];
      return undefined;
    },
    close: (name) => {
      if (name === 'sp') ofShape = undefined;
      else if (levelNamed(name) !== undefined) level = undefined;
    },
    text: () => {},
  });
  return { places, titles, texts };
}

const isTitle = ({ type }: Place): boolean => type === 'title' || type === 'ctrTitle';
/** The date, the number of the slide and what stands below it look like none of the others. */
const isBelow = ({ type }: Place): boolean => type === 'dt' || type === 'ftr' || type === 'sldNum';

/** What a place on a slide takes from its layout and from the master of that. */
export function marksFor(place: Place, layout: PlaceMarks | undefined, master: PlaceMarks | undefined): SlideMarks {
  const isAlike = (other: Place): boolean => (isBelow(place) ? other.type === place.type : isTitle(other) === isTitle(place) && !isBelow(other));
  const inLayout = layout?.places.find((other) => isAlike(other) && other.index === place.index) ?? layout?.places.find(isAlike);
  const inMaster = master?.places.find(isAlike);
  const all = isBelow(place) ? [] : isTitle(place) ? master?.titles : master?.texts;
  return Array.from({ length: 9 }, (_, level) => inLayout?.marks[level] ?? inMaster?.marks[level] ?? all?.[level]);
}
