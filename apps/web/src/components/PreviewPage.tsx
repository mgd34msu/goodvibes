/** A page of a dev server. It takes as long as the dev server takes, and one that comes over the relay is shown as far as it has arrived. */
import { useEffect, useRef, useState, type Ref } from 'react';
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import { fetchRelayedPreviewDocument, type PreviewPart, type RelayedPreviewDocument } from '../lib/preview-tunnel-client.ts';
import { errMsg } from '../lib/rpc-helpers.ts';
import { PageFrame } from './PageFrame.tsx';
import { TextInBlocks } from './TextInBlocks.tsx';

interface PreviewPageProps {
  readonly title: string;
  readonly viewportMode: string;
}

/**
 * One that the browser can load itself. From a dev server at an address of its own it keeps the rights of that address,
 * without which it gets no module scripts (Vite) and no storage. They reach nothing of the web app, which has another one.
 */
export function FramedPreview({ url, isFromService, title, viewportMode, ref }: PreviewPageProps & {
  readonly url: string;
  readonly isFromService: boolean;
  readonly ref?: Ref<HTMLIFrameElement> | undefined;
}) {
  const [isThere, setIsThere] = useState(false);
  const isApart = !isFromService && new URL(url).origin !== globalThis.location?.origin;
  return (
    <>
      {!isThere && <div className="gv-card gv-muted" role="status">Loading the page…</div>}
      <div className={`gv-preview-frame-wrap ${viewportMode}`}>
        <iframe
          ref={ref}
          title={title}
          src={url}
          sandbox={isApart ? 'allow-scripts allow-forms allow-same-origin' : 'allow-scripts allow-forms'}
          referrerPolicy="no-referrer"
          onLoad={() => setIsThere(true)}
          className="gv-preview-iframe"
        />
      </div>
    </>
  );
}

function sizeOf(bytes: number): string {
  return bytes < 1_000_000 ? `${Math.max(1, Math.round(bytes / 1_000))} KB` : `${(bytes / 1_000_000).toFixed(1)} MB`;
}

export function RelayedPreview({ client, relayPath, title, viewportMode }: PreviewPageProps & {
  readonly client: GoodVibesClient;
  readonly relayPath: string;
}) {
  const [doc, setDoc] = useState<RelayedPreviewDocument | 'stopped' | null>(null);
  const [part, setPart] = useState<PreviewPart | null>(null);
  /** Set while the rest of a long page waits until somebody wants it. */
  const [goOn, setGoOn] = useState<(() => void) | null>(null);
  const [hasLeft, setHasLeft] = useState(false);
  const loading = useRef<{ readonly gone: AbortController; readonly enough: AbortController } | null>(null);

  useEffect(() => {
    const gone = new AbortController();
    const enough = new AbortController();
    loading.current = { gone, enough };
    const show = (shown: RelayedPreviewDocument): void => { if (!gone.signal.aborted) setDoc(shown); };
    let latest: PreviewPart | null = null;
    let frame = 0;
    void fetchRelayedPreviewDocument(client, relayPath, {
      signal: gone.signal,
      enough: enough.signal,
      onPart: (arrived) => {
        latest = arrived;
        frame ||= requestAnimationFrame(() => {
          frame = 0;
          if (!gone.signal.aborted) setPart(latest);
        });
      },
      isMoreWanted: () => new Promise((resolve) => {
        const answer = (isWanted: boolean): void => {
          setGoOn(null);
          resolve(isWanted);
        };
        if (gone.signal.aborted) return resolve(false);
        for (const signal of [gone.signal, enough.signal]) signal.addEventListener('abort', () => answer(false), { once: true });
        setGoOn(() => () => answer(true));
      }),
    }).then(show, (err: unknown) => show({ ok: false, status: 0, contentType: 'text/plain', error: errMsg(err) }));
    return () => {
      cancelAnimationFrame(frame);
      gone.abort();
    };
  }, [client, relayPath]);

  if (hasLeft) {
    return (
      <div className="gv-banner-warn" role="alert" style={{ fontSize: 12 }}>
        The page tried to go to another address. Over a relay that doesn't work, so it is closed. Reload opens it again.
      </div>
    );
  }
  if (doc === 'stopped') return <div className="gv-card gv-muted">Stopped. Reload loads the page again.</div>;
  const failure = doc && (!doc.ok || doc.error !== undefined) && (
    <div className="gv-banner-warn" role="alert" style={{ fontSize: 12 }}>
      {doc.error ?? `The page could not be loaded (HTTP ${doc.status}).`}
    </div>
  );
  if (doc && !doc.ok) return failure;
  if (doc?.html !== undefined) {
    return (
      <>
        {failure}
        <div className={`gv-preview-frame-wrap ${viewportMode}`}>
          <PageFrame title={title} html={doc.html} allowForms onLeft={() => setHasLeft(true)} className="gv-preview-iframe" />
        </div>
      </>
    );
  }
  const text = doc?.text ?? part?.text;
  const arrived = part ? `${sizeOf(part.bytes)}${part.total && !part.isAll ? ` of ${sizeOf(part.total)}` : ''}` : '';
  const isShown = text !== undefined;
  const showBeginning = <button type="button" className="gv-btn" onClick={() => loading.current?.enough.abort()}>Show what is there</button>;
  return (
    <>
      {failure}
      {text !== undefined && <TextInBlocks text={text} maxHeight={360} />}
      {!doc && (
        <div className="gv-card gv-row-between">
          <span className="gv-muted" role="status">
            {goOn
              ? `${arrived} ${isShown ? 'shown' : 'loaded'}. There is more.`
              : part?.isAll ? `${arrived} loaded. The page is being prepared…` : part ? `Loading the page: ${arrived} so far` : 'Loading the page…'}
          </span>
          {goOn ? (
            <div className="gv-row" style={{ gap: 6 }}>
              {!isShown && showBeginning}
              <button type="button" className="gv-btn" onClick={goOn}>{isShown ? 'Show more' : 'Load more'}</button>
            </div>
          ) : part && !part.isAll ? showBeginning : (
            <button
              type="button"
              className="gv-btn"
              onClick={() => {
                loading.current?.gone.abort();
                setDoc('stopped');
              }}
            >
              Stop
            </button>
          )}
        </div>
      )}
    </>
  );
}
