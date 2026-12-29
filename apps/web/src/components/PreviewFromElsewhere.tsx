/** The page of a dev server on another computer, from the address GoodVibes gives it there. */
import { useEffect, useRef, useState } from 'react';
import { isRefused, type GoodVibesClient } from '@goodvibes/client-runtime';
import { isPasskeyMissing } from '../lib/asking-in-turn.ts';
import { isLoopbackHostName, reachableHost } from '../lib/desktop-bridge.ts';
import { CloudflareAsksError, closedAt, letIn, nameOf, PreviewNotReachedError, type OpenedPreview } from '../lib/preview-from-elsewhere.ts';
import type { FrameSays, PlacedPreview } from '../lib/preview-places.ts';
import { resolveDaemonBaseUrlForPreviewTunnel, type ResolvedPreviewUrl } from '../lib/preview-tunnel-client.ts';
import { errMsg } from '../lib/rpc-helpers.ts';
import { unwrapStepUpRawClient } from '../lib/step-up-rpc.ts';
import { useStableCallback } from '../lib/use-paged-list.ts';
import type { WayIn } from '../lib/work-deeplink.ts';
import { FramedPreview } from './PreviewPage.tsx';
import { pathOfPageAlone, PreviewPageAlone } from './PreviewPageAlone.tsx';
import { WebLink } from './WebLink.tsx';

const TRY_AGAIN_MS = 3_000;
/** A page that is refused so soon after this browser was let in has come without the cookie. */
const JUST_LET_IN_MS = 5_000;

interface Page {
  readonly address: string;
  readonly path: string;
  readonly nth: number;
  /** Where this app brings what the page asks for. */
  readonly place?: PlacedPreview | undefined;
}

interface Trouble {
  readonly why: 'passkey' | 'no-cookies' | 'taken' | PreviewNotReachedError | Error;
  /** Whether the page that was there is still worth looking at. */
  readonly isPageKept: boolean;
}

export function PreviewFromElsewhere({ client, mode, at, url, title, viewportMode, isConnected, reloads, onShown, onOpenWayIn }: {
  readonly client: GoodVibesClient;
  readonly mode: Exclude<ResolvedPreviewUrl['mode'], 'direct'>;
  /** Where the app reaches GoodVibes, for a page that gets its address there. */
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
  const [presses, setPresses] = useState(0);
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
    if (isPressed) setPresses((before) => before + 1);
    const failed = !isNewConnection && trouble?.why instanceof PreviewNotReachedError ? trouble.why : undefined;
    const from = isPressed ? client : unwrapStepUpRawClient(client);
    const { signal: end } = shows.current!;
    const letting: Promise<OpenedPreview & { readonly place?: PlacedPreview }> = at !== undefined ? letIn(client, from, server, { at }, failed, isPressed, signal)
      : mode === 'own-port' ? import('../lib/preview-ports.ts').then(({ letInHere }) => letInHere(client, from, server, failed, isPressed, signal, end))
        : import('../lib/preview-places.ts').then(({ letInAtPlace }) => letInAtPlace(client, from, server, failed, isPressed, signal, end, open));
    letting.then((opened) => {
      const { address, place } = opened;
      noteName(opened);
      letInAt.current = performance.now();
      setTrouble(undefined);
      setPage((shown) => (shown?.address === address && path === undefined && !trouble ? shown : { address, path: path ?? shown?.path ?? first, nth: (shown?.nth ?? 0) + 1, place }));
      onShown(place ? undefined : address + first);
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
    // What another window has is given back only when the person asks for it.
    if (isConnected && trouble?.why !== 'taken') open(undefined, false, true);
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
    page?.place?.show(page.path);
    const hearFrame = ({ kind, at: path, why }: FrameSays): void => {
      if (kind === 'taken') setTrouble({ why: 'taken', isPageKept: false });
      if (kind === 'failed') setTrouble({ why: new Error(`This browser can’t show the preview: ${why ?? ''}`), isPageKept: false });
      // The browser has got a newer version of what stands around the page.
      if (kind === 'again') setPage((shown) => shown && { ...shown, path: path ?? shown.path, nth: shown.nth + 1 });
    };
    const hear = ({ source, origin, data }: MessageEvent): void => {
      if (!page || source !== frame.current?.contentWindow || origin !== page.address) return;
      if (page.place) {
        const { goodvibesFrame } = (data ?? {}) as { readonly goodvibesFrame?: FrameSays };
        if (goodvibesFrame) hearFrame(goodvibesFrame);
        return;
      }
      const path = closedAt(data);
      if (path === undefined) return;
      if (performance.now() - letInAt.current < JUST_LET_IN_MS) setTrouble({ why: 'no-cookies', isPageKept: false });
      else open(path);
    };
    addEventListener('message', hear);
    return () => removeEventListener('message', hear);
  }, [page]);

  const instead = trouble && !(page && trouble.isPageKept) ? insteadOf(trouble.why, client, mode, at, url) : undefined;
  const portHere = instead?.kind === 'port here' ? instead.address : undefined;
  const [answersHere, setAnswersHere] = useState<string>();
  useEffect(() => {
    if (portHere === undefined || answersHere === portHere) return;
    const end = new AbortController();
    fetch(portHere, { mode: 'no-cors', credentials: 'omit', cache: 'no-store', signal: end.signal }).then(() => setAnswersHere(portHere), () => {});
    return () => end.abort();
  }, [portHere, trouble]);
  const isPortHere = portHere !== undefined && answersHere === portHere;
  const shownInstead = isPortHere ? portHere : instead?.kind === 'page alone' && instead.base !== null ? instead.base + pathOfPageAlone(url) : undefined;
  useEffect(() => { if (shownInstead !== undefined) onShown(shownInstead); }, [shownInstead]);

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
        <FramedPreview key={`${page.address}-${page.nth}`} ref={frame} url={page.place?.frameAt ?? page.address + page.path} title={title} viewportMode={viewportMode} />
      )}
      {isPortHere && (
        <>
          <div className="gv-card gv-muted" role="status">Until then this is what answers at {new URL(portHere).host} on this device.</div>
          <FramedPreview key={presses} url={portHere} title={title} viewportMode={viewportMode} />
        </>
      )}
      {instead?.kind === 'page alone' && <PreviewPageAlone key={presses} client={client} base={instead.base} url={url} title={title} viewportMode={viewportMode} />}
    </>
  );
}

