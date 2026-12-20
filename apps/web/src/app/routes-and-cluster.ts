import {
  CLIENT_RELAY_PAIRING_PREFIX,
  inferRouteKindFromUrl,
  relayBase64UrlDecode,
  type ClientRelayRouteConfig,
  type ClientRoute,
  type EnvironmentMembershipNode,
  type EnvironmentPowerState,
} from '@goodvibes/client-runtime';
import type { ClusterNodeRouteEntry } from '../components/InfraView.tsx';
import {
  getLastDiscoveredLocalDaemonWsUrl,
  isTauriDesktop,
  parseSafeDaemonUrl,
  validateDaemonWsUrl,
} from '../lib/desktop-bridge.ts';
import { resolvePreviewTunnelUrl } from '../lib/preview-tunnel-client.ts';
import { normalizeDeepLinkPath } from '../lib/work-deeplink.ts';

export type Destination = 'chat' | 'work' | 'library' | 'personal' | 'places';

export function readHashDestination(): Destination {
  const rawHash = typeof window !== 'undefined' ? window.location.hash : '';
  const hash = normalizeDeepLinkPath(rawHash).split('?')[0];
  if (hash === 'phone') return 'places';
  if (hash === 'work' || hash === 'library' || hash === 'personal' || hash === 'places') return hash;
  return 'chat';
}

export function buildClientRoutes(
  wsUrl: string,
  extraRoutes?: readonly ClientRoute[] | undefined,
): ClientRoute[] {
  const routes: ClientRoute[] = [];
  const seenKindUrl = new Set<string>();
  const seenUrls = new Set<string>();
  for (const r of extraRoutes ?? []) {
    const cleanUrl = r.url.trim();
    if (!cleanUrl) continue;
    const key = `${r.kind}:${cleanUrl}`;
    if (!seenKindUrl.has(key)) {
      seenKindUrl.add(key);
      seenUrls.add(cleanUrl);
      routes.push({ ...r, url: cleanUrl });
    }
  }
  const trimmed = wsUrl.trim();
  if (trimmed && !seenUrls.has(trimmed)) {
    const primary: ClientRoute = {
      id: 'primary',
      kind: inferRouteKindFromUrl(trimmed),
      url: trimmed,
      primary: routes.every((r) => !r.primary),
    };
    seenKindUrl.add(`${primary.kind}:${primary.url}`);
    routes.unshift(primary);
  }
  return routes;
}

export { resolvePreviewTunnelUrl };

/**
 * Normalize a daemon or cluster route URL into an HTTP(S) base URL:
 * converts `ws://` -> `http://`, `wss://` -> `https://`, strips trailing `/ws`,
 * and strips query, hash, and trailing slashes.
 */
export function normalizeHttpBaseUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'ws:') parsed.protocol = 'http:';
    else if (parsed.protocol === 'wss:') parsed.protocol = 'https:';
    parsed.pathname = parsed.pathname.replace(/\/+$/, '').replace(/\/ws$/, '');
    parsed.search = '';
    parsed.hash = '';
    return parsed.toString().replace(/\/+$/, '');
  } catch {
    return trimmed
      .replace(/^wss:\/\//i, 'https://')
      .replace(/^ws:\/\//i, 'http://')
      .replace(/\/ws\/?$/i, '')
      .replace(/\/+$/, '');
  }
}

function extractRelayClusterRouteConfig(
  route: ClusterNodeRouteEntry,
): { readonly url: string; readonly relay: ClientRelayRouteConfig } | null {
  if (typeof route.relayPayload === 'string' && route.relayPayload.trim().startsWith(CLIENT_RELAY_PAIRING_PREFIX)) {
    try {
      const encoded = route.relayPayload.trim().slice(CLIENT_RELAY_PAIRING_PREFIX.length);
      const jsonBytes = relayBase64UrlDecode(encoded);
      const parsed: unknown = JSON.parse(new TextDecoder().decode(jsonBytes));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const rec = parsed as Record<string, unknown>;
        const u = typeof rec['u'] === 'string' ? rec['u'].trim() : '';
        const r = typeof rec['r'] === 'string' ? rec['r'].trim() : '';
        const k = typeof rec['k'] === 'string' ? rec['k'].trim() : '';
        const c = typeof rec['c'] === 'string' ? rec['c'].trim() : '';
        if (rec['p'] === 1 && u && r && k && c && relayBase64UrlDecode(k).byteLength > 0) {
          return {
            url: u,
            relay: {
              rendezvousId: r,
              daemonStaticPub: k,
              relayCode: c,
            },
          };
        }
      }
    } catch {
      // Fall through to direct credential fields if present
    }
  }
  const rendezvousId = route.rendezvousId?.trim();
  const daemonStaticPub = route.daemonStaticPub?.trim();
  if (rendezvousId && daemonStaticPub) {
    try {
      if (relayBase64UrlDecode(daemonStaticPub).byteLength > 0) {
        const relayCode = route.relayCode?.trim();
        return {
          url: route.url.trim(),
          relay: {
            rendezvousId,
            daemonStaticPub,
            ...(relayCode ? { relayCode } : {}),
          },
        };
      }
    } catch {
      return null;
    }
  }
  return null;
}

