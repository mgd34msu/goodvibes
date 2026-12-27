import {
  authorityEntryKey,
  buildSignedAuthorityDelta,
  DEFAULT_AUTHORITY_COMPACTION_RETENTION_MS,
  isBoundedAuthorityState,
  isEffectivelyRevoked,
  isLogicalMemberActive,
  isPrototypeAuthorityKey,
  isValidAuthorityEntry,
  issueAuthorityEntry,
  logicalMemberNodeId,
  MAX_AUTHORITY_CLOCK_SKEW_MS,
  MAX_AUTHORITY_ENTRY_STATE_BYTES,
  MAX_AUTHORITY_ENTRY_STATE_DEPTH,
  memberEntriesForNode as authorityMemberEntriesForNode,
  revokeAuthorityEntry,
  selectAuthoritativeMemberSlot,
  verifyAndApplyAuthorityDelta,
  type AuthorityDocument,
  type AuthorityKind,
  type SignedAuthorityDelta,
} from './authority-record.ts';
import {
  mergeConfigReplica,
  type ConfigReplicaState,
} from './config-replication.ts';
import {
  CLUSTER_ROLE_NAMES,
  clusterRoleSurface,
  isSurfaceId,
  MAX_CATCHUP_FENCING_TOKEN,
  surfaceIdFor,
  type ClusterRoleName,
} from './election.ts';
import {
  CLUSTER_GROUP_MATERIAL_SECRET_KEY,
  deriveJoinVerifier,
  generateGroupId,
  generateJoinKey,
  generateNodeKeyBundle,
  generateSymmetricGroupKey,
  isValidEd25519KeyPair,
  isValidEd25519PublicPem,
  isValidGroupId,
  isValidX25519KeyPair,
  isValidX25519PublicPem,
  keyCommitment,
  sameEd25519PublicKey,
  sameX25519PublicKey,
  secretsMatch,
  signWithIdentity,
  type NodeKeyBundle,
  type NodePublicKeys,
} from './group-crypto.ts';
import {
  ClusterKeyring,
  type KeyEpochEntry,
} from './protocol-envelope.ts';
import {
  ADMISSION_GLOBAL_MAX_FAILURES,
  ADMISSION_GLOBAL_MAX_IN_FLIGHT,
  ADMISSION_MAX_FAILURES,
  ADMISSION_WINDOW_MS,
  LEFT_REASON,
  MAX_ADMISSION_FAILURE_KEYS,
  MAX_CANDIDATE_NODE_ID_LENGTH,
  MAX_FORGET_NODE_ID_LENGTH,
  type ClusterGroupRuntimeOptions,
  type Goodbye,
  type PersistedGroupMaterial,
} from './mesh-types.ts';
import {
  buildRecipientAgreementKeyDigests,
  computeActiveAudienceDigest,
  computeRevokedMembersDigest,
  fingerprintJoinKey,
  parseCanonicalKeyEpochId,
} from './mesh-framing.ts';
import { ClusterGroupReconciliationBase } from './mesh-group-reconcile.ts';

/**
 * Full Cluster Group Runtime owning:
 * - node cryptographic identity (Ed25519 + X25519)
 * - AEAD AES-256-GCM + HMAC-SHA-256 `ClusterKeyring` (dual-gen with grace window & replay protection)
 * - 13-kind CRDT `AuthorityDocument` with Ed25519 identity-class sync
 * - fail-closed `ConfigReplicaState` + held pre-sync edits + chunked SHA-256 snapshot transfers + X25519 secret sync
 * - per-surface spread `ElectionNode` + fencing tokens + holdings ledger + singleton `ClusterRoles`
 * - NEVER stores raw symmetric group keys or private PEMs in plaintext SQLite (`secretStore` ONLY!)
 */
export class ClusterGroupRuntime extends ClusterGroupReconciliationBase {
  constructor(opts: ClusterGroupRuntimeOptions) {
    super(opts);

    try {
      this.restorePersistedState();
      if (opts.transport) this.attachTransport(opts.transport);
      if (this.material && this.synced && !this.isMemberRevoked(this.nodeId) && this.heldEdits.size > 0) {
        try {
          this.flushHeldEdits();
        } catch {
          // Isolate non-fatal held-edit flush errors during startup restore.
        }
      }
    } catch (err) {
      void this.dispose().catch(() => {});
      throw err;
    }
  }

  async createGroup(input: { readonly name: string; readonly joinKey?: string | undefined }): Promise<{
    readonly groupId: string;
    readonly name: string;
    readonly joinKey: string;
    readonly keyGeneration: number;
  }> {
    if (this.disposed) throw new Error('Cluster group runtime is disposed');
    if (this.isGroupTransitionInFlight() && this.pendingLeavePromise === null) {
      throw new Error('Cluster group transition is already in flight');
    }
    const name = input.name.trim();
    if (!name) throw new Error('Cluster group name cannot be empty');
    const initialEpoch = this.groupSessionEpoch;
    const groupId = generateGroupId();
    const joinKey = input.joinKey?.trim() || generateJoinKey();
    const joinVerifier = await deriveJoinVerifier(joinKey, groupId);
    if (this.disposed) throw new Error('Cluster group runtime is disposed');
    if (this.groupSessionEpoch !== initialEpoch || (this.isGroupTransitionInFlight() && this.pendingLeavePromise === null)) {
      throw new Error('Cluster group changed during group creation');
    }
    const nodeKeys = generateNodeKeyBundle();
    const symKey = generateSymmetricGroupKey();
    const now = this.clock.now();

    if (this.election || this.activeElectionStop) {
      const stopEpoch = ++this.groupSessionEpoch;
      this.pendingLeavePromise = null;
      this.activeTransitionEpochs.add(stopEpoch);
      const previousElection = this.election;
      const previousDetach = this.detachCurrentElection;
      this.election = null;
      this.detachCurrentElection = null;
      this.pendingElectionStart = null;
      if (previousElection) {
        void this.trackElectionStop(previousElection.stop());
      }
      try {
        while (this.activeElectionStop) {
          await this.activeElectionStop;
        }
      } finally {
        previousDetach?.();
        this.activeTransitionEpochs.delete(stopEpoch);
      }
      if (this.disposed) throw new Error('Cluster group runtime is disposed');
      if (this.groupSessionEpoch !== stopEpoch) {
        throw new Error('Cluster group changed during group creation');
      }
    }

    const nextMaterial: PersistedGroupMaterial = {
      groupId,
      groupName: name,
      joinKeyFingerprint: fingerprintJoinKey(joinVerifier),
      joinVerifier,
      nodeKeys,
      keyEpochs: [{ gen: 1, keyBase64Url: symKey, createdAt: now }],
    };
    const nextKeyring = this.createPersistedKeyring(nextMaterial.keyEpochs);
    let doc: AuthorityDocument = { groupId, entries: {} };
    doc = issueAuthorityEntry(doc, {
      kind: 'group',
      id: groupId,
      origin: this.nodeId,
      state: { name, joinKeyFingerprint: nextMaterial.joinKeyFingerprint },
    });
    doc = issueAuthorityEntry(doc, {
      kind: 'member',
      id: this.nodeId,
      origin: this.nodeId,
      state: {
        nodeId: this.nodeId,
        label: this.label,
        hostName: this.label,
        version: this.version,
        identityPublicPem: nodeKeys.identityPublicPem,
        agreementPublicPem: nodeKeys.agreementPublicPem,
        updatedAt: now,
      },
    });
    doc = issueAuthorityEntry(doc, {
      kind: 'key-epoch',
      id: '1',
      origin: this.nodeId,
      state: {
        gen: 1,
        createdAt: now,
        keyCommitment: keyCommitment(groupId, 1, symKey),
        recipientNodeIds: [this.nodeId],
        recipientAgreementKeyDigests: buildRecipientAgreementKeyDigests([
          { nodeId: this.nodeId, agreementPublicPem: nodeKeys.agreementPublicPem },
        ]),
        recipientAudienceDigest: computeActiveAudienceDigest([
          { nodeId: this.nodeId, agreementPublicPem: nodeKeys.agreementPublicPem },
        ]),
        knownRevokedMembersDigest: computeRevokedMembersDigest([]),
      },
    });

    try {
      this.persistStagedState({
        material: nextMaterial,
        writeVault: true,
        authority: doc,
        authorityCompactionHorizonMs: null,
        revokedObservedAtMs: null,
        configState: { entries: {} },
        heldEdits: new Map(),
        clearSecretRevisions: true,
        clearFencingTokens: true,
        synced: true,
      });
    } catch (err) {
      if (
        !this.disposed &&
        !this.isGroupTransitionInFlight() &&
        this.material &&
        !this.election &&
        !this.isMemberRevoked(this.nodeId)
      ) {
        this.initElection();
      }
      throw err;
    }

    const createEpoch = ++this.groupSessionEpoch;
    this.activeTransitionEpochs.add(createEpoch);
    try {
      this.resetGroupSessionState({ revokeTransportPeers: this.material !== null });
      this.material = nextMaterial;
      this.keyring = nextKeyring;
      this.authority = doc;
      this.authorityCompactionHorizonMs = 0;
      this.revokedObservedAtMs.clear();
      this.configState = { entries: {} };
      this.heldEdits.clear();
      this.secretRevisions.clear();
      this.synced = true;
    } finally {
      this.activeTransitionEpochs.delete(createEpoch);
    }

    this.syncLocalMemberVersionIfNeeded();
    this.sendPendingPeerAuths();
    this.transport?.send('*', JSON.stringify({ kind: 'mesh.hello' }));
    this.transport?.rechallengeUnauthenticatedPeers?.();
    this.initElection();

    return { groupId, name, joinKey, keyGeneration: 1 };
  }

