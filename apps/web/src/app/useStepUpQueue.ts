import { useCallback, useRef, useState, type RefObject } from 'react';
import { relayBase64UrlDecode, type GoodVibesClient } from '@goodvibes/client-runtime';
import {
  encodeWebAuthnStepUpAssertion,
  mintStepUpChallenge,
  nextStepUpPromptId,
  untilRunning,
  type CallRpcWithStepUpOptions,
  type StepUpAssertionPayload,
  type StepUpChallengeContext,
  type StepUpChallengePrompt,
  type StepUpRpcClient,
} from '../lib/step-up-rpc.ts';
import { useStepUpRpc } from '../lib/use-step-up-rpc.ts';

export interface WebAuthnStepUpRequest {
  readonly method: string;
  readonly path: string;
  readonly sessionId?: string | undefined;
}

/**
 * Mint a request-bound WebAuthn step-up challenge from the daemon and sign it with
 * a registered passkey via `navigator.credentials.get(...)`, returning the base64url
 * payload for `x-goodvibes-stepup-assertion` / `stepUpAssertion`.
 */
export async function performWebAuthnStepUpAssertion(
  client: StepUpRpcClient,
  request: WebAuthnStepUpRequest,
): Promise<string> {
  if (typeof navigator === 'undefined' || !navigator.credentials?.get) {
    throw new Error('WebAuthn passkey step-up is unavailable in this browser.');
  }
  const challenge = await mintStepUpChallenge(client, request);
  const challengeBytes = relayBase64UrlDecode(challenge.challenge);
  const allowCredentials: PublicKeyCredentialDescriptor[] | undefined = challenge.allowCredentialIds?.map((id) => {
    const rawId = relayBase64UrlDecode(id);
    const idBuf = new ArrayBuffer(rawId.byteLength);
    new Uint8Array(idBuf).set(rawId);
    return { type: 'public-key', id: idBuf };
  });
  const challengeBuf = new ArrayBuffer(challengeBytes.byteLength);
  new Uint8Array(challengeBuf).set(challengeBytes);
  const cred = await navigator.credentials.get({
    publicKey: {
      challenge: challengeBuf,
      ...(challenge.rpId ? { rpId: challenge.rpId } : {}),
      ...(allowCredentials && allowCredentials.length > 0 ? { allowCredentials } : {}),
      userVerification: 'required',
      timeout: challenge.timeoutMs ?? 60_000,
    },
  });
  if (!cred || cred.type !== 'public-key') {
    throw new Error('Passkey step-up assertion was cancelled.');
  }
  const pk = cred as PublicKeyCredential;
  return encodeWebAuthnStepUpAssertion(pk);
}

/** A machine that isn't open, on which something is done from here all the same. */
export interface OtherMachine {
  readonly name: string;
  /** Whether it is still reached over the client that asks. */
  readonly isCurrent: () => boolean;
}

export interface PendingGlobalStepUpEntry {
  readonly promptId: string;
  readonly client: GoodVibesClient;
  /** Whether the machine it was asked for is still there, and still open when it was. */
  readonly isCurrent: () => boolean;
  readonly prompt: StepUpChallengePrompt;
  readonly retryWithAssertion: StepUpChallengeContext['retryWithAssertion'];
  readonly resolve: (value: StepUpAssertionPayload | null | undefined) => void;
}

/** Opens the question, for the machine that is open or for another one. */
export type AskForPasskey = (ctx: StepUpChallengeContext, other?: OtherMachine) => Promise<StepUpAssertionPayload | null | undefined>;

export interface UseStepUpQueueParams {
  readonly activeClientState: GoodVibesClient | null;
  readonly rawClientRef: RefObject<GoodVibesClient | null>;
  readonly activeEnvIdRef: RefObject<string>;
  readonly hostEpochRef: RefObject<number>;
}

export interface UseStepUpQueueResult {
  readonly callWithStepUp: <TResult = unknown>(
    method: string,
    params?: Record<string, unknown>,
    options?: CallRpcWithStepUpOptions,
  ) => Promise<TResult>;
  readonly requestGlobalStepUpAssertion: AskForPasskey;
  readonly cancelAllGlobalStepUps: () => void;
  readonly activeGlobalStepUp: PendingGlobalStepUpEntry | null;
  readonly activeGlobalStepUpMatchesHost: boolean;
  readonly activeStepUpPrompt: StepUpChallengePrompt | null;
  readonly handleActiveStepUpVerified: (assertion: string, verifiedPromptId?: string) => Promise<void>;
  readonly handleActiveStepUpCancel: (rawCancelledPromptId?: string) => void;
}