export function isDefaultLocalDaemonTarget(
  validated: Extract<ReturnType<typeof validateDaemonWsUrl>, { readonly ok: true }>,
): boolean {
  if (!validated.isLoopback) return false;
  if (isTauriDesktop()) {
    const discoveredWsUrl = getLastDiscoveredLocalDaemonWsUrl();
    return discoveredWsUrl !== null && validated.wsUrl.toLowerCase() === discoveredWsUrl.toLowerCase();
  }
  return validated.isSameOrigin;
}

const RESERVED_LOCAL_ENV_ID = 'default';

/**
 * Resolve a safe non-colliding pool environment ID for a cluster peer route.
 * Rejects blank IDs and any attempt to collide with the reserved local `'default'` environment
 * (which holds the local daemon's owner bearer token).
 */
export function resolveClusterPeerEnvironmentId(
  nodeId: string,
  fallbackId?: string,
): string | null {
  const candidate = nodeId.trim() || fallbackId?.trim() || '';
  if (!candidate || candidate.toLowerCase() === RESERVED_LOCAL_ENV_ID) {
    return null;
  }
  return candidate;
}

/**
 * Convert `cluster.routes` entries into `EnvironmentMembershipNode` records for
 * `MultiEnvironmentConnectionPool.updateClusterMembership(...)`.
 */
export function buildClusterMembershipNodes(
  routes: readonly ClusterNodeRouteEntry[],
): EnvironmentMembershipNode[] {
  const byEnv = new Map<string, {
    label: string;
    powerState: EnvironmentPowerState;
    routes: ClientRoute[];
  }>();
  for (const r of routes) {
    const envId = resolveClusterPeerEnvironmentId(r.nodeId, r.id);
    if (!envId) {
      continue;
    }
    const powerState: EnvironmentPowerState = !r.online
      ? (r.awake === false || r.powerState === 'asleep' || r.powerState === 'sleeping' ? 'sleeping' : 'offline')
      : r.awake === false || r.powerState === 'asleep' || r.powerState === 'sleeping'
        ? 'sleeping'
        : 'online';

    let routeObj: ClientRoute;
    if (r.kind === 'relay') {
      const relayConfig = extractRelayClusterRouteConfig(r);
      // Skip relay routes that lack E2EE dial credentials so the pool never attempts an invalid dial.
      if (!relayConfig || !relayConfig.url) {
        continue;
      }
      // Enforce TLS / loopback / safe-URL policy before registering any relay route into the pool.
      const validatedRelay = validateDaemonWsUrl(relayConfig.url);
      if (!validatedRelay.ok) {
        continue;
      }
      // Preserve relay URL pathname verbatim (NEVER rewrite `/` to `/ws`).
      const parsedRelay = parseSafeDaemonUrl(relayConfig.url);
      if (!parsedRelay) {
        continue;
      }
      if (parsedRelay.protocol === 'http:') parsedRelay.protocol = 'ws:';
      else if (parsedRelay.protocol === 'https:') parsedRelay.protocol = 'wss:';
      routeObj = {
        id: r.id,
        kind: 'relay',
        url: parsedRelay.toString(),
        httpBaseUrl: normalizeHttpBaseUrl(relayConfig.url),
        relay: relayConfig.relay,
      };
    } else {
      // Reject plaintext non-loopback `http://`/`ws://` and invalid URLs before pool registration.
      const validatedRoute = validateDaemonWsUrl(r.url);
      if (!validatedRoute.ok) {
        continue;
      }
      routeObj = {
        id: r.id,
        kind: r.kind,
        url: validatedRoute.wsUrl,
        httpBaseUrl: normalizeHttpBaseUrl(r.url),
      };
    }
    const existing = byEnv.get(envId);
    if (existing) {
      if (
        !existing.routes.some(
          (x) =>
            x.url === routeObj.url
            && x.kind === routeObj.kind
            && x.relay?.rendezvousId === routeObj.relay?.rendezvousId,
        )
      ) {
        existing.routes.push(routeObj);
      }
      if (powerState === 'online') existing.powerState = 'online';
    } else {
      byEnv.set(envId, {
        label: r.label,
        powerState,
        routes: [routeObj],
      });
    }
  }
  const out: EnvironmentMembershipNode[] = [];
  for (const [environmentId, entry] of byEnv.entries()) {
    out.push({
      environmentId,
      label: entry.label,
      powerState: entry.powerState,
      routes: entry.routes,
    });
  }
  return out;
}
