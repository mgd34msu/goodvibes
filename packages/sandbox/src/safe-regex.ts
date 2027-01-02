/**
 * Linear-time Thompson NFA / Pike VM regular expression engine (`SafeRegex`).
 *
 * Guarantees strict O(N * S) worst-case execution time with S <= MAX_PARTS
 * and ZERO backtracking. Eliminates exponential and polynomial ReDoS by construction
 * across untrusted user-supplied patterns in triggers, stream watchers, and workflows.
 */

import { doAtOnce } from './cooperative-scheduling.ts';

/** Each level is a call inside a call while the pattern is read. */
const MAX_GROUP_DEPTH = 24;
/** At worst every character of a text is compared with all parts of a pattern. With this many that takes a few milliseconds. */
const MAX_PARTS = 32_768;
/** How many comparisons are made between two looks at the clock. */
const PARTS_PER_STEP = 64 * 1_024;

const tooManyParts = (label: string): Error =>
  new Error(`${label} is too complicated: with all its repeats it has more than ${MAX_PARTS.toLocaleString('en-US')} parts, and each character of a text is compared with them`);

type CharMatcher = (code: number) => boolean;

type AstNode =
  | { readonly kind: 'empty' }
  | {
      readonly kind: 'matcher';
      readonly match: CharMatcher;
      /** What it stands for when that is a single character, in both cases where they don't count. */
      readonly codes?: readonly number[] | undefined;
      /** How many parts are between its brackets. */
      readonly parts?: number | undefined;
    }
  | { readonly kind: 'assert'; readonly assertKind: 'start' | 'end' | 'word' | 'non-word' }
  | { readonly kind: 'concat'; readonly items: readonly AstNode[] }
  | { readonly kind: 'alt'; readonly branches: readonly AstNode[] }
  | { readonly kind: 'capture'; readonly groupIndex: number; readonly inner: AstNode }
  | { readonly kind: 'repeat'; readonly inner: AstNode; readonly min: number; readonly max: number | null; readonly greedy: boolean };

type Inst =
  | { readonly op: 'match' }
  | { readonly op: 'char'; readonly match: CharMatcher }
  | { readonly op: 'assert'; readonly assertKind: 'start' | 'end' | 'word' | 'non-word' }
  | { readonly op: 'jmp'; target: number }
  | { readonly op: 'split'; first: number; second: number }
  | Choice
  | { readonly op: 'save'; readonly slot: number };

/** One of several branches, each list with the last branch first. A long list of words costs only those that fit. */
interface Choice {
  readonly op: 'choose';
  /** The branches that begin with a single character, by that character. */
  readonly byCode: Map<number, number[]>;
  readonly others: number[];
}

function branchesAt({ byCode, others }: Choice, code: number): readonly number[] {
  const fitting = byCode.get(code);
  if (!fitting) return others;
  return others.length === 0 ? fitting : [...fitting, ...others].sort((a, b) => b - a);
}

function isWordCode(code: number): boolean {
  return (code >= 48 && code <= 57) // 0-9
    || (code >= 65 && code <= 90) // A-Z
    || (code >= 97 && code <= 122) // a-z
    || code === 95; // _
}

function isDigitCode(code: number): boolean {
  return code >= 48 && code <= 57;
}

function isSpaceCode(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13 || code === 12 || code === 11 || code === 160;
}

function asciiFold(code: number): number {
  return code >= 65 && code <= 90 ? code + 32 : code;
}

/** What stands for a character: itself, and in both cases where they don't count. */
function codesOf(ch: string, ignoreCase: boolean): readonly number[] {
  const code = ch.charCodeAt(0);
  if (!ignoreCase) return [code];
  const folded = asciiFold(code);
  const lower = ch.toLowerCase();
  const upper = ch.toUpperCase();
  return [...new Set([
    folded,
    folded >= 97 && folded <= 122 ? folded - 32 : folded,
    ...(lower.length === 1 && upper.length === 1 ? [lower.charCodeAt(0), upper.charCodeAt(0)] : []),
  ])];
}

