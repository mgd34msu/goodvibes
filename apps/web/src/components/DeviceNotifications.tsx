/** Notifications on the device this page is open on, also while GoodVibes is closed there: on, off, and a test. */
import { useEffect, useState } from 'react';
import { Bell } from 'lucide-react';
import type { GoodVibesClient, PairedDevice } from '@goodvibes/client-runtime';
import { inspectBrowserPushState, sendTestPush, subscribeDevicePush, unsubscribeDevicePush, type BrowserPushState } from '../lib/push-client.ts';
import { usePwaState } from '../lib/pwa.ts';
import { mayDoEverything, useRights } from '../lib/rights.ts';
import { useAct } from '../lib/use-action.ts';
import type { Notify } from '../lib/use-client-calls.ts';
import { Field, WARNING } from './FormField.tsx';
import { ConfirmDialog } from './Overlays.tsx';
import { useBrowserAbilities } from './ThisDevice.tsx';

const SMALL = { fontSize: 12 } as const;

function stateLabel(state: BrowserPushState | undefined, isPossible: boolean): string {
  if (!isPossible) return 'not possible here';
  if (state === undefined) return '';
  if (state.ownedByOtherHost) return 'from another computer';
  return state.subscribed ? 'on' : 'off';
}

export function DeviceNotifications({ client, deviceId, choice, onDevice, onNotify }: {
  /** Asks for the passkey when the host wants that. */
  readonly client: GoodVibesClient | null;
  /** What this browser is paired as; empty when it isn't. */
  readonly deviceId: string;
  /** The devices it could be; none where it is clear. */
  readonly choice: readonly PairedDevice[];
  readonly onDevice: (deviceId: string) => void;
  readonly onNotify: Notify;
}) {
  const [state, setState] = useState<BrowserPushState>();
  const [asked, setAsked] = useState<'take' | 'end'>();
  const isEverythingHere = mayDoEverything(useRights());
  const { isSecure, push, notifications } = useBrowserAbilities();
  const { swState, swError } = usePwaState();
  const { act, isBusy } = useAct(client, onNotify, () => {
    setState(undefined);
    setAsked(undefined);
  });
  // The part that receives them is set up when the page loads. A browser refuses that where it doesn't trust the certificate.
  const isRefused = swState === 'error';
  const isPossible = isSecure && push && !isRefused;

  useEffect(() => {
    if (isRefused) return;
    let isLeft = false;
    void inspectBrowserPushState(client).then((now) => { if (!isLeft) setState(now); });
    return () => { isLeft = true; };
  }, [client, notifications, isRefused]);

  const change = (work: (of: GoodVibesClient) => Promise<string>): Promise<boolean> => act(async () => {
    if (!client) return '';
    try {
      return await work(client);
    } finally {
      setState(await inspectBrowserPushState(client));
    }
  });
  const switchOn = (isTaken: boolean): Promise<boolean> => change(async (of) => {
    await subscribeDevicePush(of, deviceId, { forceTakeover: isTaken });
    onDevice(deviceId);
    return 'Notifications are on.';
  });
  const end = (): Promise<boolean> => change(async (of) => {
    await unsubscribeDevicePush(of, deviceId);
    return 'Notifications are off.';
  });
  const test = (): Promise<boolean> => change(async (of) => {
    await sendTestPush(of, deviceId);
    return 'A test is on its way.';
  });

  const isOff = isBusy || !deviceId || !isPossible;
  const isTaken = state?.ownedByOtherHost === true;
  return (
    <div className="gv-card" data-testid="device-notifications">
      <div className="gv-row-between">
        <strong className="gv-row"><Bell size={14} /> Notifications here</strong>
        <span className={`gv-pill ${state?.subscribed ? 'gv-pill-ok' : ''}`}>{stateLabel(state, isPossible)}</span>
      </div>
      <div className="gv-muted" style={SMALL}>
        {isEverythingHere ? 'Questions from the agent and finished answers reach' : 'Finished answers reach'} this device, also while GoodVibes is closed on it.
      </div>
      {isRefused && <div role="alert" style={WARNING}>The browser did not let GoodVibes set up what receives them: {swError}</div>}
      {isTaken && (
        <div className="gv-banner-warn" style={SMALL}>
          This browser gets them from another computer now{state.ownerScope ? ` (${state.ownerScope})` : ''}. Only one at a time can send them.
        </div>
      )}
      {!deviceId && <div style={SMALL}>{choice.length > 0 ? 'Say which one this is, or pair it first' : 'Pair this device first'}, so that the computer knows where to send them.</div>}
      {choice.length > 0 && (
        <Field label="Which of the paired devices is this one?">
          <select className="gv-select" value={deviceId} onChange={(event) => onDevice(event.target.value)}>
            <option value="">none of them</option>
            {choice.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
          </select>
        </Field>
      )}
      <div className="gv-row-wrap">
        <button type="button" className="gv-btn gv-btn-accent" disabled={isOff} onClick={() => (isTaken ? setAsked('take') : void switchOn(false))}>
          {isTaken ? 'Get them from this computer' : state?.subscribed ? 'Set them up again' : 'Switch them on'}
        </button>
        {state?.subscribed && (
          <>
            {isEverythingHere && <button type="button" className="gv-btn" disabled={isOff} onClick={() => void test()}>Send a test</button>}
            <button type="button" className="gv-btn" disabled={isBusy} onClick={() => setAsked('end')}>Switch them off</button>
          </>
        )}
      </div>
      <ConfirmDialog
        open={asked !== undefined}
        title={asked === 'take' ? 'Get Notifications From This Computer?' : 'Switch Notifications Off?'}
        message={asked === 'take'
          ? 'The other computer can no longer send any to this browser.'
          : `This device no longer hears of ${isEverythingHere ? 'questions and ' : ''}finished answers while GoodVibes is closed on it.`}
        confirmLabel={asked === 'take' ? 'Get Them Here' : 'Switch Off'}
        danger
        onCancel={() => setAsked(undefined)}
        onConfirm={() => {
          setAsked(undefined);
          void (asked === 'take' ? switchOn(true) : end());
        }}
      />
    </div>
  );
}
