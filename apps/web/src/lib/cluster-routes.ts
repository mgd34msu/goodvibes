import {
  inferRouteKindFromUrl,
  type GoodVibesClient,
  type RouteKind,
} from '@goodvibes/client-runtime';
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
