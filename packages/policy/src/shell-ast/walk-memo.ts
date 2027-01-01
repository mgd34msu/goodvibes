/**
 * What came of a part of a command when it was carried out (`shell-expansion.ts`), for when it is carried out again with the same around it.
 * A function that is called from a hundred places, or a loop within a loop, is gone through once for each different way things stand
 * then, and not once for each way to get there. What counts is only what it asked for: whatever else is different changes nothing.
 */
import { UNKNOWN, hasPlaces, type PossibleTexts, type Ways } from './possible-values.ts';
import { Asked, KINDS_OF_NAMES, NAMES_OF_TEXTS, changedBetween, countOf, kindAndSize, namesOf, withoutValue, type AskedFor, type KindOfName, type Names, type Variable, type World } from './shell-state.ts';

/** How far the one has come who carries it out. */
export interface Progress {
  spend(steps: number, chars?: number): void;
  withMore(printed: string, more: string): string;
  isSetOutside(name: string): boolean;
  readonly isSpent: boolean;
  /** How deep the present command stands within others, and whether it came from a value. */
  readonly nested: number;
  readonly inValue: number;
  /** How many values were put in. */
  puts: number;
  /** Something was left out because it stands too deep. */
  isLimited: boolean;
}

/** What it asked for, and what that was. */
interface Then {
  readonly start: World;
  readonly names: Names;
  readonly numbers?: readonly number[];
  isApart?: boolean;
  all?: string | null;
}

interface Done extends Then {
  readonly key: string;
  readonly end: World;
  readonly changed: Names;
  readonly puts: number;
  /** Where something was left out it is only good enough for where at least as much would be. */
  readonly isLimited: boolean;
  readonly nested: number;
  /** What isn't over yet, and what this was carried out with as its result. */
  leansOn?: Running | undefined;
}

interface Running extends Then {
  readonly key: string;
  names: Names;
  /** What it comes to, as far as that is known from going through it once. */
  assumed: Done | undefined;
  /** How many names were known when somebody took that for its result. */
  known: number;
  /** The first of those that aren't over yet whose result was taken in it. */
  first: number;
  kept: Done[];
}

const KEPT_FOR_A_PART = 64;
/** What counts of it even for one who doesn't ask for its value. */
const isMoreThanItsValue = ({ standsFor, kind = '' }: Variable): boolean => standsFor !== undefined || hasPlaces(kind);

export class DoneBefore {
  readonly asked: AskedFor = { variables: new Asked(), functions: new Asked(), aliases: new Asked(), files: new Asked() };
  private readonly done = new Map<string, Done[]>();
  private readonly running: Running[] = [];
  private readonly shapes = new Map<string, number>();
  private readonly known = new WeakMap<object, { readonly number: number; readonly hasPlaces: boolean }>();
  private count = 0;

  constructor(private readonly texts: PossibleTexts, private readonly progress: Progress) {}

  get isListening(): boolean {
    return this.asked.variables.names !== undefined;
  }

  /** Which names are asked for while it runs, of those that still mean what they meant at the start. */
  listening<T>(start: World, run: () => T, names: Names = namesOf()): { readonly result: T; readonly names: Names } {
    const { variables } = this.asked;
    const before = [{ names: variables.names, start: variables.start }, ...NAMES_OF_TEXTS.map((kind) => ({ names: this.asked[kind].names, start: this.asked[kind].start }))] as const;
    Object.assign(variables, { names: names.variables, start: start.variables });
    for (const kind of NAMES_OF_TEXTS) Object.assign(this.asked[kind], { names: names[kind], start: start[kind] });
    const result = run();
    KINDS_OF_NAMES.forEach((kind, i) => { Object.assign(this.asked[kind], before[i]); });
    this.hear(names, start);
    return { result, names };
  }

