import { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { defineModule, unrefTimer, type GoodVibesModule } from '@goodvibes/contracts';
import { redactKnownValues } from '@goodvibes/redaction';
import {
  assertSafeServiceBaseUrl,
  isCloudMetadataHost,
  isRestrictedHost,
  pinnedHttpRequestAnyAddress,
  readBoundedJsonStrict,
  resolveSafeServiceDestination,
  type DnsLookupFn,
} from '@goodvibes/sandbox';
import {
  AUTHORITY_KINDS,
  isBoundedAuthorityState,
  isPrototypeAuthorityKey,
  isValidAuthorityEntry,
  MAX_AUTHORITY_ENTRY_STATE_BYTES,
  MAX_AUTHORITY_ENTRY_STATE_DEPTH,
  MUTABLE_AUTHORITY_KINDS,
} from './authority-record.ts';
import type { ClusterClock } from './clock.ts';
import { assertValidConfigReplicaEntry } from './config-replication.ts';
import { isSurfaceId, MAX_CATCHUP_FENCING_TOKEN } from './election.ts';
import {
  isValidEd25519KeyPair,
  isValidEd25519PublicPem,
  isValidX25519KeyPair,
  isValidX25519PublicPem,
} from './group-crypto.ts';
import { MeshLinks } from './mesh-links.ts';
import {
  ClusterGroupRuntime,
  WsMeshTransport,
  type ClusterSecretStore,
  type ClusterTransport,
  type WsMeshListenOptions,
  type WsMeshListeningInfo,
  type WsMeshPeerConfig,
} from './mesh-transport.ts';

export * from './clock.ts';
export * from './group-crypto.ts';
export * from './protocol-envelope.ts';
export * from './authority-record.ts';
export * from './config-replication.ts';
export * from './election.ts';
export * from './mesh-transport.ts';
export * from './job-lease.ts';
export * from './memory-replication.ts';
export * from './session-replication.ts';

export type ClusterNodePowerState = 'awake' | 'sleeping' | 'battery-blocked' | 'draining';

const VALID_CLUSTER_POWER_STATES: ReadonlySet<string> = new Set([
  'awake',
  'sleeping',
  'battery-blocked',
  'draining',
]);

function normalizeNodePowerState(raw: unknown): ClusterNodePowerState {
  return typeof raw === 'string' && VALID_CLUSTER_POWER_STATES.has(raw)
    ? (raw as ClusterNodePowerState)
    : 'awake';
}

export interface ClusterNodeRecord {
  readonly id: string;
  readonly label: string;
  readonly endpoint: string;
  readonly capabilities: readonly string[];
  readonly loadScore: number;
  readonly draining: boolean;
  readonly powerState: ClusterNodePowerState;
  readonly lastHeartbeatAt: number;
  readonly online: boolean;
  readonly createdAt: number;
}

function validateNodeEndpoint(raw: string): string {
  return assertSafeServiceBaseUrl(raw, 'cluster node endpoint');
}

function parseCapabilitiesJson(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === 'string');
  } catch {
    return [];
  }
}