function matcherOfCodes(codes: readonly number[]): CharMatcher {
  const [first, second = first] = codes;
  return codes.length > 2 ? (c) => codes.includes(c) : (c) => c === first || c === second;
}

const makeCharMatcher = (ch: string, ignoreCase: boolean): CharMatcher => matcherOfCodes(codesOf(ch, ignoreCase));

function characterNode(ch: string, ignoreCase: boolean): AstNode {
  const codes = codesOf(ch, ignoreCase);
  return { kind: 'matcher', match: matcherOfCodes(codes), codes };
}

/** A letter outside ASCII in both cases. As in JavaScript, none of them counts as one of ASCII, such as the sign for kelvin. */
function casesOf(code: number): readonly number[] {
  const upper = String.fromCharCode(code).toUpperCase();
  const lower = upper.toLowerCase();
  if (upper.length !== 1 || upper.charCodeAt(0) < 128) return [];
  return [upper, ...(lower.length === 1 && lower.toUpperCase() === upper ? [lower] : [])].map((ch) => ch.charCodeAt(0));
}

function makeRangeMatcher(from: number, to: number, ignoreCase: boolean): CharMatcher {
  const isIn = (c: number): boolean => c >= from && c <= to;
  if (!ignoreCase) return isIn;
  return (c) => {
    if (isIn(c)) return true;
    if (c >= 128) return to >= 128 && casesOf(c).some(isIn);
    return isIn(asciiFold(c)) || (c >= 97 && c <= 122 && isIn(c - 32));
  };
}

class RegexParser {
  private pos = 0;
  private depth = 0;
  private parts = 0;
  groupCount = 0;

  constructor(
    private readonly src: string,
    private readonly ignoreCase: boolean,
    private readonly dotAll: boolean,
    private readonly label: string,
  ) {}

  parse(): AstNode {
    const node = this.parseAlternation();
    if (this.pos < this.src.length) {
      throw new Error(`${this.label}: unexpected "${this.src[this.pos]}" at position ${this.pos}`);
    }
    return node;
  }

  /** A pattern that is too long is not even read to its end. */
  private countPart(): void {
    this.parts += 1;
    if (this.parts > MAX_PARTS) throw tooManyParts(this.label);
  }

  private parseAlternation(): AstNode {
    const branches: AstNode[] = [this.parseConcat()];
    while (this.pos < this.src.length && this.src[this.pos] === '|') {
      this.pos += 1;
      this.countPart();
      branches.push(this.parseConcat());
    }
    return branches.length === 1 ? branches[0]! : { kind: 'alt', branches };
  }

  private parseConcat(): AstNode {
    const items: AstNode[] = [];
    while (this.pos < this.src.length) {
      const ch = this.src[this.pos]!;
      if (ch === ')' || ch === '|') break;
      items.push(this.parseQuantified());
    }
    if (items.length === 0) return { kind: 'empty' };
    return items.length === 1 ? items[0]! : { kind: 'concat', items };
  }

  private parseQuantified(): AstNode {
    const atom = this.parseAtom();
    if (this.pos >= this.src.length) return atom;
    const ch = this.src[this.pos]!;
    let min = 1;
    let max: number | null = 1;
    let hasQuant = false;

    if (ch === '*') {
      min = 0;
      max = null;
      this.pos += 1;
      hasQuant = true;
    } else if (ch === '+') {
      min = 1;
      max = null;
      this.pos += 1;
      hasQuant = true;
    } else if (ch === '?') {
      min = 0;
      max = 1;
      this.pos += 1;
      hasQuant = true;
    } else if (ch === '{') {
      const m = /^\{(\d+)(,(\d*))?\}/.exec(this.src.slice(this.pos));
      if (m) {
        min = Number(m[1]);
        if (m[2] === undefined) {
          max = min;
        } else if (m[3] === '') {
          max = null;
        } else {
          max = Number(m[3]);
          if (max < min) {
            throw new Error(`${this.label}: invalid quantifier range ${m[0]}`);
          }
        }
        this.pos += m[0].length;
        hasQuant = true;
      }
    }

    if (!hasQuant) return atom;
    if (atom.kind === 'assert') {
      throw new Error(`${this.label}: cannot quantify an assertion`);
    }
    let greedy = true;
    if (this.pos < this.src.length && this.src[this.pos] === '?') {
      greedy = false;
      this.pos += 1;
    }
    // Reject stacked quantifiers directly on the same atom (e.g. `a++`, `a**`)
    const next = this.src[this.pos];
    if (next === '+' || next === '*' || next === '?' || (next === '{' && /^\{\d+(?:,\d*)?\}/.test(this.src.slice(this.pos)))) {
      throw new Error(`${this.label}: invalid stacked quantifier at position ${this.pos}`);
    }
    return { kind: 'repeat', inner: atom, min, max, greedy };
  }

