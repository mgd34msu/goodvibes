/**
 * A pattern to search for within lines, written as for ripgrep, as steps that `PatternScan` goes through. They are plain
 * data, so that a program on another computer can go through them as well.
 */

/** Which characters a step takes. */
export interface CharacterSet {
  /** All others. */
  readonly isNot: boolean;
  /** The first and the last code of each range. */
  readonly ranges: readonly number[];
  /** `w`, `d`, `s` or a category of Unicode such as `Lu`; with a `!` before it all that aren't of this kind. */
  readonly kinds: readonly string[];
}

export type Assertion = 'start' | 'end' | 'word' | 'non-word';

export type PatternStep =
  | readonly ['match']
  | readonly ['char', CharacterSet]
  | readonly ['assert', Assertion]
  | readonly ['jmp', number]
  /** Goes on in two ways, of which the first counts more. */
  | readonly ['split', number, number];

/** A text that has to be in each place, with all forms each of its characters can have. */
export type NeededText = ReadonlyArray<readonly string[]>;

export interface SearchPattern {
  readonly steps: readonly PatternStep[];
  /** One of these is in each place. Missing when the pattern needs none. */
  readonly needed?: readonly NeededText[] | undefined;
}

type Node =
  | { readonly kind: 'char'; readonly set: CharacterSet }
  | { readonly kind: 'assert'; readonly what: Assertion }
  | { readonly kind: 'all'; readonly items: readonly Node[] }
  | { readonly kind: 'one'; readonly branches: readonly Node[] }
  | { readonly kind: 'repeat'; readonly inner: Node; readonly min: number; readonly max: number; readonly isGreedy: boolean };

const MOST_STEPS = 10_000;
const DEEPEST_GROUP = 250;
const LAST_CODE = 0x10ffff;
const CATEGORY = /^(?:L[ulmto]?|M[nce]?|N[dlo]?|P[cdseifo]?|S[mcko]?|Z[slp]?|C[cfon]?)$/;
const ESCAPED: Readonly<Record<string, number>> = { n: 10, r: 13, t: 9, f: 12, v: 11, a: 7, 0: 0 };
/** What `[:name:]` within brackets stands for. */
const NAMED_SETS: Readonly<Record<string, readonly number[]>> = {
  alnum: [48, 57, 65, 90, 97, 122],
  alpha: [65, 90, 97, 122],
  ascii: [0, 127],
  blank: [9, 9, 32, 32],
  cntrl: [0, 31, 127, 127],
  digit: [48, 57],
  graph: [33, 126],
  lower: [97, 122],
  print: [32, 126],
  punct: [33, 47, 58, 64, 91, 96, 123, 126],
  space: [9, 13, 32, 32],
  upper: [65, 90],
  word: [48, 57, 65, 90, 95, 95, 97, 122],
  xdigit: [48, 57, 65, 70, 97, 102],
};
/** Only of so many characters each is looked up in its other forms. */
const MOST_LOOKED_UP = 2_000;

function formsOf(code: number): readonly number[] {
  const text = String.fromCodePoint(code);
  const forms = [text, text.toLowerCase(), text.toUpperCase()].filter((form) => form.length === text.length).map((form) => form.codePointAt(0)!);
  return [...new Set(forms)];
}

class Parser {
  private at = 0;
  private depth = 0;
  private ignoresCase = false;

  constructor(private readonly source: string) {}

  parse(): Node {
    const node = this.branches();
    if (this.at < this.source.length) throw new Error(`the ")" at character ${this.at + 1} closes nothing. Write "\\)" for the sign itself`);
    return node;
  }

  private takes(text: string): boolean {
    if (!this.source.startsWith(text, this.at)) return false;
    this.at += text.length;
    return true;
  }

  private matches(pattern: RegExp): RegExpExecArray | undefined {
    const found = pattern.exec(this.source.slice(this.at));
    if (found) this.at += found[0].length;
    return found ?? undefined;
  }

  private character(): string {
    const text = String.fromCodePoint(this.source.codePointAt(this.at)!);
    this.at += text.length;
    return text;
  }