export class ClusterCoordinator {
  constructor(
    private readonly db: Database,
    private readonly nowFn: () => number = () => Date.now(),
    private readonly dnsLookupFn?: DnsLookupFn | undefined,
  ) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS mod_cluster_nodes (
        id TEXT PRIMARY KEY,
        label TEXT NOT NULL,
        endpoint TEXT NOT NULL,
        capabilities_json TEXT NOT NULL,
        load_score REAL NOT NULL DEFAULT 0,
        draining INTEGER NOT NULL DEFAULT 0,
        power_state TEXT NOT NULL DEFAULT 'awake',
        last_heartbeat_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );
    `);
    const nodeCols = this.db.query<{ name: string }, []>('PRAGMA table_info(mod_cluster_nodes)').all();
    if (!nodeCols.some((c) => c.name === 'power_state')) {
      this.db.exec("ALTER TABLE mod_cluster_nodes ADD COLUMN power_state TEXT NOT NULL DEFAULT 'awake'");
    }
  }

  registerNode(input: {
    readonly id?: string | undefined;
    readonly label: string;
    readonly endpoint: string;
    readonly capabilities?: readonly string[] | undefined;
    readonly loadScore?: number | undefined;
    readonly powerState?: ClusterNodePowerState | undefined;
  }): ClusterNodeRecord {
    const id = input.id?.trim() || `node_${randomUUID().slice(0, 10)}`;
    const label = input.label.trim();
    if (!label) throw new Error('Cluster node label cannot be empty');
    const endpoint = validateNodeEndpoint(input.endpoint);
    const capabilities = [...new Set((input.capabilities ?? []).map((c) => c.trim().toLowerCase()).filter(Boolean))];
    const loadScore = Number.isFinite(input.loadScore) ? Math.max(0, Math.min(100, input.loadScore!)) : 0;
    const powerState = normalizeNodePowerState(input.powerState);
    const drainingVal = powerState === 'draining' ? 1 : 0;
    const now = this.nowFn();
    const row = this.db.query<{ created_at: number; draining: number; power_state: string }, [string, string, string, string, number, number, string, number, number]>(`
      INSERT INTO mod_cluster_nodes (id, label, endpoint, capabilities_json, load_score, draining, power_state, last_heartbeat_at, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        label = excluded.label,
        endpoint = excluded.endpoint,
        capabilities_json = excluded.capabilities_json,
        load_score = excluded.load_score,
        power_state = excluded.power_state,
        draining = CASE WHEN excluded.power_state = 'draining' THEN 1 ELSE mod_cluster_nodes.draining END,
        last_heartbeat_at = excluded.last_heartbeat_at
      RETURNING created_at, draining, power_state
    `).get(id, label, endpoint, JSON.stringify(capabilities), loadScore, drainingVal, powerState, now, now)!;
    const effectivePowerState: ClusterNodePowerState =
      row.draining === 1 ? 'draining' : normalizeNodePowerState(row.power_state);
    return {
      id,
      label,
      endpoint,
      capabilities,
      loadScore,
      draining: row.draining === 1,
      powerState: effectivePowerState,
      lastHeartbeatAt: now,
      online: true,
      createdAt: row.created_at,
    };
  }

  heartbeat(id: string, loadScore?: number, powerState?: ClusterNodePowerState): boolean {
    const now = this.nowFn();
    if (loadScore !== undefined && (!Number.isFinite(loadScore) || loadScore < 0 || loadScore > 100)) {
      throw new Error(`Invalid loadScore: ${loadScore}`);
    }
    const normalizedPower = powerState !== undefined ? normalizeNodePowerState(powerState) : undefined;
    if (loadScore !== undefined && normalizedPower !== undefined) {
      return this.db.query('UPDATE mod_cluster_nodes SET last_heartbeat_at = ?, load_score = ?, power_state = ?, draining = CASE WHEN ? = \'draining\' THEN 1 ELSE draining END WHERE id = ?')
        .run(now, loadScore, normalizedPower, normalizedPower, id).changes > 0;
    }
    if (loadScore !== undefined) {
      return this.db.query('UPDATE mod_cluster_nodes SET last_heartbeat_at = ?, load_score = ? WHERE id = ?')
        .run(now, loadScore, id).changes > 0;
    }
    if (normalizedPower !== undefined) {
      return this.db.query('UPDATE mod_cluster_nodes SET last_heartbeat_at = ?, power_state = ?, draining = CASE WHEN ? = \'draining\' THEN 1 ELSE draining END WHERE id = ?')
        .run(now, normalizedPower, normalizedPower, id).changes > 0;
    }
    return this.db.query('UPDATE mod_cluster_nodes SET last_heartbeat_at = ? WHERE id = ?')
      .run(now, id).changes > 0;
  }

  setPowerState(id: string, powerState: ClusterNodePowerState): boolean {
    if (!VALID_CLUSTER_POWER_STATES.has(powerState)) {
      throw new Error(`Invalid cluster node powerState: ${String(powerState)}`);
    }
    const draining = powerState === 'draining' ? 1 : 0;
    return this.db.query('UPDATE mod_cluster_nodes SET power_state = ?, draining = ? WHERE id = ?')
      .run(powerState, draining, id).changes > 0;
  }

  setDraining(id: string, draining: boolean): boolean {
    return this.db.query("UPDATE mod_cluster_nodes SET draining = ?, power_state = CASE WHEN ? = 1 THEN 'draining' WHEN power_state = 'draining' THEN 'awake' ELSE power_state END WHERE id = ?")
      .run(draining ? 1 : 0, draining ? 1 : 0, id).changes > 0;
  }

  listNodes(staleAfterMs = 60_000, limit = 200): ClusterNodeRecord[] {
    const threshold = Math.max(1_000, Math.floor(Number.isFinite(staleAfterMs) ? staleAfterMs : 60_000));
    const clamped = Math.max(1, Math.min(500, Math.floor(Number.isFinite(limit) ? limit : 200)));
    const cutoff = this.nowFn() - threshold;
    return this.db.query<
      {
        id: string;
        label: string;
        endpoint: string;
        capabilities_json: string;
        load_score: number;
        draining: number;
        power_state: string;
        last_heartbeat_at: number;
        created_at: number;
      },
      [number]
    >('SELECT * FROM mod_cluster_nodes ORDER BY load_score ASC, last_heartbeat_at DESC, id ASC LIMIT ?').all(clamped).map((r) => ({
      id: r.id,
      label: r.label,
      endpoint: r.endpoint,
      capabilities: parseCapabilitiesJson(r.capabilities_json),
      loadScore: r.load_score,
      draining: r.draining === 1,
      powerState: r.draining === 1 ? 'draining' : normalizeNodePowerState(r.power_state),
      lastHeartbeatAt: r.last_heartbeat_at,
      online: r.last_heartbeat_at >= cutoff,
      createdAt: r.created_at,
    }));
  }

  routeJob(input: {
    readonly requiredCapabilities?: readonly string[] | undefined;
    readonly staleAfterMs?: number | undefined;
    readonly isNodeAwake?: ((nodeId: string) => boolean) | undefined;
    readonly excludeNodeIds?: readonly string[] | undefined;
  }): ClusterNodeRecord | null {
    const threshold = Math.max(1_000, Math.floor(Number.isFinite(input.staleAfterMs) ? input.staleAfterMs! : 60_000));
    const cutoff = this.nowFn() - threshold;
    const required = (input.requiredCapabilities ?? []).map((c) => c.trim().toLowerCase()).filter(Boolean);
    const excluded = input.excludeNodeIds ? new Set(input.excludeNodeIds) : null;
    const rows = this.db.query<
      {
        id: string;
        label: string;
        endpoint: string;
        capabilities_json: string;
        load_score: number;
        draining: number;
        power_state: string;
        last_heartbeat_at: number;
        created_at: number;
      },
      [number]
    >(
      "SELECT * FROM mod_cluster_nodes WHERE draining = 0 AND power_state = 'awake' AND last_heartbeat_at >= ? ORDER BY load_score ASC, last_heartbeat_at DESC, id ASC",
    ).all(cutoff);
    for (const r of rows) {
      if (excluded?.has(r.id)) continue;
      if (input.isNodeAwake && !input.isNodeAwake(r.id)) continue;
      const capabilities = parseCapabilitiesJson(r.capabilities_json);
      if (required.every((cap) => capabilities.includes(cap))) {
        return {
          id: r.id,
          label: r.label,
          endpoint: r.endpoint,
          capabilities,
          loadScore: r.load_score,
          draining: false,
          powerState: 'awake',
          lastHeartbeatAt: r.last_heartbeat_at,
          online: true,
          createdAt: r.created_at,
        };
      }
    }
    return null;
  }

  /** Dispatch a JSON-RPC job directly to the best online non-draining worker node. */
  async dispatchJob(input: {
    readonly method: string;
    readonly params?: unknown;
    readonly requiredCapabilities?: readonly string[] | undefined;
    readonly bearerToken: string;
    readonly fetchImpl?: typeof fetch | undefined;
    readonly dnsLookupFn?: DnsLookupFn | undefined;
  }): Promise<{ readonly node: ClusterNodeRecord; readonly result: unknown }> {
    const node = this.routeJob({ requiredCapabilities: input.requiredCapabilities });
    if (!node) throw new Error('No online non-draining cluster node satisfies requiredCapabilities');
    const dnsLookupFn = input.dnsLookupFn ?? this.dnsLookupFn;
    try {
      const resolved = await resolveSafeServiceDestination(
        node.endpoint,
        `cluster node "${node.label}" endpoint`,
        dnsLookupFn ? { dnsLookupFn } : undefined,
      );
      if (resolved.url.protocol === 'http:') {
        const isPrivateTarget = resolved.addresses.length > 0
          ? resolved.addresses.every((addr) => isRestrictedHost(addr) && !isCloudMetadataHost(addr))
          : isRestrictedHost(resolved.url.hostname) && !isCloudMetadataHost(resolved.url.hostname);
        if (!isPrivateTarget) {
          throw new Error(
            `Refusing to send cluster bearerToken over cleartext http:// to public host "${resolved.url.hostname}"; use https://`,
          );
        }
      }
      const basePath = resolved.url.pathname.replace(/\/+$/, '');
      const targetUrl = new URL(`${resolved.url.origin}${basePath}/api/rpc`);
      const headers: Record<string, string> = {
        'content-type': 'application/json',
        authorization: `Bearer ${input.bearerToken}`,
      };
      const serializedBody = JSON.stringify({ method: input.method, params: input.params ?? {} });
      const signal = AbortSignal.timeout(20_000);
      const resp =
        input.fetchImpl !== undefined
          ? await input.fetchImpl(targetUrl.toString(), {
              method: 'POST',
              redirect: 'error',
              headers,
              signal,
              body: serializedBody,
            })
          : await pinnedHttpRequestAnyAddress(targetUrl, resolved.addresses, {
              method: 'POST',
              headers,
              body: serializedBody,
              signal,
            });
      if (resp.status >= 300 && resp.status < 400) {
        await resp.body?.cancel().catch(() => {});
        throw new Error(`Cluster dispatch to "${node.label}" refused unexpected HTTP ${resp.status} redirect`);
      }
      if (!resp.ok) {
        await resp.body?.cancel().catch(() => {});
        throw new Error(`Cluster dispatch to "${node.label}" failed: HTTP ${resp.status}`);
      }
      const result = await readBoundedJsonStrict(resp, 1024 * 1024, 'Cluster dispatch response');
      return { node, result };
    } catch (err) {
      throw new Error(redactKnownValues(err instanceof Error ? err.message : String(err), [input.bearerToken]));
    }
  }

  removeNode(id: string): boolean {
    return this.db.query('DELETE FROM mod_cluster_nodes WHERE id = ?').run(id).changes > 0;
  }
}

