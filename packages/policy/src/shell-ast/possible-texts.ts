/**
 * Texts in which a place can stand for one of several others. After `if …; then A=rm; else A=ls; fi` the value of `A` is such a place:
 * it knows where the ways met and what it is for each of them. Two places of the same meeting go together, so nothing is taken for
 * possible that would need two ways at once. A text that is put together from others only gets their places; what it can come to is
 * worked out when somebody has to know it.
 *
 * A place is written as two characters of the private range, which a command can't contain: they are taken out of it first.
 */

/** Of a meeting, the ways that can still have been taken. One that isn't named: all of them. */
export type Ways = ReadonlyMap<number, ReadonlySet<number>>;
export const ALL_WAYS: Ways = new Map();

/** Stands in a text for something that can't be known, and for the same without quotes, which can come to any number of words. */
export const UNKNOWN = '\uE000';
export const UNKNOWN_WORDS = '\uE001';
/** In a place that stands for whole words: between two of them, and one with nothing in it. */
export const BREAK = '\uE002';
export const EMPTY = '\uE003';
/** A variable that isn't set as far as the command says, or a file that it didn't write. It always stands alone. */
export const UNSET = '\uE004';
/** Between texts that are gone through together. */
export const BETWEEN = '\uE005';

const PRIVATE_RE = /[\uE000-\uF8FF]/g;
const PLACE_RE = /[\uE100-\uEFFF]/;
export const PLACES_RE = /[\uE100-\uEFFF][\uF000-\uF7FF]/g;
/** A place that can come to any number of words, and one with a text that is not to be read again. */
const LIST_RE = /[\uE800-\uEFFF]/;
const LITERAL_RE = /[\uE700-\uE7FF]/;
const KINDS = { text: 0xe100, literal: 0xe700, list: 0xe800 } as const;
const A_ROW = 0x800;

/** No text of the command or from outside can be taken for a mark. */
export const withoutMarks = (text: string): string => text.replace(PRIVATE_RE, '\uFFFD');
export const hasPlaces = (text: string): boolean => PLACE_RE.test(text);
export const isList = (text: string): boolean => LIST_RE.test(text);
export const isLiteral = (text: string): boolean => LITERAL_RE.test(text);
const varies = (text: string): boolean => text === '' || text.includes(BREAK) || text.includes(EMPTY) || LIST_RE.test(text);

/** One word as it stands among several. */
export const asItem = (word: string): string => (LIST_RE.test(word) || (word !== '' && !PLACE_RE.test(word)) ? word : `${EMPTY}${word}`);
export const joined = (words: readonly string[]): string => words.map(asItem).join(BREAK);
/** The words of a text that `joined` has made, once nothing in it is open any more. */
export const wordsOf = (text: string): string[] => text.split(BREAK).filter((word) => word !== '').map((word) => word.replaceAll(EMPTY, ''));

/** They hold nothing that could be overwritten. */
const IDLE_DEVICES = ['null', 'zero', 'full', 'random', 'urandom', 'stdin', 'stdout', 'stderr', 'tty'];
/** What the never-run list is about, in the words of a command or in a text given to it. */
export const MATTERS_RE = new RegExp(`(?<![\\w-])(?:rm|rmtree|rmsync|chmod|tee|dd|find|mkfs[\\w.]*)(?![\\w-])|/dev/(?!fd/|(?:${IDLE_DEVICES.join('|')})(?![\\w./-]))`, 'i');
/** A dash with letters, or root or home: with these such a command does most. */
const DOES_MOST_RE = /(?:^|[\s;&|(])(?:-[a-z]*r[a-z]*|[/~*.]+|\/home\/[^/\s]*)(?:$|[\s;&|)])/i;
/** What such a word can begin or end with when it is put together. */
const BEGINS_ONE_RE = /(?:^|[^\w-])(?:r|rmt\w*|rms\w*|c|ch|chm|chmo|t|te|d|f|fi|fin|m|mk|mkf|\/d|\/de|\/dev|-[a-z]*)$|(?:^|[\s;&|(])\/$/i;
const ENDS_ONE_RE = /^(?:(?:m|mtree|msync|tree|sync|hmod|mod|od|d|ee|e|ind|nd|kfs|fs|s|dev\/|ev\/|v\/)(?![\w-])|\/(?:$|[\s;&|)]))/i;
/** Without one of these in it nothing matches the pattern for the names, which takes far longer. */
const NAMED_INSIDE_RE = /rm|chmod|tee|dd|find|mkfs|\/dev\//i;
/** A value that can be part of such a command. What takes no time is asked first. */
const canBePart = (text: string): boolean =>
  DOES_MOST_RE.test(text) || ENDS_ONE_RE.test(text) || BEGINS_ONE_RE.test(text.slice(-BEGINNING)) || (NAMED_INSIDE_RE.test(text) && MATTERS_RE.test(text));