export function useStepUpQueue(params: UseStepUpQueueParams): UseStepUpQueueResult {
  const {
    activeClientState,
    rawClientRef,
    activeEnvIdRef,
    hostEpochRef,
  } = params;

  const globalStepUpQueueRef = useRef<PendingGlobalStepUpEntry[]>([]);
  const [activeGlobalStepUp, setActiveGlobalStepUp] = useState<PendingGlobalStepUpEntry | null>(null);
  const {
    callWithStepUp,
    pendingPrompt: appPendingStepUpPrompt,
    handleVerified: handleAppStepUpVerified,
    handleCancel: handleAppStepUpCancel,
    cancelAll: cancelAllAppStepUps,
  } = useStepUpRpc(activeClientState);

  const requestGlobalStepUpAssertion = useCallback(
    (ctx: StepUpChallengeContext, other?: OtherMachine): Promise<StepUpAssertionPayload | null | undefined> => {
      const boundEnvId = activeEnvIdRef.current;
      const boundHostEpoch = hostEpochRef.current;
      const isCurrent = other?.isCurrent ?? ((): boolean => (
        ctx.client === rawClientRef.current && boundEnvId === activeEnvIdRef.current && boundHostEpoch === hostEpochRef.current
      ));
      // What was asked of a machine that was open before never opens a question on the one that is open now.
      if (!isCurrent()) return Promise.resolve(null);
      return new Promise<StepUpAssertionPayload | null | undefined>((resolve) => {
        const promptId = nextStepUpPromptId();
        const entry: PendingGlobalStepUpEntry = {
          promptId,
          client: ctx.client,
          isCurrent,
          prompt: {
            ...ctx.prompt,
            promptId,
            ...(other ? { machine: other.name } : {}),
          },
          retryWithAssertion: ctx.retryWithAssertion,
          resolve,
        };
        globalStepUpQueueRef.current.push(entry);
        if (globalStepUpQueueRef.current.length === 1) {
          setActiveGlobalStepUp(entry);
        }
      });
    },
    [activeEnvIdRef, hostEpochRef, rawClientRef],
  );

  const handleGlobalStepUpVerified = useCallback(
    async (entry: PendingGlobalStepUpEntry, assertion: string, verifiedPromptId?: string): Promise<void> => {
      const normalizedVerifiedId = typeof verifiedPromptId === 'string' ? verifiedPromptId : undefined;
      if (normalizedVerifiedId !== undefined && entry.promptId !== normalizedVerifiedId) {
        return;
      }
      // Re-verify active host identity, epoch, and queue head before retrying the privileged RPC
      if (!entry.isCurrent() || globalStepUpQueueRef.current[0] !== entry) {
        const staleIdx = globalStepUpQueueRef.current.indexOf(entry);
        if (staleIdx !== -1) {
          globalStepUpQueueRef.current.splice(staleIdx, 1);
          setActiveGlobalStepUp(globalStepUpQueueRef.current[0] ?? null);
        }
        entry.resolve(null);
        return;
      }
      try {
        await untilRunning((onRunning) => entry.retryWithAssertion(assertion, onRunning));
      } catch (err) {
        if (globalStepUpQueueRef.current[0] !== entry || !entry.isCurrent()) return;
        throw err;
      }
      const idx = globalStepUpQueueRef.current.indexOf(entry);
      if (idx !== -1) {
        globalStepUpQueueRef.current.splice(idx, 1);
        setActiveGlobalStepUp(globalStepUpQueueRef.current[0] ?? null);
        entry.resolve(undefined);
      }
    },
    [],
  );

  const handleGlobalStepUpCancel = useCallback((entry: PendingGlobalStepUpEntry, cancelledPromptId?: string): void => {
    const normalizedCancelledId = typeof cancelledPromptId === 'string' ? cancelledPromptId : undefined;
    if (normalizedCancelledId !== undefined && entry.promptId !== normalizedCancelledId) {
      return;
    }
    const idx = globalStepUpQueueRef.current.indexOf(entry);
    if (idx !== -1) {
      globalStepUpQueueRef.current.splice(idx, 1);
      setActiveGlobalStepUp(globalStepUpQueueRef.current[0] ?? null);
      entry.resolve(null);
    }
  }, []);

  const cancelAllGlobalStepUps = useCallback((): void => {
    const pending = globalStepUpQueueRef.current.splice(0, globalStepUpQueueRef.current.length);
    setActiveGlobalStepUp(null);
    for (const entry of pending) {
      entry.resolve(null);
    }
    cancelAllAppStepUps('Connection changed before passkey step-up completed.');
  }, [cancelAllAppStepUps]);

  const activeGlobalStepUpMatchesHost = activeGlobalStepUp?.isCurrent() === true;
  const activeStepUpPrompt = (activeGlobalStepUpMatchesHost ? activeGlobalStepUp?.prompt : null) ?? appPendingStepUpPrompt;

  const handleActiveStepUpVerified = useCallback(async (assertion: string, verifiedPromptId?: string): Promise<void> => {
    if (activeGlobalStepUp && activeGlobalStepUpMatchesHost) {
      await handleGlobalStepUpVerified(activeGlobalStepUp, assertion, verifiedPromptId);
      return;
    }
    await handleAppStepUpVerified(assertion, verifiedPromptId);
  }, [activeGlobalStepUp, activeGlobalStepUpMatchesHost, handleAppStepUpVerified, handleGlobalStepUpVerified]);

  const handleActiveStepUpCancel = useCallback((rawCancelledPromptId?: string): void => {
    const cancelledPromptId = typeof rawCancelledPromptId === 'string' ? rawCancelledPromptId : undefined;
    if (activeGlobalStepUp && activeGlobalStepUpMatchesHost) {
      handleGlobalStepUpCancel(activeGlobalStepUp, cancelledPromptId);
      return;
    }
    handleAppStepUpCancel(cancelledPromptId);
  }, [activeGlobalStepUp, activeGlobalStepUpMatchesHost, handleAppStepUpCancel, handleGlobalStepUpCancel]);

  return {
    callWithStepUp,
    requestGlobalStepUpAssertion,
    cancelAllGlobalStepUps,
    activeGlobalStepUp,
    activeGlobalStepUpMatchesHost,
    activeStepUpPrompt,
    handleActiveStepUpVerified,
    handleActiveStepUpCancel,
  };
}