export interface ClusterServiceOptions {
  readonly nodeId?: string | undefined;
  readonly label?: string | undefined;
  readonly version?: string | undefined;
  readonly secretStore?: ClusterSecretStore | undefined;
  readonly clock?: ClusterClock | undefined;
  readonly transport?: ClusterTransport | undefined;
  readonly dnsLookupFn?: DnsLookupFn | undefined;
  readonly graceWindowMs?: number | undefined;
  readonly heartbeatIntervalMs?: number | undefined;
}

const DEFAULT_CLUSTER_HEARTBEAT_INTERVAL_MS = 20_000;

/**
 * Unified Cluster Service coordinating:
 * - worker node routing (`ClusterCoordinator`)
 * - encrypted group runtime (`ClusterGroupRuntime`: AEAD envelopes, Ed25519/X25519 keys,
 *   13-kind CRDT authority record, fail-closed config replication & snapshots, per-surface elections)
 * - live loopback/LAN WebSocket mesh transport (`WsMeshTransport`, lazily activated on demand)
 */
export class ClusterService {
  readonly coordinator: ClusterCoordinator;
  readonly group: ClusterGroupRuntime;
  private wsMesh: WsMeshTransport | null = null;
  private disposed = false;
  private disposePromise: Promise<void> | null = null;
  private readonly links: MeshLinks;
  private readonly dnsLookupFn: DnsLookupFn | undefined;
  private readonly clock: ClusterClock | undefined;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private unsubEnvelopeLiveness: (() => void) | null = null;

  constructor(
    db: Database,
    options?: ClusterServiceOptions,
  ) {
    this.dnsLookupFn = options?.dnsLookupFn;
    this.clock = options?.clock;
    this.coordinator = new ClusterCoordinator(
      db,
      options?.clock ? () => options.clock!.now() : undefined,
      options?.dnsLookupFn,
    );
    this.group = new ClusterGroupRuntime({
      db,
      nodeId: options?.nodeId,
      label: options?.label,
      version: options?.version,
      secretStore: options?.secretStore,
      clock: options?.clock,
      transport: options?.transport,
      graceWindowMs: options?.graceWindowMs,
    });

    this.links = new MeshLinks(db, {
      isInGroup: () => !this.disposed && this.group.getStatus().inGroup,
      isRevoked: (peerId) => this.group.isMemberRevoked(peerId),
      isListening: () => this.wsMesh?.getListeningInfo() != null,
      listen: (place) => { this.openListener(place); },
      connectedPeerIds: () => this.wsMesh?.connectedPeerIds() ?? [],
      connect: (peer) => this.dialPeer(peer),
      disconnect: (peerId) => this.wsMesh?.disconnectPeer(peerId),
    });

    // Refresh worker node liveness whenever verified encrypted mesh traffic arrives from a peer.
    this.unsubEnvelopeLiveness = this.group.onEnvelope((env) => {
      if (this.disposed || !env.senderId) return;
      this.links.heard(env.senderId);
      try {
        if (env.kind === 'node.heartbeat' && env.payload && typeof env.payload === 'object' && !Array.isArray(env.payload)) {
          const rec = env.payload as Record<string, unknown>;
          const rawLoad = rec['loadScore'];
          const loadScore =
            typeof rawLoad === 'number' && Number.isFinite(rawLoad) && rawLoad >= 0 && rawLoad <= 100
              ? rawLoad
              : undefined;
          const rawPower = rec['powerState'];
          const powerState =
            typeof rawPower === 'string' && VALID_CLUSTER_POWER_STATES.has(rawPower)
              ? (rawPower as ClusterNodePowerState)
              : undefined;
          this.coordinator.heartbeat(env.senderId, loadScore, powerState);
        } else {
          this.coordinator.heartbeat(env.senderId);
        }
      } catch {
        // Non-fatal if DB is closing or sender is not registered in mod_cluster_nodes
      }
    });

    const intervalMs = options?.heartbeatIntervalMs ?? DEFAULT_CLUSTER_HEARTBEAT_INTERVAL_MS;
    if (Number.isFinite(intervalMs) && intervalMs > 0) {
      this.heartbeatTimer = setInterval(() => {
        this.emitHeartbeatNow();
      }, Math.max(100, Math.floor(intervalMs)));
      unrefTimer(this.heartbeatTimer);
    }
  }

