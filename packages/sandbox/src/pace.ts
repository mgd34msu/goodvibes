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
    if (resting.length === 1) setImmediate(goOn);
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

/** Does work that is written in small steps, one after the other without a rest. */
export function doAtOnce<T>(work: Generator<void, T>): T {
  for (;;) {
    const step = work.next();
    if (step.done) return step.value;
  }
}

/**
 * The same, but everything else goes on in between. What is short is done before this returns its promise.
 * Stopped before the end, it throws what it was stopped with. Several works that follow one another share a `pace`.
 */
export async function doInSteps<T>(work: Generator<void, T>, stop?: AbortSignal, pace = new Pace()): Promise<T> {
  for (;;) {
    const step = work.next();
    if (step.done) return step.value;
    stop?.throwIfAborted();
    if (pace.isDue()) await pace.rest();
  }
}
