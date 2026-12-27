/** What every sign-in has in common: its steps, the user's answers, its time limit and its end. */
import { randomUUID } from 'node:crypto';
import { isSignInLink, SIGN_IN_LIMIT_MS, unrefTimer, type SignInAnswer, type SignInStep } from '@goodvibes/contracts';
import { sanitizeDriverErrorText, type DriverAuthFlowSnapshot } from './index.ts';

/** How long the outcome of a sign-in can still be asked for. */
const OUTCOME_KEPT_MS = 5 * 60_000;
const MAX_ERROR_CHARS = 512;

/** The part of a sign-in that one program needs works with this. */
export interface SignInStage {
  /** Aborted when the user cancels, when the time is over and when GoodVibes stops. */
  readonly signal: AbortSignal;
  /** `waitsMs`: for a step that takes the user longer than most. Each step has its own time. */
  show(step: SignInStep, message: string, waitsMs?: number): void;
  /** Nothing is left for the user to do. */
  checking(message: string): void;
  /**
   * Waits for the user's answer to the step shown. `accept` checks it: what it throws goes to the
   * user, who can answer again.
   */
  answer<T>(accept: (answer: SignInAnswer) => T | Promise<T>): Promise<T>;
}

/** Ends when the program is signed in, and throws when it is not. */
export type SignInRun = (stage: SignInStage) => Promise<void>;

/** What `work` gives, or the reason of the signal as soon as that is aborted. */
export async function orAborted<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return work;
  const aborted = Promise.withResolvers<never>();
  const stop = (): void => aborted.reject(signal.reason);
  if (signal.aborted) stop();
  signal.addEventListener('abort', stop, { once: true });
  try {
    return await Promise.race([work, aborted.promise]);
  } finally {
    signal.removeEventListener('abort', stop);
  }
}

const CANCELLED = new Error('The sign-in was cancelled.');

interface Flow {
  snapshot: DriverAuthFlowSnapshot;
  readonly stop: AbortController;
  readonly done: Promise<void>;
  limit?: ReturnType<typeof setTimeout> | undefined;
  takeAnswer: ((answer: SignInAnswer) => Promise<void>) | undefined;
  /** Never told in an error: links, codes, and what the user typed. */
  readonly secrets: Set<string>;
}

