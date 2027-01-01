/** What GoodVibes does by itself while nobody waits for it: jobs that come again and again, and what is left to be stored. */
import { unrefTimer } from '@goodvibes/contracts';
import { canBeStoredLater } from './free-space.ts';

/** When something is tried again that failed because of this computer, such as a full disk, and has no next time of its own. */
export const NEXT_TRY_MS = 10_000;

/** Says in the log that something fails and is tried again: once, until it has gone well again. */
export class RepeatedTrouble {
  private hasFailed = false;

  constructor(private readonly what: string) {}

  failed(err: unknown): void {
    if (!this.hasFailed) console.error(`[goodvibes] ${this.what} did not work, and is tried again:`, err);
    this.hasFailed = true;
  }

  wentWell(): void {
    this.hasFailed = false;
  }
}

/** A job that comes again. When it fails, as all of them do on a full disk, it is due again at its next time. Gives back whether it went well. */
export function regularJob<Args extends readonly unknown[]>(what: string, work: (...args: Args) => void): (...args: Args) => boolean {
  const trouble = new RepeatedTrouble(what);
  return (...args) => {
    try {
      work(...args);
    } catch (err) {
      trouble.failed(err);
      return false;
    }
    trouble.wentWell();
    return true;
  };
}

/** What can be stored later too: one after the other, at once or as soon as something can be stored again. */
export class StoreWhenPossible {
  private readonly left: Array<() => void> = [];
  private readonly storeLeft: () => boolean;
  private timer: ReturnType<typeof setTimeout> | undefined;

  /** What is left when `isEnding` holds is given up. */
  constructor(what: string, private readonly isEnding: () => boolean) {
    this.storeLeft = regularJob(what, () => {
      for (let store = this.left.shift(); store; store = this.left.shift()) {
        try {
          store();
        } catch (err) {
          if (canBeStoredLater(err)) {
            this.left.unshift(store);
            throw err;
          }
          // Once more would not help, and the others go on.
          void Promise.reject(err);
        }
      }
    });
  }

  keep(store: () => void): void {
    if (this.isEnding()) return;
    this.left.push(store);
    this.storeAll();
  }

  /** Gives back whether nothing is left. */
  storeAll(): boolean {
    clearTimeout(this.timer);
    if (this.isEnding() || this.storeLeft()) return true;
    this.timer = setTimeout(() => this.storeAll(), NEXT_TRY_MS);
    unrefTimer(this.timer);
    return false;
  }
}
