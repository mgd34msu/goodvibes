// The apps load this at their start, so it takes nothing from the rest of the protocol.

/** A client that has read this much more tells the service how much it has read, and the service sends no faster than that. */
export const RELAY_READ_REPORT_BYTES = 128 * 1024;

/** What came over a line of messages that take several pieces. */
export interface LargerMessages {
  /** How many pieces of them. */
  readonly pieces: number;
  /** Whether more pieces of one are to come. */
  readonly isUnfinished: boolean;
}

/** After what time also a little is told. */
const TELL_AFTER_MS = 250;

/** A client tells the service every now and then how much it has read, so that no more is on its way than the line carries. */
export class ReadReports {
  private total = 0;
  private told = 0;
  private isWanted = false;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly tell: (total: number) => void) {}

  /** The service has asked for it. An older one doesn't know what it is told. */
  want(): void {
    this.isWanted = true;
  }

  /** Counts from the first message on, asked for or not. */
  count(amount: number): void {
    this.total += amount;
    if (!this.isWanted) return;
    // The service learns from the first reports how fast the line is, so they come early
    if (this.total - this.told >= Math.min(RELAY_READ_REPORT_BYTES, this.total / 4)) this.report();
    else if (this.timer === null) {
      this.timer = setTimeout(() => this.report(), TELL_AFTER_MS);
      (this.timer as { unref?: () => void }).unref?.();
    }
  }

  stop(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }

  private report(): void {
    this.stop();
    this.told = this.total;
    this.tell(this.total);
  }
}
