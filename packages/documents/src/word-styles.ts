/** What a Word file keeps apart from its text: which styles are headings, and how its lists and headings are numbered. */
import { DamagedDocument, LONGEST_PART, type Archive } from './archive.ts';
import type { ParagraphSettings, ParagraphStart, Starts } from './blocks.ts';
import { listNumber } from './list-numbers.ts';
import { targetsOf, type Relation } from './parts.ts';
import { attribute, isOn, XmlReader, type XmlHandler } from './xml.ts';

/** Lists have so many levels. */
const LEVELS = 9;
/** Word allows 255 characters. */
const LONGEST_LABEL = 1_000;
/** Far more than Word counts up to. */
const LARGEST_NUMBER = 2 ** 31;
/** One list names a style that has the numbers of another list, and that one has its own. */
const MOST_LINKS = 10;
/** Whatever sign Word draws there. */
const BULLET = '-';
/** What a style, a list or a level takes in memory besides its texts, in characters. */
const ONE_CHARS = 200;

interface Style {
  readonly id: string;
  name: string;
  basedOn?: string | undefined;
  /** From 0 on; 9 is for ordinary text. */
  outline?: number | undefined;
  numId?: string | undefined;
  level?: number | undefined;
}

interface Level {
  start: number;
  way: string;
  /** So many digits a number has at least. */
  digits: number;
  /** What stands before a paragraph. `%1` is the number of the first level, and so on. */
  label: string;
  isBullet: boolean;
  /** The numbers of the levels above are written in digits. */
  isInDigits: boolean;
  /** It begins again only behind a level above this one. */
  restartsBelow?: number | undefined;
}

interface List {
  readonly levels: Array<Level | undefined>;
  /** The levels that belong to a style, by its id. */
  readonly levelOf: Map<string, number>;
  /** The style that stands for this list. */
  style?: string | undefined;
  /** The style that stands for the list with the levels of this one. */
  sameAs?: string | undefined;
}

/** What paragraphs refer to: a list, for which some of the levels can be different. */
interface Numbering {
  list?: string | undefined;
  readonly levels: Array<Level | undefined>;
  readonly starts: Array<number | undefined>;
}

const numberOf = (tag: string): number => Number.parseInt(attribute(tag, 'val') ?? '', 10);
const startOf = (tag: string): number => Math.min(LARGEST_NUMBER, Math.max(0, numberOf(tag) || 0));
const levelIn = (value: string | undefined): number | undefined => (value !== undefined && /^\s*[0-8]\s*$/.test(value) ? Number(value) : undefined);

class StylesReader implements XmlHandler {
  readonly wantsText = false;
  readonly styles = new Map<string, Style>();
  /** The style of the paragraphs that name none. */
  usual: string | undefined;
  language: string | undefined;
  held = 0;
  private style: Style | undefined;

  open(name: string, tag: string): boolean | void {
    const { style } = this;
    switch (name) {
      case 'style': {
        const type = attribute(tag, 'type') ?? 'paragraph';
        const id = attribute(tag, 'styleId');
        if (id === undefined || (type !== 'paragraph' && type !== 'numbering')) return false;
        this.style = { id, name: '' };
        this.styles.set(id, this.style);
        this.held += ONE_CHARS + id.length;
        if (type === 'paragraph' && /^(?:1|true|on)$/.test(attribute(tag, 'default') ?? '')) this.usual ??= id;
        return;
      }
      case 'latentStyles': case 'tblStylePr': case 'pPrChange': return false;
      case 'rPr': return style ? false : undefined;
      case 'lang': this.language ??= attribute(tag, 'val'); return;
      default:
    }
    if (!style) return;
    if (name === 'name') style.name = attribute(tag, 'val') ?? '';
    else if (name === 'basedOn') style.basedOn = attribute(tag, 'val');
    else if (name === 'outlineLvl') style.outline = numberOf(tag);
    else if (name === 'numId') style.numId = attribute(tag, 'val');
    else if (name === 'ilvl') style.level = levelIn(attribute(tag, 'val'));
  }

