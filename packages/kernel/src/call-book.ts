import { AsyncLocalStorage } from 'node:async_hooks';
import {
  RPC_RESEND_WITHIN_MS,
  STOPPED_CODE,
  unrefTimer,
  type CallFate,
  type RpcCall,
  type RpcMethodRegistration,
  type RpcOutcome,
} from '@goodvibes/contracts';

/** Longer than a client waits for its connection. */
const KEPT_MS = 2 * RPC_RESEND_WITHIN_MS;
/** For a method whose client may be off or asleep for longer. */
const KEPT_FOR_DAYS_MS = 7 * 24 * 60 * 60_000;
/** What all kept answers may take together, in characters. */
const KEPT_CHARS = 64 * 1024 * 1024;

/** Stands in for an answer that is not kept any more. */
export const DONE_ALREADY: RpcOutcome = {
  ok: false,
  code: 'DONE_ALREADY',
  message: 'This was done already. GoodVibes no longer has the answer to it.',
  status: 409,
};

/** The Stop was here before the call. */
const NEVER_BEGUN: RpcOutcome = { ok: false, code: STOPPED_CODE, message: 'Stopped', status: 409 };

type MethodCalled = Pick<RpcMethodRegistration, 'riskClass' | 'isAwaitedForDays'>;

const keptMs = (method: MethodCalled | undefined): number => (method?.isAwaitedForDays ? KEPT_FOR_DAYS_MS : KEPT_MS);

/** About how many characters a value has as JSON. Stops counting at `limit`. */
function roughSize(value: unknown, limit: number): number {
  let size = 0;
  const waiting: unknown[] = [value];
  while (waiting.length > 0 && size < limit) {
    const next = waiting.pop();
    size += 8;
    if (typeof next === 'string') size += next.length;
    else if (Array.isArray(next)) for (const item of next) waiting.push(item);
    else if (next && typeof next === 'object') {
      for (const [key, item] of Object.entries(next)) {
        size += key.length;
        waiting.push(item);
      }
    }
  }
  return size;
}

/** The part of a running call that its handler sees. The signal is made when the handler asks for it. */
class RunningCall implements RpcCall {
  private controller: AbortController | undefined;
  private isTooLate = false;
  /** One for each time that it waits now. */
  private readonly awaited = new Set<{ readonly awaits: string }>();
  readonly goesThrough = (): void => { this.isTooLate = true; };

  constructor(readonly hasId: boolean) {}

  get signal(): AbortSignal {
    this.controller ??= new AbortController();
    return this.controller.signal;
  }

  /** Whether the handler listens, and still can stop. */
  get canStop(): boolean {
    return this.controller !== undefined && !this.isTooLate;
  }

  stop(): boolean {
    if (!this.canStop) return false;
    this.controller?.abort(new Error('Stopped'));
    return true;
  }

  get awaits(): string | undefined {
    for (const { awaits } of this.awaited) return awaits;
    return undefined;
  }

  note(awaits: string): () => void {
    const noted = { awaits };
    this.awaited.add(noted);
    return () => { this.awaited.delete(noted); };
  }
}

/** The call that is worked on, for what it waits for far below its handler. */
const underWork = new AsyncLocalStorage<RunningCall>();

/** Says to the client of the call that is worked on what the person has to do so that it goes on, until the function it gives is called. */
export const noteAwaited = (awaits: string | undefined): (() => void) | undefined => (awaits === undefined ? undefined : underWork.getStore()?.note(awaits));

interface CallUnderWay {
  readonly call: RunningCall;
  readonly outcome: Promise<RpcOutcome>;
  /** The client is told of its end and asks for the answer then. Until that it stays here, however large its answer is. */
  isFetched: boolean;
  /** It waits for an answer of the user here. */
  isAsking: boolean;
  /** What the client was told of that last. */
  isToldToAsk: boolean;
  /** Ends when that is no longer so, or is so. */
  change: ReturnType<typeof Promise.withResolvers<undefined>>;
}

interface EndedCall {
  outcome: RpcOutcome;
  size: number;
  readonly keptUntil: number;
}

/**
 * The calls that clients gave an id: those under way, and for a while how each one ended that did more than read. A
 * client whose connection broke asks here what became of its call.
 */
export class CallBook {
  private readonly startedAt = performance.now();
  private readonly running = new Map<string, CallUnderWay>();
  /** The oldest first. */
  private readonly ended = new Map<string, EndedCall>();
  private keptChars = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;

