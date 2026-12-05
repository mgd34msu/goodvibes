/**
 * group-runtime.ts, the live group: beacons, gossip, admissions, rotation.
 *
 * One instance per daemon. It owns the datagram socket, coordinates membership
 * persistence (`group-membership-store.ts`), key rotation (`group-key-rotation.ts`),
 * datagram/tenant dispatch (`group-message-dispatch.ts`), and config replication
 * (`group-replication-bridge.ts`).
 */
import { join } from 'node:path';
import { summarizeError } from '../utils/error-display.js';
import type { AnyAuthorityEntry, AuthorityHead } from './authority-record.js';
import { openAuthorityRecordFile, type AuthorityDroppedReport, type AuthorityRecordFile } from './authority-record-file.js';
import { AuthoritySync } from './authority-sync.js';
import type { ConfigReplicaDocument, ReplicaAct } from './config-replica.js';
import type { ConfigReplicationService, ConfigReplicationStatus } from './config-replication.js';
import { isReplicatedConfigPath } from './config-replication-policy.js';
import { GroupAdmissionService, type AdmissionOutcome } from './group-admissions.js';
import type { GroupConfigChanges } from './group-config-changes.js';
import {
  buildGrantContents,
  collectEpochSecrets,
  prepareGroupRevocation,
  recordAdmissionChange,
  rotateGroupKeyMaterial,
  selectDesignatedMember,
} from './group-key-rotation.js';
import { GroupMembershipStore } from './group-membership-store.js';
import { GroupMessageDispatcher } from './group-message-dispatch.js';
import { createGroupReplicationServices } from './group-replication-bridge.js';
import {
  GroupKeyNotSavedError,
  type ClusterGroupRuntimeOptions,
  type DiscoveredGroup,
  type GroupMembershipState,
  type MembershipRecordStep,
  type RevocationPlan,
  type RotationResult,
  type SurfaceHolding,
} from './group-runtime-types.js';
import { keyRotationMs } from './group-settings.js';
import {
  DEFAULT_GROUP_DISPLAY_NAME,
  isCurrentMember,
  normalizeDisplayName,
  originAdmission,
  type GroupStateDocument,
} from './group-state.js';
import { GroupStateOwner } from './group-state-owner.js';
import {
  GROUP_HELD_CONFIG_FILENAME,
  GROUP_REMOVAL_FILENAME,
  GROUP_REPLICA_FILENAME,
  sweepKeyHistory,
  type GroupKeyMaterial,
  type GroupKeyRecord,
  type GroupRemovalNote,
} from './group-store.js';
import type { GroupTenantHost } from './group-tenants.js';
import { GroupWireRouter } from './group-transport.js';
import { ClusterIngressWork } from './ingress-work.js';
import { ClusterMembershipOperationError, ClusterMembershipOperations, type ClusterMembershipOperation } from './membership-operation.js';
import { ClusterOwnedLifecycle, ClusterPeriodicTasks } from './owned-lifecycle.js';
import { isWireSurfaceId, type ClusterKeyring } from './protocol-envelope.js';
import type { ClusterElectionTiming, ClusterTransport } from './types.js';

export { GroupKeyNotSavedError };
export type {
  ClusterGroupRuntimeOptions,
  DiscoveredGroup,
  GroupMembershipState,
  MembershipRecordStep,
  RevocationPlan,
  RotationResult,
  SurfaceHolding,
};

/** How often the housekeeping timer runs: rotation checks, sweeps, gossip. */
const HOUSEKEEPING_INTERVAL_MS = 30_000;

export class ClusterGroupRuntime {
  private readonly record: AuthorityRecordFile;
  private readonly sync: AuthoritySync;
  private readonly router: GroupWireRouter;
  private readonly admissions: GroupAdmissionService;
  private readonly lifecycle = new ClusterOwnedLifecycle((signal) => this.startOwned(signal), () => this.stopOwned());
  private readonly periodic: ClusterPeriodicTasks;
  private lastRotationCheckAt = 0;
  private housekeeping = false;
  private readonly membershipOperations = new ClusterMembershipOperations();
  private stopping: Promise<void> | null = null;
  private runtimeStopping = false;
  private networkStarted = false;
  private readonly stateOwner: GroupStateOwner;
  private replication: ConfigReplicationService | null = null;
  private readonly configChanges: GroupConfigChanges;
  private readonly incoming: ClusterIngressWork;
  private readonly store: GroupMembershipStore;
  private readonly dispatcher: GroupMessageDispatcher;
  readonly #membershipClearedListeners = new Set<() => void>();
  readonly #groupChangedListeners = new Set<() => void>();
  readonly #leavingListeners = new Set<() => Promise<void>>();
  #lastGroupFacts = '';
  /** When this process started listening to the group, or null before it has. */
  private listeningSince: number | null = null;

