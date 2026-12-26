/** Keys other programs reach this computer's GoodVibes with. Each is shown once. */
import { useState } from 'react';
import { KeyRound } from 'lucide-react';
import type { GoodVibesClient, ProgramRpcCall } from '@goodvibes/client-runtime';
import { isRead, useReadingByItself, useReadings, type WhyRead } from '../lib/readings.ts';
import { emptiedSince } from '../lib/typed-text.ts';
import { useAct } from '../lib/use-act.ts';
import type { Notify } from '../lib/use-client-calls.ts';
import { Field } from './FormField.tsx';
import { ConfirmDialog } from './Overlays.tsx';
import { ReadingLine } from './ReadingLine.tsx';
import { ShownOnce } from './ShownOnce.tsx';

interface AccessKey {
  readonly id: string;
  /** What it is for. */
  readonly surface: string;
  readonly createdAt: number;
}

const SMALL = { fontSize: 12 } as const;

export function AccessKeys({ client, call, isConnected, onNotify }: {
  readonly client: GoodVibesClient | null;
  /** Asks for the passkey when the host wants that. */
  readonly call: ProgramRpcCall;
  readonly isConnected: boolean;
  readonly onNotify: Notify;
}) {
  const [keys, setKeys] = useState<readonly AccessKey[]>([]);
  const [name, setName] = useState('');
  const [made, setMade] = useState<string>();
  const [asking, setAsking] = useState<{ readonly key: AccessKey; readonly isReplacing: boolean }>();
  const { readings, read } = useReadings(client);
  const { act, isBusy } = useAct(client, onNotify, () => {
    setKeys([]);
    setMade(undefined);
    setAsking(undefined);
  });
  const reading = readings['keys'];
  const isOff = isBusy || !isConnected;

  const readKeys = (why: WhyRead): Promise<void> => (
    read<{ readonly tokens: readonly AccessKey[] }>('keys', 'pairing.companion.list', {}, ({ tokens }) => setKeys(tokens), why)
  );
  useReadingByItself(client, isConnected, undefined, (why) => void readKeys(why));

  const make = (): Promise<boolean> => act(async () => {
    const emptied = emptiedSince();
    const { token } = await call('pairing.companion.mint', { surface: name.trim() }) as { readonly token: string };
    setMade(token);
    setName(emptied(name));
    void readKeys({ isChanged: true });
    return `The key for ${name.trim()} is made.`;
  });
  const carryOut = async ({ key, isReplacing }: NonNullable<typeof asking>): Promise<void> => {
    setAsking(undefined);
    await act(async () => {
      if (!isReplacing) {
        await call('pairing.companion.revoke', { id: key.id });
        void readKeys({ isChanged: true });
        return `The key for ${key.surface} no longer works.`;
      }
      const { token } = await call('pairing.companion.rotate', { id: key.id }) as { readonly token: string };
      setMade(token);
      void readKeys({ isChanged: true });
      return `${key.surface} has a new key. The old one no longer works.`;
    });
  };

  return (
    <div className="gv-card" data-testid="access-keys">
      <strong className="gv-row"><KeyRound size={13} /> Keys for other programs</strong>
      {reading?.isRefused ? (
        <div className="gv-muted" style={SMALL}>You make and see them on the computer GoodVibes runs on.</div>
      ) : (
        <>
          <div className="gv-muted" style={SMALL}>A program that signs in with one may do everything you can. It is sent as a bearer token.</div>
          <form
            className="gv-row"
            style={{ alignItems: 'flex-end' }}
            onSubmit={(event) => {
              event.preventDefault();
              if (name.trim() && !isOff) void make();
            }}
          >
            <span style={{ flex: 1, minWidth: 0 }}>
              <Field label="What it is for">
                <input className="gv-input" value={name} onChange={(event) => setName(event.target.value)} />
              </Field>
            </span>
            <button type="submit" className="gv-btn gv-btn-accent" disabled={isOff || !name.trim()}>Make a key</button>
          </form>
          {made && (
            <>
              <div style={SMALL}>Copy it now. It is not shown again.</div>
              <ShownOnce text={made} onHide={() => setMade(undefined)} onNotify={onNotify} />
            </>
          )}
          <ReadingLine reading={reading} what="The keys" onLoad={() => void readKeys({ isByPerson: true })} />
          {isRead(reading) && keys.length === 0 && <div className="gv-muted" style={SMALL}>There are none.</div>}
          {keys.map((key) => (
            <div key={key.id} className="gv-row-between" style={SMALL}>
              <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
                {key.surface} <span className="gv-muted">since {new Date(key.createdAt).toLocaleDateString([], { dateStyle: 'medium' })}</span>
              </span>
              <span className="gv-row" style={{ flexShrink: 0 }}>
                <button type="button" className="gv-btn" disabled={isOff} onClick={() => setAsking({ key, isReplacing: true })}>New key</button>
                <button type="button" className="gv-btn" disabled={isOff} onClick={() => setAsking({ key, isReplacing: false })}>End it</button>
              </span>
            </div>
          ))}
        </>
      )}
      <ConfirmDialog
        open={asking !== undefined}
        title={asking?.isReplacing ? 'Make a New Key?' : 'End This Key?'}
        message={`${asking?.key.surface ?? ''} is signed out at once${asking?.isReplacing ? ', until it is given the new key' : ''}.`}
        confirmLabel={asking?.isReplacing ? 'New Key' : 'End It'}
        danger
        onCancel={() => setAsking(undefined)}
        onConfirm={() => { if (asking) void carryOut(asking); }}
      />
    </div>
  );
}
