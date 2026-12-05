import type { ConfigReplicaDocument } from './config-replica.js';
import {
  ConfigReplicationService,
  type HeldConfigChange,
} from './config-replication.js';
import { GroupConfigChanges } from './group-config-changes.js';
import type { ClusterGroupRuntimeOptions } from './group-runtime-types.js';
import { isCurrentMember, type GroupStateDocument } from './group-state.js';
import type { GroupStateOwner } from './group-state-owner.js';
import {
  GROUP_HELD_CONFIG_FILENAME,
  GROUP_REPLICA_FILENAME,
  type GroupKeyMaterial,
} from './group-store.js';
import { ClusterMembershipOperationError, type ClusterMembershipOperations } from './membership-operation.js';
import type { ClusterEnvelope, ClusterKeyring } from './protocol-envelope.js';

export interface GroupReplicationBridgeHost {
  readonly options: ClusterGroupRuntimeOptions;
  readonly stateOwner: GroupStateOwner;
  readonly membershipOperations: ClusterMembershipOperations;
  readonly getMaterial: () => GroupKeyMaterial | null;
  readonly getState: () => GroupStateDocument | null;
  readonly getMembershipRevision: () => number;
  readonly isNetworkStarted: () => boolean;
  readonly isRuntimeStopping: () => boolean;
  readonly isMembershipTransition: () => boolean;
  readonly keyring: () => ClusterKeyring;
  readonly designatedMember: (now: number, excluding?: string) => string | null;
  readonly runGroupWork: (work: () => Promise<void> | undefined) => Promise<void>;
  readonly sendGroupMessage: (type: string, body: Record<string, unknown>, surfaceId?: string | null, propagateFailure?: boolean) => Promise<void>;
  readonly noteGroupFacts: () => void;
}

/**
 * Bind one replication operation to its original live membership. A shared
 * group-key envelope authenticates the group, not an independent per-node
 * signature; roster identity checks restrict the claimed sender accordingly.
 * Heartbeats/names are not membership generations and never invalidate it.
 * The check compares captured values only; the state files are checked by
 * their owner when they are written.
 */
export function captureConfigAuthority(
  host: GroupReplicationBridgeHost,
  configChanges: GroupConfigChanges,
  envelope?: ClusterEnvelope,
): () => void {
  configChanges.assertStoresCurrent(host.options.config, host.options.secrets);
  const material = host.getMaterial(), state = host.getState(), revision = host.getMembershipRevision();
  if (!material || !state || state.groupId !== material.groupId) throw new ClusterMembershipOperationError('abandoned');
  const groupId = material.groupId, node = material.node;
  const secrets = host.options.secrets, config = host.options.config;
  const sender = envelope?.nodeId ?? host.options.nodeId, generation = envelope?.keyGen;
  const selectedKey = generation === undefined ? null : host.keyring().keyForGeneration(generation);
  const originalMembers = [...new Set([host.options.nodeId, sender])].map(nodeId => {
    const member = state.members.find(candidate => candidate.nodeId === nodeId);
    if (!member || !isCurrentMember(state, nodeId)) throw new ClusterMembershipOperationError('abandoned');
    return {
      nodeId,
      gen: member.gen,
      admittedAt: member.admittedAt,
      identityKey: member.identityKey,
      agreementKey: member.agreementKey,
    };
  });
  const assertCurrent = () => {
    configChanges.assertStoresCurrent(host.options.config, host.options.secrets);
    const currentMaterial = host.getMaterial();
    const currentState = host.getState();
    if (host.isRuntimeStopping() || host.isMembershipTransition() || !host.membershipOperations.available
      || host.getMembershipRevision() !== revision || currentMaterial?.groupId !== groupId || currentMaterial.node !== node
      || host.options.secrets !== secrets || host.options.config !== config
      || currentState?.groupId !== groupId || (envelope && envelope.groupId !== groupId)) throw new ClusterMembershipOperationError('abandoned');
    if (generation !== undefined && (selectedKey === null || !host.keyring().acceptedGenerations().includes(generation)
      || host.keyring().keyForGeneration(generation) !== selectedKey)) throw new ClusterMembershipOperationError('abandoned');
    for (const original of originalMembers) {
      const member = currentState.members.find(candidate => candidate.nodeId === original.nodeId);
      if (!member || !isCurrentMember(currentState, original.nodeId) || member.gen !== original.gen
        || member.admittedAt !== original.admittedAt || member.identityKey !== original.identityKey
        || member.agreementKey !== original.agreementKey
        || currentState.tombstones.some(tombstone => tombstone.nodeId === original.nodeId && tombstone.gen >= original.gen)) throw new ClusterMembershipOperationError('abandoned');
    }
  };
  assertCurrent();
  return assertCurrent;
}

