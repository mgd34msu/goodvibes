/** How long after a decision model stopped answering it is tested for the first time. */
const FIRST_TEST_AFTER_MS = 5_000;
/** How often it is tested after that. */
const TEST_EVERY_MS = 30_000;

/** The port that asks a model now. A port built again for the same model takes the place of the earlier one. */
export interface AnswerWatchOwner {
  /** Asks the model the smallest question there is, and says whether it answered. */
  readonly test: () => Promise<boolean>;
  /** When the longest running reply began, by `performance.now()`; undefined while none runs. */
  readonly runningSince: () => number | undefined;
  readonly onSilent: () => void;
  readonly onAnswer: () => void;
}

/**
 * Whether one decision model answers. Its time limit covers everything a reply waits for from it, side by side or one
 * after the other, until it answers something. Once that has passed, all that still waits is released, nothing asks it
 * any more, and small tests in the background find out when it answers again.
 */
export class AnswerWatch {
  private owner: AnswerWatchOwner | undefined;
  /** What releases each question that waits, and since when it counts, the longest first. */
  private readonly waiting = new Map<() => void, number>();
  /** The waits before those that ended without an answer. */
  private waits: ReadonlyArray<{ readonly until: number; readonly ms: number }> = [];
  private restarts = 0;
  private silent = false;
  /** Only a test was answered since the model was last silent. */
  private onlyTested = false;
  private wantedSinceTest = false;
  private isTesting = false;
  private timer: ReturnType<typeof setTimeout> | undefined;

  ownedBy(owner: AnswerWatchOwner): void {
    this.owner = owner;
  }

  get isSilent(): boolean {
    return this.silent;
  }

  /** Differs from before when the time waited has become shorter meanwhile. */
  get timesRestarted(): number {
    return this.restarts;
  }

  /** How long the model has been waited for since its last answer. */
  get waitedMs(): number {
    const [since] = this.waiting.values();
    return this.waits.reduce((sum, { ms }) => sum + ms, 0) + (since === undefined ? 0 : performance.now() - since);
  }

  /**
   * A question goes out. `release` ends its wait when the model turns out not to answer. The result is called when the
   * wait is over: one that the user stopped says nothing about the model.
   */
  questionSent(release: () => void): (isStopped: boolean) => void {
    // What replies that are over waited for doesn't shorten the time of this one.
    const runningSince = this.waits.length > 0 ? this.owner?.runningSince() : undefined;
    this.waits = this.waits.filter(({ until }) => runningSince !== undefined && until > runningSince);
    this.waiting.set(release, performance.now());
    if (this.silent) release();
    return (isStopped) => {
      const [longest] = this.waiting.keys();
      const since = this.waiting.get(release);
      if (since === undefined || !this.waiting.delete(release) || longest !== release) return;
      if (isStopped) {
        this.restarts += 1;
        return;
      }
      // The others began later, and the time from then on is counted with them.
      const [until = performance.now()] = this.waiting.values();
      this.waits = [...this.waits, { until, ms: until - since }];
    };
  }

  answered(): void {
    this.onlyTested = false;
    this.speaksAgain();
    this.owner?.onAnswer();
  }

  gaveNoAnswer(): void {
    if (this.silent) return;
    this.silent = true;
    this.wantedSinceTest = false;
    // A model that answers a test but no real question is not tried again sooner than any other.
    this.testIn(this.onlyTested ? TEST_EVERY_MS : FIRST_TEST_AFTER_MS);
    for (const release of [...this.waiting.keys()]) release();
    this.owner?.onSilent();
  }

  /** Something would have asked the model, but took its fallback because the model does not answer. */
  wasWanted(): void {
    this.wantedSinceTest = true;
    if (this.silent && !this.isTesting && this.timer === undefined) void this.testNow();
  }

  private speaksAgain(): void {
    this.restarts += 1;
    this.waits = [];
    const now = performance.now();
    for (const release of this.waiting.keys()) this.waiting.set(release, now);
    this.silent = false;
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  private testIn(ms: number): void {
    this.timer = setTimeout(() => {
      this.timer = undefined;
      // Without a reply that may ask it soon the model is left alone; the next one that wants it starts the tests again.
      if (this.wantedSinceTest || this.owner?.runningSince() !== undefined) void this.testNow();
    }, ms);
    (this.timer as { unref?: () => void }).unref?.();
  }

  private async testNow(): Promise<void> {
    if (this.owner === undefined) return;
    this.isTesting = true;
    this.wantedSinceTest = false;
    const startedAt = performance.now();
    const answers = await this.owner.test().catch(() => false);
    this.isTesting = false;
    if (!this.silent) return;
    if (answers) {
      this.onlyTested = true;
      this.speaksAgain();
    } else {
      this.testIn(Math.max(0, TEST_EVERY_MS - (performance.now() - startedAt)));
    }
  }
}

/** What is known about the models of a port, by address, key and model name. Given to the next port, it outlives a change of other settings. */
export type AnswerWatches = Map<string, AnswerWatch>;
