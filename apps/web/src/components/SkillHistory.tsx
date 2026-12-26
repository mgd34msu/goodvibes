/** Every change of a skill, the newest first, with the way back to what it was before one of them. */
import { useEffect, useState } from 'react';
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import { useClientCalls, type Notify } from '../lib/use-client-calls.ts';
import { usePagedList } from '../lib/use-paged-list.ts';
import { ListEnd } from './ListEnd.tsx';
import { ConfirmDialog } from './Overlays.tsx';

interface SkillChange {
  readonly entryId: string;
  readonly seq: number;
  readonly action: string;
  readonly prevSha256: string | null;
  readonly nextSha256: string | null;
  readonly sourceTier?: string | null | undefined;
  readonly actor: string;
  readonly reason?: string | undefined;
  readonly createdAt: number;
}

export function SkillHistory({ client, skillId, project, name, isDbBacked, onRolledBack, onNotify }: {
  readonly client: GoodVibesClient | null;
  readonly skillId: string;
  /** Empty for a skill of all projects. */
  readonly project: string;
  readonly name: string;
  readonly isDbBacked: boolean;
  readonly onRolledBack: () => Promise<void>;
  readonly onNotify: Notify;
}) {
  const [isRead, setIsRead] = useState(false);
  const [goingBackTo, setGoingBackTo] = useState<SkillChange>();
  const { run, tellError } = useClientCalls(client, onNotify, () => setGoingBackTo(undefined));
  const changes = usePagedList<SkillChange & { readonly id: string }>(client, async (c, { limit, offset }) => {
    // A service up to 4.4.0 gives no total
    const { entries = [], total = entries.length } = await c.call<{ entries?: readonly SkillChange[]; total?: number }>('skills.ledger', { skillId, project, limit, offset });
    return { items: entries.map((entry) => ({ ...entry, id: entry.entryId })), total };
  }, tellError);
  const load = (): Promise<void> => changes.reload().then((isShown) => { if (isShown) setIsRead(true); }, tellError);
  useEffect(() => { void load(); }, [client, skillId, project]);

  const goBack = ({ entryId }: SkillChange): void => {
    void run((c) => c.call('skills.rollback', { entryId, actor: 'webui' }), async () => {
      await onRolledBack();
      await load();
      onNotify(`Rolled back skill ${name} (${entryId})`, 'success');
    });
  };

  return (
    <div className="gv-dest-stack" style={{ gap: 6, marginTop: 8 }} data-testid={`skill-ledger-panel-${skillId}`}>
      <div className="gv-row-between">
        <span className="gv-section-label">History{isRead ? ` (${changes.total})` : ''}</span>
        <button type="button" className="gv-btn" onClick={() => void load()}>Refresh</button>
      </div>
      {changes.items.length === 0 ? (
        <div className="gv-muted" style={{ fontSize: 12 }}>{isRead ? 'No change was recorded yet.' : 'Loading…'}</div>
      ) : (
        <div className="gv-long-list">
          {changes.items.map((change) => (
            <div key={change.entryId} className="gv-row-between" style={{ fontSize: 12, gap: 8 }}>
              <div style={{ minWidth: 0 }}>
                <span className="gv-pill">#{change.seq}</span>{' '}
                <strong>{change.action}</strong>{' '}
                <span className="gv-muted">by {change.actor} · {new Date(change.createdAt).toLocaleString()}</span>
                {change.reason ? <div className="gv-muted" style={{ fontSize: 11 }}>{change.reason}</div> : null}
                <div className="gv-muted gv-mono" style={{ fontSize: 10 }}>
                  {change.entryId} · {change.prevSha256?.slice(0, 8) ?? '∅'} → {change.nextSha256?.slice(0, 8) ?? '∅'}
                </div>
              </div>
              {(isDbBacked || change.sourceTier === 'db') && change.action !== 'pre-rollback' && (
                <button type="button" className="gv-btn" aria-label={`Rollback skill ${name} to entry ${change.entryId}`} onClick={() => setGoingBackTo(change)}>
                  Rollback
                </button>
              )}
            </div>
          ))}
          <ListEnd shown={changes.items.length} hasMore={changes.hasMore} onMore={changes.loadMore} />
        </div>
      )}
      <ConfirmDialog
        open={goingBackTo !== undefined}
        title="Rollback Skill?"
        message={goingBackTo ? `"${name}" becomes what it was before change #${goingBackTo.seq} (${goingBackTo.action}). It is a draft then, until it is approved.` : ''}
        confirmLabel="Rollback"
        danger
        onCancel={() => setGoingBackTo(undefined)}
        onConfirm={() => {
          const change = goingBackTo;
          setGoingBackTo(undefined);
          if (change) goBack(change);
        }}
      />
    </div>
  );
}
