import { GoodVibesClient } from './client.ts';
import type { NotConnectedError } from './not-reached.ts';
import type { ConnectionState } from './state-reducer.ts';
import type {
  ActiveClientTransport,
  ClientAccess,
  GoodVibesClientOptions,
  GoodVibesResumeOptions,
} from './ws-framing.ts';
import type { ClientRelayOptions } from './relay-client.ts';
import {
  MultiRouteSelector,
  computeRouteEndpointIdentityKeys,
  dedupeClientRoutes,
  type ClientRoute,
} from './routes.ts';

/**
 * Multi-Environment Connection Pool for managing live GoodVibes daemon clients
 * across N named environments / cluster nodes simultaneously.
 *
 * Dynamically updates 6-tier route tables from cluster membership and power-state
 * snapshots, skipping sleeping/offline laptops during connect and wake/resume cycles.
 */

export type EnvironmentPowerState = 'online' | 'sleeping' | 'offline' | 'unknown';

export interface EnvironmentMembershipNode {
  readonly environmentId: string;
  readonly label?: string | undefined;
  readonly routes: readonly ClientRoute[];
  readonly powerState?: EnvironmentPowerState | undefined;
  readonly token?: string | undefined;
  readonly clearToken?: boolean | undefined;
  readonly relay?: ClientRelayOptions | undefined;
  readonly clearRelay?: boolean | undefined;
  readonly metadata?: Readonly<Record<string, unknown>> | undefined;
}

export interface EnvironmentPoolRecord {
  readonly environmentId: string;
  readonly label?: string | undefined;
  readonly powerState: EnvironmentPowerState;
  readonly routes: readonly ClientRoute[];
  readonly connection: ConnectionState;
  readonly activeRoute: ClientRoute | null;
  readonly activeTransport: ActiveClientTransport | null;
  readonly connected: boolean;
  readonly lastError?: NotConnectedError | undefined;
  /** Which service answered. */
  readonly serviceId?: string | undefined;
  /** And what its computer is called. */
  readonly computerName?: string | undefined;
  /** That service has removed this device. */
  readonly isRemoved?: true | undefined;
}

export interface EnvironmentOperationOutcome {
  readonly ok: boolean;
  readonly skipped?: boolean | undefined;
  readonly route?: ClientRoute | null | undefined;
  readonly error?: string | undefined;
}

export interface UpdateClusterMembershipOptions {
  readonly pruneMissing?: boolean | undefined;
  readonly autoConnect?: boolean | undefined;
}

export interface MultiEnvironmentConnectionPoolOptions {
  readonly defaultClientOptions?: Omit<
    GoodVibesClientOptions,
    'environmentId' | 'routes' | 'routeSelector' | 'wsUrl' | 'httpBaseUrl'
  > | undefined;
  readonly routeSelector?: MultiRouteSelector | undefined;
  readonly clientFactory?: ((options: GoodVibesClientOptions) => GoodVibesClient) | undefined;
  readonly skipPowerStates?: readonly EnvironmentPowerState[] | undefined;
}

interface PoolEntry {
  readonly environmentId: string;
  label?: string | undefined;
  powerState: EnvironmentPowerState;
  routes: readonly ClientRoute[];
  /** Canonical endpoint identity keys from the last non-empty route set bound to this entry's credentials. */
  lastBoundEndpoints?: readonly string[] | undefined;
  token?: string | undefined;
  tokenCleared?: boolean | undefined;
  relay?: ClientRelayOptions | undefined;
  relayCleared?: boolean | undefined;
  metadata?: Readonly<Record<string, unknown>> | undefined;
  hasConnectedOrAttempted: boolean;
  suspendedForPower: boolean;
  client: GoodVibesClient;
  unsubState: () => void;
}

function disposePoolClient(client: GoodVibesClient): void {
  if (typeof client.dispose === 'function') {
    client.dispose();
  } else {
    client.disconnect();
  }
}

