import { unrefTimer } from '@goodvibes/contracts';
import { Pace } from '@goodvibes/sandbox';
import { WaitingOnDisk } from './disk-spill-queue.ts';

/** A client on a fast line has all of it before that. */
const STAYS_IN_MEMORY_MS = 5_000;
const PIECE_CHARS = 64 * 1024;

const isFirstOfTwo = (code: number): boolean => code >= 0xd800 && code <= 0xdbff;

function* piecesOf(text: string): Generator<string> {
  for (let at = 0; at < text.length;) {
    let end = Math.min(at + PIECE_CHARS, text.length);
    // On the disk half a character would be lost
    if (end < text.length && isFirstOfTwo(text.charCodeAt(end - 1))) end -= 1;
    yield text.slice(at, end);
    at = end;
  }
}

/**
 * A long answer on its way to a client. What the client hasn't read after a while goes to the disk piece by piece, beside
 * everything else, so that it isn't in memory for as long as a slow line takes.
 */
export class LongAnswer implements Iterable<string> {
  private source: Iterator<string> | undefined;
  private readonly disk: WaitingOnDisk;
  private onDisk = 0;
  /** The disk had no room for it. */
  private left: string | undefined;
  private readonly timer: ReturnType<typeof setTimeout>;

  constructor(answer: string | Iterable<string>, folder: string) {
    this.source = (typeof answer === 'string' ? piecesOf(answer) : answer)[Symbol.iterator]();
    this.disk = new WaitingOnDisk(folder);
    this.timer = setTimeout(() => { void this.putAside(); }, STAYS_IN_MEMORY_MS);
    unrefTimer(this.timer);
  }

  *[Symbol.iterator](): Generator<string> {
    try {
      for (;;) {
        const piece = this.next();
        if (piece === undefined) return;
        yield piece;
      }
    } finally {
      this.end();
    }
  }

  end(): void {
    clearTimeout(this.timer);
    this.source = undefined;
    this.left = undefined;
    this.onDisk = 0;
    this.disk.clear();
  }

  private next(): string | undefined {
    if (this.onDisk > 0) {
      this.onDisk -= 1;
      return this.disk.next();
    }
    const { left } = this;
    this.left = undefined;
    return left ?? this.fromSource();
  }

  private fromSource(): string | undefined {
    const next = this.source?.next();
    if (next && !next.done) return next.value;
    this.source = undefined;
    return undefined;
  }

  private async putAside(): Promise<void> {
    const work = new Pace();
    for (let piece = this.fromSource(); piece !== undefined; piece = this.fromSource()) {
      if (!this.disk.add(piece)) {
        this.left = piece;
        return;
      }
      this.onDisk += 1;
      if (work.isDue()) await work.rest();
    }
  }
}
