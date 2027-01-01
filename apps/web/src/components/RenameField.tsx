/** The field for another name of a machine, below its row in a list. */
import { LONGEST_MACHINE_NAME, newNameFor } from '@goodvibes/client-runtime';
import { Field, Form } from './FormField.tsx';

export function RenameField({ of, help, typed, isOff = false, onType, onSave }: {
  /** What it is called now. */
  readonly of: string;
  readonly help: string;
  readonly typed: string;
  readonly isOff?: boolean | undefined;
  /** Nothing when the name stays as it is. */
  readonly onType: (typed: string | undefined) => void;
  readonly onSave: () => void;
}) {
  return (
    <Form onSubmit={() => { if (!isOff) onSave(); }}>
      <Field label={newNameFor(of)} help={help}>
        <span className="gv-row">
          <input className="gv-input" style={{ flex: 1, minWidth: 0 }} autoFocus maxLength={LONGEST_MACHINE_NAME} value={typed} onChange={(event) => onType(event.target.value)} />
          <button type="submit" className="gv-btn gv-btn-accent" disabled={isOff}>Save</button>
          <button type="button" className="gv-btn" onClick={() => onType(undefined)}>Leave it</button>
        </span>
      </Field>
    </Form>
  );
}
