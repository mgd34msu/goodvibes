/** Links that open one chat in a browser without signing in. */
import { useState } from 'react';
import { Link2 } from 'lucide-react';
import type { GoodVibesClient, ProgramRpcCall } from '@goodvibes/client-runtime';
import { EVERY_UNITS, type EveryUnit, type GuestAccessRole, type SessionRecord } from '@goodvibes/contracts';
import { safeCopyText } from '../lib/copy-text.ts';
import {
  addressForLinks, assessPairingOrigin, isThroughRelay, savePairingOrigin, type PairingOriginPosture,
} from '../lib/pairing-origin.ts';
import { useHoldPage, usePlaceState } from '../lib/page-state.ts';
import { isUpToDate, useListReading } from '../lib/use-readings.ts';
import { useAct } from '../lib/use-action.ts';
import type { Notify } from '../lib/use-client-calls.ts';
import { useLinkAddress } from '../lib/use-link-address.ts';
import { AS_TYPED, Field } from './FormField.tsx';
import { LoadMore } from './LoadMore.tsx';
import { LoadStatusLine } from './LoadStatusLine.tsx';
import { WebLink } from './WebLink.tsx';

interface ShareLink {
  readonly id: string;
  readonly role: GuestAccessRole;
  readonly expiresAt: number;
  readonly maxUses: number;
  readonly usesCount: number;
}

const MOST_DAYS = 30;
const MOST_USES = 10_000;

const SMALL = { fontSize: 12 } as const;

const times = (count: number): string => (count === 1 ? 'once' : `${count} times`);

