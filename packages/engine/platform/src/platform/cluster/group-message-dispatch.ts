import type { AuthoritySync } from './authority-sync.js';
import { CONFIG_MESSAGE_TYPES, type ConfigReplicationService } from './config-replication.js';
import { isValidGroupId, signWithIdentity, verifyWithIdentity } from './group-crypto.js';
import { GROUP_MESSAGE_TYPES } from './group-membership.js';
import type { ClusterGroupRuntimeOptions, DiscoveredGroup } from './group-runtime-types.js';
import { DEFAULT_GROUP_DISPLAY_NAME, isCurrentMember, normalizeDisplayName, type GroupStateDocument } from './group-state.js';
import type { GroupKeyMaterial, GroupKeyring } from './group-store.js';
import { tenantSigningBytes, type GroupTenant, type GroupTenantHost } from './group-tenants.js';
import type { GroupWireRouter } from './group-transport.js';
import type { ClusterIngressWork } from './ingress-work.js';
import { encodeEnvelope, type ClusterEnvelope } from './protocol-envelope.js';

/** Foreign groups remembered at once. Beacons are unauthenticated, so the list must not grow with them. */
const MAX_DISCOVERED_GROUPS = 32;

export interface GroupMessageDispatchHost {
  readonly options: ClusterGroupRuntimeOptions;
  readonly getRouter: () => GroupWireRouter;
  readonly getSync: () => AuthoritySync;
  readonly getReplication: () => ConfigReplicationService | null;
  readonly getIncoming: () => ClusterIngressWork;
  readonly getMaterial: () => GroupKeyMaterial | null;
  readonly getState: () => GroupStateDocument | null;
  readonly getKeyringInstance: () => GroupKeyring | null;
  readonly isAcceptingMessages: () => boolean;
  readonly isStoppingOrTransitioning: () => boolean;
  readonly runGroupWork: (work: () => Promise<void> | undefined) => Promise<void>;
  readonly notifyGroupChanged: () => void;
}

/**
 * Inbound and outbound group-key-signed datagrams, beacons, roster gossip,
 * tenant dispatch, and nearby-group discovery for ClusterGroupRuntime.
 */
export class GroupMessageDispatcher {
  private readonly discovered = new Map<string, DiscoveredGroup>();
  /**
   * When each member was last heard, by this process. Kept in memory: writing
   * it into the roster rewrote the roster file on every beacon.
   */
  private readonly lastHeard = new Map<string, number>();
  /** Group tenants by the message type they own (group-tenants.ts). */
  private readonly tenants = new Map<string, GroupTenant>();
  private readonly memberHeardListeners = new Set<(nodeId: string) => void>();

  constructor(private readonly host: GroupMessageDispatchHost) {}

  /** When this process last heard `nodeId` over the group, or null if it has not since it started listening. */
  lastHeardFrom(nodeId: string): number | null {
    return this.lastHeard.get(nodeId) ?? null;
  }

  lastHeardMap(): ReadonlyMap<string, number> {
    return this.lastHeard;
  }

  clearLastHeard(): void {
    this.lastHeard.clear();
  }

  pruneLastHeard(state: GroupStateDocument): void {
    for (const nodeId of this.lastHeard.keys()) if (!isCurrentMember(state, nodeId)) this.lastHeard.delete(nodeId);
  }

  pruneDiscovered(now: number): void {
    for (const [groupId, entry] of this.discovered) {
      if (now - entry.lastSeenAt > 10 * 60 * 1_000) this.discovered.delete(groupId);
    }
  }

  /** The groups other machines announce; the group this machine is in is not one to join, so it is left out. */
  groupsOnTheNetwork(): readonly DiscoveredGroup[] {
    const own = this.host.getMaterial()?.groupId;
    return [...this.discovered.values()].filter((group) => group.groupId !== own).sort((a, b) => b.lastSeenAt - a.lastSeenAt);
  }

  async sendGroupMessage(
    type: string,
    body: Record<string, unknown>,
    surfaceId: string | null = null,
    propagateFailure = false,
  ): Promise<void> {
    const router = this.host.getRouter();
    const keyring = this.host.getKeyringInstance();
    if (!keyring) return;
    try {
      await router.sendRaw(encodeEnvelope(
        {
          type,
          nodeId: this.host.options.nodeId,
          nodeVersion: this.host.options.version,
          seq: router.nextSeq(),
          ts: this.host.options.clock.now(),
          surfaceId,
          body,
        },
        keyring,
      ));
    } catch (error) {
      this.host.options.logger.warn('cluster: a group message could not be sent', {
        type,
        error: error instanceof Error ? error.message : String(error),
      });
      if (propagateFailure) throw error;
    }
  }

