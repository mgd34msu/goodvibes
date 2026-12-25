/**
 * The tokens of one reply. Codex tells how many the whole thread has used by now and how many its last
 * request to the model took, but never what a reply took.
 */
import type { DriverTurnUsage } from '@goodvibes/driver-core';
import { record, type Fields } from './fields.ts';

/** Each count of GoodVibes, with Codex' name for it and the one older versions use. */
const NAMES = {
  inputTokens: ['inputTokens', 'input_tokens'],
  outputTokens: ['outputTokens', 'output_tokens'],
  cacheReadTokens: ['cachedInputTokens', 'cached_input_tokens'],
} as const;

type Count = keyof typeof NAMES;
/** Cached tokens are left out where Codex says nothing about them. */
type Counts = Pick<DriverTurnUsage, Count>;

/** Works out every count by itself; one that is `undefined` is left out. */
function counts(work: (name: Count) => number | undefined): Counts {
  const cacheReadTokens = work('cacheReadTokens');
  return {
    inputTokens: work('inputTokens') ?? 0,
    outputTokens: work('outputTokens') ?? 0,
    ...(cacheReadTokens === undefined ? {} : { cacheReadTokens }),
  };
}

function countsIn(fields: Fields): Counts {
  return counts((name) => NAMES[name].map((key) => fields[key]).find((value) => typeof value === 'number'));
}

/** `a` with every count of `b` put to it, or with `-1` taken from it. */
function withCounts(a: Counts, b: Counts, times: 1 | -1 = 1): Counts {
  return counts((name) => (a[name] === undefined && b[name] === undefined ? undefined : (a[name] ?? 0) + times * (b[name] ?? 0)));
}

function isBelow(a: Counts, b: Counts): boolean {
  return (Object.keys(NAMES) as Count[]).some((name) => (a[name] ?? 0) < (b[name] ?? 0));
}

export class CodexTurnUsage {
  /** What the thread had used by the newest notice. */
  private thread: Counts | undefined;
  /** What the reply has used, once a notice was about it. */
  private reply: Counts | undefined;

  startTurn(): void {
    this.reply = undefined;
  }

  /** The conversation was rewound: Codex counts its thread from the beginning again. */
  reset(): void {
    this.thread = undefined;
    this.reply = undefined;
  }

  /**
   * Reads a `thread/tokenUsage/updated`. Answers what the reply has used so far when the notice is about it,
   * and otherwise what Codex has used beside it since the last notice.
   */
  add(notice: Fields, isAboutReply: boolean): DriverTurnUsage | undefined {
    const usage = record(notice['tokenUsage']);
    const total = record(usage?.['total']);
    const request = record(usage?.['last']);
    if (!total) {
      if (isAboutReply) this.reply = countsIn(request ?? record(notice['usage']) ?? notice);
      return isAboutReply ? this.reply : undefined;
    }

    const before = this.thread;
    const now = countsIn(total);
    const goesOn = before !== undefined && !isBelow(now, before);
    if (!isAboutReply) {
      // It was sent for the reply before this one and is older than what is known by now.
      const isOutdated = before !== undefined && !goesOn && this.reply !== undefined;
      if (!isOutdated) this.thread = now;
      return goesOn && isBelow(before, now) ? withCounts(now, before, -1) : undefined;
    }

    this.thread = now;
    // Nothing to compare with in a reopened conversation: the last request is all that is sure to be new.
    const added = goesOn ? withCounts(now, before, -1) : countsIn(request ?? total);
    this.reply = this.reply ? withCounts(this.reply, added) : added;
    return this.reply;
  }
}
