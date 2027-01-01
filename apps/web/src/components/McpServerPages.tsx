/** The pages of the connected MCP servers, opened without a call. */
import { Suspense, useContext, useEffect, useRef, useState } from 'react';
import { whyNotDone, whyNotLoaded, type GoodVibesClient } from '@goodvibes/client-runtime';
import type { PageOfServer } from '@goodvibes/contracts';
import { MCP_LOOK_EVERY_MS } from '@goodvibes/contracts/programs';
import { FramesOpen } from '../lib/plugin-frames.ts';
import { lazy } from '../lib/lazy-part.ts';
import { usePlaceState } from '../lib/page-state.ts';
import type { PlaceOfPage } from './McpAppFrame.tsx';
import { Tab } from './Tab.tsx';

const McpAppFrame = lazy(() => import('./McpAppFrame.tsx').then((m) => ({ default: m.McpAppFrame })));

interface NamedPage extends PlaceOfPage {
  readonly title: string;
}

interface OpenedPage {
  readonly page: string;
  /** It came by itself, nobody has chosen it now. */
  readonly isBack: boolean;
  isUsed?: boolean;
}

const keyOf = ({ server, uri }: PlaceOfPage): string => `${server} ${uri}`;

export function McpServerPages({ client, isConnected, changes, sessionId, httpBaseUrl }: {
  readonly client: GoodVibesClient;
  readonly isConnected: boolean;
  /** Another number whenever a server was added, changed or removed, or stands differently. */
  readonly changes: number | undefined;
  readonly sessionId: string | undefined;
  readonly httpBaseUrl: string | undefined;
}) {
  const [pages, setPages] = useState<readonly NamedPage[]>();
  const [problem, setProblem] = useState<string>();
  /** It stays open when its server is away for a moment. */
  const [open, setOpen] = usePlaceState<PlaceOfPage | undefined>('mcp.page', undefined);
  /**
   * The pages that are there. Those that were shown before stay, with what is typed there. A page speaks with one chat, so in
   * another chat it is another one. That one goes again with the chat unless somebody has used it.
   */
  const opened = useRef(new Map<string, OpenedPage>());
  const areFramesOpen = useContext(FramesOpen);
  const inChat = (page: PlaceOfPage): string => `${keyOf(page)} ${sessionId ?? ''}`;
  const shown = open && inChat(open);
  if (!areFramesOpen) opened.current.clear();
  else if (open && shown && !opened.current.has(shown)) {
    for (const [key, one] of opened.current) if (one.page === keyOf(open) && !one.isUsed) opened.current.delete(key);
    opened.current.set(shown, { page: keyOf(open), isBack: true });
  }
  const box = useRef<HTMLDivElement>(null);
  const shownNow = useRef(shown);
  shownNow.current = shown;
  useEffect(() => {
    // The window loses the keyboard to the page in the frame
    const noteUsed = (): void => {
      const used = opened.current.get(shownNow.current ?? '');
      if (used && document.activeElement instanceof HTMLIFrameElement && box.current?.contains(document.activeElement)) used.isUsed = true;
    };
    window.addEventListener('blur', noteUsed);
    return () => window.removeEventListener('blur', noteUsed);
  }, []);
  const [shownClient, setShownClient] = useState(client);
  if (shownClient !== client) {
    setShownClient(client);
    setPages(undefined);
    setProblem(undefined);
    setOpen(undefined);
    opened.current.clear();
  }

  useEffect(() => {
    if (!isConnected) return undefined;
    let isGone = false;
    const read = (): void => {
      void client.call<{ servers: ReadonlyArray<{ readonly id: string; readonly pages?: readonly PageOfServer[] }> }>('mcp.servers.list', {}).then(({ servers }) => {
        if (isGone) return;
        const found = servers.flatMap(({ id, pages: has }) => (has ?? []).map(({ uri, title }) => ({ server: id, uri, title })));
        setPages((before) => (JSON.stringify(before) === JSON.stringify(found) ? before : found));
        setProblem(undefined);
      }, (error: unknown) => {
        if (!isGone) setProblem(whyNotLoaded(error));
      });
    };
    read();
    const timer = setInterval(read, MCP_LOOK_EVERY_MS);
    return () => {
      isGone = true;
      clearInterval(timer);
    };
  }, [client, isConnected, changes]);

  return (
    <div ref={box} className="gv-card gv-dest-stack" style={{ gap: 8 }}>
      <strong>Pages of MCP servers</strong>
      {problem && <span role="alert" className="gv-text-danger" style={{ fontSize: 12 }}>{whyNotDone('They could not be loaded', problem)}</span>}
      {pages === undefined ? !problem && <span className="gv-muted" style={{ fontSize: 12 }}>Loading…</span>
        : pages.length === 0 && !open ? <span className="gv-muted" style={{ fontSize: 12 }}>None of the connected MCP servers has a page.</span>
          : (
            <select
              className="gv-select"
              data-opens-panel
              aria-label="Page to open"
              value={open ? keyOf(open) : ''}
              onChange={(event) => {
                const page = pages.find((one) => keyOf(one) === event.target.value);
                if (!page && shown) opened.current.delete(shown);
                if (page && !opened.current.has(inChat(page))) opened.current.set(inChat(page), { page: keyOf(page), isBack: false });
                setOpen(page);
              }}
            >
              <option value="">Choose a page…</option>
              {open && !pages.some((page) => keyOf(page) === keyOf(open)) && <option value={keyOf(open)}>{open.title ?? open.uri} ({open.server}, not connected)</option>}
              {pages.map((page) => <option key={keyOf(page)} value={keyOf(page)}>{page.title} ({page.server})</option>)}
            </select>
          )}
      {[...opened.current].map(([key, { isBack }]) => (
        <Tab key={key} id={key} shown={shown}>
          {open && (
            <Suspense fallback={<div className="gv-muted" style={{ fontSize: 12 }}>Loading the page…</div>}>
              <McpAppFrame client={client} page={open} sessionId={sessionId} httpBaseUrl={httpBaseUrl} isBack={isBack} />
            </Suspense>
          )}
        </Tab>
      ))}
    </div>
  );
}
