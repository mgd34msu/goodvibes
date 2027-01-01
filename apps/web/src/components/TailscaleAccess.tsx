/** Tailscale on the computer GoodVibes runs on: how it stands, opening a port to the person's own devices, and which devices there are. */
import { useEffect, useRef, useState } from 'react';
import {
  aboutClosing, closeToTailscale, OPENINGS_READ_EVERY_MS, openToTailscale, portIn, portOfService, readOpenings, standsAs, tailscaleDeviceName, tailscaleText,
  TAILSCALE_MODULE, TAILSCALE_WORDS as WORDS,
  type TailscaleNetwork, type TailscaleOpening, type TailscaleOpenings,
} from '@goodvibes/client-runtime/tailscale';
import { safeCopyText } from '../lib/copy-text.ts';
import { countOf, isRead, isUpToDate, useReadingByItself, useReadings, type WhyRead } from '../lib/use-readings.ts';
import { useAct } from '../lib/use-action.ts';
import { useClientCalls, type ScreenPart } from '../lib/use-client-calls.ts';
import { useOnChange } from '../lib/use-on-change.ts';
import { Field } from './FormField.tsx';
import { ConfirmDialog } from './Overlays.tsx';
import { LoadStatusLine } from './LoadStatusLine.tsx';
import { ModuleOffNotice } from './ModuleOffNotice.tsx';
import { WebLink } from './WebLink.tsx';

const SMALL = { fontSize: 12 } as const;
const ANYWHERE = { minWidth: 0, overflowWrap: 'anywhere' } as const;

export function TailscaleAccess({ client, call, isConnected, onNotify }: ScreenPart) {
  const [status, setStatus] = useState<TailscaleNetwork>();
  const [typedPort, setTypedPort] = useState<string>();
  const [open, setOpen] = useState<readonly TailscaleOpening[]>([]);
  const [asked, setAsked] = useState<'open' | TailscaleOpening>();
  const { readings, read, load: loadPart } = useReadings(client);
  const { tellError } = useClientCalls(client, onNotify);
  const { act, isBusy } = useAct(client, onNotify, () => {
    setStatus(undefined);
    setTypedPort(undefined);
    setOpen([]);
    setAsked(undefined);
  });
  const reading = readings['status'];
  const isOff = isBusy || !isConnected;
  const shown = useRef({ status, reading });
  shown.current = { status, reading };
  const loadStatus = (why: WhyRead): void => void read<TailscaleNetwork>('status', 'tailscale.status', {}, setStatus, why);
  /** Reads how Tailscale stands again when `now` says something else, or when Tailscale gave no answer. */
  const checkStatus = (now?: TailscaleOpenings): void => {
    const { status: before, reading: last } = shown.current;
    if (last && !(now && before && isRead(last) && standsAs(before, now))) loadStatus({});
  };
  const loadOpen = (why: WhyRead): Promise<void> => loadPart('open', async (from, isNewest) => {
    try {
      const now = await readOpenings((method, params) => from.call(method, params));
      if (!isNewest()) return false;
      setOpen(now.open);
      checkStatus(now);
      return true;
    } catch (err) {
      checkStatus();
      throw err;
    }
  }, why);
  const load = (why: WhyRead): void => {
    loadStatus(why);
    void loadOpen(why);
  };
  useReadingByItself(client, isConnected, undefined, load);
  useEffect(() => {
    if (!isConnected || reading?.isOff) return undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let isOver = false;
    const lookLater = (): void => { timer = setTimeout(() => void look(), OPENINGS_READ_EVERY_MS); };
    const look = async (): Promise<void> => {
      if (!document.hidden) await loadOpen({});
      if (!isOver) lookLater();
    };
    lookLater();
    return () => {
      isOver = true;
      clearTimeout(timer);
    };
  }, [client, isConnected, reading?.isOff]);
  // It can have been closed elsewhere while it is asked about here
  useOnChange([open], () => setAsked((before) => (
    before === 'open' || open.some(({ address, leadsTo }) => address === before?.address && leadsTo === before.leadsTo) ? before : undefined
  )));

  const portText = typedPort ?? String(portOfService(client?.getActiveRoute()?.httpBaseUrl));
  const port = portIn(portText);
  const openPort = (): Promise<boolean> => act(async () => {
    if (port === undefined) throw new Error('Enter a port first.');
    const said = await openToTailscale(call, port);
    void loadOpen({ isChanged: true });
    return said;
  });
  const close = (opening: TailscaleOpening): Promise<boolean> => act(async () => {
    const said = await closeToTailscale(call, opening);
    setOpen((all) => all.filter((one) => one.address !== opening.address));
    void loadOpen({ isChanged: true });
    return said;
  });
  const copy = (address: string): void => void safeCopyText(address).then((isCopied) => {
    onNotify(isCopied ? 'Copied.' : "This browser didn't copy it. Select it and copy it by hand.", isCopied ? 'success' : 'error');
  });

  if (reading?.isOff) {
    return <ModuleOffNotice client={client} call={call} moduleId={TAILSCALE_MODULE} onOn={() => load({ isByPerson: true })} onError={tellError}>{WORDS.isOff}</ModuleOffNotice>;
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
        <LoadStatusLine reading={reading} what="Your Tailscale devices" onLoad={() => load({ isByPerson: true })} />
        {status && isRead(reading) && <div style={SMALL}>{tailscaleText(status)}</div>}
        <Field label={WORDS.port} help={WORDS.aboutPort}>
          <input className="gv-input" style={{ width: 100 }} inputMode="numeric" value={portText} onChange={(event) => setTypedPort(event.target.value)} />
        </Field>
        <div className="gv-row-wrap">
          <button type="submit" className="gv-btn gv-btn-accent" disabled={isOff || port === undefined}>Open It to Them</button>
        </div>
        {isRead(reading) && <LoadStatusLine reading={readings['open']} what="The addresses that are open" onLoad={() => loadOpen({ isByPerson: true })} />}
        {open.length > 0 && <strong style={SMALL}>Open to Them Now</strong>}
        {open.map((opening) => (
          <div key={opening.address} className="gv-row-between" data-row={opening.address} style={SMALL}>
            <div style={ANYWHERE}>
              {/^https?:/.test(opening.address) ? <WebLink href={opening.address}>{opening.address}</WebLink> : opening.address}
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
        {isUpToDate(reading) && peers.length === 0 && <div className="gv-muted" style={SMALL}>{WORDS.noDevices}</div>}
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
