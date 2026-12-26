/** Your passkeys, and when one of them is asked for from another device. */
import { useState } from 'react';
import { Fingerprint } from 'lucide-react';
import type { GoodVibesClient, ProgramRpcCall } from '@goodvibes/client-runtime';
import { localhostAddress } from '../lib/address-settings.ts';
import { isRead, useReadingByItself, useReadings, type WhyRead } from '../lib/readings.ts';
import { registerPasskey, type Passkey } from '../lib/register-passkey.ts';
import { emptiedSince } from '../lib/typed-text.ts';
import { useAct } from '../lib/use-act.ts';
import type { Notify } from '../lib/use-client-calls.ts';
import { Field } from './FormField.tsx';
import { ConfirmDialog } from './Overlays.tsx';
import { ReadingLine } from './ReadingLine.tsx';

/** When the passkey is asked for, by the values of `remote.stepUpScope`. */
const WHEN = {
  off: 'never',
  relay: 'through a relay',
  'all-remote': 'from every other device',
} as const;
type When = keyof typeof WHEN;
const isWhen = (value: unknown): value is When => typeof value === 'string' && Object.hasOwn(WHEN, value);

const SMALL = { fontSize: 12 } as const;

export function Passkeys({ client, call, isConnected, devices, onNotify }: {
  readonly client: GoodVibesClient | null;
  /** Asks for the passkey when the host wants that. */
  readonly call: ProgramRpcCall;
  readonly isConnected: boolean;
  /** The IDs of the paired devices: a passkey made on one ends with it. */
  readonly devices: string;
  readonly onNotify: Notify;
}) {
  const [passkeys, setPasskeys] = useState<readonly Passkey[]>([]);
  const [when, setWhen] = useState<When>('off');
  const [label, setLabel] = useState('');
  const [removing, setRemoving] = useState<Passkey>();
  const { readings, read, load } = useReadings(client);
  const { act, isBusy } = useAct(client, onNotify, () => {
    setPasskeys([]);
    setRemoving(undefined);
  });
  const reading = readings['passkeys'];
  const elsewhere = localhostAddress();

  const readPasskeys = (why: WhyRead): Promise<void> => (
    read<{ readonly credentials: readonly Passkey[] }>('passkeys', 'stepup.credentials.list', {}, ({ credentials }) => {
      setPasskeys(credentials.filter(({ revokedAt }) => !revokedAt));
    }, why)
  );
  const readWhen = (why: WhyRead): Promise<void> => load('when', async (from, isNewest) => {
    const [scope, former] = await Promise.all(['remote.stepUpScope', 'remote.requireStepUpForMutations'].map((key) => (
      from.call<{ readonly value?: unknown }>('settings.get', { key })
    )));
    if (!isNewest()) return false;
    setWhen(isWhen(scope?.value) ? scope.value : former?.value === true ? 'relay' : 'off');
    return true;
  }, why);
  useReadingByItself(client, isConnected, devices, (why) => {
    void readPasskeys(why);
    void readWhen(why);
  });

  const askWhen = (next: When): Promise<boolean> => act(async () => {
    const isOn = next !== 'off';
    const settings = [
      // The service refuses this one while there is no passkey, so it comes first.
      { key: 'remote.requireStepUpForMutations', value: isOn },
      { key: 'remote.stepUpScope', value: next },
    ];
    for (const setting of isOn ? settings : settings.reverse()) await call('settings.set', setting);
    setWhen(next);
    return isOn ? `Your passkey is asked for ${WHEN[next]} now.` : 'Your passkey is no longer asked for.';
  });
  const make = (): Promise<boolean> => act(async () => {
    const emptied = emptiedSince();
    const made = await registerPasskey({ call, label: label.trim() || 'Passkey' });
    setLabel(emptied(label));
    void readPasskeys({ isChanged: true });
    return `The passkey "${made.label}" is made.`;
  });

  return (
    <div className="gv-card" data-testid="passkeys">
      <strong className="gv-row"><Fingerprint size={13} /> Passkeys</strong>
      <div className="gv-muted" style={SMALL}>
        With one, a device can only change something here after you have confirmed it with your finger, your face or the PIN of that device.
      </div>
      <Field label="Ask for it">
        <select
          className="gv-select"
          data-testid="stepup-scope-select"
          disabled={isBusy || !isRead(readings['when'])}
          value={when}
          onChange={(event) => { if (isWhen(event.target.value)) void askWhen(event.target.value); }}
        >
          {Object.entries(WHEN).map(([value, words]) => <option key={value} value={value}>{words}</option>)}
        </select>
      </Field>
      {readings['when'] && <ReadingLine reading={readings['when']} what="The rules for the passkey" onLoad={() => void readWhen({ isByPerson: true })} />}
      {isRead(reading) && passkeys.length === 0 && when === 'off' && (
        <div className="gv-muted" style={SMALL}>Make a passkey first, then choose when it is asked for.</div>
      )}
      <ReadingLine reading={reading} what="Your passkeys" onLoad={() => void readPasskeys({ isByPerson: true })} />
      {passkeys.map((passkey) => (
        <div key={passkey.credentialId} className="gv-row-between" style={SMALL}>
          <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
            {passkey.label}
            {passkey.createdAt !== undefined && (
              <span className="gv-muted"> since {new Date(passkey.createdAt).toLocaleDateString([], { dateStyle: 'medium' })}</span>
            )}
          </span>
          <button type="button" className="gv-btn" disabled={isBusy} onClick={() => setRemoving(passkey)}>Remove</button>
        </div>
      ))}
      {elsewhere ? (
        <div className="gv-banner-warn" style={SMALL}>
          <span>Browsers have no passkeys at {window.location.hostname}. Open GoodVibes at <a href={elsewhere}>localhost</a> to make one.</span>
        </div>
      ) : (
        <form
          className="gv-row"
          style={{ alignItems: 'flex-end' }}
          onSubmit={(event) => {
            event.preventDefault();
            if (!isBusy) void make();
          }}
        >
          <span style={{ flex: 1, minWidth: 0 }}>
            <Field label="Name of a new passkey">
              <input className="gv-input" placeholder="My laptop" value={label} onChange={(event) => setLabel(event.target.value)} />
            </Field>
          </span>
          <button type="submit" className="gv-btn gv-btn-accent" disabled={isBusy || !isConnected}>Make a passkey</button>
        </form>
      )}
      <ConfirmDialog
        open={removing !== undefined}
        title="Remove This Passkey?"
        message={`"${removing?.label ?? ''}" no longer confirms anything here. The browser it was made in may still offer it.`}
        confirmLabel="Remove"
        danger
        onCancel={() => setRemoving(undefined)}
        onConfirm={() => {
          const passkey = removing;
          setRemoving(undefined);
          if (!passkey) return;
          void act(async () => {
            await call('stepup.credentials.remove', { credentialId: passkey.credentialId });
            void readPasskeys({ isChanged: true });
            return `The passkey "${passkey.label}" is removed.`;
          });
        }}
      />
    </div>
  );
}