  /** Opens the listener and the links to the other machines again that were open when GoodVibes ended. */
  openLinksAgain(): void {
    this.links.start();
  }

  /**
   * Refresh the local worker's heartbeat record (if registered) and broadcast an encrypted
   * `node.heartbeat` frame across the mesh while joined to an active cluster group.
   */
  emitHeartbeatNow(): boolean {
    if (this.disposed) return false;
    const localNodeId = this.group.nodeId;
    try {
      this.coordinator.heartbeat(localNodeId);
    } catch {
      // ignore if local node is not registered in coordinator table
    }
    if (!this.group.getStatus().inGroup || !this.group.hasTransport()) {
      return false;
    }
    try {
      const localRec = this.coordinator.listNodes().find((n) => n.id === localNodeId);
      this.group.sendEnvelope(
        'node.heartbeat',
        {
          nodeId: localNodeId,
          ...(localRec ? { loadScore: localRec.loadScore, powerState: localRec.powerState } : {}),
          takesParts: true,
          sentAt: this.clock ? this.clock.now() : Date.now(),
        },
        '*',
      );
      return true;
    } catch {
      return false;
    }
  }

  /**
   * True when this node is in an active mesh group with an attached transport and `peerId`
   * is reachable over the mesh (for live WebSocket meshes, requires an active peer socket).
   */
  isPeerReachableOnMesh(peerId: string): boolean {
    if (this.disposed) return false;
    const trimmed = peerId.trim();
    if (!trimmed) return false;
    if (!this.group.getStatus().inGroup || !this.group.hasTransport()) return false;
    if (this.group.isMemberRevoked(trimmed)) return false;
    if (this.wsMesh !== null) {
      return this.connectedPeerIds().includes(trimmed);
    }
    return true;
  }

  /** Whether this machine has begun, or was asleep, so lately that some of the others may be there without a link yet. */
  isLookingForPeers(): boolean {
    return this.links.isLooking();
  }

  /** Whether that machine may be there although it is not linked right now. */
  mayPeerConnect(peerId: string): boolean {
    return this.links.mayConnect(peerId);
  }

  /** Settles as soon as that machine is linked, or is known not to be there. */
  lookForPeer(peerId: string): Promise<void> {
    return this.links.lookFor(peerId);
  }

  /** The machines that are connected and have been heard of lately; one that is frozen keeps its connection open. */
  private connectedPeerIds(): string[] {
    return this.wsMesh?.connectedPeerIds().filter((peerId) => !this.links.isSilent(peerId)) ?? [];
  }

  private ensureWsMesh(): WsMeshTransport {
    if (this.disposed) {
      throw new Error('ClusterService is disposed');
    }
    if (!this.wsMesh) {
      const created = new WsMeshTransport(
        undefined,
        this.dnsLookupFn,
        this.clock ? { nowFn: () => this.clock!.now() } : undefined,
      );
      // Before the group hears of it: whoever it tells asks whether that machine may be linked again.
      created.onPeerDisconnected((peerId) => this.links.disconnected(peerId));
      try {
        this.group.attachTransport(created);
      } catch (err) {
        created.dispose();
        throw err;
      }
      this.wsMesh = created;
      created.onPeerAuthenticated((peerId) => {
        this.links.connected(peerId);
        // The other machine is to see at once that this one is there.
        this.emitHeartbeatNow();
      });
      this.links.watch();
    }
    return this.wsMesh;
  }

  listenMesh(options?: WsMeshListenOptions): WsMeshListeningInfo {
    const info = this.openListener(options);
    this.links.keepListening(info);
    return info;
  }

  private openListener(options?: WsMeshListenOptions): WsMeshListeningInfo {
    if (this.disposed) {
      throw new Error('ClusterService is disposed');
    }
    const mesh = this.ensureWsMesh();
    return mesh.listen({
      host: options?.host,
      port: options?.port,
      localNodeId: options?.localNodeId ?? this.group.nodeId,
    });
  }

  /** Connects to a machine, now and again whenever the link is lost, until `disconnectMeshPeer`. */
  connectMeshPeer(peer: WsMeshPeerConfig): Promise<void> {
    return this.links.open(peer);
  }

  private async dialPeer(peer: WsMeshPeerConfig): Promise<void> {
    if (this.disposed) {
      throw new Error('ClusterService is disposed');
    }
    if (this.group.isMemberRevoked(peer.peerId)) {
      throw new Error(`Refusing outbound mesh connection to revoked cluster member "${peer.peerId}"`);
    }
    const mesh = this.ensureWsMesh();
    await mesh.connectPeer(peer, { localNodeId: this.group.nodeId });
    if (this.disposed || this.wsMesh !== mesh) {
      mesh.disconnectPeer(peer.peerId);
      throw new Error(
        this.disposed ? 'ClusterService is disposed' : 'ClusterService mesh was stopped during peer connect',
      );
    }
  }

  disconnectMeshPeer(peerId: string): void {
    this.links.close(peerId);
    this.wsMesh?.disconnectPeer(peerId);
  }

