import { useCallback, useEffect, useRef, useState } from 'react';
import { NotReachedError } from '@goodvibes/client-runtime';
import { askOnce } from './double-click-guard.ts';
import {
  PASSKEY_NOT_ASKED,
  StepUpCancelledError,
  callRpcWithStepUp,
  extractStepUpPrompt,
  isStepUpCancelledError,
  nextStepUpPromptId,
  resolveStepUpRpcBinding,
  untilRunning,
  unwrapStepUpRawClient,
  type CallRpcWithStepUpOptions,
  type StepUpChallengePrompt,
  type StepUpRpcClient,
} from './step-up-rpc.ts';
import { useIsThere } from './use-on-change.ts';

interface PendingStepUpCall {
  readonly promptId: string;
  readonly client: StepUpRpcClient;
  readonly method: string;
  readonly params?: Record<string, unknown> | undefined;
  readonly options?: CallRpcWithStepUpOptions | undefined;
  readonly prompt: StepUpChallengePrompt;
  readonly resolve: (value: unknown) => void;
  readonly reject: (err: unknown) => void;
}

/**
 * Shared React hook for executing any mutating/privileged RPC with transparent
 * WebAuthn passkey step-up (`STEP_UP_REQUIRED` / 428) handling.
 *
 * Always unwraps `createStepUpAwareClientProxy` via `unwrapStepUpRawClient` /
 * `callRpcWithStepUp` so views using `useStepUpRpc` handle step-up exclusively
 * in their local `<StepUpVerificationModal>` without double-prompting.
 *
 * Concurrent 428 challenges are queued in FIFO order with unique monotonic `promptId`s
 * so passkey assertions bind strictly to the originating RPC and can never misbind
 * across concurrent requests on the same method/path/sessionId.
 */
