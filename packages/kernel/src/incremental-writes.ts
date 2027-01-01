import type { Database } from 'bun:sqlite';
import { rest, STEP_MS, unrefTimer } from '@goodvibes/sandbox';

/** So many pages in its log SQLite moves to the database by itself, in the middle of a commit. */
const SQLITE_CHECKPOINT_PAGES = 1000;
/** About as many are written in so many steps. While the disk takes more at once, other writes would wait for long. */
const STEPS_TO_SYNC = 16;
/** The first commit after the log was emptied waits for the disk itself, so that is done less often. */
const STEPS_TO_CHECKPOINT = 64;
/** With no more than this many steps in the log, the next commit of anything else does not reach SQLite's number. */
const STEPS_LEFT_IN_LOG = 2;
/** Small writes that came to so many pages count as a step. */
const PAGES_OF_A_STEP = Math.floor(SQLITE_CHECKPOINT_PAGES / (STEPS_LEFT_IN_LOG + 1));
const PAGE_BYTES = 4096;
/** Besides its content, a small write changes the table, the index and what they hang on. */
const PAGES_OF_A_WRITE = 4;
/** An agent hands over one conversation after the other. The log is emptied for all of them, not after each. */
const LAST_JOB_MS = 2_000;

/** Waits for the disk in another thread. */
interface LogKeeper {
  /** Has the disk write what is in SQLite's log. */
  syncLog(): Promise<void>;
  /** Moves what is in the log to the database, and so empties it. */
  checkpoint(): Promise<void>;
}

/**
 * Writes so many rows that one transaction would hold up all other conversations. Each step is a short
 * transaction of its own, and one job goes after the other. What is written as soon as a job is done, like
 * the session its messages belong to, comes before the next job and before the log is emptied.
 */
export class StepwiseWrites {
  private last: Promise<void> = Promise.resolve();
  private jobs = 0;
  private stepsInLog = 0;
  /** What small writes have brought into the log since the last step. */
  private smallPagesInLog = 0;
  /** SQLite does not empty its log by itself. */
  private isLogHeld = false;
  private ending: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly db: Database,
    private readonly isClosed: () => boolean,
    /** Missing where there is no such log. */
    private readonly log: LogKeeper | null,
  ) {}

  /** `writes` does one small piece each time it is asked. When it throws, the earlier steps stay written. */
  async run(writes: Iterator<void>): Promise<void> {
    await this.enqueue(() => this.steps(writes));
  }

  /** The same for what nobody waits for: a job that comes later goes on before the rest of it. */
  async runBehind(writes: Iterator<void>): Promise<void> {
    while (!await this.enqueue(() => this.steps(writes, () => this.jobs > 1)));
  }

  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    clearTimeout(this.ending);
    this.ending = undefined;
    this.jobs += 1;
    const job = this.last.then(work);
    this.last = job.catch(() => {}).then(() => {
      this.jobs -= 1;
      this.endLater();
    });
    return job;
  }

  /** One write that is large by itself. SQLite would empty its log at the end of it, and all would wait for the disk. */
  runLarge(write: () => void): void {
    this.holdLog();
    this.stepsInLog = STEPS_TO_CHECKPOINT;
    try {
      write();
    } finally {
      this.endLater();
    }
  }

  /** One of many small writes that come one after the other, of about so many `bytes`. The log is not emptied in the middle of them. */
  runSmall<T>(bytes: number, write: () => T): T {
    this.holdLog();
    this.smallPagesInLog += PAGES_OF_A_WRITE + Math.ceil(bytes / PAGE_BYTES);
    if (this.smallPagesInLog >= PAGES_OF_A_STEP) {
      this.smallPagesInLog = 0;
      this.stepsInLog += 1;
    }
    try {
      return write();
    } finally {
      this.endLater();
    }
  }

  private holdLog(): void {
    if (!this.log || this.isLogHeld) return;
    this.db.exec('PRAGMA wal_autocheckpoint = 0;');
    this.isLogHeld = true;
  }

  /** While one large write follows the other, the log is emptied every so often all the same. */
  private endLater(): void {
    if (this.jobs > 0 || !this.log || this.ending) return;
    this.ending = setTimeout(() => {
      this.ending = undefined;
      this.last = this.last.then(() => this.end());
    }, LAST_JOB_MS);
    unrefTimer(this.ending);
  }

  /** Says whether all of it is written. With `isEnough` it may stop after a step. */
  private async steps(writes: Iterator<void>, isEnough: () => boolean = () => false): Promise<boolean> {
    if (!this.isClosed()) this.holdLog();
    for (;;) {
      await rest();
      if (this.stepsInLog >= STEPS_TO_CHECKPOINT) await this.emptyLog();
      // When it fails, the disk writes all of it when the log is emptied.
      else if (this.stepsInLog > 0 && this.stepsInLog % STEPS_TO_SYNC === 0) await this.log?.syncLog().catch(() => {});
      if (this.isClosed()) throw new Error('GoodVibes is stopping.');
      const until = performance.now() + STEP_MS;
      const isDone = this.db.transaction(() => {
        for (;;) {
          if (writes.next().done) return true;
          if (performance.now() >= until) return false;
        }
      })();
      this.stepsInLog += 1;
      if (isDone || isEnough()) return isDone;
    }
  }

  private async end(): Promise<void> {
    if (this.isClosed()) return;
    if (this.stepsInLog > STEPS_LEFT_IN_LOG) await this.emptyLog();
    // What was written meanwhile has its own time.
    if (this.isClosed() || this.ending) return;
    this.db.exec(`PRAGMA wal_autocheckpoint = ${SQLITE_CHECKPOINT_PAGES};`);
    this.isLogHeld = false;
  }

  private async emptyLog(): Promise<void> {
    this.stepsInLog = 0;
    this.smallPagesInLog = 0;
    // When it fails, SQLite does it with one of the next commits.
    await this.log?.checkpoint().catch(() => {});
  }
}
