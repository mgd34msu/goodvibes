/**
 * Finds what the assistant's model can't get through, such as a mail that its service refuses, so that everything else goes
 * on. What failed in one look is looked at again with fewer and fewer others, at last all alone, without the list and the
 * rest that stands in each look. It is given up when it has failed so although the model has answered to something else
 * since it failed before. While the model answers to nothing at all, nothing is given up.
 */
import type { AssistantStore } from './store.ts';

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;
/** After so many failures in a row, with no answer between them, it is probably the model that doesn't work. */
const IN_A_ROW = 3;

/** One thing or one entry of the list that a look was about. */
export interface Piece {
  readonly kind: 'thing' | 'item';
  readonly id: string;
}

interface Failed {
  /** With so many it goes into the next look, itself counted. */
  readonly atMost: number;
  readonly at: number;
  /** How often the model had answered by then. */
  readonly answers: number;
  /** How often it has failed all alone, without the list and the rest that stands in each look. */
  readonly alone: number;
  /** The briefing went out without it. */
  readonly missedBriefing?: boolean | undefined;
}

interface Answering {
  readonly answers: number;
  /** Those in a row, since the last answer. */
  readonly failures: number;
  readonly failedAt: number;
}

const FAILED = 'failed';
const ANSWERING = 'answering';
const ONE = 'one';

const keyOf = ({ kind, id }: Piece): string => `${kind}:${id}`;
/** An hour, and each time twice as long, up to a day. */
const wait = (times: number): number => Math.min(DAY_MS, HOUR_MS * 2 ** Math.min(times, 5));

export class FailedLooks {
  constructor(private readonly store: AssistantStore, private readonly now: () => number) {}

  has(piece: Piece): boolean {
    return this.of(piece) !== undefined;
  }

  private of(piece: Piece): Failed | undefined {
    return this.store.get<Failed>(FAILED, keyOf(piece));
  }

  private put(piece: Piece, failed: Failed): void {
    this.store.put(FAILED, keyOf(piece), failed);
  }

  drop(piece: Piece): void {
    this.store.drop(FAILED, keyOf(piece));
  }

  private get answering(): Answering {
    return this.store.get<Answering>(ANSWERING, ONE) ?? { answers: 0, failures: 0, failedAt: 0 };
  }

  /** The model has answered. */
  answered(): void {
    const { answers, failedAt } = this.answering;
    this.store.put(ANSWERING, ONE, { answers: answers + 1, failures: 0, failedAt } satisfies Answering);
  }

  /** The same, when its last answer came at that time and may have been counted already. */
  answeredAt(at: number): void {
    const { failures, failedAt } = this.answering;
    if (failures > 0 && at > failedAt) this.answered();
  }

  /** The model could not be reached, or takes nothing at the moment: that has nothing to do with what it was asked. */
  noAnswer(): void {
    const { answers, failures } = this.answering;
    this.store.put(ANSWERING, ONE, { answers, failures: Math.max(IN_A_ROW, failures + 1), failedAt: this.now() } satisfies Answering);
  }

  private hasAnsweredSince({ answers }: Failed): boolean {
    return this.answering.answers > answers;
  }

  /** A look at these has failed. Gives the one that is given up. */
  failed(pieces: readonly Piece[]): Piece | undefined {
    const at = this.now();
    const { answers, failures } = this.answering;
    const known = pieces.map((piece) => ({ piece, before: this.of(piece) }));
    const [first] = known;
    const isAlone = known.length === 1;
    // The model works, so it is one of these.
    const isOneOfThese = known.some(({ before }) => before && this.hasAnsweredSince(before));
    if (!isOneOfThese) this.store.put(ANSWERING, ONE, { answers, failures: failures + 1, failedAt: at } satisfies Answering);
    if (first && isAlone && isOneOfThese) {
      this.drop(first.piece);
      return first.piece;
    }
    const isModel = !isOneOfThese && failures >= IN_A_ROW;
    for (const { piece, before } of known) {
      this.put(piece, {
        ...before,
        atMost: isModel && before ? before.atMost : Math.ceil(known.length / 2),
        at,
        answers,
        alone: before ? before.alone + (isAlone && !isModel ? 1 : 0) : 0,
      });
    }
    return undefined;
  }

  /** The briefing could only be written without these. They are looked at by themselves now. To be called before `answered`. */
  leftOut(pieces: readonly Piece[]): void {
    const { answers } = this.answering;
    for (const piece of pieces) this.put(piece, { atMost: pieces.length, at: this.now(), answers, alone: 0, missedBriefing: true });
  }

  /** From when on it can be looked at again. */
  private triedAt(failed: Failed): number {
    const { failures, failedAt } = this.answering;
    if (failures >= IN_A_ROW) return failedAt + wait(failures - IN_A_ROW);
    return failed.alone === 0 || this.hasAnsweredSince(failed) ? 0 : failed.at + wait(failed.alone - 1);
  }

  /** Those of these to look at together now, the ones first that failed longest ago. `missedBriefing` when the briefing went out without them. */
  next(pieces: readonly Piece[]): { readonly pieces: readonly Piece[]; readonly missedBriefing: boolean } {
    const now = this.now();
    const ready = pieces.flatMap((piece) => {
      const failed = this.of(piece);
      return failed && this.triedAt(failed) <= now ? [{ piece, failed }] : [];
    }).sort((a, b) => a.failed.at - b.failed.at);
    const [first] = ready;
    if (!first) return { pieces: [], missedBriefing: false };
    const { atMost, missedBriefing = false } = first.failed;
    return {
      pieces: ready.filter(({ failed }) => failed.atMost >= atMost && (failed.missedBriefing ?? false) === missedBriefing).slice(0, atMost).map(({ piece }) => piece),
      missedBriefing,
    };
  }

  nextAt(pieces: readonly Piece[]): number | undefined {
    const times = pieces.flatMap((piece) => {
      const failed = this.of(piece);
      return failed ? [this.triedAt(failed)] : [];
    });
    return times.length > 0 ? Math.min(...times) : undefined;
  }
}
