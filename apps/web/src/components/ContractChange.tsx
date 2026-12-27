import { useState } from 'react';
import { Pencil, Plus } from 'lucide-react';
import {
  contractChange,
  contractRounds,
  draftOfCriteria,
  unchangeableReason,
  type ChangeableContract,
  type ContractChange as Change,
  type CriterionDraft,
} from '@goodvibes/client-runtime';
import { usePlaceState } from '../lib/page-place.ts';
import { useRowKeys } from '../lib/row-keys.ts';

/** The criteria of a contract, and changing them. */
export function ContractChange(props: {
  readonly contract: ChangeableContract;
  /** Whether it was saved. */
  readonly onSave: (change: Change) => Promise<boolean>;
}) {
  const { contract, onSave } = props;
  const [draft, setDraft] = usePlaceState<readonly CriterionDraft[] | undefined>(`typed.contracts.criteria ${contract.id}`, undefined);
  const rows = useRowKeys(draft?.length ?? 0);
  // As it was when the change began: what is changed elsewhere in the meantime stays.
  const [before, setBefore] = usePlaceState(`typed.contracts.before ${contract.id}`, contract);
  const [isSaving, setIsSaving] = useState(false);
  const reason = unchangeableReason(contract);
  const isUsedUp = contract.fixRounds >= contract.maxFixRounds;
  const change = draft && contractChange(before, draft);
  const edit = (at: number, patch: Partial<CriterionDraft>): void => {
    setDraft((now) => now?.map((criterion, idx) => (idx === at ? { ...criterion, ...patch } : criterion)));
  };

  return (
    <section className="gv-dest-stack" aria-label="Criteria of the contract">
      <div className="gv-row-between">
        <div className="gv-section-label">Criteria ({contract.structuredCriteria.length})</div>
        <div className="gv-row-wrap">
          <span className={`gv-pill ${isUsedUp && !reason ? 'gv-pill-warn' : ''}`}>{contractRounds(contract)}</span>
          {!draft && !reason && (
            <button
              type="button"
              className="gv-btn"
              onClick={() => {
                setBefore(contract);
                setDraft(draftOfCriteria(contract));
              }}
            >
              <Pencil size={13} /> Change contract
            </button>
          )}
        </div>
      </div>
      {reason && <div className="gv-muted">{reason}</div>}
      {!draft && (
        <ul style={{ margin: 0, paddingLeft: 18, overflowWrap: 'anywhere' }}>
          {contract.structuredCriteria.map((criterion) => <li key={criterion.id}>{criterion.text}</li>)}
        </ul>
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
          <div className="gv-muted">Saving gives the contract new rounds. Attempts that passed are judged again by criteria that are new or reworded.</div>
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
    </section>
  );
}
