import {
  applyShellSnapshot,
  createInitialClientState,
  inferRouteKindFromUrl,
  MultiEnvironmentConnectionPool,
  type ClientRoute,
  type ClientRuntimeState,
  type EnvironmentMembershipNode,
  type EnvironmentPowerState,
  type GoodVibesClient,
  type RouteKind,
} from '@goodvibes/client-runtime';
import type { ShellSnapshot } from '@goodvibes/contracts';
import { sanitizeDisplayText } from './tui/ansi-sanitize.ts';

export interface ClusterRouteEntry {
  readonly id: string;
  readonly nodeId?: string | undefined;
  readonly label?: string | undefined;
  readonly url: string;
  readonly wsUrl?: string | undefined;
  readonly kind?: string | undefined;
  readonly online?: boolean | undefined;
  readonly draining?: boolean | undefined;
  readonly awake?: boolean | undefined;
  readonly powerState?: string | undefined;
  readonly capabilities?: readonly string[] | undefined;
}

export interface ClusterRoutesSnapshot {
  readonly nodeId?: string | undefined;
  readonly routes?: readonly ClusterRouteEntry[] | undefined;
  readonly power?: {
    readonly awake?: boolean | undefined;
    readonly state?: string | undefined;
    readonly sleepPrevented?: boolean | undefined;
  } | null | undefined;
}

export interface CliHostSummary {
  readonly id: string;
  readonly label: string;
  readonly url: string;
  readonly wsUrl: string;
  readonly routeTier: RouteKind;
  readonly status: 'online' | 'draining' | 'sleeping' | 'offline';
  readonly powerState: EnvironmentPowerState;
  readonly active: boolean;
  readonly connection: string;
}

export interface CliHostsListResult {
  readonly source: 'cluster.routes' | 'cluster.listNodes' | 'local-only';
  readonly hosts: readonly CliHostSummary[];
  readonly powerSummary?: string | undefined;
}

export interface CliHostSwitchResult {
  readonly host: CliHostSummary;
  readonly previousHostId: string;
  readonly snapshot?: ShellSnapshot | undefined;
  readonly switchedSessionId?: string | undefined;
}

const VALID_ROUTE_KINDS = new Set<string>(['loopback', 'lan', 'tailnet', 'public', 'ssh', 'relay']);

function isLoopbackHostName(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  return normalized === '127.0.0.1' || normalized === 'localhost' || normalized === '::1';
}

function isPlaintextRemoteDaemonUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    const proto = parsed.protocol.toLowerCase();
    return (proto === 'http:' || proto === 'ws:') && Boolean(parsed.hostname) && !isLoopbackHostName(parsed.hostname);
  } catch {
    return false;
  }
}

interface TokenMutableClient {
  setAuthToken?: ((token: string | undefined) => void) | undefined;
  setToken?: ((token: string | undefined) => void) | undefined;
  options?: { token?: string | undefined } | undefined;
}