  protected pruneAdmissionFailures(now: number): void {
    for (const [id, timestamps] of [...this.admissionFailures.entries()]) {
      const fresh = timestamps.filter((t) => now - t < ADMISSION_WINDOW_MS);
      if (fresh.length === 0) {
        this.admissionFailures.delete(id);
      } else if (fresh.length !== timestamps.length) {
        this.admissionFailures.set(id, fresh);
      }
    }
    this.globalAdmissionFailures = this.globalAdmissionFailures.filter((t) => now - t < ADMISSION_WINDOW_MS);
  }

  /**
   * Admit a candidate node using the group's join key (rate-limited, scrypt-verified).
   * Refuses forgotten members unless the group's join key has been rotated since `removedUnder`.
   */
  async admitMember(input: {
    readonly candidateNodeId: string;
    readonly candidateLabel: string;
    readonly candidateVersion: string;
    readonly candidatePublicKeys: NodePublicKeys;
    /** When the candidate made its keys, by its own clock. Older ones never replace newer ones. */
    readonly candidateKeysMadeAt?: number | undefined;
    readonly joinKey: string;
  }): Promise<
    | {
        readonly ok: true;
        readonly bundle: {
          readonly groupId: string;
          readonly groupName: string;
          readonly joinVerifier: string;
          readonly joinKeyFingerprint: string;
          readonly authorityDelta: SignedAuthorityDelta;
          readonly senderPublicKeys: NodePublicKeys;
          readonly configSnapshot: ConfigReplicaState;
          readonly fencingTokens?: Readonly<Record<string, number>> | undefined;
        };
      }
    | {
        readonly ok: false;
        readonly reason: string;
        readonly code:
          | 'NOT_IN_GROUP'
          | 'INVALID_CANDIDATE_ID'
          | 'INVALID_CANDIDATE_KEYS'
          | 'OUTDATED_CANDIDATE_KEYS'
          | 'RATE_LIMITED'
          | 'BAD_JOIN_KEY'
          | 'FORGOTTEN_REJOIN_BLOCKED'
          | 'JOIN_VERIFIER_DESYNCED';
      }
  > {
    const candidateNodeId = typeof input.candidateNodeId === 'string' ? input.candidateNodeId.trim() : '';
    if (candidateNodeId.length === 0) {
      return { ok: false, code: 'INVALID_CANDIDATE_ID', reason: 'Candidate nodeId cannot be empty' };
    }
    if (candidateNodeId.length > MAX_CANDIDATE_NODE_ID_LENGTH) {
      return {
        ok: false,
        code: 'INVALID_CANDIDATE_ID',
        reason: `Candidate nodeId exceeds maximum length (${MAX_CANDIDATE_NODE_ID_LENGTH} characters)`,
      };
    }
    if (candidateNodeId === this.nodeId) {
      return {
        ok: false,
        code: 'INVALID_CANDIDATE_ID',
        reason: 'Cannot admit local nodeId as a remote candidate',
      };
    }
    if (candidateNodeId === '*') {
      return {
        ok: false,
        code: 'INVALID_CANDIDATE_ID',
        reason: 'Candidate nodeId must not be reserved wildcard "*"',
      };
    }
    if (candidateNodeId.includes('@')) {
      return {
        ok: false,
        code: 'INVALID_CANDIDATE_ID',
        reason: 'Candidate nodeId must not contain reserved "@" delimiter',
      };
    }
    if (isPrototypeAuthorityKey(candidateNodeId)) {
      return {
        ok: false,
        code: 'INVALID_CANDIDATE_ID',
        reason: `Candidate nodeId "${candidateNodeId}" is a reserved prototype key`,
      };
    }
    if (this.disposed) {
      return { ok: false, code: 'NOT_IN_GROUP', reason: 'Cluster group runtime is disposed' };
    }
    if (this.isGroupTransitionInFlight()) {
      return { ok: false, code: 'NOT_IN_GROUP', reason: 'Cluster group transition is in flight' };
    }
    if (!this.material || !this.authority) {
      return { ok: false, code: 'NOT_IN_GROUP', reason: 'Node is not in a cluster group' };
    }
    if (this.isMemberRevoked(this.nodeId)) {
      return { ok: false, code: 'NOT_IN_GROUP', reason: 'Local node has been revoked from the cluster group' };
    }
    if (
      !input.candidatePublicKeys ||
      typeof input.candidatePublicKeys !== 'object' ||
      !isValidEd25519PublicPem(input.candidatePublicKeys.identityPublicPem) ||
      !isValidX25519PublicPem(input.candidatePublicKeys.agreementPublicPem)
    ) {
      return {
        ok: false,
        code: 'INVALID_CANDIDATE_KEYS',
        reason: 'Candidate public keys must be valid Ed25519 identity and non-low-order X25519 agreement PEMs',
      };
    }
    if (typeof input.joinKey !== 'string') {
      return { ok: false, code: 'BAD_JOIN_KEY', reason: 'Invalid cluster join key' };
    }
    const groupEntry = this.authority.entries[authorityEntryKey('group', this.material.groupId)];
    const authorityJoinFp =
      groupEntry &&
      !isEffectivelyRevoked(this.authority, 'group', this.material.groupId) &&
      typeof groupEntry.state.joinKeyFingerprint === 'string'
        ? groupEntry.state.joinKeyFingerprint.trim()
        : null;
    if (
      !this.hasConsistentJoinVerifier() ||
      authorityJoinFp === null ||
      authorityJoinFp.length === 0 ||
      authorityJoinFp !== this.material.joinKeyFingerprint
    ) {
      return {
        ok: false,
        code: 'JOIN_VERIFIER_DESYNCED',
        reason: 'Local joinVerifier does not match active group joinKeyFingerprint; refusing admission fail-closed',
      };
    }
    const now = this.clock.now();
    this.globalAdmissionFailures = this.globalAdmissionFailures.filter((t) => now - t < ADMISSION_WINDOW_MS);
    if (
      this.globalAdmissionInFlight >= ADMISSION_GLOBAL_MAX_IN_FLIGHT ||
      this.globalAdmissionFailures.length + this.globalAdmissionInFlight >= ADMISSION_GLOBAL_MAX_FAILURES
    ) {
      return { ok: false, code: 'RATE_LIMITED', reason: 'Too many concurrent or failed cluster join attempts' };
    }
    const recentFailures = (this.admissionFailures.get(candidateNodeId) ?? []).filter(
      (t) => now - t < ADMISSION_WINDOW_MS,
    );
    const inFlight = this.admissionInFlight.get(candidateNodeId) ?? 0;
    if (recentFailures.length + inFlight >= ADMISSION_MAX_FAILURES) {
      if (recentFailures.length > 0) {
        this.admissionFailures.set(candidateNodeId, recentFailures);
      } else {
        this.admissionFailures.delete(candidateNodeId);
      }
      return { ok: false, code: 'RATE_LIMITED', reason: 'Too many failed cluster join attempts' };
    }

    const initialGroupId = this.material.groupId;
    const initialSessionEpoch = this.groupSessionEpoch;
    this.admissionInFlight.set(candidateNodeId, inFlight + 1);
    this.globalAdmissionInFlight += 1;
    let derived: string;
    try {
      derived = await deriveJoinVerifier(input.joinKey, initialGroupId);
    } finally {
      if (this.groupSessionEpoch === initialSessionEpoch) {
        this.globalAdmissionInFlight = Math.max(0, this.globalAdmissionInFlight - 1);
        const remaining = (this.admissionInFlight.get(candidateNodeId) ?? 0) - 1;
        if (remaining <= 0) {
          this.admissionInFlight.delete(candidateNodeId);
        } else {
          this.admissionInFlight.set(candidateNodeId, remaining);
        }
      }
    }

    if (
      this.disposed ||
      this.isGroupTransitionInFlight() ||
      !this.material ||
      !this.authority ||
      this.material.groupId !== initialGroupId ||
      this.groupSessionEpoch !== initialSessionEpoch
    ) {
      return { ok: false, code: 'NOT_IN_GROUP', reason: 'Cluster group changed or was left during admission' };
    }
    if (this.isMemberRevoked(this.nodeId)) {
      return { ok: false, code: 'NOT_IN_GROUP', reason: 'Local node has been revoked from the cluster group' };
    }
    const postGroupEntry = this.authority.entries[authorityEntryKey('group', this.material.groupId)];
    const postAuthorityJoinFp =
      postGroupEntry &&
      !isEffectivelyRevoked(this.authority, 'group', this.material.groupId) &&
      typeof postGroupEntry.state.joinKeyFingerprint === 'string'
        ? postGroupEntry.state.joinKeyFingerprint.trim()
        : null;
    if (
      !this.hasConsistentJoinVerifier() ||
      postAuthorityJoinFp === null ||
      postAuthorityJoinFp.length === 0 ||
      postAuthorityJoinFp !== this.material.joinKeyFingerprint
    ) {
      return {
        ok: false,
        code: 'JOIN_VERIFIER_DESYNCED',
        reason: 'Local joinVerifier does not match active group joinKeyFingerprint; refusing admission fail-closed',
      };
    }

    const postNow = this.clock.now();
    if (!secretsMatch(derived, this.material.joinVerifier)) {
      this.pruneAdmissionFailures(postNow);
      this.globalAdmissionFailures.push(postNow);
      const currentFailures = (this.admissionFailures.get(candidateNodeId) ?? []).filter(
        (t) => postNow - t < ADMISSION_WINDOW_MS,
      );
      currentFailures.push(postNow);
      if (this.admissionFailures.has(candidateNodeId)) {
        this.admissionFailures.delete(candidateNodeId);
      } else {
        while (this.admissionFailures.size >= MAX_ADMISSION_FAILURE_KEYS) {
          const oldestKey = this.admissionFailures.keys().next().value;
          if (oldestKey === undefined) break;
          this.admissionFailures.delete(oldestKey);
        }
      }
      this.admissionFailures.set(candidateNodeId, currentFailures);
      return { ok: false, code: 'BAD_JOIN_KEY', reason: 'Invalid cluster join key' };
    }

    // Check if candidate was forgotten under the current join key fingerprint
    const existingEntries = this.memberEntriesForNode(candidateNodeId);
    const revokedUnderCurrentKey = existingEntries.some(
      (e) => e.revoked && e.revoked.removedUnder === this.material!.joinKeyFingerprint,
    );
    if (revokedUnderCurrentKey) {
      return {
        ok: false,
        code: 'FORGOTTEN_REJOIN_BLOCKED',
        reason: 'Member was forgotten under this join key; rotate the join key before rejoining',
      };
    }

    this.admissionFailures.delete(candidateNodeId);
    const activeKey = this.keyring.getCurrentKey();
    if (!activeKey || activeKey.revoked) {
      return { ok: false, code: 'NOT_IN_GROUP', reason: 'ClusterKeyring has no active unrevoked symmetric group key' };
    }
    const priorActiveEntries = authorityMemberEntriesForNode(this.authority, candidateNodeId).filter(
      (entry) => !isEffectivelyRevoked(this.authority!, 'member', entry.id),
    );
    const keypairChanged = priorActiveEntries.some(
      (entry) =>
        !sameEd25519PublicKey(entry.state.identityPublicPem, input.candidatePublicKeys.identityPublicPem) ||
        !sameX25519PublicKey(entry.state.agreementPublicPem, input.candidatePublicKeys.agreementPublicPem),
    );
    const { candidateKeysMadeAt } = input;
    if (
      keypairChanged &&
      candidateKeysMadeAt !== undefined &&
      priorActiveEntries.some(({ state }) => typeof state.keysMadeAt === 'number' && state.keysMadeAt > candidateKeysMadeAt)
    ) {
      return {
        ok: false,
        code: 'OUTDATED_CANDIDATE_KEYS',
        reason: 'Candidate has joined with newer keys since these were made',
      };
    }

    let nextAuthority: AuthorityDocument = this.authority;
    let memberSlotId: string;
    if (keypairChanged) {
      // Allocate a fresh unused member slot so every prior active slot with the superseded keypair
      // is terminally tombstoned (`superseded-by-readmission`, no `removedUnder`).
      const baseSlotId = `${candidateNodeId}@${this.material.joinKeyFingerprint}`;
      if (!Object.prototype.hasOwnProperty.call(nextAuthority.entries, authorityEntryKey('member', baseSlotId))) {
        memberSlotId = baseSlotId;
      } else {
        let suffix = 2;
        while (true) {
          const nextSlotId = `${baseSlotId}.${suffix}`;
          if (!Object.prototype.hasOwnProperty.call(nextAuthority.entries, authorityEntryKey('member', nextSlotId))) {
            memberSlotId = nextSlotId;
            break;
          }
          suffix += 1;
        }
      }
    } else {
      const existingActiveSlot = selectAuthoritativeMemberSlot(nextAuthority, candidateNodeId);
      if (existingActiveSlot) {
        memberSlotId = existingActiveSlot.id;
      } else {
        const primaryEntry = nextAuthority.entries[authorityEntryKey('member', candidateNodeId)];
        memberSlotId =
          primaryEntry && isEffectivelyRevoked(nextAuthority, 'member', primaryEntry.id)
            ? `${candidateNodeId}@${this.material.joinKeyFingerprint}`
            : candidateNodeId;
        const initialSlotEntry = nextAuthority.entries[authorityEntryKey('member', memberSlotId)];
        if (initialSlotEntry && isEffectivelyRevoked(nextAuthority, 'member', initialSlotEntry.id)) {
          let suffix = 2;
          while (true) {
            const nextSlotId = `${candidateNodeId}@${this.material.joinKeyFingerprint}.${suffix}`;
            const nextSlotEntry = nextAuthority.entries[authorityEntryKey('member', nextSlotId)];
            if (!nextSlotEntry || !isEffectivelyRevoked(nextAuthority, 'member', nextSlotEntry.id)) {
              memberSlotId = nextSlotId;
              break;
            }
            suffix += 1;
          }
        }
      }
    }
    // Revoke any OTHER active member slot for this logical candidateNodeId (without `removedUnder`
    // so it supersedes stale keypairs without blocking the current join key)
    let revokedAnySlot = false;
    for (const existing of authorityMemberEntriesForNode(nextAuthority, candidateNodeId)) {
      if (existing.id !== memberSlotId && !isEffectivelyRevoked(nextAuthority, 'member', existing.id)) {
        nextAuthority = revokeAuthorityEntry(nextAuthority, {
          kind: 'member',
          id: existing.id,
          origin: this.nodeId,
          reason: 'superseded-by-readmission',
          at: postNow,
        });
        const supersededEntry = nextAuthority.entries[authorityEntryKey('member', existing.id)];
        if (!isValidAuthorityEntry(supersededEntry)) {
          return {
            ok: false,
            code: 'INVALID_CANDIDATE_ID',
            reason: `Invalid superseded member authority entry for "${existing.id}"`,
          };
        }
        revokedAnySlot = true;
      }
    }
    nextAuthority = issueAuthorityEntry(nextAuthority, {
      kind: 'member',
      id: memberSlotId,
      origin: this.nodeId,
      state: {
        nodeId: candidateNodeId,
        label: this.nameOnLettingIn(candidateNodeId, input.candidateLabel),
        hostName: input.candidateLabel,
        version: input.candidateVersion,
        identityPublicPem: input.candidatePublicKeys.identityPublicPem,
        agreementPublicPem: input.candidatePublicKeys.agreementPublicPem,
        ...(candidateKeysMadeAt !== undefined ? { keysMadeAt: candidateKeysMadeAt } : {}),
        updatedAt: postNow,
      },
    });
    const issuedEntry = nextAuthority.entries[authorityEntryKey('member', memberSlotId)];
    if (!isValidAuthorityEntry(issuedEntry)) {
      return {
        ok: false,
        code: 'INVALID_CANDIDATE_KEYS',
        reason: `Constructed member authority entry for "${memberSlotId}" failed validation`,
      };
    }

    let delta: SignedAuthorityDelta;
    if (
      keypairChanged ||
      revokedAnySlot ||
      this.isKeyEpochExposedToRevokedMember(nextAuthority, activeKey.gen)
    ) {
      // Active member was re-admitted with a different keypair, a redundant active member slot
      // was tombstoned, or the active key-epoch metadata (e.g. compact recipientAudienceDigest)
      // no longer validates against `nextAuthority`: immediately rotate symmetric epoch so the
      // new key-epoch metadata matches `nextAuthority` before persistence and broadcast.
      const rotated = this.rotateSymmetricKeyInternal({
        revokePrevious: true,
        baseAuthority: nextAuthority,
      });
      delta = rotated.delta;
      if (keypairChanged) {
        this.pendingPeerChallenges.delete(candidateNodeId);
        this.pendingOutboundClientChallenges.delete(candidateNodeId);
        this.transport?.revokePeerAuth?.(candidateNodeId);
      }
    } else {
      delta = buildSignedAuthorityDelta({
        groupId: this.material.groupId,
        senderNodeId: this.nodeId,
        senderIdentityPrivatePem: this.material.nodeKeys.identityPrivatePem,
        entries: Object.values(nextAuthority.entries),
        currentKeyEpoch: {
          gen: activeKey.gen,
          keyBase64Url: activeKey.keyBase64Url,
          joinVerifier: this.material.joinVerifier,
        },
        activeMembers: this.listActiveAgreementMembersFrom(nextAuthority),
        issuedAt: postNow,
        ...(this.authorityCompactionHorizonMs > 0
          ? { compactionHorizonMs: this.authorityCompactionHorizonMs }
          : {}),
      });

      this.persistAuthorityDocument(nextAuthority);
      this.authority = nextAuthority;
      this.broadcastSignedAuthorityDelta(delta);
      this.election?.refreshPeerVersions();
    }

    this.sendPendingPeerAuths();
    this.transport?.send(candidateNodeId, JSON.stringify({ kind: 'mesh.hello' }));
    this.transport?.rechallengeUnauthenticatedPeers?.();

    const fencingTokens = this.collectCurrentFencingTokens();
    return {
      ok: true,
      bundle: {
        groupId: this.material.groupId,
        groupName: this.material.groupName,
        joinVerifier: this.material.joinVerifier,
        joinKeyFingerprint: this.material.joinKeyFingerprint,
        authorityDelta: delta,
        senderPublicKeys: {
          identityPublicPem: this.material.nodeKeys.identityPublicPem,
          agreementPublicPem: this.material.nodeKeys.agreementPublicPem,
        },
        configSnapshot: this.configState,
        ...(Object.keys(fencingTokens).length > 0 ? { fencingTokens } : {}),
      },
    };
  }

