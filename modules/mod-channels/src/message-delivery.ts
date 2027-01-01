/** Sends a text of any length to a channel, in as many messages as its service needs, and each of them once. */
import { createHash, randomUUID } from 'node:crypto';
import { firstPart, unrefTimer } from '@goodvibes/contracts';
import { noAnswerOf, type Refusal } from './channel-errors.ts';

/** How it went with one message. It was taken when neither `refusal` nor `noAnswer` is there. */
export interface Sent {
  readonly refusal?: Refusal | undefined;
  /** Why no answer came. */
  readonly noAnswer?: string | undefined;
  /** Without an answer: it was on its way, so it may have arrived. */
  readonly isEndUnknown?: boolean | undefined;
  /** What of it the service has not taken, where it takes a message line by line. */
  readonly left?: string | undefined;
}

/** How a service gets its messages. */
export interface Route {
  /** As the user knows it. */
  readonly service: string;
  /** What one message holds, counted by `sizeOf`. Without it every text goes out whole. */
  readonly limit?: number | undefined;
  readonly sizeOf?: ((text: string) => number) | undefined;
  /** Before a message is sent, and before `onMessage`: keeps what `isThere` needs to find it, and gives that for another machine. */
  goesOut?(id: string): string;
  /**
   * The same message has the same `id` each time. Throws when no answer came. After `stop` none is waited for any more.
   * `end` says that GoodVibes ends, which only a service that takes a message line by line has to look at.
   */
  send(message: string, id: string, stop: AbortSignal | undefined, end: AbortSignal): Promise<Sent>;
  /**
   * Whether the service has a message that was sent at `since` or later; undefined when it doesn't tell. Throws when it
   * could not be asked, and is asked again then. `foundBy` is what `goesOut` gave on another machine that sent it.
   */
  isThere?(message: string, id: string, since: number, foundBy: string | undefined): Promise<boolean | undefined>;
  /** So long the service makes no second message when one with the same `id` comes again. */
  readonly onceForMs?: number | undefined;
}

export interface Delivery {
  readonly delivered: boolean;
  /** Why not, or not all of it. */
  readonly error?: string | undefined;
  /** What did not arrive. */
  readonly rest?: string | undefined;
  /** Since when the beginning of `rest` may have arrived; without it, it surely has not. */
  readonly triedAt?: number | undefined;
  /** What another machine finds that beginning by. */
  readonly foundBy?: string | undefined;
  /** The service answered, and did not take it. */
  readonly isRefused?: boolean | undefined;
  /** Nothing was wrong: it was stopped, or GoodVibes ended. */
  readonly isStopped?: boolean | undefined;
  readonly isCutShort?: boolean | undefined;
  /** Something else than the service was at fault. */
  readonly isFault?: boolean | undefined;
}

export interface DeliveryOptions {
  /** The same each time what is left of this text is sent again. */
  readonly onceId?: string | undefined;
  /** Since when the beginning of the text may have arrived, from an earlier try. */
  readonly triedAt?: number | undefined;
  /** What it is found by when that try was on another machine, as `onMessage` was told it there. */
  readonly foundBy?: string | undefined;
  /** It is to be sent, also when nobody can tell whether it has arrived. */
  readonly mayRepeat?: boolean | undefined;
  /**
   * Before each message goes out: what is left from it on, since when it may have arrived, and what another machine finds
   * it by. It goes out once that has settled.
   */
  readonly onMessage?: ((rest: string, triedAt: number, foundBy: string | undefined) => void | Promise<void>) | undefined;
  readonly stop?: AbortSignal | undefined;
}

/** How long to wait before a message that did not get through goes out again. */
export const AGAIN_AFTER_MS: readonly number[] = [2_000, 8_000];
/** When a service takes no more for the moment and doesn't say until when. */
const FIRST_PAUSE_MS = 4_000;
/** When it wants to be left alone for longer, the user is told and the text is kept. */
export const LONGEST_PAUSE_MS = 5 * 60_000;
/** A service that finds a message of this size too long does not say what it means. */
const SMALLEST = 100;
/** When GoodVibes ends, an answer is still waited for so long. One that works gives it by then, and a silent one doesn't hold up the end. */
export const LAST_ANSWER_MS = 3_000;

