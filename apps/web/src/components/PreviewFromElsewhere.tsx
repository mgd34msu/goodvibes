/** The page of a dev server on another computer, from the address GoodVibes gives it there. */
import { useEffect, useRef, useState } from 'react';
import { isRefused, type GoodVibesClient } from '@goodvibes/client-runtime';
import { CloudflareAsksError, closedAt, letIn, nameOf, PreviewNotReachedError, type OpenedPreview } from '../lib/preview-from-elsewhere.ts';
import { errMsg } from '../lib/rpc-helpers.ts';
import { isPasskeyMissing, unwrapStepUpRawClient } from '../lib/step-up-rpc.ts';
import { useStableCallback } from '../lib/use-paged-list.ts';
import type { WayIn } from '../lib/work-deeplink.ts';
import { FramedPreview } from './PreviewPage.tsx';

const TRY_AGAIN_MS = 3_000;
/** A page that is refused so soon after this browser was let in has come without the cookie. */
const JUST_LET_IN_MS = 5_000;

interface Page {
  readonly address: string;
  readonly path: string;
  readonly nth: number;
}

interface Trouble {
  readonly why: 'passkey' | 'no-cookies' | PreviewNotReachedError | Error;
  /** Whether the page that was there is still worth looking at. */
  readonly isPageKept: boolean;
}

export function PreviewFromElsewhere({ client, at, url, title, viewportMode, isConnected, reloads, onShown, onOpenWayIn }: {
  readonly client: GoodVibesClient;
  /** Where the app reaches GoodVibes. The desktop app doesn't say it: there the page comes to a port of this computer. */
  readonly at?: string | undefined;
  /** The page as the other computer names it. */
  readonly url: string;
  readonly title: string;
  readonly viewportMode: string;
  readonly isConnected: boolean;
  /** Goes up when the page is to be loaded again. */
  readonly reloads: number;
  /** Hears the address under which this browser can open the page by itself. */
  readonly onShown: (address: string | undefined) => void;
  /** Not there for somebody who can't change it. */
  readonly onOpenWayIn?: ((page: WayIn) => void) | undefined;
}) {
  const { origin: server, pathname, search, hash } = new URL(url);
  const first = pathname + search + hash;
  const [page, setPage] = useState<Page>();
  const [trouble, setTrouble] = useState<Trouble>();
  const [newName, setNewName] = useState<string>();
  const noteName = (opened: OpenedPreview): void => { if (opened.atCloudflare === 'new') setNewName(nameOf(opened)); };
  const [isBusy, setBusy] = useState(false);
  const frame = useRef<HTMLIFrameElement>(null);
  const work = useRef<AbortController>(undefined);
  const letInAt = useRef(-Infinity);
  const shows = useRef<AbortController>(undefined);
  /**
   * Without a `path` a page that is there stays as it is. Only what the person has pressed may ask for the passkey. With a new
   * connection GoodVibes may have been started again, and then it knows nothing of what was tried before.
   */
  const open = useStableCallback((path?: string, isPressed: boolean = false, isNewConnection: boolean = false): void => {
    // What was pressed may be waiting for the passkey.
    if (isBusy && !isPressed) return;
    work.current?.abort();
    const { signal } = work.current = new AbortController();
    setBusy(isPressed);
    const failed = !isNewConnection && trouble?.why instanceof PreviewNotReachedError ? trouble.why : undefined;
    const from = isPressed ? client : unwrapStepUpRawClient(client);
    const { signal: end } = shows.current!;
    const letting = at !== undefined ? letIn(client, from, server, { at }, failed, isPressed, signal)
      : import('../lib/preview-ports.ts').then(({ letInHere }) => letInHere(client, from, server, failed, isPressed, signal, end));
    letting.then((opened) => {
      const { address } = opened;
      noteName(opened);
      letInAt.current = performance.now();
      setTrouble(undefined);
      setPage((shown) => (shown?.address === address && path === undefined && !trouble ? shown : { address, path: path ?? shown?.path ?? first, nth: (shown?.nth ?? 0) + 1 }));
      onShown(address + first);
    }, (err: unknown) => {
      if (signal.aborted) return;
      if (err instanceof PreviewNotReachedError) noteName(err.opened);
      if (path !== undefined) setPage((shown) => shown && { ...shown, path });
      const isPageKept = path === undefined && (trouble?.isPageKept ?? page !== undefined);
      setTrouble({ why: isPasskeyMissing(err) ? 'passkey' : err instanceof Error ? err : new Error(errMsg(err)), isPageKept });
    }).finally(() => { if (!signal.aborted) setBusy(false); });
  });

  useEffect(() => {
    const end = shows.current = new AbortController();
    return () => end.abort();
  }, [client]);
  useEffect(() => {
    if (isConnected) open(undefined, false, true);
  }, [client, at, isConnected]);
  useEffect(() => () => {
    work.current?.abort();
    onShown(undefined);
  }, []);

  const asked = useRef(reloads);
  useEffect(() => {
    if (asked.current === reloads) return;
    asked.current = reloads;
    open(first, true);
  }, [reloads]);

  useEffect(() => {
    if (!(trouble?.why instanceof PreviewNotReachedError) || isBusy) return;
    const again = setTimeout(() => open(), TRY_AGAIN_MS);
    return () => clearTimeout(again);
  }, [trouble, isBusy]);

  useEffect(() => {
    const hear = ({ source, origin, data }: MessageEvent): void => {
      const path = closedAt(data);
      if (path === undefined || !page || source !== frame.current?.contentWindow || origin !== page.address) return;
      if (performance.now() - letInAt.current < JUST_LET_IN_MS) setTrouble({ why: 'no-cookies', isPageKept: false });
      else open(path);
    };
    addEventListener('message', hear);
    return () => removeEventListener('message', hear);
  }, [page]);

  return (
    <>
      {newName !== undefined && (
        <div className="gv-card" role="status">
          GoodVibes has added the name {newName} at Cloudflare for this preview. The same sign-in is in front of it, and the page “Cloudflare” lists it.
        </div>
      )}
      {trouble ? (
        <PreviewTrouble why={trouble.why} address={page?.address} isOff={isBusy || !isConnected} onTryAgain={() => open(trouble.isPageKept ? undefined : page?.path, true)} onOpenWayIn={onOpenWayIn} />
      ) : !page && <div className="gv-card gv-muted" role="status">{isConnected ? 'Opening the preview…' : 'The preview opens as soon as the connection is there.'}</div>}
      {page && (!trouble || trouble.isPageKept) && (
        <FramedPreview key={`${page.address}-${page.nth}`} ref={frame} url={page.address + page.path} isFromService={false} title={title} viewportMode={viewportMode} />
      )}
    </>
  );
}