  /** Signs with the key by which the other machines of the group know this one. */
  signAsMember(payload: string): string {
    if (!this.material) throw new Error('This machine is not in a group.');
    return signWithIdentity(this.material.nodeKeys.identityPrivatePem, payload);
  }

  /** Complete joining an existing group using an admission bundle returned by a peer. */
  joinFromAdmissionBundle(input: {
    readonly nodeKeys: NodeKeyBundle;
    readonly bundle: {
      readonly groupId: string;
      readonly groupName: string;
      readonly joinVerifier: string;
      readonly joinKeyFingerprint: string;
      readonly authorityDelta: SignedAuthorityDelta;
      readonly senderPublicKeys: NodePublicKeys;
      readonly configSnapshot: ConfigReplicaState;
      readonly fencingTokens?: Readonly<Record<string, number>> | undefined;
    };
  }): { readonly ok: true; readonly keyGeneration: number } | { readonly ok: false; readonly reason: string } {
    if (this.disposed) {
      return { ok: false, reason: 'Cluster group runtime is disposed' };
    }
    if (this.isGroupTransitionInFlight() && this.pendingLeavePromise === null) {
      return { ok: false, reason: 'Cluster group transition is in flight' };
    }
    if (
      !input.nodeKeys ||
      typeof input.nodeKeys !== 'object' ||
      !isValidEd25519KeyPair(input.nodeKeys.identityPublicPem, input.nodeKeys.identityPrivatePem) ||
      !isValidX25519KeyPair(input.nodeKeys.agreementPublicPem, input.nodeKeys.agreementPrivatePem)
    ) {
      return {
        ok: false,
        reason: 'Invalid or mismatched Ed25519/X25519 node keypair in admission join input',
      };
    }
    if (!isValidGroupId(input.bundle.groupId)) {
      return { ok: false, reason: `Invalid cluster groupId "${input.bundle.groupId}" in admission bundle` };
    }
    const trimmedBundleGroupName =
      typeof input.bundle.groupName === 'string' ? input.bundle.groupName.trim() : '';
    if (trimmedBundleGroupName.length === 0) {
      return { ok: false, reason: 'Admission bundle groupName cannot be empty' };
    }
    if (
      typeof input.bundle.joinVerifier !== 'string' ||
      input.bundle.joinVerifier.trim().length === 0 ||
      input.bundle.joinVerifier !== input.bundle.joinVerifier.trim() ||
      fingerprintJoinKey(input.bundle.joinVerifier) !== input.bundle.joinKeyFingerprint
    ) {
      return { ok: false, reason: 'Admission bundle joinVerifier must be trimmed and match joinKeyFingerprint' };
    }
    const emptyDoc: AuthorityDocument = { groupId: input.bundle.groupId, entries: {} };
    const applied = verifyAndApplyAuthorityDelta({
      doc: emptyDoc,
      delta: input.bundle.authorityDelta,
      senderKeys: input.bundle.senderPublicKeys,
      localNodeId: this.nodeId,
      localAgreementPrivatePem: input.nodeKeys.agreementPrivatePem,
      nowMs: this.clock.now(),
    });
    if (!applied.ok || !applied.unsealedKeyEpoch) {
      return { ok: false, reason: applied.reason ?? 'Admission bundle did not contain sealed group key for this node' };
    }
    if (!isLogicalMemberActive(applied.doc, input.bundle.authorityDelta.senderNodeId, input.bundle.senderPublicKeys)) {
      return {
        ok: false,
        reason: `Admission bundle sender "${input.bundle.authorityDelta.senderNodeId}" public keys do not match an active member entry`,
      };
    }
    if (
      !isLogicalMemberActive(applied.doc, this.nodeId, {
        identityPublicPem: input.nodeKeys.identityPublicPem,
        agreementPublicPem: input.nodeKeys.agreementPublicPem,
      })
    ) {
      return {
        ok: false,
        reason: `Local node "${this.nodeId}" is not an active member with matching public keys in admission authority document`,
      };
    }
    const commitmentCheck = this.verifyKeyEpochCommitment(applied.doc, input.bundle.groupId, applied.unsealedKeyEpoch);
    if (!commitmentCheck.ok) {
      return { ok: false, reason: commitmentCheck.reason };
    }
    if (applied.unsealedKeyEpoch.gen >= Number.MAX_SAFE_INTEGER) {
      return {
        ok: false,
        reason: 'Admission bundle key-epoch generation exceeds safe bound',
      };
    }
    for (const entry of Object.values(applied.doc.entries)) {
      if (entry.kind !== 'key-epoch') continue;
      const entryGen = parseCanonicalKeyEpochId(entry.id);
      if (
        entryGen === null ||
        entryGen > applied.unsealedKeyEpoch.gen ||
        entryGen >= Number.MAX_SAFE_INTEGER
      ) {
        return {
          ok: false,
          reason: `Admission bundle contains invalid or out-of-bounds key-epoch:${entry.id}`,
        };
      }
    }
    if (this.isKeyEpochExposedToRevokedMember(applied.doc, applied.unsealedKeyEpoch.gen)) {
      return {
        ok: false,
        reason: 'Admission bundle key epoch is missing required audience/revocation metadata or is exposed to a revoked member',
      };
    }
    const admittedGroupEntry = applied.doc.entries[authorityEntryKey('group', input.bundle.groupId)];
    const admittedGroupActive =
      Boolean(admittedGroupEntry) && !isEffectivelyRevoked(applied.doc, 'group', input.bundle.groupId);
    const signedGroupName =
      admittedGroupActive && typeof admittedGroupEntry?.state.name === 'string'
        ? admittedGroupEntry.state.name.trim()
        : '';
    if (signedGroupName.length === 0) {
      return {
        ok: false,
        reason: 'Admission bundle missing valid signed group name',
      };
    }
    if (trimmedBundleGroupName !== signedGroupName) {
      return {
        ok: false,
        reason: 'Admission bundle groupName disagrees with signed group authority entry',
      };
    }
    const admittedJoinFp =
      admittedGroupActive && typeof admittedGroupEntry?.state.joinKeyFingerprint === 'string'
        ? admittedGroupEntry.state.joinKeyFingerprint.trim()
        : '';
    if (!admittedJoinFp || admittedJoinFp !== input.bundle.joinKeyFingerprint) {
      return {
        ok: false,
        reason: 'Admission bundle missing valid signed group joinKeyFingerprint or disagrees with bundle',
      };
    }
    if (
      applied.unsealedKeyEpoch.joinVerifier !== undefined &&
      !secretsMatch(applied.unsealedKeyEpoch.joinVerifier, input.bundle.joinVerifier)
    ) {
      return {
        ok: false,
        reason: 'Admission bundle joinVerifier disagrees with sealed key epoch joinVerifier',
      };
    }
    for (const [entryKey, entry] of Object.entries(applied.doc.entries)) {
      const allowTerminalMaxRev =
        entry.revoked !== undefined && entry.revision === Number.MAX_SAFE_INTEGER;
      if (entry.revision >= Number.MAX_SAFE_INTEGER && !allowTerminalMaxRev) {
        return {
          ok: false,
          reason: `Admission bundle contains authority entry "${entryKey}" with exhausted revision`,
        };
      }
    }
    let mergedConfigState: ConfigReplicaState;
    try {
      mergedConfigState = mergeConfigReplica({ entries: {} }, input.bundle.configSnapshot).state;
    } catch (err) {
      return { ok: false, reason: err instanceof Error ? err.message : 'Invalid config snapshot in admission bundle' };
    }
    for (const [path, entry] of Object.entries(mergedConfigState.entries)) {
      const allowTerminalMaxRev =
        entry.deleted === true && entry.revision === Number.MAX_SAFE_INTEGER;
      if (entry.revision >= Number.MAX_SAFE_INTEGER && !allowTerminalMaxRev) {
        return {
          ok: false,
          reason: `Admission bundle contains config entry "${path}" with exhausted revision`,
        };
      }
    }

    let validatedFencingTokens: Record<string, number> | undefined;
    if (input.bundle.fencingTokens !== undefined) {
      if (
        !input.bundle.fencingTokens ||
        typeof input.bundle.fencingTokens !== 'object' ||
        Array.isArray(input.bundle.fencingTokens)
      ) {
        return { ok: false, reason: 'Malformed fencingTokens in admission bundle' };
      }
      validatedFencingTokens = {};
      for (const [surfaceId, rawToken] of Object.entries(input.bundle.fencingTokens)) {
        if (
          !isSurfaceId(surfaceId) ||
          isPrototypeAuthorityKey(surfaceId) ||
          typeof rawToken !== 'number' ||
          !Number.isSafeInteger(rawToken) ||
          rawToken < 1 ||
          rawToken > MAX_CATCHUP_FENCING_TOKEN
        ) {
          return {
            ok: false,
            reason: `Invalid fencingToken entry "${surfaceId}" in admission bundle`,
          };
        }
        validatedFencingTokens[surfaceId] = rawToken;
      }
    }

    const joinNowMs = this.clock.now();
    const nextRevokedObservedAtMs = this.computeNextRevokedObservedMap(applied.doc, joinNowMs, new Map());
    const maxSafeJoinHorizon =
      Math.max(0, joinNowMs - DEFAULT_AUTHORITY_COMPACTION_RETENTION_MS) + MAX_AUTHORITY_CLOCK_SKEW_MS;
    const joinedCompactionHorizonMs =
      typeof input.bundle.authorityDelta.compactionHorizonMs === 'number' &&
      Number.isSafeInteger(input.bundle.authorityDelta.compactionHorizonMs) &&
      input.bundle.authorityDelta.compactionHorizonMs > 0
        ? Math.min(input.bundle.authorityDelta.compactionHorizonMs, maxSafeJoinHorizon)
        : 0;

    const epoch: KeyEpochEntry = {
      gen: applied.unsealedKeyEpoch.gen,
      keyBase64Url: applied.unsealedKeyEpoch.keyBase64Url,
      createdAt: joinNowMs,
    };
    let nextKeyring: ClusterKeyring;
    try {
      nextKeyring = this.createPersistedKeyring([epoch]);
    } catch (err) {
      return {
        ok: false,
        reason: err instanceof Error ? err.message : 'Invalid symmetric key epoch in admission bundle',
      };
    }

    const nextMaterial: PersistedGroupMaterial = {
      groupId: input.bundle.groupId,
      groupName: signedGroupName,
      joinKeyFingerprint: input.bundle.joinKeyFingerprint,
      joinVerifier: input.bundle.joinVerifier,
      nodeKeys: input.nodeKeys,
      keyEpochs: [epoch],
    };

    this.persistStagedState({
      material: nextMaterial,
      writeVault: true,
      authority: applied.doc,
      authorityCompactionHorizonMs: joinedCompactionHorizonMs > 0 ? joinedCompactionHorizonMs : null,
      revokedObservedAtMs: nextRevokedObservedAtMs,
      configState: mergedConfigState,
      clearSecretRevisions: true,
      clearFencingTokens: true,
      ...(validatedFencingTokens ? { initialFencingTokens: validatedFencingTokens } : {}),
      synced: true,
    });

    const joinEpoch = ++this.groupSessionEpoch;
    this.pendingLeavePromise = null;
    this.activeTransitionEpochs.add(joinEpoch);
    let previouslyHeld: ClusterRoleName[] = [];
    try {
      if (this.election) {
        const previousElection = this.election;
        previouslyHeld = CLUSTER_ROLE_NAMES.filter((r) =>
          previousElection.holdsSurface(surfaceIdFor(clusterRoleSurface(r))),
        );
        this.detachCurrentElection?.();
        this.detachCurrentElection = null;
        this.election = null;
        this.pendingElectionStart = null;
        void this.trackElectionStop(previousElection.stop());
      } else {
        this.pendingElectionStart = null;
      }
      this.resetGroupSessionState({ revokeTransportPeers: this.material !== null });

      this.material = nextMaterial;
      this.keyring = nextKeyring;
      this.authority = applied.doc;
      this.authorityCompactionHorizonMs = joinedCompactionHorizonMs;
      this.revokedObservedAtMs = nextRevokedObservedAtMs;
      this.configState = mergedConfigState;
      this.secretRevisions.clear();
      this.synced = true;
    } finally {
      this.activeTransitionEpochs.delete(joinEpoch);
    }

    for (const role of previouslyHeld) {
      this.roles.announce(role, false);
    }
    if (this.disposed || this.groupSessionEpoch !== joinEpoch) {
      return { ok: true, keyGeneration: epoch.gen };
    }
    this.syncLocalMemberVersionIfNeeded();
    this.sendPendingPeerAuths();
    this.transport?.send('*', JSON.stringify({ kind: 'mesh.hello' }));
    this.transport?.rechallengeUnauthenticatedPeers?.();
    this.initElection();
    try {
      this.flushHeldEdits();
    } catch {
      // Isolate non-fatal held-edit flush errors after group join commit.
    }

    return { ok: true, keyGeneration: epoch.gen };
  }