  async leaveGroup(): Promise<void> {
    await this.group.leaveGroup();
    this.links.closeAll();
  }

  stopMesh(): void {
    this.links.stopListening();
    this.links.closeAll();
    this.links.stop();
    this.closeMesh();
  }

  private closeMesh(): void {
    const mesh = this.wsMesh;
    if (!mesh) return;
    this.wsMesh = null;
    try {
      this.group.detachTransport();
    } finally {
      mesh.dispose();
    }
  }

  getMeshStatus(): {
    readonly listening: WsMeshListeningInfo | null;
    readonly connectedPeers: readonly string[];
    /** The machines this one connects to and can't reach right now. It keeps trying. */
    readonly waitingPeers: readonly string[];
    readonly droppedOversizedFrames: number;
  } {
    const connectedPeers = this.connectedPeerIds();
    return {
      listening: this.wsMesh?.getListeningInfo() ?? null,
      connectedPeers,
      waitingPeers: this.links.waitingFor(connectedPeers),
      droppedOversizedFrames: this.wsMesh?.getDroppedOversizedFrames() ?? 0,
    };
  }

  dispose(): Promise<void> {
    if (this.disposePromise) return this.disposePromise;
    this.disposed = true;
    this.links.stop();
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.unsubEnvelopeLiveness) {
      try {
        this.unsubEnvelopeLiveness();
      } catch {
        // ignore
      }
      this.unsubEnvelopeLiveness = null;
    }
    const run = async (): Promise<void> => {
      try {
        await this.group.dispose();
        if (this.wsMesh) {
          // Yield one I/O turn so queued WebSocket shutdown yield frames flush before force-stopping the server.
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
      } finally {
        this.closeMesh();
      }
    };
    this.disposePromise = run();
    return this.disposePromise;
  }
}

export interface ClusterModuleOptions extends ClusterServiceOptions {
  readonly onServiceReady?: ((service: ClusterService | null) => void) | undefined;
}

const NodePublicKeysSchema = z.object({
  identityPublicPem: z
    .string()
    .min(1)
    .refine(isValidEd25519PublicPem, 'Invalid Ed25519 identity public key PEM'),
  agreementPublicPem: z
    .string()
    .min(1)
    .refine(isValidX25519PublicPem, 'Invalid or low-order X25519 agreement public key PEM'),
}).strict();

const NodeKeyBundleSchema = NodePublicKeysSchema.extend({
  identityPrivatePem: z.string().min(1),
  agreementPrivatePem: z.string().min(1),
})
  .strict()
  .refine(
    (keys) => isValidEd25519KeyPair(keys.identityPublicPem, keys.identityPrivatePem),
    'Ed25519 identity private key does not match identityPublicPem',
  )
  .refine(
    (keys) => isValidX25519KeyPair(keys.agreementPublicPem, keys.agreementPrivatePem),
    'X25519 agreement private key does not match agreementPublicPem',
  );

const WrappedKeyEnvelopeSchema = z.object({
  version: z.literal(1),
  context: z.string().min(1),
  ephemeralPublicPem: z.string().min(1),
  ivBase64Url: z.string().min(1),
  tagBase64Url: z.string().min(1),
  ciphertextBase64Url: z.string(),
}).strict();

const AuthorityKindSchema = z.enum(AUTHORITY_KINDS);
const MutableAuthorityKindSchema = z.enum(MUTABLE_AUTHORITY_KINDS);
const AuthorityEntryIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(256)
  .refine((id) => !isPrototypeAuthorityKey(id), 'Invalid authority entry id');

export const CandidateNodeIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .refine((id) => id !== '*', 'Candidate nodeId must not be reserved wildcard "*"')
  .refine((id) => !id.includes('@'), 'Candidate nodeId must not contain reserved "@" delimiter')
  .refine(
    (id) => !isPrototypeAuthorityKey(id) && !isPrototypeAuthorityKey(id.toLowerCase()),
    'Invalid candidate nodeId',
  );

const MeshPeerIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(256)
  .refine((id) => id !== '*', 'Peer ID must not be reserved wildcard "*"')
  .refine((id) => !id.includes('@'), 'Peer ID must not contain reserved "@" delimiter')
  .refine(
    (id) => !isPrototypeAuthorityKey(id) && !isPrototypeAuthorityKey(id.toLowerCase()),
    'Invalid peer ID',
  );

const StrictActorIdSchema = z
  .string()
  .min(1)
  .max(256)
  .refine((id) => id === id.trim() && id.trim().length > 0, 'Identifier must not have leading or trailing whitespace')
  .refine(
    (id) => id !== '*' && !id.includes('@'),
    'Identifier must not be reserved wildcard "*" or contain "@"',
  )
  .refine(
    (id) => !isPrototypeAuthorityKey(id) && !isPrototypeAuthorityKey(id.toLowerCase()),
    'Invalid identifier',
  );

export const AuthorityEntrySchema = z.object({
  kind: AuthorityKindSchema,
  id: z.string().min(1).max(256),
  revision: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  origin: StrictActorIdSchema,
  createdAt: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  parentKey: z.string().min(1).optional(),
  parentKeys: z.array(z.string().min(1)).optional(),
  state: z.record(z.unknown()),
  revoked: z.object({
    revokedBy: StrictActorIdSchema,
    reason: z.string(),
    removedUnder: z.string().optional(),
    at: z.number().finite(),
  }).strict().optional(),
})
  .strict()
  .refine(isValidAuthorityEntry, 'Invalid authority entry');

const EncryptedGroupPayloadSchema = z.object({
  v: z.literal(1),
  ivBase64Url: z.string().min(1),
  tagBase64Url: z.string().min(1),
  ciphertextBase64Url: z.string(),
}).strict();

