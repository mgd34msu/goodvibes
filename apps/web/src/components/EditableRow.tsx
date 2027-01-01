/** One entry of a short list, with a button that opens its fields under it and one that deletes it. */
import type { ReactNode } from 'react';
import { Trash2 } from 'lucide-react';

/** One that is being changed, with what is typed for it. */
export interface Edited<Draft> {
  readonly id: string;
  readonly draft: Draft;
}

export function EditableRow({ id, name, form, isProblem, onEdit, onSave, onDelete, children }: {
  readonly id: string;
  /** What it is, for who hears the buttons read out. */
  readonly name: string;
  /** Its fields, while it is being changed. */
  readonly form: ReactNode;
  readonly isProblem: boolean;
  /** Opens the fields, and closes them again. */
  readonly onEdit: () => void;
  readonly onSave: () => void;
  readonly onDelete: () => void;
  readonly children: ReactNode;
}) {
  return (
    <div className="gv-dest-stack" data-row={id} style={{ gap: 6 }}>
      <div className="gv-row-between">
        <div className="gv-muted" style={{ fontSize: 12, minWidth: 0, overflowWrap: 'anywhere' }}>{children}</div>
        <div className="gv-row">
          <button type="button" className={`gv-btn ${form ? 'gv-btn-accent' : ''}`} aria-label={`Edit ${name}`} aria-expanded={Boolean(form)} onClick={onEdit}>Edit</button>
          <button type="button" className="gv-icon-btn" aria-label={`Delete ${name}`} onClick={onDelete}><Trash2 size={12} /></button>
        </div>
      </div>
      {form && (
        <div role="group" aria-label={`Change ${name}`} className="gv-dest-stack" style={{ gap: 8 }}>
          {form}
          <div className="gv-row-wrap">
            <button type="button" className="gv-btn gv-btn-accent" disabled={isProblem} onClick={onSave}>Save Changes</button>
            <button type="button" className="gv-btn" onClick={onEdit}>Cancel</button>
          </div>
        </div>
      )}
    </div>
  );
}
