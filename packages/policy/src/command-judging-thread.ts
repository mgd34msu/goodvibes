/** What takes long about a command goes to a thread while it is judged, as everything else would stand still for it. */
import { Pace } from '@goodvibes/sandbox';
import { OwnThread, type Answers, type Questions } from './never-run-thread.ts';
import { LongWalk, noteWalk, type FinishedWalk } from './shell-ast/command-walk.ts';
import { isStillOnDisk } from './shell-ast/disk-lookups.ts';
import { Memory, remembering } from './shell-ast/judgment-cache.ts';

/** It was stopped before it was judged to its end. */
export class WasStopped extends Error {}

/** One can take a megabyte. */
const MOST_KEPT = 20;

/** What long commands and scripts came to, for when they come again. The one that came last stands at the end. */
export class Kept<T> {
  private readonly all = new Map<string, T>();

  get(key: string): T | undefined {
    return this.all.get(key);
  }

  set(key: string, value: T): void {
    this.all.delete(key);
    this.all.set(key, value);
    if (this.all.size > MOST_KEPT) this.all.delete(this.all.keys().next().value ?? '');
  }
}

const walks = new Kept<FinishedWalk>();

/** One command while it is judged. `end` has to follow, whatever comes of it. */
export class Aside {
  private readonly memory = new Memory();
  private readonly pace = new Pace();
  private thread: OwnThread | undefined;

  constructor(private readonly stop: AbortSignal | undefined) {}

  /** Whether something of it took long already. */
  get isLong(): boolean {
    return this.thread !== undefined;
  }

  /**
   * Does `work` with what is known of the command by now. When that comes to a walk that takes long, the thread makes that walk, and
   * `work` begins again. So `work` may change nothing before its first pause, and what comes after that has to go through here again.
   */
  async run<T>(work: () => T | Promise<T>): Promise<T> {
    for (;;) {
      await this.pause();
      try {
        return await this.hurry(work);
      } catch (err) {
        if (!(err instanceof LongWalk)) throw err;
        await this.walk(err);
      }
    }
  }

  /** Lets everything else go on when the work took some time already. */
  async pause(): Promise<void> {
    if (this.pace.isDue()) await this.pace.rest();
  }

  /** The same without beginning again: `LongWalk` comes out of it instead. */
  hurry<T>(work: () => T): T {
    this.memory.isInHaste = true;
    return remembering(work, this.memory);
  }

  /** For what only begins once and may wait for long. */
  unhurried<T>(work: () => T): T {
    this.end();
    this.memory.isInHaste = false;
    return remembering(work, this.memory);
  }

  /** Has the thread do it. */
  async ask<K extends keyof Questions>(kind: K, about: Questions[K]): Promise<Answers[K]> {
    if (this.stop?.aborted) throw new WasStopped();
    this.thread ??= new OwnThread(this.stop);
    const answer = await this.thread.ask(kind, about);
    if (answer === undefined) throw new WasStopped();
    return answer;
  }

  end(): void {
    this.thread?.end();
    this.thread = undefined;
  }

  private async walk(long: LongWalk): Promise<void> {
    const { knownFolders, ...options } = long.options;
    const about = { command: long.command, options, folders: knownFolders && ([knownFolders()] as const) };
    const key = JSON.stringify([about, process.env['HOME']]);
    const before = walks.get(key);
    const finished = before && isStillOnDisk(before.onDisk) ? before : await this.ask('walk', about);
    walks.set(key, finished);
    remembering(() => noteWalk(long, finished.walk), this.memory);
  }
}
