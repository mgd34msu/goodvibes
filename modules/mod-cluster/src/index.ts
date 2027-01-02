import { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { availableParallelism, loadavg } from 'node:os';
import { z } from 'zod';
import { callOtherService, RefusedThereError } from '@goodvibes/client-runtime/remote-service-call';
import { defineModule, unrefTimer, type GoodVibesModule } from '@goodvibes/contracts';
import { setForwardBy } from '@goodvibes/kernel';
import { redactKnownValues } from '@goodvibes/redaction';
import {
  ANY_ADDRESS,
  assertSafeServiceBaseUrl,
  isCloudMetadataHost,
  isForOthers,
  isRestrictedHost,
  mayHaveArrived,
  requestsToOther,
  resolveSafeServiceDestination,
  type DnsLookupFn,
} from '@goodvibes/sandbox';
import {
  isBoundedAuthorityState,
  isPrototypeAuthorityKey,
  MAX_AUTHORITY_ENTRY_STATE_BYTES,
  MAX_AUTHORITY_ENTRY_STATE_DEPTH,
} from './authority-record.ts';
import type { ClusterClock } from './clock.ts';
import { AddressCards } from './address-cards.ts';
import { EarlierMachines, LEAD } from './legacy-machines.ts';
import { compareKeepers, DEFAULT_ELECTION_TIMING, providerSurface, surfaceIdFor, type ClusterConsumerGate } from './election.ts';
import { Farewells, HEARD_MS } from './removal-notices.ts';
import { GroupCalls } from './group-calls.ts';
import { GroupCopies } from './group-copies.ts';
import { GroupJoining } from './group-joining.ts';
import { GroupRows } from './group-rows.ts';
import { KnownMachines } from './machine-registry.ts';
import { CLOCK_KIND, MachineClocks, type ClockOff } from './machine-clocks.ts';
import { MAX_MACHINE_NAME_CHARS } from './machine-names.ts';
import { MemberWorkers } from './member-workers.ts';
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
import { createEphemeralClusterSecretStore, DisconnectedThereError, LEFT_REASON, SWITCHED_OFF } from './mesh-types.ts';
import { ownAddresses } from './local-addresses.ts';
import { AuthorityEntryIdSchema, MeshPeerIdSchema, MutableAuthorityKindSchema } from './schemas.ts';

export * from './clock.ts';
export * from './group-crypto.ts';
export * from './protocol-envelope.ts';
export * from './authority-record.ts';
export * from './config-replication.ts';
export * from './election.ts';
export * from './group-calls.ts';
export * from './group-copies.ts';
export * from './group-rows.ts';
export * from './mesh-transport.ts';
export * from './job-lease.ts';
export * from './memory-replication.ts';
export * from './session-replication.ts';
export * as settingsInParts from './composite-settings.ts';
export {
  AdmissionBundleSchema,
  AuthorityEntrySchema,
  CandidateNodeIdSchema,
  ConfigReplicaEntrySchema,
  ConfigReplicaStateSchema,
  SignedAuthorityDeltaSchema,
} from './schemas.ts';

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
  return assertSafeServiceBaseUrl(raw, 'the address of the machine');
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

  /** The clock by which this list goes was set. How long ago each machine was heard of stays the same. */
  clockSetForward(by: number): void {
    if (by === 0) return;
    this.db.query('UPDATE mod_cluster_nodes SET last_heartbeat_at = last_heartbeat_at + ? WHERE last_heartbeat_at > 0').run(by);
  }

  setPowerState(id: string, powerState: ClusterNodePowerState): boolean {
    if (!VALID_CLUSTER_POWER_STATES.has(powerState)) {
      throw new Error(`Invalid cluster node powerState: ${String(powerState)}`);
    }
    // A machine that wakes up takes no work when it took none before.
    return this.db.query("UPDATE mod_cluster_nodes SET power_state = ?1, draining = CASE WHEN ?1 = 'draining' THEN 1 ELSE draining END WHERE id = ?2")
      .run(powerState, id).changes > 0;
  }

  setDraining(id: string, draining: boolean): boolean {
    return this.db.query("UPDATE mod_cluster_nodes SET draining = ?, power_state = CASE WHEN power_state = 'draining' THEN 'awake' ELSE power_state END WHERE id = ?")
      .run(draining ? 1 : 0, id).changes > 0;
  }

  listNodes(staleAfterMs = 60_000): ClusterNodeRecord[] {
    const threshold = Math.max(1_000, Math.floor(Number.isFinite(staleAfterMs) ? staleAfterMs : 60_000));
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
      []
    >('SELECT * FROM mod_cluster_nodes ORDER BY load_score ASC, last_heartbeat_at DESC, id ASC').all().map((r) => ({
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
    readonly signal?: AbortSignal | undefined;
    readonly fetchImpl?: typeof fetch | undefined;
    readonly dnsLookupFn?: DnsLookupFn | undefined;
  }): Promise<{ readonly node: ClusterNodeRecord; readonly result: unknown }> {
    const withAddress = new Set(this.listNodes().filter(({ endpoint }) => endpoint).map(({ id }) => id));
    const node = this.routeJob({ requiredCapabilities: input.requiredCapabilities, isNodeAwake: (id) => withAddress.has(id) });
    if (!node) throw new Error('No online non-draining cluster node satisfies requiredCapabilities');
    const dnsLookupFn = input.dnsLookupFn ?? this.dnsLookupFn;
    try {
      const resolved = await resolveSafeServiceDestination(
        node.endpoint,
        `the address of "${node.label}"`,
        { ...(dnsLookupFn ? { dnsLookupFn } : {}), signal: input.signal },
      );
      if (resolved.url.protocol === 'http:') {
        const isPrivateTarget = resolved.addresses.length > 0
          ? resolved.addresses.every((addr) => isRestrictedHost(addr) && !isCloudMetadataHost(addr))
          : isRestrictedHost(resolved.url.hostname) && !isCloudMetadataHost(resolved.url.hostname);
        if (!isPrivateTarget) {
          throw new Error(
            `The key of "${node.label}" is not sent to ${resolved.url.host} without encryption. Use an address with https://.`,
          );
        }
      }
      const { url, addresses } = resolved;
      const result = await callOtherService(requestsToOther({ name: node.label, url, addresses, fetchImpl: input.fetchImpl }), {
        method: input.method,
        params: input.params ?? {},
        token: input.bearerToken,
        signal: input.signal,
        mayHaveArrived,
      });
      return { node, result: { ok: true, result } };
    } catch (err) {
      const said = redactKnownValues(err instanceof Error ? err.message : String(err), [input.bearerToken]);
      throw new Error(err instanceof RefusedThereError ? `${node.label} refused this: ${said}` : said);
    }
  }

  removeNode(id: string): boolean {
    return this.db.query('DELETE FROM mod_cluster_nodes WHERE id = ?').run(id).changes > 0;
  }
}

export interface ListedMachine extends ClusterNodeRecord {
  /** Missing for one that isn't in the group. */
  readonly isConnected?: boolean;
  /** For one that isn't in the group: whether its access token is stored here. */
  readonly hasToken?: boolean;
  /** For one that isn't connected: whether another machine of the group is connected with it. */
  readonly isOn?: boolean;
  /** For one that is off: when any machine of the group last heard of it. */
  readonly lastOnAt?: number;
  /** For one that is off: why it can't be turned on over the network now, and what helps. */
  readonly whyNoWake?: string;
  /** For one of the group that is on: how wrong its clock is, when it is by more than a minute. */
  readonly clockOff?: ClockOff;
}

/** What a machine has to have for a workflow step. */
export interface StepNeeds {
  readonly requiredCapabilities?: readonly string[] | undefined;
  readonly excludeNodeIds?: readonly string[] | undefined;
  /** How long ago a machine may have been heard of last. */
  readonly staleAfterMs?: number | undefined;
  readonly signal?: AbortSignal | undefined;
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
const ADDRESSES_KIND = 'node.addresses';
/** The user has disconnected the machine that hears this. It is the last thing that comes over the link. */
const DISCONNECTING_KIND = 'node.disconnecting';
const LEFT_LEAD_KEY = 'lead.left';
/** Stays with one machine, and isn't spread among them like the others. */
const ASSISTANT = providerSurface('custom', 'assistant');

/** How busy this computer is, from 0 to 100, over the last minute. */
const ownLoad = (): number => Math.min(100, Math.round((loadavg()[0]! / availableParallelism()) * 100));

/** What the user reads when this machine can't listen for the others. */
function listenerRefused(err: unknown, host: string | undefined, port: number | undefined): Error {
  const { code } = err as { readonly code?: unknown };
  const words = code === 'EADDRINUSE'
    ? `Port ${port} is taken by another program on this machine. Choose another one.`
    : code === 'EACCES'
      ? `Port ${port} can't be used by GoodVibes on this machine. Choose one above 1023.`
      : code === 'EADDRNOTAVAIL'
        ? `This machine does not have the address ${host}.`
        : undefined;
  return words ? new Error(words, { cause: err }) : err instanceof Error ? err : new Error(String(err));
}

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
  readonly joining: GroupJoining;
  readonly earlier: EarlierMachines;
  /** What every machine of the group knows. */
  readonly rows: GroupRows;
  readonly copies: GroupCopies;
  /** What the machines have each other do. */
  readonly calls = new GroupCalls((nodeId, askedAt) => this.links.hasAnswered(nodeId, askedAt));
  readonly known: KnownMachines;
  readonly clocks: MachineClocks;
  /** A machine that is there has said something by then when it is asked. */
  readonly answersWithinMs = DEFAULT_ELECTION_TIMING.contestWindowMs;
  /** Called when a machine has come into the group or gone from it, this one too. What it told is still known then. */
  readonly onMembers = new Set<() => void>();
  /** Called when something that the machine screens show has changed. */
  onChanged: (() => void) | undefined;
  /** The machines that can take a workflow step with these needs now, the one to take first at the front. */
  nodesForStep: ((step: StepNeeds) => Promise<readonly string[]>) | undefined;
  private readonly cards: AddressCards;
  private readonly workers: MemberWorkers;
  private readonly farewells: Farewells;
  /** The other machines of the group as of its last change. */
  private knownMembers: readonly string[];
  private toldMembers = '';
  private isLeaving = false;
  private shown = '';
  private wsMesh: WsMeshTransport | null = null;
  private disposed = false;
  private disposePromise: Promise<void> | null = null;
  private readonly links: MeshLinks;
  private readonly dnsLookupFn: DnsLookupFn | undefined;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private unsubEnvelopeLiveness: (() => void) | null = null;
  private readonly stops: Array<() => void> = [];

  constructor(
    db: Database,
    options?: ClusterServiceOptions,
  ) {
    this.dnsLookupFn = options?.dnsLookupFn;
    // The list of the machines goes by the clock of this computer.
    const ownNow = (): number => (options?.clock ?? Date).now();
    this.coordinator = new ClusterCoordinator(db, ownNow, options?.dnsLookupFn);
    const secretStore = options?.secretStore ?? createEphemeralClusterSecretStore();
    this.group = new ClusterGroupRuntime({
      db,
      nodeId: options?.nodeId,
      label: options?.label,
      version: options?.version,
      secretStore,
      clock: options?.clock,
      transport: options?.transport,
      graceWindowMs: options?.graceWindowMs,
      onChanged: () => {
        if (this.disposed) return;
        this.cards.groupChanged();
        this.noticeRemoved();
        this.workers.sync();
        this.tellChanged();
      },
      isDisconnected: (nodeId) => this.links.isClosed(nodeId),
      farewellFor: (attempt) => this.farewells.answer(attempt),
    });
    const { time } = this.group;
    const now = (): number => time.now();
    const leftLead = {
      read: () => db.query<{ value_json: string }, [string]>('SELECT value_json FROM mod_cluster_meta WHERE key = ?').get(LEFT_LEAD_KEY)?.value_json,
      write: (json: string) => db.query('INSERT OR REPLACE INTO mod_cluster_meta (key, value_json) VALUES (?, ?)').run(LEFT_LEAD_KEY, json),
    };
    this.earlier = new EarlierMachines({
      version: this.group.version,
      number: () => this.group.leadNumber(LEAD),
      linkedPeers: () => this.wsMesh?.connectedPeerIds() ?? [],
      isUnheard: (nodeId) => this.links.mayConnect(nodeId),
      isLeading: () => this.group.roles.holds('automation'),
      announceLead: () => this.group.announceLead(LEAD),
      giveUpLead: () => this.group.giveUpLead(LEAD),
      readLeftLead: () => JSON.parse(leftLead.read() ?? 'null'),
      keepLeftLead: (left) => { leftLead.write(JSON.stringify(left)); },
    });
    this.group.leadRules = this.earlier;
    this.farewells = new Farewells({
      nodeId: this.group.nodeId,
      secretStore,
      now,
      groupId: () => {
        const { inGroup, groupId } = this.group.getStatus();
        return inGroup && !this.isLeaving ? groupId : null;
      },
      sign: (payload) => this.group.signAsMember(payload),
      isMember: (nodeId) => this.otherMembers().has(nodeId),
      isInUse: (address) => this.ownAddresses().includes(address)
        || [...this.otherMembers().keys()].some((nodeId) => this.links.addressesOf(nodeId).includes(address)),
      openTransport: () => this.newTransport(),
    });

    this.knownMembers = [...this.otherMembers().keys()];
    this.links = new MeshLinks(db, {
      isInGroup: () => !this.disposed && this.group.getStatus().inGroup,
      knowsOthers: () => this.otherMembers().size > 0,
      isAwaited: () => this.farewells.isAwaited() || this.group.getStatus().removedFrom !== undefined,
      isRevoked: (peerId) => this.group.isMemberRevoked(peerId),
      isListening: () => this.wsMesh?.getListeningInfo() != null,
      listen: (place) => { this.openListener(place); },
      connectedPeerIds: () => this.wsMesh?.connectedPeerIds() ?? [],
      connect: (peer, isAsked) => this.dialPeer(peer, isAsked),
      disconnect: (peerId) => this.wsMesh?.disconnectPeer(peerId),
      ask: (peerId) => this.known.ask(peerId),
      back: (peerId) => this.known.back(peerId),
      changed: () => this.tellChanged(),
      looked: () => { if (!this.disposed) this.known.noticeSilence(); },
    });
    this.cards = new AddressCards({
      nodeId: this.group.nodeId,
      now,
      groupId: () => this.group.getStatus().groupId,
      keyOf: (nodeId) => this.memberKeys().get(nodeId),
      sign: (payload) => this.group.signAsMember(payload),
      send: (card, target) => {
        if (!this.group.hasTransport()) return;
        try {
          this.group.sendEnvelope(ADDRESSES_KIND, card, target);
        } catch {
          // This machine is just leaving its group. Whoever is linked next gets the card then.
        }
      },
      learned: (nodeId, addresses) => {
        this.links.learn(nodeId, addresses);
        this.workers.sync();
      },
    });
    this.workers = new MemberWorkers({
      db,
      group: this.group,
      secretStore,
      now: ownNow,
      addressesOf: (nodeId) => (nodeId === this.group.nodeId ? this.ownAddresses() : this.links.addressesOf(nodeId)),
    });
    this.joining = new GroupJoining({
      db,
      group: this.group,
      secretStore,
      clock: this.group.clock,
      ownAddresses: () => this.ownAddresses(),
      keepLink: (peerId, addresses) => this.links.keep(peerId, addresses),
      cards: () => {
        this.cards.tell(this.ownAddresses());
        return this.cards.all();
      },
      takeCards: (cards) => { for (const card of cards) this.cards.hear(card); },
    });
    this.workers.sync();
    this.rows = new GroupRows(db, () => this.group.nodeId, () => time.stamp());
    this.stops.push(time.hold('rows', (change) => { this.rows.moveTimes(change); }));
    this.copies = new GroupCopies(db, (err) => {
      if (!this.disposed) console.error('What another machine of the group has could not be copied:', err instanceof Error ? err.message : err);
    });
    this.copies.add('group', this.rows);
    const nameOf = (nodeId: string): string => this.coordinator.listNodes().find(({ id }) => id === nodeId)?.label ?? 'That machine';
    this.known = new KnownMachines({
      nodeId: this.group.nodeId,
      rows: this.rows,
      calls: this.calls,
      time,
      isInGroup: () => !this.disposed && this.group.isInGroup(),
      isMember: (nodeId) => this.group.isInGroup() && this.memberKeys().has(nodeId),
      nameOf,
      heardAt: (nodeId) => this.coordinator.listNodes().find(({ id }) => id === nodeId)?.lastHeartbeatAt ?? 0,
      linked: () => this.connectedPeerIds(),
      answering: () => this.answeringPeerIds(),
      isHeard: (nodeId) => this.copies.isHeard('group', nodeId),
      isRefusing: (nodeId) => this.links.isRefusing(nodeId),
    });
    this.clocks = new MachineClocks({
      nodeId: this.group.nodeId,
      rows: this.rows,
      time,
      isInGroup: () => !this.disposed && this.group.isInGroup(),
      others: () => this.otherMemberIds().filter((nodeId) => this.known.isOn(nodeId)),
      nameOf,
    });
    this.stops.push(
      time.onChange((change) => {
        this.coordinator.clockSetForward(setForwardBy(change));
        this.clocks.tell();
        this.tellChanged();
      }),
      this.known.onWays(() => {
        this.clocks.look();
        this.tellChanged();
      }),
      this.rows.onTaken(CLOCK_KIND, () => this.tellChanged()),
    );

    // Refresh worker node liveness whenever verified encrypted mesh traffic arrives from a peer.
    this.unsubEnvelopeLiveness = this.group.onEnvelope((env) => {
      if (this.disposed || !env.senderId) return;
      // Before anything of what it has said is done.
      this.links.heard(env.senderId);
      this.earlier.receive(env);
      if (env.kind === ADDRESSES_KIND) this.cards.hear(env.payload);
      if (env.kind === DISCONNECTING_KIND) this.links.closedByOther(env.senderId);
      // It may have said this before this machine slept, and be off since.
      if (this.links.isUnheard(env.senderId)) return;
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
          // Whether it takes work the group knows itself; this may have been sent before the user changed it.
          const isOutdated = powerState === 'draining' && this.workers.takesWork(env.senderId) !== undefined;
          this.coordinator.heartbeat(env.senderId, loadScore, isOutdated ? undefined : powerState);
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
        // The computer may have changed its network.
        this.cards.tell(this.ownAddresses());
        this.tellNetworkCards();
      }, Math.max(100, Math.floor(intervalMs)));
      unrefTimer(this.heartbeatTimer);
    }
  }

  /** Opens the listener and the links to the other machines again that were open when GoodVibes ended. */
  openLinksAgain(): void {
    this.stops.push(this.group.time.watch());
    this.clocks.tell();
    this.tellNetworkCards();
    this.links.start();
    this.workers.sync();
    this.farewells.start();
  }

  /**
   * Refresh the local worker's heartbeat record (if registered) and broadcast an encrypted
   * `node.heartbeat` frame across the mesh while joined to an active cluster group.
   */
  emitHeartbeatNow(): boolean {
    if (this.disposed) return false;
    const localNodeId = this.group.nodeId;
    try {
      this.coordinator.heartbeat(localNodeId, ownLoad());
    } catch {
      // The database is just being closed.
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
          sentAt: this.group.clock.now(),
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
    if (!trimmed || trimmed === this.group.nodeId) return false;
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

  /** The same after trying once more at this very moment. */
  reachPeer(peerId: string): Promise<void> {
    return this.links.reach(peerId);
  }

  /** Links with that machine at this very moment, and gives whether it is there. */
  meetPeer(peerId: string): Promise<boolean> {
    return this.links.meet(peerId);
  }

  /** How often this machine was asleep, or stood still for so long that the others may have taken it for off. */
  timesAsleep(): number {
    return this.links.timesAsleep();
  }

  /** Whether a connection to that machine is open, also one over which nothing has come for a while. */
  hasLinkTo(peerId: string): boolean {
    return this.wsMesh?.connectedPeerIds().includes(peerId) === true;
  }

  /** Whether such a connection is there, and nothing has proved yet that it still holds since this machine was asleep. */
  isUnheard(peerId: string): boolean {
    return this.links.isUnheard(peerId);
  }

  /** The machines that are connected and have been heard of lately; one that is frozen keeps its connection open. */
  connectedPeerIds(): string[] {
    return this.wsMesh?.connectedPeerIds().filter((peerId) => !this.links.isSilent(peerId)) ?? [];
  }

  /** Those of them that would still have what they lead, so one of them that is asked now answers. */
  answeringPeerIds(): string[] {
    return this.connectedPeerIds().filter((peerId) => !this.links.isSilent(peerId, DEFAULT_ELECTION_TIMING.peerTimeoutMs));
  }

  private newTransport(): WsMeshTransport {
    return new WsMeshTransport(undefined, this.dnsLookupFn, { nowFn: () => this.group.clock.elapsed() });
  }

  private ensureWsMesh(): WsMeshTransport {
    if (this.disposed) {
      throw new Error(SWITCHED_OFF);
    }
    if (!this.wsMesh) {
      const created = this.newTransport();
      // Before the group hears of it: whoever it tells asks whether that machine may be linked again.
      created.onPeerDisconnected((peerId) => {
        this.links.disconnected(peerId);
        this.earlier.lost(peerId);
        this.copies.lost(peerId);
        this.calls.lost(peerId);
        if (!this.disposed) this.known.lost(peerId);
      });
      try {
        this.group.attachTransport(created);
      } catch (err) {
        created.dispose();
        throw err;
      }
      this.wsMesh = created;
      created.onPeerAuthenticated((peerId) => {
        this.links.connected(peerId);
        this.noteOn(peerId);
        // The other machine is to see at once that this one is there, and which version it has before it hears who leads.
        this.emitHeartbeatNow();
        this.earlier.linked(peerId);
        this.cards.tell(this.ownAddresses());
        this.cards.greet(peerId);
        this.clocks.tell();
        this.copies.met(peerId);
        this.known.met(peerId);
        void this.copies.untilHeard('group', peerId).then(() => { if (!this.disposed) this.known.heard(); });
        this.group.announceLeads();
        // It may be the first of a group that has just been made.
        this.tellNetworkCards();
      });
      this.links.watch();
    }
    return this.wsMesh;
  }

  /** A machine that is linked is on, also before it has said anything. What it said last may be that it goes to sleep. */
  private noteOn(peerId: string): void {
    const isAsleep = this.coordinator.listNodes().some(({ id, powerState }) => id === peerId && powerState === 'sleeping');
    this.coordinator.heartbeat(peerId, undefined, isAsleep ? 'awake' : undefined);
  }

  /** Where the others reach this machine, or would if it listened for them. */
  private ownAddresses(): string[] {
    const { place, port } = this.links.listenState();
    return ownAddresses(place && isForOthers(place.host) ? place.host : ANY_ADDRESS, port);
  }

  listenMesh(options?: WsMeshListenOptions): WsMeshListeningInfo {
    const keep = (info: WsMeshListeningInfo): void => {
      this.links.keepListening(info);
      this.cards.tell(this.ownAddresses());
    };
    // Those that are connected hear of a new place before the old one closes.
    const info = this.openListener(options, keep);
    keep(info);
    return info;
  }

  /** The machines that connected to this one lose their link; those this one connects to keep it. */
  stopListening(): void {
    this.links.stopListening();
    this.wsMesh?.stopListening();
  }

  private openListener(options?: WsMeshListenOptions, tellMoved?: (info: WsMeshListeningInfo) => void): WsMeshListeningInfo {
    if (this.disposed) {
      throw new Error(SWITCHED_OFF);
    }
    const mesh = this.ensureWsMesh();
    const { host, port } = options ?? {};
    try {
      return mesh.listen({ host, port, localNodeId: options?.localNodeId ?? this.group.nodeId }, tellMoved);
    } catch (err) {
      // It goes back to where it listened before.
      this.links.watch();
      throw listenerRefused(err, host, port);
    }
  }

  /** Connects to a machine, now and again whenever the link is lost, until `disconnectMeshPeer`. Without an address at those it gave itself. */
  connectMeshPeer(peer: { readonly peerId: string; readonly url?: string | undefined }): Promise<void> {
    return this.links.open(peer);
  }

  private async dialPeer(peer: WsMeshPeerConfig, isAsked: boolean): Promise<void> {
    if (this.disposed) {
      throw new Error(SWITCHED_OFF);
    }
    if (this.group.isMemberRevoked(peer.peerId)) {
      throw new Error('That machine was removed from the group. Let it in again first.');
    }
    const mesh = this.ensureWsMesh();
    await mesh.connectPeer(peer, { localNodeId: this.group.nodeId, saysWhatIsThere: isAsked });
    if (this.disposed || this.wsMesh !== mesh) {
      mesh.disconnectPeer(peer.peerId);
      throw new Error(
        this.disposed ? SWITCHED_OFF : 'The links between the machines were closed meanwhile. Connect to it again.',
      );
    }
  }

  disconnectMeshPeer(peerId: string): void {
    try {
      // It may have no way to this machine, and would take it for one that is off.
      if (this.hasLinkTo(peerId)) this.group.sendEnvelope(DISCONNECTING_KIND, {}, peerId);
    } catch {
      // This machine is just leaving its group. That one hears it when it connects to this one.
    }
    this.links.close(peerId);
    this.wsMesh?.disconnectPeer(peerId);
  }

  /** Enters a machine that takes work by hand; one of the group is not in the list twice. */
  registerWorker(input: Parameters<ClusterCoordinator['registerNode']>[0]): ClusterNodeRecord {
    const entered = this.coordinator.registerNode(input);
    this.workers.sync(true);
    this.tellChanged();
    const nodes = this.coordinator.listNodes();
    return nodes.find(({ id }) => id === entered.id) ?? nodes.find(({ endpoint }) => endpoint === entered.endpoint) ?? entered;
  }

  /**
   * Those that take work or could. One that was just turned off still counts as there for a minute, but isn't connected.
   * One that was entered by hand takes only workflow steps, and only with its access token.
   */
  listMachines(staleAfterMs?: number): ListedMachine[] {
    const others = this.otherMembers();
    return this.coordinator.listNodes(staleAfterMs).map((listed) => {
      const clockOff = this.clocks.offOf(listed.id);
      const node = { ...listed, ...(clockOff ? { clockOff } : {}) };
      if (node.id === this.group.nodeId) return node;
      if (!others.has(node.id)) return { ...node, hasToken: this.workers.hasToken(node.id) };
      if (this.isPeerReachableOnMesh(node.id)) return { ...node, isConnected: true };
      if (this.known.isUp(node.id)) return { ...node, isConnected: false, isOn: true };
      const lastOnAt = this.known.lastOnAt(node.id);
      const whyNoWake = this.known.whyNoWake(node.id);
      return { ...node, isConnected: false, isOn: false, ...(lastOnAt ? { lastOnAt } : {}), ...(whyNoWake ? { whyNoWake } : {}) };
    });
  }

  /** The machine that a workflow step with these needs would go to now. */
  async machineForStep(step: StepNeeds): Promise<ListedMachine | null> {
    const [first] = await this.nodesForStep?.(step) ?? [];
    return this.listMachines().find(({ id }) => id === first) ?? null;
  }

  private tellNetworkCards(): void {
    void this.known.tellCards().catch(() => {
      // The database is just being closed. It is told with the next start.
    });
  }

  /** Whether a machine takes work from the others: for one of the group on all of its machines, for another one here. */
  setTakesWork(nodeId: string, takesWork: boolean): boolean {
    const isKnown = this.workers.setTakesWork(nodeId, takesWork) || this.coordinator.setDraining(nodeId, !takesWork);
    this.tellChanged();
    return isKnown;
  }

  /** Gives a machine of the group a name, on all of its machines; without one it is called after its computer again. */
  renameMachine(nodeId: string, name: string): string {
    const given = this.workers.rename(nodeId, name);
    this.tellChanged();
    return given;
  }

  removeWorker(nodeId: string): boolean {
    const name = this.workers.nameOfMember(nodeId);
    if (name !== undefined) {
      throw new Error(`${name} is in the group and stays in this list as long as it is. Turn off "Takes work from the others" to give it none.`);
    }
    const isRemoved = this.coordinator.removeNode(nodeId);
    if (isRemoved) this.workers.dropToken(nodeId);
    this.tellChanged();
    return isRemoved;
  }

  /** Leaves the group. The others hear of it at once, or as soon as one of them can be reached or asks for this machine. */
  async leaveGroup(): Promise<void> {
    const others = [...this.otherMembers()].map(([id, publicPem]) => ({ id, publicPems: [publicPem], addresses: [...this.links.addressesOf(id)] }));
    this.isLeaving = true;
    try {
      await this.group.leaveGroup((goodbye) => this.farewells.left(goodbye, others, (peerId, notice) => this.tellLinked(peerId, notice)));
    } finally {
      this.isLeaving = false;
    }
    this.links.closeAll();
  }

  /** Whether a linked machine has heard this: it closes its link then. */
  private tellLinked(peerId: string, notice: string): Promise<boolean> {
    const mesh = this.wsMesh;
    if (!mesh?.connectedPeerIds().includes(peerId)) return Promise.resolve(false);
    return new Promise((resolve) => {
      const settle = (hasHeard: boolean): void => {
        clearTimeout(timer);
        stopWaiting();
        resolve(hasHeard);
      };
      const timer = setTimeout(() => settle(false), HEARD_MS);
      const stopWaiting = mesh.onPeerDisconnected((closed, isBroken) => { if (closed === peerId) settle(!isBroken); });
      mesh.send(peerId, notice);
    });
  }

  /** The machines of the group with the keys by which it knows them. */
  private memberKeys(): Map<string, string> {
    return new Map(this.group.listMembers().filter(({ revoked }) => !revoked).map(({ nodeId, identityPublicPem }) => [nodeId, identityPublicPem]));
  }

  private otherMembers(): Map<string, string> {
    const others = this.memberKeys();
    others.delete(this.group.nodeId);
    return others;
  }

  /** A machine that was removed from the group while it was away doesn't know it yet. */
  private noticeRemoved(): void {
    const others = this.otherMembers();
    const members = JSON.stringify([this.group.isInGroup(), ...[...others.keys()].sort()]);
    if (members !== this.toldMembers) {
      this.toldMembers = members;
      for (const listener of [...this.onMembers]) listener();
    }
    for (const nodeId of this.knownMembers) {
      if (others.has(nodeId)) continue;
      this.copies.forget(nodeId);
      this.rows.forgetMachine(nodeId);
      this.workers.dropToken(nodeId);
      const tombstones = this.group.tombstonesOf(nodeId);
      if (tombstones[0]?.revoked?.reason !== LEFT_REASON) this.farewells.removed(nodeId, tombstones, this.links.addressesOf(nodeId));
    }
    this.knownMembers = [...others.keys()];
  }

  /** The other machines of the group, also those that are off. */
  otherMemberIds(): readonly string[] {
    return this.group.isInGroup() ? [...this.otherMembers().keys()] : [];
  }

  /** From now on this machine is one of those that may have the assistant. */
  shareAssistant(gate: Required<Pick<ClusterConsumerGate, 'start' | 'stop' | 'rules'>>): void {
    this.group.registerGate({ id: 'assistant', surface: ASSISTANT, ...gate });
  }

  /** The machine that has the assistant, as far as this one hears of it. */
  assistantHolder(): string | undefined {
    return this.group.leadOf(surfaceIdFor(ASSISTANT));
  }

  /** The same, or the machine that is to have it while nobody has. */
  assistantHolderOrNext(): string | undefined {
    return this.group.leadOrNextOf(surfaceIdFor(ASSISTANT));
  }

  /** Below 0 when the first of two machines that both have the assistant keeps it. It is the one the election settles on too. */
  compareAssistantKeepers(...both: [a: Parameters<typeof compareKeepers>[0], b: Parameters<typeof compareKeepers>[1]]): number {
    return compareKeepers(...both, surfaceIdFor(ASSISTANT));
  }

  /** Nobody has the assistant, and this machine may be ready for it by now. */
  seekAssistant(): void {
    this.group.lookAgainAtLead(surfaceIdFor(ASSISTANT));
  }

  /** Before this machine ends: another one has it from now on. */
  giveUpAssistant(): void {
    this.group.giveUpLead(surfaceIdFor(ASSISTANT));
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

  private tellChanged(): void {
    if (this.disposed) return;
    this.links.watch();
    const { inGroup, groupName } = this.group.getStatus();
    const { droppedOversizedFrames: _, ...mesh } = this.getMeshStatus();
    const members = this.group.listMembers().map(({ nodeId, label, version, revoked }) => [nodeId, label, version, revoked]);
    const workers = this.listMachines().map(({ id, label, draining, isOn, lastOnAt, whyNoWake, clockOff }) => (
      [id, label, draining, isOn, lastOnAt, whyNoWake, clockOff?.by, clockOff?.than].join('\n'))).sort();
    const shown = JSON.stringify([inGroup, groupName, members, workers, mesh]);
    if (shown === this.shown) return;
    this.shown = shown;
    this.onChanged?.();
  }

  getMeshStatus(): {
    readonly listening: WsMeshListeningInfo | null;
    /** Whether the other machines are to reach this one, and at which port they do or would. */
    readonly reachable: { readonly isOn: boolean; readonly port: number; /** Why they can't although they are to. */ readonly problem?: string | undefined };
    readonly connectedPeers: readonly string[];
    /** The machines this one connects to and can't reach right now. It keeps trying. */
    readonly waitingPeers: readonly string[];
    /** Those the user has disconnected here. They stay so until `cluster.mesh.connectPeer`. */
    readonly disconnectedPeers: readonly string[];
    /** Those on which the user has disconnected this one, until it is connected there again. */
    readonly disconnectedThere: readonly string[];
    readonly droppedOversizedFrames: number;
  } {
    const connectedPeers = this.connectedPeerIds();
    const { place, port, problem } = this.links.listenState();
    return {
      listening: this.wsMesh?.getListeningInfo() ?? null,
      reachable: { isOn: place !== undefined && isForOthers(place.host), port, ...(problem ? { problem } : {}) },
      connectedPeers,
      waitingPeers: this.links.waitingFor(connectedPeers),
      disconnectedPeers: this.links.closedPeers(),
      disconnectedThere: this.links.closedPeersThere(connectedPeers),
      droppedOversizedFrames: this.wsMesh?.getDroppedOversizedFrames() ?? 0,
    };
  }

  dispose(): Promise<void> {
    if (this.disposePromise) return this.disposePromise;
    this.disposed = true;
    for (const stop of this.stops) stop();
    this.links.stop();
    this.farewells.stop();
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
  'cluster.group.request',
  'cluster.group.admit',
  'cluster.group.join',
  'cluster.group.forget',
  'cluster.group.rotateKeys',
  'cluster.group.rename',
  'cluster.group.renameMachine',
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
      throw new Error(SWITCHED_OFF);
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
        throw new Error(SWITCHED_OFF);
      }
      created.openLinksAgain();
    }
    return service;
  };

  return defineModule({
    manifest: {
      id: 'mod-cluster',
      name: 'Multi-Node Cluster',
      version: '4.7.1',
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
        'mod_cluster_fencing_tokens',
        'mod_cluster_job_leases',
        'mod_cluster_job_claims',
        'mod_cluster_rows',
        'mod_cluster_marks',
        'mod_cluster_copied',
      ]);
      getService().onChanged = () => ctx.listChanged?.('machines');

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
        handler: async (p, call) => getService().coordinator.dispatchJob({ ...p, signal: call?.signal }),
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
        handler: async (p) => getService().registerWorker(p),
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
        description: 'Say whether a machine takes work from the others, for all machines of the group',
        inputSchema: z.object({ id: z.string().trim().min(1), draining: z.boolean() }).strict(),
        handler: async (p) => ({ ok: getService().setTakesWork(p.id, !p.draining) }),
      });
      ctx.registerRpc({
        method: 'cluster.listNodes',
        riskClass: 'read',
        description: 'List the machines of the group and those entered by hand, with whether they are there and take work',
        inputSchema: z.object({ staleAfterMs: z.number().int().positive().optional() }).strict().optional(),
        handler: async (p) => ({ nodes: getService().listMachines(p?.staleAfterMs), thisId: getService().group.nodeId }),
      });
      ctx.registerRpc({
        method: 'cluster.routeJob',
        riskClass: 'read',
        description: 'Say which machine a workflow step that needs these capabilities would go to now',
        inputSchema: z.object({
          requiredCapabilities: z.array(z.string()).optional(),
          staleAfterMs: z.number().int().positive().optional(),
        }).strict().optional(),
        handler: async (p, call) => ({ node: await getService().machineForStep({ ...p, signal: call?.signal }) }),
      });
      ctx.registerRpc({
        method: 'cluster.removeNode',
        riskClass: 'admin',
        description: 'Remove a cluster worker node',
        inputSchema: z.object({ id: z.string().trim().min(1) }).strict(),
        handler: async (p) => ({ removed: getService().removeWorker(p.id) }),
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
        handler: async (p) => getService().joining.create(p),
      });
      ctx.registerRpc({
        method: 'cluster.group.request',
        riskClass: 'admin',
        description: 'Give the text with which this machine asks a machine of a group to let it in',
        inputSchema: z.object({}).strict().optional(),
        handler: async () => getService().joining.request(),
      });
      ctx.registerRpc({
        method: 'cluster.group.admit',
        riskClass: 'admin',
        description: 'Let the machine that made this request into the group with the join key, and give the text with which it joins',
        inputSchema: z.object({ request: z.string(), joinKey: z.string() }).strict(),
        handler: async (p) => getService().joining.admit(p),
      });
      ctx.registerRpc({
        method: 'cluster.group.join',
        riskClass: 'admin',
        description: 'Join the group that answered the request of this machine',
        inputSchema: z.object({ answer: z.string(), joinKey: z.string() }).strict(),
        handler: async (p) => getService().joining.join(p),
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
        method: 'cluster.group.renameMachine',
        riskClass: 'admin',
        description: 'Give a machine of the group a name of its own, for all of its machines; an empty one calls it after its computer again',
        inputSchema: z.object({ id: z.string().trim().min(1), name: z.string().trim().max(MAX_MACHINE_NAME_CHARS) }).strict(),
        handler: async (p) => ({ name: getService().renameMachine(p.id, p.name) }),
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
        description: 'Connect to a machine of the group, at an address (SSRF-validated) or where it said it can be reached',
        inputSchema: z.object({
          peerId: MeshPeerIdSchema,
          url: z.string().trim().min(1).optional(),
        }).strict(),
        handler: async (p) => {
          const isDisconnectedThere = await getService().connectMeshPeer(p).then(() => false, (err: unknown) => {
            if (err instanceof DisconnectedThereError) return true;
            throw err;
          });
          const { connectedPeers: peers } = getService().getMeshStatus();
          return { connected: peers.includes(p.peerId), peers, ...(isDisconnectedThere ? { isDisconnectedThere } : {}) };
        },
      });
      ctx.registerRpc({
        method: 'cluster.mesh.disconnectPeer',
        riskClass: 'admin',
        description: 'Disconnect a machine of the group, until it is connected again here',
        inputSchema: z.object({ peerId: MeshPeerIdSchema }).strict(),
        handler: async (p) => {
          getService().disconnectMeshPeer(p.peerId);
          return { ok: true };
        },
      });
      ctx.registerRpc({
        method: 'cluster.mesh.stop',
        riskClass: 'admin',
        description: 'Stop listening for the other machines; the connections this machine opened itself stay',
        inputSchema: z.object({}).strict().optional(),
        handler: async () => {
          getService().stopListening();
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
