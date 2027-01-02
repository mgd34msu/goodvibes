/** Asks whether something is to be denied that a link denies, such as the one in a push notice. */
import type { RefObject } from 'react';
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import type { ConfirmDenyApprovalState } from '../app/useDeepLinks.ts';
import { resolvePushHostScope } from '../lib/push-scope.ts';
import { errMsg } from '../lib/rpc-helpers.ts';
import { isStepUpCancelledError } from '../lib/step-up-rpc.ts';
import type { Notify } from '../lib/use-client-calls.ts';
import { ConfirmDialog } from './Overlays.tsx';

export function DenyByLink({ pending, summary, isConnected, clientRef, activeEnvIdRef, hostEpochRef, call, onClose, onNotify }: {
  readonly pending: ConfirmDenyApprovalState;
  /** What the agent asks for. Undefined while it isn't known here. */
  readonly summary: string | undefined;
  readonly isConnected: boolean;
  readonly clientRef: RefObject<GoodVibesClient | null>;
  readonly activeEnvIdRef: RefObject<string>;
  /** Another number as soon as another machine is open. */
  readonly hostEpochRef: RefObject<number>;
  readonly call: <T>(method: string, params: Record<string, unknown>) => Promise<T>;
  readonly onClose: () => void;
  readonly onNotify: Notify;
}) {
  const deny = async (): Promise<void> => {
    if (!clientRef.current || !isConnected) return;
    onClose();
    if (hostEpochRef.current !== pending.hostEpoch) return;
    const activeScope = resolvePushHostScope(clientRef.current);
    const isHostMismatch = Boolean(
      (pending.targetEnvId && activeEnvIdRef.current !== pending.targetEnvId)
      || (pending.targetHostScope && activeScope && activeScope !== pending.targetHostScope)
      || (pending.targetHostScope && !activeScope),
    );
    if (isHostMismatch) {
      onNotify('Nothing was denied, as this was asked on another computer. Switch to it first.', 'info');
      return;
    }
    const reqEpoch = hostEpochRef.current;
    try {
      await call('approval.resolve', { approvalId: pending.approvalId, approved: false });
      if (hostEpochRef.current === reqEpoch) onNotify('Denied.', 'info');
    } catch (err) {
      if (hostEpochRef.current === reqEpoch && !isStepUpCancelledError(err)) onNotify(errMsg(err), 'error');
    }
  };
  return (
    <ConfirmDialog
      open
      title="Deny This?"
      message={summary === undefined
        ? 'The link you opened denies something the agent is asking you.'
        : `The link you opened denies what the agent is asking you: "${summary}".`}
      confirmLabel={isConnected ? 'Deny' : 'Connecting…'}
      confirmDisabled={!isConnected || !clientRef.current}
      danger
      onCancel={onClose}
      onConfirm={deny}
    />
  );
}