  private parseAtom(): AstNode {
    this.countPart();
    const ch = this.src[this.pos]!;
    if (ch === '(') {
      this.pos += 1;
      this.depth += 1;
      if (this.depth > MAX_GROUP_DEPTH) {
        throw new Error(`${this.label}: group nesting exceeds maximum depth (${MAX_GROUP_DEPTH})`);
      }
      let capturing = true;
      let groupIndex = 0;
      if (this.src[this.pos] === '?') {
        const next = this.src[this.pos + 1];
        if (next === ':') {
          capturing = false;
          this.pos += 2;
        } else if (next === '=' || next === '!' || next === '<') {
          throw new Error(`${this.label}: lookarounds and named-group modifiers are not supported`);
        } else {
          throw new Error(`${this.label}: inline regex modifiers are not supported`);
        }
      }
      if (capturing) {
        this.groupCount += 1;
        groupIndex = this.groupCount;
      }
      const inner = this.parseAlternation();
      if (this.src[this.pos] !== ')') {
        throw new Error(`${this.label}: unterminated group`);
      }
      this.pos += 1;
      this.depth -= 1;
      return capturing ? { kind: 'capture', groupIndex, inner } : inner;
    }

    if (ch === '[') {
      return this.parseCharClass();
    }
    if (ch === '^') {
      this.pos += 1;
      return { kind: 'assert', assertKind: 'start' };
    }
    if (ch === '$') {
      this.pos += 1;
      return { kind: 'assert', assertKind: 'end' };
    }
    if (ch === '.') {
      this.pos += 1;
      return { kind: 'matcher', match: this.dotAll ? () => true : (c) => c !== 10 && c !== 13 };
    }
    if (ch === '\\') {
      return this.parseEscape();
    }
    if (ch === '*' || ch === '+' || ch === '?') {
      throw new Error(`${this.label}: nothing to repeat before "${ch}"`);
    }
    this.pos += 1;
    return characterNode(ch, this.ignoreCase);
  }

