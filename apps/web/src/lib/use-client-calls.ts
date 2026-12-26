import type { GoodVibesClient, ProgramRpcCall } from '@goodvibes/client-runtime';
import { errMsg } from './rpc-helpers.ts';
import { isStepUpCancelledError } from './step-up-rpc.ts';
import { useHostEpoch } from './use-host-epoch.ts';
import { useStableCallback } from './use-paged-list.ts';

export type Notify = (msg: string, tone?: 'info' | 'success' | 'error') => void;

/** What a part of a screen gets that reads by itself and does something for the person. */
export interface ScreenPart {
  readonly client: GoodVibesClient | null;
  /** Asks for the passkey when the host wants that. */
  readonly call: ProgramRpcCall;
  readonly isConnected: boolean;
  readonly onNotify: Notify;
}

/** Asks the service and hands over the answer. False when that failed, or when nobody waits for the answer any more. */
export type RunCall = <T>(ask: (client: GoodVibesClient) => Promise<T>, use?: (answer: T) => void | Promise<void>) => Promise<boolean>;

/**
 * The calls of a page. What comes back after the page was closed, or after it went to another machine, is dropped, and
 * an error is shown. `onReset` runs when the page goes to another machine.
 */
export function useClientCalls(client: GoodVibesClient | null, onNotify: Notify, onReset?: () => void): {
  readonly run: RunCall;
  readonly tellError: (err: unknown) => void;
} {
  const guard = useHostEpoch(client, undefined, onReset);
  const tellError = useStableCallback((err: unknown): void => {
    if (!isStepUpCancelledError(err)) onNotify(errMsg(err), 'error');
  });
  const run: RunCall = async (ask, use) => {
    const token = guard.capture();
    if (!token.client) return false;
    try {
      const answer = await ask(token.client);
      if (!guard.isCurrent(token)) return false;
      await use?.(answer);
      return true;
    } catch (err) {
      if (guard.isCurrent(token)) tellError(err);
      return false;
    }
  };
  return { run, tellError };
}
