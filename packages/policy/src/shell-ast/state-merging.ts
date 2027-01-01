/**
 * One state of things that stands for several (`shell-state.ts`): every variable, function and file can be whatever it was in one of them.
 * For a command that is gone through as a whole instead of step by step (`shell-expansion.ts`).
 */
import { UNKNOWN, UNKNOWN_WORDS, UNSET, asItem, hasPlaces, isList, joined, type Kept, type PossibleTexts } from './possible-values.ts';
import { NAMES_OF_TEXTS, type Names, type Variable, type World } from './shell-state.ts';

/** What is asked about how things stand before the command changes anything. */
interface Outside {
  spend(steps: number, chars?: number): void;
  /** What a variable holds before the command sets it. */
  outside(world: World, name: string): string | undefined;
}

/** In a longer list the words aren't kept each at its place. */
export const MOST_ITEMS_APART = 256;
/** What all else is looked up from stays as it is. */
const EXACT = new Set(['PWD', 'OLDPWD', 'HOME', 'IFS']);

export const isSameList = (one: readonly string[] | undefined, other: readonly string[] | undefined): boolean =>
  one === other || (one !== undefined && one.length === other?.length && one.every((text, i) => text === other[i]));
const isAnyLength = (words: readonly string[]): boolean => words.length === 1 && isList(words[0]!);

export function isSameVariable(one: Variable | undefined, other: Variable | undefined): boolean {
  if (one === other) return true;
  return one !== undefined && other !== undefined && one.isExported === other.isExported && one.letters === other.letters && one.standsFor === other.standsFor
    && one.kind === other.kind && one.items.size === other.items.size && [...one.items].every(([place, text]) => other.items.get(place) === text);
}

/** Whether a part begins the same: with the same arguments, the same input, and these variables. */
export const isSameStart = (one: World, other: World, names: readonly string[]): boolean =>
  isSameList(one.args, other.args) && one.input === other.input && one.inputPath === other.inputPath
  && names.every((name) => isSameVariable(one.variables.peek(name), other.variables.peek(name)));

/** The same for everything else that can be different there, but not for what names mean, the arguments and what is left for the end. */
export function isSameButNames(one: World, other: World): boolean {
  if (one === other) return true;
  const isSameOuter = one.outer === other.outer || (one.outer !== undefined && one.outer.size === other.outer?.size && [...one.outer].every(([name, before]) => {
    const own = other.outer?.get(name);
    return own !== undefined && own.only === before.only && isSameVariable(own.variable, before.variable);
  }));
  return isSameOuter && one.printed === other.printed && one.isHeard === other.isHeard && one.isElsewhere === other.isElsewhere
    && one.isAllExported === other.isAllExported && one.isFolderFromValue === other.isFolderFromValue && one.hasRead === other.hasRead
    && one.hasInputEnded === other.hasInputEnded && one.canInputHaveEnded === other.canInputHaveEnded
    && (one.ways === other.ways || (one.ways.size === 0 && other.ways.size === 0)) && one.input === other.input && one.inputPath === other.inputPath;
}

export class OneForSeveral {
  /** What two texts came to: the same ones meet again and again. */
  private readonly pairs = new Map<string, Map<string, Map<string, string>>>();

  constructor(private readonly texts: PossibleTexts, private readonly around: Outside) {}

