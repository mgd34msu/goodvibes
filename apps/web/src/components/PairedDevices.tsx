/** The devices that are paired with this computer: what each may do, its name, and the way to remove it. */
import { useState } from 'react';
import { Smartphone } from 'lucide-react';
import {
  aboutRemovingDevice, readPairedDevices, removeDevice, renameDevice, rightsLine, type GoodVibesClient, type PairedDevice, type ProgramRpcCall,
} from '@goodvibes/client-runtime';
import { letMakePasskey, PASSKEY_WORDS } from '@goodvibes/client-runtime/passkeys-and-access-keys';
import { usePlaceState } from '../lib/page-state.ts';
import { isUpToDate, useReadingByItself, useReadings, type Reading, type WhyRead } from '../lib/use-readings.ts';
import { useAct } from '../lib/use-action.ts';
import type { Notify } from '../lib/use-client-calls.ts';
import { ConfirmDialog } from './Overlays.tsx';
import { LoadStatusLine } from './LoadStatusLine.tsx';

export interface PairedDeviceList {
  readonly devices: readonly PairedDevice[];
  /** A device sees only itself. */
  readonly isOnlyOwn: boolean;
  readonly reading: Reading | undefined;
  readonly load: (why: WhyRead) => void;
}

const SMALL = { fontSize: 12 } as const;

/** They are read when the screen opens, and again whenever one is paired, renamed or removed. */
export function usePairedDevices(client: GoodVibesClient | null, isConnected: boolean, changes: number | undefined): PairedDeviceList {
  const [found, setFound] = useState<{ readonly devices: readonly PairedDevice[]; readonly isOnlyOwn?: boolean | undefined }>({ devices: [] });
  const { readings, load } = useReadings(client);
  const readDevices = (why: WhyRead): void => void load('devices', async (from, isNewest) => {
    const now = await readPairedDevices((method, params) => from.call(method, params));
    if (!isNewest()) return false;
    setFound(now);
    return true;
  }, why);
  useReadingByItself(client, isConnected, changes, readDevices);
  return { devices: found.devices, isOnlyOwn: found.isOnlyOwn === true, reading: readings['devices'], load: readDevices };
}

export function PairedDevices({ client, call, list, onNotify }: {
  readonly client: GoodVibesClient | null;
  /** Asks for the passkey when the host wants that. */
  readonly call: ProgramRpcCall;
  readonly list: PairedDeviceList;
  readonly onNotify: Notify;
}) {
  const { devices, isOnlyOwn, reading, load } = list;
  const [naming, setNaming] = usePlaceState<{ readonly id: string; readonly name: string } | undefined>('typed.devices.naming', undefined);
  const [removing, setRemoving] = useState<PairedDevice>();
  const { act, isBusy } = useAct(client, onNotify, () => {
    setNaming(undefined);
    setRemoving(undefined);
  });

  const rename = (): Promise<boolean> => act(async () => {
    const { id = '', name = '' } = naming ?? {};
    const said = await renameDevice(call, { id }, name);
    setNaming((now) => (now?.id === id ? undefined : now));
    load({ isChanged: true });
    return said;
  });

  return (
    <div className="gv-card" data-testid="paired-devices">
      <strong className="gv-row"><Smartphone size={13} /> Paired devices</strong>
      <LoadStatusLine reading={reading} what="The paired devices" onLoad={() => load({ isByPerson: true })} />
      {isUpToDate(reading) && devices.length === 0 && <div className="gv-muted" style={SMALL}>There are none yet.</div>}
      {isOnlyOwn && <div className="gv-muted" style={SMALL}>Here you see only this device. The others are shown on the computer GoodVibes runs on.</div>}
      {devices.map((device) => (naming?.id === device.id ? (
        <form
          key={device.id}
          className="gv-row"
          data-row={device.id}
          onSubmit={(event) => {
            event.preventDefault();
            if (naming.name.trim() && !isBusy) void rename();
          }}
        >
          <input
            className="gv-input"
            style={{ flex: 1, minWidth: 0 }}
            aria-label={`New name for ${device.name}`}
            autoFocus
            value={naming.name}
            onChange={(event) => setNaming({ id: device.id, name: event.target.value })}
          />
          <button type="submit" className="gv-btn gv-btn-accent" disabled={isBusy || !naming.name.trim()}>Save</button>
          <button type="button" className="gv-btn" onClick={() => setNaming(undefined)}>Leave it</button>
        </form>
      ) : (
        <div key={device.id} className="gv-row-between" data-row={device.id} style={SMALL}>
          <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
            {device.name}
            <span className="gv-muted">
              {device.createdAt !== undefined && ` since ${new Date(device.createdAt).toLocaleDateString([], { dateStyle: 'medium' })}`}
              . {rightsLine(device.scopes)}
            </span>
          </span>
          <span className="gv-row-wrap" style={{ justifyContent: 'flex-end' }}>
            {!isOnlyOwn && (
              <button type="button" className="gv-btn" disabled={isBusy} onClick={() => void act(() => letMakePasskey(call, device))}>{PASSKEY_WORDS.letMake}</button>
            )}
            <button type="button" className="gv-btn" disabled={isBusy} onClick={() => setNaming({ id: device.id, name: device.name })}>Rename</button>
            <button type="button" className="gv-btn" disabled={isBusy} onClick={() => setRemoving(device)}>Remove</button>
          </span>
        </div>
      )))}
      <ConfirmDialog
        open={removing !== undefined}
        title="Remove This Device?"
        message={aboutRemovingDevice(removing?.name ?? '')}
        confirmLabel="Remove"
        danger
        onCancel={() => setRemoving(undefined)}
        onConfirm={() => {
          const device = removing;
          setRemoving(undefined);
          if (!device) return;
          void act(async () => {
            const said = await removeDevice(call, device);
            load({ isChanged: true });
            return said;
          });
        }}
      />
    </div>
  );
}