/** What the name of such a program, or of a device, can begin or end with. */
const PART_OF_A_NAME_RE = /(?:^|[^\w-])(?:r|rmt\w*|rms\w*|c|ch|chm|chmo|t|te|d|f|fi|fin|m|mk|mkf|\/d|\/de|\/dev)$|^(?:m|mtree|msync|tree|sync|hmod|mod|od|d|ee|e|ind|nd|kfs|fs|s|dev\/|ev\/|v\/)(?![\w-])/i;
export const isPartOfAName = (text: string): boolean => PART_OF_A_NAME_RE.test(text) || MATTERS_RE.test(text);
/** It can be part of what is never run, or it decides how the text around it is read. */
const isTelling = (text: string): boolean =>
  text === '' || /^\W+$|[$`'"\\]/.test(text) || canBePart(text);

/** Up to so many ways to fill the places of a text are all gone through; of more, one of those that are alike, up to the second number. */
export const ALL_TRIED = 32;
export const MOST_TRIED = 1_024;
/** So many different results of a change to a text are kept apart. */
const RESULTS_KEPT = 64;
/** How deep places stand within each other. Beyond that only what they can be is kept, not what goes together; beyond the first as well when that is little. */
const SHALLOW = 6;
const MAX_DEPTH = 24;
const FEW = 32;
const FEW_CHARS = 2_048;
/** What can stand between the parts of a text that was put together piece by piece. What ends a command comes before what ends a word. */
const SEPARATORS = ['\n', ';', ' ', '\t', ',', ':'];
const MAX_FLAT = 256;
const MAX_FLAT_CHARS = 8_192;
const FACTORED_FROM = 64;
/** So many different words are looked at together. */
const MOST_WORDS = 8_192;
/** So much of a beginning or an end is looked at. */
const BEGINNING = 200;
const SECOND_RE = /[\uF000-\uF7FF]/;

const PIECES_RE = /[\uE100-\uEFFF][\uF000-\uF7FF]|[^\uE100-\uEFFF]+/g;
/** Places by themselves and what stands between them. */
const piecesIn = (text: string): readonly string[] => text.match(PIECES_RE) ?? [];
const PIECES_AND_BREAKS_RE = /[\uE100-\uEFFF][\uF000-\uF7FF]|\uE002|[^\uE002\uE100-\uEFFF]+/g;

/**
 * The words that a text can come to, without what goes together: `alone` where there is no break in it, otherwise what stands before
 * the first one, between two of them and behind the last.
 */
interface Parts {
  readonly alone: ReadonlySet<string>;
  readonly first: ReadonlySet<string>;
  readonly inner: ReadonlySet<string>;
  readonly last: ReadonlySet<string>;
}
const NONE: ReadonlySet<string> = new Set();
const NOTHING: ReadonlySet<string> = new Set(['']);
const isNothing = (texts: ReadonlySet<string>): boolean => texts.size === 1 && texts.has('');
const isMore = (texts: ReadonlySet<string>): boolean => texts.size > (texts.has('') ? 1 : 0);

function partsAsTheyAre(text: string): Parts {
  if (!text.includes(BREAK)) return { alone: new Set([text]), first: NONE, inner: NONE, last: NONE };
  const words = text.split(BREAK);
  return { alone: NONE, first: new Set([words[0]!]), inner: new Set(words.slice(1, -1)), last: new Set([words.at(-1)!]) };
}

function withoutOpenQuotes(text: string, isUnknown: (mark: string) => boolean): string {
  let from = -1;
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i]!;
    if (from >= 0 ? char === text[from] : char === '"' || char === "'") from = from >= 0 ? -1 : i;
    else if (char === '\\' && text[from] !== "'") i += 1;
  }
  if (from < 0) return text;
  const inside = text.slice(from + 1);
  return inside.includes(UNKNOWN) || (inside.match(PLACES_RE) ?? []).some(isUnknown) ? `${text.slice(0, from)}${inside}` : text;
}

interface Place {
  readonly mark: string;
  readonly meeting: number;
  /** What it is for each way of the meeting. */
  readonly options: readonly string[];
  readonly isList: boolean;
  readonly depth: number;
  readonly changed: Map<string, string>;
  readonly answers: Map<string, boolean>;
  readonly leadsTo: Map<number, readonly number[]>;
  shape?: number;
  few?: ReadonlySet<string> | null;
  flat?: ReadonlySet<string>;
  parts?: Parts | null;
}

export interface Group {
  readonly option: string;
  readonly ways: ReadonlySet<number>;
}

/** What kind an option is where one of each kind is enough. Nothing: it is looked at for itself. */
export type Alike = (option: string) => string | undefined;

/** Goes from character to character to the words that matter. A state is how far one of them has come, and how far a device has. */
const FOUND = -1;
const START = 0;
const SPENT = 1;
interface Step {
  readonly next: Map<string, number>;
  isEnd: boolean;
}
function treeOf(words: readonly string[], front: number): Step[] {
  const tree = Array.from({ length: front }, (): Step => ({ next: new Map(), isEnd: false }));
  for (const word of words) {
    let at = START;
    for (const char of word) {
      const known = tree[at]!.next.get(char);
      if (known === undefined) tree.push({ next: new Map(), isEnd: false });
      tree[at]!.next.set(char, at = known ?? tree.length - 1);
    }
    tree[at]!.isEnd = true;
  }
  return tree;
}
const TREE = treeOf(['rm', 'rmtree', 'rmsync', 'chmod', 'tee', 'dd', 'find', 'mkfs'], 2);
const DEVICE_TREE = treeOf(['fd/', ...IDLE_DEVICES].map((name) => `/dev/${name}`), 1);
/** From here on it is a device, whatever comes next, and here it is what is open already. */
const IS_DEVICE = '/dev/'.length;
const IS_OPEN_ALREADY = '/dev/fd/'.length;
const stateOf = (word: number, device: number): number => word * 128 + device;
const isLeftOpen = (state: number): boolean => TREE[state >> 7]!.isEnd || ((state & 127) >= IS_DEVICE && !DEVICE_TREE[state & 127]!.isEnd);
const steps = new Map<string, readonly number[]>();

function stepsFrom(state: number, given: string): readonly number[] {
  const key = `${state}${given}`;
  const known = steps.get(key);
  if (known) return known;
  const char = given.toLowerCase();
  const [word, device] = [state >> 7, state & 127];
  const next = DEVICE_TREE[device]!.next.get(char);
  let after: number[];
  if (char === EMPTY) after = [state];
  else if (device >= IS_DEVICE && next === undefined && (!DEVICE_TREE[device]!.isEnd || /[\w./-]/.test(char))) after = [FOUND];
  else {
    const nextDevice = next === IS_OPEN_ALREADY ? 0 : next ?? DEVICE_TREE[0]!.next.get(char) ?? 0;
    if (/[\w-]/.test(char)) {
      const next = TREE[word]!.next.get(char) ?? SPENT;
      after = [next !== SPENT && TREE[next]!.isEnd && char === 's' ? FOUND : stateOf(next, nextDevice)];
    } else if (TREE[word]!.isEnd) after = [FOUND];
    // A quote can be part of the text or be taken out of it.
    else after = /['"\\]/.test(char) ? [stateOf(START, nextDevice), state] : [stateOf(START, nextDevice)];
  }
  // Few are ever met; a text with thousands of different characters shouldn't fill the memory.
  if (steps.size < 20_000) steps.set(key, after);
  return after;
}

export class PossibleTexts {
  /** Something that can matter was left out because there was too much of it. */
  isCut = false;
  private readonly places: Place[] = [];
  private readonly literals: string[] = [];
  private readonly known = new Map<string, string>();
  private readonly shapes = new Map<string, number>();
  private meetings = 0;

  constructor(private readonly spend: (chars: number) => void) {}

  /** A new meeting of ways. */
  meeting(): number {
    return this.meetings += 1;
  }

  /** A text that goes into a command as it is, whatever is in it. */
  literal(text: string): string {
    this.literals.push(text);
    return this.markOf('literal', this.literals.length - 1);
  }

  private markOf(kind: keyof typeof KINDS, number: number): string {
    return String.fromCharCode(KINDS[kind] + Math.floor(number / A_ROW), 0xf000 + (number % A_ROW));
  }

  private placeOf(mark: string): Place {
    const first = mark.charCodeAt(0);
    return this.places[(first - (first >= KINDS.list ? KINDS.list : KINDS.text)) * A_ROW + mark.charCodeAt(1) - 0xf000]!;
  }

  literalOf(text: string, at: number): string {
    return this.literals[(text.charCodeAt(at) - KINDS.literal) * A_ROW + text.charCodeAt(at + 1) - 0xf000] ?? '';
  }

  /** Where the first place of a text stands. */
  placeIn(text: string, from = 0): number {
    const at = text.slice(from).search(PLACE_RE);
    return at < 0 ? -1 : from + at;
  }

  meetingAt(text: string, at: number): { readonly meeting: number; readonly count: number } {
    const { meeting, options } = this.placeOf(text.slice(at, at + 2));
    return { meeting, count: options.length };
  }

  /** What the place there can be, given what is settled already, with the ways that lead to it. */
  groupsAt(text: string, at: number, ways: Ways): Group[] {
    if (isLiteral(text[at]!)) return [{ option: this.literalOf(text, at), ways: new Set() }];
    const { meeting, options } = this.placeOf(text.slice(at, at + 2));
    const open = ways.get(meeting);
    const groups = new Map<string, Set<number>>();
    options.forEach((option, way) => {
      if (open && !open.has(way)) return;
      const same = groups.get(option);
      if (same) same.add(way);
      else groups.set(option, new Set([way]));
    });
    return [...groups].map(([option, own]) => ({ option, ways: own }));
  }

  narrowed(ways: Ways, text: string, at: number, own: ReadonlySet<number>): Ways {
    return isLiteral(text[at]!) ? ways : new Map(ways).set(this.placeOf(text.slice(at, at + 2)).meeting, own);
  }

  /** The text for each way of the meeting. With `asWholeWords` each of them is as many words as stand in it. */
  either(meeting: number, given: readonly string[], asWholeWords = false): string {
    const [first = ''] = given;
    if (given.every((option) => option === first)) return first;
    let options = given.map((option, way) => (!hasPlaces(option) ? option : option.replace(PLACES_RE, (mark) => {
      if (isLiteral(mark)) return mark;
      const place = this.placeOf(mark);
      return place.meeting === meeting ? place.options[way] ?? mark : mark;
    })));
    const [one = ''] = options;
    if (options.every((option) => option === one)) return one;
    let front = '';
    let back = '';
    if (!options.includes(UNSET) && options.some((option) => option.length > FACTORED_FROM || hasPlaces(option))) {
      [front, options, back] = this.apart(options);
    }
    const isOfWords = asWholeWords && options.some(varies);
    const chars = options.reduce((sum, option) => sum + option.length, 0);
    this.spend(chars);
    const key = chars < 400 ? `${meeting}${isOfWords ? 'w' : 't'}${options.join('\0')}` : undefined;
    const known = key === undefined ? undefined : this.known.get(key);
    if (known !== undefined) return `${front}${known}${back}`;
    let depth = 1;
    for (const option of options) if (hasPlaces(option)) for (const mark of option.match(PLACES_RE) ?? []) depth = Math.max(depth, isLiteral(mark) ? 1 : this.placeOf(mark).depth + 1);
    const all = depth <= SHALLOW ? undefined : this.fewOf(options) ?? (depth > MAX_DEPTH ? this.flatOf(options) : undefined);
    const mark = !all ? this.add({ meeting, options, isList: isOfWords, depth })
      : all.size < 2 ? [...all][0] ?? '' : this.add({ meeting: this.meeting(), options: [...all], isList: isOfWords, depth: 2 });
    if (key !== undefined) this.known.set(key, mark);
    return `${front}${mark}${back}`;
  }

  private add({ meeting, options, isList: isOfWords, depth }: Pick<Place, 'meeting' | 'options' | 'isList' | 'depth'>): string {
    const mark = this.markOf(isOfWords ? 'list' : 'text', this.places.length);
    this.places.push({ mark, meeting, options, isList: isOfWords, depth, changed: new Map(), answers: new Map(), leadsTo: new Map() });
    return mark;
  }

  /** What all of them begin and end with stands beside the place. */
  private apart(options: readonly string[]): [string, string[], string] {
    const [first = ''] = options;
    let front = first.length;
    for (const option of options) {
      let at = 0;
      while (at < front && at < option.length && option[at] === first[at]) at += 1;
      front = at;
    }
    if (front > 0 && hasPlaces(first[front - 1]!)) front -= 1;
    let back = Math.min(...options.map((option) => option.length)) - front;
    for (const option of options) {
      let count = 0;
      while (count < back && option[option.length - 1 - count] === first[first.length - 1 - count]) count += 1;
      back = count;
    }
    if (back > 0 && /[\uF000-\uF7FF]/.test(first[first.length - back]!)) back -= 1;
    return [first.slice(0, front), options.map((option) => option.slice(front, option.length - back)), first.slice(first.length - back)];
  }

  /** All that such a place can be, without what goes together. Nothing when it isn't little. */
  private fewOf(options: readonly string[]): ReadonlySet<string> | undefined {
    const all = new Set<string>();
    let chars = 0;
    for (const option of new Set(options)) {
      let texts = [''];
      for (const piece of piecesIn(option)) {
        let own: Iterable<string> = [piece];
        if (hasPlaces(piece) && !isLiteral(piece)) {
          const place = this.placeOf(piece);
          place.few ??= this.fewOf(place.options) ?? null;
          if (!place.few || texts.length * place.few.size > FEW) return undefined;
          own = place.few;
        }
        texts = texts.flatMap((front) => [...own].map((back) => front + back));
      }
      for (const text of texts) if (!all.has(text)) {
        all.add(text);
        chars += text.length;
      }
      if (all.size > FEW || (all.size > 2 && chars > FEW_CHARS)) return undefined;
    }
    this.spend(chars);
    return all;
  }

  /** The same for more. Of those that can't matter a few are enough. */
  private flatOf(options: readonly string[]): ReadonlySet<string> {
    const all = new Set<string>();
    const isTooMuch = (count: number, chars: number): boolean => count > MAX_FLAT || (count > FEW && chars > MAX_FLAT_CHARS);
    let others = 0;
    let chars = 0;
    const different = new Set(options);
    for (const option of different) {
      let texts: ReadonlySet<string> = NOTHING;
      let ofThis = 0;
      for (const piece of piecesIn(option)) {
        const own: Iterable<string> = !hasPlaces(piece) || isLiteral(piece) ? [piece] : this.flatPlace(piece);
        const next = new Set<string>();
        ofThis = 0;
        for (const front of texts) for (const back of own) {
          next.add(front + back);
          ofThis += front.length + back.length;
        }
        texts = next;
        if (isTooMuch(texts.size, ofThis)) break;
      }
      this.spend(ofThis / 10);
      if (isTooMuch(texts.size, ofThis)) {
        for (const text of this.loosened(option)) all.add(text);
        continue;
      }
      for (const text of texts) {
        if (all.has(text)) continue;
        const isOne = this.canTell(text);
        if (!isOne && (others += 1) > ALL_TRIED) continue;
        all.add(text);
        chars += text.length;
      }
      if (isTooMuch(all.size, chars) && different.size > 1) return new Set([...different].flatMap((each) => (hasPlaces(each) ? this.loosened(each) : each)));
    }
    return all;
  }

  private loosened(text: string): readonly string[] {
    if (!this.any(text, 'unset', (piece) => piece === UNSET)) return [this.loose(text)];
    return [UNSET, this.loose(this.over(text, 'known', (piece) => piece.replaceAll(UNSET, '')))];
  }

  private flatPlace(mark: string): ReadonlySet<string> {
    const place = this.placeOf(mark);
    return place.flat ??= this.flatOf(place.options);
  }

  /** Whether there are too many ways to fill its places to go through all of them. */
  isMany(text: string, most = ALL_TRIED): boolean {
    let count = 0;
    for (const _ of this.alternatives(text, ALL_WAYS)) if ((count += 1) > most) return true;
    return false;
  }

  /** Every line or word that can be in a text of which there are too many, each of them there or not, whatever goes together. */
  private loose(text: string): string {
    if (isList(text) || text.includes(BREAK)) {
      const after = this.looseBetween(text, BREAK);
      if (after !== undefined) return after;
    } else {
      const separators = SEPARATORS.filter((each) => this.any(text, `has ${each}`, (piece) => piece.includes(each)));
      for (const separator of separators) {
        const after = this.looseBetween(this.over(text, `between ${separator}`, (piece) => piece.replaceAll(separator, BREAK), true), separator);
        if (after !== undefined) return after;
      }
      const words = separators.length === 0 ? this.fewWords(this.wordsIn(text)) : undefined;
      if (words) return this.either(this.meeting(), this.canBeEmpty(text) ? [...words, ''] : words);
    }
    // Neither of them can be told any more: the name of a program that matters, and what it would do most with.
    this.isCut ||= this.canMatter(text) || this.any(text, 'most', (piece) => /^(?:[/~]|-[a-z]*r[a-z]*)$/i.test(piece));
    return UNKNOWN;
  }

  /** What it begins and ends with, which can be joined to what stands around it, and in between each word that can be there or not. */
  private looseBetween(text: string, separator: string): string | undefined {
    const parts = this.partsOf(text);
    const [alone, first, inner, last] = [parts?.alone, parts?.first, parts?.inner, parts?.last].map((words) => this.fewWords(words));
    if (!alone || !first || !inner || !last) return undefined;
    const isOfWords = separator === BREAK;
    const either = (options: readonly string[]): string => this.either(this.meeting(), options, isOfWords);
    const several = first.length === 0 ? [] : [`${either(first.map((word) => `${word}${separator}`))}${inner.map((word) => either([`${word}${separator}`, ''])).join('')}${either(last)}`];
    return either([...alone, ...several]);
  }

  /** Its lines or words, each there or not. Nothing when there are too many of them as well. */
  looseLines(text: string): string | undefined {
    const words = this.fewWords(this.wordsIn(this.over(text, 'between \n', (piece) => piece.replaceAll('\n', BREAK), true)));
    return words?.map((word) => this.either(this.meeting(), [`${word}\n`, ''])).join('');
  }

  looseWords(text: string): readonly string[] | undefined {
    return this.fewWords(this.wordsIn(text))?.map((word) => this.either(this.meeting(), [`${BREAK}${word}${BREAK}`, BREAK], true));
  }

  /** Of very many words, those that can be part of what is never run, and one that isn't known for the others. */
  private fewWords(given: ReadonlySet<string> | undefined): readonly string[] | undefined {
    if (!given || given.size <= MAX_FLAT) return given && [...given];
    const few = [...given].filter(this.canBePart);
    return few.length <= MAX_FLAT ? [...few, UNKNOWN] : undefined;
  }

  /** All the words it can come to, whichever of them go together. Nothing when there are too many. */
  wordsIn(text: string): ReadonlySet<string> | undefined {
    const parts = this.partsOf(text);
    if (!parts) return undefined;
    const words = new Set<string>();
    for (const own of [parts.alone, parts.first, parts.inner, parts.last]) for (const word of own) if (word !== '') words.add(word.replaceAll(EMPTY, ''));
    return words;
  }

  private partsOf(text: string): Parts | undefined {
    let alone: ReadonlySet<string> = NOTHING;
    let first: ReadonlySet<string> = NONE;
    let last = new Set<string>();
    const inner = new Set<string>();
    for (const piece of piecesIn(text)) {
      const own = !hasPlaces(piece) ? partsAsTheyAre(piece) : isLiteral(piece) ? this.partsOf(this.literalOf(piece, 0)) : this.partsOfPlace(piece);
      if (!own) return undefined;
      const pairs = alone.size * (own.alone.size + own.first.size) + last.size * (own.first.size + (isNothing(own.alone) ? 0 : own.alone.size));
      this.spend(pairs * 4);
      if (pairs > MOST_WORDS || inner.size > MOST_WORDS) return undefined;
      const each = (fronts: ReadonlySet<string>, backs: ReadonlySet<string>, into: Set<string>): Set<string> => {
        for (const front of fronts) for (const back of backs) into.add(front + back);
        return into;
      };
      each(last, own.first, inner);
      for (const word of own.inner) inner.add(word);
      if (own.first.size > 0) first = each(alone, own.first, new Set(first));
      if (!isNothing(own.alone)) {
        last = each(last, own.alone, new Set());
        alone = each(alone, own.alone, new Set());
      }
      for (const word of own.last) last.add(word);
    }
    return { alone, first, inner, last };
  }

  private partsOfPlace(mark: string): Parts | undefined {
    const place = this.placeOf(mark);
    if (place.parts === undefined) {
      const all = { alone: new Set<string>(), first: new Set<string>(), inner: new Set<string>(), last: new Set<string>() };
      let isAll = true;
      for (const option of new Set(place.options)) {
        const own = this.partsOf(option);
        if (!own) { isAll = false; break; }
        for (const kind of ['alone', 'first', 'inner', 'last'] as const) for (const word of own[kind]) all[kind].add(word);
      }
      place.parts = isAll ? all : null;
    }
    return place.parts ?? undefined;
  }

  /**
   * What `joined` has made as a list again. Where something is open in it, it is cut where no word can reach across, whatever the
   * places come to: such an entry is one word, or any number of them.
   */
  entriesOf(text: string): string[] {
    if (!hasPlaces(text)) return wordsOf(text);
    const pieces = [...text.matchAll(PIECES_AND_BREAKS_RE)].map(([piece]) => piece);
    if (pieces.length < 2) return [text];
    const parts = pieces.map((piece): Parts | undefined => (piece === BREAK ? { alone: NONE, first: NOTHING, inner: NONE, last: NOTHING } : hasPlaces(piece) ? this.partsOf(piece) : partsAsTheyAre(piece)));
    const reachesBack: boolean[] = [];
    for (let i = pieces.length - 1; i >= 0; i -= 1) {
      const own = parts[i];
      reachesBack[i] = !own || isMore(own.alone) || isMore(own.first) || (own.alone.has('') && (reachesBack[i + 1] ?? false));
    }
    const segments: string[] = [];
    let open = '';
    let reachesOn = false;
    pieces.forEach((piece, i) => {
      if (open !== '' && !(reachesOn && reachesBack[i])) {
        segments.push(open);
        open = '';
      }
      if (piece !== BREAK) open += piece;
      const own = parts[i];
      reachesOn = !own || isMore(own.alone) || isMore(own.last) || (own.alone.has('') && reachesOn);
    });
    if (open !== '') segments.push(open);
    return segments.map((segment) => (isList(segment) ? segment : segment.replaceAll(EMPTY, '')));
  }

  /** Everything a text can come to. With `alike` only one option of each kind is put in. */
  *alternatives(text: string, given: Ways, alike?: Alike): Generator<readonly [string, Ways]> {
    const open = [{ done: '', rest: text, ways: given }];
    for (let next = open.pop(); next; next = open.pop()) {
      const { done, rest, ways } = next;
      const at = rest.search(PLACE_RE);
      if (at < 0) {
        yield [done + rest, ways];
        continue;
      }
      const groups = this.wanted(this.groupsAt(rest, at, ways), alike);
      const front = done + rest.slice(0, at);
      const back = rest.slice(at + 2);
      this.spend(rest.length);
      for (let i = groups.length - 1; i >= 0; i -= 1) {
        const { option, ways: own } = groups[i]!;
        open.push({ done: front, rest: option + back, ways: groups.length > 1 || alike ? this.narrowed(ways, rest, at, own) : ways });
      }
    }
  }

  /** One of each kind, and those that are none. */
  wanted(groups: Group[], alike: Alike | undefined): Group[] {
    if (!alike || groups.length < 2) return groups;
    const seen = new Set<string>();
    return groups.filter(({ option }) => {
      const kind = alike(option);
      if (kind === undefined) return true;
      const isNew = !seen.has(kind);
      seen.add(kind);
      return isNew;
    });
  }

  /** Whether it can be part of what is never run. */
  readonly canTell = (option: string): boolean => this.any(option, 'telling', isTelling);
  /** The same without what only decides how the text around it is read. */
  readonly canBePart = (option: string): boolean => this.any(option, 'part', canBePart);
  /** What can't is like any other that can't. */
  readonly byTelling: Alike = (option) => (this.canTell(option) ? undefined : 'other');

  /** Every different text it can come to; of very many, those that can matter. */
  textsOf(text: string, ways: Ways, most = MOST_TRIED): ReadonlySet<string> {
    const texts = new Set<string>();
    if (!hasPlaces(text)) return texts.add(text);
    let count = 0;
    for (const [each] of this.alternatives(text, ways)) {
      count += 1;
      if (count > Math.min(ALL_TRIED, most)) break;
      texts.add(each);
    }
    if (count <= Math.min(ALL_TRIED, most)) return texts;
    texts.clear();
    count = 0;
    for (const [each] of this.alternatives(text, ways, this.byTelling)) {
      count += 1;
      if (count > most) {
        this.isCut ||= this.canMatter(text);
        break;
      }
      texts.add(each);
    }
    return texts;
  }

  /** What `change` makes of each text that it can be. */
  mapped(text: string, given: Ways, change: (text: string, ways: Ways) => string, asWholeWords = false): string {
    if (!hasPlaces(text)) return change(text, given);
    const isMany = this.isMany(text, RESULTS_KEPT);
    if (isMany) {
      // What goes together is left out when the different texts are few.
      const all = [...this.flatOf([text])];
      return this.either(this.meeting(), all.map((each) => {
        if (!hasPlaces(each)) return change(each, given);
        this.isCut ||= this.canMatter(each);
        return asWholeWords ? UNKNOWN_WORDS : UNKNOWN;
      }), asWholeWords);
    }
    const go = (each: string, ways: Ways): string => {
      this.spend(each.length);
      const at = each.search(PLACE_RE);
      if (at < 0) return change(each, ways);
      const all = this.groupsAt(each, at, ways);
      const put = (option: string): string => each.slice(0, at) + option + each.slice(at + 2);
      if (all.length === 1) return go(put(all[0]!.option), ways);
      const { meeting, count } = this.meetingAt(each, at);
      const results: string[] = [];
      let some = UNKNOWN;
      for (const { option, ways: own } of all) {
        some = go(put(option), this.narrowed(ways, each, at, own));
        for (const way of own) results[way] = some;
      }
      // The ways that can't have been taken here are like any other.
      return this.either(meeting, Array.from({ length: count }, (_, way) => results[way] ?? some), asWholeWords);
    };
    return go(text, given);
  }

  /** The same for several texts at once. */
  together(texts: readonly string[], ways: Ways, change: (texts: readonly string[]) => string, asWholeWords = false): string {
    return texts.some(hasPlaces) ? this.mapped(texts.join(BETWEEN), ways, (joint) => change(joint.split(BETWEEN)), asWholeWords) : change(texts);
  }

  /** A change that can be made piece by piece, wherever the pieces are cut. `key` names it. */
  over(text: string, key: string, change: (piece: string) => string, asWholeWords?: boolean): string {
    if (!hasPlaces(text)) return change(text);
    return text.replace(/([\uE100-\uEFFF][\uF000-\uF7FF])|[^\uE100-\uEFFF]+/g, (piece, mark: string | undefined) => {
      if (mark === undefined) return change(piece);
      if (isLiteral(mark)) return this.over(this.literalOf(mark, 0), key, change, asWholeWords);
      const place = this.placeOf(mark);
      const known = place.changed.get(key);
      if (known !== undefined) return known;
      const options = place.options.map((option) => this.over(option, key, change, asWholeWords));
      const isOfWords = asWholeWords ?? place.isList;
      const isSame = options.every((option, way) => option === place.options[way]) && place.isList === (isOfWords && options.some(varies));
      const after = isSame ? mark : this.either(place.meeting, options, isOfWords);
      place.changed.set(key, after);
      return after;
    });
  }

  /** Where quotes are open at the end of it and something that isn't known stands in them, they are taken to end there. */
  closed(given: string): string {
    if (!/["']/.test(given) && !hasPlaces(given)) return given;
    const text = withoutOpenQuotes(given, (mark) => !isLiteral(mark) && this.any(mark, 'unknown', (piece) => piece.includes(UNKNOWN)));
    return text.replace(PLACES_RE, (mark) => {
      if (isLiteral(mark) || !this.any(mark, 'quote', (piece) => /["']/.test(piece))) return mark;
      const { changed } = this.placeOf(mark);
      const after = changed.get('closed') ?? this.changed(mark, (option) => this.closed(option), isList(mark));
      changed.set('closed', after);
      return after;
    });
  }

  /** The place with what comes of each of its options. */
  changed(mark: string, change: (option: string) => string, asWholeWords = false): string {
    const { meeting, options } = this.placeOf(mark);
    return this.either(meeting, options.map(change), asWholeWords);
  }

  /** Whether that is so for all of its options as they are. `key` names the question. */
  every(mark: string, key: string, test: (option: string) => boolean): boolean {
    const { options, answers } = this.placeOf(mark);
    const answer = answers.get(key) ?? options.every(test);
    answers.set(key, answer);
    return answer;
  }

  /** Whether that is so for one of the pieces it can have. `key` names the question. */
  any(text: string, key: string, test: (piece: string) => boolean): boolean {
    if (!hasPlaces(text)) return test(text);
    for (const piece of piecesIn(text)) {
      if (!hasPlaces(piece) ? test(piece) : isLiteral(piece) ? this.any(this.literalOf(piece, 0), key, test) : this.some(piece, key, (option) => this.any(option, key, test))) return true;
    }
    return false;
  }

  private some(mark: string, key: string, test: (option: string) => boolean): boolean {
    const { options, answers } = this.placeOf(mark);
    const answer = answers.get(key) ?? options.some(test);
    answers.set(key, answer);
    return answer;
  }

  /** Every piece it can have, as it is written. Nothing when there are too many. */
  piecesOf(text: string): readonly string[] | undefined {
    const pieces = new Set<string>();
    const seen = new Set<string>();
    const open = [text];
    for (let next = open.pop(); next !== undefined; next = open.pop()) {
      this.spend(next.length);
      for (const piece of piecesIn(next)) {
        if (!hasPlaces(piece)) pieces.add(piece);
        else if (!seen.has(piece)) {
          seen.add(piece);
          open.push(...isLiteral(piece) ? [this.literalOf(piece, 0)] : new Set(this.placeOf(piece).options));
        }
      }
      if (pieces.size > MOST_WORDS) return undefined;
    }
    return [...pieces];
  }

  /** Whether it can come to nothing at all. */
  canBeEmpty(given: string): boolean {
    const text = given.includes(BREAK) ? given.replaceAll(BREAK, '') : given;
    if (text === '' || text === UNSET) return true;
    if (!hasPlaces(text[0]!) || text.replace(PLACES_RE, '') !== '') return false;
    for (const mark of text.match(PLACES_RE) ?? []) if (isLiteral(mark) || !this.some(mark, 'empty', (option) => this.canBeEmpty(option))) return false;
    return true;
  }

  /** Whether it can begin like that; not when it comes to nothing. `key` names the question. */
  canBegin(text: string, key: string, test: (beginning: string) => boolean): boolean {
    for (let at = 0; at < text.length; at += 2) {
      if (!hasPlaces(text[at]!)) return test(text.slice(at, at + BEGINNING));
      const mark = text.slice(at, at + 2);
      if (isLiteral(mark) ? this.canBegin(this.literalOf(mark, 0), key, test) : this.some(mark, `begins ${key}`, (option) => this.canBegin(option, key, test))) return true;
      if (!this.canBeEmpty(mark)) return false;
    }
    return false;
  }

  /** The same for its end. */
  canEnd(text: string, key: string, test: (end: string) => boolean): boolean {
    for (let at = text.length; at > 0; at -= 2) {
      if (!SECOND_RE.test(text[at - 1]!)) return test(text.slice(Math.max(0, at - BEGINNING), at));
      const mark = text.slice(at - 2, at);
      if (isLiteral(mark) ? this.canEnd(this.literalOf(mark, 0), key, test) : this.some(mark, `ends ${key}`, (option) => this.canEnd(option, key, test))) return true;
      if (!this.canBeEmpty(mark)) return false;
    }
    return false;
  }

  /** Whether one of the words that matter can come of it, in whatever way it is put together. */
  canMatter(text: string): boolean {
    if (MATTERS_RE.test(text)) return true;
    if (!hasPlaces(text)) return false;
    const states = this.statesAfter(text, [START]);
    return states.includes(FOUND) || states.some(isLeftOpen);
  }

  private statesAfter(text: string, given: readonly number[]): readonly number[] {
    this.spend(text.length);
    let states = given;
    for (let i = 0; i < text.length && !states.includes(FOUND); i += 1) {
      const char = text[i]!;
      let next: readonly number[];
      if (!hasPlaces(char)) next = states.length === 1 ? stepsFrom(states[0]!, char) : states.flatMap((state) => stepsFrom(state, char));
      else {
        next = states.flatMap((state) => this.leadsTo(text, i, state));
        i += 1;
      }
      states = next.length > 1 ? [...new Set(next)] : next;
    }
    return states.includes(FOUND) ? [FOUND] : states;
  }

  private leadsTo(text: string, at: number, state: number): readonly number[] {
    if (isLiteral(text[at]!)) return this.statesAfter(this.literalOf(text, at), [state]);
    const { options, leadsTo } = this.placeOf(text.slice(at, at + 2));
    const known = leadsTo.get(state);
    if (known) return known;
    const after = new Set<number>();
    for (const option of new Set(options)) for (const each of this.statesAfter(option, [state])) after.add(each);
    const all = after.has(FOUND) ? [FOUND] : [...after];
    leadsTo.set(state, all);
    return all;
  }

  /** The same for two texts that can come to the same in the same way, whatever meeting it is because of. */
  shapeOf(text: string): string {
    return !hasPlaces(text) ? text : text.replace(PLACES_RE, (mark) => {
      if (isLiteral(mark)) return this.shapeOf(this.literalOf(mark, 0));
      const place = this.placeOf(mark);
      if (place.shape === undefined) {
        place.few ??= this.fewOf(place.options) ?? null;
        const key = place.few ? [...place.few].sort().join('\0') : place.options.map((option) => this.shapeOf(option)).join('\0');
        place.shape = this.shapes.get(key) ?? this.shapes.size;
        this.shapes.set(key, place.shape);
      }
      return `\u0001${place.shape}\u0002`;
    });
  }
}