  /** What was found out before with these names is used now. */
  hear(names: Names, now: World): void {
    if (!this.isListening) return;
    for (const name of names.variables) this.asked.variables.note(name, now.variables.peek(withoutValue(name) ?? name));
    for (const kind of NAMES_OF_TEXTS) for (const name of names[kind]) this.asked[kind].note(name, now[kind].peek(name));
  }

  /** Carries it out, or gives back what came of it when it was with the same around it. What can start itself is gone through until nothing new comes of it. */
  carryOut(what: object | string, start: World, rounds: number, run: (start: World) => World): World {
    const { progress } = this;
    const key = `${this.partOf(what, start)} ${this.keyOf(start)}`;
    const before = this.before(key, start);
    if (before) return before;
    const own: Running = { key, start: start.copy(), names: namesOf(), assumed: undefined, known: Infinity, first: this.running.length, kept: [] };
    const at = this.running.push(own) - 1;
    const wasLimited = progress.isLimited;
    let end: World;
    let done: Done | undefined;
    for (let round = 1; ; round += 1) {
      progress.isLimited = false;
      own.known = Infinity;
      const { puts } = progress;
      const { names } = own;
      end = this.listening(own.start, () => run(Object.assign(start.copy(), { printed: '' })), names).result;
      done = progress.isSpent || end.outer !== start.outer ? undefined : this.doneBy(own, end, progress.puts - puts);
      if (!done || own.known === Infinity || round >= rounds) break;
      if (own.known === countOf(names) && this.isNoMore(done, own.assumed)) break;
      this.forget(own.kept);
      own.kept = [];
      own.names = namesOf(names);
      own.assumed = done;
    }
    this.running.pop();
    progress.isLimited ||= wasLimited;
    if (done) this.keep(done, own, at);
    else {
      this.forget(own.kept);
      if (own.first < at) this.leanOn(own.first);
    }
    return Object.assign(end.copy(), { printed: progress.withMore(start.printed, end.printed) });
  }

  private before(key: string, start: World): World | undefined {
    const { progress } = this;
    for (const done of (this.done.get(key) ?? []).toReversed()) {
      if (done.isLimited && done.nested > progress.nested) continue;
      const meetings = this.meetingsIfSame(done, start);
      if (!meetings) continue;
      this.hear(done.names, start);
      if (done.leansOn) this.leanOn(this.running.indexOf(done.leansOn));
      progress.isLimited ||= done.isLimited;
      return this.again(done, start, meetings);
    }
    for (let i = this.running.length - 1; i >= 0; i -= 1) {
      const own = this.running[i]!;
      if (own.key !== key) continue;
      const { names, assumed } = own;
      const meetings = this.meetingsIfSame(own, start);
      if (!meetings) continue;
      own.known = Math.min(own.known, countOf(names));
      this.hear(names, start);
      this.leanOn(i);
      if (assumed) return this.again(assumed, start, meetings);
      const after = start.copy();
      if (after.isHeard) after.printed += `${UNKNOWN}\n`;
      return after;
    }
    return undefined;
  }

  private leanOn(at: number): void {
    const last = this.running.at(-1);
    if (last && at >= 0) last.first = Math.min(last.first, at);
  }

  private keep(done: Done, { kept, first }: Running, at: number): void {
    const all = this.done.get(done.key) ?? [];
    this.done.set(done.key, all);
    if (all.push(done) > KEPT_FOR_A_PART) all.shift();
    if (first >= at) {
      for (const each of kept) each.leansOn = undefined;
      return;
    }
    const own = this.running[first]!;
    for (const each of [...kept, done]) {
      each.leansOn = own;
      own.kept.push(each);
    }
    this.leanOn(first);
  }

  private forget(all: readonly Done[]): void {
    for (const done of all) this.done.set(done.key, (this.done.get(done.key) ?? []).filter((each) => each !== done));
  }

  // What it depends on

  /** The part, and what about its beginning can't be both at once. */
  private partOf(what: object | string, world: World): string {
    const flags = [world.isHeard, world.isAllExported, world.isElsewhere, world.isFolderFromValue, this.progress.inValue > 0].map(Number).join('');
    const { outer } = world;
    return `${typeof what === 'string' ? `"${this.numberOfText(what)}` : this.numberOf(what)} ${flags} ${outer ? this.numberOfText([...outer.keys()].join(' ')) : ''}`;
  }