  close(name: string): void {
    if (name === 'style') this.style = undefined;
  }

  text(): void {}
}

/** The formats of Word that have no name of their own say how the numbers begin. */
function wayOf(custom: string): Pick<Level, 'way' | 'digits'> {
  const digits = /^\s*(0*1)\b/.exec(custom)?.[1]?.length ?? 1;
  const letters = /^\s*(?:(α)|(Α))/.exec(custom);
  return { way: letters?.[1] ? 'lowerGreek' : letters?.[2] ? 'upperGreek' : 'decimal', digits };
}

class NumberingReader implements XmlHandler {
  readonly wantsText = false;
  readonly lists = new Map<string, List>();
  readonly numberings = new Map<string, Numbering>();
  held = 0;
  private list: List | undefined;
  private numbering: Numbering | undefined;
  private level: Level | undefined;
  /** The level that is being read, or of which something is different. */
  private at: number | undefined;

  open(name: string, tag: string): boolean | void {
    const { list, numbering, level } = this;
    switch (name) {
      // What stands in the last one is for programs that don't know the other.
      case 'pPr': case 'rPr': case 'numPicBullet': case 'Fallback': return false;
      case 'abstractNum':
        this.list = { levels: [], levelOf: new Map() };
        this.lists.set(attribute(tag, 'abstractNumId') ?? '', this.list);
        this.held += ONE_CHARS;
        return;
      case 'num':
        this.numbering = { levels: [], starts: [] };
        this.numberings.set(attribute(tag, 'numId') ?? '', this.numbering);
        this.held += ONE_CHARS;
        return;
      case 'abstractNumId': if (numbering) numbering.list = attribute(tag, 'val'); return;
      case 'styleLink': if (list) list.style = attribute(tag, 'val'); return;
      case 'numStyleLink': if (list) list.sameAs = attribute(tag, 'val'); return;
      case 'lvlOverride': this.at = levelIn(attribute(tag, 'ilvl')); return;
      case 'startOverride': if (numbering && this.at !== undefined) numbering.starts[this.at] = startOf(tag); return;
      case 'lvl': {
        const at = levelIn(attribute(tag, 'ilvl')) ?? this.at;
        const levels = (numbering ?? list)?.levels;
        if (at === undefined || !levels) return false;
        this.at = at;
        this.level = { start: 0, way: 'decimal', digits: 1, label: '', isBullet: false, isInDigits: false };
        levels[at] = this.level;
        this.held += ONE_CHARS;
        return;
      }
      default:
    }
    if (!level || this.at === undefined) return;
    switch (name) {
      case 'start': level.start = startOf(tag); return;
      case 'numFmt': {
        const way = attribute(tag, 'val') ?? 'decimal';
        level.isBullet = way === 'bullet';
        level.way = way;
        if (way === 'custom') Object.assign(level, wayOf(attribute(tag, 'format') ?? ''));
        return;
      }
      case 'lvlText': {
        const label = attribute(tag, 'val') ?? '';
        level.label = label.length > LONGEST_LABEL ? `%${this.at + 1}` : label;
        this.held += level.label.length;
        return;
      }
      // The sign is a picture.
      case 'lvlPicBulletId': level.label ||= BULLET; return;
      case 'lvlRestart': level.restartsBelow = numberOf(tag); return;
      case 'isLgl': level.isInDigits = isOn(tag); return;
      case 'pStyle': list?.levelOf.set(attribute(tag, 'val') ?? '', this.at); return;
      default:
    }
  }

  close(name: string): void {
    if (name === 'lvl') this.level = undefined;
    else if (name === 'lvlOverride') this.at = undefined;
    else if (name === 'abstractNum') this.list = undefined;
    else if (name === 'num') this.numbering = undefined;
  }

  text(): void {}
}

/** How far a list has been counted in one text. */
interface Counted {
  readonly numbers: Array<number | undefined>;
  /** Whether the number of each level stands somewhere already, so that the next one is higher. */
  readonly isUsed: boolean[];
  /** Which levels each numbering has begun to count. */
  readonly begun: Set<string>;
}

