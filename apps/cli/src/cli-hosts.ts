import { join } from 'node:path';
import {
  GoodVibesClient,
  inferRouteKindFromUrl,
  MultiEnvironmentConnectionPool,
  type ClientAccess,
  type ClientRoute,
  type ClientRuntimeState,
  type EnvironmentMembershipNode,
  type EnvironmentPowerState,
  type RouteKind,
} from '@goodvibes/client-runtime';
import type { EventEnvelope, ShellSnapshot } from '@goodvibes/contracts';
import { readRegularPrivateFile, writePrivateJsonAtomic } from './private-state-file.ts';
import { sanitizeDisplayText } from './tui/ansi-sanitize.ts';
import { firstChars, unrefTimer } from '@goodvibes/contracts';

export const SAFE_HOST_PROFILE_ID_RE = /^[a-zA-Z0-9._-]{1,64}$/;
export const SAFE_HOST_TOKEN_REF_RE = /^(?:vault|env):[A-Za-z0-9._:-]{1,128}$/;

export interface SavedHostProfile {
  readonly id: string;
  readonly label: string;
  readonly url: string;
  readonly relayUrl?: string | undefined;
  readonly routeTier: RouteKind;
  readonly isDefault?: boolean | undefined;
  /** Vault or env reference key (`vault:...` or `env:...`) — NEVER a raw plaintext secret token. */
  readonly tokenRef?: string | undefined;
  readonly updatedAt?: number | undefined;
}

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
  readonly isDefault?: boolean | undefined;
  readonly saved?: boolean | undefined;
  readonly relayUrl?: string | undefined;
  readonly tokenRef?: string | undefined;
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
  readonly client?: GoodVibesClient | undefined;
}

export interface SwitchableClientHandle {
  readonly client: GoodVibesClient;
  readonly getCurrent: () => GoodVibesClient;
  readonly swap: (nextClient: GoodVibesClient) => void;
}

/**
 * Wraps a `GoodVibesClient` behind a transparent proxy whose backing client can be atomically
 * swapped on host switch while preserving all `subscribeState()` and `subscribeEvents()` listeners.
 */
export function createSwitchableGoodVibesClient(initialClient: GoodVibesClient): SwitchableClientHandle {
  let current: GoodVibesClient = initialClient;
  const stateListeners = new Map<(state: ClientRuntimeState) => void, () => void>();
  const eventListeners = new Map<(env: EventEnvelope) => void, () => void>();

  const subscribeStateProxy = (listener: (state: ClientRuntimeState) => void): (() => void) => {
    const existing = stateListeners.get(listener);
    if (existing) {
      try { existing(); } catch { /* ignore */ }
    }
    const unsub = current.subscribeState(listener);
    stateListeners.set(listener, unsub);
    return () => {
      const curUnsub = stateListeners.get(listener);
      stateListeners.delete(listener);
      try { curUnsub?.(); } catch { /* ignore */ }
    };
  };

  const subscribeEventsProxy = (listener: (env: EventEnvelope) => void): (() => void) => {
    const existing = eventListeners.get(listener);
    if (existing) {
      try { existing(); } catch { /* ignore */ }
    }
    const unsub = current.subscribeEvents(listener);
    eventListeners.set(listener, unsub);
    return () => {
      const curUnsub = eventListeners.get(listener);
      eventListeners.delete(listener);
      try { curUnsub?.(); } catch { /* ignore */ }
    };
  };

  const proxy = new Proxy(initialClient, {
    get(_target, prop) {
      if (prop === 'subscribeState') return subscribeStateProxy;
      if (prop === 'subscribeEvents') return subscribeEventsProxy;
      const value: unknown = Reflect.get(current, prop, current);
      if (typeof value === 'function') {
        return (value as (...args: readonly unknown[]) => unknown).bind(current);
      }
      return value;
    },
  });

  return {
    client: proxy,
    getCurrent: () => current,
    swap(nextClient: GoodVibesClient): void {
      if (nextClient === current) return;
      for (const [listener, unsub] of stateListeners.entries()) {
        try { unsub(); } catch { /* ignore */ }
        stateListeners.set(listener, nextClient.subscribeState(listener));
      }
      for (const [listener, unsub] of eventListeners.entries()) {
        try { unsub(); } catch { /* ignore */ }
        eventListeners.set(listener, nextClient.subscribeEvents(listener));
      }
      current = nextClient;
    },
  };
}

