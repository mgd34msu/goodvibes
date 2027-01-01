/**
 * Texts in which a place can stand for one of several others. After `if …; then A=rm; else A=ls; fi` the value of `A` is such a place:
 * it knows where the ways met and what it is for each of them. Two places of the same meeting go together, so nothing is taken for
 * possible that would need two ways at once. A text that is put together from others only gets their places; what it can come to is
 * worked out when somebody has to know it.
 *
 * A place is written as two characters of the private range, which a command can't contain: they are taken out of it first.
 */

import { SHELL_RESERVED_WORDS } from './quoting.ts';

/** Stands for a word that is nothing but a name to a script (`argument-abstraction.ts`). */
export const ANY_ARGUMENT = 'gvargument';
/** For any number of them, and for something that was made of one. */
export const ANY_NUMBER = `${ANY_ARGUMENT},${ANY_ARGUMENT}`;
export const MADE_OF_ONE = `${ANY_ARGUMENT}part`;
export const hasArgument = (text: string): boolean => text.includes(ANY_ARGUMENT);
/** Such a path is still looked at for each word that can stand in it. */
const PATH_WITH_ONE_RE = /^[\w.-]*\/[\w./-]*$/;
const IS_ANY_NUMBER_RE = new RegExp(`^${ANY_ARGUMENT}(?:[ \\uE002\\uE003]+${ANY_ARGUMENT})*$`);
/** Something depends on which word it is. */
export class NotForAny extends Error {}

/** Of a meeting, the ways that can still have been taken. One that isn't named: all of them. */
export type Ways = ReadonlyMap<number, ReadonlySet<number>>;
export const ALL_WAYS: Ways = new Map();

/** Stands in a text for something that can't be known, and for the same without quotes, which can come to any number of words. */
export const UNKNOWN = '\uE000';
export const UNKNOWN_WORDS = '\uE001';
/** What is written for it in a command that is checked. */
export const UNKNOWN_WORD = 'gv-unknown';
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

const isOnlyAMark = (text: string): boolean => text === '' || text === UNSET || text === UNKNOWN || text === UNKNOWN_WORDS;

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
const DOES_MOST_RE = /(?:^|[\s;&|(])(?:-[a-z]*r[a-z]*|--r[a-z]*|-(?:delete|exec|execdir|ok|okdir)|(?!\.{3})[/~*.]+|\/home\/[^/\s]*)(?:$|[\s;&|)])/i;
/** What such a word can begin or end with when it is put together. */
const BEGINS_ONE_RE = /(?:^|[^\w-])(?:r|rmt\w*|rms\w*|c|ch|chm|chmo|t|te|d|f|fi|fin|m|mk|mkf|\/d|\/de|\/dev|-[a-z]*)$|(?:^|[\s;&|(])\/$/i;
const ENDS_ONE_RE = /^(?:(?:m|mtree|msync|tree|sync|hmod|mod|od|d|ee|e|ind|nd|kfs|fs|s|dev\/|ev\/|v\/)(?![\w-])|\/(?:$|[\s;&|)]))/i;
/** Without one of these in it nothing matches the pattern for the names, which takes far longer. */
const NAMED_INSIDE_RE = /rm|chmod|tee|dd|find|mkfs|\/dev\//i;
/** A value that can be part of such a command. What takes no time is asked first. */
export const canBePart = (text: string): boolean =>
  DOES_MOST_RE.test(text) || ENDS_ONE_RE.test(text) || BEGINS_ONE_RE.test(text.slice(-BEGINNING)) || (NAMED_INSIDE_RE.test(text) && MATTERS_RE.test(text));