/** What a style makes of a paragraph, with all it takes from the styles it is based on. */
interface Kind {
  /** The level of the heading from 1 on, or 0. */
  readonly heading: number;
  readonly numId?: string | undefined;
  readonly level?: number | undefined;
  /** The level of the list that belongs to the style. It counts more than the one that the style names. */
  readonly ownLevel?: number | undefined;
}

const NO_STYLE: Kind = { heading: 0 };

const headingAt = (outline: number): number => (outline >= 0 && outline < LEVELS ? outline + 1 : 0);

/** The heading that a style is by its name, which is the same in every language. */
function headingNamed(name: string): number | undefined {
  const level = /^\s*(?:heading ?([1-9])|title)\s*(?:,|$)/i.exec(name);
  return level ? Number(level[1] ?? 1) : undefined;
}

/** The heading that a style is which the file doesn't describe, where its id says so. */
function headingById(id: string): number {
  const level = /^(?:Heading|Title)(\d)?$/i.exec(id);
  return level ? Math.max(1, Number(level[1] ?? 1)) : 0;
}

export class WordStyles {
  /** Why there may be no numbers. */
  problem: string | undefined;
  private readonly kinds = new Map<string, Kind>();
  private readonly listsOf = new Map<Numbering, List | undefined>();
  private readonly listOfStyle = new Map<string, List>();

  private constructor(private readonly styles: StylesReader, private readonly numbers: NumberingReader) {
    for (const list of numbers.lists.values()) if (list.style !== undefined) this.listOfStyle.set(list.style, list);
  }

  /** Reads what the text refers to. */
  static async of(archive: Archive, relations: ReadonlyMap<string, Relation>): Promise<WordStyles> {
    let problem: string | undefined;
    const read = async <T extends XmlHandler & { readonly held: number }>(type: string, reader: T): Promise<T> => {
      const [path] = targetsOf(relations, type);
      if (path === undefined) return reader;
      const xml = new XmlReader(reader);
      let [length, told] = [0, 0];
      try {
        for await (const piece of archive.pieces(path)) {
          length += piece.length;
          if (length > LONGEST_PART) throw new DamagedDocument(`"${path}" in it is too long to be real.`);
          xml.push(piece);
          if (reader.held > told) archive.keeps(reader.held - told);
          told = reader.held;
        }
        if (length > 0) xml.end();
      } catch (err) {
        archive.throwIfAborted();
        if (!(err instanceof DamagedDocument)) throw err;
        problem ??= err.message;
      }
      return reader;
    };
    const styles = new WordStyles(await read('styles', new StylesReader()), await read('numbering', new NumberingReader()));
    styles.problem = problem;
    return styles;
  }

  /** Counts for one text, such as the main one or one footnote. */
  readonly starts = (): Starts => {
    const counted = new Map<List, Counted>();
    return (settings) => this.startOf(settings, counted);
  };

  private startOf(settings: ParagraphSettings, counted: Map<List, Counted>): ParagraphStart {
    const id = settings.style ?? this.styles.usual;
    const kind = id === undefined ? NO_STYLE : this.kindOf(id);
    const heading = Math.min(6, settings.outline === undefined ? kind.heading : headingAt(settings.outline)) || undefined;
    const numId = settings.numId ?? kind.numId;
    // Its number is that of the paragraph it is a part of now.
    if (settings.isJoined || numId === '0' || (numId === undefined && settings.level === undefined)) return { heading };
    const listLevel = settings.level ?? (numId === kind.numId ? kind.ownLevel : undefined) ?? kind.level ?? 0;
    const numbering = numId === undefined ? undefined : this.numbers.numberings.get(numId);
    const list = numbering && this.listOf(numbering);
    if (!list || !this.levelOf(numbering, list, listLevel)) return { heading, listLevel };
    let now = counted.get(list);
    if (!now) counted.set(list, now = { numbers: [], isUsed: [], begun: new Set() });
    const label = this.count(numbering, list, listLevel, now, `${numId} ${listLevel}`);
    if (label === '') return { heading };
    return { heading, listLevel, number: label === BULLET ? undefined : label };
  }