  /**
   * Forget (evict) a member:
   * 1. Terminally tombstones all active `member` entries for `targetNodeId` with `removedUnder = current joinKeyFingerprint`.
   * 2. Immediately rotates symmetric group key to `gen + 1` with `revokePrevious: true` (closing grace window
   *    for old epochs!) and seals it ONLY for remaining active members.
   * 3. Broadcasts the Ed25519-signed identity-class authority delta.
   */
  forgetMember(targetNodeId: string, reason = 'forgotten-by-operator'): {
    readonly ok: boolean;
    readonly keyGeneration: number;
    readonly authorityDelta?: SignedAuthorityDelta | undefined;
    readonly reason?: string | undefined;
  } {
    if (this.disposed) {
      return { ok: false, keyGeneration: 0, reason: 'Cluster group runtime is disposed' };
    }
    if (this.isGroupTransitionInFlight()) {
      return {
        ok: false,
        keyGeneration: this.keyring.getCurrentGeneration(),
        reason: 'Cluster group transition is in flight',
      };
    }
    if (!this.material || !this.authority) {
      return { ok: false, keyGeneration: 0, reason: 'Node is not in a cluster group' };
    }
    if (this.isMemberRevoked(this.nodeId)) {
      return {
        ok: false,
        keyGeneration: this.keyring.getCurrentGeneration(),
        reason: 'Local node has been revoked from the cluster group',
      };
    }
    const trimmedTarget = typeof targetNodeId === 'string' ? targetNodeId.trim() : '';
    const atIdx = trimmedTarget.indexOf('@');
    const logical = atIdx === -1 ? trimmedTarget : trimmedTarget.slice(0, atIdx);
    const suffix = atIdx === -1 ? null : trimmedTarget.slice(atIdx + 1);
    if (
      !trimmedTarget ||
      trimmedTarget === '*' ||
      trimmedTarget.startsWith('*@') ||
      trimmedTarget.startsWith('@') ||
      trimmedTarget.endsWith('@') ||
      trimmedTarget.length > MAX_FORGET_NODE_ID_LENGTH ||
      logical.length === 0 ||
      logical !== logical.trim() ||
      logical === '*' ||
      isPrototypeAuthorityKey(trimmedTarget) ||
      isPrototypeAuthorityKey(logical) ||
      (suffix !== null && (suffix.length === 0 || suffix !== suffix.trim() || suffix.includes('@')))
    ) {
      return { ok: false, keyGeneration: this.keyring.getCurrentGeneration(), reason: 'Invalid targetNodeId' };
    }
    if (trimmedTarget === this.nodeId || logical === this.nodeId) {
      return { ok: false, keyGeneration: this.keyring.getCurrentGeneration(), reason: 'Use leaveGroup() to remove self' };
    }
    const now = this.clock.now();
    // Always query by logical nodeId so calling forgetMember('<nodeId>@<suffix>') revokes
    // EVERY active slot for that logical member (preventing slot resurrection on key rotation).
    const targetEntries = this.memberEntriesForNode(logical);
    const exactEntry = this.authority.entries[authorityEntryKey('member', trimmedTarget)];
    if (
      exactEntry &&
      exactEntry.kind === 'member' &&
      !targetEntries.some((entry) => entry.id === exactEntry.id)
    ) {
      targetEntries.push(exactEntry);
    }
    const activeIds = targetEntries.filter((e) => !e.revoked).map((e) => e.id);
    const revokedSlotIds =
      activeIds.length > 0
        ? activeIds
        : targetEntries.length > 0
          ? targetEntries.map((e) => e.id)
          : [trimmedTarget];
    let stagedAuthority: AuthorityDocument = this.authority;
    for (const id of revokedSlotIds) {
      stagedAuthority = revokeAuthorityEntry(stagedAuthority, {
        kind: 'member',
        id,
        origin: this.nodeId,
        reason,
        removedUnder: this.material.joinKeyFingerprint,
        at: now,
      });
      const constructed = stagedAuthority.entries[authorityEntryKey('member', id)];
      if (!isValidAuthorityEntry(constructed)) {
        return {
          ok: false,
          keyGeneration: this.keyring.getCurrentGeneration(),
          reason: `Invalid member revocation authority entry for "${id}"`,
        };
      }
    }
    const peerIdsToRevoke = new Set<string>([trimmedTarget, logical]);
    for (const id of revokedSlotIds) {
      peerIdsToRevoke.add(id);
      const entry = stagedAuthority.entries[authorityEntryKey('member', id)];
      if (entry) {
        peerIdsToRevoke.add(logicalMemberNodeId(entry));
      }
    }
    const revokeCommittedPeers = (): void => {
      for (const id of peerIdsToRevoke) {
        this.pendingPeerChallenges.delete(id);
        this.pendingOutboundClientChallenges.delete(id);
        this.pendingConfigSnapshotPeers.delete(id);
        this.snapshotsOut.forget(id);
        this.fencingSyncEligiblePeers.delete(id);
        try {
          this.transport?.revokePeerAuth?.(id);
        } catch {
          // isolate transport revoke errors so remaining peers and election refresh still run
        }
      }
    };
    const rotated = this.rotateSymmetricKeyInternal({
      revokePrevious: true,
      baseAuthority: stagedAuthority,
      onCommittedAfterBroadcast: revokeCommittedPeers,
    });
    return { ok: true, keyGeneration: rotated.gen, authorityDelta: rotated.delta };
  }

