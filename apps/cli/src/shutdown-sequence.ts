import { endProgram } from '@goodvibes/sandbox/program-end';
import { JUST_SHOWN_MS } from './tui/keypress-guard.ts';
import { isCopying, stopCopying } from './tui/selection-clipboard.ts';

const COPYING = 'What you copied is still being put on the clipboard. Ctrl+C stops that.';
const WAITING = 'GoodVibes is still closing. Ctrl+C stops waiting.';
const CLOSING = 'GoodVibes is still closing. Ctrl+C ends it at once.';

/**
 * From the key or signal that closes a chat until the program ends. Ctrl+C is often pressed twice, and the second one cuts
 * off nothing of what is still to be written and put back. Pressed later, it ends what is waited for, and the rest is
 * done in order all the same.
 */
export class Closing {
  /** When it began, or when Ctrl+C last did something. */
  private since: number | undefined;
  private timer: ReturnType<typeof setInterval> | undefined;
  /** What was written, and when. */
  private readonly said = new Map<string, number>();
  /** The terminal has shown `^C`, and nothing has ended that line. */
  private isLineOpen = false;
  private isStopped = false;
  private readonly stopper = Promise.withResolvers<void>();
  /** Resolves when nobody wants to wait any longer. */
  readonly stopped = this.stopper.promise;

  constructor(private readonly write: (text: string) => void) {}

  get hasBegun(): boolean {
    return this.since !== undefined;
  }

  begin(): void {
    if (this.hasBegun) return;
    this.count();
    process.on('SIGINT', this.onSignal);
    process.on('SIGTERM', this.onSignal);
  }

  end(): void {
    clearInterval(this.timer);
    process.off('SIGINT', this.onSignal);
    process.off('SIGTERM', this.onSignal);
    this.endLine();
  }

  /** Ends with `work`, or when nobody wants to wait for it any longer. */
  async waitFor(work: Promise<unknown>): Promise<void> {
    await Promise.race([work, this.stopped]);
  }

  /** Says something in the terminal, on a line of its own. */
  tell(text: string): void {
    this.isLineOpen = false;
    this.write(`\r${text}\n`);
  }

  private readonly onSignal = (signal: NodeJS.Signals): void => {
    const isKey = signal === 'SIGINT';
    this.isLineOpen ||= isKey;
    if (!this.isAgo(this.since)) return;
    const isForCopy = isKey && isCopying();
    if (isForCopy) {
      this.say(COPYING);
      // Nobody stops what they had no time to read about.
      if (!this.isAgo(this.said.get(COPYING))) return;
    }
    stopCopying();
    this.endLine();
    if (!isForCopy) {
      if (this.isStopped) endProgram(130);
      this.isStopped = true;
      this.stopper.resolve();
    }
    this.count();
  };

  /** From now on it is waited, and what takes long is said. */
  private count(): void {
    this.since = Date.now();
    clearInterval(this.timer);
    this.timer = setInterval(() => {
      this.say(isCopying() ? COPYING : this.isStopped ? CLOSING : WAITING);
    }, JUST_SHOWN_MS);
  }

  private isAgo(time: number | undefined): boolean {
    return time !== undefined && Date.now() - time >= JUST_SHOWN_MS;
  }

  private say(text: string): void {
    if (this.said.has(text)) return;
    this.said.set(text, Date.now());
    this.tell(text);
  }

  private endLine(): void {
    if (this.isLineOpen) this.write('\n');
    this.isLineOpen = false;
  }
}
