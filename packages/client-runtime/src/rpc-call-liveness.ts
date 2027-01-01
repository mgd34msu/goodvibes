import { RPC_RESEND_WITHIN_MS, STOPPED_CODE, type CallFate, type RpcOutcome } from '@goodvibes/contracts/chunked-rpc';
import type { LargerMessages } from '@goodvibes/relay-protocol';
import { LostAnswerError, NotReachedError, StoppedLoadingError, StoppedWaitingError } from './connection-errors.ts';
import { onlyReads } from './read-only-methods.ts';
import { GoodVibesRpcError, newIdempotencyKey, type GoodVibesRpcCallOptions } from './rpc-error.ts';
import { begunCallId, canGoOn, sendingTimeMs } from './rpc-post.ts';

/** How long an answer may take before the service is asked whether it is still at it, which is then asked again and again. */
const LOOK_AFTER_MS = 10_000;
/** The first time, for what the person has to do so that it goes on, and when somebody waits to know that it has begun. */
const LOOK_SOON_MS = 1_000;
/** How long the service waits for the end of a call before it says that it is still under way. */
const FOLLOW_MS = 20_000;
/** How long a connection over which nothing comes or leaves may take to answer. */
const SILENT_MS = 10_000;
/** The pause before the next try on a connection that seems to work, twice as long every time. */
const FIRST_PAUSE_MS = 1_000;
const LONGEST_PAUSE_MS = 20_000;
/** What a proxy in between says when it got no answer from GoodVibes, or not in the time it gives, or has no way there. */
const NO_ANSWER_STATUS: ReadonlySet<number> = new Set([408, 502, 503, 504, 520, 521, 522, 523, 524, 530]);

/** One request over the connection in use. */
export interface CallRequest {
  readonly method: string;
  readonly params?: unknown;
  /** The client's name for the call, with which it can ask after it. */
  readonly callId?: string | undefined;
  readonly idempotencyKey?: string | undefined;
  readonly stepUpAssertion?: unknown;
  /** Whether the call may be made again when its answer got lost. */
  readonly repeatable: boolean;
  readonly signal: AbortSignal;
  /** Something of the request has left, or something of its answer is here. */
  readonly onMoved: () => void;
}

/** A call that takes long, for showing that it runs. */
export interface WaitingCall {
  readonly callId: string;
  readonly method: string;
  readonly since: number;
  /** Whether the service can stop it. Otherwise only the waiting for it can end. */
  readonly canStop: boolean;
  /** What the person has to do so that it goes on, as a sentence. */
  readonly awaits?: string | undefined;
}

/** What a call needs of its client. */
export interface CallLine {
  readonly connection: () => object | null;
  /** Whether requests arrive in their order, so that the answer to a later one shows that an earlier one has arrived. */
  readonly isInOrder: () => boolean;
  /** What came of the larger messages, one of which an answer can be, or can be waiting for; nothing where each has a line of its own. */
  readonly larger: () => LargerMessages | undefined;
  /** Another text whenever something came over the connection or left. */
  readonly traffic: () => string;
  readonly send: (request: CallRequest) => Promise<unknown>;
  /**
   * `same` when `failed` still works, `other` once there is another connection, `none` when there was none until
   * `giveUpAt`, and `closed` when nobody wants one any more.
   */
  readonly nextConnection: (failed: object | null, giveUpAt: number, signal: AbortSignal) => Promise<'same' | 'other' | 'none' | 'closed'>;
  /** It is tried again for as long as `nextConnection` finds one, and not only until `giveUpAt`. */
  readonly isPatient?: boolean | undefined;
  readonly onWaiting: (call: WaitingCall, stop: () => string | undefined) => void;
  readonly onEnded: (callId: string) => void;
}

/** A call that its caller has a name for. */
export interface NamedCall {
  readonly callId: string;
  /**
   * When it was made by a caller that did not live to hear the answer. That is fetched then, and the call is not made
   * again. The time may lie before that, never after it.
   */
  readonly madeAt?: number | undefined;
}

/** The person stopped it with the control beside what takes long. */
export class StoppedCallError extends Error {
  constructor(message = 'Stopped') {
    super(message);
    this.name = 'StoppedCallError';
  }
}