function PreviewTrouble({ why, address, isOff, onTryAgain, onOpenWayIn }: {
  readonly why: Trouble['why'];
  readonly address: string | undefined;
  readonly isOff: boolean;
  readonly onTryAgain: () => void;
  readonly onOpenWayIn?: ((page: WayIn) => void) | undefined;
}) {
  const asks = why instanceof CloudflareAsksError ? why : undefined;
  const notReached = why instanceof PreviewNotReachedError ? why.opened : undefined;
  const isOverName = notReached?.atCloudflare !== undefined;
  const isWithoutHttps = isRefused(why, 'NEEDS_HTTPS');
  const isOverApp = notReached?.pipe !== undefined;
  const canUseTailscale = isWithoutHttps || (notReached && !isOverName && !isOverApp);
  const canUseCloudflare = isWithoutHttps || isRefused(why, 'NO_NAME_AT_CLOUDFLARE') || (isOverName && !asks);
  return (
    <div className="gv-card" role="status" style={{ display: 'grid', gap: 8 }}>
      {why === 'passkey' ? <div>GoodVibes wants your passkey before it shows this preview here.</div>
        : why === 'no-cookies' ? <div>This browser keeps no cookies for {address ? new URL(address).hostname : 'the preview'}, and without one the preview stays closed. Allow cookies for that address, then try again.</div>
          : asks ? (
            <>
              <strong>{errMsg(asks)}</strong>
              <div>The page for that can’t be shown in here. Open it in a tab of its own and sign in there. The preview opens here by itself afterwards.</div>
            </>
          ) : isOverName ? (
            <>
              <strong>{errMsg(why)}</strong>
              <div>A name that was just added can take some minutes until it is known everywhere. The preview opens by itself then. “Try Again” also checks what is set up for the name at Cloudflare.</div>
            </>
          ) : isOverApp ? (
            <>
              <strong>{errMsg(why)}</strong>
              <div>The preview comes over the same connection as the chats, and opens by itself as soon as that one works again.</div>
            </>
          ) : notReached ? (
            <>
              <strong>{errMsg(why)}</strong>
              <div>The preview comes over that port. If a firewall runs on {notReached.computer}, let port {notReached.port} through for your own network. Over the https address that Tailscale can give GoodVibes, no port has to be let through.</div>
              <div className="gv-muted">It opens by itself as soon as the port can be reached.</div>
            </>
          ) : <div>{errMsg(why)}</div>}
      <div className="gv-row-wrap">
        {asks && <a className="gv-btn gv-btn-accent" href={asks.signInAt} target="_blank" rel="noreferrer">Open in a New Tab</a>}
        <button type="button" className={`gv-btn ${asks ? '' : 'gv-btn-accent'}`} disabled={isOff} onClick={onTryAgain}>{why === 'passkey' ? 'Show the Preview' : 'Try Again'}</button>
        {canUseTailscale && onOpenWayIn && <button type="button" className="gv-btn" onClick={() => onOpenWayIn('tailscale')}>Open Tailscale</button>}
        {canUseCloudflare && onOpenWayIn && <button type="button" className="gv-btn" onClick={() => onOpenWayIn('cloudflare')}>Open Cloudflare</button>}
      </div>
    </div>
  );
}
