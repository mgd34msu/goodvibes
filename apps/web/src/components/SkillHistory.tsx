/** Every change of a skill, the newest first, with the way back to what it was before one of them. */
import { useState } from 'react';
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import { isUpToDate, useListReading } from '../lib/use-readings.ts';
import { useClientCalls, type Notify } from '../lib/use-client-calls.ts';
import { LoadMore } from './LoadMore.tsx';
import { ConfirmDialog } from './Overlays.tsx';
import { LoadStatusLine } from './LoadStatusLine.tsx';

interface SkillChange {
  readonly entryId: string;
  readonly seq: number;
  readonly action: string;
  readonly prevSha256: string | null;
  readonly nextSha256: string | null;
  readonly sourceTier?: string | null | undefined;
  readonly reason?: string | undefined;
  readonly createdAt: number;
}

export function SkillHistory({ client, news, skillId, project, name, isDbBacked, onRolledBack, onNotify }: {
  readonly client: GoodVibesClient | null;
  /** Another number whenever a skill changed. */
  readonly news: number | undefined;
  readonly skillId: string;
  /** Empty for a skill of all projects. */
  readonly project: string;
  readonly name: string;
  readonly isDbBacked: boolean;
  readonly onRolledBack: () => Promise<void>;
  readonly onNotify: Notify;
}) {
  const [goingBackTo, setGoingBackTo] = useState<SkillChange>();
  const { run } = useClientCalls(client, onNotify, () => setGoingBackTo(undefined));
  const { list: changes, reading, load } = useListReading<SkillChange & { readonly id: string }>(client, client !== null, news, async (call, { limit, offset }) => {
    // A service up to 4.4.0 gives no total
    const { entries = [], total = entries.length } = await call('skills.ledger', { skillId, project, limit, offset }) as { entries?: readonly SkillChange[]; total?: number };
    return { items: entries.map((entry) => ({ ...entry, id: entry.entryId })), total };
  }, true);

  const goBack = ({ entryId }: SkillChange): void => {
    void run((c) => c.call('skills.rollback', { entryId, actor: 'webui' }), async () => {
      await onRolledBack();
      load({ isChanged: true });
      onNotify(`"${name}" is again what it was before that change`, 'success');
    });
  };

  return (
    <div className="gv-dest-stack" style={{ gap: 6, marginTop: 8 }} data-testid={`skill-ledger-panel-${skillId}`}>
      <span className="gv-section-label">History{reading?.isShown ? ` (${changes.total})` : ''}</span>
      <LoadStatusLine reading={reading} what="The changes" onLoad={load} />
      {changes.items.length === 0 ? (
        isUpToDate(reading) && <div className="gv-muted" style={{ fontSize: 12 }}>No change was recorded yet.</div>
      ) : (
        <div className="gv-long-list">
          {changes.items.map((change) => (
            <div key={change.entryId} className="gv-row-between" data-row={change.entryId} style={{ fontSize: 12, gap: 8 }}>
              <div style={{ minWidth: 0 }}>
                <span className="gv-pill">#{change.seq}</span>{' '}
                <strong>{change.action}</strong>{' '}
                <span className="gv-muted">{new Date(change.createdAt).toLocaleString()}</span>
                {change.reason ? <div className="gv-muted" style={{ fontSize: 11 }}>{change.reason}</div> : null}
                <div className="gv-muted gv-mono" style={{ fontSize: 10 }}>
                  {change.entryId} · {change.prevSha256?.slice(0, 8) ?? '∅'} → {change.nextSha256?.slice(0, 8) ?? '∅'}
                </div>
              </div>
              {(isDbBacked || change.sourceTier === 'db') && change.action !== 'pre-rollback' && (
                <button type="button" className="gv-btn" aria-label={`Go back to before change ${change.seq} of ${name}`} onClick={() => setGoingBackTo(change)}>
                  Go Back
                </button>
              )}
            </div>
          ))}
          <LoadMore shown={changes.items.length} hasMore={changes.hasMore} onMore={changes.loadMore} />
        </div>
      )}
      <ConfirmDialog
        open={goingBackTo !== undefined}
        title="Go Back to Before This Change?"
        message={goingBackTo ? `"${name}" becomes what it was before change #${goingBackTo.seq} (${goingBackTo.action}). It is a draft then, until it is approved.` : ''}
        confirmLabel="Go Back"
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
