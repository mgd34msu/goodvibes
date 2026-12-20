import { useCallback, useEffect, useRef, useState } from 'react';
import {
  StepUpCancelledError,
  callRpcWithStepUp,
  extractStepUpPrompt,
  isStepUpCancelledError,
  resolveStepUpRpcBinding,
  unwrapStepUpRawClient,
  type CallRpcWithStepUpOptions,
  type StepUpChallengePrompt,
  type StepUpRpcClient,
} from './step-up-rpc.ts';

interface PendingStepUpCall {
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
 * When a call fails with step-up required, `pendingPrompt` becomes non-null so the
 * caller can render `<StepUpVerificationModal>`; once verified, the exact bound RPC
 * is retried with the signed assertion before closing the modal so any retry error
 * displays cleanly in-modal.
 */
export function useStepUpRpc(client: StepUpRpcClient | null): {
  readonly callWithStepUp: <TResult = unknown>(
    method: string,
    params?: Record<string, unknown>,
    options?: CallRpcWithStepUpOptions,
  ) => Promise<TResult>;
  readonly pendingPrompt: StepUpChallengePrompt | null;
  readonly handleVerified: (assertion: string) => Promise<void>;
  readonly handleCancel: () => void;
} {
  const rawClient = client ? unwrapStepUpRawClient(client) : null;
  const [pending, setPending] = useState<PendingStepUpCall | null>(null);
  const pendingRef = useRef<PendingStepUpCall | null>(null);
  pendingRef.current = pending;
  const latestClientRef = useRef<StepUpRpcClient | null>(rawClient);
  latestClientRef.current = rawClient;
  const unmountedRef = useRef(false);

  useEffect(() => {
    const current = pendingRef.current;
    if (current && current.client !== rawClient) {
      pendingRef.current = null;
      setPending(null);
      current.reject(new StepUpCancelledError('Connection changed before passkey step-up completed.'));
    }
  }, [rawClient]);

  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      const current = pendingRef.current;
      if (current) {
        pendingRef.current = null;
        current.reject(new StepUpCancelledError('View closed before passkey step-up completed.'));
      }
    };
  }, []);

  const callWithStepUp = useCallback(async <TResult = unknown>(
    method: string,
    params?: Record<string, unknown>,
    options?: CallRpcWithStepUpOptions,
  ): Promise<TResult> => {
    const reqClient = rawClient;
    if (!reqClient) {
      throw new Error('GoodVibes client is not connected');
    }
    try {
      return await callRpcWithStepUp<TResult>(reqClient, method, params, undefined, options);
    } catch (err) {
      if (isStepUpCancelledError(err)) {
        throw err;
      }
      if (unmountedRef.current) {
        throw new StepUpCancelledError('View closed before passkey step-up completed.');
      }
      if (latestClientRef.current !== reqClient) {
        throw new StepUpCancelledError('Connection changed before passkey step-up completed.');
      }
      const paramSessionId = typeof params?.['sessionId'] === 'string' ? params['sessionId'] : undefined;
      const binding = resolveStepUpRpcBinding(reqClient, method, paramSessionId);
      const prompt = extractStepUpPrompt(err, {
        method: binding.method,
        path: binding.path,
        ...(binding.sessionId ? { sessionId: binding.sessionId } : {}),
      });
      if (!prompt) {
        throw err;
      }
      return new Promise<TResult>((resolve, reject) => {
        if (unmountedRef.current) {
          reject(new StepUpCancelledError('View closed before passkey step-up completed.'));
          return;
        }
        if (latestClientRef.current !== reqClient) {
          reject(new StepUpCancelledError('Connection changed before passkey step-up completed.'));
          return;
        }
        const prev = pendingRef.current;
        if (prev) {
          prev.reject(new StepUpCancelledError('Superseded by another passkey step-up request.'));
        }
        const entry: PendingStepUpCall = {
          client: reqClient,
          method,
          ...(params !== undefined ? { params } : {}),
          ...(options !== undefined ? { options } : {}),
          prompt,
          resolve: (val) => resolve(val as TResult),
          reject,
        };
        pendingRef.current = entry;
        setPending(entry);
      });
    }
  }, [rawClient]);

  const handleVerified = useCallback(async (assertion: string): Promise<void> => {
    const current = pendingRef.current;
    if (!current) return;
    if (unmountedRef.current || latestClientRef.current !== current.client) {
      pendingRef.current = null;
      if (!unmountedRef.current) setPending(null);
      current.reject(new StepUpCancelledError('Connection changed before passkey step-up completed.'));
      return;
    }
    let result: unknown;
    try {
      result = await callRpcWithStepUp(
        current.client,
        current.method,
        current.params,
        assertion,
        current.options,
      );
    } catch (err) {
      if (unmountedRef.current || pendingRef.current !== current || latestClientRef.current !== current.client) {
        return;
      }
      throw err;
    }
    if (unmountedRef.current || pendingRef.current !== current || latestClientRef.current !== current.client) {
      return;
    }
    pendingRef.current = null;
    setPending(null);
    current.resolve(result);
  }, []);

  const handleCancel = useCallback((): void => {
    const current = pendingRef.current;
    if (!current) return;
    pendingRef.current = null;
    setPending(null);
    current.reject(new StepUpCancelledError());
  }, []);

  return {
    callWithStepUp,
    pendingPrompt: pending?.prompt ?? null,
    handleVerified,
    handleCancel,
  };
}
