/** Your passkeys, and when one of them is asked for from another device. */
import { useMemo, useRef, useState } from 'react';
import { Fingerprint } from 'lucide-react';
import type { GoodVibesClient, ProgramRpcCall } from '@goodvibes/client-runtime';
import {
  aboutRemovingPasskey, PASSKEY_WORDS, passkeyLine, passkeysOf, removePasskey, type Passkey, type PasskeyList,
} from '@goodvibes/client-runtime/passkeys-and-access-keys';
import { localhostAddress } from '../lib/address-settings.ts';
import { OwnChanges } from '../lib/optimistic-changes.ts';
import { isRead, useReadingByItself, useReadings, type WhyRead } from '../lib/use-readings.ts';
import { registerPasskey } from '../lib/register-passkey.ts';
import { emptiedSince } from '../lib/form-reset.ts';
import { useAct } from '../lib/use-action.ts';
import type { Notify } from '../lib/use-client-calls.ts';
import { Field } from './FormField.tsx';
import { ConfirmDialog } from './Overlays.tsx';
import { LoadStatusLine } from './LoadStatusLine.tsx';

/** When the passkey is asked for, by the values of `remote.stepUpScope`. */
const WHEN = {
  off: 'never',
  relay: 'through a relay',
  'all-remote': 'from every other device',
} as const;
type When = keyof typeof WHEN;
const isWhen = (value: unknown): value is When => typeof value === 'string' && Object.hasOwn(WHEN, value);

const SMALL = { fontSize: 12 } as const;

export function Passkeys({ client, call, isConnected, changes, isPaired, mayChoose = true, onNotify }: {
  readonly client: GoodVibesClient | null;
  /** Asks for the passkey when the host wants that. */
  readonly call: ProgramRpcCall;
  readonly isConnected: boolean;
  /** Another number whenever a passkey was made or removed, or is asked for at other times. */
  readonly changes: number | undefined;
  /** Whether this is a paired device: it sees only its own passkeys, and one it makes counts only here. */
  readonly isPaired: boolean;
  /** Whether it may say when the passkey is asked for. */
  readonly mayChoose?: boolean | undefined;
  readonly onNotify: Notify;
}) {
  const [passkeys, setPasskeys] = useState<readonly Passkey[]>([]);
  /** Whether there is one that counts for every device, without which it can't be asked for. */
  const [mayAsk, setMayAsk] = useState(false);
  const [when, setWhen] = useState<When>('off');
  const [label, setLabel] = useState('');
  const [removing, setRemoving] = useState<Passkey>();
  const own = useMemo(() => new OwnChanges(client), [client]);
  const shownOwn = useRef(own);
  shownOwn.current = own;
  const { readings, load } = useReadings(client);
  const { act, isBusy } = useAct(client, onNotify, () => {
    setPasskeys([]);
    setRemoving(undefined);
  });
  const reading = readings['passkeys'];
  const elsewhere = localhostAddress();

  const readPasskeys = (why: WhyRead): void => void load('passkeys', own.reading('passkeys', why, async (from, isNewest) => {
    const answer = await from.call<PasskeyList>('stepup.credentials.list', {});
    if (!isNewest()) return false;
    const active = passkeysOf(answer);
    setPasskeys(active);
    setMayAsk(answer.hasOwnerPasskey ?? active.length > 0);
    return true;
  }), why);
  const readWhen = (why: WhyRead): void => void load('when', own.reading('passkeys', why, async (from, isNewest) => {
    const [scope, former] = await Promise.all(['remote.stepUpScope', 'remote.requireStepUpForMutations'].map((key) => (
      from.call<{ readonly value?: unknown }>('settings.get', { key })
    )));
    if (!isNewest()) return false;
    setWhen(isWhen(scope?.value) ? scope.value : former?.value === true ? 'relay' : 'off');
    return true;
  }), why);
  useReadingByItself(client, isConnected, changes, (why) => {
    readPasskeys(why);
    if (mayChoose) readWhen(why);
  });

  const show = (changed: (all: readonly Passkey[]) => readonly Passkey[]): void => {
    // The app can have gone to another computer meanwhile
    if (shownOwn.current === own) setPasskeys(changed);
  };
  const askWhen = (next: When): Promise<boolean> => act(async () => {
    await own.change(() => call('settings.set', { key: 'remote.stepUpScope', value: next }), () => ({ passkeys: 1 }));
    if (shownOwn.current === own) setWhen(next);
    return next === 'off' ? 'Your passkey is no longer asked for.' : `Your passkey is asked for ${WHEN[next]} now.`;
  });
  const make = (): Promise<boolean> => act(async () => {
    const emptied = emptiedSince();
    const made = await own.change(() => registerPasskey({ call, label: label.trim() || 'Passkey' }), () => ({ passkeys: 1 }));
    setLabel(emptied(label));
    show((all) => [made, ...all.filter(({ credentialId }) => credentialId !== made.credentialId)]);
    if (shownOwn.current === own && made.deviceId === undefined) setMayAsk(true);
    return `The passkey "${made.label}" is made.${mayChoose && when === 'off' && isRead(readings['when']) ? ' It isn\'t asked for until you choose when under "Ask for it".' : ''}`;
  });
  const remove = (passkey: Passkey): Promise<boolean> => act(async () => {
    const { said } = await own.change(() => removePasskey(call, passkey), ({ wasThere }): { passkeys?: number } => (wasThere ? { passkeys: 1 } : {}));
    show((all) => all.filter(({ credentialId }) => credentialId !== passkey.credentialId));
    return said;
  });

  return (
    <div className="gv-card" data-testid="passkeys">
      <strong className="gv-row"><Fingerprint size={13} /> Passkeys</strong>
      <div className="gv-muted" style={SMALL}>
        {when === 'off'
          ? PASSKEY_WORDS.about
          : `${when === 'relay' ? 'A device that is connected through the relay' : 'Another device'} can only change something here after you have confirmed it with your finger, your face or the PIN of that device.`}
      </div>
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
      {readings['when'] && <LoadStatusLine reading={readings['when']} what="The rules for the passkey" onLoad={() => readWhen({ isByPerson: true })} />}
      {mayChoose && isRead(reading) && !mayAsk && when === 'off' && (
        <div className="gv-muted" style={SMALL}>{passkeys.length > 0 || isPaired ? PASSKEY_WORDS.needsOneThere : PASSKEY_WORDS.needsOne}</div>
      )}
      <LoadStatusLine reading={reading} what="Your passkeys" onLoad={() => readPasskeys({ isByPerson: true })} />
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
          setRemoving(undefined);
          if (removing) void remove(removing);
        }}
      />
    </div>
  );
}