/** What the service last said of a call that takes long. */
type WorkSeen = 'can stop' | 'goes on' | 'not known';

const LATER = Symbol('later');

async function within<T>(answer: Promise<T>, ms: number): Promise<T | typeof LATER> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const later = new Promise<typeof LATER>((resolve) => { timer = setTimeout(() => resolve(LATER), ms); });
  try {
    return await Promise.race([answer, later]);
  } finally {
    clearTimeout(timer);
  }
}

/** Whether nothing was heard from GoodVibes itself. Its own errors have a code. */
const isNoAnswer = (err: unknown): boolean =>
  !(err instanceof GoodVibesRpcError) || (err.code === undefined && NO_ANSWER_STATUS.has(err.status ?? 0));

/** The service did it, and has kept no answer so large. Only the one that is on its way can still tell what came of it. */
const isNotKept = (outcome: RpcOutcome): boolean => !outcome.ok && outcome.code === 'DONE_ALREADY';

export function resultOf(outcome: RpcOutcome): unknown {
  if (outcome.ok) return outcome.result;
  throw new GoodVibesRpcError(outcome.message, { code: outcome.code, status: outcome.status });
}

/** Also right when the clock was set back meanwhile, or one of the two did not count the time that the computer slept. */
function stopwatch(): () => number {
  const [time, tick] = [Date.now(), performance.now()];
  return () => Math.max(Date.now() - time, performance.now() - tick);
}

/** How long ago that was, by a clock that may have been set back since. */
const sinceMs = (time: number): number => (Date.now() < time ? Infinity : Date.now() - time);

/**
 * Makes a call and waits for its answer as long as the service works on it. When the connection breaks, the answer is
 * fetched over the next one, and a call that never arrived is made again. Aborted with a `StoppedWaitingError`, only the
 * waiting ends, and the service goes on with it.
 */