const VALID_ROUTE_KINDS = new Set<string>(['loopback', 'lan', 'tailnet', 'public', 'ssh', 'relay']);

/** Human-facing display label for a `RouteKind` tier in TUI chrome & modals. */
export function formatRouteTierBadge(tier: RouteKind): string {
  switch (tier) {
    case 'loopback':
      return 'local';
    case 'tailnet':
      return 'tailscale';
    default:
      return tier;
  }
}

/** Format active host chrome (`<label> · <tier> · <powerState>`) for TUI header & settings. */
export function formatHostChromeBadge(host: {
  readonly label: string;
  readonly routeTier: RouteKind;
  readonly powerState: EnvironmentPowerState;
  readonly connection?: string | undefined;
}): string {
  const safeLabel = sanitizeDisplayText(host.label).trim() || 'Local Daemon';
  const tier = formatRouteTierBadge(host.routeTier);
  const power =
    host.connection === 'reconnecting'
      ? 'reconnecting'
      : host.powerState === 'sleeping'
        ? 'sleeping'
        : host.powerState === 'offline' || host.connection === 'disconnected'
          ? 'offline'
          : host.powerState === 'unknown'
            ? 'unknown'
            : 'online';
  return `${safeLabel} · ${tier} · ${power}`;
}

export function getSavedHostsFilePath(dataDir: string): string {
  return join(dataDir, 'hosts.json');
}

export function validateSavedHostProfile(raw: {
  readonly id: string;
  readonly label?: string | undefined;
  readonly url: string;
  readonly relayUrl?: string | undefined;
  readonly routeTier?: string | undefined;
  readonly isDefault?: boolean | undefined;
  readonly tokenRef?: string | undefined;
  readonly updatedAt?: number | undefined;
}): SavedHostProfile {
  const id = raw.id.trim();
  if (!SAFE_HOST_PROFILE_ID_RE.test(id) || id === '.' || id === '..' || id.includes('..')) {
    throw new Error(`Invalid host profile id "${sanitizeDisplayText(raw.id)}"`);
  }
  const normalized = normalizeDaemonWsUrl(raw.url);
  if (!normalized) {
    throw new Error(
      `Invalid host profile URL "${sanitizeDisplayText(raw.url)}": use wss://, https://, or loopback ws:// / http:// without embedded credentials`,
    );
  }
  let cleanRelayUrl: string | undefined;
  if (raw.relayUrl && raw.relayUrl.trim()) {
    const normRelay = normalizeDaemonWsUrl(raw.relayUrl);
    if (!normRelay) {
      throw new Error(
        `Invalid host relay URL "${sanitizeDisplayText(raw.relayUrl)}": use wss://, https://, or loopback without embedded credentials`,
      );
    }
    cleanRelayUrl = normRelay.httpBaseUrl;
  }
  let cleanTokenRef: string | undefined;
  if (raw.tokenRef && raw.tokenRef.trim()) {
    const ref = raw.tokenRef.trim();
    if (!SAFE_HOST_TOKEN_REF_RE.test(ref)) {
      throw new Error(
        'Refusing to store raw credential in hosts.json: tokenRef must be a vault:... or env:... reference key',
      );
    }
    cleanTokenRef = ref;
  }
  const rawTier = raw.routeTier?.trim().toLowerCase();
  const mappedTier = rawTier === 'local' ? 'loopback' : rawTier === 'tailscale' ? 'tailnet' : rawTier;
  const routeTier: RouteKind = mappedTier && VALID_ROUTE_KINDS.has(mappedTier)
    ? (mappedTier as RouteKind)
    : inferRouteKindFromUrl(normalized.wsUrl);
  const label = firstChars(sanitizeDisplayText(raw.label ?? '').trim(), 80) || id;
  return {
    id,
    label,
    url: normalized.httpBaseUrl,
    ...(cleanRelayUrl ? { relayUrl: cleanRelayUrl } : {}),
    routeTier,
    ...(raw.isDefault === true ? { isDefault: true } : {}),
    ...(cleanTokenRef ? { tokenRef: cleanTokenRef } : {}),
    updatedAt: typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) ? raw.updatedAt : Date.now(),
  };
}