const QUOTES_RE = /['"\\]/g;
/** What the name of such a program, or of a device, can begin or end with. */
const PART_OF_A_NAME_RE = /(?:^|[^\w-])(?:r|rmt\w*|rms\w*|c|ch|chm|chmo|t|te|d|f|fi|fin|m|mk|mkf|\/d|\/de|\/dev)$|^(?:m|mtree|msync|tree|sync|hmod|mod|od|d|ee|e|ind|nd|kfs|fs|s|dev\/|ev\/|v\/)(?![\w-])/i;
export const isPartOfAName = (text: string): boolean => PART_OF_A_NAME_RE.test(text) || MATTERS_RE.test(text);
/** Nothing more is known of a word that has only such signs beside what isn't known, and several of them are one. So are several blanks. */
const ONLY_SIGNS_RE = /^[=:,%+@./_*~?\uE000\uE001-]+$/;
function simplest(text: string): string {
  const known = /["'`\\]/.test(text) ? text : text.replace(/[ \t]{2,}/g, ' ').replace(/\n{2,}/g, '\n');
  return !/[\uE000\uE001]/.test(known) ? known : known
    .replace(/[^\s\uE002\uE003]+/g, (word) => (word !== UNKNOWN_WORDS && /[\uE000\uE001]/.test(word) && ONLY_SIGNS_RE.test(word) ? UNKNOWN : word))
    .replace(/\uE000(?:[ \t\n]+\uE000)+/g, UNKNOWN);
}
/**
 * What of a text is kept when it is only one of very many: everything, what can be part of what is never run or decides how the text
 * around it is read, or of the latter only what puts in a value or parts commands. A name of something is always kept.
 */
export type Kept = 'everything' | 'telling' | 'worst';
/** Behind it stands another command, or something else that isn't a word of this one. */
const PARTS_RE = /^[;&(){}!]{1,3}$|(?:`|\$\()$|^\d*<{1,3}[&>]?$/;
/** With a dash: what `find` does with what it finds. */
const FIND_DOES_RE = /^-(?:delete|exec|execdir|ok|okdir)$/;
const SETS_ONE_RE = /^(\w+)\+?=([^]*)$/;
/** Its whole name, or what it can begin or end with. */
export const IS_A_PROGRAM_RE = /(?:^|[/;&|(`])(?:rm|rmtree|rmsync|chmod|tee|dd|find|mkfs[\w.]*|r|rmt\w*|rms\w*|c|ch|chm|chmo|t|te|d|f|fi|fin|m|mk|mkf)$|^(?:m|mtree|msync|tree|sync|hmod|mod|od|d|ee|e|ind|nd|kfs|fs|s)$/i;
/** Of such a name only a piece: between other words nothing can become of it. */
const isOnlyAPart = (word: string): boolean => (IS_A_PROGRAM_RE.test(word) && !/^(?:rm|rmtree|rmsync|chmod|tee|dd|find|mkfs[\w.]*)$/i.test(word)) || (word !== '/dev/' && HOLDS_A_DEVICE_RE.test(word));
const ONLY_PATH_SIGNS_RE = /^[/~*.]+$/;
/** Behind so many folders up there is always the root folder. */
const MOST_ABOVE = 4;
/** Root, home, the folder itself, those above it, and everything in one of them, each said in one way. Nothing else is told of such a path. */
function samePlaceAs(path: string): string {
  // A folder of that name, and what an editor or a compiler leaves behind.
  if (/\.{3}|[^/]~|\*\.$/.test(path)) return UNKNOWN;
  const above = path.split('/').filter((part) => part === '..').length;
  const end = path.includes('*') ? '/*' : path.endsWith('/') ? '/' : '';
  if (path.startsWith('/') || above > MOST_ABOVE || (path.startsWith('~') && above > 1)) return end === '/*' ? '/*' : '/';
  if (path.startsWith('~')) return `~${above > 0 ? '/..' : ''}${end}`;
  if (above > 0) return `${Array.from({ length: above }, () => '..').join('/')}${end}`;
  return end === '/*' ? (/(?:^|\/)\.\*$/.test(path) ? '.*' : '*') : `.${end}`;
}
/** Only the first word behind it counts. */
const GOES_THERE_RE = /^(?:cd|pushd|\.|source)$/;
/** With a blank on either side of what ends a command, and of what puts something somewhere. */
const commandsApart = (text: string): string => text.replace(/\d*>&(?:\d+|-)/g, ' ').replace(/[;&`()]+/g, ' ; ').replace(/\||\d*[<>]+/g, ' $& ');
/** What the name of a device can begin with. */
const HOLDS_A_DEVICE_RE = /(?:^|[^\w-])\/d(?:ev?)?$|\/dev\/$|^(?:dev|ev|v)\//i;
/** Several commands or lines of which nothing is known. */
const IDLE_COMMANDS = ` ${UNKNOWN} ; `;
const IDLE_COMMANDS_RE = /^[\uE000\uE001\s-]*(?:;[\uE000\uE001\s;-]*|\n\s*[\uE000\uE001;-][\uE000\uE001\s;-]*)$/;
/** For each word of a command that matters: it is set for what comes later, stands in front of a program, is the name of something, … */
const KINDS_OF_WORDS = ['set', 'front', 'called', 'program', 'does', 'what'] as const;
/** A blank, a word of which nothing is known, one that is said once, one with which something else begins, or any other. */
type InOrder = 'between' | 'idle' | 'once' | 'beginning' | 'other';
/** How much something does, and with what. */
interface Behind {
  readonly does: Set<string>;
  readonly what: Set<string>;
}
/** The words that matter in one of several texts, and what else can be said of these. */
type Gathered = Readonly<Record<(typeof KINDS_OF_WORDS)[number], Set<string>>> & {
  /** Those with which it can begin. */
  readonly begins: Set<string>;
  /** What stands behind each name, and under none what stands together without one. */
  readonly behind: Map<string, Behind>;
  readonly is: {
    isOfWords: boolean; canBeUnset: boolean; canBeEmpty: boolean; goesOn: boolean; isSeveral: boolean; isSeveralInOne: boolean; isAnyNumber: boolean;
  };
};
/** Everything that is in one of them. */
function gather(all: readonly Gathered[]): Gathered {
  const [set, front, called, program, does, what] = KINDS_OF_WORDS.map((sort) => new Set(all.flatMap((own) => [...own[sort]]))) as [Set<string>, Set<string>, Set<string>, Set<string>, Set<string>, Set<string>];
  const some = (what: keyof Gathered['is']): boolean => all.some(({ is }) => is[what]);
  const behind = new Map<string, Behind>();
  for (const own of all) for (const [name, each] of own.behind) putBehind(behind, name, each);
  return {
    set, front, called, program, does, what, behind,
    begins: new Set(all.flatMap(({ begins }) => [...begins])),
    is: {
      isOfWords: some('isOfWords'), canBeUnset: some('canBeUnset'), canBeEmpty: some('canBeEmpty'),
      goesOn: some('goesOn'), isSeveral: some('isSeveral'), isSeveralInOne: some('isSeveralInOne'), isAnyNumber: some('isAnyNumber'),
    },
  };
}
function putBehind(behind: Map<string, Behind>, name: string, more: Behind): void {
  const own = behind.get(name) ?? { does: new Set(), what: new Set() };
  behind.set(name, own);
  for (const word of more.does) own.does.add(word);
  for (const word of more.what) own.what.add(word);
}
/** The same word again and again with nothing known between. */
const AGAIN_RE = /((?:^|[ \n])[^ \n]+[ \n][\uE000-])\1+/g;
const PUT_IN_RE = /\$\{?(\d|\w+|[@*])\}?/g;
const NOT_PUT_IN_RE = /\$\{?(?:\d|\w+|[@*])\}?|(?:(?!\$\{?[\w@*])[^])+/g;
const DECIDES_OR_PUTS_IN_RE = /^\W+$|[$`'"\\]/;

/** Up to so many ways to fill the places of a text are all gone through; of more, one of those that are alike, up to the second number. */
export const ALL_TRIED = 32;
export const MOST_TRIED = 1_024;
/** So many different results of a change to a text are kept apart. */
const RESULTS_KEPT = 64;
/** How deep places stand within each other. Beyond that only what they can be is kept, not what goes together; beyond the first as well when that is little. */
const SHALLOW = 6;
const MAX_DEPTH = 24;
const FEW = 32;
const FEW_AT_WORST = 8;
/** So many words that can stand at the same place are told apart where only their words are gathered. */
const FEW_READ = 12;
const FEW_CHARS = 2_048;
/** What can stand between the parts of a text that was put together piece by piece. What ends a command comes before what ends a word. */
const SEPARATORS = ['\n', ';', ' ', '\t', ',', ':'];
const MAX_FLAT = 256;
const MAX_FLAT_CHARS = 8_192;
const FACTORED_FROM = 64;
const MAX_ANSWERED_CHARS = 4_000_000;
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
  /** In how many ways it can be filled. */
  ways?: number;
  few?: ReadonlySet<string> | null;
  flat?: ReadonlySet<string>;
  parts?: Parts | null;
  partsRead?: Parts | null;
  worstPaths?: ReadonlySet<string>;
  meetings?: ReadonlySet<number>;
  /** All that it can be, whatever goes together, one of each kind. Null: that is too much. */
  readonly kinds: Map<Kept, ReadonlySet<string> | null>;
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

export interface AroundTexts {
  spend(steps: number, chars: number): void;
  /** How many names are known. None is ever forgotten, so with the same number every answer about one is the same. */
  readonly namesSoFar: number;
  /** Whether it is the name of something that can be used later. */
  isName(text: string): boolean;
  /** The same without what is known by itself, and only the latter: behind such a word another command or a value is read in its own way. */
  isCalled(text: string): boolean;
  hasOwnWay(word: string): boolean;
  /** Whether something of the command's own is carried out under that name. */
  isStarted(name: string): boolean;
  /** Whether a variable of that name can hold something that is known. */
  isValue(name: string): boolean;
  /** The command is gone through as a whole and not step by step: then of what is nested only the kinds are kept. */
  readonly isAsAWhole: boolean;
  /** Finds the home folder and those above it, and what one of these begins with. */
  readonly bigFolders: RegExp;
}

export class PossibleTexts {
  /** Something that can matter was left out because there was too much of it. */
  isCut = false;
  /** Whether a few texts stand for themselves when only the worst of them is kept. Otherwise it is their words as soon as one is new. */
  keepsFew = true;
  /** For whoever wants to hear when that made a difference. */
  onFew: (() => void) | undefined;
  private readonly onlyAsFew = new Set<string>();
  /** Whether of more than a few the words in them are kept, which can then stand together in any way. Otherwise nothing is known of them. */
  keepsWords = true;
  /** Whether a script is gone through for any arguments: with those that it really gets there are fewer ways, so more of them are kept here. */
  hasAnyArguments = false;
  /** The places in what is kept of a text there was no room for, also where they were made anew. */
  readonly gists = new Set<string>();
  private readonly places: Place[] = [];
  private readonly literals: string[] = [];
  private readonly known = new Map<string, string>();
  private readonly shapes = new Map<string, number>();
  private readonly widened = new Map<string, { readonly text: string; readonly isCut: boolean }>();
  private readonly placesFor = new Map<string, string>();
  /** The places that `eachOf` has made: each of their options is one text. */
  private readonly ofEach = new Set<string>();
  /** For a text that stands for the words of several, which these are, and for one that stands for a few texts, which those are. */
  private readonly gatheredIn = new Map<string, Gathered>();
  private readonly fewIn = new Map<string, ReadonlySet<string>>();
  /** Those that stand for more than a few, of which only the worst paths are still known. */
  private readonly lost = new Set<string>();
  private readonly left = new WeakMap<Ways, Map<string, string>>();
  /** What is kept of a text and what a word is read as, for as long as no name comes to those that are known. */
  private readonly worst = new Map<string, readonly string[]>();
  private readonly asRead = new Map<string, string>();
  private readonly worstWord = new Map<string, string>();
  /** Which words are told, whatever else there is. */
  private readonly told = new Map<string, boolean>();
  private readonly inOrder = new Map<string, InOrder>();
  private answered = 0;
  private namesThen = 0;
  private meetings = 0;

  constructor(private readonly around: AroundTexts) {}

  private spend(chars: number): void {
    this.around.spend(0, chars);
  }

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
    const all = depth <= SHALLOW ? undefined : this.fewOf(options) ?? (depth > MAX_DEPTH && !this.around.isAsAWhole ? this.flatOf(options) : undefined);
    const mark = !all ? depth > SHALLOW && this.around.isAsAWhole ? this.wide(options, isOfWords, 'worst') : this.add({ meeting, options, isList: isOfWords, depth })
      : all.size < 2 ? [...all][0] ?? '' : this.add({ meeting: this.meeting(), options: [...all], isList: isOfWords, depth: 2 });
    if (key !== undefined) this.known.set(key, mark);
    return `${front}${mark}${back}`;
  }

  private add({ meeting, options, isList: isOfWords, depth }: Pick<Place, 'meeting' | 'options' | 'isList' | 'depth'>): string {
    const mark = this.markOf(isOfWords ? 'list' : 'text', this.places.length);
    this.places.push({ mark, meeting, options, isList: isOfWords, depth, changed: new Map(), answers: new Map(), leadsTo: new Map(), kinds: new Map() });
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
    this.isCut ||= this.canTellMost(text);
    return UNKNOWN;
  }

  /** Whether something is lost when it can't be told any more: the name of a program that matters, or what it would do most with. */
  canTellMost(text: string): boolean {
    return this.canMatter(text) || this.any(text, 'most', (piece) => /^(?:[/~]|-[a-z]*r[a-z]*)$/i.test(piece));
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

  /** With `isRead` these are the words that a shell would take it for, and of many or of whole ones only what matters in them. */
  private partsOf(text: string, isRead = false): Parts | undefined {
    let alone: ReadonlySet<string> = NOTHING;
    let first: ReadonlySet<string> = NONE;
    let last = new Set<string>();
    let inner = new Set<string>();
    // Where it is gone through as a whole one of each kind is enough when there are many.
    const thinned = (words: Set<string>): Set<string> => {
      if (words.size <= (isRead ? FEW_READ : FEW) || !(isRead || this.around.isAsAWhole)) return words;
      this.spend(words.size * 10);
      return isRead ? new Set([...words].map((word) => this.readWord(word))) : this.kindsAmong(words, 'worst');
    };
    for (const piece of piecesIn(text)) {
      const own = !hasPlaces(piece) ? (isRead ? this.partsAsRead(piece) : partsAsTheyAre(piece))
        : isLiteral(piece) ? this.partsOf(this.literalOf(piece, 0), isRead) : this.partsOfPlace(piece, isRead);
      if (!own) return undefined;
      const pairs = alone.size * (own.alone.size + own.first.size) + last.size * (own.first.size + (isNothing(own.alone) ? 0 : own.alone.size));
      this.spend(pairs * 4);
      if (pairs > MOST_WORDS || inner.size > MOST_WORDS) return undefined;
      const each = (fronts: ReadonlySet<string>, backs: ReadonlySet<string>, into: Set<string>): Set<string> => {
        for (const front of fronts) for (const back of backs) into.add(front + back);
        return thinned(into);
      };
      inner = each(last, own.first, inner);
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

  private partsOfPlace(mark: string, isRead: boolean): Parts | undefined {
    const place = this.placeOf(mark);
    const what = isRead ? 'partsRead' : 'parts';
    if (place[what] === undefined) {
      const all = { alone: new Set<string>(), first: new Set<string>(), inner: new Set<string>(), last: new Set<string>() };
      let isAll = true;
      for (const option of new Set(place.options)) {
        const own = this.partsOf(option, isRead);
        if (!own) { isAll = false; break; }
        for (const kind of ['alone', 'first', 'inner', 'last'] as const) for (const word of own[kind]) all[kind].add(word);
      }
      place[what] = isAll ? all : null;
    }
    return place[what] ?? undefined;
  }

  private partsAsRead(text: string): Parts {
    this.spend(text.length);
    const own = partsAsTheyAre(commandsApart(text.replaceAll(UNSET, '').replaceAll('\n', ' ; ')).replace(/[ \t\uE002]+/g, BREAK));
    return own.inner.size === 0 ? own : { ...own, inner: new Set([...own.inner].map((word) => this.readWord(word))) };
  }

  private readWord(word: string): string {
    return this.foundOut(this.asRead, word, () => {
      const own = word.replaceAll(EMPTY, '');
      return own === '' ? own : this.worstOfWord(own.replace(QUOTES_RE, '') || UNKNOWN);
    });
  }

  /** Many are asked for again and again. */
  private foundOut<T>(answers: Map<string, T>, text: string, find: () => T): T {
    const { namesSoFar } = this.around;
    if (namesSoFar !== this.namesThen || this.answered > MAX_ANSWERED_CHARS) {
      this.worst.clear();
      this.asRead.clear();
      this.worstWord.clear();
      this.told.clear();
      this.inOrder.clear();
      this.answered = 0;
      this.namesThen = namesSoFar;
    }
    const known = answers.get(text);
    if (known !== undefined) return known;
    const answer = find();
    answers.set(text, answer);
    this.answered += text.length;
    return answer;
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

  private readonly isPart = (text: string): boolean => canBePart(text) || this.around.bigFolders.test(text) || hasArgument(text);
  /** It can be part of what is never run, or it decides how the text around it is read. */
  private readonly isTelling = (text: string): boolean => text === '' || DECIDES_OR_PUTS_IN_RE.test(text) || this.isPart(text);

  /** Whether it can be part of what is never run. */
  readonly canTell = (option: string): boolean => this.any(option, 'telling', this.isTelling);
  /** The same without what only decides how the text around it is read. */
  readonly canBePart = (option: string): boolean => this.any(option, 'part', this.isPart);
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

  /** How to make many texts few: first what is told apart less, and where it is gone through as a whole at once what is told apart least. */
  get lessAndLess(): readonly Kept[] {
    return this.around.isAsAWhole ? ['worst'] : ['telling', 'worst'];
  }

  /** The same, but of too many what can matter in each of them, whatever goes together. */
  textsThatMatter(text: string, ways: Ways): ReadonlySet<string> {
    const { isCut } = this;
    this.isCut = false;
    let texts = this.textsOf(text, ways);
    for (const kept of this.lessAndLess) {
      if (!this.isCut) break;
      this.isCut = false;
      texts = this.textsOf(this.reduced(this.under(text, ways), kept), ALL_WAYS);
    }
    this.isCut ||= isCut;
    return texts;
  }

  /** What `change` makes of each text that it can be. */
  mapped(text: string, given: Ways, change: (text: string, ways: Ways) => string, asWholeWords = false): string {
    if (!hasPlaces(text)) return change(text, given);
    if (this.isMany(text, RESULTS_KEPT)) {
      // What goes together is left out when the different texts are few.
      const all = this.around.isAsAWhole ? [] : [...this.flatOf([text])];
      if (all.length === 0 || all.some(hasPlaces)) {
        for (const kept of this.lessAndLess) {
          const few = this.wide([text], isList(text) || text.includes(BREAK), kept);
          if (!this.isMany(few, RESULTS_KEPT)) return this.mapped(few, ALL_WAYS, change, asWholeWords);
          if (kept === 'worst' && !this.isMany(few, MOST_TRIED)) {
            const results = new Set([...this.alternatives(few, ALL_WAYS)].map(([each]) => change(each, ALL_WAYS)));
            return this.wide([...results], asWholeWords, kept);
          }
        }
        if (all.length === 0) all.push(...this.flatOf([text]));
      }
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
      if (this.gists.has(mark)) this.gists.add(after);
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
      if (isLiteral(mark)) return `\u0003${this.shapeOf(this.literalOf(mark, 0))}`;
      const place = this.placeOf(mark);
      if (place.shape === undefined) {
        place.few ??= this.fewOf(place.options) ?? null;
        const key = place.few ? [...place.few].sort().join('\0') : place.options.map((option) => this.shapeOf(option)).join('\0');
        place.shape = this.shapes.get(key) ?? this.shapes.size;
        this.shapes.set(key, place.shape);
      }
      return `\u0001${place.isList ? 'w' : ''}${place.shape}\u0002`;
    });
  }

  /**
   * One text that stands for all that these can come to, whatever goes together. What isn't kept is one that isn't known. The same
   * always give the same text, so that is how to see whether something new has come in: `wide([before, now]) === before`. However often
   * something is put in, that ends.
   */
  wide(given: readonly string[], asWholeWords: boolean, kept: Kept): string {
    const of = `${asWholeWords ? 'w' : 't'}${kept}${this.keepsFew ? '' : ' in words'}`;
    const options = [...new Set(given)];
    const key = `${of}${options.join('\0')}`;
    const known = this.widened.get(key);
    if (known) {
      this.isCut ||= known.isCut;
      this.noteFew(known.text);
      return known.text;
    }
    const { isCut } = this;
    this.isCut = false;
    const all = (): string => (options.length < 2 ? options[0] ?? '' : this.add({ meeting: this.meeting(), options, isList: asWholeWords && options.some(varies), depth: 1 }));
    const text = kept === 'worst' ? this.gathered(options, asWholeWords) : this.fewKinds(options, asWholeWords, kept) ?? this.inPiecesOf(all(), kept);
    this.widened.set(key, { text, isCut: this.isCut });
    this.widened.set(`${of}${text}`, { text, isCut: false });
    this.isCut ||= isCut;
    this.noteFew(text);
    return text;
  }

  /** Somebody uses this text, which can be another one when a few don't stand for themselves any more. */
  noteFew(text: string): void {
    if (this.keepsFew && this.onlyAsFew.has(text)) this.onFew?.();
  }

  /**
   * One text that stands for every text that one of these can come to, and is always the same for the same ones. With as many as there
   * can be, the first one stays as it is, whatever else comes.
   */
  eachOf(given: readonly string[]): string {
    const texts = new Set(given);
    const [first = '', ...others] = texts;
    if (this.ofEach.has(first) && !others.some(hasPlaces)) {
      const { options } = this.placeOf(first);
      this.spend(options.length);
      const isMore = others.some((other) => !options.includes(other));
      if (!isMore || options.length >= MOST_TRIED) {
        this.isCut ||= isMore;
        return first;
      }
    }
    const all = new Set<string>();
    for (const text of texts) {
      for (const [each] of this.alternatives(text, ALL_WAYS)) {
        if (all.size < MOST_TRIED) all.add(each);
        else if (!all.has(each)) {
          this.isCut = true;
          break;
        }
      }
    }
    const text = this.oneOf([...all].sort(), false);
    if (all.size > 1) this.ofEach.add(text);
    return text;
  }

  /** What is in one of these lists, each only once: it is there, or it can be there. */
  eachOnce(lists: ReadonlyArray<readonly string[]>): readonly string[] {
    const sure = [...new Set(lists[0])].filter((text) => text !== '' && lists.every((own) => own.includes(text)));
    const orNot = (text: string): string => this.wide(['', text], false, 'everything');
    const known = new Set(sure.map(orNot));
    return [...sure, ...new Set([...new Set(lists.flat())].map(orNot).filter((text) => text !== '' && !known.has(text)))];
  }

  /** The same text with what each of its places can be, whatever goes together. */
  reduced(text: string, kept: Kept): string {
    return !hasPlaces(text) ? text : text.replace(PLACES_RE, (mark) => {
      if (isLiteral(mark)) return mark;
      const { changed, options, isList: isOfWords } = this.placeOf(mark);
      const known = changed.get(`reduced ${kept}`);
      if (known !== undefined) return known;
      const after = this.wide([...new Set(options)].map((option) => this.reduced(option, kept)), isOfWords, kept);
      changed.set(`reduced ${kept}`, after);
      return after;
    });
  }

  /** The same with what goes together, up to that many. */
  waysUnder(text: string, ways: Ways, most: number): number {
    const all = this.waysOf(text);
    if (all <= 1) return all;
    let count = 0;
    for (const _ of this.alternatives(text, ways)) if ((count += 1) >= most) break;
    return count;
  }

  /** How many ways there are to fill its places, each of them counted for itself. */
  waysOf(text: string): number {
    let count = 1;
    for (const mark of hasPlaces(text) ? text.match(PLACES_RE) ?? [] : []) {
      if (isLiteral(mark)) {
        count *= this.waysOf(this.literalOf(mark, 0));
        continue;
      }
      const place = this.placeOf(mark);
      // Any number of arguments: a script gets one number of them.
      count *= place.ways ??= place.options.every((option) => option === '' || IS_ANY_NUMBER_RE.test(option)) ? 1
        : [...new Set(place.options)].reduce((sum, option) => sum + this.waysOf(option), 0);
    }
    return Math.min(count, Number.MAX_SAFE_INTEGER);
  }

  /** All that have to do with an argument can be one and the same, and so can what stands there when there is none. */
  private waysOfOnes(options: readonly string[], seen: Map<string, number>): number {
    const different = new Set(options);
    const others = [...different].filter((option) => option !== '' && !hasArgument(option));
    return others.reduce((sum, option) => sum + this.waysOfOthers(option, seen), Number(others.length < different.size));
  }

  /** As many of them as there are at least, whatever the arguments in it come to. */
  private waysOfOthers(text: string, seen = new Map<string, number>()): number {
    let count = 1;
    for (const mark of hasPlaces(text) ? text.match(PLACES_RE) ?? [] : []) {
      const own = seen.get(mark) ?? (isLiteral(mark) ? this.waysOfOthers(this.literalOf(mark, 0), seen) : this.waysOfOnes(this.placeOf(mark).options, seen));
      seen.set(mark, own);
      count *= own;
    }
    return Math.min(count, Number.MAX_SAFE_INTEGER);
  }

  /** One of each kind of these. */
  kindsAmong(words: Iterable<string>, kept: Kept): Set<string> {
    const kinds = new Set<string>();
    for (const word of words) for (const kind of kept === 'worst' ? this.foundOut(this.worst, word, () => this.kindsOfOne(word, kept)) : this.kindsOfOne(word, kept)) kinds.add(kind);
    return kinds;
  }

  /** Itself when it is kept, otherwise what stands for one that isn't known. Of a text in which much is kept there can be several. */
  private kindsOfOne(given: string, kept: Kept): readonly string[] {
    if (kept === 'everything') return [given];
    const text = simplest(given);
    if (text.includes(BREAK) || text.includes(EMPTY)) {
      const words = text.split(BREAK).map((word) => (word === '' ? word : asItem(this.kindOf(word.replaceAll(EMPTY, ''), kept))));
      return [(kept === 'worst' ? this.worstOfList(words) : words).join(BREAK).replace(/\uE001(?:\uE002\uE001)+/g, UNKNOWN_WORDS)];
    }
    if (kept !== 'worst' || isOnlyAMark(text)) return [this.kindOf(text, kept)];
    const words = this.worstWords(text);
    const hasPart = words.some((word) => this.isTold(word));
    const names = new Set(words.filter((word) => !this.isTold(word) && (this.around.isCalled(word) || (!hasPart && word.includes('$')))));
    // A name is as good as another one, and so is a value where nothing stands beside it that matters: with each of them once.
    if (names.size < 2) {
      const worst = this.worstOf(words) || UNKNOWN;
      return [IDLE_COMMANDS_RE.test(worst) ? IDLE_COMMANDS : worst];
    }
    const [sorts, isName] = [words.map((word) => this.sortInOrder(word)), words.map((word) => names.has(word))];
    return [...new Set([...names].map((name) => this.worstOf(words, sorts, (word, i) => isName[i] === true && word !== name)))];
  }

  private kindOf(text: string, kept: Kept): string {
    if (isOnlyAMark(text)) return text;
    if (kept === 'worst') return this.worstOf(this.worstWords(text)) || UNKNOWN;
    if (this.isTelling(text) || this.around.isName(text)) return text;
    // What stands beside it is still a word for itself.
    return `${/^\s/.exec(text)?.[0] ?? ''}${UNKNOWN}${/\s$/.exec(text)?.[0] ?? ''}`;
  }

  /** Of each of its words what can matter in it, and between them one blank or the end of a line. Quotes aren't told apart any more. */
  private worstWords(text: string): readonly string[] {
    const pieces = commandsApart(text.replace(QUOTES_RE, '')).split(/(\s+)/).filter(Boolean);
    return pieces.map((piece, i) => {
      if (/^\s/.test(piece)) return piece.includes('\n') ? '\n' : ' ';
      const word = this.worstOfWord(piece);
      return i > 0 && i < pieces.length - 1 && isOnlyAPart(word) ? UNKNOWN : word;
    });
  }

  /** Each of these words once in the same command, and the same command once. Several of which nothing is known are any number of them. */
  private worstOfList(words: readonly string[]): readonly string[] {
    const commands = new Map<string, readonly string[]>();
    let own: string[] = [];
    const isIdle = (word: string | undefined): boolean => word === UNKNOWN || word === UNKNOWN_WORDS || word === '-' || word === EMPTY || (word !== undefined && hasArgument(word));
    const end = (): void => {
      commands.set(own.join(BREAK), own);
      own = [];
    };
    for (const word of words) {
      if (word === ';') end();
      else if (isIdle(word) && isIdle(own.at(-1))) own[own.length - 1] = own.at(-1) === word && word === ANY_ARGUMENT ? word : hasArgument(`${own.at(-1)}${word}`) ? MADE_OF_ONE : UNKNOWN_WORDS;
      else if (isIdle(word) || !own.includes(word)) own.push(word);
    }
    end();
    return [...commands.values()].flatMap((command, i) => (i === 0 ? command : [';', ...command]));
  }

  /** What such a word means for those behind it. How much a program does and with what is said once. */
  private sortInOrder(word: string): InOrder {
    return this.foundOut(this.inOrder, word, () => {
      if (word === ' ' || word === '\n') return 'between';
      if (word === UNKNOWN || word === UNKNOWN_WORDS || word === '-' || hasArgument(word)) return 'idle';
      if (word.startsWith('-') || (this.isTold(word) && !IS_A_PROGRAM_RE.test(word))) return 'once';
      return word === ';' || this.isTold(word) || this.around.hasOwnWay(word) ? 'beginning' : 'other';
    });
  }

  /**
   * Words of which nothing is known count as one, and a name or what stands for a value counts once between two that matter. Those that
   * are left out aren't known either.
   */
  private worstOf(words: readonly string[], sorts?: readonly InOrder[], isLeftOut?: (word: string, i: number) => boolean): string {
    const seen = new Set<string>();
    const told = new Set<string>();
    let out = '';
    let gap = '';
    let idle = '';
    for (let i = 0; i < words.length; i += 1) {
      const isUnknown = isLeftOut?.(words[i]!, i) === true;
      const word = isUnknown ? UNKNOWN : words[i]!;
      const sort = isUnknown ? 'idle' : sorts?.[i] ?? this.sortInOrder(word);
      if (sort === 'between') {
        gap = word === '\n' || gap === '\n' ? '\n' : ' ';
        if (word === '\n') told.clear();
        continue;
      }
      if (sort === 'idle') {
        if (idle === '') out += gap;
        if (idle === '' || gap === ' ') gap = '';
        idle = idle === '' || idle === word ? word : hasArgument(`${idle}${word}`) ? MADE_OF_ONE : UNKNOWN;
        continue;
      }
      if (seen.has(word) || told.has(word)) continue;
      if (sort === 'other') seen.add(word);
      else seen.clear();
      if (sort === 'once') told.add(word);
      else if (sort === 'beginning') told.clear();
      out += `${idle}${gap}${word}`;
      gap = '';
      idle = '';
    }
    return `${out}${idle}${gap}`.replace(AGAIN_RE, '$1');
  }

  private worstOfWord(given: string): string {
    return this.foundOut(this.worstWord, given, () => this.whatMattersIn(given));
  }

  /** Whether nothing in that word matters. */
  isOfNothing(word: string): boolean {
    return word === '' || [UNKNOWN, UNKNOWN_WORDS, '-'].includes(this.worstOfWord(word));
  }

  private whatMattersIn(given: string): string {
    if (hasArgument(given)) return given === ANY_ARGUMENT || (PATH_WITH_ONE_RE.test(given) && !given.includes(MADE_OF_ONE)) ? given : MADE_OF_ONE;
    const word = given.replace(/\*{2,}/g, '*').replace(/([^\w\s.-]|_)\1{2,}/g, '$1');
    if (/^--?[a-z][a-z-]*$|^-$/i.test(word)) {
      if (FIND_DOES_RE.test(word)) return word;
      if (word.startsWith('--')) return /^--r/.test(word) ? '-r' : '-';
      return `-${word.includes('R') ? 'R' : word.includes('r') ? 'r' : ''}${word.includes('c') ? 'c' : ''}`;
    }
    if (word === UNKNOWN || word === UNKNOWN_WORDS) return word;
    if (/^\d*>{1,2}\|?$/.test(word)) return '>';
    if (/^\|&?$/.test(word)) return '|';
    if (PARTS_RE.test(word) || SHELL_RESERVED_WORDS.has(word)) return ';';
    if (ONLY_PATH_SIGNS_RE.test(word)) return samePlaceAs(word);
    if (this.around.isCalled(word)) return word;
    if (this.around.hasOwnWay(word)) return word.slice(word.lastIndexOf('/') + 1);
    const [, name = '', value = ''] = SETS_ONE_RE.exec(word) ?? [];
    if (name !== '' && this.around.isName(name)) return value === '' ? word : `${name}=${SETS_ONE_RE.test(value) ? UNKNOWN : this.worstOfWord(value)}`;
    if (HOLDS_A_DEVICE_RE.test(word)) return /^(?:dev|ev|v)\/[a-z0-9-]*/i.exec(word)?.[0] ?? word.slice(word.toLowerCase().lastIndexOf('/d'));
    if (IS_A_PROGRAM_RE.test(word)) return word.slice(word.lastIndexOf('/') + 1);
    if (DOES_MOST_RE.test(word)) return word;
    if (this.around.bigFolders.test(word)) return word.includes(UNKNOWN) ? `${UNKNOWN}${word.slice(word.lastIndexOf('/', word.length - 2))}` : word;
    const inside = /\/dev\/[a-z0-9-]*/i.exec(word)?.[0];
    if (inside !== undefined && MATTERS_RE.test(inside)) return `${word.startsWith(inside) ? '' : /^of=/i.exec(word)?.[0] ?? UNKNOWN}${inside}${word.endsWith(inside) ? '' : UNKNOWN}`;
    const values = new Set([...word.matchAll(PUT_IN_RE)].flatMap(([value, name = '']) => (this.around.isValue(name) ? [value] : [])));
    if (values.size === 0) return UNKNOWN;
    if (word.startsWith('-')) return `-${[...values].sort().join('')}`;
    if (values.size > 1) return [...values].sort().join('');
    return word.replace(NOT_PUT_IN_RE, (piece) => (values.delete(piece) || /^[-/]$/.test(piece) ? piece : UNKNOWN)).replace(/\uE000{2,}/g, UNKNOWN);
  }

  private fewKinds(options: readonly string[], asWholeWords: boolean, kept: Kept): string | undefined {
    const kinds = new Set<string>();
    let chars = 0;
    for (const option of options) {
      const own = this.kindsOf(option, kept);
      if (!own) return undefined;
      for (const kind of own) {
        if (!kinds.has(kind)) chars += kind.length;
        kinds.add(kind);
      }
      if (kinds.size > FEW || (kinds.size > 2 && chars > FEW_CHARS)) return undefined;
    }
    return this.oneOf([...kinds].sort(), asWholeWords);
  }

  /** The same options are always the same place. With `isForWords` it is one of its own. */
  private oneOf(options: readonly string[], asWholeWords: boolean, isForWords = false): string {
    if (options.length < 2) return options[0] ?? '';
    const isOfWords = asWholeWords && options.some(varies);
    const key = `${isForWords ? 'words ' : ''}${isOfWords ? 'w' : 't'}${options.join('\0')}`;
    const known = this.placesFor.get(key);
    if (known !== undefined) return known;
    const mark = this.add({ meeting: this.meeting(), options, isList: isOfWords, depth: 1 });
    this.placesFor.set(key, mark);
    this.placeOf(mark).changed.set('reduced everything', mark);
    return mark;
  }

  /** One of these, each with everything that is in it. */
  anyOf(given: readonly string[]): string {
    return this.oneOf([...new Set(given)].sort(), false);
  }

  /** It is there or it isn't. With another number it is one that has nothing to do with the first. */
  orNot(text: string, number: number): string {
    const key = `or not ${number} ${text}`;
    const known = this.placesFor.get(key);
    if (known !== undefined || text === '') return known ?? text;
    const mark = this.add({ meeting: this.meeting(), options: ['', text], isList: false, depth: 1 });
    this.placesFor.set(key, mark);
    this.placeOf(mark).changed.set('reduced everything', mark);
    return mark;
  }

  /**
   * Up to a few of them each for itself, by what matters in it. Of more, or once these were more, the words in them. So what is gathered
   * that way only ever gets more, and there is an end to that.
   */
  private gathered(options: readonly string[], asWholeWords: boolean): string {
    const few = new Set<string>();
    const all: Gathered[] = [];
    let chars = 0;
    for (const option of options) {
      if (this.lost.has(option.startsWith(EMPTY) ? option.slice(EMPTY.length) : option)) return this.lostIn(options, asWholeWords);
      const known = this.gatheredIn.get(option.startsWith(EMPTY) ? option.slice(EMPTY.length) : option);
      const isWithAny = this.hasAnyArguments && this.any(option, 'an argument', hasArgument);
      const kinds = known || this.waysOf(option) > (this.around.isAsAWhole && !isWithAny ? RESULTS_KEPT : MOST_TRIED) ? undefined : this.fewIn.get(option) ?? this.kindsOf(option, 'worst');
      if (!kinds && !this.keepsWords) {
        if (isWithAny && this.waysOfOthers(option) <= RESULTS_KEPT) throw new NotForAny();
        return this.lostIn(options, asWholeWords);
      }
      if (!kinds) all.push(known ?? this.wordsThatMatter(option));
      for (const kind of kinds ?? []) {
        if (!few.has(kind)) chars += kind.length;
        few.add(kind);
      }
    }
    const asFew = (kinds: ReadonlySet<string>): string => {
      const text = this.oneOf([...kinds].sort(), asWholeWords);
      this.fewIn.set(text, kinds);
      return text;
    };
    // What is made of an argument takes nobody's place.
    const others = (kinds: ReadonlySet<string>): readonly string[] => [...kinds].filter((kind) => !hasArgument(kind));
    const count = few.size <= 2 ? few.size : others(few).length;
    const isNothingNew = (): boolean => options.some((option) => {
      const own = this.fewIn.get(option);
      return own !== undefined && (own.size === few.size || others(own).length === count);
    });
    const isShort = count <= 2 || chars <= FEW_CHARS || (count < few.size && others(few).join('').length <= FEW_CHARS);
    if (all.length === 0 && count <= FEW_AT_WORST && isShort) {
      if (few.size > FEW) throw new NotForAny();
      const isFewAnyway = count <= 2 || isNothingNew();
      const text = this.keepsFew || isFewAnyway ? asFew(few) : undefined;
      if (text !== undefined && !isFewAnyway) this.onlyAsFew.add(text);
      if (text !== undefined) return text;
    }
    if (!this.keepsWords) return this.lostIn(options, asWholeWords);
    const words = gather([...all, ...[...few].sort().map((kind) => this.wordsThatMatter(kind))]);
    // Nothing in them matters: then there are only a few kinds of them.
    if (KINDS_OF_WORDS.every((sort) => words[sort].size === 0)) {
      return asFew(new Set([...few, ...all.flatMap(({ is }) => [
        ...is.canBeUnset ? [UNSET] : [], ...is.canBeEmpty ? [''] : [], is.isAnyNumber ? UNKNOWN_WORDS : UNKNOWN, ...is.goesOn ? [IDLE_COMMANDS] : [],
      ])]));
    }
    const text = this.withWords(words);
    this.gatheredIn.set(text, words);
    return text;
  }

  /** One of very many texts of which nothing is known. */
  get anything(): string {
    return this.lostIn([UNKNOWN], false);
  }

  /** What stands for these when only the worst paths in them are still known, whatever comes to them later. */
  private lostIn(options: readonly string[], asWholeWords: boolean): string {
    const canBe = (what: string, is: (option: string) => boolean): string[] => (options.some(is) ? [what] : []);
    const canBeUnset = canBe(UNSET, (option) => this.any(option, 'unset', (piece) => piece === UNSET));
    const worst = [...new Set(options.flatMap((option) => [...this.worstPathsIn(option)]))].sort();
    const text = this.oneOf([...canBeUnset, ...canBe('', (option) => option === '' || this.canBeEmpty(option)), UNKNOWN, UNKNOWN_WORDS, ...worst], asWholeWords, true);
    this.lost.add(text);
    return text;
  }

  /** The whole disk, the home folder and the like, where it can be one of them, or one in its list can be. */
  private worstPathsIn(text: string): Iterable<string> {
    if (isLiteral(text)) return NONE;
    return text.split(BREAK).flatMap((each) => {
      const pieces = piecesIn(each.replaceAll(EMPTY, ''));
      const canBeAlone = (i: number): boolean => pieces.every((piece, at) => at === i || (hasPlaces(piece) && this.canBeEmpty(piece)));
      return pieces.flatMap((piece, i) => (canBeAlone(i) ? [...hasPlaces(piece) ? this.worstPathsOf(this.placeOf(piece)) : this.asWorstPath(piece)] : []));
    });
  }

  private worstPathsOf(place: Place): ReadonlySet<string> {
    return place.worstPaths ??= new Set([...new Set(place.options)].flatMap((option) => [...this.worstPathsIn(option)]));
  }

  private asWorstPath(text: string): readonly string[] {
    if (/\s/.test(text) || hasArgument(text) || !this.isTold(text)) return [];
    const word = this.readWord(text);
    return word.startsWith('-') || IS_A_PROGRAM_RE.test(word) || !this.isTold(word) ? [] : [word];
  }

  /** Whether only words of something in it are still known, and not in which order they stand. */
  isInWords(text: string): boolean {
    return hasPlaces(text) && (text.match(PLACES_RE) ?? []).some((mark) => this.gatheredIn.has(mark));
  }

  /** The words of it that matter, each with those of its sort. */
  private wordsThatMatter(given: string): Gathered {
    const canBeUnset = this.any(given, 'unset', (piece) => piece === UNSET);
    const words = gather([]);
    const parts = this.partsOf(given, true);
    words.is.canBeUnset = canBeUnset;
    words.is.isOfWords = isList(given) || given.includes(BREAK);
    if (!parts) {
      this.isCut ||= this.canTellMost(given);
      return words;
    }
    words.is.canBeEmpty = canBeUnset || given === '' || this.canBeEmpty(given);
    words.is.isSeveral = parts.first.size > 0;
    words.is.isSeveralInOne = words.is.isOfWords && this.any(given, 'several in one', (piece) => /\s/.test(piece));
    for (const [isFirst, own] of [[true, parts.alone], [true, parts.first], [false, parts.inner], [false, parts.last]] as const) {
      for (const each of own) {
        const word = this.readWord(each);
        words.is.isAnyNumber ||= word === UNKNOWN_WORDS;
        words.is.goesOn ||= word === ';' || word === '|';
        const sort = this.sortOf(word);
        if (!sort || (own === parts.inner && isOnlyAPart(word))) continue;
        // It reads a file, or it is this folder.
        if (word === '.') words.what.add(word);
        for (const part of this.saidBy(word, sort)) {
          words[sort].add(part);
          if (isFirst) words.begins.add(part);
        }
      }
    }
    if (!words.is.isSeveral) return words;
    if (hasPlaces(given)) {
      // What stands behind which of them can't be told.
      for (const name of [...words.program, ...words.front, ...words.called, ...words.does.size > 0 && words.what.size > 0 ? [''] : []]) putBehind(words.behind, name, words);
      return words;
    }
    let names: string[] = [];
    let own: Behind = { does: new Set(), what: new Set() };
    const end = (): void => {
      if (own.does.size > 0 && own.what.size > 0) putBehind(words.behind, '', own);
      names = [];
      own = { does: new Set(), what: new Set() };
    };
    for (const each of commandsApart(given.replaceAll('\n', ' ; ')).split(/[ \t\uE002]+/)) {
      const word = this.readWord(each);
      if (word === ';' || word === '|') end();
      const sort = this.sortOf(word);
      if (!sort || sort === 'set') continue;
      if (sort === 'does' || sort === 'what' || (word === '.' && names.length > 0)) {
        const more = { does: new Set<string>(), what: new Set<string>() };
        for (const part of this.saidBy(word, sort)) more[sort === 'does' ? 'does' : 'what'].add(part);
        if (names.length === 0) putBehind(new Map([['', own]]), '', more);
        for (const name of names) putBehind(words.behind, name, more);
      } else {
        names.push(word);
        putBehind(words.behind, word, { does: new Set(), what: new Set() });
      }
    }
    end();
    return words;
  }

  /** The word itself, or each value that is put into it. */
  private saidBy(word: string, sort: (typeof KINDS_OF_WORDS)[number]): readonly string[] {
    return sort === 'what' && !this.isTold(word) ? [...word.matchAll(PUT_IN_RE)].map(([value]) => value) : [word];
  }

  /**
   * One text that stands for all with these words. What of a command can go on in what stands beside it is there by itself; whole
   * commands are there once, with everything that they could do it with.
   */
  private withWords(words: Gathered): string {
    const { isOfWords, canBeUnset, canBeEmpty, goesOn, isSeveral, isSeveralInOne, isAnyNumber } = words.is;
    const [set, front, called, program, does, what] = KINDS_OF_WORDS.map((sort) => [...words[sort]].sort()) as [string[], string[], string[], string[], string[], string[]];
    const idle = isAnyNumber ? UNKNOWN_WORDS : UNKNOWN;
    const all = [...canBeUnset ? [UNSET] : [], ...canBeEmpty ? [''] : [], idle];
    // The options with values in them are one with all of these.
    const flagsOf = (own: Iterable<string>): string[] => {
      const flags = [...own].filter((word) => word !== '>');
      const values = new Set(flags.flatMap((word) => word.match(PUT_IN_RE) ?? []));
      return [...flags.filter((word) => !word.includes('$')).sort(), ...values.size > 0 ? [`-${[...values].sort().join('')}`] : []];
    };
    const wholeOf = (name: string): string[] => {
      const { does: own, what: with_ } = words.behind.get(name) ?? { does: NONE, what: NONE };
      const [flags, whats] = [flagsOf(own), [...with_].sort()];
      return [...name === '' ? [] : [name], ...name === 'find' ? [...whats, ...flags] : [...flags, ...name === 'chmod' ? [UNKNOWN] : [], ...whats]];
    };
    const whole = [...program, ...front.filter((name) => name === 'find')].map(wholeOf);
    const inOne = whole.map((own) => own.join(' '));
    const others = wholeOf('');
    // What is done with a program behind one of these is found where that stands in front.
    const calls = [...front, ...called.filter((name) => this.around.isStarted(name))].filter((name) => !GOES_THERE_RE.test(name) && name !== 'find').map(wholeOf);
    const goes = front.filter((name) => GOES_THERE_RE.test(name)).flatMap((name) => [...words.behind.get(name)?.what ?? []].sort().map((where) => [name, where]));
    const parts = [...what, ...program, ...front, ...called, ...flagsOf(does)];
    if (!isSeveral) return this.oneOf([...new Set([...all, ...parts, ...set, ...does.includes('>') ? ['>'] : []])], isOfWords, true);
    // What doesn't begin with one of them has something else in front, and stands behind that. The options with values are one word.
    const isFirst = (word: string): boolean => words.begins.has(word) || (word.startsWith('-') && word.includes('$'));
    const led = (own: readonly string[], isAny = false): readonly string[] => (isAny ? own.some(isFirst) : isFirst(own[0] ?? '')) ? own : [idle, ...own];
    if (isOfWords) {
      const items = isSeveralInOne && inOne.length > 0 ? [inOne.join(' ; ')] : [];
      for (const own of [...parts.map((part) => [part]), ...whole, ...calls.map((own) => [...own, ...items]), ...goes]) all.push(joined(led(own)));
      for (const own of [set, items, others]) if (own.length > 0) all.push(joined(led(own, true)));
      return this.oneOf([...new Set(all)], true, true);
    }
    const start = `${goesOn ? `${idle} ; ` : words.begins.size > 0 ? '' : `${idle} `}${set.map((each) => `${each} ; `).join('')}`;
    all.push(
      ...[...parts.map((part) => [part]), ...whole, ...calls].map((own) => led(own).join(' ')),
      ...[set, others].filter((own) => own.length > 0).map((own) => led(own, true).join(' ')),
      ...goes.map((own) => `${start}${[own.join(' '), ...inOne].join(' ; ')}`),
      ...does.includes('>') ? [led(['>']).join(' '), ...what.filter((where) => where.includes('/dev/')).map((where) => `${start}${idle} > ${where}`)] : [],
      ...goesOn || set.length > 0 ? [`${start}${[...calls.map((own) => own.join(' ')), ...inOne].join(' ; ')}`] : [],
    );
    return this.oneOf([...new Set(all)], false, true);
  }

  /** What such a word is for in a command. Nothing: that isn't known, and it doesn't matter. */
  private sortOf(word: string): (typeof KINDS_OF_WORDS)[number] | undefined {
    if (word === ';' || word === '|' || isOnlyAMark(word)) return undefined;
    if (word === '>' || word.startsWith('-')) return 'does';
    if (this.around.hasOwnWay(word)) return 'front';
    if (IS_A_PROGRAM_RE.test(word)) return 'program';
    if (SETS_ONE_RE.test(word) && !word.startsWith('of=')) return word.endsWith(`=${UNKNOWN}`) ? undefined : 'set';
    if (this.isTold(word)) return 'what';
    if (word.includes('$')) return 'what';
    return this.around.isCalled(word.trim()) ? 'called' : undefined;
  }

  /** Whether such a word is always kept: a program that is never run with something big, or that. */
  private isTold(word: string): boolean {
    return this.foundOut(this.told, word, () => hasArgument(word) || IS_A_PROGRAM_RE.test(word) || DOES_MOST_RE.test(word) || this.around.bigFolders.test(word) || HOLDS_A_DEVICE_RE.test(word) || (NAMED_INSIDE_RE.test(word) && MATTERS_RE.test(word)));
  }

  /** Each of its lines or words is there or not. */
  private inPiecesOf(given: string, kept: Kept): string {
    const canBeUnset = this.any(given, 'unset', (piece) => piece === UNSET);
    const known = canBeUnset ? this.over(given, 'known', (piece) => piece.replaceAll(UNSET, '')) : given;
    // What stands within it is made few first: it stands at many places.
    const text = kept === 'everything' ? known : known.replace(PLACES_RE, (mark) => (isLiteral(mark) ? mark : this.changed(mark, (option) => this.reduced(option, kept), isList(mark))));
    const isOfWords = isList(text) || text.includes(BREAK);
    const orUnset = (after: string): string => (canBeUnset ? this.oneOf([UNSET, after], false) : after);
    // Of very many only those that can be part of what is never run.
    const kindsIn = (words: ReadonlySet<string>): readonly string[] => {
      const kinds = [...this.kindsAmong(words, kept)].sort();
      return kinds.length <= MAX_FLAT ? kinds : [...kinds.filter(this.canBePart), UNKNOWN];
    };
    for (const separator of isOfWords ? [BREAK] : SEPARATORS) {
      if (!isOfWords && !this.any(text, `has ${separator}`, (piece) => piece.includes(separator))) continue;
      const parts = this.partsOf(isOfWords ? text : this.over(text, `between ${separator}`, (piece) => piece.replaceAll(separator, BREAK), true));
      if (!parts) continue;
      const [alone, first, inner, last] = [kindsIn(parts.alone), kindsIn(parts.first), kindsIn(parts.inner), kindsIn(parts.last)] as const;
      if ([alone, first, inner, last].some(({ length }) => length > MAX_FLAT)) continue;
      const several = first.length === 0 ? [] : [[
        this.oneOf(first.map((word) => `${word}${separator}`), isOfWords),
        ...inner.map((word) => this.oneOf(['', `${word}${separator}`], isOfWords)),
        this.oneOf(last, isOfWords),
      ].join('')];
      return orUnset(this.oneOf([...alone, ...several], isOfWords));
    }
    const words = this.wordsIn(text);
    const kinds = words && kindsIn(words);
    if (kinds && kinds.length <= MAX_FLAT) return orUnset(this.oneOf(this.canBeEmpty(text) ? ['', ...kinds.filter(Boolean)] : kinds, isOfWords));
    this.isCut ||= this.canTellMost(text);
    return UNKNOWN;
  }

  /** The kinds of all that it can come to. Nothing when they are many. */
  private kindsOf(text: string, kept: Kept): ReadonlySet<string> | undefined {
    let all: ReadonlySet<string> = NOTHING;
    for (const piece of piecesIn(text)) {
      const own = !hasPlaces(piece) ? [piece] : isLiteral(piece) ? this.kindsOf(this.literalOf(piece, 0), kept) : this.kindsOfPlace(this.placeOf(piece), kept);
      if (!own) return undefined;
      const next = new Set<string>();
      for (const front of all) for (const back of own) next.add(front + back);
      this.spend(next.size * 10);
      if (next.size > MAX_FLAT) return undefined;
      all = next;
    }
    this.spend(text.length);
    return this.kindsAmong(all, kept);
  }

  private kindsOfPlace({ options, kinds }: Place, kept: Kept): ReadonlySet<string> | undefined {
    const known = kinds.get(kept);
    if (known !== undefined) return known ?? undefined;
    const all = new Set<string>();
    for (const option of new Set(options)) {
      const own = this.kindsOf(option, kept);
      if (own) for (const each of own) all.add(each);
      if (!own || all.size > MAX_FLAT) {
        kinds.set(kept, null);
        return undefined;
      }
    }
    kinds.set(kept, all);
    return all;
  }

  /** What is left of it where some ways are ruled out already. */
  under(text: string, ways: Ways): string {
    if (ways.size === 0 || !hasPlaces(text)) return text;
    const known = this.left.get(ways) ?? new Map<string, string>();
    this.left.set(ways, known);
    const go = (each: string): string => (!hasPlaces(each) ? each : each.replace(PLACES_RE, (mark) => {
      const before = known.get(mark);
      if (before !== undefined) return before;
      let after = mark;
      if (isLiteral(mark)) {
        const own = this.literalOf(mark, 0);
        const text = go(own);
        if (text !== own) after = this.literal(text);
      } else {
        const own = this.meetingsIn(mark);
        if ([...ways.keys()].some((meeting) => own.has(meeting))) {
          const place = this.placeOf(mark);
          const open = ways.get(place.meeting);
          const instead = open ? place.options.find((_, way) => open.has(way)) ?? UNKNOWN : '';
          after = this.either(place.meeting, place.options.map((option, way) => go(!open || open.has(way) ? option : instead)), place.isList);
        }
      }
      known.set(mark, after);
      return after;
    }));
    const after = known.get(text) ?? go(text);
    known.set(text, after);
    return after;
  }

  /** What several texts can come to together. Nothing when that is very much. */
  allOf(texts: readonly string[]): string | undefined {
    const text = texts.join(BETWEEN);
    if (this.isMany(text)) return undefined;
    return [...new Set([...this.alternatives(text, ALL_WAYS)].map(([each]) => each))].sort().join('\0');
  }

  private meetingsIn(text: string): ReadonlySet<number> {
    const meetings = new Set<number>();
    for (const mark of text.match(PLACES_RE) ?? []) {
      if (isLiteral(mark)) for (const each of this.meetingsIn(this.literalOf(mark, 0))) meetings.add(each);
      else {
        const place = this.placeOf(mark);
        if (!place.meetings) {
          const all = new Set([place.meeting]);
          for (const option of new Set(place.options)) if (hasPlaces(option)) for (const each of this.meetingsIn(option)) all.add(each);
          this.spend(all.size);
          place.meetings = all;
        }
        for (const each of place.meetings) meetings.add(each);
      }
    }
    return meetings;
  }

  /** Whether no two places in these texts have anything to do with each other: then they stand for everything that texts of the same shapes can. */
  areApart(texts: readonly string[]): boolean {
    const seen = new Set<number>();
    const go = (text: string): boolean => (text.match(PLACES_RE) ?? []).every((mark) => {
      if (isLiteral(mark)) return go(this.literalOf(mark, 0));
      const { meeting, options } = this.placeOf(mark);
      if (seen.has(meeting)) return false;
      seen.add(meeting);
      return [...new Set(options)].every(go);
    });
    return texts.every(go);
  }

  /**
   * Which meeting of the other texts stands for which one of these when they are made up alike. Those of a text that isn't made up
   * alike are missing; `isAll` says whether there is none.
   */
  meetingsAlike(texts: readonly string[], others: readonly string[]): { readonly meetings: Map<number, number>; readonly isAll: boolean } {
    let meetings = new Map<number, number>();
    let taken = new Set<number>();
    const alike = new Map<string, string>();
    const go = (text: string, other: string): boolean => {
      if (!hasPlaces(text) || !hasPlaces(other)) return text === other;
      const own = piecesIn(text);
      const theirs = piecesIn(other);
      this.spend(text.length);
      return own.length === theirs.length && own.every((piece, i) => {
        const their = theirs[i]!;
        if (!hasPlaces(piece) || !hasPlaces(their)) return piece === their;
        if (alike.get(piece) === their) return true;
        if (isLiteral(piece) || isLiteral(their)) return isLiteral(piece) && isLiteral(their) && go(this.literalOf(piece, 0), this.literalOf(their, 0));
        const [one, two] = [this.placeOf(piece), this.placeOf(their)];
        const known = meetings.get(one.meeting);
        if (known === undefined ? taken.has(two.meeting) : known !== two.meeting) return false;
        if (one.isList !== two.isList || one.options.length !== two.options.length) return false;
        meetings.set(one.meeting, two.meeting);
        taken.add(two.meeting);
        if (!one.options.every((option, way) => go(option, two.options[way]!))) return false;
        alike.set(piece, their);
        return true;
      });
    };
    let isAll = true;
    texts.forEach((text, i) => {
      const before = { meetings: new Map(meetings), taken: new Set(taken) };
      if (go(text, others[i]!)) return;
      ({ meetings, taken } = before);
      alike.clear();
      isAll = false;
    });
    return { meetings, isAll };
  }

  /**
   * For a list of which too many words can be there or not: each of them in front of all others. Nothing worse can come of any of its
   * forms. Nothing when it is no list.
   */
  eachInFront(text: string): string | undefined {
    const words = isList(text) ? this.wordsIn(text) : undefined;
    if (!words || words.size > ALL_TRIED * 2) return undefined;
    const all = [...words];
    return this.oneOf([...all.map((word) => joined([word, ...all.filter((other) => other !== word)])), ...this.canBeEmpty(text) ? [''] : []], true);
  }

  /** The same texts at another time: with the meetings that are named for theirs, and new ones for all others. */
  renewing(meetings: Map<number, number>): (text: string) => string {
    const done = new Map<string, string>();
    const renew = (text: string): string => (!hasPlaces(text) ? text : text.replace(PLACES_RE, (mark) => {
      const known = done.get(mark);
      if (known !== undefined) return known;
      let after: string;
      if (isLiteral(mark)) {
        const own = this.literalOf(mark, 0);
        const text = renew(own);
        after = text === own ? mark : this.literal(text);
      } else {
        const place = this.placeOf(mark);
        const meeting = meetings.get(place.meeting) ?? this.meeting();
        meetings.set(place.meeting, meeting);
        const options = place.options.map(renew);
        this.spend(options.length * 4);
        if (meeting === place.meeting && options.every((option, way) => option === place.options[way])) after = mark;
        else {
          after = this.add({ meeting, options, isList: place.isList, depth: place.depth });
          // What was found out about it holds for this one as well.
          const { answers, leadsTo, few, parts, shape } = place;
          Object.assign(this.placeOf(after), { answers, leadsTo, few, parts, shape });
          if (this.gists.has(mark)) this.gists.add(after);
        }
      }
      done.set(mark, after);
      return after;
    }));
    return renew;
  }
}
