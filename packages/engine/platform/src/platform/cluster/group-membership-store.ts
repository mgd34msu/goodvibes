import { summarizeError } from '../utils/error-display.js';
import { authorityKey, type AuthorityView } from './authority-record.js';
import type { AuthorityChange, AuthorityRecordFile } from './authority-record-file.js';
import type { AuthoritySync, EpochSecrets } from './authority-sync.js';
import { createConfigReplicaDocument, readConfigReplicaDocument } from './config-replica.js';
import {
  ConfigLocalDifferenceError,
  readHeldConfigChanges,
  type ConfigReplicationService,
} from './config-replication.js';
import { isReplicatedConfigPath } from './config-replication-policy.js';
import { ConfigReplicationPrivacyError } from './config-replication-privacy.js';
import type { GroupAdmissionService } from './group-admissions.js';
import { GroupConfigChangeRetiredError, type GroupConfigChanges } from './group-config-changes.js';
import {
  installEpochSecretsNow,
  settleRefusedMaterialWrite,
  type GroupKeyRotationHost,
} from './group-key-rotation.js';
import {
  GroupKeyNotSavedError,
  type ClusterGroupRuntimeOptions,
  type GroupMembershipState,
  type MembershipRecordStep,
} from './group-runtime-types.js';
import { keyRotationGraceMs } from './group-settings.js';
import {
  findTombstone,
  groupStateFromRecord,
  keyEpochsFromRecord,
  type GroupStateDocument,
} from './group-state.js';
import type { GroupStateOwner } from './group-state-owner.js';
import {
  clearGroupKeyMaterial,
  computeKeyAcceptance,
  GROUP_REMOVAL_FILENAME,
  GroupKeyring,
  loadGroupRemovalNote,
  loadHeldConfigChanges,
  loadReplicaDocument,
  observeGroupKeyMaterial,
  saveGroupKeyMaterial,
  type GroupKeyMaterial,
  type GroupRemovalNote,
  type KeyAcceptance,
  type KeyEpochFacts,
} from './group-store.js';
import type { ClusterIngressWork } from './ingress-work.js';
import { ClusterMembershipOperationError, type ClusterMembershipOperation, type ClusterMembershipOperations } from './membership-operation.js';
import type { ClusterPeriodicTasks } from './owned-lifecycle.js';
import type { ClusterKeyring } from './protocol-envelope.js';

export interface GroupMembershipStoreHost {
  readonly options: ClusterGroupRuntimeOptions;
  readonly record: AuthorityRecordFile;
  readonly stateOwner: GroupStateOwner;
  readonly membershipOperations: ClusterMembershipOperations;
  readonly incoming: ClusterIngressWork;
  readonly periodic: ClusterPeriodicTasks;
  readonly getSync: () => AuthoritySync;
  readonly getAdmissions: () => GroupAdmissionService;
  readonly getConfigChanges: () => GroupConfigChanges;
  readonly getReplication: () => ConfigReplicationService | null;
  readonly isNetworkStarted: () => boolean;
  readonly isRuntimeStopping: () => boolean;
  readonly clearLastHeard: () => void;
  readonly noteGroupFacts: () => void;
  readonly notifyMembershipCleared: () => void;
}

/**
 * Owns group key material, roster/epoch projections from the authority record,
 * serialized material/sync/group work queues, and membership transitions
 * (reload, adopt, forget, leave, commit, removal).
 */
export class GroupMembershipStore {
  material: GroupKeyMaterial | null = null;
  /** The roster this machine's group entries describe, rebuilt on every record or membership change. */
  state: GroupStateDocument | null = null;
  /** The group's key generations on the record, rebuilt with the roster. */
  epochs: ReadonlyMap<number, KeyEpochFacts> = new Map();
  /** Which generations this machine signs with and accepts, rebuilt with the roster. */
  acceptance: KeyAcceptance | null = null;
  keyringInstance: GroupKeyring | null = null;
  unreadableMaterial = false;
  membershipRevision = 0;
  membershipTransition = false;
  /** A key material write is failing; its cause has been logged. */
  materialWriteFailing = false;
  /** The group that removed this machine, while it is in no group; see GROUP_REMOVAL_FILENAME. */
  removal: GroupRemovalNote | null = null;