function arePubKeysEqual(a: Uint8Array | string | undefined, b: Uint8Array | string | undefined): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined) return false;
  if (typeof a === 'string' && typeof b === 'string') return a === b;
  if (a instanceof Uint8Array && b instanceof Uint8Array) {
    if (a.byteLength !== b.byteLength) return false;
    for (let i = 0; i < a.byteLength; i += 1) {
      if (a[i] !== b[i]) return false;
    }
    return true;
  }
  return false;
}

function areRelayOptionsEquivalent(
  a: ClientRelayOptions | undefined,
  b: ClientRelayOptions | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.relayUrl === b.relayUrl
    && a.rendezvousId === b.rendezvousId
    && arePubKeysEqual(a.daemonStaticPub, b.daemonStaticPub)
    && a.relayCode === b.relayCode
    && a.cipherSuite === b.cipherSuite
    && a.keyAgreement === b.keyAgreement
    && a.handshakeTimeoutMs === b.handshakeTimeoutMs
    && a.maxBufferedStreamBytes === b.maxBufferedStreamBytes
    && a.socketFactory === b.socketFactory
    && a.dialer === b.dialer;
}

function areRouteListsEquivalent(a: readonly ClientRoute[], b: readonly ClientRoute[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const ra = a[i];
    const rb = b[i];
    if (!ra || !rb) return false;
    if (ra.kind !== rb.kind || ra.url !== rb.url || ra.httpBaseUrl !== rb.httpBaseUrl) return false;
    const ar = ra.relay;
    const br = rb.relay;
    if (ar !== br) {
      if (!ar || !br) return false;
      if (
        ar.rendezvousId !== br.rendezvousId
        || ar.relayCode !== br.relayCode
        || ar.cipherSuite !== br.cipherSuite
        || ar.keyAgreement !== br.keyAgreement
        || !arePubKeysEqual(ar.daemonStaticPub, br.daemonStaticPub)
      ) {
        return false;
      }
    }
  }
  return true;
}

/**
 * Returns true ONLY when every incoming route resolves to a valid endpoint identity key AND
 * already belongs to `boundEndpoints`. Prevents single-step route-overlap token exfiltration
 * (`[host-a] -> [host-a, attacker]`) and two-step route-stepping (`-> [attacker]`).
 */
function areAllEndpointsBound(
  boundEndpoints: readonly string[],
  nextEndpoints: readonly string[],
  expectedRouteCount: number,
): boolean {
  if (expectedRouteCount === 0 || boundEndpoints.length === 0 || nextEndpoints.length !== expectedRouteCount) {
    return false;
  }
  const boundSet = new Set(boundEndpoints);
  for (const key of nextEndpoints) {
    if (!boundSet.has(key)) return false;
  }
  return true;
}

function areAllRoutesBoundToPrev(
  prevRoutes: readonly ClientRoute[],
  nextRoutes: readonly ClientRoute[],
  relayPrev?: ClientRelayOptions | undefined,
  relayNext?: ClientRelayOptions | undefined,
): boolean {
  if (prevRoutes.length === 0 || nextRoutes.length === 0) return false;
  return areAllEndpointsBound(
    computeRouteEndpointIdentityKeys(prevRoutes, relayPrev),
    computeRouteEndpointIdentityKeys(nextRoutes, relayNext),
    nextRoutes.length,
  );
}

const DEFAULT_SKIP_POWER_STATES: readonly EnvironmentPowerState[] = ['sleeping', 'offline'];

export class MultiEnvironmentConnectionPool {
  private readonly entries = new Map<string, PoolEntry>();
  private readonly listeners = new Set<(records: readonly EnvironmentPoolRecord[]) => void>();
  private readonly routeSelector: MultiRouteSelector;
  private readonly skipPowerStates: ReadonlySet<EnvironmentPowerState>;
  private disposed = false;

  private readonly options: MultiEnvironmentConnectionPoolOptions;