export const SignedAuthorityDeltaSchema = z.object({
  groupId: z.string().min(1),
  senderNodeId: StrictActorIdSchema,
  entries: z.array(AuthorityEntrySchema),
  sealedEntries: z.record(WrappedKeyEnvelopeSchema).optional(),
  sealedEntriesCiphertext: EncryptedGroupPayloadSchema.optional(),
  sealedKeyEpochs: z.record(WrappedKeyEnvelopeSchema).optional(),
  issuedAt: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  compactionHorizonMs: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  signature: z.string().min(1),
})
  .strict()
  .refine((delta) => {
    const seen = new Set<string>();
    for (const entry of delta.entries) {
      const key = `${entry.kind}:${entry.id}`;
      if (seen.has(key)) return false;
      seen.add(key);
    }
    return true;
  }, 'Authority delta contains duplicate entry keys');

export const ConfigReplicaEntrySchema = z.object({
  path: z.string().min(1),
  revision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  origin: StrictActorIdSchema,
  deleted: z.boolean(),
  value: z.unknown().optional(),
  updatedAt: z.number().finite(),
})
  .strict()
  .refine((e) => !e.deleted || e.value === undefined, {
    message: 'Deleted config replica entry must not include value',
  })
  .refine((e) => {
    try {
      assertValidConfigReplicaEntry(e.path, e);
      return true;
    } catch {
      return false;
    }
  }, 'Invalid config replica entry');

export const ConfigReplicaStateSchema = z.object({
  entries: z.record(ConfigReplicaEntrySchema),
}).strict();

export const AdmissionBundleSchema = z.object({
  groupId: z.string().min(1),
  groupName: z.string().trim().min(1),
  joinVerifier: z.string().trim().min(1),
  joinKeyFingerprint: z.string().trim().min(1),
  authorityDelta: SignedAuthorityDeltaSchema,
  senderPublicKeys: NodePublicKeysSchema,
  configSnapshot: ConfigReplicaStateSchema,
  fencingTokens: z
    .record(z.number().int().min(1).max(MAX_CATCHUP_FENCING_TOKEN))
    .refine(
      (rec) => Object.keys(rec).every((k) => isSurfaceId(k) && !isPrototypeAuthorityKey(k)),
      'Invalid surfaceId in fencingTokens',
    )
    .optional(),
}).strict();

const CLUSTER_CAPABILITIES = [
  'cluster.registerNode',
  'cluster.heartbeat',
  'cluster.setDraining',
  'cluster.listNodes',
  'cluster.routeJob',
  'cluster.dispatch',
  'cluster.removeNode',
  'cluster.status',
  'cluster.group.create',
  'cluster.group.admit',
  'cluster.group.join',
  'cluster.group.forget',
  'cluster.group.rotateKeys',
  'cluster.group.rename',
  'cluster.group.leave',
  'cluster.group.members',
  'cluster.authority.mutate',
  'cluster.authority.status',
  'cluster.config.set',
  'cluster.config.get',
  'cluster.config.snapshot',
  'cluster.mesh.listen',
  'cluster.mesh.connectPeer',
  'cluster.mesh.disconnectPeer',
  'cluster.mesh.stop',
  'cluster.election.status',
  'cluster.election.wake',
] as const;

