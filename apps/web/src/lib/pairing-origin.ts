import type { GoodVibesClient } from '@goodvibes/client-runtime';
import { getAppBasePath, isLoopbackHostName, parseSafeDaemonUrl } from './desktop-bridge.ts';
import { resolvePushHostScope } from './push-client.ts';
import { safeGetLocalStorage, safeSetLocalStorage } from './safe-browser.ts';

export const PAIRING_ORIGIN_STORAGE_KEY = 'gv_pairing_base_origin';

export type PairingOriginPosture = 'https-remote' | 'lan-http' | 'loopback-unreachable' | 'invalid';

export interface PairingOriginAssessment {
  readonly origin: string;
  readonly posture: PairingOriginPosture;
  readonly reachableFromPhone: boolean;
  readonly supportsSecureMobileApis: boolean;
  readonly warning?: string | undefined;
}

type PairingScopeInput = Pick<GoodVibesClient, 'getActiveRoute'> | string | null | undefined;

function normalizePairingBaseUrl(parsed: URL): string {
  const cleanPath = parsed.pathname
    .replace(/\/index\.html?$/i, '')
    .replace(/\/ws\/?$/i, '')
    .replace(/\/+$/, '');
  return `${parsed.origin}${cleanPath}`;
}

function pairingOriginStorageKey(clientOrScope?: PairingScopeInput): string {
  const scope = resolvePushHostScope(clientOrScope);
  return scope ? `${PAIRING_ORIGIN_STORAGE_KEY}:${scope}` : PAIRING_ORIGIN_STORAGE_KEY;
}

function defaultRoutePairingBaseUrl(clientOrScope?: PairingScopeInput): string | null {
  if (typeof clientOrScope === 'string') {
    const parsed = parseSafeDaemonUrl(clientOrScope);
    if (parsed && (parsed.protocol === 'http:' || parsed.protocol === 'https:' || parsed.protocol === 'ws:' || parsed.protocol === 'wss:')) {
      const httpProto = parsed.protocol === 'https:' || parsed.protocol === 'wss:' ? 'https:' : 'http:';
      const asHttp = new URL(`${httpProto}//${parsed.host}${parsed.pathname}`);
      return normalizePairingBaseUrl(asHttp);
    }
    return null;
  }
  if (!clientOrScope || typeof clientOrScope.getActiveRoute !== 'function') return null;
  const route = clientOrScope.getActiveRoute();
  if (!route || route.kind === 'relay') return null;
  const raw = route.httpBaseUrl || route.url;
  if (!raw) return null;
  const parsed = parseSafeDaemonUrl(raw);
  if (!parsed) return null;
  const httpProto = parsed.protocol === 'https:' || parsed.protocol === 'wss:' ? 'https:' : 'http:';
  const asHttp = new URL(`${httpProto}//${parsed.host}${parsed.pathname}`);
  return normalizePairingBaseUrl(asHttp);
}

/** The one the person entered for this host. */
function savedPairingOrigin(clientOrScope?: PairingScopeInput): string | undefined {
  const saved = safeGetLocalStorage(pairingOriginStorageKey(clientOrScope))?.trim();
  const parsed = saved ? parseSafeDaemonUrl(saved) : undefined;
  return parsed && (parsed.protocol === 'http:' || parsed.protocol === 'https:') ? normalizePairingBaseUrl(parsed) : undefined;
}

export const isThroughRelay = (client: Pick<GoodVibesClient, 'getActiveRoute'> | null): boolean => client?.getActiveRoute()?.kind === 'relay';

/** Where a browser opens this host. Nothing over the relay until the person entered it, because the relay shows no pages. */
export function addressForLinks(client: Pick<GoodVibesClient, 'getActiveRoute'> | null): string {
  return isThroughRelay(client) ? savedPairingOrigin(client) ?? '' : getDefaultPairingOrigin(client);
}

export function getDefaultPairingOrigin(clientOrScope?: PairingScopeInput): string {
  const saved = savedPairingOrigin(clientOrScope);
  if (saved) return saved;
  const routeBase = defaultRoutePairingBaseUrl(clientOrScope);
  if (routeBase) {
    return routeBase;
  }
  if (typeof window !== 'undefined' && window.location?.protocol?.startsWith('http') && window.location.origin !== 'null') {
    const basePath = getAppBasePath();
    return `${window.location.origin}${basePath}`;
  }
  return 'http://127.0.0.1:4878';
}

export function savePairingOrigin(raw: string, clientOrScope?: PairingScopeInput): string | null {
  const parsed = parseSafeDaemonUrl(raw);
  if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) {
    return null;
  }
  const normalized = normalizePairingBaseUrl(parsed);
  safeSetLocalStorage(pairingOriginStorageKey(clientOrScope), normalized);
  return normalized;
}

export function assessPairingOrigin(raw: string): PairingOriginAssessment {
  const parsed = parseSafeDaemonUrl(raw);
  if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) {
    return {
      origin: raw.trim(),
      posture: 'invalid',
      reachableFromPhone: false,
      supportsSecureMobileApis: false,
      warning: 'Enter an address that begins with https:// or http://, without a name and password in it.',
    };
  }
  const normalized = normalizePairingBaseUrl(parsed);
  const loopback = isLoopbackHostName(parsed.hostname);
  if (loopback) {
    return {
      origin: normalized,
      posture: 'loopback-unreachable',
      reachableFromPhone: false,
      supportsSecureMobileApis: true,
      warning: "Another device can't reach this address, since there it means that device itself. Enter the one from Tailscale, Cloudflare Tunnel or your own network.",
    };
  }
  if (parsed.protocol === 'https:') {
    return {
      origin: normalized,
      posture: 'https-remote',
      reachableFromPhone: true,
      supportsSecureMobileApis: true,
    };
  }
  return {
    origin: normalized,
    posture: 'lan-http',
    reachableFromPhone: true,
    supportsSecureMobileApis: false,
    warning: 'This works in your own network. Notifications, the camera and the wake word need an address with https://, such as the one from Tailscale or Cloudflare Tunnel.',
  };
}