  /** Rotate symmetric group key epoch (and optionally rotate the join key so forgotten peers can rejoin). */
  async rotateKeys(options?: {
    readonly rotateJoinKey?: boolean | undefined;
    readonly newJoinKey?: string | undefined;
    readonly revokePrevious?: boolean | undefined;
  }): Promise<{
    readonly keyGeneration: number;
    readonly newJoinKey?: string | undefined;
    readonly authorityDelta: SignedAuthorityDelta;
  }> {
    if (this.disposed) {
      throw new Error('Cluster group runtime is disposed');
    }
    if (this.isGroupTransitionInFlight()) {
      throw new Error('Cluster group transition is in flight');
    }
    if (!this.material || !this.authority) {
      throw new Error('Node is not in a cluster group');
    }
    if (this.isMemberRevoked(this.nodeId)) {
      throw new Error('Local node has been revoked from the cluster group');
    }
    let newJoinKey: string | undefined;
    let stagedMaterial: PersistedGroupMaterial | undefined;
    let stagedAuthority: AuthorityDocument | undefined;
    if (options?.rotateJoinKey || options?.newJoinKey) {
      const initialGroupId = this.material.groupId;
      const initialSessionEpoch = this.groupSessionEpoch;
      newJoinKey = options.newJoinKey?.trim() || generateJoinKey();
      const joinVerifier = await deriveJoinVerifier(newJoinKey, initialGroupId);
      if (this.disposed) {
        throw new Error('Cluster group runtime is disposed');
      }
      if (
        this.isGroupTransitionInFlight() ||
        !this.material ||
        !this.authority ||
        this.material.groupId !== initialGroupId ||
        this.groupSessionEpoch !== initialSessionEpoch
      ) {
        throw new Error('Cluster group changed or was left during key rotation');
      }
      if (this.isMemberRevoked(this.nodeId)) {
        throw new Error('Local node has been revoked from the cluster group');
      }
      const joinKeyFingerprint = fingerprintJoinKey(joinVerifier);
      stagedMaterial = {
        ...this.material,
        joinVerifier,
        joinKeyFingerprint,
      };
      stagedAuthority = issueAuthorityEntry(this.authority, {
        kind: 'group',
        id: this.material.groupId,
        origin: this.nodeId,
        state: { name: this.material.groupName, joinKeyFingerprint },
      });
    }
    const rotated = this.rotateSymmetricKeyInternal({
      revokePrevious: options?.revokePrevious,
      ...(stagedMaterial ? { baseMaterial: stagedMaterial } : {}),
      ...(stagedAuthority ? { baseAuthority: stagedAuthority } : {}),
    });
    return {
      keyGeneration: rotated.gen,
      ...(newJoinKey ? { newJoinKey } : {}),
      authorityDelta: rotated.delta,
    };
  }