/** Load persisted saved host profiles from `<dataDir>/hosts.json` (never loads raw plaintext secrets). */
export function loadSavedHostProfiles(dataDir: string): SavedHostProfile[] {
  const filePath = getSavedHostsFilePath(dataDir);
  const rawText = readRegularPrivateFile(filePath);
  if (rawText === null) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return [];
  }
  const entries = Array.isArray(parsed)
    ? parsed
    : (parsed && typeof parsed === 'object' && Array.isArray((parsed as { hosts?: unknown }).hosts))
      ? (parsed as { hosts: unknown[] }).hosts
      : [];
  const out: SavedHostProfile[] = [];
  const seen = new Set<string>();
  for (const item of entries) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec['id'] !== 'string' || typeof rec['url'] !== 'string') continue;
    try {
      const validated = validateSavedHostProfile({
        id: rec['id'],
        label: typeof rec['label'] === 'string' ? rec['label'] : undefined,
        url: rec['url'],
        relayUrl: typeof rec['relayUrl'] === 'string' ? rec['relayUrl'] : undefined,
        routeTier: typeof rec['routeTier'] === 'string' ? rec['routeTier'] : undefined,
        isDefault: rec['isDefault'] === true,
        tokenRef: typeof rec['tokenRef'] === 'string' ? rec['tokenRef'] : undefined,
        updatedAt: typeof rec['updatedAt'] === 'number' ? rec['updatedAt'] : undefined,
      });
      if (!seen.has(validated.id)) {
        seen.add(validated.id);
        out.push(validated);
      }
    } catch {
      // Skip invalid or tampered entries fail-closed
    }
  }
  return out;
}

/** Atomically persist saved host profiles to `<dataDir>/hosts.json` with strict `0600` permissions. */
export function saveHostProfiles(
  dataDir: string,
  profiles: readonly SavedHostProfile[],
): SavedHostProfile[] {
  const validated: SavedHostProfile[] = [];
  const seen = new Set<string>();
  let hasDefault = false;
  for (const p of profiles) {
    const clean = validateSavedHostProfile(p);
    if (seen.has(clean.id)) continue;
    seen.add(clean.id);
    if (clean.isDefault && !hasDefault) {
      hasDefault = true;
      validated.push(clean);
    } else if (clean.isDefault) {
      const { isDefault: _drop, ...rest } = clean;
      validated.push(rest);
    } else {
      validated.push(clean);
    }
  }
  const filePath = getSavedHostsFilePath(dataDir);
  const serialized = `${JSON.stringify({ version: 1, hosts: validated }, null, 2)}\n`;
  writePrivateJsonAtomic(filePath, serialized, 'hosts state');
  return validated;
}

export function upsertSavedHostProfile(
  dataDir: string,
  profile: Omit<SavedHostProfile, 'routeTier'> & { readonly routeTier?: string | undefined },
): SavedHostProfile[] {
  const clean = validateSavedHostProfile(profile);
  const existing = loadSavedHostProfiles(dataDir);
  const next: SavedHostProfile[] = [];
  let replaced = false;
  for (const item of existing) {
    if (item.id === clean.id) {
      next.push(clean);
      replaced = true;
    } else if (clean.isDefault && item.isDefault) {
      const { isDefault: _drop, ...rest } = item;
      next.push(rest);
    } else {
      next.push(item);
    }
  }
  if (!replaced) {
    next.push(clean);
  }
  return saveHostProfiles(dataDir, next);
}

