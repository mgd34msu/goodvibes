/**
 * Codex lets only one program write in a thread. GoodVibes has it for as long as something happens in it here, and lets go
 * of it in between, so that the user can go on with the conversation in Codex itself while this Codex still runs.
 *
 * Codex closes such a thread a minute later, or when the user's own settings of Codex say. A message that comes before that
 * finds it as it was. After it Codex has to connect to the model anew and send it the whole conversation again, not only
 * what is new: closing at once would cost every message that.
 */
import { CodexRefusalError } from './app-server.ts';
import { list, record } from './fields.ts';

/** While it closes a thread, for some milliseconds, Codex does not open it again. */
const IS_CLOSING = /is closing/i;

const SESSION_EVENTS: ReadonlySet<unknown> = new Set(['sessionStart', 'sessionEnd']);

/** Whether the user has hooks for the beginning or the end of a session, which run each time a thread is opened or closed. */
export function hasSessionHooks(hooksList: unknown): boolean {
  return list(record(hooksList)?.['data'])
    .flatMap((folder) => list(record(folder)?.['hooks']))
    .map(record)
    .some((hook) => hook?.['enabled'] !== false && SESSION_EVENTS.has(hook?.['eventName']));
}

export class CodexThreadHold {
  private isHeld = true;
  private closed = Promise.withResolvers<void>();
  /** One step at a time: a message can come while the thread is being let go of. */
  private last: Promise<void> = Promise.resolve();

  constructor(
    private readonly release: () => Promise<void>,
    private readonly reopen: () => Promise<void>,
  ) {}

  get isLetGo(): boolean {
    return !this.isHeld;
  }

  /** Codex has closed the thread, or has ended itself. */
  noteClosed(): void {
    this.closed.resolve();
  }

  /** Resolves when messages can go to the thread. */
  take(): Promise<void> {
    return this.next(async () => {
      while (!this.isHeld) {
        try {
          await this.reopen();
          this.isHeld = true;
        } catch (err) {
          if (!(err instanceof CodexRefusalError && IS_CLOSING.test(err.message))) throw err;
          await this.closed.promise;
        }
      }
    });
  }

  /** `isFree` is asked when it is this step's turn. */
  letGo(isFree: () => Promise<boolean>): void {
    this.next(async () => {
      if (!this.isHeld || !(await isFree())) return;
      this.closed = Promise.withResolvers();
      await this.release();
      this.isHeld = false;
    }).catch(() => {
      // A Codex that does not know the request keeps the thread, and so does GoodVibes.
    });
  }

  private next(step: () => Promise<void>): Promise<void> {
    const done = this.last.then(step);
    this.last = done.catch(() => {});
    return done;
  }
}
