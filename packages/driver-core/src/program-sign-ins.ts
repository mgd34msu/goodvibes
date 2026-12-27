import {
  isSignInOver,
  SIGN_IN_LIMIT_MS,
  unrefTimer,
  type DriverId,
  type ProgramSignIn,
  type SignInAnswer,
} from '@goodvibes/contracts';
import type { DriverAuthFlowSnapshot } from './index.ts';
import type { ProgramAccount } from './provider-service.ts';

const LOOK_EVERY_MS = 250;

/** Whoever runs a sign-in: a driver, or a conversation for one of its program's MCP servers. */
export interface SignInSource {
  get(flowId: string): DriverAuthFlowSnapshot | undefined;
  answer(flowId: string, answer: SignInAnswer): Promise<DriverAuthFlowSnapshot>;
  cancel(flowId: string): Promise<boolean>;
}

export interface SignInRequest {
  /** What is signed in to. Only one sign-in at a time runs under a key. */
  readonly key: string;
  readonly driverId: DriverId;
  readonly account: ProgramAccount;
  readonly server?: string | undefined;
  readonly method: string;
  /** Who asks: links and codes are shown to nobody else. */
  readonly device: string;
  readonly source: SignInSource;
  begin(): Promise<DriverAuthFlowSnapshot>;
}

interface Kept {
  readonly request: SignInRequest;
  last: DriverAuthFlowSnapshot;
}

/** The sign-ins that run or have just ended, one for each program and server. Nothing of them outlives GoodVibes. */
export class ProgramSignIns {
  private readonly byKey = new Map<string, Kept>();
  private readonly starts = new Map<string, Promise<unknown>>();

  /** The device that started a sign-in gets the same one again; another one only learns that it runs, and can cancel it. */
  async start(request: SignInRequest): Promise<ProgramSignIn> {
    const { key, device, method } = request;
    for (let earlier = this.starts.get(key); earlier; earlier = this.starts.get(key)) await earlier;
    const running = this.byKey.get(key);
    if (running && !this.isOver(running)) {
      if (running.request.device !== device || running.request.method === method) return this.view(running, device);
    }
    const begun = this.begin(request, running);
    const start = begun.catch(() => {});
    this.starts.set(key, start);
    void start.then(() => this.starts.delete(key));
    return this.view(await begun, device);
  }

  private async begin(request: SignInRequest, earlier: Kept | undefined): Promise<Kept> {
    if (earlier && !this.isOver(earlier)) await earlier.request.source.cancel(earlier.last.flowId);
    this.byKey.delete(request.key);
    const kept: Kept = { request, last: await request.begin() };
    this.byKey.set(request.key, kept);
    return kept;
  }

  private look(kept: Kept): DriverAuthFlowSnapshot {
    const { last } = kept;
    const now = kept.request.source.get(last.flowId);
    if (now) kept.last = now;
    // The source has dropped it, and nobody looked between its end and that.
    else if (!isSignInOver({ state: last.status })) {
      const { flowId, method, startedAt } = last;
      kept.last = { flowId, method, startedAt, status: 'failed', error: 'The sign-in was not finished. Start it again.' };
    }
    return kept.last;
  }

  private isOver(kept: Kept): boolean {
    return isSignInOver({ state: this.look(kept).status });
  }

  private view(kept: Kept, device: string): ProgramSignIn {
    const { flowId, method, status, startedAt, endsAt = startedAt + SIGN_IN_LIMIT_MS, step, message, error } = this.look(kept);
    const { driverId, account, server } = kept.request;
    const isElsewhere = kept.request.device !== device;
    return {
      id: flowId,
      driverId,
      ...(account.acpAgentId ? { acpAgentId: account.acpAgentId } : {}),
      ...(server ? { server } : {}),
      method,
      state: status,
      startedAt,
      endsAt,
      ...(isElsewhere ? { isElsewhere } : {
        ...(step ? { step } : {}),
        ...(message ? { message } : {}),
        ...(error ? { error } : {}),
      }),
    };
  }

  /** The sign-in of a key; how one ended is told for a while to the device that started it. */
  of(key: string, device: string): ProgramSignIn | undefined {
    const kept = this.byKey.get(key);
    if (!kept || (kept.request.device !== device && this.isOver(kept))) return undefined;
    return this.view(kept, device);
  }

  private known(id: string): Kept | undefined {
    return [...this.byKey.values()].find((kept) => kept.last.flowId === id);
  }

  find(id: string, device: string): ProgramSignIn | undefined {
    const kept = this.known(id);
    return kept && this.view(kept, device);
  }

  private own(id: string, device: string): Kept {
    const kept = this.known(id);
    if (!kept) throw new Error('This sign-in is over. Start it again.');
    if (kept.request.device !== device) throw new Error('This sign-in is running on another device.');
    return kept;
  }

  async answer(id: string, answer: SignInAnswer, device: string): Promise<ProgramSignIn> {
    const kept = this.own(id, device);
    kept.last = await kept.request.source.answer(id, answer);
    return this.view(kept, device);
  }

  /** From any device: whoever began it may sit far away. False when it was over already. */
  async cancel(id: string): Promise<boolean> {
    return await this.known(id)?.request.source.cancel(id) ?? false;
  }

  /** Ends the sign-in of a key, whoever started it, and forgets how it went. */
  async drop(key: string): Promise<void> {
    await this.starts.get(key);
    const kept = this.byKey.get(key);
    if (!kept) return;
    this.byKey.delete(key);
    await kept.request.source.cancel(kept.last.flowId);
  }

  /** Waits `waitMs` at most until the sign-in that was asked for under a key can be shown. False when that takes longer. */
  async hasBegun(key: string, waitMs: number): Promise<boolean> {
    const start = this.starts.get(key);
    if (!start) return true;
    const { promise, resolve } = Promise.withResolvers<boolean>();
    const timer = setTimeout(resolve, waitMs, false);
    void start.then(() => resolve(true));
    try {
      return await promise;
    } finally {
      clearTimeout(timer);
    }
  }

  isUnderway(key: string): boolean {
    const kept = this.byKey.get(key);
    return this.starts.has(key) || (kept !== undefined && !this.isOver(kept));
  }

  /** Comes back when no sign-in runs under the key any more. */
  async untilOver(key: string): Promise<void> {
    while (this.isUnderway(key)) {
      await new Promise<void>((resolve) => { unrefTimer(setTimeout(resolve, LOOK_EVERY_MS)); });
    }
  }
}