  /** What a style is. The styles it is based on are looked at once, however many are based on them. */
  private kindOf(id: string): Kind {
    const chain: Style[] = [];
    const isInChain = new Set<string>();
    let kind = NO_STYLE;
    for (let next: string | undefined = id; next !== undefined && !isInChain.has(next);) {
      const known = this.kinds.get(next);
      if (known) {
        kind = known;
        break;
      }
      const style = this.styles.styles.get(next);
      if (!style) {
        if (next === id) kind = { heading: headingById(id) };
        break;
      }
      isInChain.add(next);
      chain.push(style);
      next = style.basedOn;
    }
    for (const { id: own, name, outline, numId, level } of chain.reverse()) {
      const base: Kind = kind;
      const numbering = this.numbers.numberings.get(numId ?? base.numId ?? '');
      const list = numbering && this.listOf(numbering);
      kind = {
        heading: outline === undefined ? headingNamed(name) ?? base.heading : headingAt(outline),
        numId: numId ?? base.numId,
        level: level ?? base.level,
        ownLevel: list?.levelOf.get(own) ?? (numId === undefined && level === undefined ? base.ownLevel : undefined),
      };
      this.kinds.set(own, kind);
    }
    return kind;
  }

  /** The list with the levels of a numbering. */
  private listOf(numbering: Numbering): List | undefined {
    if (this.listsOf.has(numbering)) return this.listsOf.get(numbering);
    let list = this.numbers.lists.get(numbering.list ?? '');
    for (let links = 0; list?.sameAs !== undefined && links < MOST_LINKS; links += 1) {
      const named = this.numbers.numberings.get(this.styles.styles.get(list.sameAs)?.numId ?? '')?.list;
      const other: List | undefined = (named === undefined ? undefined : this.numbers.lists.get(named)) ?? this.listOfStyle.get(list.sameAs);
      if (!other || other === list) break;
      list = other;
    }
    this.listsOf.set(numbering, list);
    return list;
  }

  private levelOf(numbering: Numbering, list: List, level: number): Level | undefined {
    return numbering.levels[level] ?? list.levels[level];
  }

  /**
   * Counts one paragraph as Word does, and says what stands before it. All that refer to the same list count together. A
   * numbering that begins somewhere else does so where it is used first. A level begins again behind each level above it.
   */
  private count(numbering: Numbering, list: List, level: number, now: Counted, place: string): string {
    const { numbers, isUsed, begun } = now;
    const firstOf = (at: number): number => this.levelOf(numbering, list, at)?.start ?? 0;
    const begins = begun.has(place) ? undefined : numbering.starts[level];
    begun.add(place);
    if (begins !== undefined) numbers[level] = begins;
    else if (isUsed[level]) numbers[level] = (numbers[level] ?? 0) + 1;
    else numbers[level] ??= firstOf(level);
    isUsed[level] = true;
    for (let below = level + 1; below < LEVELS; below += 1) {
      if (level >= (list.levels[below]?.restartsBelow ?? LEVELS)) continue;
      numbers[below] = numbering.starts[below] ?? firstOf(below);
      isUsed[below] = false;
    }
    const own = this.levelOf(numbering, list, level);
    if (!own) return '';
    if (own.isBullet) return own.label.trim() === '' ? '' : BULLET;
    const inWay = (at: number): string => {
      const one = this.levelOf(numbering, list, at);
      const number = numbers[at] ??= firstOf(at);
      // The next one of that level is higher, now that this one stands here.
      isUsed[at] = true;
      if (!one || one.isBullet || one.way === 'none') return '';
      if (own.isInDigits && one.way !== 'decimalZero') return String(number);
      const said = listNumber(number, one.way, this.styles.language);
      return one.digits > 1 ? said.padStart(one.digits, '0') : said;
    };
    const label = own.label.replace(/%([1-9])/g, (_whole, at: string) => (Number(at) <= level + 1 ? inWay(Number(at) - 1) : '')).replace(/\s+/g, ' ').trim();
    return label.length > LONGEST_LABEL ? inWay(level) : label;
  }
}
