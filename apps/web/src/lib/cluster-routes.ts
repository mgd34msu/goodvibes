import {
  CLIENT_RELAY_PAIRING_PREFIX,
  inferRouteKindFromUrl,
  relayBase64UrlDecode,
  type ClientRelayRouteConfig,
  type ClientRoute,
  type EnvironmentMembershipNode,
  type EnvironmentPowerState,
  type GoodVibesClient,
  type MultiEnvironmentConnectionPool,
  type RouteKind,
} from '@goodvibes/client-runtime';
import { normalizeHttpBaseUrl } from '../app/routes-and-cluster.ts';
import { parseSafeDaemonUrl, validateDaemonWsUrl } from './desktop-bridge.ts';
import { isRpcNotFound } from './rpc-helpers.ts';

export interface ClusterNodeRouteEntry {
  readonly id: string;
  readonly nodeId: string;
  readonly label: string;
  readonly url: string;
  readonly kind: RouteKind;
  readonly online: boolean;
  readonly draining: boolean;
  /** The computer that gave this list, which the app is connected to already. */
  readonly isAsked?: boolean | undefined;
  readonly awake?: boolean | undefined;
  readonly powerState?: string | undefined;
  readonly relayPayload?: string | undefined;
  readonly rendezvousId?: string | undefined;
  readonly daemonStaticPub?: string | undefined;
  readonly relayCode?: string | undefined;
}

export interface ClusterRoutesFetchResult {
  readonly available: boolean;
  readonly source: 'cluster.routes' | 'cluster.listNodes' | 'disabled';
  readonly routes: readonly ClusterNodeRouteEntry[];
}

const KNOWN_ROUTE_KINDS = new Set<RouteKind>(['loopback', 'lan', 'tailnet', 'public', 'ssh', 'relay']);

function normalizeRouteKind(raw: unknown, url: string): RouteKind {
  if (typeof raw === 'string') {
    const lower = raw.trim().toLowerCase() as RouteKind;
    if (KNOWN_ROUTE_KINDS.has(lower)) return lower;
  }
  return inferRouteKindFromUrl(url);
}

function normalizePowerState(raw: Record<string, unknown>): {
  readonly awake?: boolean | undefined;
  readonly powerState?: string | undefined;
} {
  const rawPower = typeof raw['powerState'] === 'string'
    ? raw['powerState'].trim().toLowerCase()
    : typeof raw['power'] === 'string'
      ? raw['power'].trim().toLowerCase()
      : undefined;
  const keepAwake = raw['keepAwake'] === true;
  const awake = typeof raw['awake'] === 'boolean'
    ? raw['awake']
    : keepAwake
      ? true
      : rawPower === 'awake' || rawPower === 'online' || rawPower === 'held'
        ? true
        : rawPower === 'asleep' || rawPower === 'sleeping' || rawPower === 'offline'
          ? false
          : undefined;
  const powerState = rawPower ?? (keepAwake ? 'keep-awake' : awake === true ? 'awake' : awake === false ? 'asleep' : undefined);
  return {
    ...(awake !== undefined ? { awake } : {}),
    ...(powerState ? { powerState } : {}),
  };
}

/**
 * Query multi-host cluster routes via `cluster.routes`, gracefully falling back to
 * `cluster.listNodes` (or returning `available: false` when `mod-cluster` is disabled).
 */
