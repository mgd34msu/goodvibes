/** Reaching this computer from other devices: pairing them, what they need a passkey for, the relay, a web server of the person's own, and keys for programs. */
import type { ReactNode } from 'react';
import type { GoodVibesClient, ProgramRpcCall } from '@goodvibes/client-runtime';
import type { Notify } from '../lib/use-client-calls.ts';
import { AccessKeys } from './AccessKeys.tsx';
import { ReverseProxyAddresses } from './ReverseProxyAddresses.tsx';
import { PairDevice } from './PairDevice.tsx';
import { PairedDevices, usePairedDevices } from './PairedDevices.tsx';
import { Passkeys } from './Passkeys.tsx';
import { PhonePushKeys } from './PhonePushKeys.tsx';
import { RelayAccess } from './RelayAccess.tsx';
import { ModuleOffNotice } from './ModuleOffNotice.tsx';

export function RemoteAccess({ client, call, isConnected, changes, passkeyChanges, relayChanges, addressChanges, accessKeyChanges, savedKeyChanges, onNotify, onError }: {
  readonly client: GoodVibesClient | null;
  /** Asks for the passkey when the host wants that. */
  readonly call: ProgramRpcCall;
  readonly isConnected: boolean;
  /** Counts up whenever a device was paired, renamed or removed. */
  readonly changes: number | undefined;
  /** The same for the passkeys, and for when they are asked for. */
  readonly passkeyChanges: number | undefined;
  /** The same for the relay and the codes for it. */
  readonly relayChanges: number | undefined;
  /** The same for the addresses of the person's own web server. */
  readonly addressChanges: number | undefined;
  /** The same for the keys for other programs. */
  readonly accessKeyChanges: number | undefined;
  /** The same for the names of the saved keys. */
  readonly savedKeyChanges: number | undefined;
  readonly onNotify: Notify;
  readonly onError: (err: unknown) => void;
}): ReactNode {
  const list = usePairedDevices(client, isConnected, changes);
  const { devices, reading, load } = list;
  const shared = { client, call, isConnected, onNotify };
  const isOff = reading?.isOff === true;
  if (reading?.isRefused) {
    return (
      <div className="gv-card gv-muted" style={{ fontSize: 12 }}>
        This device may only do what it was paired for. Devices are paired and changed on the computer GoodVibes runs on, or on a device that may do everything.
      </div>
    );
  }
  return (
    <div className="gv-dest-grid">
      {isOff ? (
        <ModuleOffNotice client={client} call={call} moduleId="mod-remote-access" onOn={() => load({ isByPerson: true })} onError={onError}>
          Pairing devices, passkeys, the relay and keys for other programs are switched off.
        </ModuleOffNotice>
      ) : (
        <>
          <PairDevice client={client} call={call} onNotify={onNotify} />
          <PairedDevices client={client} call={call} list={list} onNotify={onNotify} />
          <Passkeys {...shared} changes={passkeyChanges} isPaired={list.isOnlyOwn} />
          <RelayAccess {...shared} changes={relayChanges} devices={devices} />
        </>
      )}
      {/* These count with the module off too, and what is typed there stays when it is switched on */}
      <ReverseProxyAddresses {...shared} changes={addressChanges} />
      {!isOff && (
        <>
          <AccessKeys {...shared} changes={accessKeyChanges} />
          <PhonePushKeys {...shared} changes={savedKeyChanges} devices={devices} />
        </>
      )}
    </div>
  );
}
