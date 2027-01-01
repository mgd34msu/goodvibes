/** The keys and passwords GoodVibes keeps: a new one, and the names of those it has. */
import { useState } from 'react';
import { Trash2 } from 'lucide-react';
import { keyInEnvironmentNote, type ListedKeys } from '@goodvibes/contracts';
import {
  companyOf, deleteNamedKey, SAVED_KEYS_WORDS as WORDS, storeNamedKey, type GoodVibesClient, type ProgramRpcCall,
} from '@goodvibes/client-runtime';
import { isUpToDate, useReadingByItself, useReadings, type WhyRead } from '../lib/use-readings.ts';
import { emptiedSince } from '../lib/form-reset.ts';
import { useAct } from '../lib/use-action.ts';
import type { Notify } from '../lib/use-client-calls.ts';
import { useOnChange } from '../lib/use-on-change.ts';
import { AS_TYPED, Field } from './FormField.tsx';
import { ConfirmDialog } from './Overlays.tsx';
import { LoadStatusLine } from './LoadStatusLine.tsx';
import { SecretInput } from './SecretInput.tsx';

export function SavedKeys({ client, call, isConnected, changes, onNotify }: {
  readonly client: GoodVibesClient | null;
  /** Asks for the passkey when the host wants that. */
  readonly call: ProgramRpcCall;
  readonly isConnected: boolean;
  /** Another number whenever a name was added or removed. */
  readonly changes: number | undefined;
  readonly onNotify: Notify;
}) {
  const [{ secrets, inEnvironment = [] }, setListed] = useState<ListedKeys>({ secrets: [] });
  const names = secrets.map(({ key }) => key);
  /** Why the one under this name is not used. */
  const noteOn = (key: string): string | undefined => (inEnvironment.includes(key) ? keyInEnvironmentNote(key) : undefined);
  const [name, setName] = useState('');
  const [text, setText] = useState('');
  /** What was typed beside the key, by the name it is stored under. */
  const [beside, setBeside] = useState<Readonly<Record<string, string>>>({});
  const company = companyOf(name.trim());
  const [deleting, setDeleting] = useState<string>();
  const { readings, read } = useReadings(client);
  const reading = readings['keys'];
  const { act, isBusy } = useAct(client, onNotify);
  const isOff = isBusy || !isConnected;

  const readNames = (why: WhyRead): Promise<void> => read<ListedKeys>('keys', 'secrets.list', {}, setListed, why);
  useReadingByItself(client, isConnected, changes, (why) => void readNames(why));
  // It can have been deleted elsewhere while it is asked about here
  useOnChange([secrets], () => setDeleting((asked) => (asked !== undefined && names.includes(asked) ? asked : undefined)));

  const store = (): Promise<boolean> => act(async () => {
    const emptied = emptiedSince();
    const said = await storeNamedKey(call, name, text, beside);
    setName(emptied(name));
    setText(emptied(text));
    setBeside((now) => (now === beside ? {} : now));
    void readNames({ isChanged: true });
    return said;
  });
  const remove = (key: string): Promise<boolean> => act(async () => {
    const said = await deleteNamedKey(call, key);
    void readNames({ isChanged: true });
    return said;
  });

  return (
    <div className="gv-dest-grid">
      <form
        className="gv-card"
        onSubmit={(event) => {
          event.preventDefault();
          if (name.trim() && text.trim() && !isOff) void store();
        }}
      >
        <strong>Store a Key or Password</strong>
        <div className="gv-muted" style={{ fontSize: 12 }}>{WORDS.about}</div>
        <Field label="Name" help={noteOn(name.trim()) ?? WORDS.nameHelp}>
          <input {...AS_TYPED} className="gv-input gv-mono" value={name} onChange={(event) => setName(event.target.value)} />
        </Field>
        <Field label={WORDS.valueLabel}>
          <SecretInput {...AS_TYPED} className="gv-input gv-mono" autoComplete="new-password" value={text} onText={setText} />
        </Field>
        {company.map(({ key, label, help }) => (
          <Field key={key} label={label} help={help}>
            <input
              {...AS_TYPED}
              className="gv-input gv-mono"
              placeholder={names.includes(key) ? 'Stored' : ''}
              value={beside[key] ?? ''}
              onChange={(event) => setBeside({ ...beside, [key]: event.target.value })}
            />
          </Field>
        ))}
        <button type="submit" className="gv-btn gv-btn-accent" disabled={isOff || !name.trim() || !text.trim()}>Store It</button>
      </form>
      <div className="gv-card">
        <strong>Stored{reading?.isShown ? ` (${names.length})` : ''}</strong>
        <LoadStatusLine reading={reading} what="The names of the stored keys" onLoad={() => void readNames({ isByPerson: true })} />
        {isUpToDate(reading) && names.length === 0 && <div className="gv-muted" style={{ fontSize: 12 }}>{WORDS.isEmpty}</div>}
        {names.map((key) => (
          <div key={key} className="gv-row-between" data-row={key}>
            <div style={{ minWidth: 0 }}>
              <code style={{ overflowWrap: 'anywhere' }}>{key}</code>
              {noteOn(key) && <div className="gv-muted" style={{ fontSize: 11 }}>{noteOn(key)}</div>}
            </div>
            <button type="button" className="gv-icon-btn" aria-label={`Delete ${key}`} disabled={isOff} onClick={() => setDeleting(key)}>
              <Trash2 size={13} />
            </button>
          </div>
        ))}
      </div>
      <ConfirmDialog
        open={deleting !== undefined}
        title={`Delete ${deleting ?? ''}?`}
        message={WORDS.deleteAbout}
        confirmLabel="Delete It"
        danger
        onCancel={() => setDeleting(undefined)}
        onConfirm={() => {
          setDeleting(undefined);
          if (deleting !== undefined) void remove(deleting);
        }}
      />
    </div>
  );
}
