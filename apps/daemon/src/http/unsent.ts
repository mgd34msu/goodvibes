/**
 * How much of an answer is still on its way. Bun takes over whatever a stream gives it, keeps it until the reader takes it,
 * and tells nobody how much that is. So a long answer is given to it in portions, the next when the last has mostly arrived.
 */
import { unrefTimer } from '@goodvibes/contracts';
import { GONE_AFTER_MS } from '@goodvibes/kernel';
import { unsentTo } from '@goodvibes/sandbox';
import type { HttpRequestContext } from './loopback-uid.ts';

type Connection = Pick<HttpRequestContext, 'remoteAddress' | 'remotePort'>;

/** What may be on its way at most, and can't be taken back when the reader loses its rights. */
const PORTION_BYTES = 65_536;
/** The same for a file, which nobody takes back: a fast connection has more under way at any time. */
const FILE_PORTION_BYTES = 8 * 1024 * 1024;
/** When to look again, at first and at most. */
const LOOK_AGAIN_MS = 1;
const LOOK_AGAIN_MAX_MS = 500;

const pause = (ms: number): Promise<void> => new Promise((resolve) => { unrefTimer(setTimeout(resolve, ms)); });

export class AnswerPortions {
  private givenBytes = 0;
  private isLooking = false;
  private isOver = false;
  /** Only looked for once an answer is long. */
  private unsent: (() => number | undefined) | undefined;

  /**
   * `goOn` is called when there is room again, and `gone` when nothing at all of what is on its way has been read for so
   * long that the reader must be gone.
   */
  constructor(
    private readonly connection: Connection,
    private readonly goOn: () => void,
    private readonly portionBytes = PORTION_BYTES,
    private readonly gone?: () => void,
  ) {}

  hasRoom(): boolean {
    return this.givenBytes < this.portionBytes;
  }

  give(bytes: number): void {
    const { remoteAddress, remotePort } = this.connection;
    // Without a port it is read by a part of GoodVibes itself, which takes one piece after the other.
    if (remotePort === undefined) return;
    this.givenBytes += bytes;
    // In time, so that a fast reader never has to wait.
    if (this.isLooking || this.givenBytes < this.portionBytes / 2) return;
    this.unsent ??= unsentTo(remoteAddress, remotePort);
    void this.untilRead(this.unsent);
  }

  end(): void {
    this.isOver = true;
  }

  private async untilRead(unsent: () => number | undefined): Promise<void> {
    this.isLooking = true;
    let most = 0;
    let left = 0;
    let lastReadMs = performance.now();
    // The system is given more as soon as it has room. Half empty, nothing waits in front of it.
    const isMostlyRead = (): boolean => {
      const bytes = unsent() ?? 0;
      if (bytes !== left) lastReadMs = performance.now();
      left = bytes;
      most = Math.max(most, bytes);
      return bytes <= most / 2;
    };
    // What was given last is with the system only after this.
    await pause(0);
    for (let ms = LOOK_AGAIN_MS; !this.isOver && !isMostlyRead(); ms = Math.min(2 * ms, LOOK_AGAIN_MAX_MS)) {
      if (this.gone && performance.now() - lastReadMs > GONE_AFTER_MS) {
        this.isOver = true;
        this.gone();
        break;
      }
      await pause(ms);
      // Then Bun may still have some, which it hands over now.
      if (isMostlyRead()) await pause(0);
    }
    this.isLooking = false;
    this.givenBytes = 0;
    if (!this.isOver) this.goOn();
  }
}

/** More often than the shortest limit of an idle connection strikes, also when Bun counts it a few seconds too short. */
const LOOK_AT_ANSWER_MS = 3_000;

interface AnswerOnItsWay {
  readonly notIdle: (seconds?: number) => void;
  unsent?: () => number | undefined;
  left?: number;
  lastReadMs: number;
}

/** The last one of each connection, by the address it leads to. However many requests come over it, it is looked at once. */
const answers = new Map<string, AnswerOnItsWay>();

/**
 * A connection whose answer is still being read is not idle, however slowly that goes. Bun starts its limit only when the
 * system takes more from it, which on a slow line happens once in minutes. `notIdle` starts it anew.
 */
export function keptWhileRead({ remoteAddress, remotePort }: Connection, notIdle: (seconds?: number) => void): void {
  if (remotePort === undefined) return;
  const connection = `${remoteAddress} ${remotePort}`;
  const isLookedAt = answers.has(connection);
  answers.set(connection, { notIdle, lastReadMs: performance.now() });
  if (isLookedAt) return;
  const isBeingRead = (answer: AnswerOnItsWay): boolean => {
    answer.unsent ??= unsentTo(remoteAddress, remotePort);
    const { left } = answer;
    const bytes = answer.unsent();
    if (bytes === undefined) {
      // Not every system says it. There the limit is as long as others get that take nothing at all.
      answer.notIdle(GONE_AFTER_MS / 1_000);
      return false;
    }
    // Nothing is left once it is all read, or for a moment when Bun has been busy and hands over the rest only now
    if (bytes === 0 && left === 0) return false;
    if (bytes !== left) answer.lastReadMs = performance.now();
    answer.left = bytes;
    if (performance.now() - answer.lastReadMs > GONE_AFTER_MS) return false;
    answer.notIdle();
    return true;
  };
  const lookLater = (): void => {
    unrefTimer(setTimeout(() => {
      const answer = answers.get(connection);
      if (answer && isBeingRead(answer)) lookLater();
      else answers.delete(connection);
    }, LOOK_AT_ANSWER_MS));
  };
  lookLater();
}

/** A large answer, made no faster than the client reads it. */
export function heldForSlowClient(answer: Response, connection: Connection): Response {
  if (!answer.body) return answer;
  const reader = answer.body.getReader();
  let goOn = (): void => {};
  const portions = new AnswerPortions(connection, () => goOn(), FILE_PORTION_BYTES);
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        if (!portions.hasRoom()) await new Promise<void>((resolve) => { goOn = resolve; });
        const { done, value } = await reader.read();
        if (done) return controller.close();
        portions.give(value.byteLength);
        controller.enqueue(value);
      } catch (err) {
        controller.error(err);
      }
    },
    async cancel(reason) {
      portions.end();
      goOn();
      await reader.cancel(reason);
    },
  }, { highWaterMark: 0 });
  return new Response(body, answer);
}
