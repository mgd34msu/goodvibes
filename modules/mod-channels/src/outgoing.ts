/** Sends a text of any length to a channel, in as many messages as its service needs, and each of them once. */
import { createHash, randomUUID } from 'node:crypto';
import { firstPart, unrefTimer } from '@goodvibes/contracts';
import { noAnswerOf, type Refusal } from './refusals.ts';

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
  /**
   * The same message has the same `id` each time. Throws when no answer came. `end` says that GoodVibes ends, which
   * only a service that takes a message line by line has to look at.
   */
  send(message: string, id: string, stop: AbortSignal | undefined, end: AbortSignal): Promise<Sent>;
  /** Whether the service has a message that was sent at `since` or later; undefined when it doesn't tell. */
  isThere?(message: string, id: string, since: number): Promise<boolean | undefined>;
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
  /** The user wants it sent, also when nobody can tell whether it has arrived. */
  readonly mayRepeat?: boolean | undefined;
  /** Before each message goes out: what is left from it on, and since when it may have arrived. */
  readonly onMessage?: ((rest: string, triedAt: number) => void) | undefined;
  readonly stop?: AbortSignal | undefined;
}

/** How long to wait before a message that did not get through goes out again. */
const AGAIN_AFTER_MS: readonly number[] = [2_000, 8_000];
/** When a service takes no more for the moment and doesn't say until when. */
const FIRST_PAUSE_MS = 4_000;
/** When it wants to be left alone for longer, the user is told and the text is kept. */
const LONGEST_PAUSE_MS = 5 * 60_000;
/** A service that finds a message of this size too long does not say what it means. */
const SMALLEST = 100;

const idOf = (onceId: string, rest: string): string => `gv${createHash('sha256').update(`${onceId}\0${rest}`).digest('hex').slice(0, 22)}`;

function pause(ms: number, signals: readonly (AbortSignal | undefined)[]): Promise<void> {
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

export async function deliver(route: Route, text: string, end: AbortSignal, options: DeliveryOptions = {}): Promise<Delivery> {
  const { onceId = randomUUID(), stop } = options;
  const sizeOf = route.sizeOf ?? (({ length }: string): number => length);
  let limit = route.limit ?? Number.POSITIVE_INFINITY;
  let mayRepeat = options.mayRepeat === true;
  let { triedAt } = options;
  let reason = 'GoodVibes ended while it was being sent.';
  let rest = text;
  let [tries, pauses, paused] = [0, 0, 0];
  const goOnWith = (left: string): void => {
    rest = left;
    triedAt = undefined;
    [tries, pauses, paused] = [0, 0, 0];
  };
  while (rest) {
    const [message, next] = firstPart(rest, limit, sizeOf);
    if (next && !message.trim()) {
      rest = next;
      continue;
    }
    const failed = (more: Partial<Delivery> = {}): Delivery =>
      ({ delivered: false, error: whyNot(text, rest, message, reason, triedAt !== undefined), rest, triedAt, ...more });
    if (stop?.aborted) {
      reason = 'It was stopped.';
      return failed({ isStopped: true });
    }
    if (end.aborted) {
      reason = 'GoodVibes ended before it was sent.';
      return failed({ isCutShort: true });
    }
    const id = idOf(onceId, rest);
    if (triedAt !== undefined) {
      const isThere = await route.isThere?.(message, id, triedAt).catch(() => undefined);
      if (isThere) {
        goOnWith(next);
        continue;
      }
      if (isThere === undefined && !mayRepeat && Date.now() - triedAt >= (route.onceForMs ?? 0)) return failed();
      mayRepeat = false;
      if (isThere === false) triedAt = undefined;
    }
    const begunAt = Date.now();
    options.onMessage?.(rest, triedAt ?? begunAt);
    let sent: Sent;
    try {
      sent = await route.send(message, id, stop, end);
    } catch (err) {
      const noAnswer = noAnswerOf(route.service, err);
      if (stop?.aborted) {
        reason = 'It was stopped.';
        if (noAnswer?.isEndUnknown !== false) triedAt ??= begunAt;
        return failed({ isStopped: true });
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