type Instead = { readonly kind: 'port here'; readonly address: string } | { readonly kind: 'page alone'; readonly base: string | null };

/**
 * What can be shown as long as the preview has no address that this browser gets to. Through a tunnel the port of the dev
 * server may lead there too. Otherwise the service gives out its page alone, to a page of GoodVibes over https and over a relay.
 */
function insteadOf(why: Trouble['why'], client: GoodVibesClient, mode: ResolvedPreviewUrl['mode'], at: string | undefined, url: string): Instead | undefined {
  const notReached = why instanceof PreviewNotReachedError ? why.opened : undefined;
  if (isRefused(why, 'FORBIDDEN') ||notReached?.pipe !== undefined || !url.startsWith('http:')) return undefined;
  if (at === undefined) {
    const base = resolveDaemonBaseUrlForPreviewTunnel(client);
    return mode === 'placed' && base === null ? { kind: 'page alone', base } : undefined;
  }
  if (isLoopbackHostName(new URL(at).hostname)) return notReached && { kind: 'port here', address: reachableHost(url) };
  const hasNoAddress = notReached !== undefined || why === 'passkey' || why === 'no-cookies' ||isRefused(why, 'NEEDS_HTTPS') || isRefused(why, 'NO_NAME_AT_CLOUDFLARE');
  return at.startsWith('https:') && hasNoAddress ? { kind: 'page alone', base: resolveDaemonBaseUrlForPreviewTunnel(client) } : undefined;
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
  /** The other computer names itself. One that this page is from has only the name of its address. */
  const isThroughTunnel = notReached !== undefined && isLoopbackHostName(nameOf(notReached)) && notReached.computer !== nameOf(notReached);
  const canUseTailscale = isWithoutHttps || (notReached && !isOverName && !isOverApp);
  const canUseCloudflare = isWithoutHttps || isRefused(why, 'NO_NAME_AT_CLOUDFLARE') || (isOverName && !asks);
  return (
    <div className="gv-card" role="status" style={{ display: 'grid', gap: 8 }}>
      {why === 'passkey' ? <div>GoodVibes wants your passkey before it shows this preview here.</div>
        : why === 'taken' ? <div>Another window shows another preview at this address now, and only one can be there. “Try Again” brings this one back.</div>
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
          ) : notReached && isThroughTunnel ? (
            <>
              <strong>{errMsg(why)}</strong>
              <div>GoodVibes of {notReached.computer} comes to this browser through a tunnel, and the preview has a port of its own. Lead port {notReached.port} of {notReached.computer} to port {notReached.port} here in the same way. Over the address that Tailscale can give GoodVibes, no tunnel is needed.</div>
              <div className="gv-muted">It opens by itself as soon as the port can be reached.</div>
            </>
          ) : notReached ? (
            <>
              <strong>{errMsg(why)}</strong>
              <div>The preview comes over that port. If a firewall runs on {notReached.computer}, let port {notReached.port} through for your own network. Over the https address that Tailscale can give GoodVibes, no port has to be let through.</div>
              <div className="gv-muted">It opens by itself as soon as the port can be reached.</div>
            </>
          ) : <div>{errMsg(why)}</div>}
      <div className="gv-row-wrap">
        {asks && <WebLink className="gv-btn gv-btn-accent" href={asks.signInAt}>Open in a New Tab</WebLink>}
        <button type="button" className={`gv-btn ${asks ? '' : 'gv-btn-accent'}`} disabled={isOff} onClick={onTryAgain}>{why === 'passkey' ? 'Show the Preview' : 'Try Again'}</button>
        {canUseTailscale && onOpenWayIn && <button type="button" className="gv-btn" onClick={() => onOpenWayIn('tailscale')}>Open Tailscale</button>}
        {canUseCloudflare && onOpenWayIn && <button type="button" className="gv-btn" onClick={() => onOpenWayIn('cloudflare')}>Open Cloudflare</button>}
      </div>
    </div>
  );
}
