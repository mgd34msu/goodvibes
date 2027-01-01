/** How things stand while a command is gone through (`shell-expansion.ts`): its variables, functions, files and what was printed so far. */
import { ALL_WAYS, type Ways } from './possible-values.ts';

export interface Variable {
  /** By their place; a plain value is the one at 0, and one that was taken away has none. */
  readonly items: ReadonlyMap<string, string>;
  readonly isExported: boolean;
  readonly letters?: 'l' | 'u' | undefined;
  /**
   * The name of the variable, or of the one entry `name[place]`, that it stands for (`declare -n`). Empty as long as nobody has said for
   * which. With places in it, it is one of several; `UNSET` among them: then it holds a value itself.
   */
  readonly standsFor?: string | undefined;
  /** `IS_ARRAY` for one that can't stand for something else because it is an array. With places in it, it is that only in some of the ways. */
  readonly kind?: string | undefined;
}
export const IS_ARRAY = 'a';

/** What a variable of a function was before it, and for which ways, when it became one of the function only there. */
export interface Before {
  readonly variable: Variable | undefined;
  readonly only?: { readonly meeting: number; readonly count: number; readonly ways: ReadonlySet<number> } | undefined;
}

/** For a variable of which only that was asked what kind it is, and not its value; and for one of which only that and whether it has several. */
export const kindOnly = (name: string): string => `&${name}`;
export const kindAndSize = (name: string): string => `#${name}`;
export const withoutValue = (name: string): string | undefined => (/^[&#]/.test(name) ? name.slice(1) : undefined);

/** The names that somebody wanted to know the meaning of, as far as it is still the one from the beginning. */
export class Asked<T> {
  names: Set<string> | undefined;
  start: Named<T> | undefined;
  /** Every name that was given a meaning somewhere. */
  readonly given = new Set<string>();
  /** For whoever wants to hear of every name that is asked for, whatever it means. */
  onAsk: ((name: string) => void) | undefined;

  note(name: string, meaning: T | undefined): void {
    this.onAsk?.(name);
    if (this.names) this.noteIn(this.names, name, meaning);
  }

  private noteIn(names: Set<string>, name: string, meaning: T | undefined): void {
    const own = withoutValue(name);
    if (this.start?.peek(own ?? name) === meaning) names.add(name);
    // It isn't there any more, or it wasn't handed on.
    else if (meaning === undefined && own === undefined) names.add(kindOnly(name));
  }
}

/** What a name means where it wasn't given a meaning of its own, for a function with these variables. That can become more at any time. */
export interface Otherwise<T> {
  readonly outer: World['outer'];
  readonly of: (name: string) => T | undefined;
}

/** The newest ones first, each layer for more of them than the one before, so that little is copied for one that is new. */
type Layers<T> = ReadonlyArray<ReadonlyMap<string, T | undefined>>;
const MOST_IN_LAYERS = [8, 64, 512, Infinity];
const NO_LAYER: ReadonlyMap<string, never> = new Map<string, never>();

type IsSame<T> = (one: T | undefined, other: T | undefined) => boolean;
/** Two large layers are compared once, always in the same way: one command after the other has the same ones. */
const LARGE_LAYER = 64;
const comparedBefore = new WeakMap<object, WeakMap<object, readonly string[]>>();

function namesApart<T>(one: ReadonlyMap<string, T | undefined>, other: ReadonlyMap<string, T | undefined>, isSame: IsSame<T>): readonly string[] {
  const known = comparedBefore.get(one)?.get(other);
  if (known) return known;
  const names = [...one].flatMap(([name, meaning]) => (other.has(name) && isSame(meaning, other.get(name)) ? [] : [name]));
  for (const name of other.keys()) if (!one.has(name)) names.push(name);
  if (one.size + other.size > LARGE_LAYER) {
    const others = comparedBefore.get(one) ?? new WeakMap<object, readonly string[]>();
    comparedBefore.set(one, others);
    others.set(other, names);
  }
  return names;
}

/** Never changed: `with` gives new ones, which share with the old ones what stays. */
export class Named<T> {
  constructor(private readonly layers: Layers<T> = [], private readonly asked?: Asked<T>, readonly otherwise?: Otherwise<T>) {}

  get(name: string): T | undefined {
    const meaning = this.peek(name);
    this.asked?.note(name, meaning);
    return meaning;
  }

  /** The same without writing down that somebody asked. */
  peek(name: string): T | undefined {
    return this.own(name) ?? this.otherwise?.of(name);
  }

  /** The meaning that it was given here. */
  own(name: string): T | undefined {
    for (const layer of this.layers) {
      const meaning = layer.get(name);
      if (meaning !== undefined || layer.has(name)) return meaning;
    }
    return undefined;
  }

  with(name: string, value: T | undefined): Named<T> {
    this.asked?.given.add(name);
    return this.changed([[name, value]]);
  }

  /** The same, with these as if they had never been given a meaning here. */
  without(names: Iterable<string>): Named<T> {
    const own = [...names].filter((name) => this.own(name) !== undefined);
    return own.length > 0 ? this.changed(own.map((name) => [name, undefined])) : this;
  }

  private changed(changes: ReadonlyArray<readonly [string, T | undefined]>): Named<T> {
    const newest = new Map(this.layers[0]);
    for (const [name, value] of changes) newest.set(name, value);
    let at = 0;
    let all = newest;
    while (all.size > MOST_IN_LAYERS[at]!) {
      at += 1;
      const before = this.layers[at];
      if (!before) continue;
      const newer = all;
      all = new Map(before);
      for (const [name, value] of newer) all.set(name, value);
    }
    return new Named([...Array.from({ length: at }, () => NO_LAYER), all, ...this.layers.slice(at + 1)], this.asked, this.otherwise);
  }

  only(isIn: (value: T, name: string) => boolean, otherwise?: Otherwise<T>): Named<T> {
    return this.of(this.all().filter(([name, value]) => isIn(value, name)), otherwise);
  }

  /** Of the meanings given here only these. */
  onlyThese(names: readonly string[]): Named<T> {
    return this.of(names.map((name) => [name, this.own(name)]), this.otherwise);
  }

  private of(names: ReadonlyArray<readonly [string, T | undefined]>, otherwise?: Otherwise<T>): Named<T> {
    return new Named([NO_LAYER, NO_LAYER, NO_LAYER, new Map(names)], this.asked, otherwise);
  }

  for(otherwise: Otherwise<T>): Named<T> {
    return new Named(this.layers, this.asked, otherwise);
  }

  get size(): number {
    return this.layers.reduce((sum, { size }) => sum + size, 0);
  }

  all(): Array<readonly [string, T]> {
    return [...new Map(this.layers.toReversed().flatMap((layer) => [...layer]))].flatMap(([name, value]) => (value === undefined ? [] : [[name, value] as const]));
  }

  /** The same with each of these. */
  withThese(meanings: ReadonlyArray<readonly [string, T | undefined]>): Named<T> {
    return meanings.length > 0 ? this.changed(meanings) : this;
  }

  /** The names that weren't given the same meaning here as there. Unlike `differing`, this also looks at whether two meanings come to the same. */
  unlike(other: Named<T>, isSame: IsSame<T>): string[] {
    if (this.layers === other.layers) return [];
    const names = new Set<string>();
    MOST_IN_LAYERS.forEach((_, at) => {
      const [here, there] = [this.layers[at] ?? NO_LAYER, other.layers[at] ?? NO_LAYER];
      if (here !== there) for (const name of namesApart(here, there, isSame)) names.add(name);
    });
    return [...names].filter((name) => !isSame(this.own(name), other.own(name)));
  }

  /** The names that were given another meaning in one of the others. */
  differing(others: readonly Named<T>[]): string[] {
    if (others.every((other) => other === this)) return [];
    const names = new Set<string>();
    // What stands in a layer that all of them share is the same in all of them.
    MOST_IN_LAYERS.forEach((_, at) => {
      if (others.every(({ layers }) => layers[at] === this.layers[at])) return;
      for (const { layers } of [this, ...others]) for (const name of layers[at]?.keys() ?? []) names.add(name);
    });
    return [...names].filter((name) => {
      const own = this.own(name);
      return others.some((other) => other.own(name) !== own);
    });
  }
}

/** What a name can be the name of. */
export const KINDS_OF_NAMES = ['variables', 'functions', 'aliases', 'files'] as const;
export const NAMES_OF_TEXTS = ['functions', 'aliases', 'files'] as const;
export type KindOfName = (typeof KINDS_OF_NAMES)[number];
export type Names = Readonly<Record<KindOfName, Set<string>>>;
/** New ones, with those of all of them. */
export function namesOf(...all: ReadonlyArray<Names | undefined>): Names {
  const of = (kind: KindOfName): Set<string> => new Set(all.flatMap((names) => [...names?.[kind] ?? []]));
  return { variables: of('variables'), functions: of('functions'), aliases: of('aliases'), files: of('files') };
}
export const countOf = (names: Names): number => KINDS_OF_NAMES.reduce((sum, kind) => sum + names[kind].size, 0);
export type AskedFor = { readonly variables: Asked<Variable> } & { readonly [K in (typeof NAMES_OF_TEXTS)[number]]: Asked<string> };

/** How things stand when a command begins. */
export class World {
  /** Which ways lead here, of those where it had to be told apart. */
  ways: Ways = ALL_WAYS;
  variables: Named<Variable>;
  /** Each by its number. */
  functions: Named<string>;
  aliases: Named<string>;
  /** Files that were written with a known text. */
  files: Named<string>;
  args: readonly string[] | undefined;
  /** What is left of the standard input, when it is known, or the file it comes from. */
  input: string | undefined;
  inputPath: string | undefined;
  hasRead = false;
  hasInputEnded = false;
  canInputHaveEnded = false;
  /** Whether what is printed goes anywhere but to the screen, and what was printed so far then. */
  isHeard = false;
  printed = '';
  /** What the variables of the running function were before it. */
  outer: ReadonlyMap<string, Before> | undefined;
  atEnd: readonly string[] = [];
  isAllExported = false;
  isElsewhere = false;
  isFolderFromValue = false;

  constructor(asked: AskedFor) {
    this.variables = new Named([], asked.variables);
    this.functions = new Named([], asked.functions);
    this.aliases = new Named([], asked.aliases);
    this.files = new Named([], asked.files);
  }

  copy(): World {
    const world: World = Object.create(World.prototype);
    return Object.assign(world, this);
  }

  put(name: string, variable: Variable | undefined): void {
    this.variables = this.variables.with(name, variable);
  }

  /** For what is started from here: only what is handed on. */
  onlyExported(): World {
    const child = this.copy();
    child.variables = this.variables.only(({ isExported }) => isExported);
    child.outer = undefined;
    child.args = [];
    return child;
  }
}

/** The names that mean something else at the end, of these kinds. */
export function changedBetween(start: World, end: World, kinds: readonly KindOfName[] = KINDS_OF_NAMES): Names {
  const names = namesOf();
  for (const kind of kinds) for (const name of kind === 'variables' ? end.variables.differing([start.variables]) : end[kind].differing([start[kind]])) names[kind].add(name);
  return names;
}
