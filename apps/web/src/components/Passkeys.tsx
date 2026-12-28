/** Your passkeys, and when one of them is asked for from another device. */
import { useState } from 'react';
import { Fingerprint } from 'lucide-react';
import type { GoodVibesClient, ProgramRpcCall } from '@goodvibes/client-runtime';
import {
  aboutRemovingPasskey, PASSKEY_WORDS, passkeyLine, passkeysOf, removePasskey, type Passkey, type PasskeyList,
} from '@goodvibes/client-runtime/own-keys';
import { localhostAddress } from '../lib/address-settings.ts';
import { isRead, useReadingByItself, useReadings, type WhyRead } from '../lib/readings.ts';
import { registerPasskey } from '../lib/register-passkey.ts';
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

export function Passkeys({ client, call, isConnected, isPaired, mayChoose = true, devices, onNotify }: {
  readonly client: GoodVibesClient | null;
  /** Asks for the passkey when the host wants that. */
  readonly call: ProgramRpcCall;
  readonly isConnected: boolean;
  /** Whether this is a paired device: it sees only its own passkeys, and one it makes counts only here. */
  readonly isPaired: boolean;
  /** Whether it may say when the passkey is asked for. */
  readonly mayChoose?: boolean | undefined;
  /** The IDs of the paired devices: a passkey made on one ends with it. */
  readonly devices: string;
  readonly onNotify: Notify;
}) {
  const [passkeys, setPasskeys] = useState<readonly Passkey[]>([]);
  /** Whether there is one that counts for every device, without which it can't be asked for. */
  const [mayAsk, setMayAsk] = useState(false);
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

  const readPasskeys = (why: WhyRead): Promise<void> => read<PasskeyList>('passkeys', 'stepup.credentials.list', {}, (answer) => {
    const active = passkeysOf(answer);
    setPasskeys(active);
    setMayAsk(answer.hasOwnerPasskey ?? active.length > 0);
  }, why);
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
    if (mayChoose) void readWhen(why);
  });

  const askWhen = (next: When): Promise<boolean> => act(async () => {
    await call('settings.set', { key: 'remote.stepUpScope', value: next });
    setWhen(next);
    return next === 'off' ? 'Your passkey is no longer asked for.' : `Your passkey is asked for ${WHEN[next]} now.`;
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
      <div className="gv-muted" style={SMALL}>{PASSKEY_WORDS.about}</div>
      {mayChoose && (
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
      )}
      {readings['when'] && <ReadingLine reading={readings['when']} what="The rules for the passkey" onLoad={() => void readWhen({ isByPerson: true })} />}
      {mayChoose && isRead(reading) && !mayAsk && when === 'off' && (
        <div className="gv-muted" style={SMALL}>{passkeys.length > 0 || isPaired ? PASSKEY_WORDS.needsOneThere : PASSKEY_WORDS.needsOne}</div>
      )}
      <ReadingLine reading={reading} what="Your passkeys" onLoad={() => void readPasskeys({ isByPerson: true })} />
      {passkeys.map((passkey) => (
        <div key={passkey.credentialId} className="gv-row-between" data-row={passkey.credentialId} style={SMALL}>
          <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
            {passkey.label} <span className="gv-muted">{passkeyLine(passkey)}</span>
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
        message={removing ? aboutRemovingPasskey(removing) : ''}
        confirmLabel="Remove"
        danger
        onCancel={() => setRemoving(undefined)}
        onConfirm={() => {
          const passkey = removing;
          setRemoving(undefined);
          if (!passkey) return;
          void act(async () => {
            const said = await removePasskey(call, passkey);
            void readPasskeys({ isChanged: true });
            return said;
          });
        }}
      />
    </div>
  );
}