  /** Runs a call, or gives the answer of the same one when it came already. */
  run(scope: string, callId: string | undefined, method: MethodCalled, work: (call: RpcCall) => Promise<RpcOutcome>): Promise<RpcOutcome> {
    const call = new RunningCall(Boolean(callId));
    if (!callId) return work(call);
    const id = `${scope}\0${callId}`;
    const known = this.running.get(id)?.outcome ?? this.ended.get(id)?.outcome;
    if (known) return Promise.resolve(known);
    const underWay: CallUnderWay = {
      call,
      outcome: underWork.run(call, () => work(call)),
      isFetched: false,
      isAsking: false,
      isToldToAsk: false,
      change: Promise.withResolvers(),
    };
    this.running.set(id, underWay);
    const end = (result: RpcOutcome | undefined): void => {
      call.goesThrough();
      if (underWay.isFetched) unrefTimer(setTimeout(() => this.running.delete(id), KEPT_MS));
      else this.running.delete(id);
      if (result && method.riskClass !== 'read') this.keep(id, result, keptMs(method));
    };
    underWay.outcome.then(end, () => end(undefined));
    return underWay.outcome;
  }

  /** The client of a call under way asks for its answer (`follow`) when `onEnd` has told it of the end. False when it has ended. */
  letGo(scope: string, callId: string, onEnd: () => void): boolean {
    const underWay = this.running.get(`${scope}\0${callId}`);
    if (!underWay) return false;
    underWay.isFetched = true;
    underWay.outcome.then(onEnd, onEnd);
    return true;
  }

  tellAsking(scope: string, callId: string, isAsking: boolean): void {
    const underWay = this.running.get(`${scope}\0${callId}`);
    if (!underWay || underWay.isAsking === isAsking) return;
    underWay.isAsking = isAsking;
    underWay.change.resolve(undefined);
    underWay.change = Promise.withResolvers();
  }

  /** What became of a call. Waits for its end up to `waitMs`, or until it asks the user something or has its answer. */
  async follow(scope: string, callId: string, method: MethodCalled | undefined, waitMs: number): Promise<CallFate> {
    const id = `${scope}\0${callId}`;
    const running = this.running.get(id);
    if (running) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const later = new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), waitMs); });
      const isNews = running.isAsking !== running.isToldToAsk;
      const outcome = await Promise.race([running.outcome, isNews ? undefined : running.change.promise, later]);
      clearTimeout(timer);
      if (!outcome) {
        const { call, isAsking } = running;
        running.isToldToAsk = isAsking;
        return { state: 'running', canStop: call.canStop, awaits: call.awaits, ...(isAsking ? { isAsking } : {}) };
      }
      this.running.delete(id);
      return { state: 'done', outcome };
    }
    const ended = this.ended.get(id);
    if (ended) return { state: 'done', outcome: ended.outcome };
    return {
      state: 'unknown',
      canRepeat: method?.riskClass === 'read',
      knowsForMs: Math.floor(Math.min(performance.now() - this.startedAt, keptMs(method))),
    };
  }

  /**
   * Tells the handler of a call to stop. False when it can't stop, or the call has ended. One that isn't here is still on
   * its way, and is not begun any more.
   */
  stop(scope: string, callId: string): boolean {
    const id = `${scope}\0${callId}`;
    const running = this.running.get(id);
    if (running) return running.call.stop();
    if (this.ended.has(id)) return false;
    this.keep(id, NEVER_BEGUN, KEPT_MS);
    return true;
  }

  private keep(id: string, outcome: RpcOutcome, forMs: number): void {
    const size = outcome.ok ? roughSize(outcome.result, KEPT_CHARS) : 0;
    this.ended.set(id, { outcome, size, keptUntil: Date.now() + forMs });
    this.keptChars += size;
    for (const kept of this.ended.values()) {
      if (this.keptChars <= KEPT_CHARS) break;
      if (kept.size === 0) continue;
      this.keptChars -= kept.size;
      kept.outcome = DONE_ALREADY;
      kept.size = 0;
    }
    this.timer ??= this.forgetLater();
  }

  private forgetLater(): ReturnType<typeof setTimeout> {
    const timer = setTimeout(() => {
      const now = Date.now();
      for (const [id, { keptUntil, size }] of this.ended) {
        if (keptUntil > now) continue;
        this.ended.delete(id);
        this.keptChars -= size;
      }
      this.timer = this.ended.size > 0 ? this.forgetLater() : undefined;
    }, KEPT_MS / 4);
    unrefTimer(timer);
    return timer;
  }
}