  /** Key generations being taken from the group, one at a time. */
  private installQueue: Promise<void> = Promise.resolve();
  private materialQueue: Promise<void> = Promise.resolve();
  private readonly materialWork = new Set<Promise<void>>();
  private readonly groupWork = new Set<Promise<void>>();
  /** Authority-record exchanges started from a datagram or a step; stop() resolves after the last one ends. */
  private readonly syncWork = new Set<Promise<void>>();
  readonly rotationHost: GroupKeyRotationHost;

  constructor(private readonly host: GroupMembershipStoreHost) {
    this.rotationHost = {
      options: host.options,
      record: host.record,
      getMaterial: () => this.material,
      setMaterial: (material) => { this.material = material; },
      requireMaterial: () => this.requireMaterial(),
      getState: () => this.state,
      getEpochs: () => this.epochs,
      getAcceptance: () => this.acceptance,
      hasKeyring: () => this.keyringInstance !== null,
      clearKeyringIfStopping: () => { if (this.host.isRuntimeStopping()) this.keyringInstance = null; },
      keyring: () => this.keyring(),
      isStoppingOrTransitioning: () => this.host.isRuntimeStopping() || this.membershipTransition,
      getMaterialWriteFailing: () => this.materialWriteFailing,
      setMaterialWriteFailing: (value) => { this.materialWriteFailing = value; },
      refreshFromRecord: () => this.refreshFromRecord(),
      commitMaterial: (material, base) => this.commitMaterial(material, base),
      writeGroupRecord: (change) => this.writeGroupRecord(change),
      persistenceUnknown: () => this.persistenceUnknown(),
    };
  }

  get membership(): GroupMembershipState {
    if (this.material) return 'member';
    return this.unreadableMaterial ? 'unreadable-key-material' : 'no-group';
  }

  get removedFrom(): GroupRemovalNote | null {
    return this.material ? null : this.removal;
  }

  keyring(): ClusterKeyring {
    if (this.keyringInstance) return this.keyringInstance;
    return {
      groupId: '',
      currentGeneration: 0,
      keyForGeneration: () => null,
      acceptedGenerations: () => [],
    };
  }

  requireMaterial(): GroupKeyMaterial {
    if (!this.material) throw new Error('cluster: this machine is not in a group');
    return this.material;
  }

  private newKeyring(): GroupKeyring {
    return new GroupKeyring(() => {
      const material = this.requireMaterial();
      if (!this.acceptance) this.refreshFromRecord();
      return { material, acceptance: this.acceptance! };
    }, () => this.host.options.clock.now());
  }

  heldGenerations(): readonly number[] {
    return (this.material?.keys ?? []).map((entry) => entry.generation).sort((a, b) => b - a);
  }

  enqueueMaterialWrite(work: () => Promise<void>): Promise<void> {
    const task = this.materialQueue.then(work);
    this.materialQueue = task.catch(() => {});
    this.materialWork.add(task);
    void task.then(() => { this.materialWork.delete(task); }, () => { this.materialWork.delete(task); });
    return task;
  }

  trackSync(work: Promise<unknown>, failure: string): void {
    const task = work.then(() => {}, (error: unknown) => this.host.options.logger.debug(failure, { error: summarizeError(error) }));
    this.syncWork.add(task);
    void task.then(() => { this.syncWork.delete(task); });
  }

  async drainSyncWork(): Promise<void> {
    while (this.syncWork.size > 0) await Promise.allSettled([...this.syncWork]);
  }

  async drainMaterialWrites(): Promise<void> {
    while (this.materialWork.size > 0) await Promise.allSettled([...this.materialWork]);
  }

  async drainGroupWork(): Promise<void> {
    while (this.groupWork.size > 0) await Promise.allSettled([...this.groupWork]);
  }

