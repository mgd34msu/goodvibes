/** The key of an SSH host that nobody has trusted, and what can be done about it: trust it, or forget the old one first. */
import { useState } from 'react';
import { forgetSshKey } from '@goodvibes/client-runtime';
import { canForgetSshKey, SSH_FORGET_KEY_HELP, sshHostKeyHelp, sshHostKeyText, type SshHostKey } from '@goodvibes/contracts/ssh-runs';
import type { RunCall } from '../lib/use-client-calls.ts';
import { WARNING } from './FormField.tsx';
import { ConfirmDialog } from './Overlays.tsx';

export function SshHostKeyNote({ ask, hostId, host, hostKey, trustLabel, onTrust, onForgotten }: {
  readonly ask: RunCall;
  readonly hostId: string;
  /** What the person calls it. */
  readonly host: string;
  readonly hostKey: SshHostKey;
  readonly trustLabel: string;
  /** Settles once that is done or has failed. */
  readonly onTrust: () => Promise<unknown>;
  readonly onForgotten?: (() => void) | undefined;
}) {
  const [isAsking, setIsAsking] = useState(false);
  const [isBusy, setIsBusy] = useState(false);
  const text = sshHostKeyText(host, hostKey);
  const once = async (work: () => Promise<unknown>): Promise<void> => {
    if (isBusy) return;
    setIsBusy(true);
    await work();
    setIsBusy(false);
  };
  return (
    <div role="alert" style={{ ...WARNING, overflowWrap: 'anywhere' }}>
      <div>{text}</div>
      <div className="gv-muted">{sshHostKeyHelp(host, hostKey)}</div>
      {hostKey.known.length === 0 && <button type="button" className="gv-btn" disabled={isBusy} onClick={() => void once(onTrust)}>{trustLabel}</button>}
      {canForgetSshKey(hostKey) && <button type="button" className="gv-btn" disabled={isBusy} onClick={() => setIsAsking(true)}>Forget the old key…</button>}
      <ConfirmDialog
        open={isAsking}
        title={`Forget the old key of ${host}?`}
        message={`${text} ${SSH_FORGET_KEY_HELP}`}
        confirmLabel="Forget the old key"
        danger
        onCancel={() => setIsAsking(false)}
        onConfirm={() => {
          setIsAsking(false);
          void once(() => ask((c) => forgetSshKey(c, hostId), onForgotten));
        }}
      />
    </div>
  );
}
