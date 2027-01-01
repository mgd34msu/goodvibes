/** The page of a dev server that this browser gets no address for: only what stands in the page itself is there. */
import { useEffect, useState } from 'react';
import { fromService, type GoodVibesClient } from '@goodvibes/client-runtime';
import { resolveClientAuthToken } from '../lib/auth-token.ts';
import { errMsg } from '../lib/rpc-helpers.ts';
import { PageFrame } from './PageFrame.tsx';
import { FramedPreview } from './PreviewPage.tsx';

/** Below the address of the service. */
export function pathOfPageAlone(url: string): string {
  const { hostname, port, pathname, search } = new URL(url);
  return `/api/preview/http?${new URLSearchParams({ port: port || '80', host: hostname.replace(/^\[|\]$/g, ''), path: pathname + search }).toString()}`;
}

export function StaticPreviewPage({ client, base, url, title, viewportMode }: {
  readonly client: GoodVibesClient;
  /** Where the browser reaches the service. Null over a relay. */
  readonly base: string | null;
  /** The page as its own computer names it. */
  readonly url: string;
  readonly title: string;
  readonly viewportMode: string;
}) {
  const path = pathOfPageAlone(url);
  return (
    <>
      <div className="gv-card gv-muted" role="status">Until then this is the page alone. What it loads from its dev server is missing, such as scripts in files of their own, and its links lead nowhere.</div>
      {base === null
        ? <PageOverRelay client={client} path={path} title={title} viewportMode={viewportMode} />
        : <FramedPreview url={base + path} title={title} viewportMode={viewportMode} />}
    </>
  );
}

type Shown = { readonly html: string } | { readonly text: string } | { readonly trouble: string } | 'left';

/** As many as a browser follows. */
const MOST_REDIRECTS = 20;

/** The browser can't go there, so the app gets the page, and shows it as it does those of plugins. */
function PageOverRelay({ client, path, title, viewportMode }: {
  readonly client: GoodVibesClient;
  readonly path: string;
  readonly title: string;
  readonly viewportMode: string;
}) {
  const [shown, setShown] = useState<Shown>();
  const [nth, setNth] = useState(0);
  useEffect(() => {
    const end = new AbortController();
    const { signal } = end;
    const load = async (): Promise<Shown> => {
      const tunnel = client.getRelayTunnel();
      if (!tunnel?.isConnected) return { trouble: 'The connection over the relay is not there.' };
      const token = resolveClientAuthToken(client);
      const get = (at: string): Promise<Response> => fromService(tunnel.fetch(at, { headers: token ? { authorization: `Bearer ${token}` } : {}, signal }), signal);
      let at = path;
      let answer = await get(at);
      for (let count = 0, next = answer.headers.get('location'); next !== null; next = answer.headers.get('location')) {
        count += 1;
        if (count > MOST_REDIRECTS) return { trouble: 'The page leads on from one address to the next without an end.' };
        const { pathname, search } = new URL(next, `http://localhost${at}`);
        at = pathname + search;
        answer = await get(at);
      }
      const said = await fromService(answer.text(), signal);
      const trouble = answer.ok ? undefined : saidByService(said);
      if (trouble !== undefined) return { trouble };
      if (!/^\s*(?:text\/html|application\/xhtml\+xml)/i.test(answer.headers.get('content-type') ?? '')) return { text: said };
      const { makePageSafe } = await import('../lib/safe-page.ts');
      return { html: await makePageSafe(said, { allowInlineScripts: true }, signal) };
    };
    load().catch((err: unknown): Shown => ({ trouble: errMsg(err) })).then((page) => { if (!signal.aborted) setShown(page); });
    return () => end.abort();
  }, [client, path, nth]);

  if (shown === undefined) return <div className="gv-card gv-muted" role="status">Loading the page…</div>;
  if (shown === 'left') {
    return (
      <div className="gv-card gv-row-wrap" role="status">
        <span>The page has gone to another address, which can’t be shown here.</span>
        <button type="button" className="gv-btn" onClick={() => { setShown(undefined); setNth(nth + 1); }}>Show It Again</button>
      </div>
    );
  }
  if ('trouble' in shown) return <div className="gv-card gv-muted" role="status">{shown.trouble}</div>;
  if ('text' in shown) return <pre className="gv-code">{shown.text}</pre>;
  return (
    <div className={`gv-preview-frame-wrap ${viewportMode}`}>
      <PageFrame html={shown.html} title={title} onLeft={() => setShown('left')} className="gv-preview-iframe" />
    </div>
  );
}

/** Why there is no page. An error page of the dev server itself is shown as any other. */
function saidByService(said: string): string | undefined {
  try {
    const { ok, code, message } = JSON.parse(said) as { readonly ok?: unknown; readonly code?: unknown; readonly message?: unknown };
    return ok === false && typeof code === 'string' && typeof message === 'string' ? message : undefined;
  } catch {
    return undefined;
  }
}