/** What went wrong, without a link, a code or anything the user typed. */
function toldWithout(err: unknown, secrets: ReadonlySet<string>): string {
  let text = err instanceof Error ? err.message : String(err);
  for (const secret of [...secrets].sort((a, b) => b.length - a.length)) text = text.replaceAll(secret, '…');
  return sanitizeDriverErrorText(text.replace(/https?:\/\/[^\s"]+/g, '…'), MAX_ERROR_CHARS);
}

function noteSecretsOf(answer: SignInAnswer, secrets: Set<string>): void {
  const typed = answer.kind === 'text' ? [answer.text] : answer.kind === 'form' ? Object.values(answer.values) : [];
  for (const value of typed) {
    if (value.trim().length >= 4) secrets.add(value.trim());
  }
}

export class SignInFlows {
  private readonly flows = new Map<string, Flow>();
  private isDisposed = false;

  constructor(
    /** Called when a sign-in begins, goes on to another step, or is over. */
    private readonly onMoved: () => void = () => {},
  ) {}

  start(method: string, message: string, run: SignInRun): DriverAuthFlowSnapshot {
    if (this.isDisposed) throw new Error('GoodVibes is stopping. Start the sign-in again afterwards.');
    const flowId = `sign_in_${randomUUID()}`;
    const stop = new AbortController();
    const { promise: done, resolve: settled } = Promise.withResolvers<void>();
    const startedAt = Date.now();
    const flow: Flow = {
      snapshot: { flowId, method, status: 'starting', message, startedAt, endsAt: startedAt + SIGN_IN_LIMIT_MS },
      stop,
      done,
      takeAnswer: undefined,
      secrets: new Set(),
    };
    this.flows.set(flowId, flow);
    this.onMoved();
    this.limit(flow, SIGN_IN_LIMIT_MS);
    void run(this.stageOf(flow)).then(
      () => stop.signal.throwIfAborted(),
    ).then(
      () => this.settle(flow, { status: 'signed-in' }),
      (err: unknown) => {
        const reason: unknown = stop.signal.aborted ? stop.signal.reason : err;
        this.settle(flow, reason === CANCELLED ? { status: 'cancelled' } : { status: 'failed', error: toldWithout(reason, flow.secrets) });
      },
    ).finally(() => {
      clearTimeout(flow.limit);
      unrefTimer(setTimeout(() => this.flows.delete(flowId), OUTCOME_KEPT_MS));
      settled();
    });
    return flow.snapshot;
  }

  /** From now on the sign-in ends after this time, unless another step begins. */
  private limit(flow: Flow, ms: number): void {
    clearTimeout(flow.limit);
    flow.limit = setTimeout(() => {
      flow.stop.abort(new Error(`The sign-in took too long: it was not finished within ${ms / 60_000} minutes. Start it again.`));
    }, ms);
    unrefTimer(flow.limit);
  }

  private stageOf(flow: Flow): SignInStage {
    const { signal } = flow.stop;
    const move = (next: Pick<DriverAuthFlowSnapshot, 'status' | 'message' | 'step'>, ms = SIGN_IN_LIMIT_MS): void => {
      signal.throwIfAborted();
      const { flowId, method, startedAt } = flow.snapshot;
      flow.takeAnswer = undefined;
      this.limit(flow, ms);
      flow.snapshot = { flowId, method, startedAt, endsAt: Date.now() + ms, ...next };
      this.onMoved();
    };
    return {
      signal,
      show: (step, message, waitsMs) => {
        if (step.kind === 'page' || step.kind === 'code') {
          if (!isSignInLink(step.url)) throw new Error('The program named a sign-in page that is not a web address, so GoodVibes does not show it.');
          if (step.kind === 'code') flow.secrets.add(step.code);
        }
        move({ status: 'waiting', step, message }, waitsMs);
      },
      checking: (message) => move({ status: 'checking', message }),
      answer: (accept) => new Promise((resolve, reject) => {
        const stopped = (): void => reject(signal.reason);
        if (signal.aborted) {
          stopped();
          return;
        }
        signal.addEventListener('abort', stopped, { once: true });
        flow.takeAnswer = async (answer) => {
          resolve(await accept(answer));
          signal.removeEventListener('abort', stopped);
          flow.takeAnswer = undefined;
        };
      }),
    };
  }

  private settle(flow: Flow, outcome: Pick<DriverAuthFlowSnapshot, 'status' | 'error'>): void {
    const { flowId, method, startedAt } = flow.snapshot;
    flow.takeAnswer = undefined;
    flow.snapshot = { flowId, method, startedAt, ...outcome };
    this.onMoved();
  }

  get(flowId: string): DriverAuthFlowSnapshot | undefined {
    return this.flows.get(flowId)?.snapshot;
  }

  async answer(flowId: string, answer: SignInAnswer): Promise<DriverAuthFlowSnapshot> {
    const flow = this.flows.get(flowId);
    if (!flow || flow.snapshot.status === 'signed-in' || flow.snapshot.status === 'failed' || flow.snapshot.status === 'cancelled') {
      throw new Error('This sign-in is over. Start it again.');
    }
    if (!flow.takeAnswer) throw new Error('This sign-in is not waiting for an answer right now.');
    noteSecretsOf(answer, flow.secrets);
    try {
      await flow.takeAnswer(answer);
    } catch (err) {
      throw new Error(toldWithout(err, flow.secrets));
    }
    return flow.snapshot;
  }

  /** False when it was over already. Otherwise nothing of it runs any more. */
  async cancel(flowId: string): Promise<boolean> {
    const flow = this.flows.get(flowId);
    if (!flow) return false;
    flow.stop.abort(CANCELLED);
    await flow.done;
    return flow.snapshot.status === 'cancelled';
  }

  async dispose(): Promise<void> {
    this.isDisposed = true;
    await Promise.all([...this.flows.keys()].map((flowId) => this.cancel(flowId)));
  }
}