export function useStepUpRpc(client: StepUpRpcClient | null): {
  readonly callWithStepUp: <TResult = unknown>(
    method: string,
    params?: Record<string, unknown>,
    options?: CallRpcWithStepUpOptions,
  ) => Promise<TResult>;
  readonly pendingPrompt: StepUpChallengePrompt | null;
  readonly handleVerified: (assertion: string, verifiedPromptId?: string) => Promise<void>;
  readonly handleCancel: (cancelledPromptId?: string) => void;
  readonly cancelAll: (reason: string) => void;
} {
  const rawClient = client ? unwrapStepUpRawClient(client) : null;
  const [pending, setPending] = useState<PendingStepUpCall | null>(null);
  const queueRef = useRef<PendingStepUpCall[]>([]);
  const latestClientRef = useRef<StepUpRpcClient | null>(rawClient);
  latestClientRef.current = rawClient;
  /** Also while the view is only hidden. */
  const unmountedRef = useRef(false);
  const isThere = useIsThere();

  const drainQueueWithCancel = useCallback((reason: string, onlyDifferentClient?: StepUpRpcClient | null): void => {
    const queue = queueRef.current;
    if (queue.length === 0) return;
    if (onlyDifferentClient !== undefined) {
      const kept: PendingStepUpCall[] = [];
      const cancelled: PendingStepUpCall[] = [];
      for (const entry of queue) {
        if (entry.client === onlyDifferentClient) {
          kept.push(entry);
        } else {
          cancelled.push(entry);
        }
      }
      if (cancelled.length === 0) return;
      queueRef.current = kept;
      setPending(kept[0] ?? null);
      for (const entry of cancelled) {
        entry.reject(new StepUpCancelledError(reason));
      }
      return;
    }
    const cancelled = queue.splice(0, queue.length);
    // Also when the view is only hidden: the question must not stand there when it is shown again
    setPending(null);
    for (const entry of cancelled) {
      entry.reject(new StepUpCancelledError(reason));
    }
  }, []);

  useEffect(() => {
    drainQueueWithCancel('The connection changed before the passkey was used.', rawClient);
  }, [rawClient, drainQueueWithCancel]);

  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      drainQueueWithCancel('The view was closed before the passkey was used.');
    };
  }, [drainQueueWithCancel]);

  const ask = useCallback(async <TResult = unknown>(
    method: string,
    params?: Record<string, unknown>,
    options?: CallRpcWithStepUpOptions,
  ): Promise<TResult> => {
    const reqClient = rawClient;
    if (!reqClient) {
      throw new NotReachedError();
    }
    try {
      return await callRpcWithStepUp<TResult>(reqClient, method, params, undefined, options);
    } catch (err) {
      if (isStepUpCancelledError(err)) {
        throw err;
      }
      if (latestClientRef.current !== reqClient) {
        throw new StepUpCancelledError('The connection changed before the passkey was used.', { cause: err });
      }
      const paramSessionId = typeof params?.['sessionId'] === 'string' ? params['sessionId'] : undefined;
      const binding = resolveStepUpRpcBinding(reqClient, method, paramSessionId);
      const extracted = extractStepUpPrompt(err, {
        method: binding.method,
        path: binding.path,
        ...(binding.sessionId ? { sessionId: binding.sessionId } : {}),
      });
      // While another page is open, only the passkey can't be asked for. What else went wrong is said there.
      if (!extracted) {
        throw isThere.current ? err : new StepUpCancelledError('The view was closed before the answer came.', { cause: err });
      }
      return new Promise<TResult>((resolve, reject) => {
        if (unmountedRef.current) {
          // The person hasn't seen the question, so this is no question they closed
          reject(new Error(PASSKEY_NOT_ASKED, { cause: err }));
          return;
        }
        if (latestClientRef.current !== reqClient) {
          reject(new StepUpCancelledError('The connection changed before the passkey was used.'));
          return;
        }
        const promptId = nextStepUpPromptId();
        const prompt: StepUpChallengePrompt = {
          ...extracted,
          promptId,
        };
        const entry: PendingStepUpCall = {
          promptId,
          client: reqClient,
          method,
          ...(params !== undefined ? { params } : {}),
          ...(options !== undefined ? { options } : {}),
          prompt,
          resolve: (val) => resolve(val as TResult),
          reject,
        };
        queueRef.current.push(entry);
        if (queueRef.current.length === 1) {
          setPending(entry);
        }
      });
    }
  }, [rawClient]);

  const callWithStepUp = useCallback(<TResult = unknown>(
    method: string,
    params?: Record<string, unknown>,
    options?: CallRpcWithStepUpOptions,
  ): Promise<TResult> => (rawClient && !options?.signal
    ? askOnce(rawClient, method, params, () => ask<TResult>(method, params, options))
    : ask<TResult>(method, params, options)), [rawClient, ask]);

  const handleVerified = useCallback(async (assertion: string, verifiedPromptId?: string): Promise<void> => {
    const current = queueRef.current[0];
    if (!current) return;
    const normalizedVerifiedId = typeof verifiedPromptId === 'string' ? verifiedPromptId : undefined;
    if (normalizedVerifiedId !== undefined && current.promptId !== normalizedVerifiedId) {
      return;
    }
    if (unmountedRef.current || latestClientRef.current !== current.client) {
      const idx = queueRef.current.indexOf(current);
      if (idx !== -1) {
        queueRef.current.splice(idx, 1);
      }
      if (!unmountedRef.current) setPending(queueRef.current[0] ?? null);
      current.reject(new StepUpCancelledError('The connection changed before the passkey was used.'));
      return;
    }
    let result: Promise<unknown> | undefined;
    try {
      await untilRunning((onRunning) => {
        result = callRpcWithStepUp(current.client, current.method, current.params, assertion, { ...current.options, onRunning });
        return result;
      });
    } catch (err) {
      if (unmountedRef.current || queueRef.current[0] !== current || latestClientRef.current !== current.client) {
        return;
      }
      throw err;
    }
    if (unmountedRef.current || queueRef.current[0] !== current || latestClientRef.current !== current.client) {
      return;
    }
    queueRef.current.shift();
    setPending(queueRef.current[0] ?? null);
    current.resolve(result);
  }, []);

  const handleCancel = useCallback((cancelledPromptId?: string): void => {
    const current = queueRef.current[0];
    if (!current) return;
    const normalizedCancelledId = typeof cancelledPromptId === 'string' ? cancelledPromptId : undefined;
    if (normalizedCancelledId !== undefined && current.promptId !== normalizedCancelledId) {
      return;
    }
    queueRef.current.shift();
    setPending(queueRef.current[0] ?? null);
    current.reject(new StepUpCancelledError());
  }, []);

  const cancelAll = useCallback((reason: string): void => {
    drainQueueWithCancel(reason);
  }, [drainQueueWithCancel]);

  return {
    callWithStepUp,
    pendingPrompt: pending?.prompt ?? null,
    handleVerified,
    handleCancel,
    cancelAll,
  };
}
