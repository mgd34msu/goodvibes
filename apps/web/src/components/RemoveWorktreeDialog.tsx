import { useEffect, useState } from 'react';
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import { worktreeName, type WorktreeLoss } from '@goodvibes/contracts';
import { errMsg } from '../lib/rpc-helpers.ts';
import { isStepUpCancelledError } from '../lib/step-up-rpc.ts';
import { ConfirmDialog } from './Overlays.tsx';

export interface WorktreeToRemove {
  readonly path: string;
  readonly branch: string;
  /** The folder the list was read in. */
  readonly cwd: string;
}

/** Says what would be lost with a worktree, and removes it once that is confirmed. */
export function RemoveWorktreeDialog(props: {
  readonly target: WorktreeToRemove;
  readonly client: GoodVibesClient;
  /** Without a text when nothing was removed. */
  readonly onClose: (removed?: string) => void;
}) {
  const { target, client } = props;
  const [loss, setLoss] = useState<WorktreeLoss | null>(null);
  const [error, setError] = useState('');
  const [removing, setRemoving] = useState(false);
  const [looks, setLooks] = useState(0);
  const name = worktreeName(target);

  useEffect(() => {
    let wanted = true;
    setLoss(null);
    client.call<WorktreeLoss>('git.worktree.inspect', { repoRoot: target.cwd, worktreePath: target.path }).then(
      (found) => { if (wanted) setLoss(found); },
      (err: unknown) => { if (wanted) setError(errMsg(err)); },
    );
    return () => { wanted = false; };
  }, [client, target, looks]);

  const remove = async (): Promise<void> => {
    if (!loss || removing) return;
    setRemoving(true);
    setError('');
    try {
      await client.call('git.worktree.remove', { repoRoot: target.cwd, worktreePath: target.path, confirmed: loss.state });
      props.onClose(`Removed ${name}`);
    } catch (err) {
      if (!isStepUpCancelledError(err)) setError(errMsg(err));
      setRemoving(false);
      setLooks((n) => n + 1);
    }
  };

  const isLost = loss !== null && loss.lost.length > 0;
  return (
    <ConfirmDialog
      open
      title="Remove Worktree?"
      message={loss === null
        ? error ? `Can't remove ${name}.` : `Checking what is in ${name}…`
        : isLost ? `This is only in ${name}, and is lost for good when you remove it:` : `Nothing is lost when you remove ${name}.`}
      confirmLabel={removing ? 'Removing…' : isLost ? 'Remove Anyway' : 'Remove Worktree'}
      confirmDisabled={loss === null || removing}
      danger
      onCancel={() => props.onClose()}
      onConfirm={() => void remove()}
    >
      {isLost && (
        <ul style={{ margin: '0 0 12px', paddingLeft: 18, fontSize: 13, overflowWrap: 'anywhere' }}>
          {loss.lost.map((line) => <li key={line}>{line}</li>)}
        </ul>
      )}
      {loss?.notes.map((note) => <p key={note} className="gv-muted" style={{ margin: '0 0 8px', fontSize: 12, overflowWrap: 'anywhere' }}>{note}</p>)}
      {error && <p role="alert" className="gv-text-danger" style={{ margin: '0 0 12px', fontSize: 13, overflowWrap: 'anywhere' }}>{error}</p>}
    </ConfirmDialog>
  );
}
