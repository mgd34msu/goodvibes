/** How things stand while a command is gone through (`written-out.ts`): its variables, functions, files and what was printed so far. */
import { ALL_WAYS, type Ways } from './possible-texts.ts';

export interface Variable {
  /** By their place; a plain value is the one at 0, and one that was taken away has none. */
  readonly items: ReadonlyMap<string, string>;
  readonly isExported: boolean;
  readonly letters?: 'l' | 'u' | undefined;
  /** It holds the name of another one and stands for that. */
  readonly isReference?: boolean | undefined;
}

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

  note(name: string, meaning: T | undefined): void {
    if (this.names) this.noteIn(this.names, name, meaning);
  }

  private noteIn(names: Set<string>, name: string, meaning: T | undefined): void {
    const own = withoutValue(name);
    if (this.start?.peek(own ?? name) === meaning) names.add(name);
    // It isn't there any more, or it wasn't handed on.
    else if (meaning === undefined && own === undefined) names.add(kindOnly(name));
  }
}

/** Never changed: `with` gives new ones, which share with the old ones what stays. */
export class Named<T> {
  constructor(
    private readonly base: ReadonlyMap<string, T | undefined> = new Map(),
    private readonly newer: ReadonlyMap<string, T | undefined> = new Map(),
    private readonly asked?: Asked<T>,
  ) {}

  get(name: string): T | undefined {
    const meaning = this.peek(name);
    this.asked?.note(name, meaning);
    return meaning;
  }

  /** The same without writing down that somebody asked. */
  peek(name: string): T | undefined {
    return this.newer.has(name) ? this.newer.get(name) : this.base.get(name);
  }

  with(name: string, value: T | undefined): Named<T> {
    this.asked?.given.add(name);
    const newer = new Map(this.newer).set(name, value);
    return newer.size < Math.max(64, this.base.size / 4) ? new Named(this.base, newer, this.asked) : new Named(new Map([...this.base, ...newer]), new Map(), this.asked);
  }

  /** The same with several of them, which nobody has asked for. */
  withAll(values: Iterable<readonly [string, T | undefined]>): Named<T> {
    const newer = new Map(this.newer);
    for (const [name, value] of values) if ((newer.has(name) ? newer.get(name) : this.base.get(name)) !== value) newer.set(name, value);
    return new Named(this.base, newer, this.asked);
  }

  only(isIn: (value: T) => boolean): Named<T> {
    return new Named(new Map(this.all().filter(([, value]) => isIn(value))), new Map(), this.asked);
  }

  get size(): number {
    return this.base.size + this.newer.size;
  }

  all(): Array<readonly [string, T]> {
    return [...new Map([...this.base, ...this.newer])].flatMap(([name, value]) => (value === undefined ? [] : [[name, value] as const]));
  }

  /** The names that can stand for something else in one of the others. */
  differing(others: readonly Named<T>[]): string[] {
    if (others.every((other) => other === this)) return [];
    const isOneBase = others.every(({ base }) => base === this.base);
    const names = new Set([this, ...others].flatMap(({ base, newer }) => [...isOneBase ? [] : base.keys(), ...newer.keys()]));
    return [...names].filter((name) => {
      const own = this.peek(name);
      return others.some((other) => other.peek(name) !== own);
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

const NO_NAMES: ReadonlySet<string> = new Set();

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
  /** The variables that mean here exactly what they were set to last, where others can be what they were set to anywhere. */
  here: ReadonlySet<string> = NO_NAMES;
  /** After how many changes to what the others can be it was looked up here. Without a number that has to be done first. */
  asOf: number | undefined;

  constructor(asked: AskedFor) {
    this.variables = new Named(undefined, undefined, asked.variables);
    this.functions = new Named(undefined, undefined, asked.functions);
    this.aliases = new Named(undefined, undefined, asked.aliases);
    this.files = new Named(undefined, undefined, asked.files);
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
    child.asOf = undefined;
    return child;
  }
}

/** The names that mean something else at the end, of these kinds. */
export function changedBetween(start: World, end: World, kinds: readonly KindOfName[] = KINDS_OF_NAMES): Names {
  const names = namesOf();
  for (const kind of kinds) for (const name of kind === 'variables' ? end.variables.differing([start.variables]) : end[kind].differing([start[kind]])) names[kind].add(name);
  return names;
}
