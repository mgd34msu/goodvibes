import { useState } from 'react';
import { Pencil, Plus, Trash2 } from 'lucide-react';
import {
  aboutEnding,
  contractChange,
  contractRounds,
  draftOfCriteria,
  isContractOver,
  unchangeableReason,
  type ChangeableContract,
  type ContractAbout,
  type ContractChange as Change,
  type CriterionDraft,
} from '@goodvibes/client-runtime';
import { usePlaceState } from '../lib/page-place.ts';
import { useRowKeys } from '../lib/row-keys.ts';
import { ConfirmDialog } from './Overlays.tsx';

/** What a contract is about and its criteria, changing them, and ending it. */
export function ContractChange(props: {
  readonly contract: ChangeableContract;
  /** Whether it was saved. */
  readonly onSave: (change: Change) => Promise<boolean>;
  readonly onEnd: (how: 'cancel' | 'delete') => Promise<void>;
}) {
  const { contract, onSave, onEnd } = props;
  const [draft, setDraft] = usePlaceState<readonly CriterionDraft[] | undefined>(`typed.contracts.criteria ${contract.id}`, undefined);
  const [about, setAbout] = usePlaceState<ContractAbout>(`typed.contracts.about ${contract.id}`, contract);
  const rows = useRowKeys(draft?.length ?? 0);
  // As it was when the change began: what is changed elsewhere in the meantime stays.
  const [before, setBefore] = usePlaceState(`typed.contracts.before ${contract.id}`, contract);
  const [isSaving, setIsSaving] = useState(false);
  const [asked, setAsked] = useState<'cancel' | 'delete'>();
  const [isEnding, setIsEnding] = useState(false);
  const reason = unchangeableReason(contract);
  const isUsedUp = contract.fixRounds >= contract.maxFixRounds;
  const change = draft && contractChange(before, draft, about);
  const edit = (at: number, patch: Partial<CriterionDraft>): void => {
    setDraft((now) => now?.map((criterion, idx) => (idx === at ? { ...criterion, ...patch } : criterion)));
  };

  return (
    <section className="gv-dest-stack" aria-label="The contract">
      <div className="gv-row-between">
        <strong style={{ minWidth: 0, overflowWrap: 'anywhere' }}>{contract.title}</strong>
        <div className="gv-row">
          <span className={`gv-pill ${isUsedUp && !reason ? 'gv-pill-warn' : ''}`}>{contractRounds(contract)}</span>
          <button type="button" className="gv-icon-btn" aria-label="Delete Contract" title="Delete Contract" disabled={isEnding} onClick={() => setAsked('delete')}>
            <Trash2 size={13} />
          </button>
        </div>
      </div>
      {!isContractOver(contract) && (
        <div className="gv-row-wrap">
          {!draft && !reason && (
            <button
              type="button"
              className="gv-btn"
              onClick={() => {
                setBefore(contract);
                setAbout({ title: contract.title, goal: contract.goal });
                setDraft(draftOfCriteria(contract));
              }}
            >
              <Pencil size={13} /> Change contract
            </button>
          )}
          <button type="button" className="gv-btn" disabled={isEnding} onClick={() => setAsked('cancel')}>Cancel Contract</button>
        </div>
      )}
      {reason && <div className="gv-muted">{reason}</div>}
      {!draft && (
        <>
          <div style={{ overflowWrap: 'anywhere', whiteSpace: 'pre-wrap' }}>{contract.goal}</div>
          <div className="gv-section-label">Criteria ({contract.structuredCriteria.length})</div>
          <ul style={{ margin: 0, paddingLeft: 18, overflowWrap: 'anywhere' }}>
            {contract.structuredCriteria.map((criterion) => <li key={criterion.id}>{criterion.text}</li>)}
          </ul>
        </>
      )}
      {draft && change && (
        <form
          className="gv-dest-stack"
          onSubmit={(e) => {
            e.preventDefault();
            if (isSaving || change.problem) return;
            setIsSaving(true);
            void onSave(change).then((isSaved) => {
              setIsSaving(false);
              if (isSaved) setDraft(undefined);
            });
          }}
        >
          <div className="gv-muted">Saving gives the contract new rounds. Attempts that passed are judged again by criteria that are new or reworded. Attempts at work go on with what they were told.</div>
          <input
            className="gv-input"
            aria-label="Title of the contract"
            placeholder="Title"
            disabled={isSaving}
            value={about.title}
            onChange={(e) => setAbout({ ...about, title: e.target.value })}
          />
          <textarea
            className="gv-input"
            rows={3}
            aria-label="Goal of the contract"
            placeholder="What is to be reached"
            disabled={isSaving}
            value={about.goal}
            onChange={(e) => setAbout({ ...about, goal: e.target.value })}
          />
          <div className="gv-section-label">Criteria ({draft.filter(({ isDropped }) => !isDropped).length})</div>
          {draft.map((criterion, idx) => (
            <div key={criterion.id ?? rows.keys[idx]} className="gv-row">
              <textarea
                className="gv-input"
                rows={2}
                style={{ flex: 1, minWidth: 0, ...(criterion.isDropped ? { textDecoration: 'line-through', opacity: 0.6 } : {}) }}
                aria-label={criterion.id ? `Criterion ${idx + 1}` : 'New criterion'}
                placeholder="What has to be true when the work is done"
                autoFocus={!criterion.id && !criterion.text}
                disabled={criterion.isDropped || isSaving}
                value={criterion.text}
                onChange={(e) => edit(idx, { text: e.target.value })}
              />
              <button
                type="button"
                className="gv-btn"
                disabled={isSaving}
                aria-label={`${criterion.isDropped ? 'Keep' : 'Drop'} criterion ${idx + 1}`}
                onClick={() => {
                  if (criterion.id) {
                    edit(idx, { isDropped: !criterion.isDropped });
                    return;
                  }
                  rows.drop(idx);
                  setDraft(draft.filter((_, at) => at !== idx));
                }}
              >
                {criterion.isDropped ? 'Keep' : 'Drop'}
              </button>
            </div>
          ))}
          {change.problem && <div className="gv-text-danger" role="status">{change.problem}</div>}
          <div className="gv-row-wrap">
            <button type="button" className="gv-btn" disabled={isSaving} onClick={() => setDraft([...draft, { text: '', isDropped: false }])}>
              <Plus size={13} /> Add criterion
            </button>
            <button type="submit" className="gv-btn gv-btn-accent" disabled={isSaving || change.problem !== undefined}>
              {isSaving ? 'Saving…' : change.isEmpty ? 'Give new rounds' : 'Save'}
            </button>
            <button type="button" className="gv-btn" disabled={isSaving} onClick={() => setDraft(undefined)}>Cancel</button>
          </div>
        </form>
      )}
      <ConfirmDialog
        open={asked !== undefined}
        danger
        title={asked === 'cancel' ? 'Cancel Contract' : 'Delete Contract'}
        message={asked ? aboutEnding(contract, asked) : ''}
        confirmLabel={asked === 'cancel' ? 'Cancel It' : 'Delete It'}
        dismissLabel="Keep It"
        onCancel={() => setAsked(undefined)}
        onConfirm={() => {
          if (!asked) return;
          setAsked(undefined);
          setIsEnding(true);
          void onEnd(asked).finally(() => setIsEnding(false));
        }}
      />
    </section>
  );
}
