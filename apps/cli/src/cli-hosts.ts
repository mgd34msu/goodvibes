import { join } from 'node:path';
import {
  DeviceRemovedError,
  GoodVibesClient,
  inferRouteKindFromUrl,
  isUnknownMethod,
  MultiEnvironmentConnectionPool,
  whyNotDone,
  type ClientAccess,
  type ClientRoute,
  type ClientRuntimeState,
  type EnvironmentMembershipNode,
  type EnvironmentPowerState,
  type RouteKind,
} from '@goodvibes/client-runtime';
import {
  connectOrFail,
  formatRouteTierBadge,
  HostNotPairedError,
  isPlaintextRemoteDaemonUrl,
  neverPaired,
  normalizeDaemonWsUrl,
  removedBy,
  sameEndpointUrl,
  whyNoConnection,
  withOwnName,
  type HostAccess,
} from '@goodvibes/client-runtime/hosts';
import { compareNames, firstChars, ownNames, type EventEnvelope, type ShellSnapshot } from '@goodvibes/contracts';
import { createHostClient, readHostAccess, type OpenHost } from './host-connection.ts';
import { deleteHostKey, readHostKey } from './host-keys.ts';
import { readPrivateJson, replacePrivateJson, whyNotReadable } from './private-state-file.ts';
import { sanitizeDisplayText } from './tui/ansi-sanitize.ts';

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
  /** Which service answered there last, until it removes this computer. */
  readonly serviceId?: string | undefined;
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
  /** Whether GoodVibes keeps the computer it runs on awake; nothing while the module for it is off. */
  readonly power?: { readonly active: boolean } | null | undefined;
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