  private keyOf({ ways, args, input, inputPath, atEnd }: World): string {
    return [
      ...[args, atEnd].map((list) => (list ? this.numberWith(list, ways, () => list) : '')),
      ...[input, inputPath].map((text) => (text === undefined ? '' : this.numberUnder(text, ways))),
    ].join(' ');
  }

  private numberOf(object: object): number {
    const known = this.known.get(object);
    if (known) return known.number;
    this.known.set(object, { number: this.count += 1, hasPlaces: false });
    return this.count;
  }

  private numberOfText(text: string): number {
    let number = this.shapes.get(text);
    if (number === undefined) this.shapes.set(text, number = this.shapes.size);
    return number;
  }

  private numberUnder(text: string, ways: Ways): number {
    this.progress.spend(0, text.length / 4);
    return this.numberOfText(this.texts.shapeOf(this.texts.under(text, ways)));
  }

  /** With the texts in it as they are now; where nothing is open in them that is found out once. */
  private numberWith(object: object, ways: Ways, texts: () => readonly string[]): number {
    const known = this.known.get(object);
    if (known && (!known.hasPlaces || ways.size === 0)) return known.number;
    const all = texts();
    const isOpen = all.some(hasPlaces);
    this.progress.spend(0, all.reduce((chars, text) => chars + text.length, 0));
    const number = this.numberOfText(JSON.stringify(all.map((text) => this.texts.shapeOf(this.texts.under(text, ways)))));
    if (!isOpen || ways.size === 0) this.known.set(object, { number, hasPlaces: isOpen });
    return number;
  }

  private numberOfVariable(variable: Variable, ways: Ways): number {
    return this.numberWith(variable, ways, () => [
      `${Number(variable.isExported)}${variable.letters ?? ''}`, variable.kind ?? '', ...variable.standsFor === undefined ? [] : ['&', variable.standsFor], ...[...variable.items].flat(),
    ]);
  }

  private numberFor(kind: KindOfName, world: World, name: string): number {
    if (kind === 'variables') {
      const own = withoutValue(name);
      const variable = world.variables.peek(own ?? name);
      if (own === undefined) return variable ? this.numberOfVariable(variable, world.ways) : -1;
      if (variable && isMoreThanItsValue(variable)) return this.numberOfVariable(variable, world.ways);
      // One that isn't set is like one that is without being handed on.
      const kind = !variable && this.progress.isSetOutside(own) ? '-' : `${Number(variable?.isExported ?? false)}${variable?.letters ?? ''}${variable?.kind ?? ''}`;
      return this.numberOfText(`\0${kind}${name === kindAndSize(own) && (variable?.items.size ?? 0) > 1 ? '+' : ''}`);
    }
    const text = world[kind].peek(name);
    return text === undefined ? -1 : this.numberUnder(text, world.ways);
  }

  private numbersOf(world: World, names: Names): number[] {
    this.progress.spend(0, countOf(names));
    return KINDS_OF_NAMES.flatMap((kind) => [...names[kind]].map((name) => this.numberFor(kind, world, name)));
  }

  /** Whether everything it asked for is the same now: then which meetings stand for those of then. */
  private meetingsIfSame(then: Then, now: World): Map<number, number> | undefined {
    const numbers = then.numbers ?? this.numbersOf(then.start, then.names);
    let i = 0;
    for (const kind of KINDS_OF_NAMES) {
      for (const name of then.names[kind]) {
        if (this.numberFor(kind, now, name) !== numbers[i]) return undefined;
        i += 1;
      }
    }
    this.progress.spend(0, i);
    const texts = this.openTexts(then.start, then.names);
    if (texts.length === 0) return new Map();
    const others = this.openTexts(now, then.names);
    const { meetings, isAll } = this.texts.meetingsAlike(texts, others);
    if (isAll || (then.isApart ??= this.texts.areApart(texts))) return meetings;
    // Put together in another way, but nothing else can come of it.
    then.all ??= this.texts.allOf(texts) ?? null;
    return then.all !== null && then.all === this.texts.allOf(others) ? new Map() : undefined;
  }