const idOf = (onceId: string, rest: string): string => `gv${createHash('sha256').update(`${onceId}\0${rest}`).digest('hex').slice(0, 22)}`;

export function pause(ms: number, signals: readonly (AbortSignal | undefined)[]): Promise<void> {
  return new Promise((resolve) => {
    const end = (): void => {
      clearTimeout(timer);
      for (const signal of signals) signal?.removeEventListener('abort', end);
      resolve();
    };
    const timer = setTimeout(end, ms);
    unrefTimer(timer);
    for (const signal of signals) {
      if (signal?.aborted) return end();
      signal?.addEventListener('abort', end, { once: true });
    }
  });
}

const count = (chars: number): string => chars.toLocaleString('en-US');

/** `reason`, with how much of the text arrived and whether the last message of it may have. */
function whyNot(text: string, rest: string, message: string, reason: string, isEndUnknown: boolean): string {
  const sentence = /[.!?]$/.test(reason) ? reason : `${reason}.`;
  const some = (chars: number): string => `The first ${count(chars)} of ${count(text.length)} characters`;
  if (rest.length < text.length) return `${sentence} ${some(text.length - rest.length)} arrived${isEndUnknown ? ', and the message after them may have arrived' : ''}.`;
  if (!isEndUnknown) return reason;
  return `${sentence} ${message.length < rest.trimEnd().length ? some(message.length) : 'The message'} may have arrived.`;
}

/** Ends `afterMs` after `givenUp` was aborted, also when `answer` waits for something that can't be stopped. */
function atLast<T>(answer: Promise<T>, givenUp: AbortSignal, afterMs: number): Promise<T> {
  return new Promise((resolve, reject) => {
    let last: ReturnType<typeof setTimeout> | undefined;
    const onGivenUp = (): void => { last = setTimeout(() => reject(givenUp.reason), afterMs); };
    if (givenUp.aborted) onGivenUp();
    else givenUp.addEventListener('abort', onGivenUp, { once: true });
    void answer.then(resolve, reject).finally(() => {
      clearTimeout(last);
      givenUp.removeEventListener('abort', onGivenUp);
    });
  });
}

export async function deliver(route: Route, text: string, end: AbortSignal, options: DeliveryOptions = {}): Promise<Delivery> {
  const tooLate = new AbortController();
  let last: ReturnType<typeof setTimeout> | undefined;
  const onEnd = (): void => { last = setTimeout(() => tooLate.abort(), LAST_ANSWER_MS); };
  end.addEventListener('abort', onEnd, { once: true });
  try {
    return await deliverUntil(options.stop ? AbortSignal.any([options.stop, tooLate.signal]) : tooLate.signal, route, text, end, options);
  } finally {
    clearTimeout(last);
    end.removeEventListener('abort', onEnd);
  }
}

