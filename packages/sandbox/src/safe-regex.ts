/**
 * Linear-time Thompson NFA / Pike VM regular expression engine (`SafeRegex`).
 *
 * Guarantees strict O(N * S) worst-case execution time with S <= MAX_NFA_STATES (512)
 * and ZERO backtracking. Eliminates exponential and polynomial ReDoS by construction
 * across untrusted user-supplied patterns in triggers, stream watchers, and workflows.
 */

import { doAtOnce } from './pace.ts';

const MAX_PATTERN_LENGTH = 256;
const MAX_GROUP_DEPTH = 24;
const MAX_CAPTURE_GROUPS = 20;
const MAX_NFA_STATES = 512;
export const DEFAULT_SAFE_REGEX_MAX_INPUT_CHARS = 50_000;
/** Also with as many states as a pattern can have, going through so many characters takes only a few milliseconds. */
const CHARS_PER_STEP = 1_024;

type CharMatcher = (code: number) => boolean;

type AstNode =
  | { readonly kind: 'empty' }
  | { readonly kind: 'matcher'; readonly match: CharMatcher }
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
  | { readonly op: 'save'; readonly slot: number };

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

function makeCharMatcher(ch: string, ignoreCase: boolean): CharMatcher {
  const code = ch.charCodeAt(0);
  if (!ignoreCase) return (c) => c === code;
  const folded = asciiFold(code);
  const lower = ch.toLowerCase();
  const upper = ch.toUpperCase();
  if (lower.length === 1 && upper.length === 1) {
    const lc = lower.charCodeAt(0);
    const uc = upper.charCodeAt(0);
    return (c) => c === lc || c === uc || asciiFold(c) === folded;
  }
  return (c) => asciiFold(c) === folded;
}

function makeRangeMatcher(from: number, to: number, ignoreCase: boolean): CharMatcher {
  if (!ignoreCase) return (c) => c >= from && c <= to;
  return (c) => {
    if (c >= from && c <= to) return true;
    const f = asciiFold(c);
    if (f >= from && f <= to) return true;
    // Also fold range endpoints if ASCII letters
    if (c >= 97 && c <= 122) {
      const u = c - 32;
      if (u >= from && u <= to) return true;
    }
    return false;
  };
}

class RegexParser {
  private pos = 0;
  private depth = 0;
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

  private parseAlternation(): AstNode {
    const branches: AstNode[] = [this.parseConcat()];
    while (this.pos < this.src.length && this.src[this.pos] === '|') {
      this.pos += 1;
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
        if (this.groupCount > MAX_CAPTURE_GROUPS) {
          throw new Error(`${this.label}: exceeds maximum capture groups (${MAX_CAPTURE_GROUPS})`);
        }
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
    return { kind: 'matcher', match: makeCharMatcher(ch, this.ignoreCase) };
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
          return { kind: 'matcher', match: makeCharMatcher(String.fromCharCode(parseInt(hex, 16)), this.ignoreCase) };
        }
        return { kind: 'matcher', match: makeCharMatcher('x', this.ignoreCase) };
      }
      case 'u': {
        const hex = this.src.slice(this.pos, this.pos + 4);
        if (/^[0-9a-fA-F]{4}$/.test(hex)) {
          this.pos += 4;
          return { kind: 'matcher', match: makeCharMatcher(String.fromCharCode(parseInt(hex, 16)), this.ignoreCase) };
        }
        return { kind: 'matcher', match: makeCharMatcher('u', this.ignoreCase) };
      }
      default:
        return { kind: 'matcher', match: makeCharMatcher(esc, this.ignoreCase) };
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
        return { kind: 'matcher', match: combined };
      }
      first = false;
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

