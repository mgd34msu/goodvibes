/** The keys and passwords GoodVibes keeps: a new one, and the names of those it has. */
import { useState } from 'react';
import { Trash2 } from 'lucide-react';
import { deletedKeyNote, keyInEnvironmentNote, typedSecret, type DeletedKey, type ListedKeys } from '@goodvibes/contracts';
import { filledIn, storeKeys, type GoodVibesClient, type ProgramRpcCall } from '@goodvibes/client-runtime';
import { companyOf } from '../lib/key-company.ts';
import { isUpToDate, useReadingByItself, useReadings, type WhyRead } from '../lib/readings.ts';
import { emptiedSince } from '../lib/typed-text.ts';
import { useAct } from '../lib/use-act.ts';
import type { Notify } from '../lib/use-client-calls.ts';
import { useOnChange } from '../lib/use-on-change.ts';
import { AS_TYPED, Field } from './FormField.tsx';
import { ConfirmDialog } from './Overlays.tsx';
import { ReadingLine } from './ReadingLine.tsx';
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
    const key = name.trim();
    const emptied = emptiedSince();
    const value = typedSecret(text);
    const others = filledIn(Object.fromEntries(company.map((field) => [field.key, beside[field.key] ?? ''])));
    const alsoStored = Object.keys(others);
    const note = await storeKeys(call, { ...others, [key]: value });
    setName(emptied(name));
    setText(emptied(text));
    setBeside((now) => (now === beside ? {} : now));
    void readNames({ isChanged: true });
    return [alsoStored.length > 0 ? `${[key, ...alsoStored].join(' and ')} are stored.` : `${key} is stored.`, note].filter(Boolean).join(' ');
  });
  const remove = (key: string): Promise<boolean> => act(async () => {
    const note = deletedKeyNote(key, await call('secrets.delete', { key }) as DeletedKey);
    void readNames({ isChanged: true });
    return note ?? `${key} is deleted.`;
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
        <div className="gv-muted" style={{ fontSize: 12 }}>GoodVibes keeps it encrypted and doesn&apos;t show it again.</div>
        <Field label="Name" help={noteOn(name.trim()) ?? 'For example OPENAI_API_KEY or GITHUB_TOKEN'}>
          <input {...AS_TYPED} className="gv-input gv-mono" value={name} onChange={(event) => setName(event.target.value)} />
        </Field>
        <Field label="Key or password">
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
        <ReadingLine reading={reading} what="The names of the stored keys" onLoad={() => void readNames({ isByPerson: true })} />
        {isUpToDate(reading) && names.length === 0 && <div className="gv-muted" style={{ fontSize: 12 }}>Nothing is stored yet.</div>}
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
        message="What needs it stops working. It can't be brought back."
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
