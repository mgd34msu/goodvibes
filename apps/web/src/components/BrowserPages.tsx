/** The pages that are open in the browser GoodVibes uses, seeing and using them, and opening another one. */
import { Suspense, useEffect, useState } from 'react';
import { Trash2 } from 'lucide-react';
import type { BrowserDownload } from '@goodvibes/contracts/browser-view';
import { renderInModalPortal, useModalPortalTarget } from '../lib/body-portal.ts';
import { closeLook } from '../lib/browser-view-state.ts';
import { lazy } from '../lib/lazy-part.ts';
import { countOf, isUpToDate, useReadingByItself, useReadings, type WhyRead } from '../lib/use-readings.ts';
import { emptiedSince } from '../lib/form-reset.ts';
import { useAct } from '../lib/use-action.ts';
import { useClientCalls, type ScreenPart } from '../lib/use-client-calls.ts';
import { AS_TYPED, Field } from './FormField.tsx';
import { ConfirmDialog } from './Overlays.tsx';
import { LoadStatusLine } from './LoadStatusLine.tsx';
import { ModuleOffNotice } from './ModuleOffNotice.tsx';

const BrowserView = lazy(() => import('./BrowserView.tsx').then((m) => ({ default: m.BrowserView })));
const BrowserDownloads = lazy(() => import('./BrowserDownloads.tsx').then((m) => ({ default: m.BrowserDownloads })));

interface OpenPage {
  readonly pageId: string;
  /** The chat whose agent has opened it, or was the first to use it. */
  readonly sessionId?: string | undefined;
  readonly url: string;
  readonly title: string;
}

interface BrowserList {
  readonly pages: readonly OpenPage[];
  /** Those of the pages that no chat has opened. */
  readonly downloads: readonly BrowserDownload[];
}

const NOTHING: BrowserList = { pages: [], downloads: [] };

export function BrowserPages({ client, call, isConnected, changes, onNotify }: ScreenPart & { readonly changes: number | undefined }) {
  const [{ pages, downloads }, setList] = useState<BrowserList>(NOTHING);
  const [address, setAddress] = useState('');
  const [closing, setClosing] = useState<OpenPage>();
  const [shown, setShown] = useState<OpenPage>();
  const portalTarget = useModalPortalTarget();
  const { readings, read } = useReadings(client);
  const { tellError } = useClientCalls(client, onNotify);
  const { act, isBusy } = useAct(client, onNotify, () => {
    setList(NOTHING);
    setClosing(undefined);
    setShown(undefined);
  });
  const reading = readings['pages'];
  const isOff = isBusy || !isConnected;
  // The first chat whose agent uses a page that was opened here has it from then on, and the view goes along.
  const shownNow = pages.find(({ pageId }) => pageId === shown?.pageId);
  useEffect(() => {
    if (!shown || !shownNow || shown.sessionId === shownNow.sessionId) return;
    closeLook(shown.sessionId);
    setShown(shownNow);
  }, [shown, shownNow]);
  const load = (why: WhyRead): void => void read<Partial<BrowserList>>('pages', 'browser.list', {}, (answer) => setList({ ...NOTHING, ...answer }), why);
  useReadingByItself(client, isConnected, changes, load);

  const open = (): Promise<boolean> => act(async () => {
    const emptied = emptiedSince();
    await call('browser.open', { url: address });
    setAddress(emptied(address));
    load({ isChanged: true });
    return 'The page is open.';
  });
  const close = ({ pageId }: OpenPage): Promise<boolean> => act(async () => {
    await call('browser.close', { pageId });
    load({ isChanged: true });
    return 'The page is closed.';
  });

  if (reading?.isOff) {
    return (
      <ModuleOffNotice client={client} call={call} moduleId="mod-browser" onOn={() => load({ isByPerson: true })} onError={tellError}>
        The browser that GoodVibes opens pages in is switched off.
      </ModuleOffNotice>
    );
  }
  return (
    <div className="gv-dest-grid">
      <form
        className="gv-card"
        onSubmit={(event) => {
          event.preventDefault();
          if (address.trim() && !isOff) void open();
        }}
      >
        <strong>Open a Page</strong>
        <Field label="Address" help="It opens in the browser on the computer GoodVibes runs on, where the agent can use it.">
          <span className="gv-row">
            <input {...AS_TYPED} className="gv-input" style={{ flex: 1, minWidth: 0 }} placeholder="example.com" value={address} onChange={(event) => setAddress(event.target.value)} />
            <button type="submit" className="gv-btn gv-btn-accent" disabled={isOff || !address.trim()}>Open</button>
          </span>
        </Field>
      </form>
      <div className="gv-card">
        <strong>Open Pages{countOf(pages.length)}</strong>
        <LoadStatusLine reading={reading} what="The open pages" onLoad={() => load({ isByPerson: true })} />
        {isUpToDate(reading) && pages.length === 0 && <div className="gv-muted" style={{ fontSize: 12 }}>No page is open.</div>}
        {pages.map((page) => (
          <div key={page.pageId} className="gv-card" data-row={page.pageId}>
            <div className="gv-row-between">
              <strong style={{ minWidth: 0, overflowWrap: 'anywhere' }}>{page.title || page.url}</strong>
              <span className="gv-row">
                <button type="button" className="gv-btn" disabled={isOff} onClick={() => setShown(page)}>Show</button>
                <button type="button" className="gv-icon-btn" aria-label={`Close ${page.title || page.url}`} disabled={isOff} onClick={() => setClosing(page)}>
                  <Trash2 size={13} />
                </button>
              </span>
            </div>
            <div className="gv-muted" style={{ fontSize: 11, overflowWrap: 'anywhere' }}>{page.url}</div>
          </div>
        ))}
      </div>
      {client && downloads.length > 0 && (
        <div className="gv-card">
          <strong>Downloads{countOf(downloads.length)}</strong>
          <Suspense fallback={null}><BrowserDownloads client={client} chat={undefined} downloads={downloads} onNotify={onNotify} /></Suspense>
        </div>
      )}
      {shown && client && renderInModalPortal(
        <Suspense fallback={null}>
          <BrowserView key={shown.pageId} client={client} chat={shown.sessionId} first={shown.pageId} isAlone onClose={() => setShown(undefined)} onNotify={onNotify} />
        </Suspense>,
        portalTarget,
      )}
      <ConfirmDialog
        open={closing !== undefined}
        title="Close This Page?"
        message={`What was typed in "${closing?.title || closing?.url || ''}" and not sent is lost.`}
        confirmLabel="Close It"
        danger
        onCancel={() => setClosing(undefined)}
        onConfirm={() => {
          setClosing(undefined);
          if (closing) void close(closing);
        }}
      />
    </div>
  );
}
