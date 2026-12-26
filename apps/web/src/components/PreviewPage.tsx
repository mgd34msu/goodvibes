/** A page of a dev server. It takes as long as the dev server takes, and one that comes over the relay is shown as far as it has arrived. */
import { useEffect, useRef, useState } from 'react';
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import { fetchRelayedPreviewDocument, type PreviewPart, type RelayedPreviewDocument } from '../lib/preview-tunnel-client.ts';
import { errMsg } from '../lib/rpc-helpers.ts';
import { PageFrame } from './PageFrame.tsx';

interface PreviewPageProps {
  readonly title: string;
  readonly viewportMode: string;
}

/** One that the browser can load itself. */
export function FramedPreview({ url, title, viewportMode }: PreviewPageProps & { readonly url: string }) {
  const [isThere, setIsThere] = useState(false);
  return (
    <>
      {!isThere && <div className="gv-card gv-muted" role="status">Loading the page…</div>}
      <div className={`gv-preview-frame-wrap ${viewportMode}`}>
        <iframe
          title={title}
          src={url}
          sandbox="allow-scripts allow-forms"
          referrerPolicy="no-referrer"
          onLoad={() => setIsThere(true)}
          className="gv-preview-iframe"
        />
      </div>
    </>
  );
}

/** About two hundred lines. */
const BLOCK_CHARS = 20_000;

/** In blocks of whole lines, so that a text of many MB takes the browser no more memory and time than what is in view. */
function LongText({ text }: { readonly text: string }) {
  const blocks = [];
  for (let at = 0; at < text.length;) {
    const lineEnd = text.indexOf('\n', at + BLOCK_CHARS);
    const next = lineEnd === -1 ? text.length : lineEnd + 1;
    blocks.push(<div key={at}>{text.slice(at, next)}</div>);
    at = next;
  }
  return <pre className="gv-code gv-preview-text" style={{ maxHeight: 360, overflow: 'auto', fontSize: 12 }}>{blocks}</pre>;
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
      {text !== undefined && <LongText text={text} />}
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