export function persistHeldConfig(
  host: GroupReplicationBridgeHost,
  groupId: string,
  held: readonly HeldConfigChange[],
): void {
  if (host.isRuntimeStopping() || !host.membershipOperations.available || groupId !== host.getMaterial()?.groupId) {
    throw new ClusterMembershipOperationError('abandoned');
  }
  host.stateOwner.write(GROUP_HELD_CONFIG_FILENAME, `${JSON.stringify({ version: 1, groupId, held }, null, 2)}\n`, false);
}

export function persistReplicaDocument(
  host: GroupReplicationBridgeHost,
  document: ConfigReplicaDocument,
): void {
  if (host.isRuntimeStopping() || !host.membershipOperations.available || document.groupId !== host.getMaterial()?.groupId) {
    throw new ClusterMembershipOperationError('abandoned');
  }
  host.stateOwner.write(GROUP_REPLICA_FILENAME, `${JSON.stringify(document, null, 2)}\n`, false);
  // The group's settings arrived (or moved): "does not hold the group's settings yet" may no longer be true.
  queueMicrotask(() => host.noteGroupFacts());
}

/**
 * Construct the coupled GroupConfigChanges observer and ConfigReplicationService
 * wired to the group runtime's membership, authority, and state owner.
 */
export function createGroupReplicationServices(host: GroupReplicationBridgeHost): {
  readonly configChanges: GroupConfigChanges;
  readonly replication: ConfigReplicationService;
} {
  let replication: ConfigReplicationService | null = null;
  const configChanges: GroupConfigChanges = new GroupConfigChanges({
    config: host.options.config,
    secrets: host.options.secrets,
    logger: host.options.logger,
    owner: () => {
      const state = host.getState();
      const member = state?.members.find(candidate => candidate.nodeId === host.options.nodeId);
      if (!host.isNetworkStarted() || host.isRuntimeStopping() || host.isMembershipTransition() || !host.membershipOperations.available
        || !host.getMaterial() || !state || !member || !isCurrentMember(state, host.options.nodeId)) return null;
      // Seeding this machine's credentials waits until its copy holds the group's settings.
      return { revision: host.getMembershipRevision(), generation: member.gen, master: replication?.inStep ?? false };
    },
    capture: (): (() => void) => captureConfigAuthority(host, configChanges),
    retireLocal: path => replication?.observeLocalChange(path),
    apply: change => host.runGroupWork(() => change.kind === 'secret'
      ? replication?.announceLocalSecret(change.path, change.assertCurrent, change.seed, change.act)
      : replication?.announceLocalChange(change.path, change.assertCurrent, change.act)),
  });
  const observedConfig = configChanges.configStore();
  replication = new ConfigReplicationService({
    nodeId: host.options.nodeId,
    logger: host.options.logger,
    now: () => host.options.clock.now(),
    groupState: () => host.getState(),
    answersFor: asker => host.designatedMember(host.options.clock.now(), asker) === host.options.nodeId,
    captureAuthority: envelope => captureConfigAuthority(host, configChanges, envelope),
    nodeKeys: () => host.getMaterial()?.node ?? null,
    config: () => observedConfig ?? null,
    secrets: () => configChanges.secretStore(),
    send: (type, body) => host.sendGroupMessage(type, body, null, true),
    persist: (document) => persistReplicaDocument(host, document),
    persistHeld: (groupId, held) => persistHeldConfig(host, groupId, held),
  }, '');
  replication.noteOlderReleaseRun(host.options.olderReleaseRanAt);
  return { configChanges, replication };
}
