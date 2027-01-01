/** What 1Password holds for GoodVibes: the names of the entries, and whether a reference to one works. */
import { useState } from 'react';
import { usePlaceState } from '../lib/page-state.ts';
import { countOf, isUpToDate, useReadingByItself, useReadings, type WhyRead } from '../lib/use-readings.ts';
import { useAct } from '../lib/use-action.ts';
import { useClientCalls, type ScreenPart } from '../lib/use-client-calls.ts';
import { AS_TYPED, Field } from './FormField.tsx';
import { LoadStatusLine } from './LoadStatusLine.tsx';
import { ModuleOffNotice } from './ModuleOffNotice.tsx';

interface Entry {
  readonly id: string;
  readonly title: string;
  readonly vault: string;
}

const SMALL = { fontSize: 12 } as const;

export function OnePassword({ client, call, isConnected, onNotify }: ScreenPart) {
  const [entries, setEntries] = useState<readonly Entry[]>([]);
  const [typedVault, setTypedVault] = useState('');
  /** The one whose entries are shown; every vault when it is empty. */
  const [vault, setVault] = usePlaceState('onepassword.vault', '');
  const [reference, setReference] = useState('');
  const { readings, read } = useReadings(client);
  const { tellError } = useClientCalls(client, onNotify);
  const { act, isBusy } = useAct(client, onNotify, () => {
    setEntries([]);
    setVault('');
  });
  const reading = readings['entries'];
  const isOff = isBusy || !isConnected;
  const load = (why: WhyRead, from = vault): void => void (
    read<{ readonly items: readonly Entry[] }>('entries', 'onepassword.listItems', from ? { vault: from } : {}, ({ items }) => setEntries(items), why)
  );
  useReadingByItself(client, isConnected, undefined, load);
  const check = (): Promise<boolean> => act(async () => {
    const { present } = await call('onepassword.verifyRef', { ref: reference.trim() }) as { readonly present: boolean };
    if (!present) throw new Error('1Password knows this entry, but there is nothing in it.');
    return 'It works. GoodVibes can read it.';
  });

  if (reading?.isOff) {
    return <ModuleOffNotice client={client} call={call} moduleId="secrets-1password" onOn={() => load({ isByPerson: true })} onError={tellError}>1Password is switched off.</ModuleOffNotice>;
  }
  return (
    <div className="gv-dest-grid">
      <form
        className="gv-card"
        onSubmit={(event) => {
          event.preventDefault();
          if (reference.trim() && !isOff) void check();
        }}
      >
        <strong>Check a Reference</strong>
        <div className="gv-muted" style={SMALL}>A reference to an entry in 1Password can stand anywhere in GoodVibes in place of a key or password.</div>
        <Field label="Reference" help="The name of the vault, the entry and the field">
          <input {...AS_TYPED} className="gv-input gv-mono" placeholder="op://Private/GitHub/token" value={reference} onChange={(event) => setReference(event.target.value)} />
        </Field>
        <button type="submit" className="gv-btn gv-btn-accent" disabled={isOff || !reference.trim()}>Check It</button>
      </form>
      <div className="gv-card">
        <strong>Entries in 1Password{countOf(entries.length)}</strong>
        <form
          className="gv-row-wrap"
          onSubmit={(event) => {
            event.preventDefault();
            const next = typedVault.trim();
            setVault(next);
            load({ isByPerson: true, isOther: true }, next);
          }}
        >
          <input {...AS_TYPED} className="gv-input" style={{ flex: '1 1 130px', minWidth: 0 }} placeholder="Every vault" aria-label="Only the vault" value={typedVault} onChange={(event) => setTypedVault(event.target.value)} />
          <button type="submit" className="gv-btn" disabled={!isConnected || typedVault.trim() === vault}>Show only this vault</button>
        </form>
        <LoadStatusLine reading={reading} what="The entries in 1Password" onLoad={() => load({ isByPerson: true })} />
        {isUpToDate(reading) && entries.length === 0 && <div className="gv-muted" style={SMALL}>There is no entry here.</div>}
        {entries.map(({ id, title, vault: from }) => (
          <div key={id} className="gv-row-between" data-row={id} style={SMALL}>
            <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}>{title}</span>
            <span className="gv-muted">{from}</span>
          </div>
        ))}
      </div>
    </div>
  );
}