  private branches(): Node {
    const branches = [this.items()];
    while (this.takes('|')) branches.push(this.items());
    return branches.length === 1 ? branches[0]! : { kind: 'one', branches };
  }

  private items(): Node {
    const items: Node[] = [];
    while (this.at < this.source.length && !/[|)]/.test(this.source[this.at]!)) {
      const item = this.repeated(this.item());
      if (item) items.push(item);
    }
    return items.length === 1 ? items[0]! : { kind: 'all', items };
  }

  private repeated(item: Node | undefined): Node | undefined {
    let node = item;
    for (;;) {
      const sign = node && this.matches(/^(?:[*+?]|\{(\d*)(,?)(\d*)\})/);
      if (!sign || !node) return node;
      let [min, max] = [sign[0] === '+' ? 1 : 0, sign[0] === '?' ? 1 : Infinity];
      const [, from, comma, to] = sign;
      if (from !== undefined) {
        if (!from && !to) {
          // Braces that say no number are only signs.
          this.at -= sign[0].length;
          return node;
        }
        min = Number(from || 0);
        max = comma ? (to ? Number(to) : Infinity) : min;
        if (max < min) throw new Error(`"${sign[0]}" ends before it begins`);
      }
      node = { kind: 'repeat', inner: node, min, max, isGreedy: !this.takes('?') };
    }
  }

  private charOf(set: Partial<CharacterSet>): Node {
    return { kind: 'char', set: { isNot: false, ranges: [], kinds: [], ...set } };
  }

  /** `undefined` for something that only says how the rest is meant. */
  private item(): Node | undefined {
    const sign = this.character();
    switch (sign) {
      case '(': return this.group();
      case '[': return this.set();
      case '^': return { kind: 'assert', what: 'start' };
      case '$': return { kind: 'assert', what: 'end' };
      case '.': return this.charOf({ isNot: true, ranges: [10, 10, 13, 13] });
      case '\\': return this.escaped();
      case '*': case '+': case '?': throw new Error(`there is nothing before the "${sign}" at character ${this.at}. Write "\\${sign}" for the sign itself`);
      default: return this.charOf({ ranges: this.rangesFrom(sign.codePointAt(0)!) });
    }
  }

  private group(): Node | undefined {
    const ignoredCase = this.ignoresCase;
    const flags = this.matches(/^\?([imsu]*)(?:-([imsu]+))?([:)])/);
    if (flags) {
      const [, on = '', off = '', end] = flags;
      if (off.includes('u')) throw new Error('"(?-u)" is not supported');
      if (on.includes('i')) this.ignoresCase = true;
      if (off.includes('i')) this.ignoresCase = false;
      // It is so up to the end of the group around it.
      if (end === ')') return undefined;
    } else if (!this.matches(/^\?P?<\w+>/) && this.source[this.at] === '?') {
      throw new Error(`"(${this.source.slice(this.at, this.at + 2)}" is not supported`);
    }
    this.depth += 1;
    if (this.depth > DEEPEST_GROUP) throw new Error(`more than ${DEEPEST_GROUP} groups are within each other`);
    const inner = this.branches();
    if (!this.takes(')')) throw new Error('a "(" is not closed. Write "\\(" for the sign itself');
    this.depth -= 1;
    this.ignoresCase = ignoredCase;
    return inner;
  }

  private escaped(): Node {
    const next = this.source[this.at];
    const assertion = ({ b: 'word', B: 'non-word', A: 'start', z: 'end', '<': 'word', '>': 'word' } as const)[next ?? ''];
    if (assertion) {
      this.at += 1;
      return { kind: 'assert', what: assertion };
    }
    const one = this.afterBackslash();
    return this.charOf(typeof one === 'number' ? { ranges: this.rangesFrom(one) } : { kinds: [one] });
  }

  /** The code of a character, or the name of a kind of them. */
  private afterBackslash(): number | string {
    if (this.at >= this.source.length) throw new Error('nothing comes after the last "\\". Write "\\\\" for the sign itself');
    const sign = this.character();
    if (/[wds]/.test(sign)) return sign;
    if (/[WDS]/.test(sign)) return `!${sign.toLowerCase()}`;
    if (/[pP]/.test(sign)) {
      const name = this.matches(/^(?:\{(\^?)(\w+)\}|(\w))/);
      const category = name?.[2] ?? name?.[3] ?? '';
      if (!CATEGORY.test(category)) throw new Error(`"\\${sign}${name?.[0] ?? ''}" is not supported`);
      return (sign === 'P') !== (name?.[1] === '^') ? `!${category}` : category;
    }
    const hex = sign === 'x' ? this.matches(/^(?:\{([\da-f]+)\}|([\da-f]{2}))/i) : /[uU]/.test(sign) ? this.matches(/^(?:\{([\da-f]+)\}|([\da-f]{4}))/i) : undefined;
    if (hex) {
      const code = parseInt(hex[1] ?? hex[2]!, 16);
      if (code > LAST_CODE) throw new Error(`"\\${sign}${hex[0]}" is no character`);
      return code;
    }
    const code = ESCAPED[sign];
    if (code !== undefined) return code;
    if (/[a-z\d]/i.test(sign)) throw new Error(`"\\${sign}" is not supported`);
    return sign.codePointAt(0)!;
  }

  private rangesFrom(first: number, last = first): readonly number[] {
    if (!this.ignoresCase) return [first, last];
    const ranges = [first, last];
    for (let code = first; code <= Math.min(last, first + MOST_LOOKED_UP); code += 1) {
      for (const form of formsOf(code)) if (form < first || form > last) ranges.push(form, form);
    }
    return ranges;
  }

  private set(): Node {
    const [ranges, kinds]: [number[], string[]] = [[], []];
    const isNot = this.takes('^');
    for (let isFirst = true; isFirst || !this.takes(']'); isFirst = false) {
      if (this.at >= this.source.length) throw new Error('a "[" is not closed. Write "\\[" for the sign itself');
      const named = this.matches(/^\[:(\w+):\]/);
      if (named) {
        const known = NAMED_SETS[named[1]!];
        if (!known) throw new Error(`"${named[0]}" is not supported`);
        for (let i = 0; i < known.length; i += 2) ranges.push(...this.rangesFrom(known[i]!, known[i + 1]));
        continue;
      }
      const first = this.takes('\\') ? this.inSet() : this.character().codePointAt(0)!;
      if (typeof first === 'string') {
        kinds.push(first);
        continue;
      }
      let last = first;
      if (/^-[^\]]/.test(this.source.slice(this.at, this.at + 2))) {
        this.at += 1;
        const end = this.takes('\\') ? this.inSet() : this.character().codePointAt(0)!;
        if (typeof end === 'string' || end < first) throw new Error('a range within "[ ]" ends before it begins');
        last = end;
      }
      ranges.push(...this.rangesFrom(first, last));
    }
    return this.charOf({ isNot, ranges, kinds });
  }

  private inSet(): number | string {
    return this.takes('b') ? 8 : this.afterBackslash();
  }
}