  constructor(private readonly options: ClusterGroupRuntimeOptions) {
    this.incoming = new ClusterIngressWork(options.logger, () => options.clock.monotonicNow());
    const recordPath = join(options.stateDirectory, 'authority-record.json');
    this.record = options.authorityRecord ?? openAuthorityRecordFile(recordPath, () => options.settings);
    this.stateOwner = new GroupStateOwner(options.stateDirectory, [GROUP_REPLICA_FILENAME, GROUP_HELD_CONFIG_FILENAME, GROUP_REMOVAL_FILENAME]);
    this.periodic = new ClusterPeriodicTasks(options.clock, options.logger);
    this.store = new GroupMembershipStore({
      options,
      record: this.record,
      stateOwner: this.stateOwner,
      membershipOperations: this.membershipOperations,
      incoming: this.incoming,
      periodic: this.periodic,
      getSync: () => this.sync,
      getAdmissions: () => this.admissions,
      getConfigChanges: () => this.configChanges,
      getReplication: () => this.replication,
      isNetworkStarted: () => this.networkStarted,
      isRuntimeStopping: () => this.runtimeStopping,
      clearLastHeard: () => this.dispatcher.clearLastHeard(),
      noteGroupFacts: () => this.noteGroupFacts(),
      notifyMembershipCleared: () => this.notifyMembershipCleared(),
    });
    this.record.onChange(() => this.store.refreshFromRecord());
    this.dispatcher = new GroupMessageDispatcher({
      options,
      getRouter: () => this.router,
      getSync: () => this.sync,
      getReplication: () => this.replication,
      getIncoming: () => this.incoming,
      getMaterial: () => this.store.material,
      getState: () => this.store.state,
      getKeyringInstance: () => this.store.keyringInstance,
      isAcceptingMessages: () => !this.runtimeStopping && !this.store.membershipTransition && this.membershipOperations.available,
      isStoppingOrTransitioning: () => this.runtimeStopping || this.store.membershipTransition,
      runGroupWork: (work) => this.store.runGroupWork(work),
      notifyGroupChanged: () => this.notifyGroupChanged(),
    });
    this.sync = new AuthoritySync({
      nodeId: options.nodeId,
      version: options.version,
      file: this.record,
      logger: options.logger,
      now: () => options.clock.now(),
      membership: () => (this.store.material ? { groupId: this.store.material.groupId, node: this.store.material.node } : null),
      roster: () => this.store.state,
      send: (raw) => this.sendOutOfBand(raw),
      nextSeq: () => this.router.nextSeq(),
      epochSecrets: (epochs) => collectEpochSecrets(this.store.rotationHost, epochs),
      installEpochs: (secrets) => this.store.installEpochs(secrets),
      mergeOptions: () => (this.store.material ? { admit: originAdmission(this.store.material.groupId) } : {}),
    });
    const runtime = this;
    this.router = new GroupWireRouter({
      inner: options.transport,
      keyring: {
        get groupId() { return runtime.keyring().groupId; },
        get currentGeneration() { return runtime.keyring().currentGeneration; },
        keyForGeneration: (generation) => this.keyring().keyForGeneration(generation),
        acceptedGenerations: () => this.keyring().acceptedGenerations(),
      },
      logger: options.logger,
      now: () => options.clock.now(),
      onGroupMessage: (envelope) => this.dispatcher.onGroupMessage(envelope),
      onOutOfBandMessage: (raw, type) => {
        if (type.startsWith('AUTH_')) {
          if (this.networkStarted && !this.runtimeStopping && !this.store.membershipTransition) {
            this.store.trackSync(this.sync.handle(raw, type), 'cluster: an authority record message was not taken');
          }
          return;
        }
        void this.admissions.handle(raw, type);
      },
      onForeignBeacon: (groupId, body, version) => this.dispatcher.recordDiscoveredGroup(groupId, body, version),
      onGenerationNotHeld: (_generation, fromNodeId, cause) => {
        if (cause === 'generation' || (fromNodeId !== null && this.store.state !== null && isCurrentMember(this.store.state, fromNodeId))) this.catchUp(fromNodeId);
      },
      membership: () => this.membership,
    });
    const replicationServices = createGroupReplicationServices({
      options,
      stateOwner: this.stateOwner,
      membershipOperations: this.membershipOperations,
      getMaterial: () => this.store.material,
      getState: () => this.store.state,
      getMembershipRevision: () => this.store.membershipRevision,
      isNetworkStarted: () => this.networkStarted,
      isRuntimeStopping: () => this.runtimeStopping,
      isMembershipTransition: () => this.store.membershipTransition,
      keyring: () => this.keyring(),
      designatedMember: (now, excluding) => this.designatedMember(now, excluding),
      runGroupWork: (work) => this.store.runGroupWork(work),
      sendGroupMessage: (type, body, surfaceId, propagateFailure) => this.dispatcher.sendGroupMessage(type, body, surfaceId, propagateFailure),
      noteGroupFacts: () => this.noteGroupFacts(),
    });
    this.configChanges = replicationServices.configChanges;
    this.replication = replicationServices.replication;
    this.admissions = new GroupAdmissionService({
      nodeId: options.nodeId,
      version: options.version,
      nodeDisplayName: options.nodeDisplayName,
      clock: options.clock,
      logger: options.logger,
      material: () => this.store.material,
      state: () => this.store.state,
      send: (raw) => this.router.sendRaw(raw),
      nextSeq: () => this.router.nextSeq(),
      answersJoinFrom: joiner => this.designatedMember(options.clock.now(), joiner) === options.nodeId,
      currentGeneration: () => this.store.acceptance?.current ?? 0,
      recordAdmission: (input, mode) => this.recordAdmission(input, mode),
      grantContents: () => this.grantContents(),
      authorityOrigin: () => this.record.nodeId,
      onBehind: from => this.catchUp(from),
    });
    this.admissions.stop('the group runtime has not started');
  }

