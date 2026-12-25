import type { Database } from 'bun:sqlite';
import { rest, STEP_MS } from '@goodvibes/sandbox';

/** So many pages in its log SQLite moves to the database by itself, in the middle of a commit. */
const SQLITE_CHECKPOINT_PAGES = 1000;
/** About as many are written in so many steps. */
const STEPS_TO_CHECKPOINT = 16;
/** With no more than this many steps in the log, the next commit of anything else does not reach that number. */
const STEPS_LEFT_IN_LOG = 2;

/**
 * Writes so many rows that one transaction would hold up all other conversations. Each step is a short
 * transaction of its own, and one job goes after the other.
 */
export class StepwiseWrites {
  private last: Promise<void> = Promise.resolve();
  private stepsInLog = 0;

  constructor(
    private readonly db: Database,
    private readonly isClosed: () => boolean,
    /**
     * Moves what is in the log to the database, in another thread: that waits for the disk. Missing where
     * there is no such log.
     */
    private readonly checkpoint: (() => Promise<void>) | undefined,
  ) {}

  /** `writes` does one small piece each time it is asked. When it throws, the earlier steps stay written. */
  run(writes: Iterator<void>): Promise<void> {
    const job = this.last.then(() => this.steps(writes));
    this.last = job.catch(() => {});
    return job;
  }

  private async steps(writes: Iterator<void>): Promise<void> {
    if (this.checkpoint && !this.isClosed()) this.db.exec('PRAGMA wal_autocheckpoint = 0;');
    try {
      for (let isDone = false; !isDone;) {
        await rest();
        if (this.isClosed()) throw new Error('GoodVibes is stopping.');
        const until = performance.now() + STEP_MS;
        this.db.transaction(() => {
          do isDone = writes.next().done === true; while (!isDone && performance.now() < until);
        })();
        this.stepsInLog += 1;
        if (this.stepsInLog >= STEPS_TO_CHECKPOINT) await this.emptyLog();
      }
      if (this.stepsInLog > STEPS_LEFT_IN_LOG) await this.emptyLog();
    } finally {
      if (this.checkpoint && !this.isClosed()) this.db.exec(`PRAGMA wal_autocheckpoint = ${SQLITE_CHECKPOINT_PAGES};`);
    }
  }

  private async emptyLog(): Promise<void> {
    this.stepsInLog = 0;
    // When it fails, SQLite does it with one of the next commits.
    await this.checkpoint?.().catch(() => {});
  }
}