function stepsOf(root: Node): PatternStep[] {
  const steps: PatternStep[] = [];
  const add = (step: PatternStep): number => {
    if (steps.length >= MOST_STEPS) throw new Error('it is too large');
    return steps.push(step) - 1;
  };
  const go = (node: Node): void => {
    switch (node.kind) {
      case 'char': add(['char', node.set]); return;
      case 'assert': add(['assert', node.what]); return;
      case 'all': for (const item of node.items) go(item); return;
      case 'one': {
        const ends: number[] = [];
        for (const [i, branch] of node.branches.entries()) {
          if (i === node.branches.length - 1) {
            go(branch);
            break;
          }
          const split = add(['split', 0, 0]);
          go(branch);
          ends.push(add(['jmp', 0]));
          steps[split] = ['split', split + 1, steps.length];
        }
        for (const end of ends) steps[end] = ['jmp', steps.length];
        return;
      }
      case 'repeat': {
        const { inner, min, max, isGreedy } = node;
        const either = (body: number, after: number): PatternStep => (isGreedy ? ['split', body, after] : ['split', after, body]);
        for (let i = 0; i < min; i += 1) {
          const before = steps.length;
          go(inner);
          if (steps.length === before) return;
        }
        if (max === Infinity) {
          const split = add(['split', 0, 0]);
          go(inner);
          add(['jmp', split]);
          steps[split] = either(split + 1, steps.length);
          return;
        }
        const splits: number[] = [];
        for (let i = min; i < max; i += 1) {
          splits.push(add(['split', 0, 0]));
          go(inner);
        }
        for (const split of splits) steps[split] = either(split + 1, steps.length);
      }
    }
  };
  go(root);
  add(['match']);
  return steps;
}