function compileAstToNfa(root: AstNode, label: string): Inst[] {
  const prog: Inst[] = [];
  const MAX_COMPILE_STEPS = MAX_NFA_STATES * 4;
  let compileSteps = 0;

  const emit = (inst: Inst): number => {
    if (prog.length >= MAX_NFA_STATES) {
      throw new Error(`${label} rejected: exceeds maximum linear NFA complexity budget (${MAX_NFA_STATES} states)`);
    }
    prog.push(inst);
    return prog.length - 1;
  };

  const compileNode = (node: AstNode): void => {
    compileSteps += 1;
    if (compileSteps > MAX_COMPILE_STEPS) {
      throw new Error(`${label} rejected: exceeds maximum compilation complexity budget`);
    }
    switch (node.kind) {
      case 'empty':
        return;
      case 'matcher':
        emit({ op: 'char', match: node.match });
        return;
      case 'assert':
        emit({ op: 'assert', assertKind: node.assertKind });
        return;
      case 'concat':
        for (const item of node.items) compileNode(item);
        return;
      case 'capture': {
        emit({ op: 'save', slot: node.groupIndex * 2 });
        compileNode(node.inner);
        emit({ op: 'save', slot: node.groupIndex * 2 + 1 });
        return;
      }
      case 'alt': {
        const jumpsToEnd: number[] = [];
        for (let i = 0; i < node.branches.length; i += 1) {
          const isLast = i === node.branches.length - 1;
          if (!isLast) {
            const splitIdx = emit({ op: 'split', first: 0, second: 0 });
            const branchStart = prog.length;
            (prog[splitIdx] as { op: 'split'; first: number; second: number }).first = branchStart;
            compileNode(node.branches[i]!);
            const jmpIdx = emit({ op: 'jmp', target: 0 });
            jumpsToEnd.push(jmpIdx);
            (prog[splitIdx] as { op: 'split'; first: number; second: number }).second = prog.length;
          } else {
            compileNode(node.branches[i]!);
          }
        }
        const endPc = prog.length;
        for (const j of jumpsToEnd) {
          (prog[j] as { op: 'jmp'; target: number }).target = endPc;
        }
        return;
      }
      case 'repeat': {
        if (node.min > MAX_NFA_STATES || (node.max !== null && node.max > MAX_NFA_STATES)) {
          throw new Error(`${label} rejected: quantifier count exceeds maximum NFA budget (${MAX_NFA_STATES})`);
        }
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
  return prog;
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
  readonly maxInputChars: number;
  private readonly prog: readonly Inst[];
  private readonly slotCount: number;
  private readonly multiline: boolean;

  constructor(
    source: string,
    flags: string,
    prog: readonly Inst[],
    groupCount: number,
    options?: { readonly multiline?: boolean | undefined; readonly maxInputChars?: number | undefined },
  ) {
    this.source = source;
    this.flags = flags;
    this.prog = prog;
    this.stateCount = prog.length;
    this.slotCount = (groupCount + 1) * 2;
    this.multiline = options?.multiline ?? false;
    this.maxInputChars = options?.maxInputChars ?? DEFAULT_SAFE_REGEX_MAX_INPUT_CHARS;
  }

  private boundInput(input: string): string {
    return input.length > this.maxInputChars ? input.slice(0, this.maxInputChars) : input;
  }

  /** Fast O(N * S) boolean match without allocating capture arrays. */
  test(input: string): boolean {
    return doAtOnce(this.testSteps(input));
  }

  /** The same in steps, for a long text. */
  *testSteps(rawInput: string): Generator<void, boolean> {
    const input = this.boundInput(rawInput);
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

    for (let pos = 0; pos <= input.length; pos += 1) {
      if (pos % CHARS_PER_STEP === CHARS_PER_STEP - 1) yield;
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
  *execSteps(rawInput: string, fromIndex = 0): Generator<void, SafeRegexMatch | null> {
    const input = this.boundInput(rawInput);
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

    for (let pos = startPos; pos <= input.length; pos += 1) {
      if (pos % CHARS_PER_STEP === CHARS_PER_STEP - 1) yield;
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

export function compileSafeRegex(
  pattern: string,
  options?: {
    readonly ignoreCase?: boolean | undefined;
    readonly multiline?: boolean | undefined;
    readonly dotAll?: boolean | undefined;
    readonly maxInputChars?: number | undefined;
    readonly label?: string | undefined;
  },
): SafeRegex {
  const label = options?.label ?? 'Safe regex';
  if (!pattern || pattern.length > MAX_PATTERN_LENGTH) {
    throw new Error(`${label} must be 1-${MAX_PATTERN_LENGTH} characters`);
  }
  const ignoreCase = options?.ignoreCase ?? false;
  const multiline = options?.multiline ?? false;
  const dotAll = options?.dotAll ?? false;
  const parser = new RegexParser(pattern, ignoreCase, dotAll, label);
  const ast = parser.parse();
  const prog = compileAstToNfa(ast, label);
  const flags = `${ignoreCase ? 'i' : ''}${multiline ? 'm' : ''}${dotAll ? 's' : ''}`;
  return new SafeRegex(pattern, flags, prog, parser.groupCount, {
    multiline,
    maxInputChars: options?.maxInputChars,
  });
}
