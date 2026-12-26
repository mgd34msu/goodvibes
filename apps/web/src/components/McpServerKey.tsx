/** What an MCP server gets to let the user in: a key for an address, variables for a local program. */
import { useState, type FormEvent } from 'react';
import { X } from 'lucide-react';
import {
  NEW_VARIABLE,
  variableChanges,
  variableDrafts,
  type McpServerSignIn as SignInOfServer,
  type McpServerVariable,
  type McpVariableDraft,
} from '@goodvibes/contracts/programs';
import { emptiedSince } from '../lib/typed-text.ts';
import { useRowKeys } from '../lib/row-keys.ts';
import { SecretInput } from './SecretInput.tsx';

const AS_TYPED = { autoCapitalize: 'off', autoCorrect: 'off', spellCheck: false } as const;
const SAVED = 'Saved. Type a new one to replace it.';
const COLUMN = { display: 'flex', flexDirection: 'column', gap: 6 } as const;

export function McpKeyFields(props: {
  readonly value: string;
  readonly header: string;
  readonly placeholder: string;
  readonly onValue: (value: string) => void;
  readonly onHeader: (header: string) => void;
}) {
  return (
    <>
      <input
        {...AS_TYPED}
        className="gv-input"
        type="password"
        autoComplete="new-password"
        aria-label="Key"
        placeholder={props.placeholder}
        value={props.value}
        onChange={(e) => props.onValue(e.target.value)}
      />
      <input
        {...AS_TYPED}
        className="gv-input"
        autoComplete="off"
        aria-label="Header for the key"
        placeholder="Header for the key (empty: Authorization: Bearer)"
        value={props.header}
        onChange={(e) => props.onHeader(e.target.value)}
      />
    </>
  );
}

export function McpVariableFields(props: {
  readonly drafts: readonly McpVariableDraft[];
  readonly onChange: (drafts: readonly McpVariableDraft[]) => void;
}) {
  const { drafts, onChange } = props;
  const rows = useRowKeys(drafts.length);
  const change = (at: number, part: Partial<McpVariableDraft>): void => onChange(drafts.map((one, i) => (i === at ? { ...one, ...part } : one)));
  return (
    <div style={COLUMN}>
      {drafts.map((draft, at) => {
        const name = draft.saved?.name ?? draft.name;
        const called = name || `variable ${at + 1}`;
        return (
          // Removed ones that were saved stay to be taken back.
          <div key={rows.keys[at]} className="gv-row-wrap">
            {draft.saved ? (
              <code style={{ flex: '1 1 120px', minWidth: 0, overflowWrap: 'anywhere', ...(draft.isRemoved ? { textDecoration: 'line-through' } : {}) }}>{name}</code>
            ) : (
              <input
                {...AS_TYPED}
                className="gv-input gv-mono"
                style={{ flex: '1 1 120px', minWidth: 0 }}
                autoComplete="off"
                aria-label={`Name of ${called}`}
                placeholder="Name"
                value={draft.name}
                onChange={(e) => change(at, { name: e.target.value })}
              />
            )}
            <SecretInput
              {...AS_TYPED}
              className="gv-input"
              style={{ flex: '1 1 140px', minWidth: 0 }}
              isShown={!draft.isSecret}
              autoComplete={draft.isSecret ? 'new-password' : 'off'}
              aria-label={`Value of ${called}`}
              placeholder={draft.isRemoved ? 'Removed when you save' : draft.saved && draft.saved.value === undefined ? SAVED : 'Value'}
              disabled={draft.isRemoved === true}
              value={draft.isRemoved ? '' : draft.value}
              onText={(value) => change(at, { value })}
            />
            <label className="gv-check-label">
              <input
                type="checkbox"
                aria-label={`${called} is secret`}
                checked={draft.isSecret}
                disabled={draft.isRemoved === true}
                onChange={(e) => change(at, { isSecret: e.target.checked })}
              />
              Secret
            </label>
            {draft.isRemoved ? (
              <button type="button" className="gv-btn" onClick={() => change(at, { isRemoved: false })}>Keep it</button>
            ) : (
              <button
                type="button"
                className="gv-btn"
                aria-label={`Remove ${called}`}
                onClick={() => {
                  if (draft.saved) {
                    change(at, { isRemoved: true });
                    return;
                  }
                  rows.drop(at);
                  onChange(drafts.filter((_, i) => i !== at));
                }}
              >
                <X size={13} />
              </button>
            )}
          </div>
        );
      })}
      <button type="button" className="gv-btn" style={{ alignSelf: 'flex-start' }} onClick={() => onChange([...drafts, NEW_VARIABLE])}>
        Add a variable
      </button>
    </div>
  );
}

type ServerWithKey = SignInOfServer & {
  readonly id: string;
  readonly transport: string;
  readonly variables?: readonly McpServerVariable[] | undefined;
};

/** Changes the key or the variables of a server in the list. `onClose` is missing where the field is there because the server wants a key. */
export function McpServerKey(props: {
  readonly server: ServerWithKey;
  /** Saves the change; whether that worked. */
  readonly save: (change: Readonly<Record<string, unknown>>) => Promise<boolean>;
  readonly onProblem: (problem: string) => void;
  readonly onClose?: (() => void) | undefined;
}) {
  const { server, save, onProblem, onClose } = props;
  const isProgram = server.transport === 'stdio';
  const [value, setValue] = useState('');
  const [header, setHeader] = useState(server.key?.header ?? '');
  const [drafts, setDrafts] = useState<readonly McpVariableDraft[]>(() => [...variableDrafts(server.variables), ...(server.variables?.length ? [] : [NEW_VARIABLE])]);
  const [isSaving, setSaving] = useState(false);

  const send = async (change: Readonly<Record<string, unknown>>): Promise<void> => {
    setSaving(true);
    const emptied = emptiedSince();
    try {
      if (!(await save(change))) return;
      setValue(emptied(value));
      onClose?.();
    } finally {
      setSaving(false);
    }
  };
  const submit = (event: FormEvent): void => {
    event.preventDefault();
    if (!isProgram) {
      if (value.trim()) void send({ key: { value: value.trim(), ...(header.trim() ? { header: header.trim() } : {}) } });
      return;
    }
    const wanted = variableChanges(drafts);
    if ('problem' in wanted) onProblem(wanted.problem);
    else if (Object.keys(wanted.changes).length > 0) void send({ variables: wanted.changes });
    else onClose?.();
  };

  return (
    <form style={COLUMN} onSubmit={submit}>
      {isProgram
        ? <McpVariableFields drafts={drafts} onChange={setDrafts} />
        : (
          <McpKeyFields
            value={value}
            header={header}
            placeholder={server.key ? SAVED : 'Key, or where it is kept: op://…'}
            onValue={setValue}
            onHeader={setHeader}
          />
        )}
      <div className="gv-row-wrap">
        <button type="submit" className="gv-btn gv-btn-accent" disabled={isSaving || (!isProgram && !value.trim())}>
          {isSaving ? 'Connecting…' : isProgram ? 'Save variables' : 'Save key'}
        </button>
        {!isProgram && server.key && (
          <button type="button" className="gv-btn" disabled={isSaving} onClick={() => void send({ key: null })}>Remove key</button>
        )}
        {onClose && <button type="button" className="gv-btn" disabled={isSaving} onClick={onClose}>Cancel</button>}
      </div>
    </form>
  );
}
