/** Links that open one chat in a browser without signing in. */
import { useState } from 'react';
import { Link2 } from 'lucide-react';
import type { GoodVibesClient, ProgramRpcCall } from '@goodvibes/client-runtime';
import type { GuestAccessRole, SessionRecord } from '@goodvibes/contracts';
import { isRead, useListReading } from '../lib/readings.ts';
import { safeCopyText } from '../lib/safe-browser.ts';
import { useAct } from '../lib/use-act.ts';
import type { Notify } from '../lib/use-client-calls.ts';
import { Field } from './FormField.tsx';
import { ListEnd } from './ListEnd.tsx';
import { ReadingLine } from './ReadingLine.tsx';

interface ShareLink {
  readonly id: string;
  readonly role: GuestAccessRole;
  readonly expiresAt: number;
  readonly maxUses: number;
  readonly usesCount: number;
}

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;
const TIMES = [[HOUR_MS, 'One hour'], [DAY_MS, 'One day'], [7 * DAY_MS, 'One week'], [30 * DAY_MS, '30 days']] as const;
const MOST_USES = 10_000;

const SMALL = { fontSize: 12 } as const;

const times = (count: number): string => (count === 1 ? 'once' : `${count} times`);

function stateOf({ expiresAt, maxUses, usesCount }: ShareLink): string {
  const until = new Date(expiresAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
  if (expiresAt <= Date.now()) return `ran out ${until}`;
  const opened = usesCount === 0 ? 'not opened yet' : `opened ${times(usesCount)}`;
  return `until ${until}, ${opened}, ${usesCount >= maxUses ? 'can\'t be opened again' : `can be opened ${times(maxUses - usesCount)}${usesCount > 0 ? ' more' : ''}`}`;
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
  const [role, setRole] = useState<'view' | 'participate'>('view');
  const [ttlMs, setTtlMs] = useState<number>(DAY_MS);
  const [uses, setUses] = useState('1');
  const [madeUrl, setMadeUrl] = useState<string>();
  const { list, reading, load } = useListReading<ShareLink>(client, isConnected, undefined, async (from, { limit, offset }) => {
    const { links, total } = await from('share.list', { sessionId, limit, offset }) as { readonly links: readonly ShareLink[]; readonly total: number };
    return { items: links, total };
  });
  const { act, isBusy } = useAct(client, onNotify, () => setMadeUrl(undefined));
  const isOff = isBusy || !isConnected;
  const maxUses = Number(uses);
  const isCount = Number.isInteger(maxUses) && maxUses >= 1 && maxUses <= MOST_USES;

  const create = (): Promise<boolean> => act(async () => {
    const { token } = await call('share.create', { sessionId, role, ttlMs, maxUses }) as { readonly token: string };
    const url = `${window.location.origin}/#/share/${encodeURIComponent(token)}`;
    setMadeUrl(url);
    void load({});
    return await safeCopyText(url) ? 'The link is made and copied.' : 'The link is made.';
  });
  const copy = async (url: string): Promise<void> => {
    const isCopied = await safeCopyText(url);
    onNotify(isCopied ? 'Copied.' : "This browser didn't copy the link. Select it and copy it by hand.", isCopied ? 'success' : 'error');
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
      <div className="gv-row-wrap" style={{ alignItems: 'flex-end' }}>
        <Field label="It lets">
          <select className="gv-select" value={role} onChange={(event) => setRole(event.target.value === 'participate' ? 'participate' : 'view')}>
            <option value="view">read</option>
            <option value="participate">read and write</option>
          </select>
        </Field>
        <Field label="It works for">
          <select className="gv-select" value={ttlMs} onChange={(event) => setTtlMs(Number(event.target.value))}>
            {TIMES.map(([ms, name]) => <option key={ms} value={ms}>{name}</option>)}
          </select>
        </Field>
        <Field label="It can be opened (times)">
          <input className="gv-input" type="number" min={1} max={MOST_USES} style={{ width: 90 }} value={uses} onChange={(event) => setUses(event.target.value)} />
        </Field>
        <button type="button" className="gv-btn gv-btn-accent" disabled={isOff || !isCount || status === 'closed'} onClick={() => void create()}>Make a link</button>
      </div>
      {madeUrl !== undefined && (
        <>
          <div className="gv-row-wrap" data-testid="share-link-url-row">
            <input className="gv-input gv-mono" style={{ flex: '1 1 180px', minWidth: 0 }} readOnly aria-label="The new link" value={madeUrl} onFocus={(event) => event.target.select()} />
            <button type="button" className="gv-btn" onClick={() => void copy(madeUrl)}>Copy it</button>
            <a className="gv-btn" href={madeUrl} target="_blank" rel="noreferrer">Open it</a>
          </div>
          <div className="gv-muted" style={SMALL}>It is shown only now. Opening it counts.</div>
        </>
      )}
      <ReadingLine reading={reading} what="The links to this chat" onLoad={() => void load()} />
      {isRead(reading) && list.total === 0 && <div className="gv-muted" style={SMALL}>There is no link to this chat.</div>}
      {list.items.length > 0 && (
        <div className="gv-long-list" style={{ maxHeight: 260, gap: 6 }}>
          {list.items.map((link) => (
            <div key={link.id} className="gv-row-between" style={{ ...SMALL, flexWrap: 'wrap' }}>
              <span style={{ minWidth: 0 }}>
                {link.role === 'participate' ? 'Read and write' : 'Read'}
                <span className="gv-muted"> {stateOf(link)}</span>
              </span>
              <button type="button" className="gv-btn" disabled={isOff} onClick={() => void end(link)}>{link.expiresAt <= Date.now() ? 'Remove' : 'End it'}</button>
            </div>
          ))}
          <ListEnd shown={list.items.length} hasMore={list.hasMore} onMore={list.loadMore} />
        </div>
      )}
    </div>
  );
}