  private parseEscape(): AstNode {
    this.pos += 1; // consume '\'
    if (this.pos >= this.src.length) {
      throw new Error(`${this.label}: trailing backslash`);
    }
    const esc = this.src[this.pos]!;
    if (esc >= '1' && esc <= '9') {
      throw new Error(`${this.label}: backreferences are not supported`);
    }
    if (esc === 'k' && this.src[this.pos + 1] === '<') {
      throw new Error(`${this.label}: named backreferences are not supported`);
    }
    this.pos += 1;
    switch (esc) {
      case 'b': return { kind: 'assert', assertKind: 'word' };
      case 'B': return { kind: 'assert', assertKind: 'non-word' };
      case 'd': return { kind: 'matcher', match: isDigitCode };
      case 'D': return { kind: 'matcher', match: (c) => !isDigitCode(c) };
      case 'w': return { kind: 'matcher', match: isWordCode };
      case 'W': return { kind: 'matcher', match: (c) => !isWordCode(c) };
      case 's': return { kind: 'matcher', match: isSpaceCode };
      case 'S': return { kind: 'matcher', match: (c) => !isSpaceCode(c) };
      case 'n': return { kind: 'matcher', match: (c) => c === 10 };
      case 'r': return { kind: 'matcher', match: (c) => c === 13 };
      case 't': return { kind: 'matcher', match: (c) => c === 9 };
      case 'f': return { kind: 'matcher', match: (c) => c === 12 };
      case 'v': return { kind: 'matcher', match: (c) => c === 11 };
      case '0': return { kind: 'matcher', match: (c) => c === 0 };
      case 'x': {
        const hex = this.src.slice(this.pos, this.pos + 2);
        if (/^[0-9a-fA-F]{2}$/.test(hex)) {
          this.pos += 2;
          return characterNode(String.fromCharCode(parseInt(hex, 16)), this.ignoreCase);
        }
        return characterNode('x', this.ignoreCase);
      }
      case 'u': {
        const hex = this.src.slice(this.pos, this.pos + 4);
        if (/^[0-9a-fA-F]{4}$/.test(hex)) {
          this.pos += 4;
          return characterNode(String.fromCharCode(parseInt(hex, 16)), this.ignoreCase);
        }
        return characterNode('u', this.ignoreCase);
      }
      default:
        return characterNode(esc, this.ignoreCase);
    }
  }

  private readClassUnit(): { readonly charCode?: number; readonly matcher: CharMatcher } {
    const ch = this.src[this.pos]!;
    if (ch !== '\\') {
      this.pos += 1;
      return { charCode: ch.charCodeAt(0), matcher: makeCharMatcher(ch, this.ignoreCase) };
    }
    this.pos += 1;
    if (this.pos >= this.src.length) throw new Error(`${this.label}: trailing backslash in character class`);
    const esc = this.src[this.pos]!;
    this.pos += 1;
    switch (esc) {
      case 'b': return { charCode: 8, matcher: (c) => c === 8 };
      case 'd': return { matcher: isDigitCode };
      case 'D': return { matcher: (c) => !isDigitCode(c) };
      case 'w': return { matcher: isWordCode };
      case 'W': return { matcher: (c) => !isWordCode(c) };
      case 's': return { matcher: isSpaceCode };
      case 'S': return { matcher: (c) => !isSpaceCode(c) };
      case 'n': return { charCode: 10, matcher: (c) => c === 10 };
      case 'r': return { charCode: 13, matcher: (c) => c === 13 };
      case 't': return { charCode: 9, matcher: (c) => c === 9 };
      case 'f': return { charCode: 12, matcher: (c) => c === 12 };
      case 'v': return { charCode: 11, matcher: (c) => c === 11 };
      case '0': return { charCode: 0, matcher: (c) => c === 0 };
      case 'x': {
        const hex = this.src.slice(this.pos, this.pos + 2);
        if (/^[0-9a-fA-F]{2}$/.test(hex)) {
          this.pos += 2;
          const code = parseInt(hex, 16);
          return { charCode: code, matcher: makeCharMatcher(String.fromCharCode(code), this.ignoreCase) };
        }
        return { charCode: 120, matcher: makeCharMatcher('x', this.ignoreCase) };
      }
      case 'u': {
        const hex = this.src.slice(this.pos, this.pos + 4);
        if (/^[0-9a-fA-F]{4}$/.test(hex)) {
          this.pos += 4;
          const code = parseInt(hex, 16);
          return { charCode: code, matcher: makeCharMatcher(String.fromCharCode(code), this.ignoreCase) };
        }
        return { charCode: 117, matcher: makeCharMatcher('u', this.ignoreCase) };
      }
      default:
        return { charCode: esc.charCodeAt(0), matcher: makeCharMatcher(esc, this.ignoreCase) };
    }
  }

