/** How long after a decision model stopped answering it is tested for the first time. */
const FIRST_TEST_AFTER_MS = 5_000;
/** How often it is tested after that. */
const TEST_EVERY_MS = 30_000;

/** The port that asks a model now. A port built again for the same model takes the place of the earlier one. */
export interface AnswerWatchOwner {
  /** Asks the model the smallest question there is, and says whether it answered. */
  readonly test: () => Promise<boolean>;
  /** Whether something that runs now may ask the model soon. */
  readonly isNeeded: () => boolean;
  readonly onSilent: () => void;
  readonly onAnswer: () => void;
}

/**
 * Whether one decision model answers. Its time limit covers everything that waits for it, side by side or one after
 * the other, until it answers something. Once that has passed, all that still waits is released, nothing asks it any
 * more, and small tests in the background find out when it answers again.
 */
export class AnswerWatch {
  private owner: AnswerWatchOwner | undefined;
  private readonly waiting = new Set<() => void>();
  private waitingSince = 0;
  private waitedBefore = 0;
  private answerCount = 0;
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

  get answers(): number {
    return this.answerCount;
  }

  /** How long the model has been waited for since its last answer. */
  get waitedMs(): number {
    return this.waitedBefore + (this.waiting.size > 0 ? performance.now() - this.waitingSince : 0);
  }

  /** A question goes out. `release` ends its wait when the model turns out not to answer; the result is called when the wait is over. */
  questionSent(release: () => void): () => void {
    if (this.waiting.size === 0) this.waitingSince = performance.now();
    this.waiting.add(release);
    if (this.silent) release();
    return () => {
      if (this.waiting.delete(release) && this.waiting.size === 0) this.waitedBefore += performance.now() - this.waitingSince;
    };
  }

  answered(): void {
    this.answerCount += 1;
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
    for (const release of [...this.waiting]) release();
    this.owner?.onSilent();
  }

  /** Something would have asked the model, but took its fallback because the model does not answer. */
  wasWanted(): void {
    this.wantedSinceTest = true;
    if (this.silent && !this.isTesting && this.timer === undefined) void this.testNow();
  }

  private speaksAgain(): void {
    this.waitedBefore = 0;
    this.waitingSince = performance.now();
    this.silent = false;
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  private testIn(ms: number): void {
    this.timer = setTimeout(() => {
      this.timer = undefined;
      // Without anything that needs it the model is left alone; the next one that wants it starts the tests again.
      if (this.wantedSinceTest || this.owner?.isNeeded()) void this.testNow();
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
