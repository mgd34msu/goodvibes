import { timingSafeEqual } from 'node:crypto';
import { getReadyToFindHolders, isUsersConnection, ownLoopbackPeerSockets } from '@goodvibes/sandbox';
import {
  FORWARDING_HEADERS,
  hasRelayedHeader,
  isLoopbackAddress,
  isLoopbackHostName,
  type WsData,
} from '../auth-principals.ts';
import type { DaemonContext } from '../daemon-context.ts';

export const LOCAL_BOOTSTRAP_HEADER = 'x-goodvibes-local-bootstrap';
export const LOCAL_BOOTSTRAP_META_NAME = 'gv-local-bootstrap';

export interface HttpRequestContext {
  readonly boundPort: number;
  readonly remoteAddress: string;
  readonly remotePort?: number | undefined;
  readonly upgradeWs?: ((r: Request, opts: { readonly headers?: Record<string, string> | undefined; readonly data: WsData }) => boolean) | undefined;
  /** For an answer that may be silent: from now on the connection ends when nothing moves on it. */
  readonly endWhenIdle?: (() => void) | undefined;
}

export function constantTimeEqualUtf8(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

export function injectLocalBootstrapMeta(html: string, bootstrapToken: string): string {
  const metaTag = `<meta name="${LOCAL_BOOTSTRAP_META_NAME}" content="${bootstrapToken}">`;
  const closeHeadRe = /<\/head>/i;
  if (closeHeadRe.test(html)) {
    return html.replace(closeHeadRe, `${metaTag}</head>`);
  }
  const openHeadRe = /<head[^>]*>/i;
  if (openHeadRe.test(html)) {
    return html.replace(openHeadRe, (m) => `${m}${metaTag}`);
  }
  return `${metaTag}${html}`;
}

/** Whether the browser says that a script of a page this service sent asks. A page can't set these headers itself. */
export function isOwnPageFetch(headers: Headers): boolean {
  return headers.get('sec-fetch-site') === 'same-origin'
    && headers.get('sec-fetch-mode') === 'cors'
    && headers.get('sec-fetch-dest') === 'empty';
}

type SignInContext = Pick<DaemonContext, 'host' | 'sink' | 'pty' | 'options'>;

export function isSignInByItselfOn({ host, sink }: SignInContext): boolean {
  return isLoopbackHostName(host) && sink.getSetting<boolean>('daemon.localSessionAutoLogin', true) !== false;
}

/** Finding out who opens a page goes through all processes. What that needs is started before the first page is opened. */
export function getReadyForPages(daemon: SignInContext): void {
  if (isSignInByItselfOn(daemon) && daemon.options.ownRequestsAreUsers !== true) void getReadyToFindHolders();
}

/**
 * Whether this request may sign in as the user without a code or a key: it comes from a browser that the user started on this
 * computer, not from another account or from anything the service started. The last look goes through all processes, so it comes last.
 */
export async function canUseLocalSessionBootstrap(
  daemon: SignInContext,
  req: Request,
  { remoteAddress, remotePort, boundPort }: HttpRequestContext,
  isRelayed: boolean,
): Promise<boolean> {
  const hasForwardingHeader = FORWARDING_HEADERS.some((h) => req.headers.has(h));
  if (
    !isSignInByItselfOn(daemon)
    || !isLoopbackAddress(remoteAddress)
    || remotePort === undefined
    || hasForwardingHeader
    || isRelayed
    || hasRelayedHeader(req.headers)
  ) {
    return false;
  }
  const { options, pty } = daemon;
  if (options.ownRequestsAreUsers === true) return ownLoopbackPeerSockets(remoteAddress, remotePort, boundPort).length > 0;
  return isUsersConnection({ remoteAddress, remotePort, boundPort, terminals: pty.usersTerminals() });
}