  private parseCharClass(): AstNode {
    this.pos += 1; // consume '['
    let negated = false;
    if (this.src[this.pos] === '^') {
      negated = true;
      this.pos += 1;
    }
    const matchers: CharMatcher[] = [];
    let first = true;
    while (this.pos < this.src.length) {
      if (this.src[this.pos] === ']' && (!first || negated)) {
        this.pos += 1;
        const combined: CharMatcher = (c) => {
          for (const m of matchers) {
            if (m(c)) return !negated;
          }
          return negated;
        };
        return { kind: 'matcher', match: combined, parts: 1 + matchers.length };
      }
      first = false;
      this.countPart();
      const unit = this.readClassUnit();
      if (
        unit.charCode !== undefined
        && this.src[this.pos] === '-'
        && this.pos + 1 < this.src.length
        && this.src[this.pos + 1] !== ']'
      ) {
        this.pos += 1; // consume '-'
        const endUnit = this.readClassUnit();
        if (endUnit.charCode === undefined || endUnit.charCode < unit.charCode) {
          throw new Error(`${this.label}: invalid character class range`);
        }
        matchers.push(makeRangeMatcher(unit.charCode, endUnit.charCode, this.ignoreCase));
      } else {
        matchers.push(unit.matcher);
      }
    }
    throw new Error(`${this.label}: unterminated character class`);
  }
}

/** The single characters it can begin with, if it can't begin in any other way. */
function firstCodes(node: AstNode | undefined): readonly number[] | undefined {
  switch (node?.kind) {
    case 'matcher':
      return node.codes;
    case 'concat':
      return firstCodes(node.items[0]);
    case 'capture':
      return firstCodes(node.inner);
    case 'repeat':
      return node.min > 0 ? firstCodes(node.inner) : undefined;
    default:
      return undefined;
  }
}

function compileAstToNfa(root: AstNode, label: string, groupCount: number): { readonly prog: Inst[]; readonly parts: number } {
  const prog: Inst[] = [];
  const MAX_COMPILE_STEPS = MAX_PARTS * 4;
  /** Each of them notes the places of all groups anew. */
  const partsOfSave = 1 + (groupCount >> 2);
  let compileSteps = 0;
  let parts = 0;

  const emit = (inst: Inst, count = 1): number => {
    parts += count;
    if (parts > MAX_PARTS) throw tooManyParts(label);
    prog.push(inst);
    return prog.length - 1;
  };

  const compileNode = (node: AstNode): void => {
    compileSteps += 1;
    if (compileSteps > MAX_COMPILE_STEPS) throw tooManyParts(label);
    switch (node.kind) {
      case 'empty':
        return;
      case 'matcher':
        emit({ op: 'char', match: node.match }, node.parts);
        return;
      case 'assert':
        emit({ op: 'assert', assertKind: node.assertKind });
        return;
      case 'concat':
        for (const item of node.items) compileNode(item);
        return;
      case 'capture': {
        emit({ op: 'save', slot: node.groupIndex * 2 }, partsOfSave);
        compileNode(node.inner);
        emit({ op: 'save', slot: node.groupIndex * 2 + 1 }, partsOfSave);
        return;
      }
      case 'alt': {
        const byCode = new Map<number, number[]>();
        const others: number[] = [];
        const jumpsToEnd: { target: number }[] = [];
        emit({ op: 'choose', byCode, others });
        for (const branch of node.branches) {
          const codes = firstCodes(branch);
          if (!codes) others.push(prog.length);
          for (const code of codes ?? []) {
            const fitting = byCode.get(code);
            if (fitting) fitting.push(prog.length);
            else byCode.set(code, [prog.length]);
          }
          compileNode(branch);
          const jump: { readonly op: 'jmp'; target: number } = { op: 'jmp', target: 0 };
          emit(jump);
          jumpsToEnd.push(jump);
        }
        for (const list of [others, ...byCode.values()]) list.reverse();
        for (const jump of jumpsToEnd) jump.target = prog.length;
        return;
      }
      case 'repeat': {
        if (node.min === 0 && node.max === 0) return;
        // Emit `min` mandatory copies, short-circuiting immediately if body emits 0 instructions
        if (node.min > 0) {
          const beforeFirst = prog.length;
          compileNode(node.inner);
          if (prog.length === beforeFirst) {
            return;
          }
          for (let i = 1; i < node.min; i += 1) {
            compileNode(node.inner);
          }
        }
        if (node.max === null) {
          // Zero-or-more tail (`*`)
          const splitIdx = emit({ op: 'split', first: 0, second: 0 });
          const bodyStart = prog.length;
          compileNode(node.inner);
          if (prog.length === bodyStart) {
            // Zero-instruction loop body is a no-op; strip the split
            prog.length = splitIdx;
            return;
          }
          emit({ op: 'jmp', target: splitIdx });
          const afterLoop = prog.length;
          const sp = prog[splitIdx] as { op: 'split'; first: number; second: number };
          if (node.greedy) {
            sp.first = bodyStart;
            sp.second = afterLoop;
          } else {
            sp.first = afterLoop;
            sp.second = bodyStart;
          }
        } else {
          // `max - min` optional copies (`?`)
          const optCount = node.max - node.min;
          for (let i = 0; i < optCount; i += 1) {
            const splitIdx = emit({ op: 'split', first: 0, second: 0 });
            const bodyStart = prog.length;
            compileNode(node.inner);
            if (prog.length === bodyStart) {
              prog.length = splitIdx;
              return;
            }
            const afterOpt = prog.length;
            const sp = prog[splitIdx] as { op: 'split'; first: number; second: number };
            if (node.greedy) {
              sp.first = bodyStart;
              sp.second = afterOpt;
            } else {
              sp.first = afterOpt;
              sp.second = bodyStart;
            }
          }
        }
      }
    }
  };

  // Wrap entire match in group 0 capture slots
  emit({ op: 'save', slot: 0 });
  compileNode(root);
  emit({ op: 'save', slot: 1 });
  emit({ op: 'match' });
  return { prog, parts };
}