  /**
   * Advertise this group.
   *
   * Carries the group id, the group's name, how many machines are in it, and
   * this node's build, and NOTHING else. No surfaces, no configuration, no
   * hostname, no username, no key.
   */
  async sendBeacon(): Promise<void> {
    if (this.host.isStoppingOrTransitioning()) return;
    const state = this.host.getState();
    if (!this.host.getMaterial() || !state) return;
    await this.sendGroupMessage(GROUP_MESSAGE_TYPES.beacon, {
      displayName: state.displayName,
      nodeCount: state.members.length,
    });
  }

  /**
   * Gossip this machine's settings and authority-record heads, signed with the
   * group key. A member whose copy differs exchanges with this one (a missed
   * change, a healed split). Membership is not in it: that is the record's.
   */
  async sendRoster(): Promise<void> {
    if (!this.host.getState()) return;
    const authorityHead = this.host.getSync().head();
    const replication = this.host.getReplication();
    await this.sendGroupMessage(GROUP_MESSAGE_TYPES.roster, {
      configRevision: replication?.replica.revision ?? 0,
      ...(replication ? { configDigest: replication.digest } : {}),
      ...(authorityHead ? { authorityRevision: authorityHead.revision, authorityDigest: authorityHead.digest } : {}),
    });
  }

  onGroupMessage(envelope: ClusterEnvelope): void {
    if (!this.host.isAcceptingMessages()) return;
    const state = this.host.getState();
    // Every datagram that verified under the group key is proof of life.
    if (state && envelope.groupId === state.groupId && isCurrentMember(state, envelope.nodeId)) {
      const now = this.host.options.clock.now();
      const before = this.lastHeard.get(envelope.nodeId);
      this.lastHeard.set(envelope.nodeId, now);
      // Heard after silence (or for the first time): a tenant may want to ask it for its state.
      if (envelope.nodeId !== this.host.options.nodeId && (before === undefined || now - before > this.tenantSilenceMs())) {
        for (const listener of [...this.memberHeardListeners]) {
          try { listener(envelope.nodeId); } catch { /* a tenant's listener never stops the group layer */ }
        }
        // A machine heard again (or for the first time) is no longer "not heard": the lists showing it read again.
        this.host.notifyGroupChanged();
      }
    }
    this.host.getIncoming().admit(() => this.host.runGroupWork(() => this.handleGroupMessage(envelope)));
  }

  private async handleGroupMessage(envelope: ClusterEnvelope): Promise<void> {
    if (envelope.groupId !== this.host.getMaterial()?.groupId) return;
    switch (envelope.type) {
      case GROUP_MESSAGE_TYPES.beacon:
        // Liveness only, already noted in onGroupMessage; nothing is written.
        return;
      case GROUP_MESSAGE_TYPES.roster:
        await this.onRoster(envelope);
        return;
      case CONFIG_MESSAGE_TYPES.snapshotPart:
      case CONFIG_MESSAGE_TYPES.snapshot:
      case CONFIG_MESSAGE_TYPES.delta:
      case CONFIG_MESSAGE_TYPES.request:
        await this.host.getReplication()?.handle(envelope);
        return;
      default: {
        const tenant = this.tenants.get(envelope.type);
        if (tenant) {
          await this.deliverToTenant(tenant, envelope);
          return;
        }
        this.host.options.logger.debug('cluster: ignored an unrecognised group message', { type: envelope.type });
      }
    }
  }

  /**
   * A tenant message reaches its tenant only from a current member other than
   * this machine, addressed to everyone or to this machine, with an identity
   * signature that verifies against the key the group record holds for the
   * member it claims to be from.
   */
  private async deliverToTenant(tenant: GroupTenant, envelope: ClusterEnvelope): Promise<void> {
    const state = this.host.getState();
    if (!state || envelope.nodeId === this.host.options.nodeId || !isCurrentMember(state, envelope.nodeId)) return;
    const to = envelope.body['to'];
    if (to !== undefined && to !== this.host.options.nodeId) return;
    const member = state.members.find((candidate) => candidate.nodeId === envelope.nodeId);
    const signature = envelope.body['idSig'];
    if (!member || typeof signature !== 'string'
      || !verifyWithIdentity(member.identityKey, tenantSigningBytes(envelope.groupId, envelope.type, envelope.nodeId, envelope.ts, envelope.seq, envelope.body), signature)) {
      this.host.options.logger.debug('cluster: dropped a group tenant message whose sender could not be verified', { type: envelope.type, nodeId: envelope.nodeId });
      return;
    }
    try {
      await tenant.handle(envelope, { nodeId: envelope.nodeId });
    } catch (error) {
      this.host.options.logger.warn('cluster: a group tenant could not handle a message', { type: envelope.type, error: error instanceof Error ? error.message : String(error) });
    }
  }

