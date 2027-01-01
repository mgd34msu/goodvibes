/**
 * Writes the small files of the app beside the window. On a busy disk each step of that takes a tenth of a second or more,
 * and in the window's own time nothing would move for that long.
 */
import { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { constants, copyFileSync, linkSync, lstatSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { copyFile, link, mkdir, open, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { assertNotSymlinkOrDir, isPrivateStateDir, putAsideName, type PrivateJson } from './private-state-file.ts';

/** One thing done on the disk. */
export interface Step {
  readonly beside: () => Promise<unknown>;
  /** The same in the time of the app, when it is about to end. */
  readonly now: () => void;
  /** The same when `beside` has begun with it, and nobody can wait for that any more. */
  readonly overtake: () => void;
}

/** Several things done one after the other. What is written here between them runs in the time of the app. */
export type Steps<T = void> = Generator<Step, T, void>;

const PART_CHARS = 1024 * 1024;
const TRY_AGAIN_MS = 50;
/** Another window's turn takes milliseconds. One that was stopped in the middle of it doesn't hold this one up for good. */
const TURN_WAIT_MS = 5_000;

const codeOf = (err: unknown): unknown => (err as { readonly code?: unknown }).code;

/** Makes a file once more, whatever there is of it, and whatever still makes it. */
function makeAnew(path: string, make: () => void): void {
  for (;;) {
    rmSync(path, { force: true });
    try {
      make();
      return;
    } catch (err) {
      if (codeOf(err) !== 'EEXIST') throw err;
    }
  }
}

async function writeInParts(path: string, text: string): Promise<void> {
  // Bun's `createWriteStream` leaves out what a full disk didn't take, without an error.
  const file = await open(path, 'wx', 0o600);
  try {
    for (let from = 0, to = 0; from < text.length; from = to) {
      to = from + PART_CHARS;
      // A character of two halves stays whole.
      if (/[\ud800-\udbff]/.test(text.charAt(to - 1))) to += 1;
      await file.appendFile(text.slice(from, to));
    }
  } finally {
    await file.close();
  }
}

/** Writes a file that isn't there yet. */
function writeNew(path: string, text: string): Step {
  const now = (): void => writeFileSync(path, text, { mode: 0o600, flag: 'wx' });
  return { beside: () => writeInParts(path, text), now, overtake: () => makeAnew(path, now) };
}

export const giveName = (from: string, to: string): Step => ({
  beside: () => rename(from, to),
  now: () => renameSync(from, to),
  overtake: () => {
    try {
      renameSync(from, to);
    } catch (err) {
      // It has its name already.
      if (codeOf(err) !== 'ENOENT') throw err;
    }
  },
});

const isThere = (path: string): boolean => lstatSync(path, { throwIfNoEntry: false }) !== undefined;

/** Also a folder with all in it. */
export function* remove(path: string): Steps {
  if (!isThere(path)) return;
  yield {
    beside: () => rm(path, { recursive: true, force: true }),
    now: () => rmSync(path, { recursive: true, force: true }),
    overtake: () => {
      // It must not take away what is written there next.
      for (const until = performance.now() + TURN_WAIT_MS; isThere(path) && performance.now() < until;) Bun.sleepSync(1);
    },
  };
}

const pause = (ms: number): Step => ({
  beside: () => Bun.sleep(ms),
  now: () => Bun.sleepSync(ms),
  overtake: () => {},
});

const letOthers = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/** Has a file also at `to`, where it stays when the other name goes. */
export function* sameFileAt(from: string, to: string): Steps {
  yield* remove(to);
  const linkNow = (): void => linkSync(from, to);
  const mode = constants.COPYFILE_FICLONE | constants.COPYFILE_EXCL;
  const copyNow = (): void => copyFileSync(from, to, mode);
  try {
    yield { beside: () => link(from, to), now: linkNow, overtake: () => makeAnew(to, linkNow) };
  } catch {
    // Not every disk can give a file a second name.
    yield { beside: () => copyFile(from, to, mode), now: copyNow, overtake: () => makeAnew(to, copyNow) };
  }
}

/** Has a folder that only its owner can open. */
export function* privateFolder(path: string, label: string): Steps {
  if (isPrivateStateDir(path, label)) return;
  const now = (): void => void mkdirSync(path, { recursive: true, mode: 0o700 });
  yield { beside: () => mkdir(path, { recursive: true, mode: 0o700 }), now, overtake: now };
  isPrivateStateDir(path, label);
}

/** Writes a text under the name of an unfinished file in the same folder. Whoever has a use for it gives it its own name. */
export function* privateTextAside(path: string, text: string, label: string): Steps<string> {
  yield* privateFolder(dirname(path), label);
  const unfinished = `${path}.tmp.${process.pid}.${randomUUID()}`;
  try {
    yield writeNew(unfinished, text);
    return unfinished;
  } catch (err) {
    yield* remove(unfinished);
    throw err;
  }
}

/**
 * Writes a file that only its owner can read. Until all of it is there, the one before stays. `before` is what was read from
 * that one: when it can't be read, it is kept beside the new one.
 */
export function* privateFile(path: string, text: string, label: string, before: PrivateJson<unknown> = {}): Steps {
  assertNotSymlinkOrDir(path, label);
  const unfinished = yield* privateTextAside(path, text, label);
  try {
    if (before.problem !== undefined) yield giveName(path, putAsideName(path));
    yield giveName(unfinished, path);
  } catch (err) {
    yield* remove(unfinished);
    throw err;
  }
}

/**
 * Windows that write the same file of the data folder do it one after the other. The system ends the turn of one that is
 * ended by force.
 */
export function* inTurn<T>(dataDir: string, file: string, label: string, steps: () => Steps<T>): Steps<T> {
  const folder = join(dataDir, 'locks');
  const lock = join(folder, `${file}.sqlite`);
  let turn: Database | undefined;
  try {
    yield* privateFolder(folder, label);
    if (!isThere(lock)) {
      const options = { flag: 'a', mode: 0o600 } as const;
      const now = (): void => writeFileSync(lock, '', options);
      yield { beside: () => writeFile(lock, '', options), now, overtake: now };
    }
    for (const until = performance.now() + TURN_WAIT_MS; !turn; yield pause(TRY_AGAIN_MS)) {
      const next = new Database(lock);
      try {
        next.run('PRAGMA busy_timeout = 0');
        next.run('BEGIN EXCLUSIVE');
        turn = next;
        break;
      } catch (err) {
        next.close();
        if (codeOf(err) !== 'SQLITE_BUSY' || performance.now() > until) throw err;
      }
    }
  } catch {
    // Better out of turn than not at all.
  }
  try {
    return yield* steps();
  } finally {
    turn?.close();
  }
}

export const NOTHING_TO_DO = function* (): Steps {};

interface Job {
  readonly key: string | undefined;
  steps: () => Steps<unknown>;
}

interface JobUnderWay {
  readonly steps: Steps<unknown>;
  step?: Step;
}

/**
 * Does what is ordered in the order in which it was ordered, so that after the end of the app, however it came, the disk
 * holds what was right at some moment shortly before.
 */
export class FilesBeside {
  private readonly waiting: Job[] = [];
  private current: JobUnderWay | undefined;
  private last: Promise<void> = Promise.resolve();

  /** What fails is left out. An order with the same `key` as the one right before it, which has not begun, takes its place. */
  order(steps: () => Steps<unknown>, key?: string): void {
    const before = this.waiting.at(-1);
    if (key !== undefined && before?.key === key) {
      before.steps = steps;
      return;
    }
    const job: Job = { key, steps };
    this.waiting.push(job);
    this.last = this.last.then(() => this.doBeside(job));
  }

  /** Ends when all has been done that was ordered until now. */
  soFar(): Promise<void> {
    return this.last;
  }

  /** Does all that is left at once, also what is under way. For the last moment of the app, and before it is stopped. */
  finish(): void {
    const { current } = this;
    this.current = undefined;
    if (current) finishSteps(current.steps, current.step);
    for (const job of this.waiting.splice(0)) finishSteps(job.steps());
  }

  private async doBeside(job: Job): Promise<void> {
    // The window shows first what was typed.
    await letOthers();
    if (this.waiting[0] !== job) return;
    this.waiting.shift();
    const steps = job.steps();
    const current: JobUnderWay = { steps };
    this.current = current;
    try {
      let result = steps.next();
      while (!result.done) {
        current.step = result.value;
        try {
          await result.value.beside();
        } catch (err) {
          result = steps.throw(err);
          continue;
        }
        result = steps.next();
      }
    } catch {
      // Whoever ordered it knows what is on the disk, and orders it again with the next change.
    }
    if (this.current === current) this.current = undefined;
  }
}

function finishSteps(steps: Steps<unknown>, begun?: Step): void {
  try {
    let result: IteratorResult<Step, unknown> = begun ? { done: false, value: { ...begun, now: begun.overtake } } : steps.next();
    while (!result.done) {
      try {
        result.value.now();
      } catch (err) {
        result = steps.throw(err);
        continue;
      }
      result = steps.next();
    }
  } catch {
    // The rest of it can't be done.
  }
}