function checkAssertion(
  kind: 'start' | 'end' | 'word' | 'non-word',
  input: string,
  pos: number,
  multiline: boolean,
): boolean {
  switch (kind) {
    case 'start':
      return pos === 0 || (multiline && (input.charCodeAt(pos - 1) === 10 || input.charCodeAt(pos - 1) === 13));
    case 'end':
      return pos === input.length || (multiline && (input.charCodeAt(pos) === 10 || input.charCodeAt(pos) === 13));
    case 'word': {
      const left = pos > 0 && isWordCode(input.charCodeAt(pos - 1));
      const right = pos < input.length && isWordCode(input.charCodeAt(pos));
      return left !== right;
    }
    case 'non-word': {
      const left = pos > 0 && isWordCode(input.charCodeAt(pos - 1));
      const right = pos < input.length && isWordCode(input.charCodeAt(pos));
      return left === right;
    }
  }
}

interface PikeThread {
  readonly pc: number;
  readonly saved: Int32Array;
}

export interface SafeRegexMatch {
  readonly match: string;
  readonly index: number;
  readonly endIndex: number;
  readonly groups: readonly (string | undefined)[];
}

export class SafeRegex {
  readonly source: string;
  readonly flags: string;
  readonly stateCount: number;
  private readonly prog: readonly Inst[];
  private readonly charsPerStep: number;
  private readonly slotCount: number;
  private readonly multiline: boolean;

  constructor(
    source: string,
    flags: string,
    { prog, parts }: { readonly prog: readonly Inst[]; readonly parts: number },
    groupCount: number,
    options?: { readonly multiline?: boolean | undefined },
  ) {
    this.source = source;
    this.flags = flags;
    this.prog = prog;
    this.stateCount = prog.length;
    this.charsPerStep = Math.min(1_024, Math.ceil(PARTS_PER_STEP / parts));
    this.slotCount = (groupCount + 1) * 2;
    this.multiline = options?.multiline ?? false;
  }

  /** Fast O(N * S) boolean match without allocating capture arrays. */
  test(input: string): boolean {
    return doAtOnce(this.testSteps(input));
  }