  /** A member silent through three of its beacons or roster gossips reads as unreachable to tenants. */
  private tenantSilenceMs(): number {
    return Math.max(5_000, 3_000 * Math.max(this.host.options.settings.beaconSeconds, this.host.options.settings.rosterGossipSeconds));
  }

  /** The host group tenants use (group-tenants.ts): identity-signed messages on this group's channel. */
  tenantHost(): GroupTenantHost {
    return {
      selfNode: this.host.options.nodeId,
      silenceMs: this.tenantSilenceMs(),
      register: (tenant) => {
        for (const type of tenant.types) if (this.tenants.has(type)) throw new Error(`cluster: ${type} already has a tenant`);
        const disown = this.host.getRouter().ownTypes(tenant.types);
        for (const type of tenant.types) this.tenants.set(type, tenant);
        return () => {
          disown();
          for (const type of tenant.types) if (this.tenants.get(type) === tenant) this.tenants.delete(type);
        };
      },
      send: async (type, body, to) => {
        const keyring = this.host.getKeyringInstance();
        const material = this.host.getMaterial();
        if (!keyring || !material || !this.tenants.has(type)) return;
        const router = this.host.getRouter();
        const seq = router.nextSeq();
        const ts = this.host.options.clock.now();
        const unsigned = { ...body, ...(to !== undefined ? { to } : {}) };
        const idSig = signWithIdentity(material.node.identity, tenantSigningBytes(material.groupId, type, this.host.options.nodeId, ts, seq, unsigned));
        await router.sendRaw(encodeEnvelope({
          type,
          nodeId: this.host.options.nodeId,
          nodeVersion: this.host.options.version,
          seq,
          ts,
          surfaceId: null,
          body: { ...unsigned, idSig },
        }, keyring));
      },
      isCurrentMember: (nodeId) => {
        const state = this.host.getState();
        return state !== null && isCurrentMember(state, nodeId);
      },
      lastHeardFrom: (nodeId) => this.lastHeardFrom(nodeId),
      onMemberHeard: (listener) => {
        this.memberHeardListeners.add(listener);
        return () => { this.memberHeardListeners.delete(listener); };
      },
    };
  }

  private async onRoster(envelope: ClusterEnvelope): Promise<void> {
    const state = this.host.getState();
    if (!state || !isCurrentMember(state, envelope.nodeId)) return;
    await this.host.getReplication()?.notePeerReplica(envelope.nodeId, envelope.body['configRevision'], envelope.body['configDigest']);
    this.host.getSync().notePeerHead(envelope.nodeId, envelope.body['authorityRevision'], envelope.body['authorityDigest']);
  }

  /**
   * Note a group seen on the network.
   *
   * Nothing here is authenticated and nothing here causes this node to act, it
   * populates a list the operator chooses from and that is all.
   */
  recordDiscoveredGroup(groupId: string, body: Record<string, unknown>, version: string): void {
    // Anyone on the network can send a beacon, so a group id that is not the
    // established shape is dropped, and the list holds a bounded number of them.
    if (!isValidGroupId(groupId)) return;
    const displayName = normalizeDisplayName(body['displayName'], DEFAULT_GROUP_DISPLAY_NAME);
    const nodeCount = typeof body['nodeCount'] === 'number' && Number.isFinite(body['nodeCount'])
      ? Math.max(0, Math.trunc(body['nodeCount']))
      : 0;
    const before = this.discovered.get(groupId);
    // A group newly heard, renamed or grown is told to the group-changed listeners (the Nearby groups list reads again);
    // a beacon that changes nothing is not.
    const changed = !before || before.displayName !== displayName || before.nodeCount !== nodeCount;
    if (!this.discovered.has(groupId) && this.discovered.size >= MAX_DISCOVERED_GROUPS) {
      let oldest: DiscoveredGroup | undefined;
      for (const entry of this.discovered.values()) if (!oldest || entry.lastSeenAt < oldest.lastSeenAt) oldest = entry;
      if (oldest) this.discovered.delete(oldest.groupId);
    }
    this.discovered.set(groupId, {
      groupId,
      displayName,
      nodeCount,
      version,
      lastSeenAt: this.host.options.clock.now(),
    });
    if (changed) this.host.notifyGroupChanged();
  }
}
