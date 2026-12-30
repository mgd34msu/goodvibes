import { createHash } from 'node:crypto';
import {
  authorityDigest,
  authorityEntryKey,
  buildSignedAuthorityDelta,
  DEFAULT_AUTHORITY_COMPACTION_RETENTION_MS,
  isEffectivelyRevoked,
  isLogicalMemberActive,
  isLogicalMemberRevoked,
  isPrototypeAuthorityKey,
  logicalMemberNodeId,
  MAX_AUTHORITY_CLOCK_SKEW_MS,
  selectAuthoritativeMemberSlot,
  verifyAndApplyAuthorityDelta,
  type AuthorityDocument,
  type AuthorityEntry,
  type SignedAuthorityDelta,
} from './authority-record.ts';
import {
  assertNoRawSecretInReplica,
  classifyConfigPath,
  isReplicableConfigSecretKey,
  isValidConfigSnapshotChunk,
  mergeConfigReplica,
  openReplicatedSecretForMember,
  SNAPSHOT_FIRST_CHUNKS,
  type ConfigReplicaState,
  type ConfigSnapshotChunk,
  type SealedConfigSecretBundle,
  type SnapshotReceiveResult,
} from './config-replication.ts';
import { isConfigSnapshotNext, type ConfigSnapshotNext } from './config-snapshots-out.ts';
import {
  isSurfaceId,
  isValidElectionMessage,
  MAX_CATCHUP_FENCING_TOKEN,
  type ElectionMessage,
} from './election.ts';
import {
  isValidEd25519PublicPem,
  isValidX25519PublicPem,
  secretsMatch,
  signWithIdentity,
  verifyWithIdentity,
  type NodePublicKeys,
} from './group-crypto.ts';
import {
  canonicalJson,
  ClusterKeyring,
  MAX_DATAGRAM_SKEW_MS,
  MAX_ENVELOPE_BYTES,
} from './protocol-envelope.ts';
import {
  ALLOWED_AUTHORITY_SIGNED_CHUNK_FRAME_KEYS,
  ALLOWED_AUTHORITY_SIGNED_FRAME_KEYS,
  ALLOWED_CONFIG_SECRET_BUNDLE_KEYS,
  ALLOWED_MESH_AUTH_FRAME_KEYS,
  ALLOWED_MESH_AUTH_OK_FRAME_KEYS,
  ALLOWED_MESH_CHALLENGE_FRAME_KEYS,
  ALLOWED_MESH_HELLO_FRAME_KEYS,
  AUTHORITY_CHUNK_TTL_MS,
  MAX_AUTHORITY_CHUNK_PAYLOAD_BYTES,
  MAX_AUTHORITY_CHUNK_TRANSFERS,
  MAX_AUTHORITY_CHUNK_TRANSFERS_PER_SENDER,
  MAX_AUTHORITY_CHUNKS_PER_TRANSFER,
  MAX_AUTHORITY_REASSEMBLED_BYTES,
  MAX_KEY_EPOCH_JUMP,
  MAX_NEW_KEYLESS_REVOKED_MEMBERS_PER_DELTA,
  MAX_RETIRED_AUTHORITY_TRANSFERS,
  MAX_REVISION_JUMP,
  MAX_WIRE_FRAME_BYTES,
  RESERVED_MESH_CONTROL_KINDS,
  RETIRED_AUTHORITY_TRANSFER_TTL_MS,
  SWITCHED_OFF,
  type InboundAuthAttempt,
  type InboundAuthDecision,
  type OutboundAuthAttempt,
  type OutboundAuthDecision,
  type PersistedGroupMaterial,
} from './mesh-types.ts';
import {
  computeActiveAudienceDigest,
  computeAudienceDigestFromMap,
  computeRevokedMembersDigest,
  digestAgreementPublicPem,
  findUnexpectedOwnProperty,
  fingerprintJoinKey,
  isValidTransportPeerId,
  parseCanonicalKeyEpochId,
} from './mesh-framing.ts';
import { ClusterGroupStateBase } from './mesh-group-state.ts';

interface PendingAuthorityChunkTransfer {
  readonly senderNodeId: string;
  readonly groupId: string;
  readonly total: number;
  readonly sha256: string;
  readonly issuedAt: number;
  /** When the last piece of it arrived. */
  heardAt: number;
  readonly chunks: Map<number, Buffer>;
  totalBytes: number;
}

export abstract class ClusterGroupReconciliationBase extends ClusterGroupStateBase {
  private readonly authorityChunkTransfers = new Map<string, PendingAuthorityChunkTransfer>();
  private readonly retiredAuthorityTransfers = new Map<string, number>();

  protected override resetGroupSessionState(options?: { readonly revokeTransportPeers?: boolean | undefined }): void {
    this.authorityChunkTransfers.clear();
    this.retiredAuthorityTransfers.clear();
    this.pendingOutboundClientChallenges.clear();
    super.resetGroupSessionState(options);
  }

  private retireAuthorityTransfer(transferKey: string, now: number): void {
    this.authorityChunkTransfers.delete(transferKey);
    if (this.retiredAuthorityTransfers.has(transferKey)) {
      this.retiredAuthorityTransfers.delete(transferKey);
    }
    while (this.retiredAuthorityTransfers.size >= MAX_RETIRED_AUTHORITY_TRANSFERS) {
      const oldest = this.retiredAuthorityTransfers.keys().next().value;
      if (oldest === undefined) break;
      this.retiredAuthorityTransfers.delete(oldest);
    }
    this.retiredAuthorityTransfers.set(transferKey, now);
  }
  protected verifyInboundPeerAuth(attempt: InboundAuthAttempt): InboundAuthDecision {
    if (this.disposed || this.isGroupTransitionInFlight()) {
      return { authenticated: false, consumed: true };
    }
    const farewell = this.opts.farewellFor?.(attempt);
    if (farewell) return farewell;
    if (!this.material || !this.authority) {
      let isMeshAuth = false;
      try {
        const parsed = JSON.parse(attempt.raw) as Record<string, unknown> | null;
        isMeshAuth = Boolean(
          parsed &&
            typeof parsed === 'object' &&
            !Array.isArray(parsed) &&
            parsed.kind === 'mesh.auth' &&
            findUnexpectedOwnProperty(parsed, ALLOWED_MESH_AUTH_FRAME_KEYS) === null &&
            typeof parsed.groupId === 'string' &&
            typeof parsed.nodeId === 'string' &&
            typeof parsed.signature === 'string',
        );
      } catch {
        isMeshAuth = false;
      }
      if (isMeshAuth) {
        this.rejectedFrames += 1;
        this.lastRejectionReason = 'Rejected mesh.auth while not in a cluster group';
      }
      return { authenticated: false, consumed: isMeshAuth, deferClose: isMeshAuth };
    }
    const isRemovedItself = this.isMemberRevoked(this.nodeId);
    let parsed: unknown;
    try {
      parsed = JSON.parse(attempt.raw);
    } catch {
      return { authenticated: false, consumed: isRemovedItself };
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { authenticated: false, consumed: isRemovedItself };
    }
    const frame = parsed as Record<string, unknown>;
    if (frame.kind !== 'mesh.auth') {
      return { authenticated: false, consumed: isRemovedItself };
    }
    for (const key of Object.getOwnPropertyNames(frame)) {
      if (!ALLOWED_MESH_AUTH_FRAME_KEYS.has(key)) {
        this.rejectedFrames += 1;
        this.lastRejectionReason = `Unexpected property "${key}" on mesh.auth handshake`;
        return { authenticated: false, consumed: true };
      }
    }
    if (
      typeof frame.groupId !== 'string' ||
      frame.groupId !== this.material.groupId ||
      !isValidTransportPeerId(frame.nodeId) ||
      frame.nodeId === this.nodeId ||
      typeof frame.challenge !== 'string' ||
      !secretsMatch(frame.challenge, attempt.challenge) ||
      typeof frame.ts !== 'number' ||
      !Number.isFinite(frame.ts) ||
      Math.abs(this.clock.now() - frame.ts) > MAX_DATAGRAM_SKEW_MS ||
      typeof frame.signature !== 'string' ||
      frame.signature.length === 0
    ) {
      this.rejectedFrames += 1;
      this.lastRejectionReason = 'Malformed or invalid mesh.auth handshake';
      return { authenticated: false, consumed: true };
    }
    if (typeof frame.targetNodeId !== 'string' || frame.targetNodeId !== this.nodeId) {
      this.rejectedFrames += 1;
      this.lastRejectionReason = `mesh.auth targetNodeId mismatch (expected "${this.nodeId}")`;
      return { authenticated: false, consumed: true };
    }
    if (
      frame.clientChallenge !== undefined &&
      (typeof frame.clientChallenge !== 'string' ||
        frame.clientChallenge.length < 8 ||
        frame.clientChallenge.length > 128)
    ) {
      this.rejectedFrames += 1;
      this.lastRejectionReason = 'Malformed clientChallenge on mesh.auth handshake';
      return { authenticated: false, consumed: true };
    }
    const unsigned = {
      kind: 'mesh.auth',
      groupId: frame.groupId,
      nodeId: frame.nodeId,
      targetNodeId: frame.targetNodeId,
      challenge: frame.challenge,
      ...(typeof frame.clientChallenge === 'string' ? { clientChallenge: frame.clientChallenge } : {}),
      ts: frame.ts,
    };
    const senderNodeId = frame.nodeId;
    const senderSignature = frame.signature;
    const buildNoticeRaw = (entries: readonly AuthorityEntry[]): string => {
      const revocationDelta = buildSignedAuthorityDelta({
        groupId: this.material!.groupId,
        senderNodeId: this.nodeId,
        senderIdentityPrivatePem: this.material!.nodeKeys.identityPrivatePem,
        entries,
        issuedAt: this.clock.now(),
        ...(this.authorityCompactionHorizonMs > 0
          ? { compactionHorizonMs: this.authorityCompactionHorizonMs }
          : {}),
      });
      return JSON.stringify({ kind: 'authority.signed', delta: revocationDelta });
    };
    const tryBuildRevokedMemberRejectionNotice = (): InboundAuthDecision | null => {
      // A machine that was removed itself has no say in who else belongs to the group.
      if (isRemovedItself) return null;
      // If a genuinely revoked or superseded former member reconnects (proving possession of its revoked
      // Ed25519 key), deliver ONLY the minimal signed revocation tombstone(s) whose key verified its
      // presented signature BEFORE closing so it releases singleton roles immediately and fits within
      // MAX_WIRE_FRAME_BYTES even after many historical slot rotations.
      const revokedSlots = this.memberEntriesForNode(senderNodeId).filter((e) =>
        isEffectivelyRevoked(this.authority!, 'member', e.id),
      );
      if (revokedSlots.length === 0) return null;
      const unsignedCanonical = canonicalJson(unsigned);
      const matchingRevokedSlots = revokedSlots.filter((slot) => {
        const pem = typeof slot.state.identityPublicPem === 'string' ? slot.state.identityPublicPem : '';
        return pem.length > 0 && verifyWithIdentity(pem, unsignedCanonical, senderSignature);
      });
      if (matchingRevokedSlots.length === 0) return null;
      let noticeRaw = buildNoticeRaw(matchingRevokedSlots);
      if (Buffer.byteLength(noticeRaw, 'utf8') > MAX_WIRE_FRAME_BYTES) {
        const newestProvingSlot = [...matchingRevokedSlots].sort((a, b) => b.revision - a.revision)[0];
        if (!newestProvingSlot) return null;
        noticeRaw = buildNoticeRaw([newestProvingSlot]);
        if (Buffer.byteLength(noticeRaw, 'utf8') > MAX_WIRE_FRAME_BYTES) {
          return null;
        }
      }
      return {
        authenticated: false,
        consumed: true,
        rejectionNoticeRaw: noticeRaw,
        closeAfterNotice: true,
      };
    };

    const senderEntry = this.findActiveMemberEntry(frame.nodeId);
    if (!senderEntry || isEffectivelyRevoked(this.authority, 'member', senderEntry.id)) {
      this.rejectedFrames += 1;
      this.lastRejectionReason = `Unknown or revoked mesh.auth sender "${frame.nodeId}"`;
      return tryBuildRevokedMemberRejectionNotice() ?? { authenticated: false, consumed: true };
    }
    const identityPublicPem = typeof senderEntry.state.identityPublicPem === 'string'
      ? senderEntry.state.identityPublicPem
      : '';
    if (!identityPublicPem) {
      this.rejectedFrames += 1;
      this.lastRejectionReason = `Missing identityPublicPem for mesh.auth sender "${frame.nodeId}"`;
      return tryBuildRevokedMemberRejectionNotice() ?? { authenticated: false, consumed: true };
    }
    if (!verifyWithIdentity(identityPublicPem, canonicalJson(unsigned), frame.signature)) {
      this.rejectedFrames += 1;
      const revokedNotice = tryBuildRevokedMemberRejectionNotice();
      if (revokedNotice) {
        this.lastRejectionReason = `Superseded or revoked mesh.auth sender "${frame.nodeId}"`;
        return revokedNotice;
      }
      this.lastRejectionReason = `Invalid Ed25519 signature on mesh.auth from "${frame.nodeId}"`;
      return { authenticated: false, consumed: true };
    }
    if (isRemovedItself) {
      this.rejectedFrames += 1;
      this.lastRejectionReason = 'Rejected inbound mesh.auth while local node is revoked from the cluster group';
      // Whoever still connects may not know it yet.
      const [newest] = this.tombstonesOf(this.nodeId);
      return { authenticated: false, consumed: true, ...(newest ? { rejectionNoticeRaw: buildNoticeRaw([newest]), closeAfterNotice: true } : {}) };
    }
    if (this.opts.isDisconnected?.(frame.nodeId)) return { authenticated: false, consumed: true, closeNow: true };
    const ackUnsigned = {
      kind: 'mesh.auth.ok' as const,
      groupId: this.material.groupId,
      nodeId: this.nodeId,
      targetNodeId: frame.nodeId,
      challenge: frame.challenge,
      ...(typeof frame.clientChallenge === 'string' ? { clientChallenge: frame.clientChallenge } : {}),
      ts: this.clock.now(),
    };
    const ackSignature = signWithIdentity(this.material.nodeKeys.identityPrivatePem, canonicalJson(ackUnsigned));
    return {
      authenticated: true,
      peerId: frame.nodeId,
      consumed: true,
      authAckRaw: JSON.stringify({ ...ackUnsigned, signature: ackSignature }),
    };
  }