  /** Everything that one of the two can be, where these variables are different. */
  ofBoth(one: World, other: World, variables: readonly string[]): World {
    const worlds = [one, other];
    const both = other.copy();
    // What is the same in both stays as it is, unless it is only for one of the ways.
    const isAnyWay = worlds.every(({ ways }) => ways.size === 0);
    const stays = (text: string): boolean => isAnyWay || !hasPlaces(text);
    const text = (of: (world: World) => string | undefined): string | undefined => {
      const own = of(other);
      return of(one) === own && stays(own ?? '') ? own && this.texts.reduced(own, 'everything') : this.one(worlds, of);
    };
    const { args, atEnd } = other;
    if (args && isSameList(one.args, args) && args.every(stays)) both.args = this.allReduced(args);
    else both.args = this.list(worlds.map(({ args, ways }) => args?.map((arg) => this.texts.under(arg, ways))));
    both.input = text(({ input }) => input);
    both.inputPath = text(({ inputPath }) => inputPath);
    if (!isSameList(one.atEnd, atEnd) || !atEnd.every(stays)) both.atEnd = this.texts.eachOnce(worlds.map(({ atEnd, ways }) => atEnd.map((action) => this.texts.under(action, ways))));
    for (const name of variables) both.put(name, this.variable(name, worlds));
    both.printed = text(({ printed }) => printed) ?? '';
    return both;
  }

  private allReduced(texts: readonly string[]): readonly string[] {
    const after = texts.map((text) => this.texts.reduced(text, 'everything'));
    return isSameList(after, texts) ? texts : after;
  }

  /** The same for one variable, as far as it was set there. */
  eitherOf(name: string, worlds: readonly World[]): Variable | undefined {
    const each = worlds.filter(({ variables }) => variables.peek(name) !== undefined);
    return each.length < 2 ? each[0]?.variables.peek(name) : this.variable(name, each);
  }

  /**
   * Adds what these mean now to everything that they ever mean. Whether that is something new. A function or a file with nothing in it
   * adds nothing.
   */
  addTo(all: World, now: World, changed: Names): boolean {
    let isNew = false;
    for (const name of changed.variables) {
      const [known, variable] = [all.variables.peek(name), now.variables.peek(name)];
      if (!variable || variable === known) continue;
      const both = this.variable(name, known ? [all, now] : [now]);
      if (isSameVariable(both, known) || isSameVariable(both, this.variable(name, [all]))) continue;
      all.put(name, isSameVariable(both, variable) ? variable : both);
      isNew = true;
    }
    for (const kind of NAMES_OF_TEXTS) {
      for (const name of changed[kind]) {
        const [known, text] = [all[kind].peek(name), now[kind].peek(name)];
        if (text === undefined || text === known || (text === '' && known !== undefined)) continue;
        const both = this.text(kind, name, known ? [all, now] : [now]);
        if (known && both === this.text(kind, name, [all])) continue;
        all[kind] = all[kind].with(name, both);
        isNew = true;
      }
    }
    return isNew;
  }

  private wide(texts: readonly string[], isOfWords: boolean, kept: Kept = 'worst'): string {
    if (texts.length !== 2) return this.asOne(texts, isOfWords, kept);
    const [one = '', other = ''] = texts;
    const of = `${kept}${isOfWords}${this.texts.keepsFew}`;
    const pairs = this.pairs.get(of) ?? new Map<string, Map<string, string>>();
    this.pairs.set(of, pairs);
    const others = pairs.get(one) ?? new Map<string, string>();
    pairs.set(one, others);
    const known = others.get(other) ?? this.asOne(texts, isOfWords, kept);
    others.set(other, known);
    this.texts.noteFew(known);
    return known;
  }

  private asOne(texts: readonly string[], isOfWords: boolean, kept: Kept): string {
    this.around.spend(0, texts.reduce((chars, text) => chars + text.length, 0));
    const all = [...new Set(texts.map((text) => this.texts.reduced(text, 'everything')))];
    // What is always the same stays as it is.
    return all.length < 2 ? all[0] ?? '' : this.texts.wide(all, isOfWords, kept);
  }

  private one(worlds: readonly World[], of: (world: World) => string | undefined): string | undefined {
    const [first = UNSET, ...others] = worlds.map((world) => of(world) ?? UNSET);
    const text = !hasPlaces(first) && others.every((other) => other === first) ? first : this.wide(worlds.map((world) => this.texts.under(of(world) ?? UNSET, world.ways)), false);
    return text === UNSET ? undefined : text;
  }

