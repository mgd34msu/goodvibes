import { timingSafeEqual } from 'node:crypto';
import type { EventSink } from '@goodvibes/kernel';
import {
  isLoopbackPeerSameOwner,
  type LoopbackPeerOwnerOptions,
} from '@goodvibes/sandbox';
import {
  FORWARDING_HEADERS,
  hasRelayedHeader,
  isLoopbackAddress,
  isLoopbackHostName,
  type WsData,
} from '../auth-principals.ts';

export const LOCAL_BOOTSTRAP_HEADER = 'x-goodvibes-local-bootstrap';
export const LOCAL_BOOTSTRAP_META_NAME = 'gv-local-bootstrap';

export interface HttpRequestContext {
  readonly boundPort: number;
  readonly remoteAddress: string;
  readonly remotePort?: number | undefined;
  readonly upgradeWs?: ((r: Request, opts: { readonly headers?: Record<string, string> | undefined; readonly data: WsData }) => boolean) | undefined;
}

export interface LoopbackPeerSameUidOptions extends LoopbackPeerOwnerOptions {
  /** Legacy alias for `currentUid` preserved for daemon test compatibility. */
  readonly myUid?: number | undefined;
}

export function constantTimeEqualUtf8(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

/**
 * Synchronously verify via `@goodvibes/sandbox`'s native peer-owner check
 * (Linux/WSL2 `/proc/net/tcp*`, macOS `libSystem.B.dylib`)
 * that an incoming loopback TCP connection belongs to the same OS user/owner as the daemon
 * process, blocking cross-user local privilege escalation and different-owner port-forwarders.
 *
 * Strictly fail-closed when OS-level verification is unavailable or fails (callers fall back
 * to explicit bearer-token login).
 */
export function isLoopbackPeerSameUid(
  remoteAddress: string,
  remotePort: number | undefined,
  boundPort: number,
  opts?: LoopbackPeerSameUidOptions,
): boolean {
  const currentUid = opts?.currentUid ?? opts?.myUid;
  return isLoopbackPeerSameOwner(remoteAddress, remotePort, boundPort, {
    ...(opts?.platform !== undefined ? { platform: opts.platform } : {}),
    ...(currentUid !== undefined ? { currentUid } : {}),
    ...(opts?.readProcFile !== undefined ? { readProcFile: opts.readProcFile } : {}),
    ...(opts?.byteOrder !== undefined ? { byteOrder: opts.byteOrder } : {}),
    ...(opts?.darwinSocketProbe !== undefined ? { darwinSocketProbe: opts.darwinSocketProbe } : {}),
  });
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

export function canUseLocalSessionBootstrap(
  host: string,
  sink: EventSink,
  req: Request,
  httpCtx: HttpRequestContext,
  isRelayed: boolean,
): boolean {
  const hasForwardingHeader = FORWARDING_HEADERS.some((h) => req.headers.has(h));
  if (
    !isLoopbackHostName(host)
    || !isLoopbackAddress(httpCtx.remoteAddress)
    || hasForwardingHeader
    || isRelayed
    || hasRelayedHeader(req.headers)
  ) {
    return false;
  }
  if (sink.getSetting<boolean>('daemon.localSessionAutoLogin', true) === false) {
    return false;
  }
  return isLoopbackPeerSameUid(httpCtx.remoteAddress, httpCtx.remotePort, httpCtx.boundPort);
}