export function removeSavedHostProfile(dataDir: string, id: string): SavedHostProfile[] {
  const cleanId = id.trim();
  const existing = loadSavedHostProfiles(dataDir);
  const filtered = existing.filter((p) => p.id !== cleanId);
  return saveHostProfiles(dataDir, filtered);
}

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

export type CliHostClientFactory = (opts: {
  readonly environmentId: string;
  readonly routes: readonly ClientRoute[];
  readonly token?: string | undefined;
  readonly renewAccess?: (() => Promise<ClientAccess | null>) | undefined;
}) => GoodVibesClient;

type HostProvenance =
  | { readonly kind: 'bootstrap' }
  | { readonly kind: 'user' }
  | { readonly kind: 'foreign'; readonly sourceHostId: string };

/**
 * Shared CLI/TUI multi-host controller backed by `MultiEnvironmentConnectionPool`,
 * synced with daemon `cluster.routes` and capable of switching the live interactive
 * `GoodVibesClient` between local, cluster peer, and direct daemon URLs by creating a
 * dedicated endpoint-bound `GoodVibesClient` per host switch (preserving `boundEndpointKeys`
 * invariants and atomic rollback on failure).
 */
export class CliMultiHostController {
  private readonly pool: MultiEnvironmentConnectionPool;
  private client: GoodVibesClient;
  private readonly createClient: CliHostClientFactory;
  private readonly connectTimeoutMs: number;
  private readonly dataDir?: string | undefined;
  private readonly onClientSwapped?: ((nextClient: GoodVibesClient, prevClient: GoodVibesClient) => void) | undefined;
  private readonly savedProfiles = new Map<string, SavedHostProfile>();
  private initialHostId: string;
  private initialHostWsUrl: string;
  private readonly renewAccess: (() => Promise<ClientAccess | null>) | undefined;
  private activeHostId: string;
  private activeHostLabel: string;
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
  private readonly provenanceByEnv = new Map<string, HostProvenance>();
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
    readonly dataDir?: string | undefined;
    readonly token?: string | undefined;
    /** Address and key of the initial host as it runs now. */
    readonly renewAccess?: (() => Promise<ClientAccess | null>) | undefined;
    readonly peerTokens?: Readonly<Record<string, string | undefined>> | undefined;
    readonly initialHostId?: string | undefined;
    readonly initialLabel?: string | undefined;
    readonly connectTimeoutMs?: number | undefined;
    readonly clientFactory?: CliHostClientFactory | undefined;
    readonly onClientSwapped?: ((nextClient: GoodVibesClient, prevClient: GoodVibesClient) => void) | undefined;
  }) {
    this.client = options.client;
    this.dataDir = options.dataDir;
    this.connectTimeoutMs = options.connectTimeoutMs ?? 10_000;
    this.onClientSwapped = options.onClientSwapped;
    this.renewAccess = options.renewAccess;
    this.createClient = options.clientFactory ?? ((opts) => new GoodVibesClient({
      environmentId: opts.environmentId,
      routes: opts.routes,
      ...(opts.token ? { token: opts.token } : {}),
      ...(opts.renewAccess ? { renewAccess: opts.renewAccess } : {}),
      reconnect: true,
      compact: true,
      showsFiles: false,
    }));
    const normalized = normalizeDaemonWsUrl(options.initialWsUrl);
    const initialWsUrl = normalized?.wsUrl ?? options.initialWsUrl;
    const initialHttpUrl = normalized?.httpBaseUrl ?? options.initialWsUrl;
    this.activeHostId = options.initialHostId?.trim() || 'local';
    this.initialHostId = this.activeHostId;
    this.activeHostLabel = options.initialLabel?.trim() || 'Local Daemon';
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
    this.provenanceByEnv.set(this.activeHostId, { kind: 'bootstrap' });

    if (this.dataDir) {
      for (const profile of loadSavedHostProfiles(this.dataDir)) {
        this.registerSavedProfileInPool(profile);
      }
    }
  }

  private registerSavedProfileInPool(profile: SavedHostProfile): void {
    this.savedProfiles.set(profile.id, profile);
    if (profile.id === this.activeHostId || profile.id === this.initialHostId) {
      return;
    }
    const norm = normalizeDaemonWsUrl(profile.url);
    if (!norm) return;
    const routes: ClientRoute[] = [
      {
        id: profile.id,
        kind: profile.routeTier,
        url: norm.wsUrl,
        httpBaseUrl: norm.httpBaseUrl,
        label: profile.label,
        primary: true,
      },
    ];
    if (profile.relayUrl) {
      const normRelay = normalizeDaemonWsUrl(profile.relayUrl);
      if (normRelay) {
        routes.push({
          id: `${profile.id}:relay`,
          kind: 'relay',
          url: normRelay.wsUrl,
          httpBaseUrl: normRelay.httpBaseUrl,
          label: `${profile.label} (relay)`,
        });
      }
    }
    this.pool.registerEnvironment({
      environmentId: profile.id,
      label: profile.label,
      routes,
      powerState: 'online',
      clearToken: true,
    });
    this.metaByEnv.set(profile.id, {
      label: profile.label,
      url: norm.httpBaseUrl,
      wsUrl: norm.wsUrl,
      status: 'online',
    });
    this.provenanceByEnv.set(profile.id, { kind: 'user' });
  }

  getSavedHostProfiles(): readonly SavedHostProfile[] {
    return [...this.savedProfiles.values()];
  }

  saveHostProfile(
    profile: Omit<SavedHostProfile, 'routeTier'> & { readonly routeTier?: string | undefined },
  ): readonly SavedHostProfile[] {
    const clean = validateSavedHostProfile(profile);
    if (this.dataDir) {
      const all = upsertSavedHostProfile(this.dataDir, clean);
      this.savedProfiles.clear();
      for (const p of all) this.registerSavedProfileInPool(p);
      return all;
    }
    if (clean.isDefault) {
      for (const [k, existing] of this.savedProfiles.entries()) {
        if (existing.isDefault && k !== clean.id) {
          const { isDefault: _drop, ...rest } = existing;
          this.savedProfiles.set(k, rest);
        }
      }
    }
    this.registerSavedProfileInPool(clean);
    return this.getSavedHostProfiles();
  }

  removeHostProfile(id: string): readonly SavedHostProfile[] {
    const cleanId = id.trim();
    const updated = this.dataDir ? removeSavedHostProfile(this.dataDir, cleanId) : undefined;
    this.savedProfiles.delete(cleanId);
    if (cleanId !== this.activeHostId && cleanId !== this.initialHostId) {
      this.pool.removeEnvironment(cleanId);
      this.metaByEnv.delete(cleanId);
      this.provenanceByEnv.delete(cleanId);
    }
    if (updated) {
      this.savedProfiles.clear();
      for (const p of updated) this.savedProfiles.set(p.id, p);
      return updated;
    }
    return this.getSavedHostProfiles();
  }

  getActiveHostSummary(): CliHostSummary {
    const found = this.listHosts().find((h) => h.active);
    if (found) return found;
    const activeRoute = this.client.getActiveRoute();
    const wsUrl = activeRoute?.url ?? this.activeHostWsUrl;
    return {
      id: this.activeHostId,
      label: this.activeHostLabel,
      url: activeRoute?.httpBaseUrl ?? wsUrl,
      wsUrl,
      routeTier: activeRoute?.kind ?? inferRouteKindFromUrl(wsUrl),
      status: 'online',
      powerState: 'online',
      active: true,
      connection: this.client.getState().connection,
    };
  }

  getActiveClient(): GoodVibesClient {
    return this.client;
  }

  getPool(): MultiEnvironmentConnectionPool {
    return this.pool;
  }

  /** Returns true iff the active client is still targeting the original bootstrap daemon host. */
  isOnInitialHost(): boolean {
    return this.activeHostId === this.initialHostId && sameEndpointUrl(this.activeHostWsUrl, this.initialHostWsUrl);
  }

  /** The local service may have restarted while another host was open: it has another key then, and maybe another port. */
  private async renewInitialHost(): Promise<void> {
    const access = await this.renewAccess?.().catch(() => null);
    const known = this.tokenByEnv.get(this.initialHostId);
    if (!access || (known?.token === access.token && sameEndpointUrl(access.wsUrl, this.initialHostWsUrl))) return;
    if (!sameEndpointUrl(access.wsUrl, this.initialHostWsUrl)) {
      if (this.isOnInitialHost()) this.activeHostWsUrl = access.wsUrl;
      this.initialHostWsUrl = access.wsUrl;
      const httpBaseUrl = normalizeDaemonWsUrl(access.wsUrl)?.httpBaseUrl;
      this.pool.setRoutes(this.initialHostId, [{
        id: this.initialHostId,
        kind: inferRouteKindFromUrl(access.wsUrl),
        url: access.wsUrl,
        ...(httpBaseUrl ? { httpBaseUrl } : {}),
        primary: true,
      }]);
      this.tokenByEnv.set(this.initialHostId, { token: access.token, wsUrls: [access.wsUrl] });
      return;
    }
    this.tokenByEnv.set(this.initialHostId, { token: access.token, wsUrls: known?.wsUrls ?? [access.wsUrl] });
  }

  private async ingestClusterEntries(
    entries: readonly ClusterRouteEntry[],
    localNodeId?: string,
  ): Promise<void> {
    const onInitialHost = this.isOnInitialHost();
    const initialHostIdLower = this.initialHostId.toLowerCase();
    // Snapshot existing environment IDs & labels so foreign daemons can never overwrite
    // bootstrap/user-added peers or collide case-insensitively with any existing peer ID or label.
    const existingByLowerId = new Map<string, string>();
    const existingByLowerLabel = new Map<string, string>();
    for (const [existingId, existingMeta] of this.metaByEnv.entries()) {
      existingByLowerId.set(existingId.toLowerCase(), existingId);
      const lblLower = existingMeta.label.trim().toLowerCase();
      if (lblLower) existingByLowerLabel.set(lblLower, existingId);
    }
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
      // reserved 'local' alias, the bootstrap initialHostId, or ANY previously known
      // bootstrap/user-added/other-foreign environment (by ID or label).
      if (!onInitialHost) {
        if (lowerEnvId === 'local' || lowerEnvId === initialHostIdLower) {
          continue;
        }
        const collidingIdKey = existingByLowerId.get(lowerEnvId);
        if (collidingIdKey !== undefined) {
          const prov = this.provenanceByEnv.get(collidingIdKey);
          const sameForeignOwner = prov?.kind === 'foreign' && prov.sourceHostId === this.activeHostId && collidingIdKey === envId;
          if (!sameForeignOwner) {
            continue;
          }
        }
        const collidingLabelOwner = existingByLowerLabel.get(lowerEnvId);
        if (collidingLabelOwner !== undefined && collidingLabelOwner !== envId) {
          continue;
        }
      }
      if (onInitialHost && lowerEnvId === 'local' && initialHostIdLower !== 'local') {
        continue;
      }
      const route = buildClientRouteFromClusterEntry(entry);
      if (!route) continue;
      const { powerState, status } = resolvePowerAndStatus(entry);
      const rawLabel = entry.label?.trim() || envId;
      const rawLabelLower = rawLabel.toLowerCase();
      const isInitialEntry = lowerEnvId === initialHostIdLower
        || (onInitialHost && Boolean(localNodeId?.trim()) && lowerEnvId === localNodeId!.trim().toLowerCase());
      // Never allow a non-local/foreign entry to spoof 'local', initialHostId, or any existing peer's ID/label via label.
      let label = rawLabel;
      if (!isInitialEntry && (rawLabelLower === 'local' || rawLabelLower === initialHostIdLower)) {
        label = envId;
      } else if (!onInitialHost) {
        const labelHitsId = existingByLowerId.get(rawLabelLower);
        const labelHitsLabel = existingByLowerLabel.get(rawLabelLower);
        if (
          (labelHitsId !== undefined && labelHitsId !== envId)
          || (labelHitsLabel !== undefined && labelHitsLabel !== envId)
        ) {
          label = envId;
        }
      }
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
        this.provenanceByEnv.delete('local');
        if (localMeta) {
          this.metaByEnv.set(cleanLocalNodeId, localMeta);
        }
        this.provenanceByEnv.set(cleanLocalNodeId, { kind: 'bootstrap' });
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
      // Double-check provenance protection before mutating metaByEnv/pool
      const existingProv = this.provenanceByEnv.get(envId);
      if (!onInitialHost && existingProv && (existingProv.kind !== 'foreign' || existingProv.sourceHostId !== this.activeHostId)) {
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
      if (onInitialHost) {
        this.provenanceByEnv.set(envId, { kind: 'bootstrap' });
      } else if (!existingProv) {
        this.provenanceByEnv.set(envId, { kind: 'foreign', sourceHostId: this.activeHostId });
      }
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
      const saved = this.savedProfiles.get(env.environmentId);
      return {
        id: env.environmentId,
        label: env.label ?? saved?.label ?? meta?.label ?? env.environmentId,
        url: displayUrl,
        wsUrl,
        routeTier: primaryRoute?.kind ?? saved?.routeTier ?? inferRouteKindFromUrl(wsUrl),
        status,
        powerState: env.powerState,
        active: isActive,
        connection: isActive ? this.client.getState().connection : env.connection,
        ...(saved ? { saved: true } : {}),
        ...(saved?.isDefault ? { isDefault: true } : {}),
        ...(saved?.relayUrl ? { relayUrl: saved.relayUrl } : {}),
        ...(saved?.tokenRef ? { tokenRef: saved.tokenRef } : {}),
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

  /** The hosts the user added or has worked on from here; the cluster may know more. */
  listOwnHosts(): readonly CliHostSummary[] {
    return this.listHosts().filter(({ id, active, saved }) => active || saved === true || id === this.initialHostId || this.tokenByEnv.has(id));
  }

  /** A connection of its own to a host other than the active one, which stays as it is. The caller disposes of it. */
  async connectBeside(hostId: string): Promise<GoodVibesClient> {
    const routes = this.pool.listEnvironments().find(({ environmentId }) => environmentId === hostId)
      ?.routes.filter((route) => normalizeDaemonWsUrl(route.url) !== null) ?? [];
    if (routes.length === 0) throw new Error('it has no TLS or loopback address');
    const client = this.createBoundClient(hostId, routes, this.knownToken(hostId, routes)?.token);
    try {
      await this.connectWithFailFast(client);
      return client;
    } catch (err) {
      client.dispose();
      throw err;
    }
  }

  /** The token given for a host, as long as it was given for every one of these routes. */
  private knownToken(environmentId: string, routes: readonly ClientRoute[]): { readonly token: string | undefined } | undefined {
    const cachedTokenEntry = this.tokenByEnv.get(environmentId);
    if (cachedTokenEntry !== undefined) {
      if (cachedTokenEntry.wsUrls.length > 0 && routes.every((r) => cachedTokenEntry.wsUrls.some((u) => sameEndpointUrl(r.url, u)))) {
        return { token: cachedTokenEntry.token };
      }
      this.tokenByEnv.delete(environmentId);
    }
    if (routes.length > 0 && this.tokenByWsUrl.size > 0) {
      // Allow URL-bound peerTokens only if EVERY target route matches an explicitly bound URL with the same token.
      let commonToken: string | undefined;
      let allMatched = true;
      for (const route of routes) {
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
      if (allMatched && commonToken !== undefined) return { token: commonToken };
    }
    return undefined;
  }

  private createBoundClient(environmentId: string, routes: readonly ClientRoute[], token: string | undefined): GoodVibesClient {
    const client = this.createClient({
      environmentId,
      routes,
      ...(token !== undefined ? { token } : {}),
      ...(environmentId === this.initialHostId && this.renewAccess ? { renewAccess: this.renewAccess } : {}),
    });
    const effectiveToken = client.getAuthToken()?.trim() || undefined;
    if (effectiveToken !== token) {
      try { client.dispose(); } catch { /* ignore */ }
      throw new Error(
        `Refusing to switch to host "${sanitizeDisplayText(environmentId)}": dedicated client did not ${token === undefined ? 'clear' : 'apply'} target bearer token before dialing.`,
      );
    }
    return client;
  }

  private async connectWithFailFast(targetClient: GoodVibesClient): Promise<void> {
    let unsubDial: (() => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await new Promise<void>((resolveDial, rejectDial) => {
        let settled = false;
        const settleOk = (): void => {
          if (settled) return;
          settled = true;
          resolveDial();
        };
        const settleErr = (err: Error): void => {
          if (settled) return;
          settled = true;
          rejectDial(err);
        };
        unsubDial = targetClient.subscribeState((st) => {
          if (st.connection === 'reconnecting' || (st.connection === 'disconnected' && st.lastError)) {
            settleErr(new Error(st.lastError || 'Host connection failed'));
          }
        });
        timer = setTimeout(() => {
          settleErr(new Error(`Timed out connecting to host after ${this.connectTimeoutMs}ms`));
        }, this.connectTimeoutMs);
        unrefTimer(timer);
        void targetClient.connect().then(settleOk, (e: unknown) => {
          settleErr(e instanceof Error ? e : new Error(String(e)));
        });
      });
    } finally {
      unsubDial?.();
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  async switchHost(
    rawTarget: string,
    opts?: { readonly token?: string | undefined },
  ): Promise<CliHostSwitchResult> {
    const target = rawTarget.trim();
    if (!target) {
      throw new Error('Usage: /hosts <nodeId|url>');
    }
    await this.renewInitialHost();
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
    const prevHostWsUrl = this.activeHostWsUrl;
    const prevToken = this.client.getAuthToken();

    // Never forward the current daemon's owner bearer token to a different host.
    // Use an explicitly configured peer token (if any) or omit the token before dialing.
    const isSameHost = targetEnvId === prevHostId
      && targetRoutes.some((r) => sameEndpointUrl(r.url, prevHostWsUrl));
    const known = this.knownToken(targetEnvId, targetRoutes);
    const targetToken: string | undefined = opts?.token !== undefined
      ? (opts.token.trim() || undefined)
      : known
        ? known.token
        : (isSameHost ? prevToken : undefined);

    const needsNewClient = !isSameHost || (opts?.token !== undefined && targetToken !== prevToken);
    const nextClient = needsNewClient ? this.createBoundClient(targetEnvId, targetRoutes, targetToken) : this.client;

    try {
      await this.connectWithFailFast(nextClient);
      const snapshot = await nextClient.call<ShellSnapshot>('shell.snapshot', {});
      const primary = nextClient.getActiveRoute() ?? targetRoutes[0]!;
      const nextDisplayUrl = primary.httpBaseUrl ?? primary.url;
      if (opts?.token !== undefined) {
        this.tokenByEnv.set(targetEnvId, {
          token: targetToken,
          wsUrls: targetRoutes.map((r) => r.url),
        });
      } else if (!this.tokenByEnv.has(targetEnvId)) {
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
        if (!this.provenanceByEnv.has(targetEnvId)) {
          this.provenanceByEnv.set(targetEnvId, { kind: 'user' });
        }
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
      const prevClient = this.client;
      this.client = nextClient;
      this.activeHostId = targetEnvId;
      this.activeHostLabel = targetLabel;
      this.activeHostWsUrl = primary.url;
      if (needsNewClient) {
        this.onClientSwapped?.(nextClient, prevClient);
        try {
          prevClient.dispose();
        } catch {
          // ignore cleanup errors on superseded client
        }
      }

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
        client: nextClient,
      };
    } catch (err) {
      // Dedicated target client failed before swap: dispose it and leave the existing host client
      // completely untouched (preserving its boundEndpointKeys, auth token, cursor, and state).
      if (needsNewClient && nextClient !== this.client) {
        try {
          nextClient.dispose();
        } catch {
          // ignore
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
