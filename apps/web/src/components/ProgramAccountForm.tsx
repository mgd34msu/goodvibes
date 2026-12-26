/** The fields of the account of an outside program, as `@goodvibes/contracts` describes them for each program. */
import { useRef, type ReactNode } from 'react';
import { Plus, Trash2 } from 'lucide-react';
import {
  MAX_ACCOUNT_VALUE_CHARS,
  SAVED_FOR_OTHER,
  type AccountField,
  type AccountVariable,
  type ProgramAccountSettings,
} from '@goodvibes/contracts/programs';
import { draftedFields, type AccountDraft, type DraftProblems, type NewVariable, type VariableEdit } from '../lib/account-draft.ts';
import { SecretInput } from './SecretInput.tsx';

/** What the browser must not change or offer to keep. */
const AS_TYPED = { autoComplete: 'off', autoCapitalize: 'off', autoCorrect: 'off', spellCheck: false } as const;
const STORED = 'Stored. Type a new value to replace it.';

export function Switch(props: { readonly label: string; readonly isOn: boolean; readonly disabled?: boolean | undefined; readonly onChange: (isOn: boolean) => void }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={props.isOn}
      aria-label={props.label}
      className="gv-switch"
      style={{ flexShrink: 0 }}
      disabled={props.disabled}
      onClick={() => props.onChange(!props.isOn)}
    >
      <span className="gv-switch-thumb" />
    </button>
  );
}

function Row(props: { readonly label: string; readonly help?: string | undefined; readonly problem?: string | undefined; readonly children: ReactNode }) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
      <label style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
        <span>{props.label}</span>
        {props.children}
      </label>
      {props.problem && <span role="alert" style={{ color: 'var(--warn)', fontSize: 12 }}>{props.problem}</span>}
      {props.help && <span className="gv-muted" style={{ fontSize: 12 }}>{props.help}</span>}
    </div>
  );
}

export interface AccountFormProps {
  readonly account: ProgramAccountSettings;
  readonly draft: AccountDraft;
  readonly problems: DraftProblems;
  readonly onChange: (draft: AccountDraft) => void;
  /** At how many tokens Claude Code shortens a conversation as everything is set now. */
  readonly shortensAt?: number | 'off' | undefined;
}

function FieldControl({ field, form }: { readonly field: AccountField; readonly form: AccountFormProps }) {
  const { account, draft, problems, onChange, shortensAt } = form;
  const touched = draft.fields[field.id];
  const value = touched === undefined ? account.fields[field.id] ?? '' : touched ?? '';
  const isStored = field.kind === 'secret' && account.storedFields.includes(field.id);
  const set = (next: string | null): void => onChange({ ...draft, fields: { ...draft.fields, [field.id]: next } });
  const problem = problems.fields[field.id]
    ?? (account.fieldsForOther?.includes(field.id) && touched === undefined ? SAVED_FOR_OTHER : undefined);
  if (field.kind === 'choice') {
    return (
      <Row label={field.label} help={field.help} problem={problem}>
        <select className="gv-select" value={value} onChange={(event) => set(event.target.value)}>
          {field.choices?.map((choice) => <option key={choice.value} value={choice.value}>{choice.label}</option>)}
        </select>
      </Row>
    );
  }
  if (field.kind === 'long') {
    return (
      <Row label={field.label} help={field.help} problem={problem}>
        <textarea
          {...AS_TYPED}
          className="gv-input gv-mono"
          rows={4}
          maxLength={MAX_ACCOUNT_VALUE_CHARS}
          placeholder={field.example}
          value={value}
          onChange={(event) => set(event.target.value)}
        />
      </Row>
    );
  }
  const isDeleted = isStored && touched === null;
  const now = field.id === 'compactAt' && shortensAt !== undefined
    ? ` Now: ${shortensAt === 'off' ? 'it does not shorten by itself' : `at ${shortensAt} tokens`}.`
    : '';
  return (
    <Row label={field.label} help={`${field.help ?? ''}${now}`.trim()} problem={problem}>
      <span className="gv-row">
        <SecretInput
          {...AS_TYPED}
          className="gv-input gv-mono"
          style={{ flex: 1, minWidth: 0 }}
          isShown={field.kind !== 'secret' || Boolean(account.fields[field.id])}
          maxLength={MAX_ACCOUNT_VALUE_CHARS}
          placeholder={isDeleted ? 'Deleted when you save' : isStored ? STORED : field.example}
          value={value}
          onText={set}
        />
        {isStored && (
          <button type="button" className="gv-btn" onClick={() => set(isDeleted ? '' : null)}>{isDeleted ? 'Keep it' : 'Delete'}</button>
        )}
      </span>
    </Row>
  );
}

