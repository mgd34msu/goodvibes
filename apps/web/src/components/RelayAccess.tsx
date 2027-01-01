/** Reaching this computer through a relay: its address, whether it is on, and the codes devices connect with. */
import { useState } from 'react';
import { Radio } from 'lucide-react';
import {
  aboutEndingCode, deviceOfCode, endRelayCode, makeRelayCode, readRelay, RELAY_WORDS, relayCodeLine, renewRelayIdentity, saveRelayAddress, turnRelay,
  type GoodVibesClient, type MadeRelayCode, type ProgramRpcCall, type RelayCode, type RelayStatus,
} from '@goodvibes/client-runtime';
import { usePlaceState } from '../lib/page-state.ts';
import { isRead, useReadingByItself, useReadings, type WhyRead } from '../lib/use-readings.ts';
import { useAct } from '../lib/use-action.ts';
import type { Notify } from '../lib/use-client-calls.ts';
import { AS_TYPED, Field } from './FormField.tsx';
import { ConfirmDialog } from './Overlays.tsx';
import { Switch } from './ProgramAccountForm.tsx';
import { LoadStatusLine } from './LoadStatusLine.tsx';
import { OneTimeSecret } from './OneTimeSecret.tsx';

const SMALL = { fontSize: 12 } as const;

export function RelayAccess({ client, call, isConnected, changes, devices, onNotify }: {
  readonly client: GoodVibesClient | null;
  /** Asks for the passkey when the host wants that. */
  readonly call: ProgramRpcCall;
  readonly isConnected: boolean;
  /** Another number whenever the relay answered or went away, or its address, its switch or a code for it changed. */
  readonly changes: number | undefined;
  /** Those that are paired. */
  readonly devices: ReadonlyArray<{ readonly id: string; readonly name: string }>;
  readonly onNotify: Notify;
}) {
  const [status, setStatus] = useState<RelayStatus>();
  const [codes, setCodes] = useState<readonly RelayCode[]>([]);
  /** Only what is being typed; the field shows what is saved otherwise. */
  const [typed, setTyped] = useState<string>();
  const [deviceId, setDeviceId] = usePlaceState('typed.relay.device', '');
  const [made, setMade] = useState<MadeRelayCode>();
  const [ending, setEnding] = useState<RelayCode>();
  const [isRenewing, setRenewing] = useState(false);
  const { readings, load } = useReadings(client);
  const { act, isBusy } = useAct(client, onNotify, () => {
    setStatus(undefined);
    setCodes([]);
    setTyped(undefined);
    setDeviceId('');
    setMade(undefined);
    setEnding(undefined);
    setRenewing(false);
  });
  const isOff = isBusy || !isConnected;
  const address = (typed ?? status?.relayUrl ?? '').trim();
  const isOn = status?.enabled === true;

  const read = (why: WhyRead): Promise<void> => load('relay', async (from, isNewest) => {
    const now = await readRelay((method, params) => from.call(method, params));
    if (!isNewest()) return false;
    setStatus(now.status);
    setCodes(now.codes);
    return true;
  }, why);
  useReadingByItself(client, isConnected, changes, (why) => void read(why));

  const save = async (): Promise<string> => {
    const said = await saveRelayAddress(call, address);
    setTyped((now) => (now?.trim() === address ? undefined : now));
    return said;
  };
  const saveTyped = async (): Promise<readonly string[]> => (address === status?.relayUrl ? [] : [await save()]);
  const change = (work: () => Promise<string>): Promise<boolean> => act(async () => {
    try {
      return await work();
    } finally {
      void read({ isChanged: true });
    }
  });
  const turn = (on: boolean): Promise<boolean> => change(async () => {
    const saved = on ? await saveTyped() : [];
    return [...saved, await turnRelay(call, on)].join(' ');
  });
  const make = (): Promise<boolean> => change(async () => {
    // A device with a code for another relay than the one this computer is at would never reach it
    const saved = await saveTyped();
    const code = await makeRelayCode(call, address, devices.find(({ id }) => id === deviceId));
    setMade(code);
    return [...saved, code.said].join(' ');
  });

  return (
    <div className="gv-card" data-testid="relay-access">
      <label className="gv-row-between">
        <strong className="gv-row"><Radio size={13} /> Through a relay</strong>
        <Switch label="Reach this computer through a relay" isOn={isOn} disabled={isOff || !status || (!isOn && !address)} onChange={(on) => void turn(on)} />
      </label>
      <div className="gv-muted" style={SMALL}>
        {RELAY_WORDS.about} {RELAY_WORDS.own} <code>{RELAY_WORDS.ownCommand}</code>
      </div>
      <LoadStatusLine reading={readings['relay']} what="The relay and its codes" onLoad={() => void read({ isByPerson: true })} />
      {isOn && <div role="status" style={SMALL}>{status.words}</div>}
      <Field label="Address of the relay">
        <span className="gv-row">
          <input
            {...AS_TYPED}
            className="gv-input gv-mono"
            style={{ flex: 1, minWidth: 0 }}
            placeholder={RELAY_WORDS.example}
            value={typed ?? status?.relayUrl ?? ''}
            onChange={(event) => setTyped(event.target.value)}
          />
          {isOn && typed !== undefined && typed.trim() !== status.relayUrl && (
            <button type="button" className="gv-btn" disabled={isOff || !address} onClick={() => void change(save)}>Save</button>
          )}
        </span>
      </Field>
      {isOn && (
        <div className="gv-row-wrap" style={{ alignItems: 'flex-end' }}>
          <Field label="Connect through it">
            <select className="gv-select" value={deviceId} onChange={(event) => setDeviceId(event.target.value)}>
              <option value="">a new device</option>
              {devices.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
            </select>
          </Field>
          <button type="button" className="gv-btn gv-btn-accent" disabled={isOff || !address} onClick={() => void make()}>Show the code for it</button>
          <button type="button" className="gv-btn" disabled={isOff} onClick={() => setRenewing(true)}>{RELAY_WORDS.newIdentity}</button>
        </div>
      )}
      {made && (
        <>
          <div style={SMALL}>
            {made.about}
            {made.pairingCode && <> The pairing code it asks for is <strong className="gv-mono">{made.pairingCode}</strong></>}
          </div>
          <OneTimeSecret text={made.text} picture={made.svg} onHide={() => setMade(undefined)} onNotify={onNotify} />
        </>
      )}
      {isRead(readings['relay']) && codes.length > 0 && (
        <>
          <div className="gv-section-label">Devices that have a code</div>
          {codes.map((code) => (
            <div key={code.id} className="gv-row-between" data-row={code.id} style={SMALL}>
              <span>{deviceOfCode(code, devices)}<span className="gv-muted">, {relayCodeLine(code, status?.relayUrl ?? '')}</span></span>
              <button type="button" className="gv-btn" disabled={isOff} onClick={() => setEnding(code)}>End it</button>
            </div>
          ))}
        </>
      )}
      <ConfirmDialog
        open={ending !== undefined}
        title="End This Code?"
        message={ending ? aboutEndingCode(ending, devices, codes) : ''}
        confirmLabel="End It"
        danger
        onCancel={() => setEnding(undefined)}
        onConfirm={() => {
          setEnding(undefined);
          if (ending) void change(() => endRelayCode(call, ending.id));
        }}
      />
      <ConfirmDialog
        open={isRenewing}
        title="Get a New Identity?"
        message={RELAY_WORDS.aboutNewIdentity}
        confirmLabel="Get It"
        danger
        onCancel={() => setRenewing(false)}
        onConfirm={() => {
          setRenewing(false);
          setMade(undefined);
          void change(() => renewRelayIdentity(call));
        }}
      />
    </div>
  );
}
