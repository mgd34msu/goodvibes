/** Long work in the service's own thread is done in steps of this length, and everything else goes on in between. */
export const STEP_MS = 8;

const resting: Array<() => void> = [];

function goOn(): void {
  resting.shift()?.();
  if (resting.length > 0) setImmediate(goOn);
}

/** Lets everything else have its turn. Of all the work that rests, one piece goes on at a time, so that their steps do not add up. */
export function rest(): Promise<void> {
  return new Promise((resolve) => {
    resting.push(resolve);
    // What answers a request or a timer is still ahead of everything else at the first one, and behind it at the second.
    if (resting.length === 1) setImmediate(() => setImmediate(goOn));
  });
}

/** For work in many small pieces: `if (pace.isDue()) await pace.rest();` after each. */
export class Pace {
  private since = performance.now();

  isDue(): boolean {
    return performance.now() - this.since >= STEP_MS;
  }

  async rest(): Promise<void> {
    await rest();
    this.since = performance.now();
  }
}

/** So many are sorted at once, which takes less than a millisecond or two. */
const SORTED_AT_ONCE = 1_000;

/** Sorts like `toSorted`, as work in small steps. */
export function* sortedInSteps<T>(items: readonly T[], order: (a: T, b: T) => number): Generator<void, T[]> {
  let runs: T[][] = [];
  for (let from = 0; from < items.length; from += SORTED_AT_ONCE) {
    runs.push(items.slice(from, from + SORTED_AT_ONCE).sort(order));
    yield;
  }
  while (runs.length > 1) {
    const longer: T[][] = [];
    for (let i = 0; i < runs.length; i += 2) {
      const [a = [], b = []] = runs.slice(i, i + 2);
      const both: T[] = [];
      for (let fromA = 0, fromB = 0; both.length < a.length + b.length;) {
        const isFromA = fromB >= b.length || (fromA < a.length && order(a[fromA]!, b[fromB]!) <= 0);
        both.push(isFromA ? a[fromA++]! : b[fromB++]!);
        if (both.length % SORTED_AT_ONCE === 0) yield;
      }
      longer.push(both);
    }
    runs = longer;
  }
  return runs[0] ?? [];
}

/** So much text is gone through in one go, which takes a few milliseconds. */
const CHARS_AT_ONCE = 256 * 1024;

/** The pieces of a long text. Each ends behind a space or the end of a line, before something that is none. */
export function* textPieces(text: string, atOnce = CHARS_AT_ONCE): Generator<string, void> {
  const gap = /[ \n](?!\s)/g;
  for (let at = 0; at < text.length;) {
    gap.lastIndex = at + atOnce;
    const end = at + atOnce < text.length && gap.test(text) ? gap.lastIndex : text.length;
    yield text.slice(at, end);
    at = end;
  }
}

/** Changes a long text piece by piece, as work in small steps. The pieces are those of `textPieces`. */
export function* changedInSteps(text: string, change: (piece: string) => string): Generator<void, string> {
  const changed: string[] = [];
  for (const piece of textPieces(text)) {
    changed.push(change(piece));
    yield;
  }
  return changed.join('');
}

/** A step in which a drive is what takes long. So it can be waited for, too: `aside`. */
export interface LongStep {
  readonly now: () => void;
  readonly aside: () => Promise<void>;
}

/** Work that is written in small steps, and in long ones that say how they are done. */
export type Steps<T> = Generator<LongStep | void, T>;

/** Does work that is written in small steps, one after the other without a rest. */
export function doAtOnce<T>(work: Steps<T>): T {
  for (let step = work.next(); ;) {
    if (step.done) return step.value;
    try {
      if (typeof step.value === 'object') step.value.now();
    } catch (err) {
      step = work.throw(err);
      continue;
    }
    step = work.next();
  }
}

/**
 * The same, but everything else goes on in between. What is short is done before this returns its promise.
 * Stopped before the end, it throws what it was stopped with. Several works that follow one another share a `pace`.
 */
export async function doInSteps<T>(work: Steps<T>, stop?: AbortSignal, pace = new Pace()): Promise<T> {
  for (let step = work.next(); ;) {
    if (step.done) return step.value;
    stop?.throwIfAborted();
    if (typeof step.value === 'object') {
      try {
        await step.value.aside();
      } catch (err) {
        step = work.throw(err);
        continue;
      }
    }
    if (pace.isDue()) await pace.rest();
    step = work.next();
  }
}
