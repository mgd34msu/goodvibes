/** Notifications for an app of your own through Apple or Google, and to an address of your own. */
import { useState } from 'react';
import { Bell } from 'lucide-react';
import { typedSecret } from '@goodvibes/contracts';
import type { GoodVibesClient, ProgramRpcCall } from '@goodvibes/client-runtime';
import { usePlaceState } from '../lib/page-state.ts';
import { useReadingByItself, useReadings, type WhyRead } from '../lib/use-readings.ts';
import { useAct } from '../lib/use-action.ts';
import { emptiedSince } from '../lib/form-reset.ts';
import type { Notify } from '../lib/use-client-calls.ts';
import { Collapsible } from './Collapsible.tsx';
import { AS_TYPED, Field } from './FormField.tsx';
import { LoadStatusLine } from './LoadStatusLine.tsx';
import { SecretInput } from './SecretInput.tsx';

const STORED = { apple: 'push.apns.privateKey', google: 'push.fcm.serviceAccountJson' } as const;
const SMALL = { fontSize: 12 } as const;

export function PhonePushKeys({ client, call, isConnected, changes, devices, onNotify }: {
  readonly client: GoodVibesClient | null;
  /** Asks for the passkey when the host wants that. */
  readonly call: ProgramRpcCall;
  readonly isConnected: boolean;
  /** Another number whenever a key was saved under a new name, or deleted. */
  readonly changes: number | undefined;
  /** Those that are paired. */
  readonly devices: ReadonlyArray<{ readonly id: string; readonly name: string }>;
  readonly onNotify: Notify;
}) {
  const [stored, setStored] = useState<ReadonlySet<string>>(new Set());
  const [team, setTeam] = useState('');
  const [keyId, setKeyId] = useState('');
  const [appId, setAppId] = useState('');
  const [isForTests, setForTests] = usePlaceState('typed.pushKeys.isForTests', false);
  const [appleKey, setAppleKey] = useState('');
  const [googleKey, setGoogleKey] = useState('');
  const [deviceId, setDeviceId] = usePlaceState('typed.pushKeys.device', '');
  const [address, setAddress] = useState('');
  const { readings, read } = useReadings(client);
  const { act, isBusy } = useAct(client, onNotify, () => setStored(new Set()));
  const isOff = isBusy || !isConnected;
  const device = devices.find(({ id }) => id === deviceId) ?? devices[0];

  const readStored = (why: WhyRead): Promise<void> => (
    read<{ readonly secrets: ReadonlyArray<{ readonly key: string }> }>('stored', 'secrets.list', {}, ({ secrets }) => {
      setStored(new Set(secrets.map(({ key }) => key)));
    }, why)
  );
  useReadingByItself(client, isConnected, changes, (why) => void readStored(why));

  const saveApple = (): Promise<boolean> => act(async () => {
    const emptied = emptiedSince();
    await call('remote.push.configureApns', {
      teamId: team.trim(),
      keyId: keyId.trim(),
      privateKeyPem: typedSecret(appleKey),
      ...(appId.trim() ? { bundleId: appId.trim() } : {}),
      sandbox: isForTests,
    });
    setAppleKey(emptied(appleKey));
    void readStored({ isChanged: true });
    return 'The key for Apple is saved.';
  });
  const saveGoogle = (): Promise<boolean> => act(async () => {
    const emptied = emptiedSince();
    await call('remote.push.configureFcm', { serviceAccountJson: typedSecret(googleKey) });
    setGoogleKey(emptied(googleKey));
    void readStored({ isChanged: true });
    return 'The key for Google is saved.';
  });
  const addAddress = (): Promise<boolean> => act(async () => {
    const emptied = emptiedSince();
    await call('remote.registerPush', { deviceId: device?.id, endpoint: address.trim() });
    setAddress(emptied(address));
    return `What ${device?.name ?? 'the device'} is notified of is sent to this address too.`;
  });

  return (
    <Collapsible
      name="places.pushKeys"
      className="gv-card"
      data-testid="phone-push-keys"
      title={<strong><Bell size={13} style={{ verticalAlign: 'middle' }} /> Notifications for your own app or address</strong>}
    >
      <div className="gv-dest-stack" style={{ marginTop: 8 }}>
        <div className="gv-muted" style={SMALL}>
          The web app on a phone needs none of this: switch its notifications on under Phone. The keys are stored encrypted, and you can delete them under Keys and Passwords.
        </div>
        {readings['stored'] && <LoadStatusLine reading={readings['stored']} what="The names of the saved keys" onLoad={() => void readStored({ isByPerson: true })} />}

        <div className="gv-section-label">Through Apple{stored.has(STORED.apple) ? ' (a key is saved)' : ''}</div>
        <Field label="Team ID" help="10 letters and digits.">
          <input {...AS_TYPED} className="gv-input gv-mono" value={team} onChange={(event) => setTeam(event.target.value)} />
        </Field>
        <Field label="Key ID" help="10 letters and digits.">
          <input {...AS_TYPED} className="gv-input gv-mono" value={keyId} onChange={(event) => setKeyId(event.target.value)} />
        </Field>
        <Field label="Bundle ID of the app" help="Only when the app doesn't say it itself.">
          <input {...AS_TYPED} className="gv-input gv-mono" placeholder="com.example.app" value={appId} onChange={(event) => setAppId(event.target.value)} />
        </Field>
        <Field label="Private key" help="The whole .p8 file.">
          <SecretInput {...AS_TYPED} className="gv-input gv-mono" autoComplete="new-password" value={appleKey} onText={setAppleKey} />
        </Field>
        <label className="gv-check-label">
          <input type="checkbox" checked={isForTests} onChange={(event) => setForTests(event.target.checked)} />
          For a test version of the app
        </label>
        <div>
          <button
            type="button"
            className="gv-btn gv-btn-accent"
            disabled={isOff || team.trim().length !== 10 || keyId.trim().length !== 10 || !appleKey.trim()}
            onClick={() => void saveApple()}
          >
            Save the key for Apple
          </button>
        </div>

        <div className="gv-section-label">Through Google{stored.has(STORED.google) ? ' (a key is saved)' : ''}</div>
        <Field label="Key of the service account" help="The whole JSON file from the Firebase console.">
          <SecretInput {...AS_TYPED} className="gv-input gv-mono" autoComplete="new-password" value={googleKey} onText={setGoogleKey} />
        </Field>
        <div>
          <button type="button" className="gv-btn gv-btn-accent" disabled={isOff || !googleKey.trim()} onClick={() => void saveGoogle()}>
            Save the key for Google
          </button>
        </div>

        <div className="gv-section-label">To an address</div>
        <div className="gv-muted" style={SMALL}>GoodVibes sends each notification there as JSON with its title and text.</div>
        <Field label="What this device is notified of">
          <select className="gv-select" value={device?.id ?? ''} onChange={(event) => setDeviceId(event.target.value)}>
            {devices.length === 0 && <option value="">Pair a device first</option>}
            {devices.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
          </select>
        </Field>
        <Field label="Address">
          <input {...AS_TYPED} className="gv-input gv-mono" type="url" placeholder="https://example.com/push" value={address} onChange={(event) => setAddress(event.target.value)} />
        </Field>
        <div>
          <button type="button" className="gv-btn" disabled={isOff || !device || !address.trim()} onClick={() => void addAddress()}>Send them there too</button>
        </div>
      </div>
    </Collapsible>
  );
}
