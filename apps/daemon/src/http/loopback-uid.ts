import { timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { EventSink } from '@goodvibes/kernel';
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

export function constantTimeEqualUtf8(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function isProcLoopbackIp(hexIp: string, isV6: boolean): boolean {
  if (!isV6) {
    return hexIp.length === 8 && (hexIp.endsWith('7F') || hexIp.startsWith('7F'));
  }
  if (hexIp === '00000000000000000000000001000000' || hexIp === '00000000000000000000000000000001') {
    return true;
  }
  return (
    hexIp.length === 32
    && (hexIp.startsWith('0000000000000000FFFF0000') || hexIp.startsWith('00000000000000000000FFFF'))
    && (hexIp.endsWith('7F') || hexIp.slice(24, 26) === '7F')
  );
}

/**
 * On Linux, verify via `/proc/net/tcp` and `/proc/net/tcp6` that an incoming loopback TCP
 * connection belongs to the same OS UID as the daemon process, blocking cross-user local
 * privilege escalation and different-UID port-forwarders.
 *
 * Fails CLOSED when OS-level peer-UID verification is unavailable (non-Linux hosts where
 * `/proc/net/tcp*` does not exist), or on Linux when `remotePort` is missing, `/proc/net/tcp*`
 * is unreadable, or no matching loopback socket row is found (callers fall back to explicit
 * bearer-token login).
 */
export function isLoopbackPeerSameUid(
  remoteAddress: string,
  remotePort: number | undefined,
  boundPort: number,
  opts?: {
    readonly platform?: NodeJS.Platform | undefined;
    readonly myUid?: number | undefined;
    readonly readProcFile?: ((path: string) => string) | undefined;
  },
): boolean {
  const platform = opts?.platform ?? process.platform;
  if (platform !== 'linux') {
    return false;
  }
  const myUid = opts?.myUid ?? (typeof process.getuid === 'function' ? process.getuid() : undefined);
  if (myUid === undefined) {
    return false;
  }
  if (!remotePort || remotePort <= 0 || !boundPort || boundPort <= 0 || !isLoopbackAddress(remoteAddress)) {
    return false;
  }
  const readProc = opts?.readProcFile ?? ((path: string) => readFileSync(path, 'utf8'));
  const wantLocalPortHex = remotePort.toString(16).toUpperCase().padStart(4, '0');
  const wantRemPortHex = boundPort.toString(16).toUpperCase().padStart(4, '0');
  const tables: ReadonlyArray<{ readonly path: string; readonly isV6: boolean }> = [
    { path: '/proc/net/tcp', isV6: false },
    { path: '/proc/net/tcp6', isV6: true },
  ];
  for (const table of tables) {
    let raw: string;
    try {
      raw = readProc(table.path);
    } catch {
      continue;
    }
    const lines = raw.split('\n');
    for (let i = 1; i < lines.length; i += 1) {
      const line = lines[i]?.trim();
      if (!line) continue;
      const parts = line.split(/\s+/);
      if (parts.length < 8) continue;
      if (parts[3] === '0A' || parts[3] === '06') continue; // LISTEN or TIME_WAIT socket
      const localParts = parts[1]?.split(':');
      const remParts = parts[2]?.split(':');
      if (!localParts || localParts.length !== 2 || !remParts || remParts.length !== 2) continue;
      const localIp = localParts[0]!.toUpperCase();
      const localPort = localParts[1]!.toUpperCase();
      const remIp = remParts[0]!.toUpperCase();
      const remPort = remParts[1]!.toUpperCase();
      if (
        localPort === wantLocalPortHex
        && remPort === wantRemPortHex
        && isProcLoopbackIp(localIp, table.isV6)
        && isProcLoopbackIp(remIp, table.isV6)
      ) {
        const socketUid = Number.parseInt(parts[7]!, 10);
        if (Number.isFinite(socketUid)) {
          return socketUid === myUid;
        }
        return false;
      }
    }
  }
  return false;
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
