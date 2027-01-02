/** What else a new issue on Jira or a new status of one holds: what Jira needs there, and what the person wants to add. */
import {
  jiraFieldHelp,
  jiraFieldsShown,
  jiraValueOf,
  toggledJiraOption,
  type JiraFieldValues,
  type JiraIssueField,
} from '@goodvibes/client-runtime';
import { AS_TYPED, COLUMN, Field } from './FormField.tsx';

const FULL = { width: '100%', minWidth: 0 } as const;
/** The browser has a field of its own for these, which shows how they are written. */
const OWN_INPUT: Readonly<Partial<Record<JiraIssueField['kind'], string>>> = { date: 'date', time: 'datetime-local' };

/** Several of what can be chosen: each stands there with a button to take it out again. */
function Choices({ field, label, value, onValue }: {
  readonly field: JiraIssueField;
  readonly label: string;
  readonly value: string;
  readonly onValue: (value: string) => void;
}) {
  const ids = value.split(',');
  const { options = [] } = field;
  const chosen = options.filter(({ id }) => ids.includes(id));
  return (
    <div role="group" aria-label={label} style={COLUMN}>
      <span>{label}</span>
      {chosen.length > 0 && (
        <span className="gv-row-wrap">
          {chosen.map(({ id, name }) => (
            <button key={id} type="button" className="gv-btn" style={{ overflowWrap: 'anywhere', whiteSpace: 'normal' }} aria-label={`Take out ${name}`} onClick={() => onValue(toggledJiraOption(value, id))}>
              {name} ×
            </button>
          ))}
        </span>
      )}
      {chosen.length < options.length && (
        <select className="gv-select" style={FULL} aria-label={`${label}: add one`} value="" onChange={(event) => onValue(toggledJiraOption(value, event.target.value))}>
          <option value="">{chosen.length > 0 ? 'Add another…' : 'Choose…'}</option>
          {options.filter(({ id }) => !ids.includes(id)).map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
        </select>
      )}
    </div>
  );
}

function OneField({ field, label, entered, onValue }: {
  readonly field: JiraIssueField;
  readonly label: string;
  readonly entered: string;
  readonly onValue: (value: string) => void;
}) {
  const { kind, options = [] } = field;
  if (kind === 'choices') return <Choices field={field} label={label} value={jiraValueOf(field, entered)} onValue={onValue} />;
  if (kind === 'choice') {
    return (
      <Field label={label}>
        <select className="gv-select" style={FULL} value={jiraValueOf(field, entered)} onChange={(event) => onValue(event.target.value)}>
          <option value="">Choose…</option>
          {options.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
        </select>
      </Field>
    );
  }
  if (kind === 'long') {
    return (
      <Field label={label}>
        <textarea className="gv-input" style={FULL} rows={3} value={entered} onChange={(event) => onValue(event.target.value)} />
      </Field>
    );
  }
  const own = OWN_INPUT[kind];
  return (
    <Field label={label} help={own ? undefined : jiraFieldHelp(field)}>
      <input
        {...(kind === 'text' ? {} : AS_TYPED)}
        type={own ?? 'text'}
        inputMode={kind === 'number' ? 'decimal' : undefined}
        className="gv-input"
        style={FULL}
        value={entered}
        onChange={(event) => onValue(event.target.value)}
      />
    </Field>
  );
}

export function JiraFields({ fields, isForStatus = false, values, added, onValue, onAdd }: {
  readonly fields: readonly JiraIssueField[];
  /** What Jira doesn't say it needs only stands there once it needs more than it said. */
  readonly isForStatus?: boolean | undefined;
  readonly values: JiraFieldValues;
  /** The IDs of those the person took in. */
  readonly added: readonly string[];
  readonly onValue: (id: string, value: string) => void;
  readonly onAdd: (id: string) => void;
}) {
  const { shown, others } = jiraFieldsShown(fields, values, added);
  return (
    <>
      {shown.map((field) => (
        <OneField
          key={field.id}
          field={field}
          label={field.isRequired || isForStatus ? field.name : `${field.name} (optional)`}
          entered={values[field.id] ?? ''}
          onValue={(value) => onValue(field.id, value)}
        />
      ))}
      {others.length > 0 && (
        <select className="gv-select" style={{ maxWidth: '100%', alignSelf: 'flex-start' }} aria-label="Fill in another field" value="" onChange={(event) => onAdd(event.target.value)}>
          <option value="">Another field…</option>
          {others.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
        </select>
      )}
    </>
  );
}