  protected rotateSymmetricKeyInternal(options?: {
    readonly revokePrevious?: boolean | undefined;
    readonly baseMaterial?: PersistedGroupMaterial | undefined;
    readonly baseAuthority?: AuthorityDocument | undefined;
    readonly onCommittedAfterBroadcast?: (() => void) | undefined;
  }): {
    readonly gen: number;
    readonly delta: SignedAuthorityDelta;
  } {
    const baseMaterial = options?.baseMaterial ?? this.material;
    const baseAuthority = options?.baseAuthority ?? this.authority;
    if (!baseMaterial || !baseAuthority) throw new Error('Node is not in a cluster group');

    const staged = this.stageSymmetricKeyRotation({
      baseAuthority,
      baseMaterial,
      baseKeyring: this.keyring,
      revokePrevious: Boolean(options?.revokePrevious),
      nowMs: this.clock.now(),
    });

    this.persistStagedState({
      material: staged.nextMaterial,
      writeVault: true,
      authority: staged.nextAuthority,
      revokedObservedAtMs: staged.nextRevokedObservedAtMs,
      ...(staged.nextCompactionHorizonMs > this.authorityCompactionHorizonMs
        ? { authorityCompactionHorizonMs: staged.nextCompactionHorizonMs }
        : {}),
    });

    this.keyring = staged.nextKeyring;
    this.material = staged.nextMaterial;
    this.authority = staged.nextAuthority;
    this.authorityCompactionHorizonMs = staged.nextCompactionHorizonMs;
    this.revokedObservedAtMs = staged.nextRevokedObservedAtMs;
    try {
      this.broadcastSignedAuthorityDelta(staged.delta);
    } finally {
      try {
        options?.onCommittedAfterBroadcast?.();
      } finally {
        if (
          !this.disposed &&
          !this.isGroupTransitionInFlight() &&
          !this.election &&
          !this.isMemberRevoked(this.nodeId)
        ) {
          try {
            this.syncLocalMemberVersionIfNeeded();
          } catch {
            // isolate version broadcast failure so election recovery still starts
          }
          this.initElection();
        } else if (!this.disposed && !this.isGroupTransitionInFlight() && this.election) {
          this.election.refreshPeerVersions();
        }
      }
    }
    if (!this.disposed && !this.isGroupTransitionInFlight() && !this.isMemberRevoked(this.nodeId)) this.resendConfigSnapshots();
    return { gen: staged.nextGen, delta: staged.delta };
  }

