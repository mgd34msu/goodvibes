/** The pages of the connected MCP servers, opened without a call. */
import { Suspense, useEffect, useState } from 'react';
import { whyNotDone, whyNotLoaded, type GoodVibesClient } from '@goodvibes/client-runtime';
import type { PageOfServer } from '@goodvibes/contracts';
import { MCP_LOOK_EVERY_MS } from '@goodvibes/contracts/programs';
import { lazy } from '../lib/lazy-part.ts';
import { usePlaceState } from '../lib/page-place.ts';
import type { PlaceOfPage } from './McpAppFrame.tsx';

const McpAppFrame = lazy(() => import('./McpAppFrame.tsx').then((m) => ({ default: m.McpAppFrame })));

interface NamedPage extends PlaceOfPage {
  readonly title: string;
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
  const [isBack, setIsBack] = useState(open !== undefined);
  const [shownClient, setShownClient] = useState(client);
  if (shownClient !== client) {
    setShownClient(client);
    setPages(undefined);
    setProblem(undefined);
    setOpen(undefined);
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
    <div className="gv-card gv-dest-stack" style={{ gap: 8 }}>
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
                setIsBack(false);
                setOpen(pages.find((page) => keyOf(page) === event.target.value));
              }}
            >
              <option value="">Choose a page…</option>
              {open && !pages.some((page) => keyOf(page) === keyOf(open)) && <option value={keyOf(open)}>{open.title ?? open.uri} ({open.server}, not connected)</option>}
              {pages.map((page) => <option key={keyOf(page)} value={keyOf(page)}>{page.title} ({page.server})</option>)}
            </select>
          )}
      {open && (
        <Suspense fallback={<div className="gv-muted" style={{ fontSize: 12 }}>Loading the page…</div>}>
          <McpAppFrame key={String(isBack)} client={client} page={open} sessionId={sessionId} httpBaseUrl={httpBaseUrl} isBack={isBack} />
        </Suspense>
      )}
    </div>
  );
}
