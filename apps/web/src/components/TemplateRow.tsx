/** A saved template in the list of the library: sending it, changing it in its row, and deleting it. */
import { memo } from 'react';
import { Pencil, Trash2 } from 'lucide-react';
import type { SavedTemplate } from '@goodvibes/client-runtime';
import { textBlocks } from './TextInBlocks.tsx';

/** What is typed for a saved template, which is kept as it was when that began. */
export interface TemplateEdit {
  readonly template: SavedTemplate;
  readonly name: string;
  readonly body: string;
}
/** Those that are open, by the ID of the template. */
export type TemplateEdits = Readonly<Record<string, TemplateEdit>>;

export const editOf = (template: SavedTemplate): TemplateEdit => ({ template, name: template.name, body: template.body });
export const isTouched = ({ template, name, body }: TemplateEdit): boolean => name !== template.name || body !== template.body;

/** What stays open once `sent` is saved: nothing, unless more was typed meanwhile. */
export function editsAfter(edits: TemplateEdits, sent: TemplateEdit, saved: SavedTemplate): TemplateEdits {
  const { [sent.template.id]: now, ...others } = edits;
  if (!now || (now.name === sent.name && now.body === sent.body)) return others;
  return { ...edits, [sent.template.id]: { ...now, template: saved } };
}

interface RowProps {
  readonly template: SavedTemplate;
  /** The project it is for, when that is known. */
  readonly projectName: string | undefined;
  /** What is typed for it, while its form is open. */
  readonly edit: TemplateEdit | undefined;
  /** It is no longer in the list, but there are changes for it that weren't saved. */
  readonly isDeleted: boolean;
  /** Its form was opened with a press just now. */
  readonly isBegun: boolean;
  readonly isSaving: boolean;
  readonly onSend: (template: SavedTemplate) => void;
  readonly onEdit: (template: SavedTemplate) => void;
  readonly onDelete: (template: SavedTemplate) => void;
  readonly onChange: (edit: TemplateEdit) => void;
  readonly onSave: (edit: TemplateEdit) => void;
  readonly onCancel: (id: string) => void;
}

/**
 * Drawn again only when something about it changes: there can be many of them, and each letter that is typed on the page asks for it.
 * Only those in view are laid out, and of a long text only what is in view.
 */
export const TemplateRow = memo(function TemplateRow(props: RowProps) {
  const { template, projectName, edit, isDeleted } = props;
  const { id, name, body, variables } = template;
  return (
    <div className="gv-card" data-row={id} style={{ contentVisibility: 'auto', containIntrinsicSize: 'auto 120px' }}>
      {isDeleted ? (
        <span>{`"${name}" was deleted while you were changing it. If you save your changes, it is in the list again.`}</span>
      ) : (
        <div className="gv-row-between" style={{ flexWrap: 'wrap' }}>
          <div className="gv-row-wrap" style={{ minWidth: 0, flex: '1 1 140px' }}>
            <strong className="gv-truncate">{name}</strong>
            {template.projectId && <span className="gv-pill gv-truncate" style={{ display: 'block' }}>{projectName === undefined ? 'Another project' : `Only ${projectName}`}</span>}
          </div>
          <div className="gv-row">
            <button type="button" className="gv-btn" onClick={() => props.onSend(template)}>{variables.length > 0 ? 'Fill In and Send' : 'Send in Chat'}</button>
            {!edit && (
              <button type="button" className="gv-icon-btn" title="Edit template" aria-label={`Edit template ${name}`} onClick={() => props.onEdit(template)}><Pencil size={13} /></button>
            )}
            <button type="button" className="gv-icon-btn" title="Delete template" aria-label={`Delete template ${name}`} onClick={() => props.onDelete(template)}><Trash2 size={13} /></button>
          </div>
        </div>
      )}
      {edit ? <TemplateForm {...props} edit={edit} /> : <pre className="gv-code gv-text-blocks">{textBlocks(body)}</pre>}
    </div>
  );
});

function TemplateForm({ edit, isBegun, isSaving, onChange, onSave, onCancel }: Pick<RowProps, 'isBegun' | 'isSaving' | 'onChange' | 'onSave' | 'onCancel'> & { readonly edit: TemplateEdit }) {
  const { template, name, body } = edit;
  return (
    <div className="gv-dest-stack" data-kept role="group" aria-label={`Changes to ${template.name}`} style={{ gap: 8 }}>
      <input className="gv-input" autoFocus={isBegun} aria-label="Name of the template" placeholder="Template name" value={name} onChange={(e) => onChange({ ...edit, name: e.target.value })} />
      <textarea className="gv-input" rows={10} aria-label="The prompt" placeholder="The prompt" value={body} onChange={(e) => onChange({ ...edit, body: e.target.value })} />
      <div className="gv-row-wrap">
        <button type="button" className="gv-btn gv-btn-accent" disabled={isSaving || !isTouched(edit) || !name.trim() || !body.trim()} onClick={() => onSave(edit)}>
          {isSaving ? 'Saving…' : 'Save Changes'}
        </button>
        <button type="button" className="gv-btn" onClick={() => onCancel(template.id)}>Cancel</button>
      </div>
    </div>
  );
}