  renameGroup(newName: string): void {
    if (this.disposed) throw new Error('Cluster group runtime is disposed');
    if (this.isGroupTransitionInFlight()) throw new Error('Cluster group transition is in flight');
    if (!this.material || !this.authority) throw new Error('Node is not in a cluster group');
    if (this.isMemberRevoked(this.nodeId)) {
      throw new Error('Local node has been revoked from the cluster group');
    }
    const trimmed = newName.trim();
    if (!trimmed) throw new Error('Cluster group name cannot be empty');
    const nowMs = this.clock.now();
    const nextMaterial: PersistedGroupMaterial = { ...this.material, groupName: trimmed };
    const { doc: compactedAuthority, nextCompactionHorizonMs, nextRevokedObservedAtMs } =
      this.compactAuthorityForWrite(this.authority, nowMs);
    const nextAuthority = issueAuthorityEntry(compactedAuthority, {
      kind: 'group',
      id: nextMaterial.groupId,
      origin: this.nodeId,
      state: { name: trimmed, joinKeyFingerprint: nextMaterial.joinKeyFingerprint },
    });
    const active = this.keyring.getCurrentKey();
    const delta = buildSignedAuthorityDelta({
      groupId: nextMaterial.groupId,
      senderNodeId: this.nodeId,
      senderIdentityPrivatePem: nextMaterial.nodeKeys.identityPrivatePem,
      entries: Object.values(nextAuthority.entries),
      ...(active && !active.revoked
        ? {
            currentKeyEpoch: {
              gen: active.gen,
              keyBase64Url: active.keyBase64Url,
              ...(this.hasConsistentJoinVerifier() ? { joinVerifier: nextMaterial.joinVerifier } : {}),
            },
          }
        : {}),
      activeMembers: this.listActiveAgreementMembersFrom(nextAuthority),
      issuedAt: nowMs,
      ...(nextCompactionHorizonMs > 0 ? { compactionHorizonMs: nextCompactionHorizonMs } : {}),
    });
    this.persistStagedState({
      material: nextMaterial,
      writeVault: true,
      authority: nextAuthority,
      revokedObservedAtMs: nextRevokedObservedAtMs,
      ...(nextCompactionHorizonMs > this.authorityCompactionHorizonMs
        ? { authorityCompactionHorizonMs: nextCompactionHorizonMs }
        : {}),
    });
    this.material = nextMaterial;
    this.authority = nextAuthority;
    this.authorityCompactionHorizonMs = nextCompactionHorizonMs;
    this.revokedObservedAtMs = nextRevokedObservedAtMs;
    this.broadcastSignedAuthorityDelta(delta);
  }