  /** The same in steps, for a long text. */
  *testSteps(input: string): Generator<void, boolean> {
    const prog = this.prog;
    const nStates = prog.length;
    const visited = new Int32Array(nStates);
    let gen = 0;

    let current: number[] = [];
    let next: number[] = [];

    const addState = (list: number[], pc: number, pos: number, curGen: number): void => {
      const work: number[] = [pc];
      while (work.length > 0) {
        const cur = work.pop()!;
        if (visited[cur] === curGen) continue;
        visited[cur] = curGen;
        const inst = prog[cur]!;
        if (inst.op === 'jmp') {
          work.push(inst.target);
        } else if (inst.op === 'split') {
          work.push(inst.second, inst.first);
        } else if (inst.op === 'choose') {
          for (const branch of branchesAt(inst, input.charCodeAt(pos))) work.push(branch);
        } else if (inst.op === 'save') {
          work.push(cur + 1);
        } else if (inst.op === 'assert') {
          if (checkAssertion(inst.assertKind, input, pos, this.multiline)) {
            work.push(cur + 1);
          }
        } else {
          list.push(cur);
        }
      }
    };

    const { charsPerStep } = this;
    for (let pos = 0; pos <= input.length; pos += 1) {
      if (pos % charsPerStep === charsPerStep - 1) yield;
      gen += 1;
      // Spawn new unanchored thread at current position
      addState(current, 0, pos, gen);

      const hasChar = pos < input.length;
      const code = hasChar ? input.charCodeAt(pos) : -1;
      gen += 1;
      const nextGen = gen;

      for (let i = 0; i < current.length; i += 1) {
        const pc = current[i]!;
        const inst = prog[pc]!;
        if (inst.op === 'match') {
          return true;
        }
        if (inst.op === 'char' && hasChar && inst.match(code)) {
          addState(next, pc + 1, pos + 1, nextGen);
        }
      }

      const tmp = current;
      current = next;
      next = tmp;
      next.length = 0;
    }
    return false;
  }

  /**
   * Linear-time O(N * S) leftmost-first Pike VM match starting at or after `fromIndex`,
   * returning `{ match, index, endIndex, groups }` (where `groups` are capture groups 1..N) or `null`.
   * Evaluates anchors (`^`, `$`) and word boundaries (`\b`, `\B`) against the full input string.
   */
  execWithIndex(input: string, fromIndex = 0): SafeRegexMatch | null {
    return doAtOnce(this.execSteps(input, fromIndex));
  }

