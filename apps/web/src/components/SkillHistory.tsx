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
  /** What going back to before it does to the skill there is now. Missing where that can't be done. */
  readonly goingBack?: 'restores' | 'deletes' | undefined;
  readonly reason?: string | undefined;
  readonly createdAt: number;
}

export function SkillHistory({ client, news, skillId, project, name, isDbBacked, onChanged, onNotify }: {
  readonly client: GoodVibesClient | null;
  /** Another number whenever a skill changed. */
  readonly news: number | undefined;
  readonly skillId: string;
  /** Empty for a skill of all projects. */
  readonly project: string;
  readonly name: string;
  readonly isDbBacked: boolean;
  readonly onChanged: (isDeleted: boolean) => Promise<void>;
  readonly onNotify: Notify;
}) {
  const [goingBackTo, setGoingBackTo] = useState<SkillChange>();
  const [isFromPlugin, setIsFromPlugin] = useState(false);
  const { run } = useClientCalls(client, onNotify, () => setGoingBackTo(undefined));
  const { list: changes, reading, load } = useListReading<SkillChange & { readonly id: string }>(client, client !== null, news, async (call, { limit, offset }) => {
    // A service up to 4.4.0 gives no total
    const { entries = [], total = entries.length, isFromPlugin: isPlugins = false } = await call('skills.ledger', { skillId, project, limit, offset }) as {
      entries?: readonly SkillChange[]; total?: number; isFromPlugin?: boolean;
    };
    setIsFromPlugin(isPlugins);
    return { items: entries.map((entry) => ({ ...entry, id: entry.entryId })), total };
  }, true);

  const goBack = ({ entryId }: SkillChange): void => {
    void run((c) => c.call<{ readonly skill: object | null }>('skills.rollback', { entryId, actor: 'webui' }), async ({ skill }) => {
      onNotify(skill ? `"${name}" is a draft with the text from before that change` : `Deleted skill ${name}`, skill ? 'success' : 'info');
      if (skill) load({ isChanged: true });
      await onChanged(!skill);
    });
  };
  const isDeleting = goingBackTo?.goingBack === 'deletes';

  return (
    <div className="gv-dest-stack" style={{ gap: 6, marginTop: 8 }} data-testid={`skill-ledger-panel-${skillId}`}>
      <span className="gv-section-label">History{reading?.isShown ? ` (${changes.total})` : ''}</span>
      {!isDbBacked && <div className="gv-muted" style={{ fontSize: 12 }}>This skill is a file. GoodVibes notes when it changes, and you change it back in the file.</div>}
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
              {change.goingBack && (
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
        message={goingBackTo ? (isDeleting
          ? `There was no skill "${name}" before change #${goingBackTo.seq} (${goingBackTo.action}). Going back deletes it for good, with its history.`
          : `"${name}" gets the text it had before change #${goingBackTo.seq} (${goingBackTo.action})${isFromPlugin ? ', until its plugin brings a new one' : ''}. It is a draft then, until you approve it.`) : ''}
        confirmLabel={isDeleting ? 'Delete Skill' : 'Go Back'}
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
