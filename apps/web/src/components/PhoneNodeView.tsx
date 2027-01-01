/** The phone or other device this page is open on: GoodVibes as an app there, notifications, what the agent may do on it, and pairing another. */
import { useEffect, useState } from 'react';
import { mayCall } from '@goodvibes/contracts';
import { getSharedPhoneNodeExecutor, type PhoneNodeExecutor } from '../lib/phone-node.ts';
import { getSavedPushDeviceId, savePushDeviceId } from '../lib/push-client.ts';
import { isRead } from '../lib/use-readings.ts';
import { PLACES_MODULES } from '../lib/page-modules.ts';
import { isSwitchedOff, mayDoEverything, useRights } from '../lib/rights.ts';
import { useActiveState } from '../lib/use-changes.ts';
import { useClientCalls, type ScreenPart } from '../lib/use-client-calls.ts';
import { AgentDeviceAccess } from './AgentDeviceAccess.tsx';
import { DeviceNotifications } from './DeviceNotifications.tsx';
import { PairDevice } from './PairDevice.tsx';
import { PairedDevices, usePairedDevices, type PairedDeviceList } from './PairedDevices.tsx';
import { Passkeys } from './Passkeys.tsx';
import { ModuleOffNotice } from './ModuleOffNotice.tsx';
import { ThisDevice } from './ThisDevice.tsx';

/** Which of the paired devices this browser is. The one it was paired as counts also where the list can't be read. */
export function deviceOfBrowser({ devices, reading }: Pick<PairedDeviceList, 'devices' | 'reading'>, savedId: string): string {
  return !isRead(reading) || devices.some(({ id }) => id === savedId) ? savedId : devices[0]?.id ?? '';
}

export function PhoneNodeView({ client, call, isConnected, changes, passkeyChanges, executor, isPrimaryHost, onNotify }: ScreenPart & {
  /** Counts up whenever a device was paired, renamed or removed. */
  readonly changes: number | undefined;
  /** The same for the passkeys. */
  readonly passkeyChanges?: number | undefined;
  readonly executor?: PhoneNodeExecutor | undefined;
  readonly isPrimaryHost: boolean;
}) {
  const rights = useRights();
  const isEverythingHere = mayDoEverything(rights);
  const list = usePairedDevices(client, isConnected && isEverythingHere, changes);
  const [savedId, setSavedId] = useState(() => getSavedPushDeviceId(client));
  useEffect(() => setSavedId(getSavedPushDeviceId(client)), [client]);
  // The list of devices is for a connection that may do everything. The others are told which one they are.
  const isAsked = client !== null && isConnected && !isEverythingHere && !savedId;
  useEffect(() => {
    if (!isAsked) return undefined;
    let isOver = false;
    client?.call<{ readonly deviceId?: string }>('phone.lent', {}).then(({ deviceId: own }) => {
      if (!isOver && own) choose(own);
    }, () => {});
    return () => { isOver = true; };
  }, [client, isAsked]);
  const { tellError } = useClientCalls(client, onNotify);
  const { devices, reading, load } = list;
  const deviceId = deviceOfBrowser(list, savedId);
  const choose = (id: string): void => {
    savePushDeviceId(id, client);
    setSavedId(id);
  };
  const isHidden = useActiveState((state) => isSwitchedOff(state, PLACES_MODULES.remote)) === true;
  const isOff = reading?.isOff === true || isHidden;
  const mayPair = isEverythingHere && !isOff && reading?.isRefused !== true;
  // Somebody who only signed in here has no paired device, and only a paired one is told anything or lent to the agent.
  if (!isEverythingHere && !deviceId) return <div className="gv-dest-stack"><ThisDevice onNotify={onNotify} /></div>;
  // This computer's own browser can be lent without the way in for other devices.
  const agent = (
    <AgentDeviceAccess
      client={client}
      call={call}
      isConnected={isConnected}
      changes={changes}
      executor={executor ?? getSharedPhoneNodeExecutor(client)}
      deviceId={deviceId}
      deviceName={devices.find(({ id }) => id === deviceId)?.name}
      isPrimaryHost={isPrimaryHost}
      onNotify={onNotify}
    />
  );
  return (
    <div className="gv-dest-stack">
      <ThisDevice onNotify={onNotify} />
      {isOff ? (
        <>
          {!isHidden && (
            <ModuleOffNotice client={client} call={call} moduleId={PLACES_MODULES.remote} onOn={() => load({ isByPerson: true })} onError={tellError}>
              Reaching this computer from other devices is switched off, and phones need it.
            </ModuleOffNotice>
          )}
          {agent}
        </>
      ) : (
        <>
          <div className="gv-dest-grid">
            <DeviceNotifications client={client} deviceId={deviceId} choice={list.isOnlyOwn ? [] : devices} onDevice={choose} onNotify={onNotify} />
            {mayPair && <PairDevice client={client} call={call} onNotify={onNotify} />}
            {/* With full rights they are under Remote Access */}
            {!isEverythingHere && mayCall(rights, 'stepup.credentials.list') && (
              <Passkeys client={client} call={call} isConnected={isConnected} changes={passkeyChanges} isPaired mayChoose={false} onNotify={onNotify} />
            )}
          </div>
          {agent}
          {mayPair && <PairedDevices client={client} call={call} list={list} onNotify={onNotify} />}
        </>
      )}
    </div>
  );
}