  /** The same in steps, for a long text. */
  *execSteps(input: string, fromIndex = 0): Generator<void, SafeRegexMatch | null> {
    const startPos = Math.max(0, Math.floor(fromIndex));
    if (startPos > input.length) return null;
    const prog = this.prog;
    const nStates = prog.length;
    const slotCount = this.slotCount;
    const visited = new Int32Array(nStates);
    let gen = 0;

    let current: PikeThread[] = [];
    let next: PikeThread[] = [];
    let bestSaved: Int32Array | null = null;

    const addThread = (list: PikeThread[], pc: number, saved: Int32Array, pos: number, curGen: number): void => {
      const work: PikeThread[] = [{ pc, saved }];
      while (work.length > 0) {
        const frame = work.pop()!;
        const cur = frame.pc;
        if (visited[cur] === curGen) continue;
        visited[cur] = curGen;
        const inst = prog[cur]!;
        if (inst.op === 'jmp') {
          work.push({ pc: inst.target, saved: frame.saved });
        } else if (inst.op === 'split') {
          work.push({ pc: inst.second, saved: frame.saved }, { pc: inst.first, saved: frame.saved });
        } else if (inst.op === 'choose') {
          for (const pc of branchesAt(inst, input.charCodeAt(pos))) work.push({ pc, saved: frame.saved });
        } else if (inst.op === 'save') {
          const copy = new Int32Array(frame.saved);
          copy[inst.slot] = pos;
          work.push({ pc: cur + 1, saved: copy });
        } else if (inst.op === 'assert') {
          if (checkAssertion(inst.assertKind, input, pos, this.multiline)) {
            work.push({ pc: cur + 1, saved: frame.saved });
          }
        } else {
          list.push(frame);
        }
      }
    };

    const emptySlots = new Int32Array(slotCount).fill(-1);

    const { charsPerStep } = this;
    for (let pos = startPos; pos <= input.length; pos += 1) {
      if (pos % charsPerStep === charsPerStep - 1) yield;
      gen += 1;
      // Only spawn new unanchored starting threads if we have not found a match yet (leftmost-first!)
      if (bestSaved === null) {
        addThread(current, 0, emptySlots, pos, gen);
      }

      const hasChar = pos < input.length;
      const code = hasChar ? input.charCodeAt(pos) : -1;
      gen += 1;
      const nextGen = gen;

      for (let i = 0; i < current.length; i += 1) {
        const th = current[i]!;
        const inst = prog[th.pc]!;
        if (inst.op === 'match') {
          bestSaved = th.saved;
          // Higher-priority thread matched at this position: discard lower-priority threads
          break;
        }
        if (inst.op === 'char' && hasChar && inst.match(code)) {
          addThread(next, th.pc + 1, th.saved, pos + 1, nextGen);
        }
      }

      const tmp = current;
      current = next;
      next = tmp;
      next.length = 0;

      if (bestSaved !== null && current.length === 0) {
        break;
      }
    }

    if (bestSaved === null) return null;
    const index = bestSaved[0]!;
    const endIndex = bestSaved[1]!;
    const match = index >= 0 && endIndex >= index ? input.slice(index, endIndex) : '';
    const groups: (string | undefined)[] = [];
    for (let g = 2; g < slotCount; g += 2) {
      const start = bestSaved[g]!;
      const end = bestSaved[g + 1]!;
      groups.push(start >= 0 && end >= start ? input.slice(start, end) : undefined);
    }
    return { match, index, endIndex, groups };
  }

  /** Linear-time O(N * S) leftmost-first Pike VM match returning `[fullMatch, ...groups]` or `null`. */
  exec(rawInput: string): (string | undefined)[] | null {
    const res = this.execWithIndex(rawInput, 0);
    if (!res) return null;
    return [res.match, ...res.groups];
  }
}

export interface SafeRegexOptions {
  readonly ignoreCase?: boolean | undefined;
  readonly multiline?: boolean | undefined;
  readonly dotAll?: boolean | undefined;
}

/** The same without an error: of a pattern that can't be used it gives why, such as "it is too complicated". */
export function safeRegexOrWhy(pattern: string, options?: SafeRegexOptions): SafeRegex | string {
  try {
    return compileSafeRegex(pattern, { ...options, label: 'it' });
  } catch (err) {
    return (err instanceof Error ? err.message : String(err)).replace(/^it: /, '');
  }
}

/** Whether a text fits the pattern that a program gives for it. One that can't be used rules nothing out. */
export function fitsPattern(pattern: string, text: string): boolean {
  const regex = safeRegexOrWhy(pattern);
  return typeof regex === 'string' || regex.test(text);
}

export function compileSafeRegex(
  pattern: string,
  options?: SafeRegexOptions & { readonly label?: string | undefined },
): SafeRegex {
  const label = options?.label ?? 'Safe regex';
  if (!pattern) throw new Error(`${label} is empty`);
  const ignoreCase = options?.ignoreCase ?? false;
  const multiline = options?.multiline ?? false;
  const dotAll = options?.dotAll ?? false;
  const parser = new RegexParser(pattern, ignoreCase, dotAll, label);
  const ast = parser.parse();
  const compiled = compileAstToNfa(ast, label, parser.groupCount);
  const flags = `${ignoreCase ? 'i' : ''}${multiline ? 'm' : ''}${dotAll ? 's' : ''}`;
  return new SafeRegex(pattern, flags, compiled, parser.groupCount, { multiline });
}
