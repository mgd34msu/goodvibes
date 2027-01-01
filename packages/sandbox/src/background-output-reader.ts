/**
 * What a command leaves running, such as a server, has the same outputs as the command and can keep them open for days after its
 * end. Nobody waits for that: the result has what was written until then, and what is written later is read on.
 */
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { LongOutput, type OutputPlace } from './large-output.ts';
import type { MarkBehind } from './output-pipes.ts';

type Take = (piece: Uint8Array) => Promise<void> | void;
/** Hands on what still comes, until the end. Somebody has to: a program is ended when it writes into a pipe that nobody reads. */
export type RestOfStream = (take: Take) => Promise<void>;

/**
 * Much of what is still there when a command ends is about to end as well, such as `tee` in `> >(tee log)`. What it says within
 * this time is in the result. Nothing depends on it being enough: the rest is read on.
 */
const LAST_WORDS_MS = 250;
/** No program can have more waiting in a pipe, unless the system was set up for it. */
const MOST_IN_PIPE_BYTES = 1024 * 1024;
/** What waits in a socket is handed over with the next turn. The others are for good measure. */
const TURNS = 3;

type Read = Promise<{ readonly value?: Uint8Array | undefined }>;

/** Follows the reads of one output, and tells which of them have nothing more from the command. */
export class ReadsAfterEnd {
  /** Stands in the output behind all that the command has written, once it is known that something else goes on. */
  mark: Buffer | undefined;
  private isLate = false;
  private isDone = false;
  /** Everything ends, or comes to the mark. */
  private isCertain = false;
  private bytes = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private wake: (() => void) | undefined;

  /** `ended` settles when the command has ended by itself, and never when it is stopped: then all it has started ends too. */
  constructor(ended: Promise<unknown>, private readonly markBehind: MarkBehind | undefined) {
    void ended.then(() => {
      if (this.isDone) return;
      this.timer = setTimeout(() => {
        this.isLate = true;
        this.setMark();
        this.wake?.();
      }, LAST_WORDS_MS);
    });
  }

  private setMark(): void {
    const mark = Buffer.from(randomUUID());
    const place = this.markBehind?.(mark);
    if (place === 'marked') this.mark = mark;
    this.isCertain = place === 'marked' || place === 'ends';
  }

  /** Waits for a read. False when the command has ended and all that it has written was read before. */
  async isOfCommand(next: Read): Promise<boolean> {
    // There was no room for it before.
    if (this.isLate && !this.isCertain) this.setMark();
    let hasCome = false;
    const come = new Promise<void>((resolve) => {
      this.wake = resolve;
      next.then(({ value }) => {
        hasCome = true;
        if (this.isLate) this.bytes += value?.byteLength ?? 0;
        resolve();
      }, () => {
        hasCome = true;
        resolve();
      });
    });
    if (!this.isLate) await come;
    else if (!this.isCertain && this.bytes > MOST_IN_PIPE_BYTES) return false;
    if (this.isCertain) {
      await next.catch(() => {});
      return true;
    }
    for (let turn = 0; !hasCome && turn < TURNS; turn += 1) await new Promise<void>((resolve) => { setImmediate(resolve); });
    return hasCome;
  }

  /** When nothing more is read here. */
  stop(): void {
    this.isDone = true;
    clearTimeout(this.timer);
  }
}

/**
 * Reads on, for as long as what was left running goes on. What it writes goes into a file in `place`, if there is one.
 * Returns what to say about it.
 */
export async function readOn(rests: readonly RestOfStream[], place: OutputPlace | undefined): Promise<string> {
  const output = place && new LongOutput(0, place);
  const name = await output?.begin();
  const take: Take = !output || name === undefined
    ? () => {}
    // It can be deleted meanwhile, also with the chat it belongs to.
    : (piece) => (existsSync(join(place.folder, name)) ? output.add(piece) : output.finish());
  void Promise.all(rests.map((rest) => rest(take))).then(() => output?.finish());
  return `Something it has started still runs. ${place && name !== undefined ? `What that writes from now on goes into ${join(place.shownAs, name)}.` : 'What that writes from now on is not kept.'}`;
}
