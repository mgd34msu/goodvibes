/** What an MCP server gets to let the user in: a key for an address, variables for a local program. */
import { useState, type FormEvent } from 'react';
import { X } from 'lucide-react';
import { splitCommandLine } from '@goodvibes/contracts';
import {
  hiddenPartLine,
  NEW_VARIABLE,
  variableChanges,
  variableDrafts,
  type McpServerSignIn as SignInOfServer,
  type McpServerVariable,
  type McpVariableDraft,
} from '@goodvibes/contracts/programs';
import { useRowKeys } from '../lib/row-keys.ts';
import { useTypedPlace } from '../lib/typed-place.ts';
import { emptiedSince } from '../lib/typed-text.ts';
import { AS_TYPED, Field } from './FormField.tsx';
import { SecretInput } from './SecretInput.tsx';

const SAVED = 'Stored';
const COLUMN = { display: 'flex', flexDirection: 'column', gap: 6 } as const;

export function McpKeyFields(props: {
  readonly value: string;
  readonly header: string;
  readonly label: string;
  /** There is one already. */
  readonly isSaved?: boolean | undefined;
  readonly onValue: (value: string) => void;
  readonly onHeader: (header: string) => void;
}) {
  return (
    <>
      <Field label={props.label} help="Or where it is kept, such as op://Work/Server/key.">
        <SecretInput
          {...AS_TYPED}
          className="gv-input"
          autoComplete="new-password"
          aria-label="Key"
          placeholder={props.isSaved ? SAVED : ''}
          value={props.value}
          onText={props.onValue}
        />
      </Field>
      <Field label="Header for the key">
        <input
          {...AS_TYPED}
          className="gv-input"
          autoComplete="off"
          aria-label="Header for the key"
          placeholder="Authorization: Bearer"
          value={props.header}
          onChange={(e) => props.onHeader(e.target.value)}
        />
      </Field>
    </>
  );
}

/** Without the values typed here, which can be secrets, also those that are not marked so yet. */
export const variablesToKeep = (drafts: readonly McpVariableDraft[]): readonly McpVariableDraft[] => drafts.map((one) => ({ ...one, value: one.saved?.value ?? '' }));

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

type ServerToChange = SignInOfServer & {
  readonly id: string;
  readonly transport: string;
  /** Its address or its command, without the secrets in it. */
  readonly target?: string | undefined;
  readonly variables?: readonly McpServerVariable[] | undefined;
};

/**
 * Changes the address or the command of a server in the list, and its key or its variables. `onClose` is missing where the
 * fields are there because the server wants a key.
 */
export function McpServerForm(props: {
  readonly server: ServerToChange;
  /** False for one that the user has signed in to: a key would take the place of that. */
  readonly takesKey: boolean;
  /** Saves the change; whether that worked. */
  readonly save: (change: Readonly<Record<string, unknown>>) => Promise<boolean>;
  readonly onProblem: (problem: string) => void;
  readonly onClose?: (() => void) | undefined;
}) {
  const { server, takesKey, save, onProblem, onClose } = props;
  const isProgram = server.transport === 'stdio';
  const saved = server.target ?? '';
  const hidden = hiddenPartLine(saved, isProgram);
  const [target, setTarget] = useState(hidden ? '' : saved);
  const [value, setValue] = useState('');
  const [header, setHeader] = useState(server.key?.header ?? '');
  const [drafts, setDrafts] = useTypedPlace<readonly McpVariableDraft[]>(
    `typed.mcp.variables ${server.id}`,
    () => [...variableDrafts(server.variables), ...(server.variables?.length ? [] : [NEW_VARIABLE])],
    variablesToKeep,
  );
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
  const isMoved = target.trim() !== '' && target.trim() !== saved;
  const submit = (event: FormEvent): void => {
    event.preventDefault();
    const wanted = isProgram ? variableChanges(drafts) : { changes: {} };
    if ('problem' in wanted) {
      onProblem(wanted.problem);
      return;
    }
    const stillHidden = isMoved ? hiddenPartLine(target, isProgram) : undefined;
    if (stillHidden) {
      onProblem(stillHidden);
      return;
    }
    const change = {
      ...(!isMoved ? {} : isProgram ? { command: splitCommandLine(target) } : { url: target.trim() }),
      ...(Object.keys(wanted.changes).length > 0 ? { variables: wanted.changes } : {}),
      ...(value.trim() ? { key: { value: value.trim(), ...(header.trim() ? { header: header.trim() } : {}) } } : {}),
    };
    if (Object.keys(change).length > 0) void send(change);
    else onClose?.();
  };

  return (
    <form style={COLUMN} onSubmit={submit}>
      <Field label={isProgram ? 'Command that starts it' : 'Address'} help={hidden}>
        <input
          {...AS_TYPED}
          className="gv-input gv-mono"
          autoComplete="off"
          placeholder={isProgram ? '' : 'https://…'}
          value={target}
          onChange={(e) => setTarget(e.target.value)}
        />
      </Field>
      {isProgram
        ? <McpVariableFields drafts={drafts} onChange={setDrafts} />
        : takesKey && (
          <McpKeyFields
            value={value}
            header={header}
            label="Key"
            isSaved={Boolean(server.key)}
            onValue={setValue}
            onHeader={setHeader}
          />
        )}
      <div className="gv-row-wrap">
        <button type="submit" className="gv-btn gv-btn-accent" disabled={isSaving || (!isProgram && !value.trim() && !isMoved)}>
          {isSaving ? 'Saving…' : 'Save'}
        </button>
        {!isProgram && takesKey && server.key && (
          <button type="button" className="gv-btn" disabled={isSaving} onClick={() => void send({ key: null })}>Remove key</button>
        )}
        {onClose && <button type="button" className="gv-btn" disabled={isSaving} onClick={onClose}>Cancel</button>}
      </div>
    </form>
  );
}