  private openTexts(world: World, names: Names): string[] {
    const texts = [...world.args ?? [], ...world.atEnd, world.input ?? '', world.inputPath ?? ''];
    for (const kind of KINDS_OF_NAMES) {
      for (const name of names[kind]) {
        if (kind !== 'variables') { texts.push(world[kind].peek(name) ?? ''); continue; }
        const own = withoutValue(name);
        const variable = world.variables.peek(own ?? name);
        if (variable && (own === undefined || isMoreThanItsValue(variable))) texts.push(variable.standsFor ?? '', variable.kind ?? '', ...variable.items.values());
      }
    }
    return texts.filter(hasPlaces).map((text) => this.texts.under(text, world.ways)).filter(hasPlaces);
  }

  // What comes of it

  private doneBy({ key, start, names }: Running, end: World, puts: number): Done {
    const { isLimited, nested } = this.progress;
    return { key, start, end, names, numbers: this.numbersOf(start, names), changed: changedBetween(start, end), puts, isLimited, nested };
  }

  private again({ start: then, end, changed, puts }: Done, start: World, meetings: Map<number, number>): World {
    const renewed = this.texts.renewing(meetings);
    const renew = (text: string): string => renewed(this.texts.under(text, then.ways));
    const now = (text: string | undefined): string | undefined => (text === undefined ? text : renew(text));
    const after = start.copy();
    for (const name of changed.variables) {
      const variable = end.variables.peek(name);
      after.put(name, variable && [variable.standsFor ?? '', variable.kind ?? '', ...variable.items.values()].some(hasPlaces)
        ? { ...variable, items: new Map([...variable.items].map(([place, text]) => [place, renew(text)])), standsFor: now(variable.standsFor), kind: now(variable.kind) }
        : variable);
    }
    for (const kind of NAMES_OF_TEXTS) {
      for (const name of changed[kind]) after[kind] = after[kind].with(name, now(end[kind].peek(name)));
    }
    if (end.args !== then.args) after.args = end.args?.map(renew);
    if (end.atEnd !== then.atEnd) after.atEnd = end.atEnd.map(renew);
    if (end.input !== then.input) after.input = now(end.input);
    if (end.inputPath !== then.inputPath) after.inputPath = now(end.inputPath);
    const { isHeard, isAllExported, isFolderFromValue, hasRead, hasInputEnded, canInputHaveEnded } = end;
    Object.assign(after, { isHeard, isAllExported, isFolderFromValue, hasRead, hasInputEnded, canInputHaveEnded });
    after.printed = this.progress.withMore(start.printed, renew(end.printed));
    this.progress.puts += puts;
    this.progress.spend(1, end.printed.length + countOf(changed) * 10);
    return after;
  }

  /** Whether it came to nothing that wasn't taken for its result already. */
  private isNoMore(done: Done, assumed: Done | undefined): boolean {
    if (assumed) return this.summaryOf(done) === this.summaryOf(assumed);
    const { start, end, changed } = done;
    return countOf(changed) === 0 && end.args === start.args && end.input === start.input && (end.printed === '' || end.printed === `${UNKNOWN}\n`);
  }

  private summaryOf({ end, changed }: Done): string {
    return [
      [end.hasRead, end.hasInputEnded, end.canInputHaveEnded].map(Number).join(''),
      ...KINDS_OF_NAMES.flatMap((kind) => [...changed[kind]].map((name) => `${kind} ${name} ${this.numberFor(kind, end, name)}`).sort()),
      this.partOf('', end), this.keyOf(end), this.numberUnder(end.printed, end.ways),
    ].join('\n');
  }
}
