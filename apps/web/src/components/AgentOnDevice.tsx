/** Lending the device this page is open on to the agent: what it may do there, trying that, and what it did. */
import { useEffect, useState } from 'react';
import { Activity, Hand } from 'lucide-react';
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import {
  clearPhoneNodeIdentity, DEVICE_CAPABILITIES, loadPhoneNodeIdentity, savePhoneNodeIdentity,
  type DeviceCapabilityId, type DeviceGrantDecision, type PhoneNodeExecutor, type PhoneNodeIdentity,
} from '../lib/phone-node.ts';
import type { Notify } from '../lib/use-client-calls.ts';
import { useOnChange } from '../lib/use-on-change.ts';
import { LIST_PAGE_ROWS } from '../lib/use-paged-list.ts';
import { Field } from './FormField.tsx';
import { ListEnd } from './ListEnd.tsx';
import { ConfirmDialog } from './Overlays.tsx';

const SMALL = { fontSize: 12 } as const;
const ABILITY: Readonly<Record<DeviceCapabilityId, string>> = {
  camera: 'Take a picture with the camera',
  screen: 'Take a picture of the screen',
  location: 'Read the location',
  clipboard: 'Read what was copied last',
  notify: 'Show a notification',
};
const CHANGED_EVENT = 'goodvibes:phone-node-changed';

const tellApp = (detail: PhoneNodeIdentity | null): void => {
  window.dispatchEvent(new CustomEvent(CHANGED_EVENT, { detail }));
};

export function AgentOnDevice({ client, executor, deviceId, deviceName, isPrimaryHost, onNotify }: {
  readonly client: GoodVibesClient | null;
  readonly executor: PhoneNodeExecutor;
  /** What this browser is paired as; empty when it isn't. */
  readonly deviceId: string;
  readonly deviceName: string | undefined;
  /** The computer whose own settings were kept without its name in earlier versions. */
  readonly isPrimaryHost: boolean;
  readonly onNotify: Notify;
}) {
  const kept = { allowLegacyDefault: isPrimaryHost };
  const [lent, setLent] = useState(() => loadPhoneNodeIdentity(client, kept));
  const [typedName, setTypedName] = useState<string>();
  const [grants, setGrants] = useState(() => executor.getGrants());
  const [activity, setActivity] = useState(() => executor.getActivity());
  const [drawn, setDrawn] = useState(LIST_PAGE_ROWS);
  const [trying, setTrying] = useState<DeviceCapabilityId>();
  const [isEnding, setEnding] = useState(false);

  useEffect(() => setLent(loadPhoneNodeIdentity(client, kept)), [client, executor, isPrimaryHost]);
  useOnChange([client, executor, isPrimaryHost], () => setTypedName(undefined));
  useEffect(() => {
    const show = (): void => {
      setGrants(executor.getGrants());
      setActivity(executor.getActivity());
    };
    show();
    return executor.subscribe(show);
  }, [executor]);

  const name = typedName ?? lent?.label ?? deviceName ?? 'My phone';
  const lend = (): void => {
    const identity = { nodeId: deviceId || `phone_${Date.now().toString(36)}`, label: name.trim() || 'My phone' };
    savePhoneNodeIdentity(identity, client);
    const now = loadPhoneNodeIdentity(client, kept) ?? identity;
    setLent(now);
    tellApp(now);
    onNotify(`The agent can use this device now, as "${now.label}".`, 'success');
  };
  const takeBack = (): void => {
    executor.clearExecutedMarkers();
    executor.resetGrants(kept);
    clearPhoneNodeIdentity(client, kept);
    setLent(null);
    tellApp(null);
    onNotify('The agent can no longer use this device.', 'info');
  };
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
            lend();
          }}
        >
          <Field label="Name the agent knows it by">
            <span className="gv-row">
              <input className="gv-input" style={{ flex: 1, minWidth: 0 }} value={name} onChange={(event) => setTypedName(event.target.value)} />
              {(!lent || name.trim() !== lent.label) && <button type="submit" className="gv-btn gv-btn-accent" disabled={!name.trim()}>{lent ? 'Save' : 'Let the agent use it'}</button>}
              {lent && <button type="button" className="gv-btn" onClick={() => setEnding(true)}>Stop it</button>}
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
                onChange={(event) => setGrants(executor.setGrant(ability, event.target.value as DeviceGrantDecision))}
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
            <div key={workId} className="gv-row-between" style={SMALL}>
              <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
                {ABILITY[capability]}{!ok && detail && <span className="gv-muted">. {detail}</span>}
              </span>
              <span className={`gv-pill ${ok ? 'gv-pill-ok' : ''}`} style={{ flexShrink: 0 }} title={new Date(at).toLocaleString()}>{ok ? 'done' : 'not done'}</span>
            </div>
          ))}
          {activity.length > 0 && <ListEnd shown={drawn} hasMore={drawn < activity.length} onMore={() => setDrawn((now) => now + LIST_PAGE_ROWS)} />}
        </div>
      </div>
      <ConfirmDialog
        open={isEnding}
        title="Stop Lending This Device?"
        message="The agent can't use it any more. What you allowed above goes back to asking each time."
        confirmLabel="Stop It"
        danger
        onCancel={() => setEnding(false)}
        onConfirm={() => {
          setEnding(false);
          takeBack();
        }}
      />
    </div>
  );
}