  /** The proof that this machine leaves its group; nothing when it is alone in it, or was removed from it. */
  private goodbye(): Goodbye | null {
    if (!this.material || !this.authority || this.isMemberRevoked(this.nodeId)) return null;
    if (!this.listMembers().some(({ nodeId, revoked }) => !revoked && nodeId !== this.nodeId)) return null;
    let { authority } = this;
    const ids = this.memberEntriesForNode(this.nodeId).filter(({ revoked }) => !revoked).map(({ id }) => id);
    for (const id of ids) {
      authority = revokeAuthorityEntry(authority, { kind: 'member', id, origin: this.nodeId, reason: LEFT_REASON, at: this.clock.now() });
    }
    const entries = ids.flatMap((id) => authority.entries[authorityEntryKey('member', id)] ?? []);
    return { groupId: this.material.groupId, entries, privatePem: this.material.nodeKeys.identityPrivatePem };
  }

  /** `sayGoodbye` tells the others, or sees to it that they are told later. This machine no longer has a say in the group meanwhile. */
  async leaveGroup(sayGoodbye?: (goodbye: Goodbye) => Promise<void>): Promise<void> {
    if (this.disposed) return;
    if (this.pendingLeavePromise) {
      return this.pendingLeavePromise;
    }
    const run = async (): Promise<void> => {
      const leaveEpoch = ++this.groupSessionEpoch;
      this.activeTransitionEpochs.add(leaveEpoch);
      try {
        if (this.election || this.activeElectionStop) {
          const currentElection = this.election;
          const currentDetach = this.detachCurrentElection;
          this.election = null;
          this.detachCurrentElection = null;
          this.pendingElectionStart = null;
          if (currentElection) {
            void this.trackElectionStop(currentElection.stop());
          }
          try {
            while (this.activeElectionStop) {
              await this.activeElectionStop;
            }
          } finally {
            currentDetach?.();
          }
          if (this.disposed || this.groupSessionEpoch !== leaveEpoch) {
            return;
          }
        }
        const goodbye = sayGoodbye ? this.goodbye() : null;
        if (goodbye) {
          await sayGoodbye?.(goodbye);
          if (this.disposed || this.groupSessionEpoch !== leaveEpoch) return;
        }
        this.detachAndStopCurrentElection();
        this.roles.bind(null);
        this.resetGroupSessionState();
        this.material = null;
        this.keyring = this.createPersistedKeyring();
        this.authority = null;
        this.authorityCompactionHorizonMs = 0;
        this.revokedObservedAtMs.clear();
        this.configState = { entries: {} };
        this.heldEdits.clear();
        this.secretRevisions.clear();
        this.synced = false;

        let storageError: unknown = null;
        try {
          this.secretStore.delete(CLUSTER_GROUP_MATERIAL_SECRET_KEY);
        } catch (err) {
          storageError = err;
        }
        try {
          const tx = this.opts.db.transaction(() => {
            this.writeMaterialMetaInTx(null);
            this.writeAuthorityEntriesInTx(null);
            this.writeMeta('authority_compaction_horizon_ms', null);
            this.writeMeta('authority_revoked_observed_ms', null);
            this.writeConfigReplicaInTx({ entries: {} });
            this.writeHeldEditsInTx(new Map());
            this.opts.db.exec('DELETE FROM mod_cluster_secret_revisions');
            this.opts.db.exec('DELETE FROM mod_cluster_fencing_tokens');
            this.writeMeta('synced', null);
          });
          tx();
        } catch (err) {
          if (storageError === null) {
            storageError = err;
          }
        }
        if (storageError !== null) {
          throw storageError;
        }
      } finally {
        this.activeTransitionEpochs.delete(leaveEpoch);
      }
    };
    const promise = run().finally(() => {
      if (this.pendingLeavePromise === promise) {
        this.pendingLeavePromise = null;
      }
    });
    this.pendingLeavePromise = promise;
    return promise;
  }

  /** Issue or revoke an arbitrary authority entry (e.g. device-token, relay-route, passkey, budget-spend, job). */
  mutateAuthority(input:
    | {
        readonly action: 'issue';
        readonly kind: AuthorityKind;
        readonly id: string;
        readonly parentKey?: string | undefined;
        readonly state: Record<string, unknown>;
      }
    | {
        readonly action: 'revoke';
        readonly kind: AuthorityKind;
        readonly id: string;
        readonly reason: string;
      }): AuthorityDocument {
    if (this.disposed) throw new Error('Cluster group runtime is disposed');
    if (this.isGroupTransitionInFlight()) throw new Error('Cluster group transition is in flight');
    if (!this.material || !this.authority) throw new Error('Node is not in a cluster group');
    if (this.isMemberRevoked(this.nodeId)) {
      throw new Error('Local node has been revoked from the cluster group');
    }
    if (input.kind === 'member' || input.kind === 'key-epoch' || input.kind === 'group') {
      throw new Error(
        `Authority kind "${input.kind}" is lifecycle-managed and cannot be mutated directly (use admitMember, forgetMember, rotateKeys, or renameGroup)`,
      );
    }
    if (typeof input.id !== 'string' || input.id.trim().length === 0) {
      throw new Error('Authority entry id cannot be empty');
    }
    if (input.action === 'issue') {
      if (!isBoundedAuthorityState(input.state)) {
        throw new Error(
          `Authority entry state for "${input.kind}:${input.id}" exceeds maximum size (${MAX_AUTHORITY_ENTRY_STATE_BYTES} bytes) or nesting depth (${MAX_AUTHORITY_ENTRY_STATE_DEPTH})`,
        );
      }
    }
    const nowMs = this.clock.now();
    const { doc: baseDoc, nextCompactionHorizonMs, nextRevokedObservedAtMs } =
      this.compactAuthorityForWrite(this.authority, nowMs);
    const nextDoc =
      input.action === 'issue'
        ? issueAuthorityEntry(baseDoc, {
            kind: input.kind,
            id: input.id,
            origin: this.nodeId,
            createdAt: nowMs,
            parentKey: input.parentKey,
            state: input.state,
          })
        : revokeAuthorityEntry(baseDoc, {
            kind: input.kind,
            id: input.id,
            origin: this.nodeId,
            reason: input.reason,
            at: nowMs,
          });
    const constructed = nextDoc.entries[authorityEntryKey(input.kind, input.id)];
    if (!isValidAuthorityEntry(constructed)) {
      throw new Error(`Invalid authority entry for "${input.kind}:${input.id}"`);
    }
    const finalRevokedObservedAtMs = this.computeNextRevokedObservedMap(
      nextDoc,
      nowMs,
      nextRevokedObservedAtMs,
    );
    const active = this.keyring.getCurrentKey();
    const delta = buildSignedAuthorityDelta({
      groupId: this.material.groupId,
      senderNodeId: this.nodeId,
      senderIdentityPrivatePem: this.material.nodeKeys.identityPrivatePem,
      entries: Object.values(nextDoc.entries),
      ...(active && !active.revoked
        ? {
            currentKeyEpoch: {
              gen: active.gen,
              keyBase64Url: active.keyBase64Url,
              ...(this.hasConsistentJoinVerifier() ? { joinVerifier: this.material.joinVerifier } : {}),
            },
          }
        : {}),
      activeMembers: this.listActiveAgreementMembersFrom(nextDoc),
      issuedAt: nowMs,
      ...(nextCompactionHorizonMs > 0 ? { compactionHorizonMs: nextCompactionHorizonMs } : {}),
    });
    this.persistStagedState({
      authority: nextDoc,
      revokedObservedAtMs: finalRevokedObservedAtMs,
      ...(nextCompactionHorizonMs > this.authorityCompactionHorizonMs
        ? { authorityCompactionHorizonMs: nextCompactionHorizonMs }
        : {}),
    });
    this.authority = nextDoc;
    this.authorityCompactionHorizonMs = nextCompactionHorizonMs;
    this.revokedObservedAtMs = finalRevokedObservedAtMs;
    this.broadcastSignedAuthorityDelta(delta);
    return this.authority;
  }
}
