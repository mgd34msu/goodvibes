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