  constructor(options?: MultiEnvironmentConnectionPoolOptions) {
    this.options = options ?? {};
    this.routeSelector = this.options.routeSelector ?? new MultiRouteSelector();
    this.skipPowerStates = new Set(this.options.skipPowerStates ?? DEFAULT_SKIP_POWER_STATES);
  }

  getRouteSelector(): MultiRouteSelector {
    return this.routeSelector;
  }

  get isDisposed(): boolean {
    return this.disposed;
  }

  private assertNotDisposed(): void {
    if (this.disposed) {
      throw new Error('MultiEnvironmentConnectionPool is disposed');
    }
  }

  private isSkippedPowerState(state: EnvironmentPowerState): boolean {
    return this.skipPowerStates.has(state);
  }

  private emitSnapshot(): void {
    if (this.listeners.size === 0) return;
    const snap = this.listEnvironments();
    for (const fn of [...this.listeners]) {
      try {
        fn(snap);
      } catch {
        // Isolate observer errors
      }
    }
  }

  subscribe(listener: (environments: readonly EnvironmentPoolRecord[]) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private createClientForEntry(node: EnvironmentMembershipNode): GoodVibesClient {
    const base = this.options.defaultClientOptions ?? {};
    const hasExplicitToken = Object.prototype.hasOwnProperty.call(node, 'token') || node.clearToken === true;
    const mergedToken = node.clearToken ? undefined : (hasExplicitToken ? node.token : base.token);
    const hasExplicitRelay = Object.prototype.hasOwnProperty.call(node, 'relay') || node.clearRelay === true;
    const mergedRelay = node.clearRelay ? undefined : (hasExplicitRelay ? node.relay : base.relay);
    const dedupedRoutes = dedupeClientRoutes(node.routes);
    const factory = this.options.clientFactory ?? ((opts: GoodVibesClientOptions) => new GoodVibesClient(opts));
    const { token: _baseToken, relay: _baseRelay, ...restBase } = base;
    return factory({
      ...restBase,
      environmentId: node.environmentId,
      routeSelector: this.routeSelector,
      routes: dedupedRoutes,
      ...(mergedToken !== undefined ? { token: mergedToken } : {}),
      ...(mergedRelay !== undefined ? { relay: mergedRelay } : {}),
    });
  }

  registerEnvironment(node: EnvironmentMembershipNode): GoodVibesClient {
    this.assertNotDisposed();
    const envId = node.environmentId.trim();
    if (!envId) {
      throw new Error('Environment ID cannot be empty');
    }
    const powerState: EnvironmentPowerState = node.powerState ?? 'online';
    const dedupedRoutes = dedupeClientRoutes(node.routes);

    const existing = this.entries.get(envId);
    if (existing) {
      const prevRoutes = existing.routes;
      const prevLabel = existing.label;
      const prevPowerState = existing.powerState;
      existing.label = node.label ?? existing.label;
      existing.routes = [...dedupedRoutes];
      existing.metadata = node.metadata ?? existing.metadata;

      const base = this.options.defaultClientOptions ?? {};
      const hasExplicitToken = Object.prototype.hasOwnProperty.call(node, 'token') || node.clearToken === true;
      const hasExplicitRelay = Object.prototype.hasOwnProperty.call(node, 'relay') || node.clearRelay === true;
      const prevEffectiveToken = existing.tokenCleared ? undefined : (existing.token ?? base.token);
      const prevEffectiveRelay = existing.relayCleared ? undefined : (existing.relay ?? base.relay);
      const candidateRelayForMatch = node.clearRelay
        ? undefined
        : hasExplicitRelay
          ? node.relay
          : prevEffectiveRelay;
      const nextEndpointsForMatch = computeRouteEndpointIdentityKeys(dedupedRoutes, candidateRelayForMatch);
      const prevBoundEndpoints = existing.lastBoundEndpoints;
      const targetSwitched =
        dedupedRoutes.length > 0
        && (
          prevBoundEndpoints !== undefined
            ? !areAllEndpointsBound(prevBoundEndpoints, nextEndpointsForMatch, dedupedRoutes.length)
            : prevRoutes.length > 0 && !areAllRoutesBoundToPrev(prevRoutes, dedupedRoutes, prevEffectiveRelay, candidateRelayForMatch)
        );
      // Fail closed against cross-host bearer token leaks: when ANY new route target is not already
      // bound to existing credentials (and no explicit token is supplied for the new route set),
      // clear token & relay rather than carrying over existing or base credentials.
      const nextToken = node.clearToken
        ? undefined
        : hasExplicitToken
          ? node.token
          : targetSwitched
            ? undefined
            : existing.token;
      const nextTokenCleared = node.clearToken === true
        ? true
        : hasExplicitToken
          ? node.token === undefined
          : targetSwitched
            ? true
            : Boolean(existing.tokenCleared);
      const nextRelay = node.clearRelay
        ? undefined
        : hasExplicitRelay
          ? node.relay
          : targetSwitched
            ? undefined
            : existing.relay;
      const nextRelayCleared = node.clearRelay === true
        ? true
        : hasExplicitRelay
          ? node.relay === undefined
          : targetSwitched
            ? true
            : Boolean(existing.relayCleared);

      const nextEffectiveToken = nextTokenCleared ? undefined : (nextToken ?? base.token);
      const nextEffectiveRelay = nextRelayCleared ? undefined : (nextRelay ?? base.relay);

      if (dedupedRoutes.length > 0) {
        // Only establish or replace `lastBoundEndpoints` when credentials were explicitly supplied,
        // when targetSwitched reset credentials, or when no endpoints were previously bound.
        if (
          existing.lastBoundEndpoints === undefined
          || hasExplicitToken
          || hasExplicitRelay
          || targetSwitched
        ) {
          existing.lastBoundEndpoints = computeRouteEndpointIdentityKeys(dedupedRoutes, nextEffectiveRelay);
        }
      } else if (nextEffectiveToken === undefined && nextEffectiveRelay === undefined) {
        existing.lastBoundEndpoints = undefined;
      }

      const authChanged = nextToken !== existing.token
        || nextTokenCleared !== Boolean(existing.tokenCleared)
        || nextEffectiveToken !== prevEffectiveToken
        || !areRelayOptionsEquivalent(nextRelay, existing.relay)
        || nextRelayCleared !== Boolean(existing.relayCleared)
        || !areRelayOptionsEquivalent(nextEffectiveRelay, prevEffectiveRelay);
      const labelChanged = existing.label !== prevLabel;
      const routesChanged = !areRouteListsEquivalent(prevRoutes, dedupedRoutes);
      if (authChanged || targetSwitched) {
        existing.token = nextToken;
        existing.tokenCleared = nextTokenCleared;
        existing.relay = nextRelay;
        existing.relayCleared = nextRelayCleared;
        existing.hasConnectedOrAttempted = false;
        existing.suspendedForPower = false;
        // Permanently seal & detach the stale client BEFORE mutating the shared routeSelector
        // so external references or state listeners on the old client can NEVER dial the new host
        // with the previous credentials.
        existing.unsubState();
        disposePoolClient(existing.client);
        this.routeSelector.setRoutes(dedupedRoutes, envId);
        const nextClient = this.createClientForEntry({
          environmentId: envId,
          routes: existing.routes,
          ...(existing.label !== undefined ? { label: existing.label } : {}),
          ...(existing.token !== undefined
            ? { token: existing.token }
            : existing.tokenCleared
              ? { clearToken: true }
              : {}),
          ...(existing.relay !== undefined
            ? { relay: existing.relay }
            : existing.relayCleared
              ? { clearRelay: true }
              : {}),
        });
        existing.client = nextClient;
        existing.unsubState = nextClient.subscribeState((st) => {
          if (st.connection !== 'disconnected') {
            existing.hasConnectedOrAttempted = true;
          }
          this.emitSnapshot();
        });
      } else {
        this.routeSelector.setRoutes(dedupedRoutes, envId);
        existing.client.setRoutes(dedupedRoutes);
      }
      this.setPowerState(envId, powerState);
      if (prevPowerState === powerState && (authChanged || targetSwitched || labelChanged || routesChanged)) {
        this.emitSnapshot();
      }
      return existing.client;
    }

    this.routeSelector.setRoutes(dedupedRoutes, envId);
    const hasInitialExplicitToken = Object.prototype.hasOwnProperty.call(node, 'token') || node.clearToken === true;
    const initialTokenCleared = node.clearToken === true || (hasInitialExplicitToken && node.token === undefined);
    const hasInitialExplicitRelay = Object.prototype.hasOwnProperty.call(node, 'relay') || node.clearRelay === true;
    const initialRelayCleared = node.clearRelay === true || (hasInitialExplicitRelay && node.relay === undefined);
    const initialEffectiveRelay = initialRelayCleared
      ? undefined
      : (hasInitialExplicitRelay ? node.relay : this.options.defaultClientOptions?.relay);
    const initialBoundEndpoints = dedupedRoutes.length > 0
      ? computeRouteEndpointIdentityKeys(dedupedRoutes, initialEffectiveRelay)
      : undefined;

    const client = this.createClientForEntry({ ...node, environmentId: envId, routes: dedupedRoutes });
    const entry: PoolEntry = {
      environmentId: envId,
      ...(node.label !== undefined ? { label: node.label } : {}),
      powerState,
      routes: [...dedupedRoutes],
      ...(initialBoundEndpoints !== undefined ? { lastBoundEndpoints: initialBoundEndpoints } : {}),
      ...(node.clearToken ? {} : node.token !== undefined ? { token: node.token } : {}),
      ...(initialTokenCleared ? { tokenCleared: true } : {}),
      ...(node.clearRelay ? {} : node.relay !== undefined ? { relay: node.relay } : {}),
      ...(initialRelayCleared ? { relayCleared: true } : {}),
      ...(node.metadata !== undefined ? { metadata: node.metadata } : {}),
      hasConnectedOrAttempted: false,
      suspendedForPower: false,
      client,
      unsubState: () => {},
    };
    entry.unsubState = client.subscribeState((st) => {
      if (st.connection !== 'disconnected') {
        entry.hasConnectedOrAttempted = true;
      }
      this.emitSnapshot();
    });
    this.entries.set(envId, entry);
    this.emitSnapshot();
    return client;
  }

  /** Goes on with an environment whose service has another key or address now. Its client stays, with all it holds. */
  async goOnWith(envId: string, access: ClientAccess): Promise<void> {
    this.assertNotDisposed();
    const entry = this.entries.get(envId);
    if (!entry) return;
    entry.token = access.token || undefined;
    entry.tokenCleared = !access.token;
    entry.hasConnectedOrAttempted = true;
    entry.suspendedForPower = false;
    const connecting = entry.client.goOnWith(access);
    entry.routes = [...this.routeSelector.getRoutes(envId)];
    entry.lastBoundEndpoints = computeRouteEndpointIdentityKeys(entry.routes, entry.relay);
    this.emitSnapshot();
    await connecting;
  }

  removeEnvironment(envId: string): boolean {
    const existing = this.entries.get(envId);
    if (!existing) return false;
    existing.unsubState();
    disposePoolClient(existing.client);
    this.entries.delete(envId);
    this.routeSelector.removeEnvironment(envId);
    this.emitSnapshot();
    return true;
  }

  getClient(envId: string): GoodVibesClient | null {
    return this.entries.get(envId)?.client ?? null;
  }

  /** The key a connection was opened with, also when its client has given it up since. */
  getToken(envId: string): string | undefined {
    return this.entries.get(envId)?.token;
  }

  listEnvironments(): readonly EnvironmentPoolRecord[] {
    const out: EnvironmentPoolRecord[] = [];
    for (const entry of this.entries.values()) {
      const st = entry.client.getState();
      out.push({
        environmentId: entry.environmentId,
        ...(entry.label !== undefined ? { label: entry.label } : {}),
        powerState: entry.powerState,
        routes: [...this.routeSelector.getRoutes(entry.environmentId)],
        connection: st.connection,
        activeRoute: entry.client.getActiveRoute(),
        activeTransport: st.connection === 'disconnected' ? null : entry.client.getActiveTransport(),
        connected: st.connection === 'connected',
        ...(st.lastError !== undefined ? { lastError: st.lastError } : {}),
        ...(st.serviceId !== undefined ? { serviceId: st.serviceId } : {}),
        ...(st.computerName !== undefined ? { computerName: st.computerName } : {}),
        ...(st.isRemoved ? { isRemoved: st.isRemoved } : {}),
      });
    }
    return out;
  }

  setRoutes(envId: string, routes: readonly ClientRoute[]): void {
    this.assertNotDisposed();
    const deduped = dedupeClientRoutes(routes);
    const entry = this.entries.get(envId);
    if (entry) {
      const effectiveRelay = entry.relayCleared
        ? undefined
        : (entry.relay ?? this.options.defaultClientOptions?.relay);
      const nextEndpoints = computeRouteEndpointIdentityKeys(deduped, effectiveRelay);
      const targetSwitched =
        deduped.length > 0
        && (
          entry.lastBoundEndpoints !== undefined
            ? !areAllEndpointsBound(entry.lastBoundEndpoints, nextEndpoints, deduped.length)
            : entry.routes.length > 0 && !areAllRoutesBoundToPrev(entry.routes, deduped, effectiveRelay, effectiveRelay)
        );
      if (targetSwitched) {
        this.registerEnvironment({
          environmentId: envId,
          routes: deduped,
          powerState: entry.powerState,
        });
        return;
      }
      this.routeSelector.setRoutes(deduped, envId);
      entry.routes = [...deduped];
      if (deduped.length > 0 && entry.lastBoundEndpoints === undefined) {
        entry.lastBoundEndpoints = nextEndpoints;
      }
      entry.client.setRoutes(deduped);
      this.emitSnapshot();
    } else {
      this.registerEnvironment({ environmentId: envId, routes: deduped });
    }
  }

  setPowerState(envId: string, powerState: EnvironmentPowerState): void {
    const entry = this.entries.get(envId);
    if (!entry) return;
    const prev = entry.powerState;
    entry.powerState = powerState;
    if (this.isSkippedPowerState(powerState)) {
      if (entry.client.getState().connection !== 'disconnected') {
        entry.suspendedForPower = true;
        entry.client.disconnect();
      } else if (entry.hasConnectedOrAttempted && !entry.client.isClosed) {
        entry.suspendedForPower = true;
      }
    }
    if (prev !== powerState) {
      this.emitSnapshot();
    }
  }

  async updateClusterMembership(
    nodes: readonly EnvironmentMembershipNode[],
    opts?: UpdateClusterMembershipOptions,
  ): Promise<void> {
    this.assertNotDisposed();
    const seen = new Set<string>();
    const toConnect: string[] = [];

    for (const node of nodes) {
      const envId = node.environmentId.trim();
      if (!envId) continue;
      seen.add(envId);
      const prevEntry = this.entries.get(envId);
      const wasSkipped = prevEntry ? this.isSkippedPowerState(prevEntry.powerState) : true;
      this.registerEnvironment({ ...node, environmentId: envId });
      const effectivePower = node.powerState ?? 'online';
      if (
        opts?.autoConnect
        && !this.isSkippedPowerState(effectivePower)
        && node.routes.length > 0
        && (wasSkipped || this.entries.get(envId)?.client.getState().connection === 'disconnected')
      ) {
        toConnect.push(envId);
      }
    }

    if (opts?.pruneMissing) {
      for (const envId of [...this.entries.keys()]) {
        if (!seen.has(envId)) {
          this.removeEnvironment(envId);
        }
      }
    }

    if (toConnect.length > 0) {
      await Promise.allSettled(toConnect.map((envId) => this.connectEnvironment(envId)));
    }
  }

  async connectEnvironment(envId: string): Promise<EnvironmentOperationOutcome> {
    this.assertNotDisposed();
    const entry = this.entries.get(envId);
    if (!entry) {
      return { ok: false, error: `Unknown environment "${envId}"` };
    }
    if (this.isSkippedPowerState(entry.powerState)) {
      return { ok: false, skipped: true };
    }
    if (this.routeSelector.getRoutes(envId).length === 0) {
      return { ok: false, skipped: true, error: `No routes configured for environment "${envId}"` };
    }
    try {
      entry.hasConnectedOrAttempted = true;
      entry.suspendedForPower = false;
      await entry.client.connect();
      return { ok: true, route: entry.client.getActiveRoute() };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async connectAll(): Promise<Readonly<Record<string, EnvironmentOperationOutcome>>> {
    this.assertNotDisposed();
    const results: Record<string, EnvironmentOperationOutcome> = {};
    const tasks: Promise<void>[] = [];
    for (const entry of this.entries.values()) {
      if (this.isSkippedPowerState(entry.powerState)) {
        results[entry.environmentId] = { ok: false, skipped: true };
        continue;
      }
      tasks.push(
        this.connectEnvironment(entry.environmentId).then((res) => {
          results[entry.environmentId] = res;
        }),
      );
    }
    await Promise.all(tasks);
    return results;
  }

  /**
   * Resume only environments that were previously active/connected and not explicitly closed or sleeping.
   * Never dials unsolicited connections to idle background cluster nodes registered with `autoConnect: false`.
   */
  async resumeActive(opts?: GoodVibesResumeOptions): Promise<Readonly<Record<string, EnvironmentOperationOutcome>>> {
    this.assertNotDisposed();
    const results: Record<string, EnvironmentOperationOutcome> = {};
    const tasks: Promise<void>[] = [];
    for (const entry of this.entries.values()) {
      if (this.isSkippedPowerState(entry.powerState)) {
        results[entry.environmentId] = { ok: false, skipped: true };
        continue;
      }
      if (this.routeSelector.getRoutes(entry.environmentId).length === 0) {
        results[entry.environmentId] = { ok: false, skipped: true };
        continue;
      }
      if (!entry.hasConnectedOrAttempted) {
        results[entry.environmentId] = { ok: false, skipped: true };
        continue;
      }
      if (entry.client.isClosed) {
        if (!entry.suspendedForPower) {
          results[entry.environmentId] = { ok: false, skipped: true };
          continue;
        }
        entry.suspendedForPower = false;
        tasks.push(
          this.connectEnvironment(entry.environmentId).then((res) => {
            results[entry.environmentId] = res;
          }),
        );
        continue;
      }
      entry.suspendedForPower = false;
      tasks.push(
        entry.client.resume(opts).then(
          (route) => {
            results[entry.environmentId] = { ok: true, route };
          },
          (err) => {
            results[entry.environmentId] = {
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            };
          },
        ),
      );
    }
    await Promise.all(tasks);
    return results;
  }

  /**
   * Alias of `resumeActive()` so tab visibility / `online` wake handlers never dial unsolicited
   * WebSockets to idle background cluster nodes that were never activated.
   */
  async resumeAll(opts?: GoodVibesResumeOptions): Promise<Readonly<Record<string, EnvironmentOperationOutcome>>> {
    return this.resumeActive(opts);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const entry of this.entries.values()) {
      entry.unsubState();
      disposePoolClient(entry.client);
    }
    this.entries.clear();
    this.listeners.clear();
  }
}