  private text(kind: (typeof NAMES_OF_TEXTS)[number], name: string, worlds: readonly World[]): string | undefined {
    if (kind === 'files') return this.one(worlds, (world) => world.files.peek(name));
    const text = this.texts.eachOf(worlds.map((world) => this.texts.under(world[kind].peek(name) ?? UNSET, world.ways)));
    return text === UNSET ? undefined : text;
  }

  /** Several lists as one, word for word when they are as long, otherwise as one list of any length. */
  private list(lists: ReadonlyArray<readonly string[] | undefined>, kept?: Kept): readonly string[] | undefined {
    if (lists.every((words) => words === undefined)) return undefined;
    const all = lists.map((words) => words ?? [UNKNOWN_WORDS]);
    if (all.some((words) => isAnyLength(words) || words.length !== all[0]!.length)) return [this.wide(all.map((words) => (isAnyLength(words) ? words[0]! : joined(words))), true, kept)];
    return all[0]!.map((_, i) => this.word(all.map((words) => words[i]), kept));
  }

  /** The same variable. A very long list is one of any length from then on, with the words in it that matter. */
  shortened(variable: Variable): Variable {
    const { items } = variable;
    if (items.size <= MOST_ITEMS_APART) return variable;
    const words = [...items.values()];
    const isInOrder = [...items.keys()].every((place) => /^\d+$/.test(place));
    return { ...variable, items: new Map([isInOrder ? ['0', this.wide(['', joined(words)], true)] : [UNKNOWN, this.word(['', ...words])]]) };
  }

  private word(texts: ReadonlyArray<string | undefined>, kept?: Kept): string {
    const isOfWords = texts.some((text) => text === undefined || isList(text));
    return this.wide(texts.map((text) => (text === undefined ? '' : isOfWords ? asItem(text) : text)), isOfWords, kept);
  }

  private variable(name: string, worlds: readonly World[]): Variable | undefined {
    const each = worlds.map((world) => ({ world, variable: world.variables.peek(name) }));
    if (each.every(({ variable }) => variable === undefined)) return undefined;
    // One that only stands for others adds no value.
    const items = each.filter(({ variable }) => variable?.standsFor === undefined || variable.items.size > 0).map(({ world, variable }) => {
      const given = variable?.items ?? new Map([['0', this.around.outside(world, name) ?? UNSET]]);
      return new Map([...given].map(([place, text]) => [place, this.texts.under(text, world.ways)]));
    });
    return {
      items: this.items(items, EXACT.has(name) ? 'everything' : 'worst'),
      isExported: each.some(({ world, variable }) => (variable ? variable.isExported : this.around.outside(world, name) !== undefined)),
      letters: each.find(({ variable }) => variable?.letters !== undefined)?.variable?.letters,
      standsFor: each.every(({ variable }) => variable?.standsFor === undefined) ? undefined
        : this.texts.eachOf(each.flatMap(({ world, variable }) => (variable ? [this.texts.under(variable.standsFor ?? UNSET, world.ways)] : []))),
      kind: each.every(({ variable }) => variable?.kind === undefined) ? undefined : this.texts.eachOf(each.map(({ world, variable }) => this.texts.under(variable?.kind ?? '', world.ways))),
    };
  }

  private items(each: ReadonlyArray<ReadonlyMap<string, string>>, kept: Kept): ReadonlyMap<string, string> {
    const places = [...new Set(each.flatMap((items) => [...items.keys()]))];
    if (places.length > 1 && each.some(({ size }) => size !== places.length)) {
      if (!places.every((place) => /^\d+$/.test(place))) return new Map([[UNKNOWN, this.word(['', ...each.flatMap((items) => [...items.values()])], kept)]]);
      return new Map([['0', this.list(each.map((items) => [...items.values()]), kept)?.[0] ?? '']]);
    }
    return new Map(places.map((place) => [place, this.word(each.map((items) => items.get(place)), kept)]));
  }
}