  onMembershipCleared(listener: () => void): () => void {
    this.#membershipClearedListeners.add(listener);
    return () => { this.#membershipClearedListeners.delete(listener); };
  }

  onGroupChanged(listener: () => void): () => void {
    this.#groupChangedListeners.add(listener);
    return () => { this.#groupChangedListeners.delete(listener); };
  }

  onLeaving(listener: () => Promise<void>): () => void {
    this.#leavingListeners.add(listener);
    return () => { this.#leavingListeners.delete(listener); };
  }

  async noteLeaving(): Promise<void> {
    for (const listener of [...this.#leavingListeners]) {
      try { await listener(); } catch (error) { this.options.logger.warn('cluster: a leaving listener failed', { error: error instanceof Error ? error.message : String(error) }); }
    }
  }

  // ── lifecycle ─────────────────────────────────────────────────────────────

  start(): Promise<void> {
    if (this.stopping) return Promise.reject(new ClusterMembershipOperationError('abandoned'));
    return this.lifecycle.start();
  }

  stop(): Promise<void> {
    if (this.stopping) return this.stopping;
    this.runtimeStopping = true;
    this.incoming.close();
    this.configChanges.stop();
    this.replication?.retireSnapshotTransfers();
    this.networkStarted = false;
    this.membershipOperations.stop();
    this.store.keyringInstance = null;
    this.admissions.stop('the daemon shut down before the group answered');
    this.stopping = Promise.resolve().then(async () => {
      await this.lifecycle.stop();
      await this.membershipOperations.join();
      await this.store.drainGroupWork();
      await this.store.drainSyncWork();
      await this.store.drainMaterialWrites();
    }).finally(() => { this.stopping = null; });
    return this.stopping;
  }

  private async startOwned(signal: AbortSignal): Promise<void> {
    this.runtimeStopping = false;
    this.membershipOperations.start();
    await this.store.reloadMaterial(signal);
    signal.throwIfAborted();
    if (!this.options.settings.enabled) {
      this.options.logger.debug('cluster: sharing is switched off; the group layer is not on the network');
      return;
    }
    await this.router.ensureStarted();
    signal.throwIfAborted();
    this.incoming.open();
    this.networkStarted = true;
    this.listeningSince = this.options.clock.now();
    this.configChanges.start();
    this.admissions.start();
    this.periodic.schedule(this.options.settings.beaconSeconds * 1_000, () => this.dispatcher.sendBeacon());
    this.periodic.schedule(HOUSEKEEPING_INTERVAL_MS, () => this.runHousekeeping());
    if (!this.store.material) {
      this.options.logger.info(
        'cluster: sharing is switched on but this machine is not in a group; it is listening only',
        { action: 'start one in Devices and network, Machine group, or join one from Nearby groups' },
      );
    }
  }

  private async stopOwned(): Promise<void> {
    this.networkStarted = false;
    this.listeningSince = null;
    this.dispatcher.clearLastHeard();
    this.incoming.close();
    await this.incoming.join();
    this.configChanges.stop();
    await this.configChanges.join();
    this.admissions.stop('the daemon shut down before the group answered');
    await this.admissions.join();
    await this.store.drainGroupWork();
    await this.store.drainSyncWork();
    await this.membershipOperations.join();
    await this.store.drainMaterialWrites();
    await this.periodic.stop();
    await this.router.stop();
  }

  // ── accessors & views ─────────────────────────────────────────────────────

  requestJoin(input: { readonly groupId: string; readonly joinKey: string; readonly joinSalt: string; readonly timeoutMs: number }): Promise<AdmissionOutcome> {
    return this.admissions.requestJoin(input);
  }

  requestRejoin(timeoutMs: number, atLeast = 0): Promise<AdmissionOutcome> {
    return this.admissions.requestRejoin(timeoutMs, atLeast);
  }

  electionTransport(): ClusterTransport { return this.router.electionTransport(this.options.version); }
  keyring(): ClusterKeyring { return this.store.keyring(); }
  get membership(): GroupMembershipState { return this.store.membership; }
  get groupState(): GroupStateDocument | null { return this.store.state; }
  get keyMaterial(): GroupKeyMaterial | null { return this.store.material; }
  lastHeardFrom(nodeId: string): number | null { return this.dispatcher.lastHeardFrom(nodeId); }
  get listeningStartedAt(): number | null { return this.listeningSince; }
  get wireCounters(): GroupWireRouter['counters'] { return this.router.counters; }
  groupsOnTheNetwork(): readonly DiscoveredGroup[] { return this.dispatcher.groupsOnTheNetwork(); }
  electionTiming(): ClusterElectionTiming | null { return this.options.electionTiming?.() ?? null; }
  get authorityOrigin(): string { return this.record.nodeId; }
  get authority(): AuthoritySync { return this.sync; }
  get removedFrom(): GroupRemovalNote | null { return this.store.removedFrom; }
  nextSeq(): number { return this.router.nextSeq(); }
  tenantHost(): GroupTenantHost { return this.dispatcher.tenantHost(); }
  heldGenerations(): readonly number[] { return this.store.heldGenerations(); }

  surfaceHoldings(): readonly SurfaceHolding[] | null {
    const provider = this.options.surfaceHoldings;
    if (!provider) return null;
    return provider().map((holding) => {
      const captured = { ...holding };
      if (!isWireSurfaceId(captured.surfaceId)) throw new Error('Cluster holdings must use an already-derived surface ID');
      return captured;
    });
  }

  authorityStatus(): { readonly revision: number; readonly digest: string; readonly behind: boolean; readonly behindOn: readonly string[]; readonly userConflicts: readonly string[]; readonly droppedOnReturn: AuthorityDroppedReport | null } | null {
    const head = this.sync.head();
    if (!head) return null;
    const userConflicts = this.record.view()?.userConflicts().map((conflict) => conflict.username) ?? [];
    return { ...head, ...this.sync.divergence(), userConflicts, droppedOnReturn: this.record.droppedReport() };
  }

  // ── membership & record operations ────────────────────────────────────────

  reloadMaterial(signal?: AbortSignal, quiet = false): Promise<void> { return this.store.reloadMaterial(signal, quiet); }

  withMembershipOperation<T>(work: (owner: ClusterMembershipOperation) => Promise<T>): Promise<T> {
    return this.membershipOperations.run(async owner => {
      try { this.stateOwner.assertCurrent(); } catch (error) {
        this.options.logger.warn('cluster: a group action was refused: the group\'s state files on this machine changed outside the group layer', { error: summarizeError(error) });
        throw new ClusterMembershipOperationError('abandoned');
      }
      return work(owner);
    });
  }

  assertMembershipOperation(owner: ClusterMembershipOperation): void { this.membershipOperations.assert(owner); }
  adoptMembership(material: GroupKeyMaterial, step: MembershipRecordStep, owner?: ClusterMembershipOperation): Promise<void> { return this.store.adoptMembership(material, step, owner); }
  forgetMembership(owner?: ClusterMembershipOperation): Promise<void> { return this.store.forgetMembership(owner); }
  leaveMembership(owner?: ClusterMembershipOperation): Promise<void> { return this.store.leaveMembership(owner); }
  commitMaterial(material: GroupKeyMaterial, base?: GroupKeyMaterial): Promise<void> { return this.store.commitMaterial(material, base); }
  noteRemovedFromGroup(note: GroupRemovalNote): void { this.store.noteRemovedFromGroup(note); }

  catchUp(fromNodeId: string | null = null): void {
    if (!this.networkStarted || this.runtimeStopping || !this.store.material) return;
    this.store.trackSync(this.sync.catchUp(fromNodeId), 'cluster: a request for the group\'s record could not be sent');
  }

  sendOutOfBand(raw: string): Promise<void> {
    if (!this.networkStarted || this.runtimeStopping) return Promise.resolve();
    return this.router.sendRaw(raw);
  }

  recordAdmission(
    input: { readonly nodeId: string; readonly displayName: string; readonly identityKey: string; readonly agreementKey: string;
      readonly authorityOrigin?: string | undefined; readonly originProof?: string | undefined },
    mode: 'join' | 'refresh',
  ): Promise<{ readonly state: GroupStateDocument } | { readonly refused: 'group-is-full' | 'not-on-the-roster' }> {
    return recordAdmissionChange(this.store.rotationHost, input, mode);
  }

  async renameGroup(displayName: string): Promise<string> {
    const name = normalizeDisplayName(displayName, DEFAULT_GROUP_DISPLAY_NAME);
    await this.store.writeGroupRecord((_state, groupId) => ({ kind: 'issue', entries: [{ kind: 'group', id: groupId, public: { groupId, displayName: name } }], value: null }));
    return name;
  }

  grantContents(): { readonly keys: readonly GroupKeyRecord[]; readonly entries: readonly AnyAuthorityEntry[]; readonly head: AuthorityHead | null } | null {
    return buildGrantContents(this.store.rotationHost);
  }

  rotate(
    cause: 'scheduled' | 'revocation',
    reason: string,
    plan?: RevocationPlan,
    removal?: { readonly nodeId: string },
  ): Promise<RotationResult> {
    return rotateGroupKeyMaterial(this.store.rotationHost, cause, reason, plan, removal);
  }

  prepareRevocation(): Promise<RevocationPlan> {
    return prepareGroupRevocation(this.store.rotationHost);
  }

  // ── config replication facade ─────────────────────────────────────────────

  replicationStatus(): ConfigReplicationStatus | null { return this.store.material ? (this.replication?.status() ?? null) : null; }
  settingDifferences(): readonly { readonly path: string; readonly origin: string; readonly here: unknown; readonly group: unknown }[] {
    return this.store.material ? (this.replication?.localDifferenceValues() ?? []) : [];
  }
  replicaDocument(): ConfigReplicaDocument | null { return this.replication?.replica ?? null; }
  async announceConfigDelete(path: string, secret = false): Promise<void> { await this.store.runGroupWork(() => this.replication?.announceLocalDelete(path, secret)); }
  async requestConfigSnapshot(): Promise<void> { await this.store.runGroupWork(() => this.replication?.requestSnapshot()); }
  async announceConfigChange(path: string): Promise<void> { if (!isReplicatedConfigPath(path)) return; await this.store.runGroupWork(() => this.replication?.announceLocalChange(path)); }
  noteSeedAct(act: ReplicaAct | undefined): void { this.replication?.seedWith(act); }
  async publishConfigValue(path: string, act?: ReplicaAct): Promise<'published' | 'held'> {
    let outcome: 'published' | 'held' = 'published';
    await this.store.runGroupWork(async () => { if (this.replication) outcome = await this.replication.publishLocalValue(path, act); });
    return outcome;
  }
  async acceptGroupConfigValue(path: string): Promise<void> { await this.store.runGroupWork(() => this.replication?.acceptGroupValue(path)); }
  async announceSecretChange(configPath: string): Promise<void> { await this.store.runGroupWork(() => this.replication?.announceLocalSecret(configPath)); }

  // ── housekeeping & notifications ──────────────────────────────────────────

  runHousekeeping(): Promise<void> {
    if (this.runtimeStopping || this.store.membershipTransition || this.housekeeping) return Promise.resolve();
    this.housekeeping = true;
    const task = this.store.unreadableMaterial && this.networkStarted
      ? this.readMaterialAgain()
      : this.store.runGroupWork(() => this.housekeepingPass()).catch((error: unknown) => {
        if (!(error instanceof GroupKeyNotSavedError)) throw error;
      });
    void task.then(() => { this.housekeeping = false; }, () => { this.housekeeping = false; });
    return task;
  }

  private async readMaterialAgain(): Promise<void> {
    try { await this.store.reloadMaterial(undefined, true); }
    catch { return; }
    if (this.store.material) {
      this.options.logger.info('cluster: the stored group membership was read again; this machine is back in its group', { groupId: this.store.material.groupId });
    }
  }

  private async housekeepingPass(): Promise<void> {
    const now = this.options.clock.now();
    this.admissions.expire(now, 'no machine in that group answered in time');
    this.dispatcher.pruneDiscovered(now);
    if (!this.store.material) return;
    this.store.refreshFromRecord();
    if (!this.store.material || !this.store.state || !this.store.acceptance) return;
    this.dispatcher.pruneLastHeard(this.store.state);

    const keySweep = sweepKeyHistory(this.store.material.keys, this.store.acceptance.current, now);
    if (keySweep.dropped > 0) await this.store.commitMaterial({ ...this.store.material, keys: keySweep.keys });
    if (now - this.lastRotationCheckAt >= this.options.settings.rosterGossipSeconds * 1_000) {
      this.lastRotationCheckAt = now;
      await this.dispatcher.sendRoster();
    }
    await this.sync.housekeeping();
    await this.rotateIfDue(now);
    this.configChanges.refresh();
    await this.replication?.retryPendingEffects();
    this.replication?.sweep(now);
    await this.replication?.reconcileLocalConfig();
    if (this.replication?.needsSnapshot) await this.replication.requestSnapshot();
  }

  private designatedMember(now: number, excluding?: string): string | null {
    return selectDesignatedMember(
      this.store.state,
      this.options.nodeId,
      this.options.settings.beaconSeconds,
      this.listeningSince,
      this.dispatcher.lastHeardMap(),
      now,
      excluding,
    );
  }

  private async rotateIfDue(now: number): Promise<void> {
    const material = this.store.material, acceptance = this.store.acceptance;
    if (!material || !acceptance) return;
    const current = material.keys.find((entry) => entry.generation === acceptance.current);
    if (!current || now - current.createdAt < keyRotationMs(this.options.settings)) return;
    if (this.designatedMember(now) !== this.options.nodeId) return;
    await this.rotate('scheduled', 'the group key reached its rotation interval');
  }

  private groupFacts(): string {
    const state = this.store.state, material = this.store.material;
    if (!material || !state) return '';
    return [state.groupId, state.displayName, state.members.map((member) => `${member.nodeId}=${member.displayName}`).sort().join(','),
      String(state.tombstones.length), String(this.store.acceptance?.current ?? ''), String(material.groupSigning.generation),
      String(this.replication?.status()?.awaitingSync ?? '')].join('|');
  }

  private notifyGroupChanged(): void {
    for (const listener of [...this.#groupChangedListeners]) {
      try { listener(); } catch { /* a listener never stops the group layer */ }
    }
  }

  private notifyMembershipCleared(): void {
    for (const listener of [...this.#membershipClearedListeners]) {
      try { listener(); } catch (error) { this.options.logger.warn('cluster: a membership-cleared listener failed', { error: error instanceof Error ? error.message : String(error) }); }
    }
  }

  private noteGroupFacts(): void {
    const facts = this.groupFacts();
    if (facts === this.#lastGroupFacts) return;
    this.#lastGroupFacts = facts;
    for (const listener of [...this.#groupChangedListeners]) {
      try { listener(); } catch (error) { this.options.logger.warn('cluster: a group-changed listener failed', { error: error instanceof Error ? error.message : String(error) }); }
    }
  }
}