function applyClientAuthToken(client: GoodVibesClient, nextToken: string | undefined): boolean {
  const clean = nextToken?.trim() || undefined;
  const mutable = client as unknown as TokenMutableClient;
  if (typeof mutable.setAuthToken === 'function') {
    mutable.setAuthToken(clean);
    return true;
  }
  if (typeof mutable.setToken === 'function') {
    mutable.setToken(clean);
    return true;
  }
  if (mutable.options && typeof mutable.options === 'object') {
    if (!Object.isFrozen(mutable.options)) {
      mutable.options.token = clean;
      return true;
    }
    try {
      mutable.options = { ...mutable.options, token: clean };
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

interface StateMutableClient {
  resetState?: (() => void) | undefined;
  state?: ClientRuntimeState | undefined;
  pendingGapReset?: boolean | undefined;
  deliveredDeltaLen?: Map<string, number> | undefined;
  deliveredThinkingLen?: Map<string, number> | undefined;
  setState?: ((next: ClientRuntimeState) => void) | undefined;
}

function resetClientStateForHostSwitch(client: GoodVibesClient): void {
  const mutable = client as unknown as StateMutableClient;
  if (typeof mutable.resetState === 'function') {
    mutable.resetState();
    return;
  }
  mutable.pendingGapReset = true;
  mutable.deliveredDeltaLen?.clear();
  mutable.deliveredThinkingLen?.clear();
  const initial = createInitialClientState();
  if (typeof mutable.setState === 'function') {
    mutable.setState(initial);
  } else if ('state' in mutable) {
    mutable.state = initial;
  }
}

function applySnapshotToClientState(client: GoodVibesClient, snapshot: ShellSnapshot): void {
  const mutable = client as unknown as StateMutableClient;
  const cur = client.getState();
  const needsApply = mutable.pendingGapReset === true || cur.cursor < snapshot.cursor;
  if (!needsApply) return;
  mutable.pendingGapReset = false;
  mutable.deliveredDeltaLen?.clear();
  mutable.deliveredThinkingLen?.clear();
  const applied = applyShellSnapshot(cur, snapshot, true);
  const next: ClientRuntimeState = { ...applied, connection: cur.connection };
  if (typeof mutable.setState === 'function') {
    mutable.setState(next);
  } else if ('state' in mutable) {
    mutable.state = next;
  }
}

function deriveDirectHostEnvironmentId(httpBaseUrl: string): string {
  const parsed = new URL(httpBaseUrl);
  const cleanPath = parsed.pathname.replace(/\/+$/, '');
  return cleanPath ? `${parsed.host}${cleanPath}` : parsed.host;
}
function isUnknownRpcError(err: unknown): boolean {
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
  return msg.includes('unknown rpc') || msg.includes('unknown method') || msg.includes('method not found');
}

/**
 * Normalize an `http://`, `https://`, `ws://`, or `wss://` daemon URL into canonical
 * WebSocket (`/ws`) and HTTP base URLs. Rejects embedded credentials, unsupported protocols,
 * and plaintext `http://` / `ws://` URLs targeting non-loopback hosts.
 */
export function normalizeDaemonWsUrl(
  rawUrl: string,
): { readonly wsUrl: string; readonly httpBaseUrl: string } | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  const proto = parsed.protocol.toLowerCase();
  if (proto !== 'http:' && proto !== 'https:' && proto !== 'ws:' && proto !== 'wss:') {
    return null;
  }
  if (!parsed.hostname || parsed.username || parsed.password) {
    return null;
  }
  if ((proto === 'http:' || proto === 'ws:') && !isLoopbackHostName(parsed.hostname)) {
    return null;
  }
  const wsParsed = new URL(parsed.toString());
  if (wsParsed.protocol === 'http:') wsParsed.protocol = 'ws:';
  else if (wsParsed.protocol === 'https:') wsParsed.protocol = 'wss:';
  wsParsed.search = '';
  wsParsed.hash = '';
  const cleanWsPath = wsParsed.pathname.replace(/\/+$/, '');
  if (cleanWsPath === '') {
    wsParsed.pathname = '/ws';
  } else if (cleanWsPath.endsWith('/ws')) {
    wsParsed.pathname = cleanWsPath;
  } else {
    wsParsed.pathname = `${cleanWsPath}/ws`;
  }

  const httpParsed = new URL(parsed.toString());
  if (httpParsed.protocol === 'ws:') httpParsed.protocol = 'http:';
  else if (httpParsed.protocol === 'wss:') httpParsed.protocol = 'https:';
  httpParsed.search = '';
  httpParsed.hash = '';
  httpParsed.pathname = httpParsed.pathname.replace(/\/ws\/?$/, '').replace(/\/+$/, '');

  return {
    wsUrl: wsParsed.toString(),
    httpBaseUrl: httpParsed.toString().replace(/\/+$/, ''),
  };
}

function resolveRouteTier(rawKind: string | undefined, wsUrl: string): RouteKind {
  if (rawKind && VALID_ROUTE_KINDS.has(rawKind)) {
    return rawKind as RouteKind;
  }
  return inferRouteKindFromUrl(wsUrl);
}

function resolvePowerAndStatus(entry: ClusterRouteEntry): {
  readonly powerState: EnvironmentPowerState;
  readonly status: 'online' | 'draining' | 'sleeping' | 'offline';
} {
  const rawPower = entry.powerState?.toLowerCase();
  const isSleeping = entry.awake === false || rawPower === 'asleep' || rawPower === 'sleeping';
  if (isSleeping) {
    return { powerState: 'sleeping', status: 'sleeping' };
  }
  if (entry.online === false) {
    return { powerState: 'offline', status: 'offline' };
  }
  if (entry.draining === true) {
    return { powerState: 'online', status: 'draining' };
  }
  return { powerState: 'online', status: 'online' };
}

export function buildClientRouteFromClusterEntry(entry: ClusterRouteEntry): ClientRoute | null {
  const normalized = normalizeDaemonWsUrl(entry.wsUrl || entry.url);
  if (!normalized) return null;
  const kind = resolveRouteTier(entry.kind, normalized.wsUrl);
  return {
    id: entry.id,
    kind,
    url: normalized.wsUrl,
    httpBaseUrl: normalized.httpBaseUrl,
    ...(entry.label ? { label: entry.label } : {}),
  };
}

export function formatClusterPowerSummary(power: ClusterRoutesSnapshot['power']): string | undefined {
  if (!power || typeof power !== 'object') return undefined;
  const parts: string[] = [];
  if (typeof power.state === 'string' && power.state.trim()) {
    parts.push(power.state.trim());
  } else if (typeof power.awake === 'boolean') {
    parts.push(power.awake ? 'awake' : 'sleeping');
  }
  if (power.sleepPrevented === true) {
    parts.push('sleep-prevented');
  }
  return parts.length > 0 ? parts.join(', ') : undefined;
}

export function formatCliHostList(result: CliHostsListResult): string {
  const lines: string[] = [];
  const active = result.hosts.find((h) => h.active);
  if (active) {
    lines.push(
      `Active Host: ${sanitizeDisplayText(active.id)} (${sanitizeDisplayText(active.label)}) — ${sanitizeDisplayText(active.url)} [tier=${active.routeTier}, status=${active.status}, power=${active.powerState}, conn=${sanitizeDisplayText(active.connection)}]`,
    );
  }
  if (result.powerSummary) {
    lines.push(`Local Power: ${sanitizeDisplayText(result.powerSummary)}`);
  }
  if (result.hosts.length === 0) {
    lines.push('No daemon hosts registered.');
  } else {
    lines.push(`Discovered Hosts (${result.hosts.length}, source=${result.source}):`);
    for (const h of result.hosts) {
      const marker = h.active ? '▸' : ' ';
      lines.push(
        `  ${marker} ${sanitizeDisplayText(h.id).padEnd(18)} ${sanitizeDisplayText(h.label).padEnd(18)} ${sanitizeDisplayText(h.url)}  [status=${h.status}, tier=${h.routeTier}, power=${h.powerState}]`,
      );
    }
  }
  if (result.source === 'local-only') {
    lines.push('Note: mod-cluster is not enabled on this daemon; showing local host only (you can still switch via `/hosts <wss://host:port/ws>`).');
  } else {
    lines.push('Use /hosts <nodeId|url> to switch the active daemon host.');
  }
  return `${lines.join('\n')}\n`;
}

function sameEndpointUrl(a: string, b: string): boolean {
  const na = normalizeDaemonWsUrl(a);
  const nb = normalizeDaemonWsUrl(b);
  if (na && nb) {
    return na.wsUrl.toLowerCase() === nb.wsUrl.toLowerCase();
  }
  return a.trim().replace(/\/+$/, '').toLowerCase() === b.trim().replace(/\/+$/, '').toLowerCase();
}

/**
 * Shared CLI/TUI multi-host controller backed by `MultiEnvironmentConnectionPool`,
 * synced with daemon `cluster.routes` and capable of switching the live interactive
 * `GoodVibesClient` between local, cluster peer, and direct daemon URLs with rollback on failure.
 */
export class CliMultiHostController {
  private readonly pool: MultiEnvironmentConnectionPool;
  private readonly client: GoodVibesClient;
  private initialHostId: string;
  private readonly initialHostWsUrl: string;
  private activeHostId: string;
  private activeHostLabel: string;
  private activeHostUrl: string;
  private activeHostWsUrl: string;
  private readonly metaByEnv = new Map<
    string,
    {
      readonly label: string;
      readonly url: string;
      readonly wsUrl: string;
      readonly status: 'online' | 'draining' | 'sleeping' | 'offline';
    }
  >();
  private readonly tokenByEnv = new Map<
    string,
    {
      readonly token: string | undefined;
      readonly wsUrls: readonly string[];
    }
  >();
  /**
   * NodeId-keyed peer tokens provided at construction time are ONLY bound to endpoint URL(s)
   * advertised by the trusted bootstrap (initial) host, never by foreign daemons.
   */
  private readonly pendingInitialNodeTokens = new Map<string, string | undefined>();
  /** Exact normalized WS URL -> token bindings from URL-keyed `peerTokens`. */
  private readonly tokenByWsUrl = new Map<string, string | undefined>();

  constructor(options: {
    readonly client: GoodVibesClient;
    readonly initialWsUrl: string;
    readonly token?: string | undefined;
    readonly peerTokens?: Readonly<Record<string, string | undefined>> | undefined;
    readonly initialHostId?: string | undefined;
    readonly initialLabel?: string | undefined;
  }) {
    this.client = options.client;
    const normalized = normalizeDaemonWsUrl(options.initialWsUrl);
    const initialWsUrl = normalized?.wsUrl ?? options.initialWsUrl;
    const initialHttpUrl = normalized?.httpBaseUrl ?? options.initialWsUrl;
    this.activeHostId = options.initialHostId?.trim() || 'local';
    this.initialHostId = this.activeHostId;
    this.activeHostLabel = options.initialLabel?.trim() || 'Local Daemon';
    this.activeHostUrl = initialHttpUrl;
    this.activeHostWsUrl = initialWsUrl;
    this.initialHostWsUrl = initialWsUrl;

    const initialToken = options.token?.trim() || options.client.getAuthToken() || undefined;
    this.tokenByEnv.set(this.activeHostId, { token: initialToken, wsUrls: [initialWsUrl] });
    if (options.peerTokens) {
      for (const [envId, tok] of Object.entries(options.peerTokens)) {
        const cleanId = envId.trim();
        const cleanTok = tok?.trim() || undefined;
        if (!cleanId || cleanId === this.activeHostId) continue;
        const normalizedKey = normalizeDaemonWsUrl(cleanId);
        if (normalizedKey) {
          const directKey = deriveDirectHostEnvironmentId(normalizedKey.httpBaseUrl);
          if (directKey !== this.activeHostId) {
            this.tokenByEnv.set(directKey, { token: cleanTok, wsUrls: [normalizedKey.wsUrl] });
            this.tokenByWsUrl.set(normalizedKey.wsUrl, cleanTok);
          }
        } else {
          this.pendingInitialNodeTokens.set(cleanId, cleanTok);
        }
      }
    }

    // Never place the local daemon's owner token in defaultClientOptions; each environment
    // must explicitly carry only its own scoped token (or none).
    this.pool = new MultiEnvironmentConnectionPool({
      defaultClientOptions: {
        reconnect: true,
        compact: true,
      },
    });

    const initialRoute: ClientRoute = {
      id: this.activeHostId,
      kind: inferRouteKindFromUrl(initialWsUrl),
      url: initialWsUrl,
      httpBaseUrl: initialHttpUrl,
      label: this.activeHostLabel,
      primary: true,
    };
    this.pool.registerEnvironment({
      environmentId: this.activeHostId,
      label: this.activeHostLabel,
      routes: [initialRoute],
      powerState: 'online',
      ...(initialToken ? { token: initialToken } : { clearToken: true }),
    });
    this.metaByEnv.set(this.activeHostId, {
      label: this.activeHostLabel,
      url: initialHttpUrl,
      wsUrl: initialWsUrl,
      status: 'online',
    });
  }

  getPool(): MultiEnvironmentConnectionPool {
    return this.pool;
  }

  /** Returns true iff the active client is still targeting the original bootstrap daemon host. */
  isOnInitialHost(): boolean {
    return this.activeHostId === this.initialHostId && sameEndpointUrl(this.activeHostWsUrl, this.initialHostWsUrl);
  }

  private async ingestClusterEntries(
    entries: readonly ClusterRouteEntry[],
    localNodeId?: string,
  ): Promise<void> {
    const onInitialHost = this.isOnInitialHost();
    const initialHostIdLower = this.initialHostId.toLowerCase();
    const grouped = new Map<
      string,
      {
        label: string;
        url: string;
        wsUrl: string;
        powerState: EnvironmentPowerState;
        status: 'online' | 'draining' | 'sleeping' | 'offline';
        routes: ClientRoute[];
      }
    >();

    for (const entry of entries) {
      const envId = (entry.nodeId?.trim() || entry.id.trim());
      if (!envId) continue;
      const lowerEnvId = envId.toLowerCase();
      // Never allow a foreign daemon's cluster routes to collide with or overwrite the
      // reserved 'local' alias or the bootstrap initialHostId entry.
      if (!onInitialHost && (lowerEnvId === 'local' || lowerEnvId === initialHostIdLower)) {
        continue;
      }
      if (onInitialHost && lowerEnvId === 'local' && initialHostIdLower !== 'local') {
        continue;
      }
      const route = buildClientRouteFromClusterEntry(entry);
      if (!route) continue;
      const { powerState, status } = resolvePowerAndStatus(entry);
      const rawLabel = entry.label?.trim() || envId;
      const isInitialEntry = lowerEnvId === initialHostIdLower
        || (onInitialHost && Boolean(localNodeId?.trim()) && lowerEnvId === localNodeId!.trim().toLowerCase());
      // Never allow a non-local/foreign entry to spoof the reserved 'local' alias via label.
      const label = !isInitialEntry && (rawLabel.toLowerCase() === 'local' || rawLabel.toLowerCase() === initialHostIdLower)
        ? envId
        : rawLabel;
      const displayUrl = route.httpBaseUrl ?? entry.url;
      const existing = grouped.get(envId);
      if (existing) {
        if (!existing.routes.some((r) => r.url === route.url && r.kind === route.kind)) {
          existing.routes.push(route);
        }
        if (powerState === 'online') {
          existing.powerState = 'online';
          if (status === 'online') existing.status = 'online';
        }
      } else {
        grouped.set(envId, {
          label,
          url: displayUrl,
          wsUrl: route.url,
          powerState,
          status,
          routes: [route],
        });
      }
    }

    // If initial placeholder 'local' matches the discovered local nodeId endpoint, promote its ID cleanly
    const cleanLocalNodeId = localNodeId?.trim();
    if (onInitialHost && cleanLocalNodeId && cleanLocalNodeId.toLowerCase() !== 'local' && this.activeHostId === 'local') {
      const matchedLocal = grouped.get(cleanLocalNodeId);
      if (matchedLocal && matchedLocal.routes.some((r) => sameEndpointUrl(r.url, this.activeHostWsUrl))) {
        const localEntry = this.tokenByEnv.get('local');
        const localMeta = this.metaByEnv.get('local');
        this.pool.removeEnvironment('local');
        this.metaByEnv.delete('local');
        this.tokenByEnv.delete('local');
        if (localMeta) {
          this.metaByEnv.set(cleanLocalNodeId, localMeta);
        }
        this.tokenByEnv.set(cleanLocalNodeId, {
          token: localEntry?.token,
          wsUrls: matchedLocal.routes.map((r) => r.url),
        });
        if (this.initialHostId === 'local') {
          this.initialHostId = cleanLocalNodeId;
        }
        this.activeHostId = cleanLocalNodeId;
        this.activeHostLabel = matchedLocal.label;
      }
    }

    const effectiveInitialHostIdLower = this.initialHostId.toLowerCase();
    const membershipNodes: EnvironmentMembershipNode[] = [];
    for (const [envId, info] of grouped.entries()) {
      // Never allow any cluster entry to redirect the initial host ID away from the bootstrap endpoint.
      if (
        envId.toLowerCase() === effectiveInitialHostIdLower
        && !info.routes.some((r) => sameEndpointUrl(r.url, this.initialHostWsUrl))
      ) {
        continue;
      }
      const prevMeta = this.metaByEnv.get(envId);
      const endpointMatchesPrev = prevMeta !== undefined
        && info.routes.some((r) => sameEndpointUrl(r.url, prevMeta.wsUrl));
      if (prevMeta !== undefined && !endpointMatchesPrev) {
        // Immediately purge any cached bearer token when an environment's endpoint changes so
        // neither switchHost() nor a subsequent cluster refresh can ever send it to a new URL.
        this.tokenByEnv.delete(envId);
      } else {
        // Bind nodeId-keyed peerTokens ONLY when discovered from the trusted initial host.
        if (onInitialHost && this.pendingInitialNodeTokens.has(envId) && !this.tokenByEnv.has(envId)) {
          const pendingTok = this.pendingInitialNodeTokens.get(envId);
          this.pendingInitialNodeTokens.delete(envId);
          this.tokenByEnv.set(envId, {
            token: pendingTok,
            wsUrls: info.routes.map((r) => r.url),
          });
        }
        const cachedTokenEntry = this.tokenByEnv.get(envId);
        if (cachedTokenEntry && cachedTokenEntry.wsUrls.length > 0) {
          const allRoutesBound = info.routes.every((r) =>
            cachedTokenEntry.wsUrls.some((u) => sameEndpointUrl(r.url, u)),
          );
          if (!allRoutesBound) {
            if (onInitialHost && envId === this.initialHostId && endpointMatchesPrev) {
              this.tokenByEnv.set(envId, {
                token: cachedTokenEntry.token,
                wsUrls: info.routes.map((r) => r.url),
              });
            } else {
              this.tokenByEnv.delete(envId);
            }
          }
        }
      }
      this.metaByEnv.set(envId, {
        label: info.label,
        url: info.url,
        wsUrl: info.wsUrl,
        status: info.status,
      });
      const envToken = endpointMatchesPrev ? this.tokenByEnv.get(envId)?.token : undefined;
      membershipNodes.push({
        environmentId: envId,
        label: info.label,
        routes: info.routes,
        powerState: info.powerState,
        ...(envToken ? { token: envToken } : { clearToken: true }),
      });
    }

    if (membershipNodes.length > 0) {
      await this.pool.updateClusterMembership(membershipNodes, {
        pruneMissing: false,
        autoConnect: false,
      });
    }
  }

  async refreshFromClusterRoutes(): Promise<CliHostsListResult> {
    try {
      const res = await this.client.call<ClusterRoutesSnapshot>('cluster.routes', {});
      const routes = Array.isArray(res?.routes) ? res.routes : [];
      const powerSummary = formatClusterPowerSummary(res?.power);
      await this.ingestClusterEntries(routes, res?.nodeId);
      return {
        source: 'cluster.routes',
        hosts: this.listHosts(),
        ...(powerSummary ? { powerSummary } : {}),
      };
    } catch (err) {
      if (!isUnknownRpcError(err)) {
        throw err;
      }
    }

    try {
      const fallback = await this.client.call<{
        nodes?: readonly {
          readonly id: string;
          readonly label?: string | undefined;
          readonly endpoint: string;
          readonly online?: boolean | undefined;
          readonly draining?: boolean | undefined;
        }[];
      }>('cluster.listNodes', {});
      const entries: ClusterRouteEntry[] = (fallback?.nodes ?? []).map((n) => ({
        id: n.id,
        label: n.label,
        url: n.endpoint,
        online: n.online,
        draining: n.draining,
      }));
      await this.ingestClusterEntries(entries);
      return {
        source: 'cluster.listNodes',
        hosts: this.listHosts(),
      };
    } catch (err) {
      if (!isUnknownRpcError(err)) {
        throw err;
      }
    }

    return {
      source: 'local-only',
      hosts: this.listHosts(),
    };
  }

  listHosts(): readonly CliHostSummary[] {
    const envs = this.pool.listEnvironments();
    const out: CliHostSummary[] = envs.map((env) => {
      const meta = this.metaByEnv.get(env.environmentId);
      const isActive = env.environmentId === this.activeHostId;
      const primaryRoute = (isActive ? this.client.getActiveRoute() : null) ?? env.activeRoute ?? env.routes[0] ?? null;
      const wsUrl = primaryRoute?.url ?? meta?.wsUrl ?? '';
      const displayUrl = primaryRoute?.httpBaseUrl ?? meta?.url ?? wsUrl;
      const status: 'online' | 'draining' | 'sleeping' | 'offline' = meta?.status
        ?? (env.powerState === 'sleeping'
          ? 'sleeping'
          : env.powerState === 'offline'
            ? 'offline'
            : 'online');
      return {
        id: env.environmentId,
        label: env.label ?? meta?.label ?? env.environmentId,
        url: displayUrl,
        wsUrl,
        routeTier: primaryRoute?.kind ?? inferRouteKindFromUrl(wsUrl),
        status,
        powerState: env.powerState,
        active: isActive,
        connection: isActive ? this.client.getState().connection : env.connection,
      };
    });

    out.sort((a, b) => {
      if (a.active !== b.active) return a.active ? -1 : 1;
      if (a.status !== b.status) {
        const rank = { online: 0, draining: 1, sleeping: 2, offline: 3 };
        return rank[a.status] - rank[b.status];
      }
      return a.id.localeCompare(b.id);
    });
    return out;
  }

  async switchHost(
    rawTarget: string,
    opts?: { readonly token?: string | undefined },
  ): Promise<CliHostSwitchResult> {
    const target = rawTarget.trim();
    if (!target) {
      throw new Error('Usage: /hosts <nodeId|url>');
    }
    await this.refreshFromClusterRoutes().catch(() => undefined);

    const envs = this.pool.listEnvironments();
    const lowerTarget = target.toLowerCase();
    // Preserve 'local' strictly as an alias for the bootstrap local daemon (even after nodeId promotion)
    // so a foreign daemon advertising `label: "local"` can never hijack `/hosts local`.
    let matchedEnv = lowerTarget === 'local'
      ? envs.find((e) => e.environmentId === this.initialHostId)
      : (envs.find((e) => e.environmentId === target)
        ?? envs.find((e) => e.environmentId.toLowerCase() === lowerTarget)
        ?? envs.find((e) => (e.label?.toLowerCase() ?? '') === lowerTarget)
        ?? envs.find((e) => e.routes.some((r) => sameEndpointUrl(r.url, target) || (r.httpBaseUrl ? sameEndpointUrl(r.httpBaseUrl, target) : false))));

    let directUrlTarget = false;
    let targetEnvId: string;
    let targetLabel: string;
    let targetRoutes: readonly ClientRoute[];

    if (matchedEnv) {
      if (matchedEnv.powerState === 'sleeping' || matchedEnv.powerState === 'offline') {
        throw new Error(
          `Host "${sanitizeDisplayText(matchedEnv.environmentId)}" is currently ${matchedEnv.powerState}; wake the node before switching.`,
        );
      }
      const safeRoutes = matchedEnv.routes.filter((r) => normalizeDaemonWsUrl(r.url) !== null);
      if (safeRoutes.length === 0) {
        throw new Error(`Host "${sanitizeDisplayText(matchedEnv.environmentId)}" has no valid TLS or loopback routes.`);
      }
      targetEnvId = matchedEnv.environmentId;
      targetLabel = matchedEnv.label ?? matchedEnv.environmentId;
      targetRoutes = safeRoutes;
    } else {
      if (isPlaintextRemoteDaemonUrl(target)) {
        throw new Error(
          `Refusing plaintext non-loopback daemon URL "${sanitizeDisplayText(target)}"; use wss:// or https:// for remote hosts.`,
        );
      }
      const normalized = normalizeDaemonWsUrl(target);
      if (!normalized) {
        throw new Error(
          `Unknown host "${sanitizeDisplayText(target)}". Run /hosts to list discovered cluster hosts or pass a valid wss://, https://, or loopback ws:// / http:// daemon URL.`,
        );
      }
      directUrlTarget = true;
      const directId = deriveDirectHostEnvironmentId(normalized.httpBaseUrl);
      targetEnvId = directId;
      targetLabel = directId;
      const route: ClientRoute = {
        id: targetEnvId,
        kind: inferRouteKindFromUrl(normalized.wsUrl),
        url: normalized.wsUrl,
        httpBaseUrl: normalized.httpBaseUrl,
        label: targetLabel,
        primary: true,
      };
      targetRoutes = [route];
    }

    const prevHostId = this.activeHostId;
    const prevHostLabel = this.activeHostLabel;
    const prevHostUrl = this.activeHostUrl;
    const prevHostWsUrl = this.activeHostWsUrl;
    const prevToken = this.client.getAuthToken();
    const prevRoutes = this.client.getRouteSelector().getRoutes();
    const fallbackPrevRoutes: readonly ClientRoute[] = prevRoutes.length > 0
      ? prevRoutes
      : [{
          id: prevHostId,
          kind: inferRouteKindFromUrl(prevHostWsUrl),
          url: prevHostWsUrl,
          httpBaseUrl: prevHostUrl,
          label: prevHostLabel,
          primary: true,
        }];

    // Never forward the current daemon's owner bearer token to a different host.
    // Use an explicitly configured peer token (if any) or clear the token before dialing.
    const isSameHost = targetEnvId === prevHostId
      && targetRoutes.some((r) => sameEndpointUrl(r.url, prevHostWsUrl));
    const cachedTokenEntry = this.tokenByEnv.get(targetEnvId);
    let cachedTokenUsable = false;
    let resolvedCachedToken: string | undefined;
    if (cachedTokenEntry !== undefined) {
      if (cachedTokenEntry.wsUrls.length > 0) {
        cachedTokenUsable = targetRoutes.every((r) =>
          cachedTokenEntry.wsUrls.some((u) => sameEndpointUrl(r.url, u)),
        );
        if (cachedTokenUsable) {
          resolvedCachedToken = cachedTokenEntry.token;
        } else {
          this.tokenByEnv.delete(targetEnvId);
        }
      } else {
        this.tokenByEnv.delete(targetEnvId);
      }
    }
    if (!cachedTokenUsable && targetRoutes.length > 0 && this.tokenByWsUrl.size > 0) {
      // Allow URL-bound peerTokens only if EVERY target route matches an explicitly bound URL with the same token.
      let commonToken: string | undefined;
      let allMatched = true;
      for (const route of targetRoutes) {
        let routeMatched = false;
        for (const [boundUrl, boundTok] of this.tokenByWsUrl.entries()) {
          if (sameEndpointUrl(route.url, boundUrl)) {
            if (!routeMatched) {
              routeMatched = true;
              if (commonToken === undefined) {
                commonToken = boundTok;
              } else if (commonToken !== boundTok) {
                allMatched = false;
              }
            }
          }
        }
        if (!routeMatched) {
          allMatched = false;
          break;
        }
      }
      if (allMatched && commonToken !== undefined) {
        cachedTokenUsable = true;
        resolvedCachedToken = commonToken;
      }
    }
    const targetToken: string | undefined = opts?.token !== undefined
      ? (opts.token.trim() || undefined)
      : cachedTokenUsable
        ? resolvedCachedToken
        : (isSameHost ? prevToken : undefined);

    if (!isSameHost) {
      const updated = applyClientAuthToken(this.client, targetToken);
      const effectiveAfter = this.client.getAuthToken()?.trim() || undefined;
      if (!updated || effectiveAfter !== targetToken) {
        if (updated && effectiveAfter !== prevToken) {
          applyClientAuthToken(this.client, prevToken);
        }
        throw new Error(
          `Refusing to switch to foreign host "${sanitizeDisplayText(targetEnvId)}": could not ${targetToken === undefined ? 'clear' : 'apply'} target bearer token before dialing.`,
        );
      }
    } else if (opts?.token !== undefined) {
      const updated = applyClientAuthToken(this.client, targetToken);
      const effectiveAfter = this.client.getAuthToken()?.trim() || undefined;
      if (!updated || effectiveAfter !== targetToken) {
        if (updated && effectiveAfter !== prevToken) {
          applyClientAuthToken(this.client, prevToken);
        }
        throw new Error(
          `Refusing to update bearer token for host "${sanitizeDisplayText(targetEnvId)}": could not apply target bearer token.`,
        );
      }
    }

    if (!isSameHost) {
      // Reset cursor, pending delta offsets, and cached projection state BEFORE dialing the new host
      // so `connect()` subscribes with `sinceSeq: 0` and receives a fresh full snapshot instead of
      // merging Host B's incremental deltas on top of Host A's sessions/approvals/mode.
      resetClientStateForHostSwitch(this.client);
    }
    this.client.setRoutes(targetRoutes);
    try {
      await this.client.connect();
      const snapshot = await this.client.call<ShellSnapshot>('shell.snapshot', {});
      if (!isSameHost) {
        applySnapshotToClientState(this.client, snapshot);
      }
      const primary = this.client.getActiveRoute() ?? targetRoutes[0]!;
      const nextDisplayUrl = primary.httpBaseUrl ?? primary.url;
      if (opts?.token !== undefined) {
        this.tokenByEnv.set(targetEnvId, {
          token: targetToken,
          wsUrls: targetRoutes.map((r) => r.url),
        });
      } else if (!this.tokenByEnv.has(targetEnvId) || !cachedTokenEntry?.wsUrls) {
        this.tokenByEnv.set(targetEnvId, {
          token: targetToken,
          wsUrls: targetRoutes.map((r) => r.url),
        });
      }
      if (directUrlTarget) {
        this.pool.registerEnvironment({
          environmentId: targetEnvId,
          label: targetLabel,
          routes: targetRoutes,
          powerState: 'online',
          ...(targetToken ? { token: targetToken } : { clearToken: true }),
        });
      } else {
        this.pool.setRoutes(targetEnvId, targetRoutes);
        this.pool.setPowerState(targetEnvId, 'online');
      }
      this.metaByEnv.set(targetEnvId, {
        label: targetLabel,
        url: nextDisplayUrl,
        wsUrl: primary.url,
        status: 'online',
      });
      this.activeHostId = targetEnvId;
      this.activeHostLabel = targetLabel;
      this.activeHostUrl = nextDisplayUrl;
      this.activeHostWsUrl = primary.url;

      const hostSummary = this.listHosts().find((h) => h.id === targetEnvId) ?? {
        id: targetEnvId,
        label: targetLabel,
        url: nextDisplayUrl,
        wsUrl: primary.url,
        routeTier: primary.kind,
        status: 'online',
        powerState: 'online',
        active: true,
        connection: this.client.getState().connection,
      };
      return {
        host: hostSummary,
        previousHostId: prevHostId,
        snapshot,
      };
    } catch (err) {
      // Roll back cleanly to prior host route, token, and fresh projection state so the user is never stranded or contaminated
      applyClientAuthToken(this.client, prevToken);
      if (!isSameHost) {
        resetClientStateForHostSwitch(this.client);
      }
      this.client.setRoutes(fallbackPrevRoutes);
      this.activeHostId = prevHostId;
      this.activeHostLabel = prevHostLabel;
      this.activeHostUrl = prevHostUrl;
      this.activeHostWsUrl = prevHostWsUrl;
      await this.client.connect().catch(() => {});
      if (!isSameHost) {
        const rollbackSnap = await this.client.call<ShellSnapshot>('shell.snapshot', {}).catch(() => null);
        if (rollbackSnap) {
          applySnapshotToClientState(this.client, rollbackSnap);
        }
      }
      throw new Error(
        `Failed to switch to host "${sanitizeDisplayText(target)}": ${err instanceof Error ? err.message : String(err)} (reverted to "${sanitizeDisplayText(prevHostId)}")`,
      );
    }
  }

  dispose(): void {
    this.pool.dispose();
  }
}
