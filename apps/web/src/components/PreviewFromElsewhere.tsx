/** The page of a dev server on another computer, from the address GoodVibes gives it there. */
import { useEffect, useRef, useState } from 'react';
import { isRefused, type GoodVibesClient } from '@goodvibes/client-runtime';
import { closedAt, letIn, PreviewNotReachedError } from '../lib/preview-from-elsewhere.ts';
import { errMsg } from '../lib/rpc-helpers.ts';
import { isPasskeyMissing, unwrapStepUpRawClient } from '../lib/step-up-rpc.ts';
import { useStableCallback } from '../lib/use-paged-list.ts';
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

export function PreviewFromElsewhere({ client, at, url, title, viewportMode, isConnected, reloads, onShown, onOpenTailscale }: {
  readonly client: GoodVibesClient;
  /** Where the app reaches GoodVibes. */
  readonly at: string;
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
  readonly onOpenTailscale?: (() => void) | undefined;
}) {
  const { origin: server, pathname, search, hash } = new URL(url);
  const first = pathname + search + hash;
  const [page, setPage] = useState<Page>();
  const [trouble, setTrouble] = useState<Trouble>();
  const [isBusy, setBusy] = useState(false);
  const frame = useRef<HTMLIFrameElement>(null);
  const work = useRef<AbortController>(undefined);
  const letInAt = useRef(-Infinity);
  /** Without a `path` a page that is there stays as it is. Only what the person has pressed may ask for the passkey. */
  const open = useStableCallback((path?: string, isPressed: boolean = false): void => {
    // What was pressed may be waiting for the passkey.
    if (isBusy && !isPressed) return;
    work.current?.abort();
    const { signal } = work.current = new AbortController();
    setBusy(isPressed);
    const failed = trouble?.why instanceof PreviewNotReachedError ? trouble.why : undefined;
    letIn(client, isPressed ? client : unwrapStepUpRawClient(client), server, at, failed, signal).then((address) => {
      letInAt.current = performance.now();
      setTrouble(undefined);
      setPage((shown) => (shown?.address === address && path === undefined && !trouble ? shown : { address, path: path ?? shown?.path ?? first, nth: (shown?.nth ?? 0) + 1 }));
      onShown(address + first);
    }, (err: unknown) => {
      if (signal.aborted) return;
      if (path !== undefined) setPage((shown) => shown && { ...shown, path });
      const isPageKept = path === undefined && (trouble?.isPageKept ?? page !== undefined);
      setTrouble({ why: isPasskeyMissing(err) ? 'passkey' : err instanceof Error ? err : new Error(errMsg(err)), isPageKept });
    }).finally(() => { if (!signal.aborted) setBusy(false); });
  });

  useEffect(() => {
    if (isConnected) open();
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
      {trouble ? (
        <PreviewTrouble why={trouble.why} address={page?.address} isOff={isBusy || !isConnected} onTryAgain={() => open(trouble.isPageKept ? undefined : page?.path, true)} onOpenTailscale={onOpenTailscale} />
      ) : !page && <div className="gv-card gv-muted" role="status">{isConnected ? 'Opening the preview…' : 'The preview opens as soon as the connection is there.'}</div>}
      {page && (!trouble || trouble.isPageKept) && (
        <FramedPreview key={`${page.address}-${page.nth}`} ref={frame} url={page.address + page.path} isFromService={false} title={title} viewportMode={viewportMode} />
      )}
    </>
  );
}

function PreviewTrouble({ why, address, isOff, onTryAgain, onOpenTailscale }: {
  readonly why: Trouble['why'];
  readonly address: string | undefined;
  readonly isOff: boolean;
  readonly onTryAgain: () => void;
  readonly onOpenTailscale?: (() => void) | undefined;
}) {
  const notReached = why instanceof PreviewNotReachedError ? why.opened : undefined;
  return (
    <div className="gv-card" role="status" style={{ display: 'grid', gap: 8 }}>
      {why === 'passkey' ? <div>GoodVibes wants your passkey before it shows this preview here.</div>
        : why === 'no-cookies' ? <div>This browser keeps no cookies for {address ? new URL(address).hostname : 'the preview'}, and without one the preview stays closed. Allow cookies for that address, then try again.</div>
          : notReached ? (
            <>
              <strong>{errMsg(why)}</strong>
              <div>The preview comes over that port. If a firewall runs on {notReached.computer}, let port {notReached.port} through for your own network. Over the https address that Tailscale can give GoodVibes, no port has to be let through.</div>
              <div className="gv-muted">It opens by itself as soon as the port can be reached.</div>
            </>
          ) : <div>{errMsg(why)}</div>}
      <div className="gv-row-wrap">
        <button type="button" className="gv-btn gv-btn-accent" disabled={isOff} onClick={onTryAgain}>{why === 'passkey' ? 'Show the Preview' : 'Try Again'}</button>
        {(notReached || isRefused(why, 'NEEDS_HTTPS')) && onOpenTailscale && <button type="button" className="gv-btn" onClick={onOpenTailscale}>Open Tailscale</button>}
      </div>
    </div>
  );
}