export function createClusterModule(db: Database, options?: ClusterModuleOptions): GoodVibesModule {
  let service: ClusterService | null = null;
  let disposed = false;
  let disposePromise: Promise<void> | null = null;
  const getService = (): ClusterService => {
    if (disposed) {
      throw new Error('Cluster module is disposed');
    }
    if (!service) {
      const created = new ClusterService(db, options);
      service = created;
      try {
        options?.onServiceReady?.(created);
      } catch (err) {
        if (service === created) {
          service = null;
        }
        void created.dispose().catch(() => {});
        throw err;
      }
      if (disposed || service !== created) {
        void created.dispose().catch(() => {});
        throw new Error('Cluster module is disposed');
      }
      created.openLinksAgain();
    }
    return service;
  };

  return defineModule({
    manifest: {
      id: 'mod-cluster',
      name: 'Multi-Node Cluster',
      version: '4.4.0',
      kind: 'tool-pack',
      description: 'Encrypted multi-node cluster mesh, group key rotation, CRDT authority sync, fail-closed config replication, per-surface elections, and worker job routing',
      capabilities: CLUSTER_CAPABILITIES,
    },
    setup(ctx) {
      const storageNs = ctx.getStorageNamespace?.();
      storageNs?.registerOwnedTables([
        'mod_cluster_nodes',
        'mod_cluster_identity',
        'mod_cluster_meta',
        'mod_cluster_authority',
        'mod_cluster_config_replica',
        'mod_cluster_config_held',
        'mod_cluster_secret_revisions',
        'mod_cluster_fencing_tokens',
        'mod_cluster_job_leases',
        'mod_cluster_job_claims',
      ]);
      getService();

      // Worker routing & job dispatch RPCs
      ctx.registerRpc({
        method: 'cluster.dispatch',
        riskClass: 'network',
        description: 'Route and forward a JSON-RPC job to the best online non-draining cluster node',
        inputSchema: z.object({
          method: z.string().trim().min(1),
          params: z.unknown().optional(),
          requiredCapabilities: z.array(z.string()).optional(),
          bearerToken: z.string().trim().min(1),
        }).strict(),
        handler: async (p) => getService().coordinator.dispatchJob(p),
      });
      ctx.registerRpc({
        method: 'cluster.registerNode',
        riskClass: 'admin',
        description: 'Register or update a cluster worker node',
        inputSchema: z.object({
          id: z.string().trim().min(1).optional(),
          label: z.string().trim().min(1),
          endpoint: z.string().min(1),
          capabilities: z.array(z.string()).optional(),
          loadScore: z.number().min(0).max(100).optional(),
        }).strict(),
        handler: async (p) => getService().coordinator.registerNode(p),
      });
      ctx.registerRpc({
        method: 'cluster.heartbeat',
        riskClass: 'write',
        description: 'Record a worker node heartbeat and optional load score',
        inputSchema: z.object({ id: z.string().trim().min(1), loadScore: z.number().min(0).max(100).optional() }).strict(),
        handler: async (p) => ({ ok: getService().coordinator.heartbeat(p.id, p.loadScore) }),
      });
      ctx.registerRpc({
        method: 'cluster.setDraining',
        riskClass: 'admin',
        description: 'Toggle drain mode on a cluster worker node',
        inputSchema: z.object({ id: z.string().trim().min(1), draining: z.boolean() }).strict(),
        handler: async (p) => ({ ok: getService().coordinator.setDraining(p.id, p.draining) }),
      });
      ctx.registerRpc({
        method: 'cluster.listNodes',
        riskClass: 'read',
        description: 'List cluster worker nodes and live online status',
        inputSchema: z.object({ staleAfterMs: z.number().int().positive().optional() }).strict().optional(),
        handler: async (p) => ({ nodes: getService().coordinator.listNodes(p?.staleAfterMs) }),
      });
      ctx.registerRpc({
        method: 'cluster.routeJob',
        riskClass: 'read',
        description: 'Select the healthiest online non-draining node matching required capabilities',
        inputSchema: z.object({
          requiredCapabilities: z.array(z.string()).optional(),
          staleAfterMs: z.number().int().positive().optional(),
        }).strict().optional(),
        handler: async (p) => ({ node: getService().coordinator.routeJob(p ?? {}) }),
      });
      ctx.registerRpc({
        method: 'cluster.removeNode',
        riskClass: 'admin',
        description: 'Remove a cluster worker node',
        inputSchema: z.object({ id: z.string().trim().min(1) }).strict(),
        handler: async (p) => ({ removed: getService().coordinator.removeNode(p.id) }),
      });

      // Cluster status & group lifecycle RPCs
      ctx.registerRpc({
        method: 'cluster.status',
        riskClass: 'read',
        description: 'Return full cluster group, mesh, election, role, telemetry, and worker status',
        inputSchema: z.object({}).strict().optional(),
        handler: async () => {
          const svc = getService();
          return {
            group: svc.group.getStatus(),
            mesh: svc.getMeshStatus(),
            telemetry: svc.group.getTelemetry(),
            workerCount: svc.coordinator.listNodes().length,
          };
        },
      });
      ctx.registerRpc({
        method: 'cluster.group.create',
        riskClass: 'admin',
        description: 'Create an encrypted cluster group with a join key and epoch-1 symmetric key',
        inputSchema: z.object({
          name: z.string().trim().min(1).max(64),
          joinKey: z.string().min(1).optional(),
        }).strict(),
        handler: async (p) => getService().group.createGroup({ name: p.name, joinKey: p.joinKey }),
      });
      ctx.registerRpc({
        method: 'cluster.group.admit',
        riskClass: 'admin',
        description: 'Admit a candidate peer into the cluster group using the scrypt-verified join key',
        inputSchema: z.object({
          candidateNodeId: CandidateNodeIdSchema,
          candidateLabel: z.string().trim().min(1).max(64),
          candidateVersion: z.string().trim().min(1).max(32),
          candidatePublicKeys: NodePublicKeysSchema,
          joinKey: z.string().min(1),
        }).strict(),
        handler: async (p) => getService().group.admitMember(p),
      });
      ctx.registerRpc({
        method: 'cluster.group.join',
        riskClass: 'admin',
        description: 'Complete joining a cluster group using an admission bundle from an existing peer',
        inputSchema: z.object({
          nodeKeys: NodeKeyBundleSchema,
          bundle: AdmissionBundleSchema,
        }).strict(),
        handler: async (p) => getService().group.joinFromAdmissionBundle(p),
      });
      ctx.registerRpc({
        method: 'cluster.group.forget',
        riskClass: 'admin',
        description: 'Evict a cluster member, tombstone it in the authority CRDT, and immediately rotate epoch keys',
        inputSchema: z.object({
          targetNodeId: z
            .string()
            .trim()
            .min(1)
            .max(256)
            .refine((id) => {
              const atIdx = id.indexOf('@');
              const logicalPrefix = atIdx >= 0 ? id.slice(0, atIdx) : id;
              const trimmedPrefix = logicalPrefix.trim();
              if (
                trimmedPrefix.length === 0 ||
                logicalPrefix !== trimmedPrefix ||
                trimmedPrefix === '*' ||
                isPrototypeAuthorityKey(trimmedPrefix) ||
                isPrototypeAuthorityKey(trimmedPrefix.toLowerCase()) ||
                isPrototypeAuthorityKey(id) ||
                isPrototypeAuthorityKey(id.toLowerCase())
              ) {
                return false;
              }
              if (atIdx >= 0) {
                const suffix = id.slice(atIdx + 1);
                if (suffix.trim().length === 0 || suffix !== suffix.trim()) return false;
              }
              return true;
            }, 'Invalid targetNodeId'),
          reason: z.string().trim().max(200).optional(),
        }).strict(),
        handler: async (p) => getService().group.forgetMember(p.targetNodeId, p.reason || undefined),
      });
      ctx.registerRpc({
        method: 'cluster.group.rotateKeys',
        riskClass: 'admin',
        description: 'Rotate the symmetric cluster group key epoch and optionally the join key',
        inputSchema: z.object({
          rotateJoinKey: z.boolean().optional(),
          newJoinKey: z.string().min(1).optional(),
          revokePrevious: z.boolean().optional(),
        }).strict().optional(),
        handler: async (p) => getService().group.rotateKeys(p),
      });
      ctx.registerRpc({
        method: 'cluster.group.rename',
        riskClass: 'admin',
        description: 'Rename the cluster group and replicate the change via the authority CRDT',
        inputSchema: z.object({ name: z.string().trim().min(1).max(64) }).strict(),
        handler: async (p) => {
          getService().group.renameGroup(p.name);
          return { ok: true };
        },
      });
      ctx.registerRpc({
        method: 'cluster.group.leave',
        riskClass: 'admin',
        description: 'Leave the current cluster group and clear local key material',
        inputSchema: z.object({}).strict().optional(),
        handler: async () => {
          await getService().leaveGroup();
          return { ok: true };
        },
      });
      ctx.registerRpc({
        method: 'cluster.group.members',
        riskClass: 'read',
        description: 'List active and revoked members in the cluster group roster',
        inputSchema: z.object({}).strict().optional(),
        handler: async () => ({ members: getService().group.listMembers() }),
      });

      // Authority record RPCs
      ctx.registerRpc({
        method: 'cluster.authority.mutate',
        riskClass: 'admin',
        description: 'Issue or revoke an operational entry in the signed cluster authority CRDT',
        inputSchema: z.discriminatedUnion('action', [
          z.object({
            action: z.literal('issue'),
            kind: MutableAuthorityKindSchema,
            id: AuthorityEntryIdSchema,
            parentKey: z.string().trim().min(1).optional(),
            state: z
              .record(z.unknown())
              .refine(
                (val) => isBoundedAuthorityState(val),
                `Authority entry state exceeds maximum size (${MAX_AUTHORITY_ENTRY_STATE_BYTES} bytes) or nesting depth (${MAX_AUTHORITY_ENTRY_STATE_DEPTH})`,
              ),
          }).strict(),
          z.object({
            action: z.literal('revoke'),
            kind: MutableAuthorityKindSchema,
            id: AuthorityEntryIdSchema,
            reason: z.string().trim().min(1).max(200),
          }).strict(),
        ]),
        handler: async (p) => {
          const doc = getService().group.mutateAuthority(p);
          return { head: getService().group.getAuthorityHead(), entryCount: Object.keys(doc.entries).length };
        },
      });
      ctx.registerRpc({
        method: 'cluster.authority.status',
        riskClass: 'read',
        description: 'Read current cluster authority head, digest, and entries',
        inputSchema: z.object({}).strict().optional(),
        handler: async () => ({
          head: getService().group.getAuthorityHead(),
          document: getService().group.getAuthorityDocument(),
        }),
      });

      // Config replication RPCs
      ctx.registerRpc({
        method: 'cluster.config.set',
        riskClass: 'admin',
        description: 'Set or delete a policy-allowed replicated cluster config path (fail-closed privacy guard)',
        inputSchema: z.object({
          path: z
            .string()
            .min(1)
            .refine((p) => p === p.trim(), 'Config path must not contain leading or trailing whitespace'),
          value: z.unknown().optional(),
          deleted: z.boolean().optional(),
        })
          .strict()
          .refine((p) => !p.deleted || p.value === undefined, {
            message: 'Deleted config replica entry must not include value',
          }),
        handler: async (p) => ({ entry: getService().group.setReplicatedConfig(p.path, p.value, p.deleted ?? false) }),
      });
      ctx.registerRpc({
        method: 'cluster.config.get',
        riskClass: 'read',
        description: 'Read current replicated cluster configuration state',
        inputSchema: z.object({}).strict().optional(),
        handler: async () => getService().group.getConfigReplica(),
      });
      ctx.registerRpc({
        method: 'cluster.config.snapshot',
        riskClass: 'admin',
        description: 'Broadcast a chunked SHA-256 verified config snapshot across connected mesh peers',
        inputSchema: z.object({
          targetPeer: z.union([z.literal('*'), MeshPeerIdSchema]).optional(),
          epoch: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
        }).strict().optional(),
        handler: async (p) => ({
          chunksSent: getService().group.sendConfigSnapshot(p?.targetPeer ?? '*', p?.epoch),
        }),
      });

      // WebSocket mesh transport RPCs
      ctx.registerRpc({
        method: 'cluster.mesh.listen',
        riskClass: 'admin',
        description: 'Start the loopback/LAN WebSocket cluster mesh server',
        inputSchema: z.object({
          host: z.string().trim().min(1).optional(),
          port: z.number().int().min(0).max(65535).optional(),
        }).strict().optional(),
        handler: async (p) => getService().listenMesh(p),
      });
      ctx.registerRpc({
        method: 'cluster.mesh.connectPeer',
        riskClass: 'admin',
        description: 'Connect the WebSocket mesh to a remote cluster peer (SSRF-validated)',
        inputSchema: z.object({
          peerId: MeshPeerIdSchema,
          url: z.string().trim().min(1),
        }).strict(),
        handler: async (p) => {
          await getService().connectMeshPeer(p);
          return { connected: true, peers: getService().getMeshStatus().connectedPeers };
        },
      });
      ctx.registerRpc({
        method: 'cluster.mesh.disconnectPeer',
        riskClass: 'admin',
        description: 'Disconnect a WebSocket mesh peer',
        inputSchema: z.object({ peerId: MeshPeerIdSchema }).strict(),
        handler: async (p) => {
          getService().disconnectMeshPeer(p.peerId);
          return { ok: true };
        },
      });
      ctx.registerRpc({
        method: 'cluster.mesh.stop',
        riskClass: 'admin',
        description: 'Stop the WebSocket mesh server and close all peer connections',
        inputSchema: z.object({}).strict().optional(),
        handler: async () => {
          getService().stopMesh();
          return { ok: true };
        },
      });

      // Election & role status RPCs
      ctx.registerRpc({
        method: 'cluster.election.status',
        riskClass: 'read',
        description: 'Inspect per-surface elections, fencing tokens, leases, and singleton cluster roles',
        inputSchema: z.object({}).strict().optional(),
        handler: async () => {
          const status = getService().group.getStatus();
          return {
            elections: status.elections,
            roles: status.roles,
          };
        },
      });
      ctx.registerRpc({
        method: 'cluster.election.wake',
        riskClass: 'admin',
        description: 'Notify the election engine of a host wake-from-suspend gap',
        inputSchema: z.object({ gapMs: z.number().nonnegative() }).strict(),
        handler: async (p) => {
          getService().group.onWakeFromSuspend(p.gapMs);
          return { ok: true };
        },
      });
    },
    dispose() {
      if (disposePromise) return disposePromise;
      disposed = true;
      const current = service;
      service = null;
      disposePromise = (async () => {
        let readyError: unknown = null;
        let hasReadyError = false;
        try {
          options?.onServiceReady?.(null);
        } catch (err) {
          readyError = err;
          hasReadyError = true;
        }
        await current?.dispose();
        if (hasReadyError) {
          throw readyError;
        }
      })();
      return disposePromise;
    },
  });
}