function stateOf({ expiresAt, maxUses, usesCount }: ShareLink): string {
  const until = new Date(expiresAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
  if (expiresAt <= Date.now()) return `ran out ${until}`;
  const opened = usesCount === 0 ? 'not opened yet' : `opened ${times(usesCount)}`;
  return `until ${until}, ${opened}, ${usesCount >= maxUses ? 'can\'t be opened again' : `can be opened ${times(maxUses - usesCount)}${usesCount > 0 ? ' more' : ''}`}`;
}

function addressHelp(posture: PairingOriginPosture, isRelayed: boolean): string | undefined {
  if (posture === 'loopback-unreachable') {
    return 'A link with this address opens only on this computer. For other devices, enter the address they reach it at, such as the one from Tailscale or Cloudflare Tunnel.';
  }
  if (isRelayed) return "You are connected through the relay, but a link doesn't go through it. Enter an address at which others reach the computer GoodVibes runs on.";
  return posture === 'invalid' ? 'Enter an address that begins with https:// or http://.' : undefined;
}

export function ShareLinks({ client, call, isConnected, session, onNotify }: {
  readonly client: GoodVibesClient | null;
  /** Asks for the passkey when the host wants that. */
  readonly call: ProgramRpcCall;
  readonly isConnected: boolean;
  readonly session: SessionRecord;
  readonly onNotify: Notify;
}) {
  const { id: sessionId, status } = session;
  const [role, setRole] = usePlaceState<'view' | 'participate'>(`typed.links.role ${sessionId}`, 'view');
  const [lasts, setLasts] = usePlaceState<{ readonly count: string; readonly unit: EveryUnit }>(`typed.links.lasts ${sessionId}`, { count: '1', unit: 'days' });
  const [uses, setUses] = useState('1');
  /** Only what is being typed; the field shows the known address otherwise. */
  const [typed, setTyped] = useState<string>();
  const [token, setToken] = useState<string>();
  const [isCopied, setCopied] = useState(false);
  // The page that is loaded for a new version doesn't have it any more
  useHoldPage(() => token !== undefined && !isCopied);
  const { list, reading, load } = useListReading<ShareLink>(client, isConnected, undefined, async (from, { limit, offset }) => {
    const { links, total } = await from('share.list', { sessionId, limit, offset }) as { readonly links: readonly ShareLink[]; readonly total: number };
    return { items: links, total };
  });
  const { act, isBusy } = useAct(client, onNotify, () => {
    setTyped(undefined);
    setToken(undefined);
  });
  const isOff = isBusy || !isConnected;
  const ttlMs = Math.round(Number(lasts.count) * EVERY_UNITS[lasts.unit]);
  const isTime = ttlMs >= EVERY_UNITS.minutes && ttlMs <= MOST_DAYS * EVERY_UNITS.days;
  const maxUses = Number(uses);
  const isCount = Number.isInteger(maxUses) && maxUses >= 1 && maxUses <= MOST_USES;
  const known = useLinkAddress(client);
  const { origin, posture } = assessPairingOrigin(typed ?? known);
  const isAddress = posture !== 'invalid';
  const linkOf = (secret: string): string => `${origin}/#/share/${encodeURIComponent(secret)}`;
  const madeUrl = token !== undefined && isAddress ? linkOf(token) : undefined;

  const create = (): Promise<boolean> => act(async () => {
    const made = await call('share.create', { sessionId, role, ttlMs, maxUses }) as { readonly token: string };
    setToken(made.token);
    void load({});
    const isDone = await safeCopyText(linkOf(made.token));
    setCopied(isDone);
    return isDone ? 'The link is made and copied.' : 'The link is made.';
  });
  /** For the next link and for pairing. */
  const keepAddress = (): void => {
    if (typed === undefined) return;
    const isKept = isAddress && savePairingOrigin(typed, client) === addressForLinks(client);
    // In place of one that only this computer can open, a better one would be shown
    if ((isKept && posture !== 'loopback-unreachable') || typed.trim() === '') setTyped(undefined);
  };
  const copy = async (url: string): Promise<void> => {
    const isDone = await safeCopyText(url);
    if (isDone) setCopied(true);
    onNotify(isDone ? 'Copied.' : "This browser didn't copy the link. Select it and copy it by hand.", isDone ? 'success' : 'error');
  };
  const end = ({ id }: ShareLink): Promise<boolean> => act(async () => {
    await call('share.revoke', { id });
    void load({ isChanged: true });
    return 'The link is ended. What was open with it is closed.';
  });

  return (
    <div className="gv-card gv-dest-stack" style={{ gap: 8 }} data-testid="share-links">
      <strong className="gv-row"><Link2 size={13} /> Links to this chat</strong>
      <div className="gv-muted" style={SMALL}>A link opens this one chat in a browser, without signing in.</div>
      <div className="gv-row-wrap" style={{ alignItems: 'flex-start' }}>
        <Field label="It lets">
          <select className="gv-select" value={role} onChange={(event) => setRole(event.target.value === 'participate' ? 'participate' : 'view')}>
            <option value="view">read</option>
            <option value="participate">read and write</option>
          </select>
        </Field>
        <Field label="It works for" help={`${MOST_DAYS} days at most`}>
          <span className="gv-row">
            <input className="gv-input" type="number" min={1} style={{ width: 70 }} value={lasts.count} onChange={(event) => setLasts({ ...lasts, count: event.target.value })} />
            <select className="gv-select" aria-label="Minutes, hours or days" value={lasts.unit} onChange={(event) => setLasts({ ...lasts, unit: event.target.value as EveryUnit })}>
              {Object.keys(EVERY_UNITS).map((unit) => <option key={unit} value={unit}>{unit}</option>)}
            </select>
          </span>
        </Field>
        <Field label="It can be opened (times)" help={`${MOST_USES.toLocaleString()} at most`}>
          <input className="gv-input" type="number" min={1} max={MOST_USES} style={{ width: 90 }} value={uses} onChange={(event) => setUses(event.target.value)} />
        </Field>
      </div>
      <Field label="Address it begins with" help={addressHelp(posture, isThroughRelay(client))}>
        <input
          {...AS_TYPED}
          className="gv-input gv-mono"
          placeholder="https://my-computer.example"
          value={typed ?? known}
          onChange={(event) => setTyped(event.target.value)}
          onBlur={keepAddress}
        />
      </Field>
      <span>
        <button type="button" className="gv-btn gv-btn-accent" disabled={isOff || !isTime || !isCount || !isAddress || status === 'closed'} onClick={() => void create()}>Make a link</button>
      </span>
      {madeUrl !== undefined && (
        <>
          <div className="gv-row-wrap" data-testid="share-link-url-row">
            <input
              className="gv-input gv-mono"
              style={{ flex: '1 1 180px', minWidth: 0 }}
              readOnly
              aria-label="The new link"
              value={madeUrl}
              // In Safari and the desktop app the click would put the cursor where it was pressed, and the link would not stay marked.
              onMouseDown={(event) => {
                if (document.activeElement === event.currentTarget) return;
                event.preventDefault();
                event.currentTarget.focus();
              }}
              onFocus={(event) => event.target.select()}
            />
            <button type="button" className="gv-btn" onClick={() => void copy(madeUrl)}>Copy it</button>
            <WebLink className="gv-btn" href={madeUrl}>Open it</WebLink>
          </div>
          <div className="gv-muted" style={SMALL}>It is shown only now. Opening it counts.</div>
        </>
      )}
      <LoadStatusLine reading={reading} what="The links to this chat" onLoad={() => void load()} />
      {isUpToDate(reading) && list.total === 0 && <div className="gv-muted" style={SMALL}>There is no link to this chat.</div>}
      {list.items.length > 0 && (
        <div className="gv-long-list" style={{ maxHeight: 260, gap: 6 }}>
          {list.items.map((link) => (
            <div key={link.id} className="gv-row-between" data-row={link.id} style={{ ...SMALL, flexWrap: 'wrap' }}>
              <span style={{ minWidth: 0 }}>
                {link.role === 'participate' ? 'Read and write' : 'Read'}
                <span className="gv-muted"> {stateOf(link)}</span>
              </span>
              <button type="button" className="gv-btn" disabled={isOff} onClick={() => void end(link)}>{link.expiresAt <= Date.now() ? 'Remove' : 'End it'}</button>
            </div>
          ))}
          <LoadMore shown={list.items.length} hasMore={list.hasMore} onMore={list.loadMore} />
        </div>
      )}
    </div>
  );
}