export async function callUntilAnswered(
  line: CallLine,
  method: string,
  params: unknown,
  options: GoodVibesRpcCallOptions,
  repeatable: boolean,
  named?: NamedCall,
): Promise<unknown> {
  const reasonToStop = (): Error => {
    const reason: unknown = options.signal?.reason;
    return reason instanceof Error ? reason : new Error(`RPC "${method}" aborted`);
  };
  if (options.signal?.aborted) throw reasonToStop();
  const madeAt = named?.madeAt;
  const callId = named?.callId ?? begunCallId(params) ?? newIdempotencyKey();
  /**
   * Whether a question got no answer from GoodVibes. One who waits without an end takes every error without a code for
   * that: a proxy can have any for a computer that is off. Only the token is refused without a code.
   */
  const isUnanswered = (err: unknown): boolean => isNoAnswer(err)
    || (line.isPatient === true && err instanceof GoodVibesRpcError && err.code === undefined && err.status !== 401);
  /** Whether the call itself was refused, by GoodVibes or on the way there. After the others it may be under way. */
  const isRefused = (err: unknown): boolean => !isUnanswered(err)
    || (err instanceof GoodVibesRpcError && err.status !== 408 && (err.status ?? 0) < 500);
  const since = Date.now();
  /** For how long nothing is known of the call: since it was made, or last seen under way. */
  let unseenMs = madeAt === undefined ? stopwatch() : () => sinceMs(madeAt);
  /** Until when it is tried again. A new time starts with every sign that it goes on. */
  let giveUpAt: number | undefined;
  let pauseMs = FIRST_PAUSE_MS;
  const onMoved = (): void => {
    giveUpAt = undefined;
    pauseMs = FIRST_PAUSE_MS;
  };

  const ending = new AbortController();
  const { signal } = ending;
  let wasSent = madeAt !== undefined;
  const stop = (reason: Error): void => {
    if (signal.aborted) return;
    ending.abort(reason);
    // The service would go on with it
    if (wasSent) void callUntilAnswered(line, 'calls.stop', { callId }, { isShown: true }, true).catch(() => {});
  };
  let work: WorkSeen = 'not known';
  let awaits: string | undefined;
  let isAsking = false;
  /** The person stopped the call, and the service was told. How the call ends then is still waited for. */
  let isStopping = false;
  let isListed = false;
  const askToStop = async (): Promise<void> => {
    isStopping = true;
    if (isListed) showWaiting(work);
    const answer = await callUntilAnswered(line, 'calls.stop', { callId }, { signal, isShown: true }, true).catch(() => undefined) as { readonly stopped?: unknown } | undefined;
    if (answer?.stopped !== false) return;
    // It came too late: what was asked for is being done, and the answer says so.
    isStopping = false;
    work = 'goes on';
  };
  /** The person no longer waits for a call that can't be stopped, or is being stopped already. Gives what is said of the work, unless none was begun. */
  const stopWaiting = (): string | undefined => {
    if (!wasSent) {
      stop(new StoppedCallError());
      return undefined;
    }
    const goesOn = !isStopping && work === 'goes on' && line.connection() !== null;
    const reason = onlyReads(method) ? new StoppedLoadingError() : new StoppedWaitingError(
      isStopping ? 'It is not known yet whether the work has stopped.' : goesOn ? 'The work goes on.' : 'It is not known whether this was done.',
    );
    // The service isn't told: by now it might be able to stop it, and the control said that it goes on.
    if (goesOn) ending.abort(reason);
    else stop(reason);
    return reason.message;
  };
  const showWaiting = (seen: WorkSeen): void => {
    work = seen;
    if (options.isShown) return;
    isListed = true;
    const canStop = seen === 'can stop' && !isStopping;
    line.onWaiting({ callId, method, since, canStop, awaits }, () => {
      if (!canStop) return stopWaiting();
      void askToStop();
      return undefined;
    });
  };
  /** `isSoon`: it does not take long yet, and is only listed when nobody else says what it waits for. */
  const onRunning = (fate: CallFate & { readonly state: 'running' }, isSoon = false): void => {
    onMoved();
    unseenMs = stopwatch();
    if (awaits !== fate.awaits) options.onAwaited?.(fate.awaits);
    if (isAsking !== (fate.isAsking ?? false)) options.onAsking?.(!isAsking);
    ({ awaits, isAsking = false } = fate);
    if (isSoon && (awaits === undefined || options.onAwaited)) return;
    options.onRunning?.();
    showWaiting(fate.canStop ? 'can stop' : 'goes on');
  };

  /** Runs `work` with a signal of its own, which also aborts with the call. */
  const withSignal = async <T>(work: (own: AbortSignal) => Promise<T>): Promise<T> => {
    signal.throwIfAborted();
    const own = new AbortController();
    const onEnd = (): void => own.abort(signal.reason);
    signal.addEventListener('abort', onEnd, { once: true });
    try {
      return await work(own.signal);
    } finally {
      signal.removeEventListener('abort', onEnd);
      own.abort();
    }
  };
  const pause = async (): Promise<void> => {
    await withSignal((own) => within(new Promise<void>((resolve) => { own.addEventListener('abort', () => resolve(), { once: true }); }), pauseMs));
    pauseMs = Math.min(pauseMs * 2, LONGEST_PAUSE_MS);
  };

  // One and the same for all questions, so that a large answer whose connection broke goes on where it was
  let question = { callId, method, waitMs: FOLLOW_MS };
  /** Asks what became of the call, or null when the service can't tell. */
  const ask = (asked: typeof question): Promise<CallFate | null> => withSignal(async (own) => {
    let moves = 0;
    const answer = line.send({
      method: 'calls.follow',
      params: asked,
      repeatable: true,
      signal: own,
      onMoved: () => { moves += 1; },
    }) as Promise<CallFate>;
    answer.catch(() => {});
    try {
      for (let wait = asked.waitMs + SILENT_MS; ; wait = SILENT_MS) {
        const before = `${moves} ${line.traffic()}`;
        const fate = await within(answer, wait);
        if (fate !== LATER) return fate;
        // Over a slow connection the question waits behind what is on its way
        if (`${moves} ${line.traffic()}` === before) throw new Error('No answer from GoodVibes');
      }
    } catch (err) {
      if (isUnanswered(err)) throw err;
      return null;
    }
  });
  /** Asks and waits for the end of the call, for no longer at a time than a proxy in between lets a question wait. */
  const askForEnd = async (): Promise<CallFate | null> => {
    for (;;) {
      const askedAt = performance.now();
      try {
        return await ask(question);
      } catch (err) {
        const lastedMs = performance.now() - askedAt;
        const isCut = err instanceof GoodVibesRpcError && lastedMs > 2 * FIRST_PAUSE_MS && lastedMs < question.waitMs;
        if (signal.aborted || !isCut) throw err;
        question = { ...question, waitMs: Math.floor(lastedMs / 2) };
      }
    }
  };

  /** Nobody wants to wait for another one. */
  let isLastConnection = false;
  /** `onBegun` says what it does. */
  const end = async (): Promise<boolean> => {
    if (wasSent && !isStopping && work !== 'goes on' && line.connection() !== null) {
      isLastConnection = true;
      await askToStop();
      if (isStopping) return true;
      const fate = await ask({ ...question, waitMs: 0 }).catch(() => undefined);
      if (fate && fate.state !== 'running') return false;
    }
    stopWaiting();
    return true;
  };

  /** Makes the request, and asks after it for as long as its answer isn't there. */
  const request = (connection: object | null): Promise<unknown> => withSignal(async (own) => {
    let movedAt = Date.now();
    let hasMoved = false;
    wasSent ||= connection !== null;
    const answer = line.send({
      method,
      params,
      callId,
      idempotencyKey: options.idempotencyKey,
      stepUpAssertion: options.stepUpAssertion,
      repeatable,
      signal: own,
      onMoved: () => {
        movedAt = Date.now();
        hasMoved = true;
        onMoved();
      },
    }).then((result) => ({ result }));
    answer.catch(() => {});
    /** How often in a row the call had ended without anything of its answer coming in. */
    let absences = 0;
    let lookAfterMs = options.onRunning || options.onAsking ? LOOK_SOON_MS : LOOK_AFTER_MS;
    if (connection !== null && !options.onRunning && (options.onAwaited || !options.isShown)) {
      const first = await within(answer, LOOK_SOON_MS);
      if (first !== LATER) return first.result;
      const askedAt = performance.now();
      const longAfterMs = LOOK_AFTER_MS - LOOK_SOON_MS;
      // While a large one leaves, the question would only wait behind it
      const soon = hasMoved ? undefined : await Promise.race([answer, within(ask({ ...question, waitMs: 0 }).catch(() => undefined), longAfterMs)]);
      if (typeof soon === 'object' && soon && 'result' in soon) return soon.result;
      if (soon !== LATER && soon?.state === 'running') onRunning(soon, true);
      lookAfterMs = Math.max(0, longAfterMs - (performance.now() - askedAt));
    }
    for (let canTell = true; ;) {
      const first = await within(answer, lookAfterMs);
      if (first !== LATER) return first.result;
      if (hasMoved) {
        // A large answer that is on its way would only come a second time
        hasMoved = false;
        showWaiting('not known');
        continue;
      }
      lookAfterMs = options.onAsking ? LOOK_SOON_MS : LOOK_AFTER_MS;
      if (!canTell) continue;
      const pieces = line.larger()?.pieces;
      let fate: CallFate | null | undefined;
      try {
        // Whoever wants to hear of a question there hears of it at once: the service answers as soon as there is one
        const next = await Promise.race([answer, options.onAsking ? askForEnd() : ask({ ...question, waitMs: 0 })]);
        if (next && 'result' in next) return next.result;
        fate = next;
      } catch (err) {
        if (signal.aborted || !isUnanswered(err) || line.connection() !== connection) throw err;
        const next = await Promise.race([answer, line.nextConnection(connection, Date.now() + RPC_RESEND_WITHIN_MS, own)]);
        if (typeof next === 'object') return next.result;
        if (next !== 'same') throw err;
      }
      if (fate === null) {
        // An older service. Whether it is still there shows in its connection.
        canTell = false;
        showWaiting('not known');
      } else if (fate?.state === 'done' && !isNotKept(fate.outcome)) {
        return resultOf(fate.outcome);
      } else if (fate?.state === 'running') {
        onRunning(fate);
      } else if (fate) {
        // It has ended, and its answer may be on its way: what is small gets here before what is large
        const larger = line.larger();
        absences = larger?.isUnfinished || larger?.pieces !== pieces ? 0 : absences + 1;
        // Or not all of the request is there yet
        const hasArrived = line.isInOrder() && line.connection() === connection
          || Date.now() - movedAt > LOOK_AFTER_MS + sendingTimeMs(JSON.stringify(params ?? null).length);
        // Its first piece can still be waiting for its turn when it is missed for the first time
        if (hasArrived && absences > (larger ? 1 : 0)) {
          if (fate.state === 'done') return resultOf(fate.outcome);
          throw new Error('The answer got lost');
        }
        showWaiting('not known');
      }
    }
  });

  /** After a request that broke off: its result when the service has it, or undefined when the call is to be made again. */
  const settle = async (failed: object | null, failure: unknown): Promise<{ readonly result: unknown } | undefined> => {
    for (let connection = failed; ;) {
      giveUpAt ??= Date.now() + RPC_RESEND_WITHIN_MS;
      const search = line.isPatient || Date.now() < giveUpAt ? line.nextConnection(connection, giveUpAt, signal) : Promise.resolve('none' as const);
      let next = await within(search, LOOK_AFTER_MS);
      if (next === LATER) {
        showWaiting('not known');
        next = await search;
      }
      if (signal.aborted) throw signal.reason;
      if (next === 'closed') throw failure;
      if (next === 'none') throw new LostAnswerError(failure);
      if (next === 'same') await pause();
      if (canGoOn(params, callId)) return undefined;
      connection = line.connection();
      try {
        for (;;) {
          const fate = await askForEnd();
          if (fate?.state === 'done') return { result: resultOf(fate.outcome) };
          if (fate?.state !== 'running') {
            // One that the service would know of has not arrived
            if (repeatable || (fate && (fate.canRepeat || fate.knowsForMs > unseenMs()))) return undefined;
            throw new LostAnswerError(failure);
          }
          onRunning(fate);
        }
      } catch (err) {
        if (signal.aborted) throw signal.reason;
        if (err instanceof LostAnswerError || !isUnanswered(err)) throw err;
      }
    }
  };

  const onCallerStop = (): void => {
    const reason = reasonToStop();
    if (reason instanceof StoppedWaitingError) ending.abort(reason);
    else stop(reason);
  };
  options.signal?.addEventListener('abort', onCallerStop, { once: true });
  options.onBegun?.(end);
  const { timeoutMs = 0 } = options;
  const bound = timeoutMs > 0
    ? setTimeout(() => stop(new DOMException(`RPC "${method}" timed out after ${timeoutMs}ms`, 'TimeoutError')), timeoutMs)
    : undefined;
  try {
    if (madeAt !== undefined) {
      const settled = await settle(line.connection(), new LostAnswerError(undefined));
      if (settled) return settled.result;
      // The service knows that it never arrived. Should it still be on its way, it is not to begin any more.
      await callUntilAnswered(line, 'calls.stop', { callId }, { signal, isShown: true }, true);
      throw new NotReachedError();
    }
    for (;;) {
      const connection = line.connection();
      try {
        return await request(connection);
      } catch (err) {
        if (signal.aborted) throw signal.reason;
        if (isRefused(err)) throw err;
        // Without a connection only a call that may wait for one does so. The others have not left, unless only the event stream is broken.
        if (connection === null && !repeatable && !canGoOn(params, callId)) {
          const fate = await ask({ ...question, waitMs: 0 }).catch(() => undefined);
          if (signal.aborted) throw signal.reason;
          if (fate?.state === 'done') return resultOf(fate.outcome);
          if (fate?.state !== 'running') throw err;
        }
        if (isLastConnection) {
          stopWaiting();
          throw signal.reason;
        }
        const settled = await settle(connection, err);
        if (settled) return settled.result;
      }
    }
  } catch (err) {
    if (!isStopping || isNoAnswer(err)) throw err;
    throw new StoppedCallError(err instanceof GoodVibesRpcError && err.code === STOPPED_CODE ? err.message : undefined);
  } finally {
    clearTimeout(bound);
    options.signal?.removeEventListener('abort', onCallerStop);
    line.onEnded(callId);
  }
}
