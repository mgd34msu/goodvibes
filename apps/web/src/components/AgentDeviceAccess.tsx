/** Lending the device this page is open on to the agent: what it may do there, trying that, and what it did. Then the other lent devices. */
import { useEffect, useState } from 'react';
import { Activity, Hand } from 'lucide-react';
import { aboutTakingBack, lentLine, readLentDevices, takeBackDevice } from '@goodvibes/client-runtime';
import type { LentDevice } from '@goodvibes/contracts';
import {
  DEVICE_CAPABILITIES, endLendingHere, lentDeviceOf, LENDING_CHANGED, loadPhoneNodeIdentity, savePhoneNodeIdentity,
  type DeviceCapabilityId, type DeviceGrantDecision, type PhoneNodeExecutor,
} from '../lib/phone-node.ts';
import { useReadingByItself, useReadings, type WhyRead } from '../lib/use-readings.ts';
import { isRpcNotFound } from '../lib/rpc-helpers.ts';
import { useAct } from '../lib/use-action.ts';
import { useClientCalls, type ScreenPart } from '../lib/use-client-calls.ts';
import { useOnChange } from '../lib/use-on-change.ts';
import { LIST_PAGE_ROWS } from '../lib/use-paged-list.ts';
import { Field } from './FormField.tsx';
import { LoadMore } from './LoadMore.tsx';
import { ConfirmDialog } from './Overlays.tsx';
import { LoadStatusLine } from './LoadStatusLine.tsx';

const SMALL = { fontSize: 12 } as const;
const ABILITY: Readonly<Record<DeviceCapabilityId, string>> = {
  camera: 'Take a picture with the camera',
  screen: 'Take a picture of the screen',
  location: 'Read the location',
  clipboard: 'Read what was copied last',
  notify: 'Show a notification',
};