  protected verifyOutboundPeerAuth(attempt: OutboundAuthAttempt): OutboundAuthDecision {
    if (
      this.disposed ||
      this.isGroupTransitionInFlight() ||
      !this.material ||
      !this.authority ||
      this.isMemberRevoked(this.nodeId)
    ) {
      return { authenticated: false, consumed: true };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(attempt.raw);
    } catch {
      return { authenticated: false, consumed: true };
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { authenticated: false, consumed: true };
    }
    const frame = parsed as Record<string, unknown>;
    if (frame.kind !== 'mesh.auth.ok') {
      return { authenticated: false, consumed: false };
    }
    for (const key of Object.getOwnPropertyNames(frame)) {
      if (!ALLOWED_MESH_AUTH_OK_FRAME_KEYS.has(key)) {
        this.rejectedFrames += 1;
        this.lastRejectionReason = `Unexpected property "${key}" on mesh.auth.ok frame`;
        return { authenticated: false, consumed: true };
      }
    }
    const now = this.clock.now();
    const peerChallengeMap = this.pendingOutboundClientChallenges.get(attempt.expectedPeerId);
    if (peerChallengeMap) {
      for (const [srvChallenge, entry] of [...peerChallengeMap.entries()]) {
        if (now - entry.createdAt > MAX_DATAGRAM_SKEW_MS || now < entry.createdAt - MAX_DATAGRAM_SKEW_MS) {
          peerChallengeMap.delete(srvChallenge);
        }
      }
      if (peerChallengeMap.size === 0) {
        this.pendingOutboundClientChallenges.delete(attempt.expectedPeerId);
      }
    }
    let matchedClientChallenge: string | null = null;
    if (peerChallengeMap && typeof frame.challenge === 'string' && typeof frame.clientChallenge === 'string') {
      for (const [srvChallenge, entry] of peerChallengeMap.entries()) {
        if (secretsMatch(frame.challenge, srvChallenge) && secretsMatch(frame.clientChallenge, entry.clientChallenge)) {
          matchedClientChallenge = entry.clientChallenge;
          break;
        }
      }
    }
    if (
      typeof frame.groupId !== 'string' ||
      frame.groupId !== this.material.groupId ||
      typeof frame.nodeId !== 'string' ||
      frame.nodeId !== attempt.expectedPeerId ||
      frame.nodeId === this.nodeId ||
      typeof frame.targetNodeId !== 'string' ||
      frame.targetNodeId !== this.nodeId ||
      typeof frame.challenge !== 'string' ||
      typeof frame.clientChallenge !== 'string' ||
      matchedClientChallenge === null ||
      typeof frame.ts !== 'number' ||
      !Number.isFinite(frame.ts) ||
      Math.abs(now - frame.ts) > MAX_DATAGRAM_SKEW_MS ||
      typeof frame.signature !== 'string' ||
      frame.signature.length === 0
    ) {
      this.rejectedFrames += 1;
      this.lastRejectionReason = `Malformed or mismatched mesh.auth.ok from "${attempt.expectedPeerId}"`;
      return { authenticated: false, consumed: true };
    }
    const peerEntry = this.findActiveMemberEntry(attempt.expectedPeerId);
    if (!peerEntry || isEffectivelyRevoked(this.authority, 'member', peerEntry.id)) {
      this.rejectedFrames += 1;
      this.lastRejectionReason = `Unknown or revoked outbound server "${attempt.expectedPeerId}"`;
      return { authenticated: false, consumed: true };
    }
    const identityPublicPem = typeof peerEntry.state.identityPublicPem === 'string'
      ? peerEntry.state.identityPublicPem
      : '';
    if (!identityPublicPem) {
      this.rejectedFrames += 1;
      this.lastRejectionReason = `Missing identityPublicPem for outbound server "${attempt.expectedPeerId}"`;
      return { authenticated: false, consumed: true };
    }
    const unsigned = {
      kind: 'mesh.auth.ok',
      groupId: frame.groupId,
      nodeId: frame.nodeId,
      targetNodeId: frame.targetNodeId,
      challenge: frame.challenge,
      clientChallenge: frame.clientChallenge,
      ts: frame.ts,
    };
    if (!verifyWithIdentity(identityPublicPem, canonicalJson(unsigned), frame.signature)) {
      this.rejectedFrames += 1;
      this.lastRejectionReason = `Invalid Ed25519 signature on mesh.auth.ok from "${attempt.expectedPeerId}"`;
      return { authenticated: false, consumed: true };
    }
    this.pendingOutboundClientChallenges.delete(attempt.expectedPeerId);
    this.pendingPeerChallenges.delete(attempt.expectedPeerId);
    return { authenticated: true, peerId: frame.nodeId, consumed: true };
  }

  protected handlePeerAuthenticated(peerId: string): void {
    if (
      this.disposed ||
      this.isGroupTransitionInFlight() ||
      !this.transport ||
      !this.material ||
      !this.authority ||
      this.isMemberRevoked(this.nodeId) ||
      peerId === this.nodeId
    ) {
      return;
    }
    const memberEntry = this.findActiveMemberEntry(peerId);
    if (!memberEntry) return;
    this.fencingSyncEligiblePeers.add(peerId);
    const agreementPublicPem =
      typeof memberEntry.state.agreementPublicPem === 'string' ? memberEntry.state.agreementPublicPem : '';
    const activeKey = this.keyring.getCurrentKey();
    const targetMembers = isValidX25519PublicPem(agreementPublicPem)
      ? [{ nodeId: peerId, agreementPublicPem }]
      : [];
    const delta = buildSignedAuthorityDelta({
      groupId: this.material.groupId,
      senderNodeId: this.nodeId,
      senderIdentityPrivatePem: this.material.nodeKeys.identityPrivatePem,
      entries: Object.values(this.authority.entries),
      ...(activeKey && !activeKey.revoked && targetMembers.length > 0
        ? {
            currentKeyEpoch: {
              gen: activeKey.gen,
              keyBase64Url: activeKey.keyBase64Url,
              ...(this.hasConsistentJoinVerifier() ? { joinVerifier: this.material.joinVerifier } : {}),
            },
          }
        : {}),
      activeMembers: targetMembers,
      issuedAt: this.clock.now(),
      ...(this.authorityCompactionHorizonMs > 0
        ? { compactionHorizonMs: this.authorityCompactionHorizonMs }
        : {}),
    });
    this.broadcastSignedAuthorityDelta(delta, peerId);
    const fencingTokens = this.collectCurrentFencingTokens();
    if (activeKey && !activeKey.revoked && Object.keys(fencingTokens).length > 0) {
      try {
        this.broadcastEnvelope('election.fencing.sync', { fencingTokens }, peerId);
      } catch {
        // isolate non-fatal fencing sync envelope errors
      }
    }
    // Pieces that went over an earlier link may be lost.
    this.snapshotsOut.forget(peerId);
    if (this.synced && Object.keys(this.configState.entries).length > 0) {
      this.sendConfigSnapshot(peerId);
    }
  }

