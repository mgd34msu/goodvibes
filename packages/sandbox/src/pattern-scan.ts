/**
 * Finds a pattern in lines of any length, which can come in pieces. Each character is looked at once, however the pattern
 * is made: what a character does in a state is worked out when it first comes up there, and looked up from then on.
 */
import { isInSet, isWord, type Assertion, type PatternStep } from './search-pattern.ts';

/** What stands before a character: the beginning of the line, a letter, digit or underscore, or anything else. */
export type Before = 'start' | 'word' | 'other';

/** Stands for the end of the line in place of the code of a character. */
const END = -1;
const ASCII = 128;
/** All states are forgotten when they hold so much, so that a strange pattern doesn't fill the memory. */
const MOST_HELD = 1_000_000;
const HELD_BY_STATE = 150;
const HELD_BY_MOVE = 10;

interface State {
  /** Where the pattern goes on, for each way through it that is still open. The first one counts most. */
  readonly ways: readonly number[];
  /** Whether nothing was found yet, so that it can begin at the next character. */
  readonly begins: boolean;
  readonly before: Before;
  /** Nothing that comes next can change what was found. */
  readonly isOver: boolean;
  readonly ascii: (Move | undefined)[];
  readonly others: Map<number, Move>;
}

interface Move {
  readonly to: State;
  /** For each way of `to` the one it goes on from. `BEGINS`: it begins with this character. */
  readonly from: readonly number[];
  /** The way that has come to its end before this character. */
  readonly ended: number | undefined;
  /** Whether each way just goes on. */
  readonly isPlain: boolean;
}

const BEGINS = -1;
const NONE: readonly number[] = [];

const isHigh = (code: number): boolean => code >= 0xd800 && code < 0xdc00;
const isLow = (code: number): boolean => code >= 0xdc00 && code < 0xe000;

/** What stands before this place in a text; not for its beginning. */
export function beforeIn(text: string, at: number): Before {
  const code = text.charCodeAt(at - 1);
  return isWord(isLow(code) && at > 1 && isHigh(text.charCodeAt(at - 2)) ? text.codePointAt(at - 2)! : code) ? 'word' : 'other';
}

export class PatternScan {
  /** Where what was found begins and ends. `start` is -1 as long as nothing was. */
  start = -1;
  end = -1;

  private readonly hasAssertions: boolean;
  private readonly first: Readonly<Record<Before, State>>;
  private states = new Map<string, State>();
  private held = 0;
  private state: State;
  private starts: readonly number[] = NONE;

  constructor(private readonly steps: readonly PatternStep[]) {
    this.hasAssertions = steps.some(([kind]) => kind === 'assert');
    this.first = { start: this.stateFor(NONE, true, 'start'), word: this.stateFor(NONE, true, 'word'), other: this.stateFor(NONE, true, 'other') };
    this.state = this.first.start;
  }

  /** Begins to look for the next place. */
  begin(before: Before): void {
    this.state = this.first[before];
    this.starts = NONE;
    this.start = -1;
    this.end = -1;
  }

  /**
   * Goes on through a text from character `from` up to `to`, which cuts none in two. The first character of the text is
   * the one at `at` in the line. Returns `false` once what was found is all of it, and `true` when what comes next
   * matters as well.
   */
  run(text: string, from: number, to: number, at: number): boolean {
    let { state } = this;
    for (let i = from; i < to; i += 1) {
      let code = text.charCodeAt(i);
      let move: Move | undefined;
      const place = i;
      if (code < ASCII) move = state.ascii[code];
      else {
        if (isHigh(code) && i + 1 < to && isLow(text.charCodeAt(i + 1))) {
          code = text.codePointAt(i)!;
          i += 1;
        }
        move = state.others.get(code);
      }
      move ??= this.work(state, code);
      if (!move.isPlain) this.follow(move, at + place);
      state = move.to;
      if (state.isOver) {
        this.state = state;
        return false;
      }
    }
    this.state = state;
    return true;
  }

  /** The line ends at this character. */
  finish(at: number): void {
    this.follow(this.state.others.get(END) ?? this.work(this.state, END), at);
  }

  private follow({ from, ended }: Move, at: number): void {
    const { starts } = this;
    if (ended !== undefined) {
      this.start = ended === BEGINS ? at : starts[ended]!;
      this.end = at;
    }
    this.starts = from.map((way) => (way === BEGINS ? at : starts[way]!));
  }

  private stateFor(ways: readonly number[], begins: boolean, before: Before): State {
    const key = `${ways.join()} ${begins} ${this.hasAssertions ? before : ''}`;
    const known = this.states.get(key);
    if (known) return known;
    const state: State = {
      ways, begins, before, isOver: !begins && ways.length === 0, ascii: new Array<Move | undefined>(ASCII).fill(undefined), others: new Map(),
    };
    this.states.set(key, state);
    this.held += ways.length + HELD_BY_STATE;
    return state;
  }

  private work(state: State, code: number): Move {
    if (this.held > MOST_HELD) {
      this.held = 0;
      this.states = new Map();
      // These stay, and all others could still be reached from them.
      for (const { ascii, others } of Object.values(this.first)) {
        ascii.fill(undefined);
        others.clear();
      }
    }
    const { ways, begins, before } = state;
    const isWordNext = code !== END && isWord(code);
    const holds = (what: Assertion): boolean => {
      if (what === 'start') return before === 'start';
      if (what === 'end') return code === END;
      return ((before === 'word') !== isWordNext) === (what === 'word');
    };
    const [seen, next, from]: [Set<number>, number[], number[]] = [new Set(), [], []];
    let ended: number | undefined;
    const goThrough = (first: number, way: number): void => {
      const left = [first];
      for (let at = left.pop(); at !== undefined; at = left.pop()) {
        if (seen.has(at)) continue;
        seen.add(at);
        const step = this.steps[at]!;
        switch (step[0]) {
          case 'match':
            // The ways after this one count less.
            ended = way;
            return;
          case 'char':
            if (code !== END && isInSet(step[1], code)) {
              next.push(at + 1);
              from.push(way);
            }
            break;
          case 'split': left.push(step[2], step[1]); break;
          case 'jmp': left.push(step[1]); break;
          case 'assert': if (holds(step[1])) left.push(at + 1);
        }
      }
    };
    for (let i = 0; i < ways.length && ended === undefined; i += 1) goThrough(ways[i]!, i);
    if (begins && ended === undefined) goThrough(0, BEGINS);
    const to = this.stateFor(next, begins && ended === undefined, isWordNext ? 'word' : 'other');
    const move: Move = { to, from, ended, isPlain: ended === undefined && from.every((way, i) => way === i) };
    this.held += from.length + HELD_BY_MOVE;
    if (code >= 0 && code < ASCII) state.ascii[code] = move;
    else state.others.set(code, move);
    return move;
  }
}