  runGroupWork(work: () => Promise<void> | undefined): Promise<void> {
    if (this.host.isRuntimeStopping() || this.membershipTransition || !this.host.membershipOperations.available) {
      return Promise.reject(new ClusterMembershipOperationError('abandoned'));
    }
    const revision = this.membershipRevision;
    const task = Promise.resolve().then(async () => {
      if (this.host.isRuntimeStopping() || this.membershipTransition || revision !== this.membershipRevision) {
        throw new ClusterMembershipOperationError('abandoned');
      }
      await work();
    });
    this.groupWork.add(task);
    void task.then(() => { this.groupWork.delete(task); }, error => {
      this.groupWork.delete(task);
      if (!(error instanceof ClusterMembershipOperationError) && !(error instanceof GroupConfigChangeRetiredError)
        && !(error instanceof ConfigReplicationPrivacyError) && !(error instanceof GroupKeyNotSavedError)
        && !(error instanceof ConfigLocalDifferenceError)) {
        this.host.options.logger.warn('cluster: work for the group failed on this machine', { error: summarizeError(error) });
      }
    });
    return task;
  }

  /** Re-read key material and roster from their stores. */
  async reloadMaterial(signal?: AbortSignal, quiet = false): Promise<void> {
    if (this.host.membershipOperations.busy || this.materialWork.size > 0 || this.groupWork.size > 0 || this.host.incoming.status.active > 0) {
      throw new ClusterMembershipOperationError('not-sent');
    }
    this.host.stateOwner.assertCurrent();
    const revision = this.membershipRevision;
    const observation = await observeGroupKeyMaterial(this.host.options.secrets, quiet ? undefined : this.host.options.logger);
    signal?.throwIfAborted();
    this.host.stateOwner.assertCurrent();
    if (this.host.isRuntimeStopping() || revision !== this.membershipRevision || this.host.membershipOperations.busy
      || this.materialWork.size > 0 || this.groupWork.size > 0 || this.host.incoming.status.active > 0) {
      throw new ClusterMembershipOperationError('abandoned');
    }
    const material = observation.material;
    const savedReplica = material
      ? loadReplicaDocument(this.host.options.stateDirectory, value => readConfigReplicaDocument(value, isReplicatedConfigPath), this.host.options.logger)
      : null;
    this.host.stateOwner.assertCurrent();
    signal?.throwIfAborted();
    if (this.host.isRuntimeStopping() || revision !== this.membershipRevision || this.host.membershipOperations.busy
      || this.materialWork.size > 0 || this.groupWork.size > 0 || this.host.incoming.status.active > 0) {
      throw new ClusterMembershipOperationError('abandoned');
    }
    this.host.getAdmissions().abandon('the stored membership was reloaded');
    this.unreadableMaterial = observation.unreadable;
    this.material = material; this.membershipRevision += 1;
    this.refreshFromRecord();
    this.removal = material ? null : loadGroupRemovalNote(this.host.options.stateDirectory);
    this.keyringInstance = material ? this.newKeyring() : null;
    if (observation.unreadable) this.host.membershipOperations.markUnknown();
    else {
      this.host.membershipOperations.reconciled();
      if (this.host.isNetworkStarted()) this.host.getAdmissions().start();
    }
    const replication = this.host.getReplication();
    if (material && replication) replication.adopt(
      savedReplica?.groupId === material.groupId ? savedReplica : createConfigReplicaDocument(material.groupId),
      readHeldConfigChanges(loadHeldConfigChanges(this.host.options.stateDirectory, material.groupId, this.host.options.logger)),
      savedReplica?.groupId === material.groupId,
    );
    if (this.host.isNetworkStarted() && !this.host.isRuntimeStopping() && this.host.membershipOperations.available && !this.membershipTransition) {
      this.host.incoming.open();
      this.host.getConfigChanges().resume();
    }
  }

  private async beginMembershipTransition(owner: ClusterMembershipOperation): Promise<void> {
    this.host.membershipOperations.assert(owner);
    this.membershipTransition = true;
    this.host.incoming.close();
    this.host.getConfigChanges().suspend();
    this.host.getReplication()?.retireSnapshotTransfers();
    this.host.getAdmissions().stop('this machine is changing its group membership');
    // Drain BEFORE entering the material queue: an old handler may itself be
    // waiting for a queued material write. Holding the queue here would deadlock.
    await Promise.all([
      this.host.getAdmissions().join(),
      this.host.incoming.join(),
      this.host.getConfigChanges().join(),
      this.drainGroupWork(),
      this.host.periodic.join(),
    ]);
    this.host.membershipOperations.assert(owner);
  }

