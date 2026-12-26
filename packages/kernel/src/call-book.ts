import { RPC_RESEND_WITHIN_MS, unrefTimer, type CallFate, type RiskClass, type RpcCall, type RpcOutcome } from '@goodvibes/contracts';

/** Longer than a client waits for its connection. */
const KEPT_MS = 2 * RPC_RESEND_WITHIN_MS;
/** What all kept answers may take together, in characters. */
const KEPT_CHARS = 64 * 1024 * 1024;

/** Stands in for an answer that is not kept any more. */
export const DONE_ALREADY: RpcOutcome = {
  ok: false,
  code: 'DONE_ALREADY',
  message: 'This was done already. GoodVibes no longer has the answer to it.',
  status: 409,
};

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
  readonly goesThrough = (): void => { this.isTooLate = true; };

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
}

interface EndedCall {
  outcome: RpcOutcome;
  size: number;
  readonly endedAt: number;
}

/**
 * The calls that clients gave an id: those under way, and for a while how each one ended that did more than read. A
 * client whose connection broke asks here what became of its call.
 */
export class CallBook {
  private readonly startedAt = performance.now();
  private readonly running = new Map<string, { readonly call: RunningCall; readonly outcome: Promise<RpcOutcome> }>();
  /** The oldest first. */
  private readonly ended = new Map<string, EndedCall>();
  private keptChars = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;

  /** Runs a call, or gives the answer of the same one when it came already. */
  run(scope: string, callId: string | undefined, riskClass: RiskClass, work: (call: RpcCall) => Promise<RpcOutcome>): Promise<RpcOutcome> {
    const call = new RunningCall();
    if (!callId) return work(call);
    const id = `${scope}\0${callId}`;
    const known = this.running.get(id)?.outcome ?? this.ended.get(id)?.outcome;
    if (known) return Promise.resolve(known);
    const outcome = work(call);
    this.running.set(id, { call, outcome });
    const end = (result: RpcOutcome | undefined): void => {
      this.running.delete(id);
      if (result && riskClass !== 'read') this.keep(id, result);
    };
    outcome.then(end, () => end(undefined));
    return outcome;
  }

  /** What became of a call. Waits for its end up to `waitMs`. */
  async follow(scope: string, callId: string, riskClass: RiskClass | undefined, waitMs: number): Promise<CallFate> {
    const id = `${scope}\0${callId}`;
    const running = this.running.get(id);
    if (running) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const later = new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), waitMs); });
      const outcome = await Promise.race([running.outcome, later]);
      clearTimeout(timer);
      return outcome ? { state: 'done', outcome } : { state: 'running', canStop: running.call.canStop };
    }
    const ended = this.ended.get(id);
    if (ended) return { state: 'done', outcome: ended.outcome };
    return { state: 'unknown', canRepeat: riskClass === 'read', knowsForMs: Math.floor(Math.min(performance.now() - this.startedAt, KEPT_MS)) };
  }

  /** Tells the handler of a call to stop. False when there is no such call, or its handler can't stop. */
  stop(scope: string, callId: string): boolean {
    return this.running.get(`${scope}\0${callId}`)?.call.stop() ?? false;
  }

  private keep(id: string, outcome: RpcOutcome): void {
    const size = outcome.ok ? roughSize(outcome.result, KEPT_CHARS) : 0;
    this.ended.set(id, { outcome, size, endedAt: Date.now() });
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
      const before = Date.now() - KEPT_MS;
      for (const [id, { endedAt, size }] of this.ended) {
        if (endedAt > before) break;
        this.ended.delete(id);
        this.keptChars -= size;
      }
      this.timer = this.ended.size > 0 ? this.forgetLater() : undefined;
    }, KEPT_MS / 4);
    unrefTimer(timer);
    return timer;
  }
}