/** No answer is waited for any more once `givenUp` is aborted. */
async function deliverUntil(givenUp: AbortSignal, route: Route, text: string, end: AbortSignal, options: DeliveryOptions): Promise<Delivery> {
  const { onceId = randomUUID(), stop } = options;
  const sizeOf = route.sizeOf ?? (({ length }: string): number => length);
  let limit = route.limit ?? Number.POSITIVE_INFINITY;
  let mayRepeat = options.mayRepeat === true;
  let { triedAt, foundBy } = options;
  let reason = 'GoodVibes ended while it was being sent.';
  let rest = text;
  let [tries, pauses, paused] = [0, 0, 0];
  const goOnWith = (left: string): void => {
    rest = left;
    triedAt = undefined;
    foundBy = undefined;
    [tries, pauses, paused] = [0, 0, 0];
  };
  while (rest) {
    const [message, next] = firstPart(rest, limit, sizeOf);
    if (next && !message.trim()) {
      rest = next;
      continue;
    }
    const failed = (more: Partial<Delivery> = {}): Delivery =>
      ({ delivered: false, error: whyNot(text, rest, message, reason, triedAt !== undefined), rest, triedAt, foundBy, ...more });
    if (stop?.aborted) {
      reason = 'It was stopped.';
      return failed({ isStopped: true });
    }
    if (end.aborted) {
      reason = triedAt === undefined ? 'GoodVibes ended before it was sent.' : `GoodVibes ended before ${route.service} had answered.`;
      return failed({ isCutShort: true });
    }
    const id = idOf(onceId, rest);
    if (triedAt !== undefined) {
      const asked = route.isThere?.(message, id, triedAt, foundBy);
      let isThere: boolean | undefined;
      try {
        isThere = asked && await atLast(asked, givenUp, 0);
      } catch {
        const wait = AGAIN_AFTER_MS[tries];
        if (wait !== undefined && !stop?.aborted && !end.aborted) {
          tries += 1;
          await pause(wait, [stop, end]);
          continue;
        }
      }
      if (isThere) {
        goOnWith(next);
        continue;
      }
      if (isThere === false) triedAt = undefined;
      if (stop?.aborted || end.aborted) continue;
      if (triedAt !== undefined && !mayRepeat && Date.now() - triedAt >= (route.onceForMs ?? 0)) return failed();
      mayRepeat = false;
    }
    const begunAt = Date.now();
    foundBy = route.goesOut?.(id);
    const told = options.onMessage?.(rest, triedAt ?? begunAt, foundBy);
    if (told) {
      await told;
      if (stop?.aborted || end.aborted) continue;
    }
    let sent: Sent;
    try {
      // A stopped IRC connection still finds out within `LAST_ANSWER_MS` which lines have arrived.
      sent = await atLast(route.send(message, id, givenUp, end), givenUp, LAST_ANSWER_MS + 1_000);
    } catch (err) {
      const noAnswer = noAnswerOf(route.service, err);
      if (givenUp.aborted) {
        if (noAnswer?.isEndUnknown !== false) triedAt ??= begunAt;
        continue;
      }
      if (noAnswer) {
        sent = { noAnswer: noAnswer.text, isEndUnknown: noAnswer.isEndUnknown };
      } else {
        reason = err instanceof Error ? err.message : String(err);
        return failed({ isFault: true });
      }
    }
    const { refusal, noAnswer, left } = sent;
    if (!refusal && noAnswer === undefined) {
      goOnWith(next);
      continue;
    }
    if (left !== undefined && left !== message) goOnWith(left + next);
    reason = refusal?.text ?? noAnswer ?? reason;
    // A service that can be asked is asked what a fault of its own has left.
    const isEndUnknown = sent.isEndUnknown || refusal?.isEndUnknown || (route.isThere !== undefined && refusal?.reason === 'fault');
    if (isEndUnknown) triedAt ??= begunAt;
    if (!refusal && (stop?.aborted || end.aborted)) continue;
    const size = sizeOf(message);
    if (refusal?.reason === 'tooLong' && size > SMALLEST) {
      limit = Math.floor(size / 2);
      triedAt = undefined;
      continue;
    }
    if (refusal?.reason === 'tooMany') {
      const ms = refusal.waitMs ?? FIRST_PAUSE_MS * 4 ** pauses;
      if (paused + ms > LONGEST_PAUSE_MS) return failed();
      pauses += 1;
      paused += ms;
      await pause(ms, [stop, end]);
      continue;
    }
    const canTell = route.isThere !== undefined || (route.onceForMs ?? 0) > 0;
    const again = isEndUnknown ? canTell : noAnswer !== undefined;
    const wait = AGAIN_AFTER_MS[tries];
    if (!again || wait === undefined) return failed({ isRefused: refusal !== undefined });
    tries += 1;
    await pause(wait, [stop, end]);
  }
  return { delivered: true };
}