/** Format active host chrome (`<label> · <tier> · <powerState>`) for TUI header & settings. */
export function formatHostChromeBadge(host: {
  readonly label: string;
  readonly routeTier: RouteKind;
  readonly powerState: EnvironmentPowerState;
  readonly connection?: string | undefined;
}): string {
  const safeLabel = sanitizeDisplayText(host.label).trim() || 'This computer';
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
  readonly serviceId?: string | undefined;
  readonly updatedAt?: number | undefined;
}): SavedHostProfile {
  const id = raw.id.trim();
  if (!SAFE_HOST_PROFILE_ID_RE.test(id) || id === '.' || id === '..' || id.includes('..')) {
    throw new Error(`"${sanitizeDisplayText(raw.id)}" can't be the name of a computer. Use letters, digits, dots, dashes and underscores.`);
  }
  const normalized = normalizeDaemonWsUrl(raw.url);
  if (!normalized) {
    throw new Error(
      `"${sanitizeDisplayText(raw.url)}" can't be used as an address. It begins with https:// or wss:// and has no name or password in it.`,
    );
  }
  let cleanRelayUrl: string | undefined;
  if (raw.relayUrl && raw.relayUrl.trim()) {
    const normRelay = normalizeDaemonWsUrl(raw.relayUrl);
    if (!normRelay) {
      throw new Error(
        `"${sanitizeDisplayText(raw.relayUrl)}" can't be used as the address of a relay. It begins with wss:// and has no name or password in it.`,
      );
    }
    cleanRelayUrl = normRelay.httpBaseUrl;
  }
  let cleanTokenRef: string | undefined;
  if (raw.tokenRef && raw.tokenRef.trim()) {
    const ref = raw.tokenRef.trim();
    if (!SAFE_HOST_TOKEN_REF_RE.test(ref)) {
      throw new Error(
        'The list of computers keeps no tokens. Say where the token is kept: vault:NAME or env:NAME.',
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
    ...(raw.serviceId ? { serviceId: raw.serviceId } : {}),
    updatedAt: typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) ? raw.updatedAt : Date.now(),
  };
}

function hostsIn(value: unknown): readonly unknown[] | undefined {
  const hosts = Array.isArray(value) ? value : (value as { readonly hosts?: unknown } | null)?.hosts;
  return Array.isArray(hosts) ? hosts : undefined;
}

/** What is said when the saved hosts can't be read. */
export const savedHostsProblem = (dataDir: string): string | undefined => whyNotReadable(getSavedHostsFilePath(dataDir), hostsIn);

/** Load persisted saved host profiles from `<dataDir>/hosts.json` (never loads raw plaintext secrets). */
export function loadSavedHostProfiles(dataDir: string): SavedHostProfile[] {
  const entries = readPrivateJson(getSavedHostsFilePath(dataDir), hostsIn).value ?? [];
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
        serviceId: typeof rec['serviceId'] === 'string' ? rec['serviceId'] : undefined,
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
  // Each has a name of its own, also in a list where two were saved under the same one
  const names = ownNames(out.map(({ label }) => label));
  return out.map((host, index) => ({ ...host, label: names[index]! }));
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
  replacePrivateJson(filePath, serialized, 'hosts state', hostsIn);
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

/**
 * Changes a saved host the way it stands in the list now: another window may have changed or removed it since it was read.
 * @param change gives back nothing when the host is to stay as it is
 * @returns the host as it stands in the list then. Nothing when it isn't there any more.
 */
function changeSavedHost(dataDir: string, id: string, change: (host: SavedHostProfile) => SavedHostProfile | undefined): SavedHostProfile | undefined {
  const isIt = (one: SavedHostProfile): boolean => one.id === id;
  const host = loadSavedHostProfiles(dataDir).find(isIt);
  const changed = host && change(host);
  return changed ? upsertSavedHostProfile(dataDir, { ...changed, updatedAt: Date.now() }).find(isIt) : host;
}

/**
 * Stores with a host which service has answered there. One that was called after its relay so far gets the name of its
 * computer. Nothing is stored when the host was removed from the list since it was called, or has another address by now.
 */
export function keepWhoAnswered(dataDir: string, called: SavedHostProfile, { computerName, serviceId }: Pick<ShellSnapshot, 'computerName' | 'serviceId'>): SavedHostProfile {
  let answered = called;
  try {
    return changeSavedHost(dataDir, called.id, (host) => {
      if (host.url !== called.url) return undefined;
      const own = withOwnName(host, computerName, () => loadSavedHostProfiles(dataDir));
      if (!own && serviceId === host.serviceId) return undefined;
      answered = { ...(own ?? host), serviceId };
      return answered;
    }) ?? called;
  } catch {
    // The list can't be written now. It is stored the next time.
    return answered;
  }
}

/** A host has removed this computer, and the key to it goes. It stays saved, to be paired with again, and what was typed in its chats is kept. */
export async function forgetRemovedHost(dataDir: string, id: string, token: string | undefined): Promise<void> {
  const host = loadSavedHostProfiles(dataDir).find((one) => one.id === id);
  const key = host && await readHostKey(dataDir, host).catch(() => undefined);
  // Another window may have paired with it again meanwhile.
  if (!host || !token || key?.token !== token) return;
  await deleteHostKey(dataDir, host);
  changeSavedHost(dataDir, id, ({ tokenRef, serviceId: _left, ...left }) => ({ ...left, ...(isFromVariable(host) ? { tokenRef } : {}) }));
}

/** Such a key can't be deleted here, so it stays with the host when that has removed this computer. */
const isFromVariable = ({ tokenRef }: SavedHostProfile): boolean => tokenRef?.startsWith('env:') === true;

/** A host has removed this computer. */
export interface RemovalByHost {
  /** What is said about it. */
  readonly said: string;
  /** The terminal was working on it. */
  readonly wasOpen: boolean;
  /** The terminal has asked it by itself, so that nobody else says what there is to say. */
  readonly wasAsked: boolean;
  /** There is the host the terminal began with, to go on there. */
  readonly canGoBack: boolean;
  /** Fails when the key to it can't be deleted. */
  readonly isForgotten: Promise<void>;
}

function deriveDirectHostEnvironmentId(httpBaseUrl: string): string {
  const parsed = new URL(httpBaseUrl);
  const cleanPath = parsed.pathname.replace(/\/+$/, '');
  return cleanPath ? `${parsed.host}${cleanPath}` : parsed.host;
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
  // Of a linked computer the service only knows the address
  return { powerState: entry.online === undefined && entry.awake === undefined && rawPower === undefined ? 'unknown' : 'online', status: 'online' };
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
  if (!power) return undefined;
  return power.active ? 'GoodVibes keeps its computer awake.' : 'Its computer may go to sleep.';
}

export function formatCliHostList(result: CliHostsListResult): string {
  const lines = result.hosts.map((h) => {
    const state = h.active ? h.connection : h.powerState === 'unknown' ? 'not connected' : h.status === 'draining' ? 'takes no new work' : h.status;
    return `  ${h.active ? '▸' : ' '} ${sanitizeDisplayText(h.id).padEnd(18)} ${sanitizeDisplayText(h.label).padEnd(18)} ${sanitizeDisplayText(h.url)}  (${formatRouteTierBadge(h.routeTier)}, ${sanitizeDisplayText(state)})`;
  });
  if (result.powerSummary) lines.push(result.powerSummary);
  lines.push('Go to another one with /hosts and its ID or its address.');
  return `${lines.join('\n')}\n`;
}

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
  private readonly dataDir?: string | undefined;
  private readonly isFullScreen: boolean;
  private readonly onClientSwapped?: ((nextClient: GoodVibesClient, prevClient: GoodVibesClient) => void) | undefined;
  private readonly savedProfiles = new Map<string, SavedHostProfile>();
  /** Which version of a saved host the pool knows. */
  private readonly registeredAsOf = new Map<string, number | undefined>();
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
  /** Told when a host has removed this computer. */
  onRemoved: ((removal: RemovalByHost) => void) | undefined;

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
    readonly isFullScreen?: boolean | undefined;
    readonly onClientSwapped?: ((nextClient: GoodVibesClient, prevClient: GoodVibesClient) => void) | undefined;
  }) {
    this.client = options.client;
    this.isFullScreen = options.isFullScreen ?? false;
    this.dataDir = options.dataDir;
    this.onClientSwapped = options.onClientSwapped;
    this.renewAccess = options.renewAccess;
    const normalized = normalizeDaemonWsUrl(options.initialWsUrl);
    const initialWsUrl = normalized?.wsUrl ?? options.initialWsUrl;
    const initialHttpUrl = normalized?.httpBaseUrl ?? options.initialWsUrl;
    this.activeHostId = options.initialHostId?.trim() || 'local';
    this.initialHostId = this.activeHostId;
    this.activeHostLabel = options.initialLabel?.trim() || 'This computer';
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

    this.readSavedHosts();
  }

  /** Any window may have added, changed or removed one since the last time. */
  private readSavedHosts(): void {
    if (!this.dataDir) return;
    const profiles = loadSavedHostProfiles(this.dataDir);
    for (const id of this.savedProfiles.keys()) {
      if (profiles.some((profile) => profile.id === id)) continue;
      this.savedProfiles.delete(id);
      this.registeredAsOf.delete(id);
      if (id !== this.activeHostId && id !== this.initialHostId) this.takeOut(id);
    }
    for (const profile of profiles) this.registerSavedProfileInPool(profile);
  }

  private takeOut(id: string): void {
    this.pool.removeEnvironment(id);
    this.metaByEnv.delete(id);
    this.provenanceByEnv.delete(id);
    this.tokenByEnv.delete(id);
  }

  /**
   * Takes out the computers that the service the terminal is on listed before and lists no more, because a link was ended or a
   * machine left the group. What the user saved, what is in use and what there is a key for stays.
   */
  private takeOutUnlisted(isListed: (id: string) => boolean): void {
    const isOnInitialHost = this.isOnInitialHost();
    const connected = new Set(this.pool.listEnvironments().filter(({ connection }) => connection !== 'disconnected').map(({ environmentId }) => environmentId));
    for (const [id, from] of [...this.provenanceByEnv]) {
      const wasListedHere = isOnInitialHost ? from.kind === 'bootstrap' : from.kind === 'foreign' && from.sourceHostId === this.activeHostId;
      if (!wasListedHere || isListed(id) || id === this.activeHostId || id === this.initialHostId) continue;
      if (!this.savedProfiles.has(id) && !connected.has(id) && this.tokenByEnv.get(id)?.token === undefined) this.takeOut(id);
    }
  }

  private registerSavedProfileInPool(profile: SavedHostProfile): void {
    this.savedProfiles.set(profile.id, profile);
    if (profile.id === this.activeHostId || profile.id === this.initialHostId || this.registeredAsOf.get(profile.id) === profile.updatedAt) {
      return;
    }
    const norm = normalizeDaemonWsUrl(profile.url);
    if (!norm) return;
    this.registeredAsOf.set(profile.id, profile.updatedAt);
    this.pool.registerEnvironment({
      environmentId: profile.id,
      label: profile.label,
      // The ways it is really reached over come with its key.
      routes: [{ id: profile.id, kind: profile.routeTier, url: norm.wsUrl, httpBaseUrl: norm.httpBaseUrl, label: profile.label, primary: true }],
      powerState: 'unknown',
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

    this.takeOutUnlisted((id) => grouped.has(id));
    if (membershipNodes.length > 0) {
      await this.pool.updateClusterMembership(membershipNodes, {
        pruneMissing: false,
        autoConnect: false,
      });
    }
  }

  async refreshFromClusterRoutes(): Promise<CliHostsListResult> {
    this.readSavedHosts();
    // Which other computers there are is told only where everything may be done.
    if (this.client.getState().rights) return { source: 'local-only', hosts: this.listHosts() };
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
      if (!isUnknownMethod(err)) {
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
      if (!isUnknownMethod(err)) {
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
      return compareNames(a.label, b.label) || a.id.localeCompare(b.id);
    });
    return out;
  }

  /** The hosts the user added or has worked on from here; the cluster may know more. */
  listOwnHosts(): readonly CliHostSummary[] {
    return this.listHosts().filter(({ id, active, saved }) => active || saved === true || id === this.initialHostId || this.tokenByEnv.has(id));
  }

  /** A connection of its own to a host other than the active one, which stays as it is. The caller disposes of it. */
  async connectBeside(hostId: string): Promise<GoodVibesClient> {
    const access = await this.accessOfSaved(hostId);
    const known = this.pool.listEnvironments().find(({ environmentId }) => environmentId === hostId);
    const routes = access?.routes ?? known?.routes.filter((route) => normalizeDaemonWsUrl(route.url) !== null) ?? [];
    if (routes.length === 0) throw new Error('it has no TLS or loopback address');
    const token = access ? access.token : this.knownToken(hostId, routes)?.token;
    const client = this.createBoundClient(hostId, routes, token);
    try {
      await connectOrFail(client, hostId);
      return client;
    } catch (err) {
      client.dispose();
      const why = await whyNoConnection(err, this.nameOf(hostId, known?.label, routes), { routes, token });
      if (why instanceof HostNotPairedError && why.removal) await this.forgetRemoved(why.host, token);
      throw why;
    }
  }

  /** The host the terminal is on has ended the connection, since it has removed this computer. */
  async noteRemoval(): Promise<void> {
    const { activeHostId: id } = this;
    const host = this.nameOf(id, this.activeHostLabel, []);
    await this.forgetRemoved(host, this.tokenByEnv.get(id)?.token, { wasOpen: true });
  }

  /**
   * Asks the saved hosts that aren't open, once, whether they have removed this computer. Otherwise only going there tells it.
   * @param exceptDefault the window goes to the default host by itself, and hears it then
   */
  async askSavedHosts(exceptDefault: boolean): Promise<void> {
    const { dataDir } = this;
    if (!dataDir) return;
    const hosts = loadSavedHostProfiles(dataDir).filter((host) =>
      host.tokenRef !== undefined && host.id !== this.activeHostId && !(exceptDefault && host.isDefault)
      // Its key stays when it removes this computer, and that would be told anew at every start
      && !(isFromVariable(host) && host.serviceId === undefined));
    if (hosts.length === 0) return;
    const { askIfRemoved } = await import('@goodvibes/client-runtime/device-removal-check');
    await Promise.all(hosts.map(async (host) => {
      const access = await readHostAccess(dataDir, host).catch(() => undefined);
      const token = access?.token;
      if (!access || !token || !(await askIfRemoved(access.routes, token) instanceof DeviceRemovedError)) return;
      const now = loadSavedHostProfiles(dataDir).find((one) => one.id === host.id);
      const key = now && await readHostKey(dataDir, now).catch(() => undefined);
      // Opened meanwhile, its connection says it. Another window may also have paired with it again.
      if (now && now.id !== this.activeHostId && key?.token === token) await this.forgetRemoved(now, token, { wasAsked: true });
    }));
  }

  private async forgetRemoved(
    host: Pick<SavedHostProfile, 'id' | 'label'>,
    token: string | undefined,
    { wasOpen = false, wasAsked = false }: Partial<Pick<RemovalByHost, 'wasOpen' | 'wasAsked'>> = {},
  ): Promise<void> {
    this.tokenByEnv.delete(host.id);
    const isForgotten = this.dataDir ? forgetRemovedHost(this.dataDir, host.id, token) : Promise.resolve();
    this.onRemoved?.({ said: removedBy(host), wasOpen, wasAsked, canGoBack: wasOpen && !this.isOnInitialHost(), isForgotten });
    await isForgotten.catch(() => {});
  }

  private nameOf(id: string, label: string | undefined, routes: readonly ClientRoute[]): Pick<SavedHostProfile, 'id' | 'label' | 'url'> {
    const saved = this.savedProfiles.get(id);
    return { id, label: saved?.label ?? label ?? id, url: saved?.url ?? routes[0]?.httpBaseUrl ?? '' };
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
    const client = createHostClient({
      environmentId,
      routes,
      isFullScreen: this.isFullScreen,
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

  /** The ways to a host the user saved, and what this computer signs in with there. */
  private async accessOfSaved(hostId: string): Promise<HostAccess | undefined> {
    const saved = hostId === this.initialHostId ? undefined : this.savedProfiles.get(hostId);
    if (!saved || !this.dataDir) return undefined;
    const access = await readHostAccess(this.dataDir, saved);
    if (access.routes.length === 0) throw neverPaired(saved);
    return access;
  }

  async switchHost(
    rawTarget: string,
    opts?: {
      readonly token?: string | undefined;
      /** What must have worked over there before the terminal leaves the host it is on. */
      readonly getReady?: ((client: GoodVibesClient, snapshot: ShellSnapshot) => Promise<void>) | undefined;
    },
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
    let savedAccess: HostAccess | undefined;

    if (matchedEnv) {
      savedAccess = await this.accessOfSaved(matchedEnv.environmentId);
      const safeRoutes = savedAccess?.routes ?? matchedEnv.routes.filter((r) => normalizeDaemonWsUrl(r.url) !== null);
      if (safeRoutes.length === 0) {
        throw new Error(`"${sanitizeDisplayText(matchedEnv.label ?? matchedEnv.environmentId)}" has no address that can be used from here. It needs one with https:// or wss://.`);
      }
      targetEnvId = matchedEnv.environmentId;
      targetLabel = matchedEnv.label ?? matchedEnv.environmentId;
      targetRoutes = safeRoutes;
    } else {
      if (isPlaintextRemoteDaemonUrl(target)) {
        throw new Error(
          `The way to "${sanitizeDisplayText(target)}" would not be encrypted. Use an address with https:// or wss://.`,
        );
      }
      const normalized = normalizeDaemonWsUrl(target);
      if (!normalized) {
        throw new Error(
          `No computer is saved as "${sanitizeDisplayText(target)}". /hosts lists them; an address begins with https:// or wss://.`,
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
    const known = savedAccess ?? this.knownToken(targetEnvId, targetRoutes);
    const targetToken: string | undefined = opts?.token !== undefined
      ? (opts.token.trim() || undefined)
      : known
        ? known.token
        : (isSameHost ? prevToken : undefined);

    const needsNewClient = !isSameHost || ((opts?.token !== undefined || savedAccess !== undefined) && targetToken !== prevToken);
    const nextClient = needsNewClient ? this.createBoundClient(targetEnvId, targetRoutes, targetToken) : this.client;

    let hasAnswered = false;
    try {
      await connectOrFail(nextClient, targetEnvId);
      const snapshot = await nextClient.call<ShellSnapshot>('shell.snapshot', {});
      hasAnswered = true;
      if (opts?.token !== undefined || savedAccess !== undefined || !this.tokenByEnv.has(targetEnvId)) {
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
        const saved = savedAccess && this.savedProfiles.get(targetEnvId);
        if (saved && this.dataDir) {
          const kept = keepWhoAnswered(this.dataDir, saved, snapshot);
          targetLabel = kept.label;
          if (kept !== saved) this.readSavedHosts();
        }
        this.pool.setRoutes(targetEnvId, targetRoutes);
        this.pool.setPowerState(targetEnvId, 'online');
      }
      await opts?.getReady?.(nextClient, snapshot);
      const { previous, ...switched } = this.goOnWith(targetEnvId, targetLabel, targetRoutes, nextClient, snapshot);
      if (needsNewClient) {
        try {
          previous.dispose();
        } catch {
          // ignore cleanup errors on superseded client
        }
      }
      return switched;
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
      const host = this.nameOf(targetEnvId, targetLabel, targetRoutes);
      const why = await whyNoConnection(err, host, { routes: targetRoutes, token: targetToken });
      if (why instanceof HostNotPairedError && why.removal && !isSameHost) await this.forgetRemoved(host, targetToken);
      if (why instanceof HostNotPairedError) throw why;
      // What the other computers have heard of it can be old, so it is only told when nobody answers there.
      const said = whyNotDone(`Failed to switch to “${sanitizeDisplayText(host.label)}”`, why);
      const lastHeard = hasAnswered ? undefined : matchedEnv?.powerState === 'sleeping' ? 'The last thing heard of it is that it sleeps. Wake it first.'
        : matchedEnv?.powerState === 'offline' ? 'The last thing heard of it is that it is off. Start it first.' : undefined;
      throw new Error(lastHeard ? `${said.replace(/\.?$/, '.')} ${lastHeard}` : said, { cause: err });
    }
  }

  /** From here on the terminal works with this connection. The one until now is the caller's to end. */
  private goOnWith(id: string, label: string, routes: readonly ClientRoute[], client: GoodVibesClient, snapshot: ShellSnapshot):
  CliHostSwitchResult & { readonly previous: GoodVibesClient } {
    const route = client.getActiveRoute() ?? routes[0]!;
    const url = route.httpBaseUrl ?? route.url;
    this.metaByEnv.set(id, { label, url, wsUrl: route.url, status: 'online' });
    const { client: previous, activeHostId: previousHostId } = this;
    this.client = client;
    this.activeHostId = id;
    this.activeHostLabel = label;
    this.activeHostWsUrl = route.url;
    if (client !== previous) this.onClientSwapped?.(client, previous);
    const host = this.listHosts().find((h) => h.id === id) ?? {
      id,
      label,
      url,
      wsUrl: route.url,
      routeTier: route.kind,
      status: 'online',
      powerState: 'online',
      active: true,
      connection: client.getState().connection,
    };
    return { host, previousHostId, snapshot, client, previous };
  }

  /** Goes on with a saved host that is open already. The connection until now is the caller's to end. */
  moveTo({ host, access, client, snapshot }: OpenHost): CliHostSwitchResult & { readonly previous: GoodVibesClient } {
    this.readSavedHosts();
    this.tokenByEnv.set(host.id, { token: access.token, wsUrls: access.routes.map((r) => r.url) });
    this.pool.setRoutes(host.id, access.routes);
    this.pool.setPowerState(host.id, 'online');
    return this.goOnWith(host.id, host.label, access.routes, client, snapshot);
  }

  dispose(): void {
    this.pool.dispose();
  }
}