const MOST_NEEDED = 20;
const MOST_FORMS = 4;

/** The forms of a character that a step takes, when it takes no others. */
function fewIn({ isNot, ranges, kinds }: CharacterSet): readonly string[] | undefined {
  if (isNot || kinds.length > 0) return undefined;
  const codes = new Set<number>();
  for (let i = 0; i < ranges.length; i += 2) {
    if (ranges[i + 1]! - ranges[i]! >= MOST_FORMS) return undefined;
    for (let code = ranges[i]!; code <= ranges[i + 1]!; code += 1) codes.add(code);
  }
  return codes.size > 0 && codes.size <= MOST_FORMS ? [...codes].map((code) => String.fromCodePoint(code)) : undefined;
}

function neededIn(node: Node): readonly NeededText[] | undefined {
  switch (node.kind) {
    case 'char': {
      const forms = fewIn(node.set);
      return forms && [[forms]];
    }
    case 'assert': return undefined;
    case 'repeat': return node.min > 0 ? neededIn(node.inner) : undefined;
    case 'one': {
      const all: NeededText[] = [];
      for (const branch of node.branches) {
        const needed = neededIn(branch);
        if (!needed || all.push(...needed) > MOST_NEEDED) return undefined;
      }
      return all;
    }
    case 'all': {
      let best: readonly NeededText[] | undefined;
      const least = (texts: readonly NeededText[]): number => Math.min(...texts.map((text) => text.length));
      const offer = (texts: readonly NeededText[] | undefined): void => {
        if (texts && (!best || least(texts) > least(best))) best = texts;
      };
      let run: Array<readonly string[]> = [];
      for (const item of node.items) {
        const forms = item.kind === 'char' ? fewIn(item.set) : undefined;
        if (forms) run.push(forms);
        else {
          if (run.length > 0) offer([run]);
          run = [];
          offer(neededIn(item));
        }
      }
      if (run.length > 0) offer([run]);
      return best;
    }
  }
}

/** Throws with what is wrong with the pattern. */
export function compileSearchPattern(source: string): SearchPattern {
  const root = new Parser(source).parse();
  return { steps: stepsOf(root), needed: neededIn(root) };
}

const KINDS = new Map<string, RegExp>([
  ['w', /[\p{L}\p{M}\p{Nd}\p{Nl}\p{Pc}]/u],
  ['d', /\p{Nd}/u],
  ['s', /\p{White_Space}/u],
]);

function isOfKind(kind: string, code: number): boolean {
  if (kind.startsWith('!')) return !isOfKind(kind.slice(1), code);
  let like = KINDS.get(kind);
  if (!like) KINDS.set(kind, like = new RegExp(`\\p{${kind}}`, 'u'));
  return like.test(String.fromCodePoint(code));
}

export const isWord = (code: number): boolean => isOfKind('w', code);

export function isInSet({ isNot, ranges, kinds }: CharacterSet, code: number): boolean {
  let isIn = false;
  for (let i = 0; i < ranges.length && !isIn; i += 2) isIn = code >= ranges[i]! && code <= ranges[i + 1]!;
  return (isIn || kinds.some((kind) => isOfKind(kind, code))) !== isNot;
}