  /**
   * True iff `key-epoch:<gen>` in `doc` may have been distributed to a member slot or agreement keypair
   * that is now revoked/superseded, OR lacks valid audience/digest/revocation metadata (strict fail-closed).
   *
   * Requires every active `key-epoch` entry to carry:
   * - `recipientNodeIds`: non-empty array of non-empty, non-prototype strings, none currently revoked;
   * - `recipientAgreementKeyDigests`: plain object mapping every recipient (and every peer in
   *   `rotatedActivePeerIds`) to a non-empty digest matching that peer's current authoritative slot;
   * - `knownRevokedMemberIds`: array of non-empty strings covering every revoked member slot in `doc`.
   */
  protected isKeyEpochExposedToRevokedMember(
    doc: AuthorityDocument,
    gen: number,
    rotatedActivePeerIds: readonly string[] = [],
  ): boolean {
    const epochId = String(gen);
    const epochEntry = doc.entries[authorityEntryKey('key-epoch', epochId)];
    if (!epochEntry || isEffectivelyRevoked(doc, 'key-epoch', epochId)) {
      return true;
    }

    const recipients = epochEntry.state.recipientNodeIds;
    const rawDigests = epochEntry.state.recipientAgreementKeyDigests;
    const rawAudienceDigest = epochEntry.state.recipientAudienceDigest;

    if (recipients !== undefined || rawDigests !== undefined) {
      if (!Array.isArray(recipients) || recipients.length === 0) {
        return true;
      }
      for (const recipient of recipients) {
        if (typeof recipient !== 'string' || recipient.length === 0 || isPrototypeAuthorityKey(recipient)) {
          return true;
        }
        if (isLogicalMemberRevoked(doc, recipient)) {
          return true;
        }
      }

      if (typeof rawDigests !== 'object' || rawDigests === null || Array.isArray(rawDigests)) {
        return true;
      }
      const digestRecord = rawDigests as Record<string, unknown>;
      const verifiedDigests: Record<string, string> = {};
      let checkedCount = 0;
      for (const [nodeId, recordedDigest] of Object.entries(digestRecord)) {
        if (isPrototypeAuthorityKey(nodeId)) {
          return true;
        }
        checkedCount += 1;
        if (typeof recordedDigest !== 'string' || recordedDigest.length === 0) {
          return true;
        }
        const activeSlot = selectAuthoritativeMemberSlot(doc, nodeId);
        if (!activeSlot || typeof activeSlot.state.agreementPublicPem !== 'string') {
          return true;
        }
        if (digestAgreementPublicPem(activeSlot.state.agreementPublicPem) !== recordedDigest) {
          return true;
        }
        Object.defineProperty(verifiedDigests, nodeId, {
          value: recordedDigest,
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
      if (checkedCount === 0) {
        return true;
      }
      for (const recipient of recipients) {
        if (!Object.prototype.hasOwnProperty.call(digestRecord, recipient)) {
          return true;
        }
      }
      for (const peerId of rotatedActivePeerIds) {
        if (isPrototypeAuthorityKey(peerId) || !Object.prototype.hasOwnProperty.call(digestRecord, peerId)) {
          return true;
        }
      }
      if (rawAudienceDigest !== undefined) {
        if (
          typeof rawAudienceDigest !== 'string' ||
          rawAudienceDigest.length === 0 ||
          !secretsMatch(rawAudienceDigest, computeAudienceDigestFromMap(verifiedDigests))
        ) {
          return true;
        }
      }
    } else if (typeof rawAudienceDigest === 'string' && rawAudienceDigest.length > 0) {
      const expectedAudienceDigest = computeActiveAudienceDigest(this.listActiveAgreementMembersFrom(doc));
      if (!secretsMatch(rawAudienceDigest, expectedAudienceDigest)) {
        return true;
      }
    } else {
      return true;
    }

    const expectedRevokedIds = this.listRevokedMemberSlotIds(doc);
    const recordedRevokedDigest = epochEntry.state.knownRevokedMembersDigest;
    const knownRevoked = epochEntry.state.knownRevokedMemberIds;
    if (recordedRevokedDigest !== undefined) {
      if (
        typeof recordedRevokedDigest !== 'string' ||
        recordedRevokedDigest.length === 0 ||
        !secretsMatch(recordedRevokedDigest, computeRevokedMembersDigest(expectedRevokedIds))
      ) {
        return true;
      }
      if (knownRevoked !== undefined) {
        if (!Array.isArray(knownRevoked)) {
          return true;
        }
        const knownSet = new Set<string>();
        for (const id of knownRevoked) {
          if (typeof id !== 'string' || id.length === 0) {
            return true;
          }
          knownSet.add(id);
        }
        for (const revokedSlotId of expectedRevokedIds) {
          if (!knownSet.has(revokedSlotId)) {
            return true;
          }
        }
      }
    } else {
      if (!Array.isArray(knownRevoked)) {
        return true;
      }
      const knownSet = new Set<string>();
      for (const id of knownRevoked) {
        if (typeof id !== 'string' || id.length === 0) {
          return true;
        }
        knownSet.add(id);
      }
      for (const revokedSlotId of expectedRevokedIds) {
        if (!knownSet.has(revokedSlotId)) {
          return true;
        }
      }
    }

    return false;
  }

  protected quarantineAfterFailedMandatoryUpdate(revokedOrRotatedPeers: ReadonlySet<string>): void {
    for (const peerId of revokedOrRotatedPeers) {
      this.pendingPeerChallenges.delete(peerId);
      this.pendingOutboundClientChallenges.delete(peerId);
      this.pendingConfigSnapshotPeers.delete(peerId);
      this.snapshotsOut.forget(peerId);
      this.fencingSyncEligiblePeers.delete(peerId);
      this.transport?.revokePeerAuth?.(peerId);
    }
    if (this.material && this.keyring.revokeAllGenerations()) {
      this.material = {
        ...this.material,
        keyEpochs: this.keyring.listKeys(),
      };
      try {
        this.persistMaterial();
      } catch {
        // Fail-closed: all in-memory keyring generations remain revoked even if vault persistence fails.
      }
    }
    this.releaseEvictedRoles();
  }

  /** Apply an identity-class signed authority delta directly (works even across missed symmetric key rotations!). */
  applySignedAuthorityDelta(delta: SignedAuthorityDelta): { readonly ok: boolean; readonly reason?: string | undefined } {
    if (this.disposed) return { ok: false, reason: SWITCHED_OFF };
    if (this.isGroupTransitionInFlight()) return { ok: false, reason: 'Cluster group transition is in flight' };
    if (!this.material || !this.authority) return { ok: false, reason: 'Not in a cluster group' };
    if (!delta || typeof delta !== 'object' || Array.isArray(delta) || typeof delta.senderNodeId !== 'string' || !delta.senderNodeId) {
      this.rejectedFrames += 1;
      this.lastRejectionReason = 'Malformed authority delta';
      return { ok: false, reason: this.lastRejectionReason };
    }
    if (delta.senderNodeId === this.nodeId) {
      this.rejectedFrames += 1;
      this.lastRejectionReason = 'Rejected self-replayed authority delta';
      return { ok: false, reason: this.lastRejectionReason };
    }
    const senderEntry = this.findActiveMemberEntry(delta.senderNodeId);
    if (!senderEntry || isEffectivelyRevoked(this.authority, 'member', senderEntry.id)) {
      this.rejectedFrames += 1;
      this.lastRejectionReason = `Unknown or revoked authority delta sender "${delta.senderNodeId}"`;
      return { ok: false, reason: this.lastRejectionReason };
    }
    const senderKeys: NodePublicKeys = {
      identityPublicPem: String(senderEntry.state.identityPublicPem ?? ''),
      agreementPublicPem: String(senderEntry.state.agreementPublicPem ?? ''),
    };
    const previousActivePeerKeys = new Map<string, NodePublicKeys>();
    for (const member of this.listMembers()) {
      if (!member.revoked) {
        previousActivePeerKeys.set(member.nodeId, {
          identityPublicPem: member.identityPublicPem,
          agreementPublicPem: member.agreementPublicPem,
        });
      }
    }
    const res = verifyAndApplyAuthorityDelta({
      doc: this.authority,
      delta,
      senderKeys,
      localNodeId: this.nodeId,
      localAgreementPrivatePem: this.material.nodeKeys.agreementPrivatePem,
      localCompactionHorizonMs: this.authorityCompactionHorizonMs,
      nowMs: this.clock.now(),
    });
    if (!res.ok) {
      this.rejectedFrames += 1;
      this.lastRejectionReason = res.reason ?? 'Authority delta verification failed';
      return { ok: false, reason: res.reason };
    }

    const selfRevoked = !isLogicalMemberActive(res.doc, this.nodeId, {
      identityPublicPem: this.material.nodeKeys.identityPublicPem,
      agreementPublicPem: this.material.nodeKeys.agreementPublicPem,
    });
    const authorityChanged = authorityDigest(res.doc) !== authorityDigest(this.authority);
    const currentLocalGen = this.keyring.getCurrentGeneration();
    if (!selfRevoked) {
      // Cap brand-new keyless synthetic revoked `member` tombstones introduced in a single inbound delta
      // to prevent single-frame tombstone flooding (legitimate offline catch-up of previously admitted members
      // retains valid Ed25519+X25519 public keys on the revoked entry).
      let newKeylessRevokedMembers = 0;
      for (const entry of delta.entries) {
        if (entry.kind !== 'member' || entry.revoked === undefined) continue;
        const entryKey = authorityEntryKey('member', entry.id);
        if (Object.prototype.hasOwnProperty.call(this.authority.entries, entryKey)) continue;
        const hasValidKeys =
          typeof entry.state.identityPublicPem === 'string' &&
          isValidEd25519PublicPem(entry.state.identityPublicPem) &&
          typeof entry.state.agreementPublicPem === 'string' &&
          isValidX25519PublicPem(entry.state.agreementPublicPem);
        if (!hasValidKeys) {
          newKeylessRevokedMembers += 1;
          if (newKeylessRevokedMembers > MAX_NEW_KEYLESS_REVOKED_MEMBERS_PER_DELTA) {
            this.rejectedFrames += 1;
            this.lastRejectionReason = `Authority delta exceeds MAX_NEW_KEYLESS_REVOKED_MEMBERS_PER_DELTA (${MAX_NEW_KEYLESS_REVOKED_MEMBERS_PER_DELTA})`;
            return { ok: false, reason: this.lastRejectionReason };
          }
        }
      }
      // Bound forward revision jumps across all authority entries (cleartext + unsealed sensitive)
      // to prevent a compromised member from saturating revision space at Number.MAX_SAFE_INTEGER.
      for (const [entryKey, mergedEntry] of Object.entries(res.doc.entries)) {
        const prevEntry = Object.prototype.hasOwnProperty.call(this.authority.entries, entryKey)
          ? this.authority.entries[entryKey]
          : undefined;
        const prevRev = prevEntry?.revision ?? 0;
        if (mergedEntry.revision > prevRev) {
          const allowTerminalMaxRev =
            mergedEntry.revoked !== undefined && mergedEntry.revision === Number.MAX_SAFE_INTEGER;
          if (
            mergedEntry.revision - prevRev > MAX_REVISION_JUMP ||
            (mergedEntry.revision >= Number.MAX_SAFE_INTEGER && !allowTerminalMaxRev)
          ) {
            this.rejectedFrames += 1;
            this.lastRejectionReason = `Authority entry "${entryKey}" revision jump exceeds safe bound (${prevRev} -> ${mergedEntry.revision})`;
            return { ok: false, reason: this.lastRejectionReason };
          }
        }
      }
      const unsealedGen = res.unsealedKeyEpoch?.gen ?? currentLocalGen;
      if (
        res.unsealedKeyEpoch !== undefined &&
        res.unsealedKeyEpoch.gen > currentLocalGen &&
        (res.unsealedKeyEpoch.gen - currentLocalGen > MAX_KEY_EPOCH_JUMP ||
          res.unsealedKeyEpoch.gen >= Number.MAX_SAFE_INTEGER)
      ) {
        this.rejectedFrames += 1;
        this.lastRejectionReason = 'Authority delta key-epoch jump exceeds safe bound';
        return { ok: false, reason: this.lastRejectionReason };
      }
      const maxAllowedGen = Math.max(currentLocalGen, unsealedGen);
      for (const entry of delta.entries) {
        if (entry.kind !== 'key-epoch') continue;
        const entryGen = parseCanonicalKeyEpochId(entry.id);
        if (entryGen === null) {
          this.rejectedFrames += 1;
          this.lastRejectionReason = `Authority delta contains non-canonical key-epoch id "${entry.id}"`;
          return { ok: false, reason: this.lastRejectionReason };
        }
        const alreadyKnown = Object.prototype.hasOwnProperty.call(
          this.authority.entries,
          authorityEntryKey('key-epoch', entry.id),
        );
        if (!alreadyKnown) {
          if (entryGen > maxAllowedGen) {
            this.rejectedFrames += 1;
            this.lastRejectionReason = `Authority delta introduces unsealed future key-epoch:${entry.id} above generation ${maxAllowedGen}`;
            return { ok: false, reason: this.lastRejectionReason };
          }
          if (
            (entryGen > currentLocalGen &&
              (entryGen - currentLocalGen > MAX_KEY_EPOCH_JUMP || entryGen >= Number.MAX_SAFE_INTEGER)) ||
            (currentLocalGen < Number.MAX_SAFE_INTEGER && entryGen >= Number.MAX_SAFE_INTEGER)
          ) {
            this.rejectedFrames += 1;
            this.lastRejectionReason = 'Authority delta key-epoch jump exceeds safe bound';
            return { ok: false, reason: this.lastRejectionReason };
          }
        }
      }
    }
    const isCandidateNewEpoch =
      res.unsealedKeyEpoch !== undefined && res.unsealedKeyEpoch.gen > currentLocalGen;
    if (!selfRevoked && res.unsealedKeyEpoch && (isCandidateNewEpoch || !authorityChanged)) {
      const commitmentCheck = this.verifyKeyEpochCommitment(res.doc, this.material.groupId, res.unsealedKeyEpoch);
      if (!commitmentCheck.ok) {
        this.rejectedFrames += 1;
        this.lastRejectionReason = commitmentCheck.reason;
        return { ok: false, reason: commitmentCheck.reason };
      }
    }

    let stagedMaterial: PersistedGroupMaterial = { ...this.material };
    let materialChanged = false;
    const groupEntry = res.doc.entries[authorityEntryKey('group', stagedMaterial.groupId)];
    if (groupEntry && !isEffectivelyRevoked(res.doc, 'group', stagedMaterial.groupId)) {
      const syncedName =
        typeof groupEntry.state.name === 'string' && groupEntry.state.name.trim().length > 0
          ? groupEntry.state.name.trim()
          : stagedMaterial.groupName;
      const syncedJoinFp =
        typeof groupEntry.state.joinKeyFingerprint === 'string' && groupEntry.state.joinKeyFingerprint.trim().length > 0
          ? groupEntry.state.joinKeyFingerprint.trim()
          : stagedMaterial.joinKeyFingerprint;

      const unsealedJoinVerifier = !selfRevoked ? res.unsealedKeyEpoch?.joinVerifier : undefined;
      const hasMatchingUnsealedVerifier =
        typeof unsealedJoinVerifier === 'string' &&
        unsealedJoinVerifier.trim().length > 0 &&
        unsealedJoinVerifier === unsealedJoinVerifier.trim() &&
        fingerprintJoinKey(unsealedJoinVerifier) === syncedJoinFp;

      let nextJoinVerifier = stagedMaterial.joinVerifier;
      if (syncedJoinFp !== stagedMaterial.joinKeyFingerprint) {
        if (hasMatchingUnsealedVerifier) {
          nextJoinVerifier = unsealedJoinVerifier!;
        }
      } else if (!this.hasConsistentJoinVerifier() && hasMatchingUnsealedVerifier) {
        nextJoinVerifier = unsealedJoinVerifier!;
      }

      if (
        syncedName !== stagedMaterial.groupName ||
        syncedJoinFp !== stagedMaterial.joinKeyFingerprint ||
        nextJoinVerifier !== stagedMaterial.joinVerifier
      ) {
        stagedMaterial = {
          ...stagedMaterial,
          groupName: syncedName,
          joinKeyFingerprint: syncedJoinFp,
          joinVerifier: nextJoinVerifier,
        };
        materialChanged = true;
      }
    }

    const currentActivePeerKeys = new Map<string, NodePublicKeys>();
    for (const member of this.listMembersFrom(res.doc)) {
      if (!member.revoked) {
        currentActivePeerKeys.set(member.nodeId, {
          identityPublicPem: member.identityPublicPem,
          agreementPublicPem: member.agreementPublicPem,
        });
      }
    }
    const revokedOrRotatedPeers = new Set<string>();
    for (const [peerId, prevKeys] of previousActivePeerKeys.entries()) {
      if (peerId === this.nodeId) continue;
      const nextKeys = currentActivePeerKeys.get(peerId);
      if (
        !nextKeys ||
        nextKeys.identityPublicPem !== prevKeys.identityPublicPem ||
        nextKeys.agreementPublicPem !== prevKeys.agreementPublicPem
      ) {
        revokedOrRotatedPeers.add(peerId);
      }
    }
    const conflictingIncomingPeerIds = new Set<string>();
    for (const entry of delta.entries) {
      if (entry.kind !== 'member' || entry.revoked) continue;
      if (isEffectivelyRevoked(res.doc, 'member', entry.id)) continue;
      const logicalId = logicalMemberNodeId(entry);
      const activeKeys = currentActivePeerKeys.get(logicalId);
      if (!activeKeys) continue;
      const incomingIdPem = typeof entry.state.identityPublicPem === 'string' ? entry.state.identityPublicPem : '';
      const incomingAgreePem = typeof entry.state.agreementPublicPem === 'string' ? entry.state.agreementPublicPem : '';
      if (
        incomingIdPem !== activeKeys.identityPublicPem ||
        incomingAgreePem !== activeKeys.agreementPublicPem
      ) {
        conflictingIncomingPeerIds.add(logicalId);
      }
    }
    const hadRevocation = Boolean(res.newlyRevokedMembers && res.newlyRevokedMembers.length > 0);
    if (res.newlyRevokedMembers && res.newlyRevokedMembers.length > 0) {
      for (const revokedId of res.newlyRevokedMembers) {
        const revokedEntry = res.doc.entries[authorityEntryKey('member', revokedId)];
        const logicalId = revokedEntry ? logicalMemberNodeId(revokedEntry) : revokedId;
        if (logicalId !== this.nodeId && isLogicalMemberRevoked(res.doc, logicalId)) {
          revokedOrRotatedPeers.add(logicalId);
        }
      }
    }

    if (selfRevoked) {
      // We were evicted from the group: fail closed FIRST in memory so even if vault or SQLite
      // persistence throws, the local ElectionNode stops, all keyring generations are revoked,
      // peer sockets close, and `this.authority` reflects self-revocation.
      for (const peerId of revokedOrRotatedPeers) {
        this.pendingPeerChallenges.delete(peerId);
        this.pendingOutboundClientChallenges.delete(peerId);
        this.transport?.revokePeerAuth?.(peerId);
      }
      this.authority = res.doc;
      this.resetGroupSessionState();
      this.keyring.revokeAllGenerations();
      this.material = {
        ...stagedMaterial,
        keyEpochs: this.keyring.listKeys(),
      };
      this.releaseEvictedRoles();
      try {
        this.persistMaterial();
      } catch {
        // Fail-closed: evicted node still relinquishes roles and keeps keyring revoked in memory.
      }
      try {
        this.persistAuthorityDocument(res.doc);
      } catch {
        // Fail-closed: evicted node remains revoked in memory even if SQLite persistence fails.
      }
      return { ok: true };
    }

    const stagedKeyring = this.keyring.clone();
    const prevGen = stagedKeyring.getCurrentGeneration();
    const hadAnyMemberRevocation =
      hadRevocation || revokedOrRotatedPeers.size > 0 || conflictingIncomingPeerIds.size > 0;
    const rotatedActivePeerIdSet = new Set<string>();
    for (const id of revokedOrRotatedPeers) {
      if (currentActivePeerKeys.has(id)) {
        rotatedActivePeerIdSet.add(id);
      }
    }
    for (const id of conflictingIncomingPeerIds) {
      rotatedActivePeerIdSet.add(id);
    }
    const rotatedActivePeerIds = [...rotatedActivePeerIdSet];
    let installedNewHigherEpoch = false;
    let replacedCurrentEpoch = false;
    let hadActiveKeyEpochRevocation = this.keyring
      .listKeys()
      .some((k) => !k.revoked && isEffectivelyRevoked(res.doc, 'key-epoch', String(k.gen)));

    // 1. Propagate any revoked `key-epoch` authority tombstones into staged keyring first
    //    (covers non-eviction revokePrevious rotations and prevents revoked epochs from remaining active)
    for (const entry of Object.values(res.doc.entries)) {
      if (entry.kind !== 'key-epoch') continue;
      if (!isEffectivelyRevoked(res.doc, 'key-epoch', entry.id)) continue;
      const entryGen = parseCanonicalKeyEpochId(entry.id);
      if (entryGen !== null) {
        if (stagedKeyring.revokeGeneration(entryGen)) {
          materialChanged = true;
          hadActiveKeyEpochRevocation = true;
        }
      }
    }

    // 2. Install a strictly newer epoch OR converge a same-generation CRDT tie-break when the winning
    //    `key-epoch:<currentGen>` matches `res.unsealedKeyEpoch` and is not exposed to any revoked member.
    if (res.unsealedKeyEpoch && res.unsealedKeyEpoch.gen > prevGen) {
      stagedKeyring.installKey(
        res.unsealedKeyEpoch.gen,
        res.unsealedKeyEpoch.keyBase64Url,
        this.clock.now(),
        { revokePrevious: hadAnyMemberRevocation },
      );
      installedNewHigherEpoch = true;
      materialChanged = true;
    } else {
      const localCurrentKey = stagedKeyring.getCurrentKey();
      const localCurrentCommitmentOk =
        localCurrentKey !== null &&
        !localCurrentKey.revoked &&
        this.verifyKeyEpochCommitment(res.doc, stagedMaterial.groupId, localCurrentKey).ok;

      if (
        localCurrentKey !== null &&
        !localCurrentKey.revoked &&
        !localCurrentCommitmentOk &&
        res.unsealedKeyEpoch &&
        res.unsealedKeyEpoch.gen === prevGen &&
        this.verifyKeyEpochCommitment(res.doc, stagedMaterial.groupId, res.unsealedKeyEpoch).ok &&
        !this.isKeyEpochExposedToRevokedMember(res.doc, prevGen, rotatedActivePeerIds)
      ) {
        stagedKeyring.replaceCurrentGeneration(
          res.unsealedKeyEpoch.gen,
          res.unsealedKeyEpoch.keyBase64Url,
          this.clock.now(),
          { revokePrevious: hadAnyMemberRevocation },
        );
        replacedCurrentEpoch = true;
        materialChanged = true;
      } else if (hadAnyMemberRevocation) {
        if (stagedKeyring.revokeGenerationsBelow(stagedKeyring.getCurrentGeneration())) {
          materialChanged = true;
        }
      }
    }

    // 2b. Validate every remaining unrevoked non-current grace-window epoch (`epoch.gen < currentGenAfterMerge`)
    //     against the merged authority commitment and revocation/exposure rules (100% parity with restorePersistedState).
    const currentGenAfterMerge = stagedKeyring.getCurrentGeneration();
    for (const epoch of stagedKeyring.listKeys()) {
      if (epoch.revoked || epoch.gen >= currentGenAfterMerge) continue;
      const commitmentOk = this.verifyKeyEpochCommitment(res.doc, stagedMaterial.groupId, epoch).ok;
      const exposed = this.isKeyEpochExposedToRevokedMember(res.doc, epoch.gen, rotatedActivePeerIds);
      if (!commitmentOk || exposed) {
        if (stagedKeyring.revokeGeneration(epoch.gen)) {
          materialChanged = true;
          hadActiveKeyEpochRevocation = true;
        }
      }
    }

    if (materialChanged) {
      stagedMaterial = {
        ...stagedMaterial,
        keyEpochs: stagedKeyring.listKeys(),
      };
    }

    // 3. Re-verify active local key against merged authority BEFORE persisting: if the active key
    //    diverges from `key-epoch:<currentGen>.state.keyCommitment` (or was revoked), OR if the
    //    winning epoch is still exposed to a now-revoked/key-superseded member, stage an immediate
    //    post-revocation rotation so the merged authority AND new epoch commit in ONE atomic
    //    `persistStagedState` transaction (zero two-phase split!).
    const currentKeyAfterMerge = stagedKeyring.getCurrentKey();
    const currentCommitmentValid =
      currentKeyAfterMerge !== null &&
      !currentKeyAfterMerge.revoked &&
      this.verifyKeyEpochCommitment(res.doc, stagedMaterial.groupId, currentKeyAfterMerge).ok;
    const conflictingDeltaSealedCurrentKey =
      conflictingIncomingPeerIds.size > 0 &&
      res.unsealedKeyEpoch !== undefined &&
      res.unsealedKeyEpoch.gen === currentGenAfterMerge &&
      currentKeyAfterMerge !== null &&
      secretsMatch(res.unsealedKeyEpoch.keyBase64Url, currentKeyAfterMerge.keyBase64Url);
    const unsealedPriorEpochEntry =
      res.unsealedKeyEpoch !== undefined && res.unsealedKeyEpoch.gen < currentGenAfterMerge
        ? res.doc.entries[authorityEntryKey('key-epoch', String(res.unsealedKeyEpoch.gen))]
        : undefined;
    const conflictingDeltaExposesUnrevokedPriorEpoch =
      conflictingIncomingPeerIds.size > 0 &&
      currentGenAfterMerge >= 1 &&
      ((unsealedPriorEpochEntry !== undefined &&
        !isEffectivelyRevoked(res.doc, 'key-epoch', unsealedPriorEpochEntry.id)) ||
        Object.values(res.doc.entries).some((entry) => {
          if (entry.kind !== 'key-epoch') return false;
          if (isEffectivelyRevoked(res.doc, 'key-epoch', entry.id)) return false;
          const entryGen = parseCanonicalKeyEpochId(entry.id);
          return entryGen !== null && entryGen < currentGenAfterMerge;
        }));
    const hasDuplicateActiveMemberSlots = (() => {
      const seenLogical = new Set<string>();
      for (const entry of Object.values(res.doc.entries)) {
        if (entry.kind !== 'member') continue;
        if (isEffectivelyRevoked(res.doc, 'member', entry.id)) continue;
        const logicalId = logicalMemberNodeId(entry);
        if (seenLogical.has(logicalId)) return true;
        seenLogical.add(logicalId);
      }
      return false;
    })();
    const currentEpochExposed =
      currentGenAfterMerge >= 1 &&
      (conflictingDeltaSealedCurrentKey ||
        conflictingDeltaExposesUnrevokedPriorEpoch ||
        hasDuplicateActiveMemberSlots ||
        (revokedOrRotatedPeers.size > 0 && !installedNewHigherEpoch && !replacedCurrentEpoch) ||
        this.isKeyEpochExposedToRevokedMember(res.doc, currentGenAfterMerge, rotatedActivePeerIds));
    const requiresForcedRotation = !currentCommitmentValid || currentEpochExposed;

    let finalAuthority: AuthorityDocument = res.doc;
    let finalKeyring: ClusterKeyring = stagedKeyring;
    let finalMaterial: PersistedGroupMaterial = stagedMaterial;
    let finalMaterialChanged = materialChanged;
    let forcedRotationDelta: SignedAuthorityDelta | null = null;
    const nowMsForHorizon = this.clock.now();
    let nextRevokedObservedAtMs = this.computeNextRevokedObservedMap(res.doc, nowMsForHorizon);
    const maxSafeIncomingHorizon =
      Math.max(0, nowMsForHorizon - DEFAULT_AUTHORITY_COMPACTION_RETENTION_MS) + MAX_AUTHORITY_CLOCK_SKEW_MS;
    let nextCompactionHorizonMs = this.authorityCompactionHorizonMs;
    if (
      typeof delta.compactionHorizonMs === 'number' &&
      Number.isSafeInteger(delta.compactionHorizonMs) &&
      delta.compactionHorizonMs > nextCompactionHorizonMs
    ) {
      const boundedIncoming = Math.min(delta.compactionHorizonMs, maxSafeIncomingHorizon);
      if (boundedIncoming > nextCompactionHorizonMs) {
        nextCompactionHorizonMs = boundedIncoming;
      }
    }

    if (requiresForcedRotation) {
      try {
        const stagedRotation = this.stageSymmetricKeyRotation({
          baseAuthority: res.doc,
          baseMaterial: stagedMaterial,
          baseKeyring: stagedKeyring,
          revokePrevious: true,
          nowMs: nowMsForHorizon,
        });
        finalAuthority = stagedRotation.nextAuthority;
        finalKeyring = stagedRotation.nextKeyring;
        finalMaterial = stagedRotation.nextMaterial;
        finalMaterialChanged = true;
        nextRevokedObservedAtMs = stagedRotation.nextRevokedObservedAtMs;
        if (stagedRotation.nextCompactionHorizonMs > nextCompactionHorizonMs) {
          nextCompactionHorizonMs = stagedRotation.nextCompactionHorizonMs;
        }
        forcedRotationDelta = stagedRotation.delta;
      } catch (err) {
        const reason = err instanceof Error ? err.message : 'Failed to stage mandatory post-conflict key rotation';
        this.rejectedFrames += 1;
        this.lastRejectionReason = reason;
        this.quarantineAfterFailedMandatoryUpdate(revokedOrRotatedPeers);
        return { ok: false, reason };
      }
    }

    // Atomically persist staged vault material (if changed) + SQLite authority document (including any
    // mandatory post-conflict/post-revocation key rotation) in ONE transaction BEFORE committing
    // in-memory `authority`, `keyring`, or `material`. Rolls back vault if SQLite throws.
    // Skip full-table SQLite rewrite when nothing changed (duplicate/replayed authority.signed frames).
    const horizonAdvanced = nextCompactionHorizonMs > this.authorityCompactionHorizonMs;
    const revokedObservedChanged = !this.revokedObservedMapsEqual(this.revokedObservedAtMs, nextRevokedObservedAtMs);
    if (
      authorityChanged ||
      finalMaterialChanged ||
      requiresForcedRotation ||
      horizonAdvanced ||
      revokedObservedChanged
    ) {
      try {
        this.persistStagedState({
          ...(finalMaterialChanged ? { material: finalMaterial, writeVault: true } : {}),
          ...(authorityChanged || requiresForcedRotation ? { authority: finalAuthority } : {}),
          ...(horizonAdvanced ? { authorityCompactionHorizonMs: nextCompactionHorizonMs } : {}),
          ...(revokedObservedChanged ? { revokedObservedAtMs: nextRevokedObservedAtMs } : {}),
        });
      } catch (err) {
        const reason = err instanceof Error ? err.message : 'Failed to persist signed authority delta';
        this.rejectedFrames += 1;
        this.lastRejectionReason = reason;
        if (hadAnyMemberRevocation || hadActiveKeyEpochRevocation || requiresForcedRotation) {
          // Mandatory security revocation or post-conflict rotation could not be persisted:
          // revoke peer auth, quarantine local keyring and release roles fail-closed WITHOUT
          // advancing `this.authority` or SQLite so retries/restarts still observe the conflict
          // and rotate atomically once storage recovers.
          this.quarantineAfterFailedMandatoryUpdate(revokedOrRotatedPeers);
        }
        return { ok: false, reason };
      }
    }

    // Commit staged state only after atomic persistence succeeds.
    this.authority = finalAuthority;
    this.authorityCompactionHorizonMs = nextCompactionHorizonMs;
    this.revokedObservedAtMs = nextRevokedObservedAtMs;
    this.keyring = finalKeyring;
    if (finalMaterialChanged) {
      this.material = finalMaterial;
    }
    for (const peerId of revokedOrRotatedPeers) {
      this.pendingPeerChallenges.delete(peerId);
      this.pendingOutboundClientChallenges.delete(peerId);
      this.pendingConfigSnapshotPeers.delete(peerId);
      this.snapshotsOut.forget(peerId);
      this.fencingSyncEligiblePeers.delete(peerId);
      this.transport?.revokePeerAuth?.(peerId);
    }
    const finalActiveKey = this.keyring.getCurrentKey();
    try {
      if (forcedRotationDelta) {
        this.broadcastSignedAuthorityDelta(forcedRotationDelta);
      }
    } finally {
      if (!finalActiveKey || finalActiveKey.revoked) {
        this.releaseEvictedRoles();
      } else if (
        !selfRevoked &&
        !this.disposed &&
        !this.isGroupTransitionInFlight() &&
        this.material &&
        this.authority &&
        !this.election &&
        !this.isMemberRevoked(this.nodeId)
      ) {
        try {
          this.syncLocalMemberVersionIfNeeded();
        } catch {
          // isolate version broadcast failure so election recovery still starts
        }
        this.initElection();
      } else if (authorityChanged && this.election) {
        this.election.refreshPeerVersions();
      }
    }

    if (!this.disposed && this.material && this.authority && !this.isMemberRevoked(this.nodeId)) {
      const addedMemberIds = this.listMembers()
        .filter((m) => !m.revoked && m.nodeId !== this.nodeId && !previousActivePeerKeys.has(m.nodeId))
        .map((m) => m.nodeId);
      if (addedMemberIds.length > 0) {
        this.sendPendingPeerAuths();
        for (const memberId of addedMemberIds) {
          this.transport?.send(memberId, JSON.stringify({ kind: 'mesh.hello' }));
        }
        this.transport?.rechallengeUnauthenticatedPeers?.();
      } else if (revokedOrRotatedPeers.size > 0) {
        this.transport?.rechallengeUnauthenticatedPeers?.();
      }

      // Distribute current key epoch to any active remote member omitted from `key-epoch:<gen>`
      // (e.g., concurrent `admitMember(C)` on A + `rotateKeys()`/`forgetMember(D)` on B)
      // so newly admitted active members are never stranded on a stale key epoch.
      if (
        !forcedRotationDelta &&
        finalActiveKey &&
        !finalActiveKey.revoked &&
        (installedNewHigherEpoch || replacedCurrentEpoch || addedMemberIds.length > 0)
      ) {
        const currentEpochEntry = this.authority.entries[authorityEntryKey('key-epoch', String(finalActiveKey.gen))];
        const isCompactEpoch =
          !Array.isArray(currentEpochEntry?.state.recipientNodeIds) &&
          typeof currentEpochEntry?.state.recipientAudienceDigest === 'string' &&
          currentEpochEntry.state.recipientAudienceDigest.length > 0;
        const recordedRecipients = new Set<string>(
          Array.isArray(currentEpochEntry?.state.recipientNodeIds)
            ? (currentEpochEntry.state.recipientNodeIds as unknown[]).filter(
                (id): id is string => typeof id === 'string' && id.length > 0,
              )
            : [],
        );
        const deltaSealedForCurrentGen =
          res.unsealedKeyEpoch?.gen === finalActiveKey.gen && delta.sealedKeyEpochs
            ? delta.sealedKeyEpochs
            : undefined;
        const addedSet = new Set(addedMemberIds);
        const omittedActiveMembers = isCompactEpoch
          ? []
          : this.listActiveAgreementMembersFrom(this.authority).filter((m) => {
              if (m.nodeId === this.nodeId) return false;
              if (recordedRecipients.has(m.nodeId)) return false;
              if (
                deltaSealedForCurrentGen &&
                Object.prototype.hasOwnProperty.call(deltaSealedForCurrentGen, m.nodeId)
              ) {
                return false;
              }
              if (installedNewHigherEpoch || replacedCurrentEpoch) {
                return m.nodeId !== delta.senderNodeId;
              }
              return addedSet.has(m.nodeId);
            });
        if (omittedActiveMembers.length > 0) {
          const senderMember =
            (installedNewHigherEpoch || replacedCurrentEpoch) &&
            delta.senderNodeId !== this.nodeId &&
            !omittedActiveMembers.some((m) => m.nodeId === delta.senderNodeId)
              ? this.listActiveAgreementMembersFrom(this.authority).find((m) => m.nodeId === delta.senderNodeId)
              : undefined;
          const catchUpDelta = buildSignedAuthorityDelta({
            groupId: this.material.groupId,
            senderNodeId: this.nodeId,
            senderIdentityPrivatePem: this.material.nodeKeys.identityPrivatePem,
            entries: Object.values(this.authority.entries),
            currentKeyEpoch: {
              gen: finalActiveKey.gen,
              keyBase64Url: finalActiveKey.keyBase64Url,
              ...(this.hasConsistentJoinVerifier() ? { joinVerifier: this.material.joinVerifier } : {}),
            },
            activeMembers: omittedActiveMembers,
            issuedAt: this.clock.now(),
            ...(this.authorityCompactionHorizonMs > 0
              ? { compactionHorizonMs: this.authorityCompactionHorizonMs }
              : {}),
          });
          for (const omitted of omittedActiveMembers) {
            this.broadcastSignedAuthorityDelta(catchUpDelta, omitted.nodeId);
          }
          if (senderMember) {
            const senderSyncDelta = buildSignedAuthorityDelta({
              groupId: this.material.groupId,
              senderNodeId: this.nodeId,
              senderIdentityPrivatePem: this.material.nodeKeys.identityPrivatePem,
              entries: Object.values(this.authority.entries),
              activeMembers: [senderMember],
              issuedAt: this.clock.now(),
              ...(this.authorityCompactionHorizonMs > 0
                ? { compactionHorizonMs: this.authorityCompactionHorizonMs }
                : {}),
            });
            this.broadcastSignedAuthorityDelta(senderSyncDelta, senderMember.nodeId);
          }
        }
      }

      // If this delta upgraded or replaced our active symmetric key epoch, re-send our config
      // snapshot under the new epoch to any peer that previously received a stale-epoch snapshot
      // (and to the delta sender) so reconnecting offline peers' config edits never drop silently.
      if (
        (installedNewHigherEpoch || replacedCurrentEpoch || Boolean(forcedRotationDelta)) &&
        finalActiveKey &&
        !finalActiveKey.revoked &&
        this.synced &&
        Object.keys(this.configState.entries).length > 0
      ) {
        const peersToResend = new Set<string>();
        for (const [peerId, sentGen] of [...this.pendingConfigSnapshotPeers.entries()]) {
          if (
            peerId !== this.nodeId &&
            (sentGen < finalActiveKey.gen || replacedCurrentEpoch) &&
            this.findActiveMemberEntry(peerId)
          ) {
            peersToResend.add(peerId);
          }
        }
        if (delta.senderNodeId !== this.nodeId && this.findActiveMemberEntry(delta.senderNodeId)) {
          peersToResend.add(delta.senderNodeId);
        }
        this.resendConfigSnapshots(peersToResend);
      }
    }

    return { ok: true };
  }

  protected flushHeldEdits(): void {
    if (
      this.heldEdits.size === 0 ||
      this.disposed ||
      this.isGroupTransitionInFlight() ||
      !this.synced ||
      this.isMemberRevoked(this.nodeId)
    ) {
      return;
    }
    const initialEpoch = this.groupSessionEpoch;
    const pending = [...this.heldEdits.entries()];
    const stagedHeld = new Map(this.heldEdits);
    let dirty = false;
    try {
      for (const [path, edit] of pending) {
        if (
          this.disposed ||
          !this.synced ||
          this.groupSessionEpoch !== initialEpoch ||
          this.isMemberRevoked(this.nodeId)
        ) {
          break;
        }
        if (
          !edit ||
          typeof edit.path !== 'string' ||
          edit.path !== path ||
          !classifyConfigPath(edit.path).replicate ||
          (edit.deleted && edit.value !== undefined)
        ) {
          stagedHeld.delete(path);
          dirty = true;
          continue;
        }
        try {
          if (edit.value !== undefined) {
            assertNoRawSecretInReplica(edit.path, edit.value);
          }
        } catch {
          stagedHeld.delete(path);
          dirty = true;
          continue;
        }
        try {
          this.setReplicatedConfig(edit.path, edit.value, edit.deleted, edit.queuedAt);
          if (
            this.disposed ||
            !this.synced ||
            this.groupSessionEpoch !== initialEpoch ||
            this.isMemberRevoked(this.nodeId)
          ) {
            break;
          }
          stagedHeld.delete(path);
          dirty = true;
        } catch {
          if (
            this.disposed ||
            !this.synced ||
            this.groupSessionEpoch !== initialEpoch ||
            this.isMemberRevoked(this.nodeId)
          ) {
            break;
          }
          const isDisallowed =
            !classifyConfigPath(edit.path).replicate ||
            (edit.deleted && edit.value !== undefined) ||
            (() => {
              if (edit.value === undefined) return false;
              try {
                assertNoRawSecretInReplica(edit.path, edit.value);
                return false;
              } catch {
                return true;
              }
            })();
          if (isDisallowed) {
            stagedHeld.delete(path);
            dirty = true;
          }
        }
      }
    } finally {
      if (
        dirty &&
        !this.disposed &&
        this.synced &&
        this.groupSessionEpoch === initialEpoch &&
        !this.isMemberRevoked(this.nodeId)
      ) {
        this.persistStagedState({ heldEdits: stagedHeld });
        this.heldEdits = stagedHeld;
      }
    }
  }

  private assertBoundedConfigReplicaJump(incoming: ConfigReplicaState): void {
    if (!incoming || typeof incoming !== 'object' || !incoming.entries || typeof incoming.entries !== 'object') {
      return;
    }
    for (const [path, entry] of Object.entries(incoming.entries)) {
      if (!entry || typeof entry !== 'object') continue;
      const existing = Object.prototype.hasOwnProperty.call(this.configState.entries, path)
        ? this.configState.entries[path]
        : undefined;
      const localRev = existing?.revision ?? 0;
      if (entry.revision > localRev) {
        const allowTerminalMaxRev =
          entry.deleted === true && entry.revision === Number.MAX_SAFE_INTEGER;
        if (
          entry.revision - localRev > MAX_REVISION_JUMP ||
          (entry.revision >= Number.MAX_SAFE_INTEGER && !allowTerminalMaxRev)
        ) {
          throw new Error(
            `Config replica revision jump exceeds safe bound for "${path}" (${localRev} -> ${entry.revision})`,
          );
        }
      }
    }
  }

  private handleIncomingAuthorityChunk(fromPeerId: string, frame: Record<string, unknown>): void {
    if (!this.material || !this.authority || this.isGroupTransitionInFlight()) return;
    if (!isValidTransportPeerId(fromPeerId) || fromPeerId === this.nodeId) {
      this.rejectedFrames += 1;
      this.lastRejectionReason = `Rejected authority.signed.chunk with invalid transport peer identity "${String(fromPeerId)}"`;
      return;
    }
    const unexpectedKey = findUnexpectedOwnProperty(frame, ALLOWED_AUTHORITY_SIGNED_CHUNK_FRAME_KEYS);
    if (unexpectedKey !== null) {
      this.rejectedFrames += 1;
      this.lastRejectionReason = `Unexpected property "${unexpectedKey}" on authority.signed.chunk frame`;
      return;
    }
    if (
      typeof frame.transferId !== 'string' ||
      frame.transferId.length === 0 ||
      frame.transferId.length > 64 ||
      typeof frame.groupId !== 'string' ||
      frame.groupId !== this.material.groupId ||
      typeof frame.senderNodeId !== 'string' ||
      !isValidTransportPeerId(frame.senderNodeId) ||
      frame.senderNodeId === this.nodeId ||
      typeof frame.index !== 'number' ||
      !Number.isSafeInteger(frame.index) ||
      typeof frame.total !== 'number' ||
      !Number.isSafeInteger(frame.total) ||
      frame.total < 1 ||
      frame.total > MAX_AUTHORITY_CHUNKS_PER_TRANSFER ||
      frame.index < 0 ||
      frame.index >= frame.total ||
      typeof frame.sha256 !== 'string' ||
      frame.sha256.length < 16 ||
      frame.sha256.length > 128 ||
      typeof frame.issuedAt !== 'number' ||
      !Number.isSafeInteger(frame.issuedAt) ||
      frame.issuedAt < 0 ||
      typeof frame.dataBase64Url !== 'string' ||
      typeof frame.signature !== 'string' ||
      frame.signature.length === 0
    ) {
      this.rejectedFrames += 1;
      this.lastRejectionReason = 'Malformed authority.signed.chunk frame';
      return;
    }
    if (frame.senderNodeId !== fromPeerId) {
      this.rejectedFrames += 1;
      this.lastRejectionReason = `authority.signed.chunk senderNodeId "${frame.senderNodeId}" does not match transport peer "${fromPeerId}"`;
      return;
    }
    const now = this.clock.now();
    if (Math.abs(now - frame.issuedAt) > MAX_DATAGRAM_SKEW_MS) {
      this.rejectedFrames += 1;
      this.lastRejectionReason = 'authority.signed.chunk issuedAt outside allowed clock skew';
      return;
    }
    if (this.authorityCompactionHorizonMs > 0 && frame.issuedAt <= this.authorityCompactionHorizonMs) {
      this.rejectedFrames += 1;
      this.lastRejectionReason = 'authority.signed.chunk predates local compaction horizon';
      return;
    }
    const senderEntry = this.findActiveMemberEntry(frame.senderNodeId);
    if (!senderEntry || isEffectivelyRevoked(this.authority, 'member', senderEntry.id)) {
      this.rejectedFrames += 1;
      this.lastRejectionReason = `Unknown or revoked authority chunk sender "${frame.senderNodeId}"`;
      return;
    }
    const senderPub =
      typeof senderEntry.state.identityPublicPem === 'string' ? senderEntry.state.identityPublicPem : '';
    if (!senderPub) {
      this.rejectedFrames += 1;
      this.lastRejectionReason = `Missing identityPublicPem for authority chunk sender "${frame.senderNodeId}"`;
      return;
    }
    const unsignedChunk = {
      kind: 'authority.signed.chunk',
      transferId: frame.transferId,
      groupId: frame.groupId,
      senderNodeId: frame.senderNodeId,
      index: frame.index,
      total: frame.total,
      sha256: frame.sha256,
      issuedAt: frame.issuedAt,
      dataBase64Url: frame.dataBase64Url,
    };
    if (!verifyWithIdentity(senderPub, canonicalJson(unsignedChunk), frame.signature)) {
      this.rejectedFrames += 1;
      this.lastRejectionReason = `Invalid Ed25519 signature on authority.signed.chunk from "${frame.senderNodeId}"`;
      return;
    }
    const decoded = Buffer.from(frame.dataBase64Url, 'base64url');
    if (decoded.length > MAX_AUTHORITY_CHUNK_PAYLOAD_BYTES) {
      this.rejectedFrames += 1;
      this.lastRejectionReason = 'Oversized authority.signed.chunk payload';
      return;
    }
    for (const [key, xfer] of this.authorityChunkTransfers.entries()) {
      if (now - xfer.heardAt > AUTHORITY_CHUNK_TTL_MS || now < xfer.heardAt - MAX_DATAGRAM_SKEW_MS) {
        this.authorityChunkTransfers.delete(key);
      }
    }
    for (const [key, retiredAt] of this.retiredAuthorityTransfers.entries()) {
      if (
        now - retiredAt > RETIRED_AUTHORITY_TRANSFER_TTL_MS ||
        now < retiredAt - MAX_DATAGRAM_SKEW_MS
      ) {
        this.retiredAuthorityTransfers.delete(key);
      }
    }
    const transferKey = JSON.stringify([frame.senderNodeId, frame.transferId]);
    if (this.retiredAuthorityTransfers.has(transferKey)) {
      this.rejectedFrames += 1;
      this.lastRejectionReason = 'Replayed or retired authority.signed.chunk transfer';
      return;
    }
    let transfer = this.authorityChunkTransfers.get(transferKey);
    if (!transfer) {
      let senderTransfers = 0;
      for (const existing of this.authorityChunkTransfers.values()) {
        if (existing.senderNodeId === frame.senderNodeId) {
          senderTransfers += 1;
        }
      }
      if (senderTransfers >= MAX_AUTHORITY_CHUNK_TRANSFERS_PER_SENDER) {
        this.rejectedFrames += 1;
        this.lastRejectionReason = `Sender "${frame.senderNodeId}" exceeded MAX_AUTHORITY_CHUNK_TRANSFERS_PER_SENDER`;
        return;
      }
      if (this.authorityChunkTransfers.size >= MAX_AUTHORITY_CHUNK_TRANSFERS) {
        this.rejectedFrames += 1;
        this.lastRejectionReason = 'Active authority.signed.chunk transfer capacity reached';
        return;
      }
      transfer = {
        senderNodeId: frame.senderNodeId,
        groupId: frame.groupId,
        total: frame.total,
        sha256: frame.sha256,
        issuedAt: frame.issuedAt,
        heardAt: now,
        chunks: new Map<number, Buffer>(),
        totalBytes: 0,
      };
      this.authorityChunkTransfers.set(transferKey, transfer);
    } else if (
      transfer.total !== frame.total ||
      transfer.issuedAt !== frame.issuedAt ||
      !secretsMatch(transfer.sha256, frame.sha256)
    ) {
      this.retireAuthorityTransfer(transferKey, now);
      this.rejectedFrames += 1;
      this.lastRejectionReason = 'Conflicting metadata on authority.signed.chunk transfer';
      return;
    }
    transfer.heardAt = now;
    const existingChunk = transfer.chunks.get(frame.index);
    if (existingChunk !== undefined) {
      if (existingChunk.length !== decoded.length || !existingChunk.equals(decoded)) {
        this.retireAuthorityTransfer(transferKey, now);
        this.rejectedFrames += 1;
        this.lastRejectionReason = 'Conflicting duplicate chunk on authority.signed.chunk transfer';
        return;
      }
      return;
    }
    if (transfer.totalBytes + decoded.length > MAX_AUTHORITY_REASSEMBLED_BYTES) {
      this.retireAuthorityTransfer(transferKey, now);
      this.rejectedFrames += 1;
      this.lastRejectionReason = 'Reassembled authority delta exceeds MAX_AUTHORITY_REASSEMBLED_BYTES';
      return;
    }
    transfer.chunks.set(frame.index, decoded);
    transfer.totalBytes += decoded.length;
    if (transfer.chunks.size < transfer.total) {
      return;
    }
    this.retireAuthorityTransfer(transferKey, now);
    const ordered: Buffer[] = [];
    for (let i = 0; i < transfer.total; i += 1) {
      const part = transfer.chunks.get(i);
      if (!part) {
        this.rejectedFrames += 1;
        this.lastRejectionReason = 'Incomplete authority.signed.chunk transfer';
        return;
      }
      ordered.push(part);
    }
    const fullBuf = Buffer.concat(ordered);
    const actualSha = createHash('sha256').update(fullBuf).digest('base64url');
    if (!secretsMatch(actualSha, transfer.sha256)) {
      this.rejectedFrames += 1;
      this.lastRejectionReason = 'SHA-256 digest mismatch on reassembled authority.signed.chunk transfer';
      return;
    }
    let parsedDelta: unknown;
    try {
      parsedDelta = JSON.parse(fullBuf.toString('utf8'));
    } catch {
      this.rejectedFrames += 1;
      this.lastRejectionReason = 'Malformed JSON in reassembled authority.signed.chunk transfer';
      return;
    }
    if (
      !parsedDelta ||
      typeof parsedDelta !== 'object' ||
      Array.isArray(parsedDelta) ||
      (parsedDelta as { senderNodeId?: unknown }).senderNodeId !== transfer.senderNodeId
    ) {
      this.rejectedFrames += 1;
      this.lastRejectionReason = 'Reassembled authority delta senderNodeId mismatch';
      return;
    }
    try {
      const res = this.applySignedAuthorityDelta(parsedDelta as SignedAuthorityDelta);
      if (res.ok) {
        this.acceptedFrames += 1;
      }
    } catch (err) {
      this.rejectedFrames += 1;
      this.lastRejectionReason =
        err instanceof Error ? err.message : 'Unexpected error while applying reassembled signed authority delta';
    }
  }

  protected handleIncomingRaw(fromPeerId: string, raw: string): void {
    if (this.disposed || this.isGroupTransitionInFlight()) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      if (this.material && this.authority) {
        this.rejectedFrames += 1;
        this.lastRejectionReason = 'Malformed JSON wire frame';
      }
      return;
    }
    const isEncryptedEnvelopeShape =
      parsed !== null &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed) &&
      (Object.prototype.hasOwnProperty.call(parsed, 'encryptedPayload') ||
        Object.prototype.hasOwnProperty.call(parsed, 'mac'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && !isEncryptedEnvelopeShape) {
      const frame = parsed as Record<string, unknown>;
      if (frame.kind === 'mesh.challenge') {
        const unexpectedKey = findUnexpectedOwnProperty(frame, ALLOWED_MESH_CHALLENGE_FRAME_KEYS);
        if (unexpectedKey !== null) {
          if (this.material && this.authority) {
            this.rejectedFrames += 1;
            this.lastRejectionReason = `Unexpected property "${unexpectedKey}" on mesh.challenge frame`;
          }
          return;
        }
        if (!isValidTransportPeerId(fromPeerId) || fromPeerId === this.nodeId) {
          if (this.material && this.authority) {
            this.rejectedFrames += 1;
            this.lastRejectionReason = `Rejected mesh.challenge with invalid peer "${String(fromPeerId)}"`;
          }
          return;
        }
        if (this.transport?.isOutboundPeer && !this.transport.isOutboundPeer(fromPeerId)) {
          if (this.material && this.authority) {
            this.rejectedFrames += 1;
            this.lastRejectionReason = `Rejected mesh.challenge from non-outbound peer "${fromPeerId}"`;
          }
          return;
        }
        if (this.material && this.authority && !this.findActiveMemberEntry(fromPeerId)) {
          this.rejectedFrames += 1;
          this.lastRejectionReason = `Rejected mesh.challenge from unknown or revoked peer "${fromPeerId}"`;
          return;
        }
        if (typeof frame.challenge === 'string' && frame.challenge.length >= 8 && frame.challenge.length <= 128) {
          if (this.transport?.isOutboundPeerAuthenticated?.(fromPeerId)) {
            this.pendingPeerChallenges.delete(fromPeerId);
            this.pendingOutboundClientChallenges.delete(fromPeerId);
            return;
          }
          if (this.pendingPeerChallenges.size >= 128 && !this.pendingPeerChallenges.has(fromPeerId)) {
            const oldest = this.pendingPeerChallenges.keys().next().value;
            if (oldest !== undefined) this.pendingPeerChallenges.delete(oldest);
          }
          this.pendingPeerChallenges.set(fromPeerId, frame.challenge);
          if (this.material && !this.isMemberRevoked(this.nodeId)) {
            this.sendMeshAuthToPeer(fromPeerId, frame.challenge);
          }
        } else if (this.material && this.authority) {
          this.rejectedFrames += 1;
          this.lastRejectionReason = 'Malformed mesh.challenge frame';
        }
        return;
      }
      if (frame.kind === 'mesh.hello') {
        const unexpectedKey = findUnexpectedOwnProperty(frame, ALLOWED_MESH_HELLO_FRAME_KEYS);
        if (unexpectedKey !== null && this.material && this.authority) {
          this.rejectedFrames += 1;
          this.lastRejectionReason = `Unexpected property "${unexpectedKey}" on mesh.hello frame`;
        }
        return;
      }
      if (frame.kind === 'mesh.auth' || frame.kind === 'mesh.auth.ok') {
        return;
      }
    }
    if (!this.material || !this.authority) return;
    // Identity-class Ed25519-signed authority deltas bypass symmetric group-key check (for returning offline nodes)
    if (
      parsed &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed) &&
      !isEncryptedEnvelopeShape &&
      (parsed as Record<string, unknown>).kind === 'authority.signed'
    ) {
      const frame = parsed as Record<string, unknown>;
      const unexpectedKey = findUnexpectedOwnProperty(frame, ALLOWED_AUTHORITY_SIGNED_FRAME_KEYS);
      if (unexpectedKey !== null) {
        this.rejectedFrames += 1;
        this.lastRejectionReason = `Unexpected property "${unexpectedKey}" on authority.signed frame`;
        return;
      }
      if (!frame.delta || typeof frame.delta !== 'object' || Array.isArray(frame.delta)) {
        this.rejectedFrames += 1;
        this.lastRejectionReason = 'Malformed authority.signed frame';
        return;
      }
      try {
        const res = this.applySignedAuthorityDelta(frame.delta as SignedAuthorityDelta);
        if (res.ok) {
          this.acceptedFrames += 1;
        }
      } catch (err) {
        this.rejectedFrames += 1;
        this.lastRejectionReason =
          err instanceof Error ? err.message : 'Unexpected error while applying signed authority delta';
      }
      return;
    }
    if (
      parsed &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed) &&
      !isEncryptedEnvelopeShape &&
      (parsed as Record<string, unknown>).kind === 'authority.signed.chunk'
    ) {
      this.handleIncomingAuthorityChunk(fromPeerId, parsed as Record<string, unknown>);
      return;
    }

    if (
      isEncryptedEnvelopeShape &&
      typeof (parsed as Record<string, unknown>).kind === 'string' &&
      RESERVED_MESH_CONTROL_KINDS.has((parsed as Record<string, unknown>).kind as string)
    ) {
      this.rejectedFrames += 1;
      this.lastRejectionReason = `Rejected symmetric envelope with reserved control kind "${String((parsed as Record<string, unknown>).kind)}"`;
      return;
    }

    if (this.isMemberRevoked(this.nodeId)) {
      this.rejectedFrames += 1;
      this.lastRejectionReason = 'Rejected symmetric envelope while local node is revoked from the cluster group';
      return;
    }

    if (Buffer.byteLength(raw, 'utf8') > MAX_ENVELOPE_BYTES) {
      this.rejectedFrames += 1;
      this.lastRejectionReason = 'Envelope exceeds MAX_ENVELOPE_BYTES';
      return;
    }
    if (typeof fromPeerId !== 'string' || fromPeerId.trim().length === 0) {
      this.rejectedFrames += 1;
      this.lastRejectionReason = 'Rejected symmetric envelope with empty transport peer identity';
      return;
    }
    if (!isValidTransportPeerId(fromPeerId)) {
      this.rejectedFrames += 1;
      this.lastRejectionReason = `Rejected symmetric envelope with invalid transport peer identity "${fromPeerId}"`;
      return;
    }
    const verified = this.keyring.verify(
      raw,
      this.material.groupId,
      this.clock.now(),
      { expectedSenderId: fromPeerId },
    );
    if (!verified.ok) {
      this.rejectedFrames += 1;
      this.lastRejectionReason = verified.reason;
      return;
    }
    const env = verified.envelope;
    if (env.senderId !== fromPeerId) {
      this.rejectedFrames += 1;
      this.lastRejectionReason = `Envelope senderId "${env.senderId}" does not match transport peer "${fromPeerId}"`;
      return;
    }
    if (env.senderId === this.nodeId) return;
    // Reject frames from unknown or revoked members even during dual-generation cutover
    if (!this.findActiveMemberEntry(env.senderId)) {
      this.rejectedFrames += 1;
      this.lastRejectionReason = `Rejected frame from unknown or revoked member "${env.senderId}"`;
      return;
    }

    const entryEpoch = this.groupSessionEpoch;
    let validatedSnapshotResult: Exclude<SnapshotReceiveResult, { readonly status: 'rejected' }> | undefined;
    /** What the settings are with those that came, and out of which it was made. */
    let merged: { readonly base: ConfigReplicaState; readonly result: ReturnType<typeof mergeConfigReplica> } | undefined;
    let validatedSecret:
      | { readonly secretKey: string; readonly value: string; readonly revision: number; readonly origin: string }
      | null
      | undefined;
    let validatedFencingSync: Record<string, number> | undefined;

    switch (env.kind) {
      case 'election': {
        if (!isValidElectionMessage(env.payload)) {
          this.rejectedFrames += 1;
          this.lastRejectionReason = 'Rejected malformed election payload';
          return;
        }
        if (env.payload.nodeId !== env.senderId) {
          this.rejectedFrames += 1;
          this.lastRejectionReason = `Rejected election frame with spoofed nodeId "${env.payload.nodeId}" (expected "${env.senderId}")`;
          return;
        }
        break;
      }
      case 'election.fencing.sync': {
        const rawSync = env.payload as Record<string, unknown> | null | undefined;
        if (!rawSync || typeof rawSync !== 'object' || Array.isArray(rawSync)) {
          this.rejectedFrames += 1;
          this.lastRejectionReason = 'Rejected malformed election.fencing.sync payload';
          return;
        }
        for (const key of Object.getOwnPropertyNames(rawSync)) {
          if (key !== 'fencingTokens') {
            this.rejectedFrames += 1;
            this.lastRejectionReason = `Unexpected property "${key}" on election.fencing.sync payload`;
            return;
          }
        }
        const rawTokens = rawSync.fencingTokens;
        if (!rawTokens || typeof rawTokens !== 'object' || Array.isArray(rawTokens)) {
          this.rejectedFrames += 1;
          this.lastRejectionReason = 'Malformed fencingTokens in election.fencing.sync payload';
          return;
        }
        const entries = Object.entries(rawTokens as Record<string, unknown>);
        if (entries.length > 256) {
          this.rejectedFrames += 1;
          this.lastRejectionReason = 'Oversized fencingTokens map in election.fencing.sync payload';
          return;
        }
        const parsedTokens: Record<string, number> = {};
        for (const [surfaceId, rawToken] of entries) {
          if (
            !isSurfaceId(surfaceId) ||
            isPrototypeAuthorityKey(surfaceId) ||
            typeof rawToken !== 'number' ||
            !Number.isSafeInteger(rawToken) ||
            rawToken < 1 ||
            rawToken > MAX_CATCHUP_FENCING_TOKEN
          ) {
            this.rejectedFrames += 1;
            this.lastRejectionReason = `Invalid fencingToken entry "${surfaceId}" in election.fencing.sync payload`;
            return;
          }
          parsedTokens[surfaceId] = rawToken;
        }
        validatedFencingSync = parsedTokens;
        break;
      }
      case 'config.delta': {
        try {
          merged = { base: this.configState, result: mergeConfigReplica(this.configState, env.payload as ConfigReplicaState) };
          this.assertBoundedConfigReplicaJump(env.payload as ConfigReplicaState);
        } catch (err) {
          this.rejectedFrames += 1;
          this.lastRejectionReason = err instanceof Error ? err.message : String(err);
          return;
        }
        break;
      }
      case 'config.snapshot.chunk': {
        if (!isValidConfigSnapshotChunk(env.payload)) {
          this.rejectedFrames += 1;
          this.lastRejectionReason = 'Rejected malformed config.snapshot.chunk payload';
          return;
        }
        if (env.payload.senderId !== env.senderId) {
          this.rejectedFrames += 1;
          this.lastRejectionReason = `Rejected config.snapshot.chunk with spoofed senderId "${env.payload.senderId}" (expected "${env.senderId}")`;
          return;
        }
        const currentGen = this.keyring.getCurrentGeneration();
        if (env.payload.epoch > currentGen) {
          this.rejectedFrames += 1;
          this.lastRejectionReason = `Rejected config.snapshot.chunk with future epoch ${env.payload.epoch} > current generation ${currentGen}`;
          this.answerSnapshotChunk(env.payload, { at: 0, isRefused: true });
          return;
        }
        let result: SnapshotReceiveResult;
        try {
          result = this.snapshotTransfers.receiveChunk(env.payload, { deferCommit: true });
        } catch (err) {
          result = { status: 'rejected', reason: err instanceof Error ? err.message : 'Snapshot chunk processing failed' };
        }
        if (result.status === 'complete') {
          try {
            merged = { base: this.configState, result: mergeConfigReplica(this.configState, result.snapshot) };
            this.assertBoundedConfigReplicaJump(result.snapshot);
          } catch (err) {
            result.abort?.();
            result = { status: 'rejected', reason: err instanceof Error ? err.message : String(err) };
          }
        }
        if (result.status === 'rejected') {
          this.rejectedFrames += 1;
          this.lastRejectionReason = result.reason;
          this.answerSnapshotChunk(env.payload, { at: 0, isRefused: true });
          return;
        }
        validatedSnapshotResult = result;
        break;
      }
      case 'config.snapshot.next': {
        if (!isConfigSnapshotNext(env.payload)) {
          this.rejectedFrames += 1;
          this.lastRejectionReason = 'Rejected malformed config.snapshot.next payload';
          return;
        }
        break;
      }
      case 'config.secret': {
        const bundle = env.payload as Partial<SealedConfigSecretBundle> | null | undefined;
        if (
          !bundle ||
          typeof bundle !== 'object' ||
          Array.isArray(bundle) ||
          typeof bundle.secretKey !== 'string' ||
          typeof bundle.origin !== 'string' ||
          typeof bundle.revision !== 'number' ||
          !Number.isSafeInteger(bundle.revision) ||
          bundle.revision < 0 ||
          !bundle.sealedByMember ||
          typeof bundle.sealedByMember !== 'object' ||
          Array.isArray(bundle.sealedByMember)
        ) {
          this.rejectedFrames += 1;
          this.lastRejectionReason = 'Malformed config.secret bundle';
          return;
        }
        let unexpectedBundleKey: string | null = null;
        for (const key of Object.getOwnPropertyNames(bundle)) {
          if (!ALLOWED_CONFIG_SECRET_BUNDLE_KEYS.has(key)) {
            unexpectedBundleKey = key;
            break;
          }
        }
        if (unexpectedBundleKey !== null) {
          this.rejectedFrames += 1;
          this.lastRejectionReason = `Unexpected property "${unexpectedBundleKey}" on config.secret bundle`;
          return;
        }
        if (bundle.origin !== env.senderId) {
          this.rejectedFrames += 1;
          this.lastRejectionReason = `Rejected config.secret with spoofed origin "${bundle.origin}" (expected "${env.senderId}")`;
          return;
        }
        try {
          const opened = openReplicatedSecretForMember({
            bundle: bundle as SealedConfigSecretBundle,
            localNodeId: this.nodeId,
            localAgreementPrivatePem: this.material.nodeKeys.agreementPrivatePem,
          });
          if (opened !== null) {
            if (!isReplicableConfigSecretKey(opened.secretKey)) {
              this.rejectedFrames += 1;
              this.lastRejectionReason = `Disallowed config.secret key "${opened.secretKey}" rejected`;
              return;
            }
            if (opened.secretKey !== bundle.secretKey || opened.origin !== env.senderId || opened.revision !== bundle.revision) {
              this.rejectedFrames += 1;
              this.lastRejectionReason = 'Sealed config.secret metadata mismatch with envelope sender or bundle';
              return;
            }
            const lastVersion = this.secretRevisions.get(opened.secretKey);
            const isNewerSecret =
              lastVersion === undefined ||
              opened.revision > lastVersion.revision ||
              (opened.revision === lastVersion.revision &&
                lastVersion.origin.length > 0 &&
                opened.origin > lastVersion.origin);
            if (!isNewerSecret && lastVersion !== undefined) {
              this.rejectedFrames += 1;
              this.lastRejectionReason = `Config secret revision downgrade rejected for "${opened.secretKey}" (${opened.revision}@${opened.origin} <= ${lastVersion.revision}@${lastVersion.origin})`;
              return;
            }
            const maxAllowedSecretRevision = Math.min(
              Number.MAX_SAFE_INTEGER - 1_000_000,
              Math.max(this.clock.now() + MAX_DATAGRAM_SKEW_MS, (lastVersion?.revision ?? 0) + MAX_REVISION_JUMP),
            );
            if (opened.revision > maxAllowedSecretRevision) {
              this.rejectedFrames += 1;
              this.lastRejectionReason = `Config secret revision jump exceeds safe bound for "${opened.secretKey}" (${opened.revision} > ${maxAllowedSecretRevision})`;
              return;
            }
          }
          validatedSecret = opened;
        } catch (err) {
          this.rejectedFrames += 1;
          this.lastRejectionReason = err instanceof Error ? err.message : 'Tampered or unaddressed sealed config secret';
          return;
        }
        break;
      }
      default:
        break;
    }

    for (const listener of [...this.envelopeListeners]) {
      if (this.disposed || this.groupSessionEpoch !== entryEpoch) break;
      try {
        listener(env);
      } catch {
        // isolate individual listeners
      }
    }

    let applyFailed = false;
    const shouldApply =
      !this.disposed &&
      this.groupSessionEpoch === entryEpoch &&
      this.material !== null &&
      this.authority !== null &&
      this.material.groupId === env.groupId &&
      !this.isMemberRevoked(this.nodeId) &&
      Boolean(this.findActiveMemberEntry(env.senderId));

    if (!shouldApply) {
      if (validatedSnapshotResult?.status === 'complete') {
        validatedSnapshotResult.abort?.();
      }
      return;
    }

    switch (env.kind) {
      case 'election': {
        try {
          this.election?.handleMessage(env.payload as ElectionMessage);
        } catch (err) {
          applyFailed = true;
          this.rejectedFrames += 1;
          this.lastRejectionReason = err instanceof Error ? err.message : 'Election message dispatch failed';
        }
        break;
      }
      case 'election.fencing.sync': {
        if (validatedFencingSync && this.fencingSyncEligiblePeers.delete(env.senderId)) {
          for (const [surfaceId, token] of Object.entries(validatedFencingSync)) {
            this.election?.syncFencingToken(surfaceId, token, { onlyWhenNotHolding: true });
          }
        }
        break;
      }
      case 'config.delta': {
        try {
          const res = merged?.base === this.configState
            ? merged.result
            : mergeConfigReplica(this.configState, env.payload as ConfigReplicaState);
          if (res.changedPaths.length > 0) {
            this.persistStagedState({ configState: res.state });
            this.configState = res.state;
            this.passOnConfig(res.changedPaths, env.senderId);
          }
        } catch (err) {
          applyFailed = true;
          this.rejectedFrames += 1;
          this.lastRejectionReason = err instanceof Error ? err.message : String(err);
        }
        break;
      }
      case 'config.snapshot.chunk': {
        if (validatedSnapshotResult?.status === 'complete') {
          let snapshotApplied = false;
          try {
            const res = merged?.base === this.configState
              ? merged.result
              : mergeConfigReplica(this.configState, validatedSnapshotResult.snapshot);
            const hasNews = res.changedPaths.length > 0 || !this.synced;
            if (hasNews) this.persistStagedState({ configState: res.state, synced: true });
            validatedSnapshotResult.commit?.();
            if (hasNews) this.configState = res.state;
            this.synced = true;
            snapshotApplied = true;
            this.passOnConfig(res.changedPaths, env.senderId);
          } catch (err) {
            applyFailed = true;
            this.rejectedFrames += 1;
            this.lastRejectionReason = err instanceof Error ? err.message : String(err);
          }
          if (snapshotApplied) {
            try {
              this.flushHeldEdits();
            } catch {
              // Isolate non-fatal held-edit flush errors after snapshot commit.
            }
          }
        }
        break;
      }
      case 'config.snapshot.next': {
        try {
          this.snapshotsOut.hear(env.senderId, env.payload as ConfigSnapshotNext);
        } catch {
          // The link was lost, and they go again when it is back.
        }
        break;
      }
      case 'config.secret': {
        if (validatedSecret) {
          try {
            const lastVersion = this.secretRevisions.get(validatedSecret.secretKey);
            const isNewerSecret =
              lastVersion === undefined ||
              validatedSecret.revision > lastVersion.revision ||
              (validatedSecret.revision === lastVersion.revision &&
                lastVersion.origin.length > 0 &&
                validatedSecret.origin > lastVersion.origin);
            if (!isNewerSecret && lastVersion !== undefined) {
              applyFailed = true;
              this.rejectedFrames += 1;
              this.lastRejectionReason = `Config secret revision downgrade rejected for "${validatedSecret.secretKey}" (${validatedSecret.revision}@${validatedSecret.origin} <= ${lastVersion.revision}@${lastVersion.origin})`;
              break;
            }
            const previousSecret = this.secretStore.get(validatedSecret.secretKey);
            this.secretStore.set(validatedSecret.secretKey, validatedSecret.value, 'daemon-needed');
            try {
              this.persistSecretRevision(
                validatedSecret.secretKey,
                validatedSecret.revision,
                validatedSecret.origin,
              );
            } catch (err) {
              try {
                if (previousSecret !== null) {
                  this.secretStore.set(validatedSecret.secretKey, previousSecret, 'daemon-needed');
                } else {
                  this.secretStore.delete(validatedSecret.secretKey);
                }
              } catch {
                // Best-effort rollback of vault secret if SQLite revision persistence fails.
              }
              throw err;
            }
          } catch (err) {
            applyFailed = true;
            this.rejectedFrames += 1;
            this.lastRejectionReason = err instanceof Error ? err.message : 'Tampered or unaddressed sealed config secret';
          }
        }
        break;
      }
      default:
        break;
    }

    if (applyFailed) {
      return;
    }

    this.acceptedFrames += 1;
    if (validatedSnapshotResult) {
      const chunk = env.payload as ConfigSnapshotChunk;
      this.answerSnapshotChunk(chunk, { at: validatedSnapshotResult.status === 'pending' ? validatedSnapshotResult.next : chunk.totalChunks });
    }
    try {
      this.snapshotsOut.repeat(env.senderId);
    } catch {
      // The link was lost, and they go again when it is back.
    }
  }

  /** Tells the machine it came from how much of a long snapshot is here, so that the rest follows. */
  private answerSnapshotChunk(chunk: ConfigSnapshotChunk, answer: Omit<ConfigSnapshotNext, 'transferId'>): void {
    if (chunk.totalChunks <= SNAPSHOT_FIRST_CHUNKS) return;
    try {
      this.broadcastEnvelope('config.snapshot.next', { transferId: chunk.transferId, ...answer }, chunk.senderId);
    } catch {
      // The link was lost, and the other machine begins again when it is back.
    }
  }
}