export async function fetchClusterNodeRoutes(
  client: Pick<GoodVibesClient, 'call'>,
): Promise<ClusterRoutesFetchResult> {
  try {
    const res = await client.call<{
      readonly nodeId?: string | undefined;
      readonly routes?: readonly Record<string, unknown>[] | undefined;
      readonly nodes?: readonly Record<string, unknown>[] | undefined;
    }>('cluster.routes', {});

    const localNodeId = typeof res.nodeId === 'string' && res.nodeId.trim() ? res.nodeId.trim() : undefined;
    const out: ClusterNodeRouteEntry[] = [];
    const seen = new Set<string>();

    const pushEntry = (raw: Record<string, unknown>, idx: number, parent?: Record<string, unknown>): void => {
      const url = typeof raw['url'] === 'string' && raw['url'].trim()
        ? raw['url'].trim()
        : typeof raw['endpoint'] === 'string' && raw['endpoint'].trim()
          ? raw['endpoint'].trim()
          : typeof parent?.['endpoint'] === 'string' && parent['endpoint'].trim()
            ? parent['endpoint'].trim()
            : '';
      if (!url) return;
      const nodeId = typeof raw['nodeId'] === 'string' && raw['nodeId'].trim()
        ? raw['nodeId'].trim()
        : typeof raw['id'] === 'string' && raw['id'].trim()
          ? raw['id'].trim()
          : typeof parent?.['id'] === 'string' && parent['id'].trim()
            ? parent['id'].trim()
            : `node_${idx}`;
      const label = typeof raw['label'] === 'string' && raw['label'].trim()
        ? raw['label'].trim()
        : typeof raw['name'] === 'string' && raw['name'].trim()
          ? raw['name'].trim()
          : typeof parent?.['label'] === 'string' && parent['label'].trim()
            ? parent['label'].trim()
            : nodeId;
      const kind = normalizeRouteKind(raw['kind'] ?? raw['routeKind'] ?? raw['transport'], url);
      const id = typeof raw['id'] === 'string' && raw['id'].trim() ? raw['id'].trim() : `${nodeId}:${kind}:${url}`;
      const dedupKey = `${nodeId}:${kind}:${url}`;
      if (seen.has(dedupKey)) return;
      seen.add(dedupKey);
      const power = normalizePowerState({ ...(parent ?? {}), ...raw });
      const online = typeof raw['online'] === 'boolean'
        ? raw['online']
        : typeof parent?.['online'] === 'boolean'
          ? parent['online']
          : true;
      const draining = raw['draining'] === true || parent?.['draining'] === true;
      const relayObj = raw['relay'] && typeof raw['relay'] === 'object' && !Array.isArray(raw['relay'])
        ? (raw['relay'] as Record<string, unknown>)
        : parent?.['relay'] && typeof parent['relay'] === 'object' && !Array.isArray(parent['relay'])
          ? (parent['relay'] as Record<string, unknown>)
          : undefined;
      const readRelayStr = (k: string): string | undefined => {
        const direct = raw[k] ?? relayObj?.[k] ?? parent?.[k];
        return typeof direct === 'string' && direct.trim().length > 0 ? direct.trim() : undefined;
      };
      const relayPayload = readRelayStr('relayPayload');
      const rendezvousId = readRelayStr('rendezvousId');
      const daemonStaticPub = readRelayStr('daemonStaticPub');
      const relayCode = readRelayStr('relayCode');
      out.push({
        id,
        nodeId,
        label,
        url,
        kind,
        online,
        draining,
        ...(raw['kind'] === 'local' || nodeId === localNodeId ? { isAsked: true } : {}),
        ...power,
        ...(relayPayload ? { relayPayload } : {}),
        ...(rendezvousId ? { rendezvousId } : {}),
        ...(daemonStaticPub ? { daemonStaticPub } : {}),
        ...(relayCode ? { relayCode } : {}),
      });
    };

    if (Array.isArray(res?.routes)) {
      res.routes.forEach((entry, idx) => {
        if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
          pushEntry(entry, idx);
        }
      });
    }
    if (Array.isArray(res?.nodes)) {
      res.nodes.forEach((node, idx) => {
        if (!node || typeof node !== 'object' || Array.isArray(node)) return;
        const nestedRoutes = Array.isArray(node['routes'])
          ? (node['routes'] as readonly unknown[]).filter(
              (r): r is Record<string, unknown> => Boolean(r && typeof r === 'object' && !Array.isArray(r)),
            )
          : undefined;
        if (nestedRoutes && nestedRoutes.length > 0) {
          nestedRoutes.forEach((r, rIdx) => pushEntry(r, idx * 10 + rIdx, node));
        } else {
          pushEntry(node, idx);
        }
      });
    }

    return { available: true, source: 'cluster.routes', routes: out };
  } catch (err) {
    if (!isRpcNotFound(err)) {
      throw err;
    }
  }

  try {
    const listRes = await client.call<{
      nodes?: readonly {
        readonly id: string;
        readonly label: string;
        readonly endpoint: string;
        readonly draining: boolean;
        readonly online: boolean;
      }[];
    }>('cluster.listNodes', {});
    const rawNodes = Array.isArray(listRes?.nodes) ? listRes.nodes : [];
    const mapped: ClusterNodeRouteEntry[] = [];
    for (const n of rawNodes) {
      if (!n || typeof n !== 'object') continue;
      const endpoint = typeof n.endpoint === 'string' ? n.endpoint.trim() : '';
      const nodeId = typeof n.id === 'string' ? n.id.trim() : '';
      if (!endpoint || !nodeId) continue;
      const label = typeof n.label === 'string' && n.label.trim() ? n.label.trim() : nodeId;
      const online = Boolean(n.online);
      const draining = Boolean(n.draining);
      const kind = inferRouteKindFromUrl(endpoint);
      mapped.push({
        id: `${nodeId}:${kind}`,
        nodeId,
        label,
        url: endpoint,
        kind,
        online,
        draining,
        ...(online ? { awake: true, powerState: 'awake' } : { powerState: 'stale' }),
      });
    }
    return { available: true, source: 'cluster.listNodes', routes: mapped };
  } catch (err) {
    if (isRpcNotFound(err)) {
      return { available: false, source: 'disabled', routes: [] };
    }
    throw err;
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

const RESERVED_LOCAL_ENV_ID = 'default';

/**
 * Resolve a safe non-colliding pool environment ID for a cluster peer route.
 * Rejects blank IDs and any attempt to collide with the reserved local `'default'` environment
 * (which holds the local daemon's owner bearer token).
 */
function resolveClusterPeerEnvironmentId(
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

/** By pool, the computers that are in it only because a service listed them, each with the one that did so last. */
const listedIn = new WeakMap<MultiEnvironmentConnectionPool, Map<string, string>>();

/**
 * Brings the computers that the service of `askedId` lists into the pool, without connecting to them. Those it listed before
 * and lists no more, because a link was ended or a machine left the group, are taken out again unless they are in use here.
 */
export async function putIntoPool(pool: MultiEnvironmentConnectionPool, askedId: string, routes: readonly ClusterNodeRouteEntry[]): Promise<void> {
  // The computer that was asked stands in the list already, and its own address leads nowhere from elsewhere
  const told = buildClusterMembershipNodes(routes.filter(({ isAsked }) => !isAsked));
  const existingByEnv = new Map(pool.listEnvironments().map((env) => [env.environmentId, env]));
  const listed = listedIn.get(pool) ?? new Map<string, string>();
  listedIn.set(pool, listed);
  for (const { environmentId } of told) if (listed.has(environmentId) || !existingByEnv.has(environmentId)) listed.set(environmentId, askedId);
  for (const [environmentId, by] of [...listed]) {
    if (by !== askedId || told.some((node) => node.environmentId === environmentId)) continue;
    const existing = existingByEnv.get(environmentId);
    if (existing && (existing.connection !== 'disconnected' || pool.getToken(environmentId))) continue;
    listed.delete(environmentId);
    pool.removeEnvironment(environmentId);
  }
  // Preserve already-bound active/existing routes for registered environments in the pool
  // so background cluster membership refreshes never trigger spurious token wipes or
  // disconnect/orphan active or authenticated standby host connections.
  const nodes = told.map((node): EnvironmentMembershipNode => {
    const existing = existingByEnv.get(node.environmentId);
    if (!existing) return node;
    const mergedRoutes: ClientRoute[] = [...node.routes];
    const existingRoutesToKeep: readonly ClientRoute[] = existing.activeRoute
      ? [existing.activeRoute, ...existing.routes]
      : existing.routes;
    for (const prevRoute of existingRoutesToKeep) {
      if (
        !mergedRoutes.some(
          (r) =>
            r.url === prevRoute.url
            && r.kind === prevRoute.kind
            && r.relay?.rendezvousId === prevRoute.relay?.rendezvousId,
        )
      ) {
        mergedRoutes.push(prevRoute);
      }
    }
    return {
      ...node,
      routes: mergedRoutes,
    };
  });
  if (nodes.length > 0) await pool.updateClusterMembership(nodes, { pruneMissing: false, autoConnect: false });
}