export function AgentDeviceAccess({ client, call, isConnected, changes, executor, deviceId, deviceName, isPrimaryHost, onNotify }: ScreenPart & {
  /** Counts up whenever a device was lent or taken back. */
  readonly changes: number | undefined;
  readonly executor: PhoneNodeExecutor;
  /** What this browser is paired as; empty when it isn't. */
  readonly deviceId: string;
  readonly deviceName: string | undefined;
  /** The computer whose own settings were kept without its name in earlier versions. */
  readonly isPrimaryHost: boolean;
}) {
  const kept = { allowLegacyDefault: isPrimaryHost };
  const [lent, setLent] = useState(() => loadPhoneNodeIdentity(client, kept));
  const [typedName, setTypedName] = useState<string>();
  const [grants, setGrants] = useState(() => executor.getGrants());
  const [activity, setActivity] = useState(() => executor.getActivity());
  const [drawn, setDrawn] = useState(LIST_PAGE_ROWS);
  const [trying, setTrying] = useState<DeviceCapabilityId>();
  /** The device to take back: this one, or another. */
  const [ending, setEnding] = useState<LentDevice>();
  const [listed, setListed] = useState<readonly LentDevice[]>([]);
  const { readings, load } = useReadings(client);
  const loadLent = (why: WhyRead): void => void load('lent', async (from) => setListed(await readLentDevices((method, params) => from.call(method, params))), why);
  useReadingByItself(client, isConnected, changes, loadLent);
  const { run } = useClientCalls(client, onNotify);
  const { act, isBusy } = useAct(client, onNotify);

  useEffect(() => {
    const show = (): void => setLent(loadPhoneNodeIdentity(client, kept));
    show();
    // Also when it was taken back somewhere else.
    window.addEventListener(LENDING_CHANGED, show);
    return () => window.removeEventListener(LENDING_CHANGED, show);
  }, [client, executor, isPrimaryHost]);
  useOnChange([client, executor, isPrimaryHost], () => {
    setTypedName(undefined);
    setListed([]);
    setEnding(undefined);
  });
  useEffect(() => {
    const show = (): void => {
      setGrants(executor.getGrants());
      setActivity(executor.getActivity());
    };
    show();
    return executor.subscribe(show);
  }, [executor]);

  const name = typedName ?? lent?.label ?? deviceName ?? (window.matchMedia?.('(pointer: coarse)').matches ? 'My phone' : 'My computer');
  const others = listed.filter((device) => device.deviceId !== lent?.nodeId);
  const lend = (): Promise<boolean> => act(async () => {
    const identity = { nodeId: lent?.nodeId ?? (deviceId || `phone_${Date.now().toString(36)}`), label: name.trim() };
    await call('phone.lend', { ...lentDeviceOf(identity, executor.getGrants()) });
    savePhoneNodeIdentity({ ...identity, isListed: true }, client);
    setTypedName(undefined);
    window.dispatchEvent(new CustomEvent(LENDING_CHANGED));
    return `The agent can use this device now, as "${identity.label}".`;
  });
  const change = (ability: DeviceCapabilityId, decision: DeviceGrantDecision): void => {
    const isKnownThere = grants[ability] !== 'deny' && decision !== 'deny';
    const now = executor.setGrant(ability, decision);
    setGrants(now);
    if (lent && !isKnownThere) void run(() => call('phone.lend', { ...lentDeviceOf(lent, now) }));
  };
  const takeBack = (device: LentDevice): Promise<boolean> => act(async () => {
    const isHere = device.deviceId === lent?.nodeId;
    // Here it ends at once, whatever becomes of the call.
    if (isHere) endLendingHere(client, executor, kept);
    return await takeBackDevice(call, device).catch((err: unknown) => {
      // Before version 4.5.0 only the device itself knew that it was lent.
      if (isHere && isRpcNotFound(err)) return `The agent can no longer use "${device.name}".`;
      throw err;
    });
  });
  const tryOut = async (ability: DeviceCapabilityId): Promise<void> => {
    setTrying(ability);
    try {
      const { status, error } = await executor.executeWork({ workId: `verify_${ability}_${Date.now().toString(36)}`, capability: ability }, async () => true);
      if (status === 'completed') onNotify('It works on this device.', 'success');
      else onNotify(error ?? "It didn't work on this device.", 'error');
    } finally {
      setTrying(undefined);
    }
  };

  return (
    <div className="gv-dest-grid">
      <div className="gv-card" data-testid="agent-on-device">
        <div className="gv-row-between">
          <strong className="gv-row"><Hand size={14} /> The agent on this device</strong>
          <span className={`gv-pill ${lent ? 'gv-pill-ok' : ''}`}>{lent ? 'may use it' : 'off'}</span>
        </div>
        <div className="gv-muted" style={SMALL}>When a chat needs it, the agent can ask this device for a picture, its location or what was copied. You decide here what it gets.</div>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (name.trim() && !isBusy) void lend();
          }}
        >
          <Field label="Name the agent knows it by">
            <span className="gv-row">
              <input className="gv-input" style={{ flex: 1, minWidth: 0 }} value={name} onChange={(event) => setTypedName(event.target.value)} />
              {(!lent || name.trim() !== lent.label) && <button type="submit" className="gv-btn gv-btn-accent" disabled={isBusy || !name.trim()}>{lent ? 'Save' : 'Let the agent use it'}</button>}
              {lent && <button type="button" className="gv-btn" disabled={isBusy} onClick={() => setEnding(lentDeviceOf(lent, grants))}>Stop it</button>}
            </span>
          </Field>
        </form>
        {DEVICE_CAPABILITIES.map((ability) => (
          <div key={ability} className="gv-row-between" style={SMALL}>
            <span style={{ minWidth: 0 }}>{ABILITY[ability]}</span>
            <span className="gv-row" style={{ flexShrink: 0 }}>
              <select
                className="gv-select"
                aria-label={ABILITY[ability]}
                value={grants[ability]}
                onChange={(event) => change(ability, event.target.value as DeviceGrantDecision)}
              >
                <option value="ask">Ask each time</option>
                <option value="allow">Allow</option>
                <option value="deny">Never</option>
              </select>
              <button type="button" className="gv-btn" aria-label={`Try it: ${ABILITY[ability]}`} disabled={trying !== undefined || grants[ability] === 'deny'} onClick={() => void tryOut(ability)}>
                {trying === ability ? 'Trying…' : 'Try it'}
              </button>
            </span>
          </div>
        ))}
      </div>
      <div className="gv-card">
        <strong className="gv-row"><Activity size={14} /> What was done here{activity.length > 0 ? ` (${activity.length})` : ''}</strong>
        {activity.length === 0 && <div className="gv-muted" style={SMALL}>Nothing yet.</div>}
        <div className="gv-long-list" style={{ maxHeight: 320 }}>
          {activity.slice(0, drawn).map(({ workId, at, capability, ok, detail }) => (
            <div key={workId} className="gv-row-between" data-row={workId} style={SMALL}>
              <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
                {ABILITY[capability]}{!ok && detail && <span className="gv-muted">. {detail}</span>}
              </span>
              <span className={`gv-pill ${ok ? 'gv-pill-ok' : ''}`} style={{ flexShrink: 0 }} title={new Date(at).toLocaleString()}>{ok ? 'done' : 'not done'}</span>
            </div>
          ))}
          {activity.length > 0 && <LoadMore shown={drawn} hasMore={drawn < activity.length} onMore={() => setDrawn((now) => now + LIST_PAGE_ROWS)} />}
        </div>
      </div>
      {(others.length > 0 || readings['lent']?.problem !== undefined) && (
        <div className="gv-card">
          <strong className="gv-row"><Hand size={14} /> Other devices the agent may use</strong>
          {readings['lent']?.problem !== undefined && <LoadStatusLine reading={readings['lent']} what="The other devices" onLoad={() => loadLent({ isByPerson: true })} />}
          {others.map((device) => (
            <div key={device.deviceId} className="gv-row-between" data-row={device.deviceId} style={SMALL}>
              <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}>{device.name}<span className="gv-muted">. {lentLine(device)}</span></span>
              <button type="button" className="gv-btn" style={{ flexShrink: 0 }} aria-label={`Stop it for ${device.name}`} disabled={isBusy} onClick={() => setEnding(device)}>Stop it</button>
            </div>
          ))}
        </div>
      )}
      <ConfirmDialog
        open={ending !== undefined}
        title="Stop Lending This Device?"
        message={ending?.deviceId === lent?.nodeId ? "The agent can't use it any more. What you allowed above goes back to asking each time. What it may never do stays so." : aboutTakingBack(ending?.name ?? '')}
        confirmLabel="Stop It"
        danger
        onCancel={() => setEnding(undefined)}
        onConfirm={() => {
          const device = ending;
          setEnding(undefined);
          if (device) void takeBack(device);
        }}
      />
    </div>
  );
}