  private endMembershipTransition(): void {
    this.membershipTransition = false;
    if (this.host.isNetworkStarted() && this.host.membershipOperations.available && !this.host.isRuntimeStopping()) {
      this.host.incoming.open();
      this.host.getAdmissions().start();
      this.host.getConfigChanges().resume();
    }
  }

  persistenceUnknown(): ClusterMembershipOperationError {
    // An entered async set/delete may have taken effect before rejecting. Do
    // not assert rollback, retry it, erase evidence, or keep signing old keys.
    this.host.membershipOperations.markUnknown();
    this.host.getConfigChanges().suspend();
    this.host.getReplication()?.retireSnapshotTransfers();
    this.host.getAdmissions().stop('group membership persistence could not be confirmed');
    this.material = null; this.keyringInstance = null;
    this.refreshFromRecord();
    this.unreadableMaterial = true;
    this.membershipRevision += 1;
    return new ClusterMembershipOperationError('persistence-unknown');
  }

  refreshFromRecord(): void {
    const material = this.material;
    if (!material) {
      this.state = null; this.epochs = new Map(); this.acceptance = null;
      return;
    }
    const view = this.host.record.view();
    if (view) {
      this.state = groupStateFromRecord(view.record, material.groupId);
      this.epochs = keyEpochsFromRecord(view.record, material.groupId);
    } else if (!this.state || this.state.groupId !== material.groupId) {
      this.state = null; this.epochs = new Map();
    }
    this.acceptance = computeKeyAcceptance(material, this.epochs, keyRotationGraceMs(this.host.options.settings));
    if (this.state && findTombstone(this.state, this.host.options.nodeId)) this.host.options.onRemovedFromGroup?.();
    this.host.noteGroupFacts();
  }

  adoptMembership(material: GroupKeyMaterial, step: MembershipRecordStep, owner?: ClusterMembershipOperation): Promise<void> {
    return this.host.membershipOperations.run(async (lease) => {
      try {
        await this.beginMembershipTransition(lease);
        const revision = this.membershipRevision, expected = this.material;
        await this.enqueueMaterialWrite(async () => {
          this.host.membershipOperations.assert(lease);
          if (revision !== this.membershipRevision || expected !== this.material) throw new ClusterMembershipOperationError('abandoned');
          try { this.host.stateOwner.ensure(); } catch { throw new ClusterMembershipOperationError('abandoned'); }
          await this.host.record.rescope({ groupId: material.groupId });
          if (step.kind === 'issue') {
            await this.host.record.write(() => ({ kind: 'issue', entries: step.drafts, value: null }));
            await this.host.record.noteSynced(material.groupId);
          } else {
            await this.host.record.absorb({
              version: 1, scope: { groupId: material.groupId }, revision: 0, revocationFloor: 0, compacted: {},
              entries: new Map(step.entries.map((entry) => [authorityKey(entry.kind, entry.id), entry])),
            }, { partial: true });
          }
          this.host.membershipOperations.assert(lease);
          try {
            await saveGroupKeyMaterial(this.host.options.secrets, material);
            this.host.membershipOperations.assert(lease, true);
            const replication = this.host.getReplication();
            if (replication && replication.replica.groupId !== material.groupId) replication.adopt(createConfigReplicaDocument(material.groupId));
            this.material = material; this.unreadableMaterial = false;
            this.membershipRevision += 1;
            this.refreshFromRecord();
            this.keyringInstance = this.host.isRuntimeStopping() ? null : this.newKeyring();
          } catch { throw this.persistenceUnknown(); }
          if (this.removal) this.recordRemoval(null);
        });
        if (step.kind === 'absorb') this.trackSync(this.host.getSync().pullAll(), 'cluster: the group\'s record could not be asked for after joining');
      } finally { this.endMembershipTransition(); }
    }, owner);
  }

  forgetMembership(owner?: ClusterMembershipOperation): Promise<void> {
    return this.host.membershipOperations.run(async lease => {
      try {
        await this.beginMembershipTransition(lease);
        await this.enqueueMaterialWrite(async () => { this.host.membershipOperations.assert(lease); this.clearLiveMembership(); });
      } finally { this.endMembershipTransition(); }
    }, owner);
  }

