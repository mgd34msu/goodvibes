/** Tailscale on the computer GoodVibes runs on: how it stands, opening a port to the person's own devices, and which devices there are. */
import { useState } from 'react';
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import { safeCopyText } from '../lib/safe-browser.ts';
import { countOf, isRead, useReadingByItself, useReadings, type WhyRead } from '../lib/readings.ts';
import { useAct } from '../lib/use-act.ts';
import { useClientCalls, type ScreenPart } from '../lib/use-client-calls.ts';
import { Field } from './FormField.tsx';
import { ConfirmDialog } from './Overlays.tsx';
import { ReadingLine } from './ReadingLine.tsx';
import { SwitchedOff } from './SwitchedOff.tsx';

interface TailscaleDevice {
  readonly id: string;
  readonly hostName: string;
  readonly dnsName?: string | undefined;
  readonly online: boolean;
}

interface TailscaleStatus {
  readonly backendState: string;
  readonly self?: TailscaleDevice | undefined;
  readonly peers: readonly TailscaleDevice[];
}

/** One address on this computer that is open to them; anything on it can have opened one. */
interface TailscaleOpening {
  readonly address: string;
  readonly leadsTo: string;
  readonly isPublic: boolean;
}

const SMALL = { fontSize: 12 } as const;
const ANYWHERE = { minWidth: 0, overflowWrap: 'anywhere' } as const;
const USUAL_PORT = 4878;

/** The port GoodVibes answers at, where the app is connected to it directly. */
function portOf(client: GoodVibesClient | null): number {
  const base = client?.getActiveRoute()?.httpBaseUrl;
  const { protocol = '', port = '' } = base && URL.canParse(base) ? new URL(base) : {};
  return protocol === 'http:' && port ? Number(port) : USUAL_PORT;
}

function statusLine({ backendState, self }: TailscaleStatus): string {
  switch (backendState) {
    case 'Running': return self?.dnsName ? `Tailscale is connected. This computer is ${self.dnsName} there.` : 'Tailscale is connected.';
    case 'Stopped': return 'Tailscale is not connected on this computer.';
    case 'NeedsLogin': return 'Nobody is signed in to Tailscale on this computer.';
    case 'Starting': return 'Tailscale is starting.';
    default: return 'Tailscale is not running on this computer.';
  }
}

export function TailscaleAccess({ client, call, isConnected, onNotify }: ScreenPart) {
  const [status, setStatus] = useState<TailscaleStatus>();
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
    void read<TailscaleStatus>('status', 'tailscale.status', {}, setStatus, why);
    loadOpen(why);
  };
  useReadingByItself(client, isConnected, undefined, load);

  const portText = typedPort ?? String(portOf(client));
  const port = Number(portText);
  const isPort = /^\d+$/.test(portText.trim()) && port >= 1 && port <= 65_535;
  const openPort = (): Promise<boolean> => act(async () => {
    await call('tailscale.serveEnable', { port });
    loadOpen({ isChanged: true });
    return 'Your Tailscale devices can open it now.';
  });
  const close = ({ address }: TailscaleOpening): Promise<boolean> => act(async () => {
    await call('tailscale.serveDisable', { address });
    setOpen((all) => all.filter((one) => one.address !== address));
    loadOpen({ isChanged: true });
    return `Your Tailscale devices can't open ${address} any more.`;
  });
  const copy = (address: string): void => void safeCopyText(address).then((isCopied) => {
    onNotify(isCopied ? 'Copied.' : "This browser didn't copy it. Select it and copy it by hand.", isCopied ? 'success' : 'error');
  });

  if (reading?.isOff) {
    return <SwitchedOff client={client} call={call} moduleId="mod-tailscale" onOn={() => load({ isByPerson: true })} onError={tellError}>Tailscale is switched off in GoodVibes.</SwitchedOff>;
  }
  const peers = status?.peers ?? [];
  return (
    <div className="gv-dest-grid">
      <form
        className="gv-card"
        onSubmit={(event) => {
          event.preventDefault();
          if (isPort && !isOff) setAsked('open');
        }}
      >
        <strong>Open GoodVibes on Your Tailscale Devices</strong>
        <ReadingLine reading={reading} what="Your Tailscale devices" onLoad={() => load({ isByPerson: true })} />
        {status && <div style={SMALL}>{statusLine(status)}</div>}
        <Field label="Port on this computer" help={`GoodVibes usually answers at ${USUAL_PORT}.`}>
          <input className="gv-input" style={{ width: 100 }} inputMode="numeric" value={portText} onChange={(event) => setTypedPort(event.target.value)} />
        </Field>
        <div className="gv-row-wrap">
          <button type="submit" className="gv-btn gv-btn-accent" disabled={isOff || !isPort}>Open It to Them</button>
        </div>
        {isRead(reading) && <ReadingLine reading={readings['open']} what="The addresses that are open" onLoad={() => loadOpen({ isByPerson: true })} />}
        {open.length > 0 && <strong style={SMALL}>Open to Them Now</strong>}
        {open.map((opening) => (
          <div key={opening.address} className="gv-row-between" style={SMALL}>
            <div style={ANYWHERE}>
              {/^https?:/.test(opening.address) ? <a href={opening.address} target="_blank" rel="noreferrer">{opening.address}</a> : opening.address}
              {opening.leadsTo && <div className="gv-muted">Leads to {opening.leadsTo}</div>}
              {opening.isPublic && <div>Tailscale Funnel is on for it, so everybody on the internet can open it.</div>}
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
        {isRead(reading) && peers.length === 0 && <div className="gv-muted" style={SMALL}>There is no other device.</div>}
        {peers.map(({ id, hostName, dnsName, online }) => (
          <div key={id} className="gv-row-between" style={SMALL}>
            <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}>{hostName || dnsName || id}</span>
            <span className="gv-pill">{online ? 'online' : 'offline'}</span>
          </div>
        ))}
      </div>
      <ConfirmDialog
        open={asked !== undefined}
        title={asked === 'open' ? `Open Port ${portText.trim()} to Your Tailscale Devices?` : 'Close It to Your Tailscale Devices?'}
        message={asked === 'open'
          ? 'Every device in your Tailscale network can open what answers there. For GoodVibes itself they still need a token or a pairing code.'
          : `Devices that use ${asked?.address ?? 'it'} lose the connection.`}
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
