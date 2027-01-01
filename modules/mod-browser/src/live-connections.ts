/** The live connections (WebSockets) that a page wanted and may not have: those to this computer, a private network or a cloud's own addresses. */
import type { CdpSessionClient } from './cdp-client.ts';
import type { BrowserControllerHost } from './controller-host.ts';
import type { evaluateCdpInterceptedRequest } from './url-guard.ts';

/** So many addresses are named. A page that looks for a service on this computer can try hundreds. */
const MAX_NAMED = 5;

/**
 * Notes them for as long as the page shows the same document. The proxy refuses such a connection as it does every other
 * request, and for the page it fails as in any browser. `stop` is for a browser of the user's own, which has no proxy.
 */
export function watchLiveConnections(cdp: CdpSessionClient, { ownSessionId, check, stop, onBlocked }: {
  /** The session of the page itself, without its frames and workers. */
  readonly ownSessionId: string | undefined;
  readonly check: (address: string) => ReturnType<typeof evaluateCdpInterceptedRequest>;
  readonly stop?: ((cdpSessionId: string | undefined) => void) | undefined;
  readonly onBlocked: () => void;
}): ReadonlyMap<string, string> {
  const blocked = new Map<string, string>();
  /** How often the page was replaced by another. */
  let turn = 0;
  cdp.onEvent('Network.webSocketCreated', ({ url }, cdpSessionId) => {
    if (typeof url !== 'string' || !url) return;
    const itsTurn = turn;
    void check(url).then(({ allowed, isRefused, reason = '' }) => {
      if (allowed || cdp.isClosed() || turn !== itsTurn) return;
      stop?.(cdpSessionId);
      if (!isRefused) return;
      const { protocol, host, pathname } = new URL(url);
      blocked.set(`${protocol}//${host}${pathname}`, reason);
      onBlocked();
    });
  });
  cdp.onEvent('Page.frameNavigated', ({ frame }, cdpSessionId) => {
    if (cdpSessionId !== ownSessionId || (frame as { readonly parentId?: unknown } | undefined)?.parentId) return;
    turn += 1;
    blocked.clear();
  });
  return blocked;
}

/** The same in words, for the agent and for the user. */
export function describeBlockedConnections(
  { blockedConnections, scrubForPage }: Pick<BrowserControllerHost, 'blockedConnections' | 'scrubForPage'>, pageId: string, readerSessionId?: string,
): readonly string[] {
  const blocked = [...blockedConnections.get(pageId) ?? []];
  const more = blocked.length - MAX_NAMED;
  return blocked.slice(0, MAX_NAMED).map(([address, reason], at) => scrubForPage(
    `The page may not have a live connection to ${address}, so parts of it can stay empty. ${reason}${at === MAX_NAMED - 1 && more > 0 ? ` The same goes for ${more} more.` : ''}`,
    pageId, readerSessionId,
  ));
}