export function AccountFields(form: AccountFormProps) {
  return (
    <>
      {draftedFields(form.account, form.draft).map((field) => <FieldControl key={field.id} field={field} form={form} />)}
    </>
  );
}

export function AccountNameField({ account, draft, problems, onChange }: AccountFormProps) {
  return (
    <Row label="Name" problem={problems.name}>
      <input
        {...AS_TYPED}
        className="gv-input"
        value={draft.name ?? account.name}
        onChange={(event) => onChange({ ...draft, name: event.target.value })}
      />
    </Row>
  );
}

function VariableRow(props: {
  readonly name: string;
  readonly known?: AccountVariable | undefined;
  readonly value: string;
  readonly isSecret: boolean;
  readonly problem?: string | undefined;
  readonly onName?: ((name: string) => void) | undefined;
  readonly onEdit: (edit: VariableEdit) => void;
}) {
  const { name, known, value, isSecret, problem, onName, onEdit } = props;
  const isStored = known?.isStored === true;
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
      <div className="gv-row-wrap">
        {onName
          ? <input {...AS_TYPED} aria-label="Name of the variable" placeholder="NAME" className="gv-input gv-mono" style={{ flex: '1 1 150px', minWidth: 0 }} value={name} onChange={(event) => onName(event.target.value)} />
          : <code className="gv-mono" style={{ flex: '1 1 150px', minWidth: 0, overflowWrap: 'anywhere' }}>{name}</code>}
        <SecretInput
          {...AS_TYPED}
          aria-label={`Value of ${name || 'the variable'}`}
          className="gv-input gv-mono"
          style={{ flex: '2 1 180px', minWidth: 0 }}
          isShown={!isSecret || known?.value !== undefined}
          placeholder={isStored ? STORED : 'Value or op://...'}
          value={value}
          onText={(text) => onEdit({ value: text })}
        />
        <label className="gv-check-label" title={isStored ? 'Remove the variable and add it again to show its value.' : undefined}>
          <input type="checkbox" checked={isSecret} disabled={isStored} onChange={(event) => onEdit({ isSecret: event.target.checked })} />
          Secret
        </label>
        <button type="button" className="gv-icon-btn" aria-label={`Remove ${name || 'the variable'}`} onClick={() => onEdit({ isRemoved: true })}>
          <Trash2 size={14} />
        </button>
      </div>
      {problem && <span role="alert" style={{ color: 'var(--warn)', fontSize: 12 }}>{problem}</span>}
    </div>
  );
}

export function AccountVariables({ account, draft, problems, onChange }: AccountFormProps) {
  const nextKey = useRef(1);
  const edit = (name: string, change: VariableEdit): void =>
    onChange({ ...draft, variables: { ...draft.variables, [name]: { ...draft.variables[name], ...change } } });
  const editNew = (key: number, change: Partial<NewVariable>): void =>
    onChange({ ...draft, added: draft.added.map((row) => (row.key === key ? { ...row, ...change } : row)) });
  return (
    <>
      <span className="gv-muted" style={{ fontSize: 12 }}>
        The program is started with these. Secret values are stored encrypted and never shown again.
      </span>
      {account.variables.map((known) => {
        const typed = draft.variables[known.name] ?? {};
        return typed.isRemoved ? (
          <div key={known.name} className="gv-row-between" style={{ fontSize: 12 }}>
            <span className="gv-muted"><code className="gv-mono">{known.name}</code> is removed when you save.</span>
            <button type="button" className="gv-btn" onClick={() => edit(known.name, { isRemoved: false })}>Keep it</button>
          </div>
        ) : (
          <VariableRow
            key={known.name}
            name={known.name}
            known={known}
            value={typed.value ?? known.value ?? ''}
            isSecret={typed.isSecret ?? known.isSecret}
            problem={known.isForOther && !typed.value ? SAVED_FOR_OTHER : undefined}
            onEdit={(change) => edit(known.name, change)}
          />
        );
      })}
      {draft.added.map((row) => (
        <VariableRow
          key={row.key}
          name={row.name}
          value={row.value}
          isSecret={row.isSecret}
          problem={problems.added.get(row.key)}
          onName={(name) => editNew(row.key, { name })}
          onEdit={({ value, isSecret, isRemoved }) => {
            if (isRemoved) onChange({ ...draft, added: draft.added.filter(({ key }) => key !== row.key) });
            else editNew(row.key, { ...(value === undefined ? {} : { value }), ...(isSecret === undefined ? {} : { isSecret }) });
          }}
        />
      ))}
      <div className="gv-row">
        <button
          type="button"
          className="gv-btn"
          onClick={() => onChange({ ...draft, added: [...draft.added, { key: nextKey.current++, name: '', value: '', isSecret: true }] })}
        >
          <Plus size={12} /> Add a variable
        </button>
      </div>
    </>
  );
}
