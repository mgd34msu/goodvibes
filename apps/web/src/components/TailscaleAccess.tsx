/** Tailscale on the computer GoodVibes runs on: how it stands, opening a port to the person's own devices, and which devices there are. */
import { useState } from 'react';
import {
  aboutClosing, closeToTailscale, openToTailscale, portIn, portOfService, tailscaleDeviceName, tailscaleText, TAILSCALE_MODULE, TAILSCALE_WORDS as WORDS,
  type TailscaleNetwork, type TailscaleOpening,
} from '@goodvibes/client-runtime/tailscale';
import { safeCopyText } from '../lib/safe-browser.ts';
import { countOf, isRead, useReadingByItself, useReadings, type WhyRead } from '../lib/readings.ts';
import { useAct } from '../lib/use-act.ts';
import { useClientCalls, type ScreenPart } from '../lib/use-client-calls.ts';
import { Field } from './FormField.tsx';
import { ConfirmDialog } from './Overlays.tsx';
import { ReadingLine } from './ReadingLine.tsx';
import { SwitchedOff } from './SwitchedOff.tsx';

const SMALL = { fontSize: 12 } as const;
const ANYWHERE = { minWidth: 0, overflowWrap: 'anywhere' } as const;

export function TailscaleAccess({ client, call, isConnected, onNotify }: ScreenPart) {
  const [status, setStatus] = useState<TailscaleNetwork>();
  const [typedPort, setTypedPort] = useState<string>();
  const [open, setOpen] = useState<readonly TailscaleOpening[]>([]);
  const [asked, setAsked] = useState<'open' | TailscaleOpening>();
  const { readings, read } = useReadings(client);
  const { tellError } = useClientCalls(client, onNotify);
  const { act, isBusy } = useAct(client, onNotify, () => {
    setStatus(undefined);
    setTypedPort(undefined);
    setOpen([]);
    setAsked(undefined);
  });
  const reading = readings['status'];
  const isOff = isBusy || !isConnected;
  const loadOpen = (why: WhyRead): void => void read<{ readonly open: readonly TailscaleOpening[] }>('open', 'tailscale.serveList', {}, (r) => setOpen(r.open), why);
  const load = (why: WhyRead): void => {
    void read<TailscaleNetwork>('status', 'tailscale.status', {}, setStatus, why);
    loadOpen(why);
  };
  useReadingByItself(client, isConnected, undefined, load);

  const portText = typedPort ?? String(portOfService(client?.getActiveRoute()?.httpBaseUrl));
  const port = portIn(portText);
  const openPort = (): Promise<boolean> => act(async () => {
    if (port === undefined) throw new Error('Enter a port first.');
    const said = await openToTailscale(call, port);
    loadOpen({ isChanged: true });
    return said;
  });
  const close = (opening: TailscaleOpening): Promise<boolean> => act(async () => {
    const said = await closeToTailscale(call, opening);
    setOpen((all) => all.filter((one) => one.address !== opening.address));
    loadOpen({ isChanged: true });
    return said;
  });
  const copy = (address: string): void => void safeCopyText(address).then((isCopied) => {
    onNotify(isCopied ? 'Copied.' : "This browser didn't copy it. Select it and copy it by hand.", isCopied ? 'success' : 'error');
  });

  if (reading?.isOff) {
    return <SwitchedOff client={client} call={call} moduleId={TAILSCALE_MODULE} onOn={() => load({ isByPerson: true })} onError={tellError}>{WORDS.isOff}</SwitchedOff>;
  }
  const peers = status?.peers ?? [];
  return (
    <div className="gv-dest-grid">
      <form
        className="gv-card"
        onSubmit={(event) => {
          event.preventDefault();
          if (port !== undefined && !isOff) setAsked('open');
        }}
      >
        <strong>Open GoodVibes on Your Tailscale Devices</strong>
        <ReadingLine reading={reading} what="Your Tailscale devices" onLoad={() => load({ isByPerson: true })} />
        {status && <div style={SMALL}>{tailscaleText(status)}</div>}
        <Field label={WORDS.port} help={WORDS.aboutPort}>
          <input className="gv-input" style={{ width: 100 }} inputMode="numeric" value={portText} onChange={(event) => setTypedPort(event.target.value)} />
        </Field>
        <div className="gv-row-wrap">
          <button type="submit" className="gv-btn gv-btn-accent" disabled={isOff || port === undefined}>Open It to Them</button>
        </div>
        {isRead(reading) && <ReadingLine reading={readings['open']} what="The addresses that are open" onLoad={() => loadOpen({ isByPerson: true })} />}
        {open.length > 0 && <strong style={SMALL}>Open to Them Now</strong>}
        {open.map((opening) => (
          <div key={opening.address} className="gv-row-between" data-row={opening.address} style={SMALL}>
            <div style={ANYWHERE}>
              {/^https?:/.test(opening.address) ? <a href={opening.address} target="_blank" rel="noreferrer">{opening.address}</a> : opening.address}
              {opening.leadsTo && <div className="gv-muted">Leads to {opening.leadsTo}</div>}
              {opening.isPublic && <div>{WORDS.isPublic}</div>}
            </div>
            <div className="gv-row">
              <button type="button" className="gv-btn" aria-label={`Copy ${opening.address}`} onClick={() => copy(opening.address)}>Copy</button>
              <button type="button" className="gv-btn" aria-label={`Close ${opening.address}`} disabled={isOff} onClick={() => setAsked(opening)}>Close</button>
            </div>
          </div>
        ))}
      </form>
      <div className="gv-card">
        <strong>Your Tailscale Devices{countOf(peers.length)}</strong>
        {isRead(reading) && peers.length === 0 && <div className="gv-muted" style={SMALL}>{WORDS.noDevices}</div>}
        {peers.map((device) => (
          <div key={device.id} className="gv-row-between" data-row={device.id} style={SMALL}>
            <span style={ANYWHERE}>{tailscaleDeviceName(device)}</span>
            <span className="gv-pill">{device.online ? 'online' : 'offline'}</span>
          </div>
        ))}
      </div>
      <ConfirmDialog
        open={asked !== undefined}
        title={asked === 'open' ? `Open Port ${portText.trim()} to Your Tailscale Devices?` : 'Close It to Your Tailscale Devices?'}
        message={asked === 'open' ? WORDS.aboutOpening : aboutClosing(asked?.address ?? 'it')}
        confirmLabel={asked === 'open' ? 'Open It' : 'Close It'}
        danger
        onCancel={() => setAsked(undefined)}
        onConfirm={() => {
          setAsked(undefined);
          if (asked) void (asked === 'open' ? openPort() : close(asked));
        }}
      />
    </div>
  );
}
