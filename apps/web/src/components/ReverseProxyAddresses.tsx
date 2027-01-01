/** The addresses at which the person's own web server passes GoodVibes on: the list, a new one, and the way to remove one. */
import { useState } from 'react';
import { Globe } from 'lucide-react';
import {
  aboutRemovingAddress, addOwnAddress, OWN_ADDRESS_WORDS as WORDS, readOwnAddresses, removeOwnAddress, type OwnAddress,
} from '@goodvibes/client-runtime/reverse-proxy-addresses';
import { usePlaceState } from '../lib/page-state.ts';
import { isUpToDate, useReadingByItself, useReadings, type WhyRead } from '../lib/use-readings.ts';
import { emptiedSince } from '../lib/form-reset.ts';
import { useAct } from '../lib/use-action.ts';
import type { ScreenPart } from '../lib/use-client-calls.ts';
import { useOnChange } from '../lib/use-on-change.ts';
import { AS_TYPED, Field } from './FormField.tsx';
import { ConfirmDialog } from './Overlays.tsx';
import { LoadStatusLine } from './LoadStatusLine.tsx';

const SMALL = { fontSize: 12 } as const;

export function ReverseProxyAddresses({ client, call, isConnected, changes, onNotify }: ScreenPart & {
  /** Another number whenever one was added or removed. */
  readonly changes: number | undefined;
}) {
  const [addresses, setAddresses] = useState<readonly OwnAddress[]>([]);
  const [typed, setTyped] = usePlaceState('typed.ownAddress', '');
  const [removing, setRemoving] = useState<string>();
  const { readings, load } = useReadings(client);
  const { act, isBusy } = useAct(client, onNotify, () => {
    setAddresses([]);
    setRemoving(undefined);
  });
  const reading = readings['addresses'];
  const isOff = isBusy || !isConnected;
  const asked = addresses.find(({ address }) => address === removing);

  const read = (why: WhyRead): void => void load('addresses', async (from, isNewest) => {
    const now = await readOwnAddresses((method, params) => from.call(method, params));
    if (!isNewest()) return false;
    setAddresses(now);
    return true;
  }, why);
  useReadingByItself(client, isConnected, changes, read);
  // It can have been removed elsewhere while it is asked about here
  useOnChange([addresses], () => setRemoving((now) => (addresses.some(({ address }) => address === now) ? now : undefined)));

  const add = (): Promise<boolean> => act(async () => {
    const emptied = emptiedSince();
    const said = await addOwnAddress(call, typed);
    setTyped(emptied(typed));
    read({ isChanged: true });
    return said;
  });
  const remove = (address: string): Promise<boolean> => act(async () => {
    const said = await removeOwnAddress(call, address);
    read({ isChanged: true });
    return said;
  });

  return (
    <div className="gv-card" data-testid="own-addresses">
      <strong className="gv-row"><Globe size={13} /> {WORDS.title}</strong>
      <div className="gv-muted" style={SMALL}>{WORDS.about}</div>
      <form
        className="gv-row-wrap"
        style={{ alignItems: 'flex-end' }}
        onSubmit={(event) => {
          event.preventDefault();
          if (typed.trim() && !isOff) void add();
        }}
      >
        <span style={{ flex: '1 1 240px', minWidth: 0 }}>
          <Field label={WORDS.field}>
            <input {...AS_TYPED} className="gv-input gv-mono" placeholder={WORDS.example} value={typed} onChange={(event) => setTyped(event.target.value)} />
          </Field>
        </span>
        <button type="submit" className="gv-btn gv-btn-accent" disabled={isOff || !typed.trim()}>Add</button>
      </form>
      <LoadStatusLine reading={reading} what="The addresses" onLoad={() => read({ isByPerson: true })} />
      {isUpToDate(reading) && addresses.length === 0 && <div className="gv-muted" style={SMALL}>There are none.</div>}
      {addresses.map(({ address, isPreview }) => (
        <div key={address} className="gv-row-between" data-row={address} style={SMALL}>
          <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
            {address}
            {isPreview && <span style={{ color: 'var(--warn)' }}> {WORDS.isPreview}</span>}
          </span>
          <button type="button" className="gv-btn" style={{ flexShrink: 0 }} aria-label={`Remove ${address}`} disabled={isOff} onClick={() => setRemoving(address)}>Remove</button>
        </div>
      ))}
      <ConfirmDialog
        open={asked !== undefined}
        title="Remove This Address?"
        message={aboutRemovingAddress(asked?.address ?? '')}
        confirmLabel="Remove"
        danger
        onCancel={() => setRemoving(undefined)}
        onConfirm={() => {
          setRemoving(undefined);
          if (asked) void remove(asked.address);
        }}
      />
    </div>
  );
}