  private clearLiveMembership(): void {
    this.host.getAdmissions().abandon('this machine left its group');
    this.host.getReplication()?.adopt(createConfigReplicaDocument(''));
    this.material = null; this.keyringInstance = null; this.unreadableMaterial = false;
    this.refreshFromRecord();
    this.host.clearLastHeard();
    this.membershipRevision += 1;
    this.host.notifyMembershipCleared();
  }

  leaveMembership(owner?: ClusterMembershipOperation): Promise<void> {
    return this.host.membershipOperations.run(async lease => {
      try {
        await this.beginMembershipTransition(lease);
        const revision = this.membershipRevision;
        await this.enqueueMaterialWrite(async () => {
          this.host.membershipOperations.assert(lease);
          if (revision !== this.membershipRevision) throw new ClusterMembershipOperationError('abandoned');
          this.keyringInstance = null;
          try {
            await clearGroupKeyMaterial(this.host.options.secrets);
            this.host.membershipOperations.assert(lease, true);
            this.clearLiveMembership();
          } catch { throw this.persistenceUnknown(); }
        });
      } finally { this.endMembershipTransition(); }
    }, owner);
  }

  noteRemovedFromGroup(note: GroupRemovalNote): void {
    this.recordRemoval(note);
    this.host.options.logger.error('cluster: this machine was removed from its group by another member and no longer holds its keys', {
      groupId: note.groupId,
      action: 'to put it back, read the join key on a machine in the group (Devices and network, Machine group, join key), then join here from Nearby groups with it',
    });
  }

  private recordRemoval(note: GroupRemovalNote | null): void {
    this.removal = note;
    try { this.host.stateOwner.write(GROUP_REMOVAL_FILENAME, `${JSON.stringify({ version: 1, removed: note }, null, 2)}\n`, false); }
    catch (error) { this.host.options.logger.warn('cluster: the record of this machine\'s removal could not be saved', { error: summarizeError(error) }); }
  }

  async writeGroupRecord<T>(change: (state: GroupStateDocument, groupId: string, view: AuthorityView) => AuthorityChange<T>): Promise<T> {
    const groupId = this.material?.groupId;
    if (!groupId || !this.host.membershipOperations.available || this.membershipTransition) throw new ClusterMembershipOperationError('abandoned');
    const result = await this.host.record.write((view) => change(groupStateFromRecord(view.record, groupId), groupId, view));
    if (this.material?.groupId !== groupId) throw new ClusterMembershipOperationError('abandoned');
    return result.value;
  }

  installEpochs(secrets: readonly EpochSecrets[]): Promise<void> {
    const task = this.installQueue.then(() => installEpochSecretsNow(this.rotationHost, secrets));
    this.installQueue = task.catch(() => {});
    return task.catch((error: unknown) => {
      if (error instanceof ClusterMembershipOperationError || error instanceof GroupKeyNotSavedError) return;
      this.host.options.logger.warn('cluster: a group key from another member could not be taken', { error: summarizeError(error) });
    });
  }

  async commitMaterial(material: GroupKeyMaterial, base?: GroupKeyMaterial): Promise<void> {
    if (base !== undefined && base !== this.material) throw new ClusterMembershipOperationError('abandoned');
    const expected = this.material, revision = this.membershipRevision;
    await this.enqueueMaterialWrite(async () => {
      if (!this.host.membershipOperations.available || this.membershipTransition || expected !== this.material || revision !== this.membershipRevision
        || material.groupId !== expected?.groupId) throw new ClusterMembershipOperationError('abandoned');
      try {
        await saveGroupKeyMaterial(this.host.options.secrets, material);
      } catch (error) {
        await settleRefusedMaterialWrite(this.rotationHost, error, material, expected);
        return;
      }
      if (this.materialWriteFailing) {
        this.materialWriteFailing = false;
        this.host.options.logger.info('cluster: the group key was saved again');
      }
      this.material = material;
      this.refreshFromRecord();
      if (this.host.isRuntimeStopping()) this.keyringInstance = null;
    });
  }
}
