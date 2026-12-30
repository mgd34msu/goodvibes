import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { isCalledAfter, isSameName, ownNameBeside } from '@goodvibes/contracts';
import { GOODVIBES_VERSION } from '@goodvibes/contracts/version';
import { CLOCK_WAS_SET_MS, groupTimeOf, moveOf, runSchemaMigrations, type GroupTime, type TimeChange } from '@goodvibes/kernel';
import { MOD_CLUSTER_MESH_MIGRATIONS } from './migrations.ts';
import {
  authorityDigest,
  authorityEntryKey,
  authorityHead,
  buildSignedAuthorityDelta,
  compactAuthorityWithStats,
  compareMemberSlotPriority,
  DEFAULT_AUTHORITY_COMPACTION_RETENTION_MS,
  isEffectivelyRevoked,
  isLogicalMemberActive,
  isLogicalMemberRevoked,
  isPrototypeAuthorityKey,
  isValidAuthorityEntry,
  issueAuthorityEntry,
  logicalMemberNodeId,
  MAX_AUTHORITY_CLOCK_SKEW_MS,
  MAX_AUTHORITY_ENTRY_STATE_BYTES,
  memberEntriesForNode as authorityMemberEntriesForNode,
  NON_COMPACTABLE_AUTHORITY_KINDS,
  revokeAuthorityEntry,
  selectAuthoritativeMemberSlot,
  type AuthorityDocument,
  type AuthorityEntry,
  type AuthorityHead,
  type AuthorityKind,
  type SignedAuthorityDelta,
} from './authority-record.ts';
import { createSystemClusterClock, withGroupTime, type ClusterClock } from './clock.ts';
import {
  assertNoRawSecretInReplica,
  classifyConfigPath,
  ConfigSnapshotTransfers,
  cutConfigSnapshot,
  SNAPSHOT_FIRST_CHUNKS,
  type ConfigReplicaEntry,
  type ConfigReplicaState,
  type ConfigSnapshotChunk,
  type HeldConfigEdit,
} from './config-replication.ts';
import { ConfigSnapshotsOut } from './config-snapshots-out.ts';
import {
  CLUSTER_ROLE_NAMES,
  clusterRoleGate,
  clusterRoleSurface,
  ClusterRoles,
  compareVersions,
  ElectionNode,
  isValidSemverVersion,
  MAX_CATCHUP_FENCING_TOKEN,
  MAX_FENCING_TOKEN,
  surfaceIdFor,
  surfaceLabel,
  type ClusterConsumerGate,
  type ClusterRoleName,
  type GateRules,
} from './election.ts';
import {
  CLUSTER_GROUP_MATERIAL_SECRET_KEY,
  generateSymmetricGroupKey,
  isValidSymmetricGroupKey,
  isValidX25519PublicPem,
  isWrappedKeyEnvelope,
  keyCommitment,
  openSealedEnvelope,
  sameEd25519PublicKey,
  sameX25519PublicKey,
  sealForMember,
  secretsMatch,
  signWithIdentity,
  type WrappedKeyEnvelope,
} from './group-crypto.ts';
import { hostNameIn, machineNamePath, withOwnNames, type GivenName } from './machine-names.ts';
import {
  canonicalJson,
  ClusterKeyring,
  MAX_DATAGRAM_SKEW_MS,
  MAX_ENVELOPE_BYTES,
  MAX_ENVELOPE_KIND_LENGTH,
  type ClusterEnvelope,
  type KeyEpochEntry,
  type WireClusterEnvelope,
} from './protocol-envelope.ts';
import {
  ASKS_THE_TIME,
  createEphemeralClusterSecretStore,
  MAX_AUTHORITY_CHUNK_PAYLOAD_BYTES,
  MAX_AUTHORITY_CHUNKS_PER_TRANSFER,
  MAX_AUTHORITY_REASSEMBLED_BYTES,
  MAX_CANDIDATE_NODE_ID_LENGTH,
  MAX_OUTBOUND_CHALLENGES_PER_PEER,
  MAX_WIRE_FRAME_BYTES,
  RESERVED_MESH_CONTROL_KINDS,
  type ClusterGroupRuntimeOptions,
  type ClusterGroupStatus,
  type ClusterMemberView,
  type ClusterRuntimeTelemetry,
  type ClusterSecretStore,
  SWITCHED_OFF,
  type ClusterTransport,
  type InboundAuthAttempt,
  type InboundAuthDecision,
  type LeadRules,
  type MeshTime,
  type OutboundAuthAttempt,
  type OutboundAuthDecision,
  type PersistedGroupMaterial,
} from './mesh-types.ts';
import {
  buildRecipientAgreementKeyDigests,
  compareCodeUnits,
  computeActiveAudienceDigest,
  computeRevokedMembersDigest,
  fingerprintJoinKey,
  parseCanonicalKeyEpochId,
  parsePersistedGroupMaterial,
  parseValidConfigReplicaEntry,
  parseValidHeldConfigEdit,
} from './mesh-framing.ts';

const ROW_SEAL_CONTEXT = 'goodvibes-cluster-row-v1';

export abstract class ClusterGroupStateBase {
  readonly nodeId: string;
  readonly version: string;
  readonly roles = new ClusterRoles();

  protected label: string;
  /** What the computer was called at the last start, if that has changed. */
  private formerLabel: string | undefined;
  readonly time: GroupTime;
  /** All that is noted and sent has the group's time. What only measures how long something takes goes by `elapsed()`. */
  readonly clock: ClusterClock;
  /** The machines that said what time they have when they were linked, and whether that was sure when both had settled on one. */
  protected readonly goByGroupTime = new Map<string, boolean>();
  /** The one that is saying it right now. */
  private settling: string | undefined;
  private readonly timeEnds: Array<() => void> = [];
  protected readonly secretStore: ClusterSecretStore;
  protected readonly graceWindowMs: number | undefined;
  protected transport: ClusterTransport | null = null;
  protected unsubscribeTransport: (() => void) | null = null;
  protected unsubscribePeerAuth: (() => void) | null = null;
  protected unsubscribePeerDisconnect: (() => void) | null = null;

  protected material: PersistedGroupMaterial | null = null;
  protected keyring: ClusterKeyring;
  protected authority: AuthorityDocument | null = null;
  protected authorityCompactionHorizonMs = 0;
  protected revokedObservedAtMs = new Map<string, number>();
  protected configState: ConfigReplicaState = { entries: {} };
  protected heldEdits = new Map<string, HeldConfigEdit>();
  protected synced = false;
  protected snapshotTransfers: ConfigSnapshotTransfers;
  protected readonly pendingConfigSnapshotPeers = new Map<string, number>();
  protected readonly snapshotsOut = new ConfigSnapshotsOut({
    now: () => this.clock.elapsed(),
    keyGeneration: () => this.keyring.getCurrentGeneration(),
    send: (chunk, nodeId) => this.sendConfigSnapshotChunk(chunk, nodeId),
    sendCurrent: (nodeId) => { this.sendConfigSnapshot(nodeId); },
  });
  protected readonly admissionFailures = new Map<string, number[]>();
  protected readonly admissionInFlight = new Map<string, number>();
  protected globalAdmissionFailures: number[] = [];
  protected globalAdmissionInFlight = 0;
  protected groupSessionEpoch = 0;
  protected readonly activeTransitionEpochs = new Set<number>();
  protected disposed = false;
  protected disposePromise: Promise<void> | null = null;
  protected pendingLeavePromise: Promise<void> | null = null;
  protected activeElectionStop: Promise<void> | null = null;
  protected pendingElectionStart: Promise<void> | null = null;
  leadRules: LeadRules | undefined;
  protected election: ElectionNode | null = null;
  protected detachCurrentElection: (() => void) | null = null;
  protected readonly extraGates: ClusterConsumerGate[] = [];
  protected readonly envelopeListeners = new Set<(env: ClusterEnvelope) => void>();
  protected readonly peerDisconnectListeners = new Set<(peerId: string) => void>();
  protected readonly pendingPeerChallenges = new Map<string, string>();
  /** `createdAt` as in `elapsed()`. */
  protected readonly pendingOutboundClientChallenges = new Map<
    string,
    Map<string, { readonly clientChallenge: string; readonly createdAt: number }>
  >();
  protected readonly fencingSyncEligiblePeers = new Set<string>();
  protected pendingLocalVersionBroadcast = false;
  protected acceptedFrames = 0;
  protected rejectedFrames = 0;
  protected lastRejectionReason: string | null = null;

  constructor(protected readonly opts: ClusterGroupRuntimeOptions) {
    this.time = groupTimeOf(opts.db, opts.clock);
    this.clock = withGroupTime(opts.clock ?? createSystemClusterClock(), this.time);
    this.secretStore = opts.secretStore ?? createEphemeralClusterSecretStore();
    this.graceWindowMs = opts.graceWindowMs;
    this.version = opts.version ?? GOODVIBES_VERSION;
    this.snapshotTransfers = new ConfigSnapshotTransfers(() => this.clock.elapsed());
    this.ensureSchema();
    this.keyring = this.createPersistedKeyring();

    const meta = this.loadLocalIdentity(opts.nodeId, opts.label);
    this.nodeId = meta.nodeId;
    this.label = meta.label;
    this.time.isCalled(this.nodeId, true);
  }

  protected abstract verifyInboundPeerAuth(attempt: InboundAuthAttempt): InboundAuthDecision;
  protected abstract verifyOutboundPeerAuth(attempt: OutboundAuthAttempt): OutboundAuthDecision;
  protected abstract handlePeerAuthenticated(peerId: string): void;
  protected abstract handleIncomingRaw(fromPeerId: string, raw: string): void;
  protected abstract isKeyEpochExposedToRevokedMember(doc: AuthorityDocument, generation: number): boolean;

  protected readPersistedSeqFloor(): number {
    const raw = this.readMeta('envelope_seq_floor');
    if (!raw) return 0;
    const parsed = Number(raw);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0;
  }

  protected readPersistedCompactionHorizon(): number {
    const raw = this.readMeta('authority_compaction_horizon_ms');
    if (!raw) return 0;
    const parsed = Number(raw);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0;
  }

  protected readPersistedRevokedObservedMap(): Map<string, number> {
    const out = new Map<string, number>();
    const raw = this.readMeta('authority_revoked_observed_ms');
    if (!raw) return out;
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return out;
      for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0) {
          out.set(k, v);
        }
      }
    } catch {
      // ignore corrupted meta JSON; entries will be backfilled from current authority
    }
    return out;
  }

  protected computeNextRevokedObservedMap(
    doc: AuthorityDocument,
    nowMs: number,
    base: ReadonlyMap<string, number> = this.revokedObservedAtMs,
  ): Map<string, number> {
    const safeNow = Number.isSafeInteger(nowMs) && nowMs >= 0 ? nowMs : Math.max(0, Math.floor(nowMs));
    const next = new Map<string, number>();
    for (const [key, entry] of Object.entries(doc.entries)) {
      if (!entry.revoked || NON_COMPACTABLE_AUTHORITY_KINDS.has(entry.kind)) continue;
      const prev = base.get(key);
      next.set(key, prev !== undefined && Number.isSafeInteger(prev) && prev >= 0 ? prev : safeNow);
    }
    return next;
  }

  protected revokedObservedMapsEqual(
    a: ReadonlyMap<string, number>,
    b: ReadonlyMap<string, number>,
  ): boolean {
    if (a.size !== b.size) return false;
    for (const [k, v] of a.entries()) {
      if (b.get(k) !== v) return false;
    }
    return true;
  }

  protected compactAuthorityForWrite(
    doc: AuthorityDocument,
    nowMs: number,
  ): {
    readonly doc: AuthorityDocument;
    readonly nextCompactionHorizonMs: number;
    readonly nextRevokedObservedAtMs: Map<string, number>;
  } {
    const observedBefore = this.computeNextRevokedObservedMap(doc, nowMs);
    // How long ago something was removed is only known with the right time.
    if (!this.time.isSure()) {
      return { doc, nextCompactionHorizonMs: this.authorityCompactionHorizonMs, nextRevokedObservedAtMs: observedBefore };
    }
    const { doc: compacted, compactedCount, recommendedHorizonMs } = compactAuthorityWithStats(
      doc,
      DEFAULT_AUTHORITY_COMPACTION_RETENTION_MS,
      nowMs,
      {
        observedRevokedAtMs: observedBefore,
        skewMarginMs: MAX_AUTHORITY_CLOCK_SKEW_MS,
      },
    );
    const nextCompactionHorizonMs =
      compactedCount > 0
        ? Math.max(
            this.authorityCompactionHorizonMs,
            recommendedHorizonMs,
            Math.max(0, nowMs - DEFAULT_AUTHORITY_COMPACTION_RETENTION_MS) + MAX_AUTHORITY_CLOCK_SKEW_MS,
          )
        : this.authorityCompactionHorizonMs;
    const nextRevokedObservedAtMs = this.computeNextRevokedObservedMap(compacted, nowMs, observedBefore);
    return { doc: compacted, nextCompactionHorizonMs, nextRevokedObservedAtMs };
  }

  protected collectCurrentFencingTokens(): Record<string, number> {
    const merged: Record<string, number> = {};
    for (const [surfaceId, token] of Object.entries(this.loadPersistedFencingTokens())) {
      if (Number.isSafeInteger(token) && token > 0 && token <= MAX_CATCHUP_FENCING_TOKEN) {
        merged[surfaceId] = token;
      }
    }
    const live = this.election?.getFencingTokens();
    if (live) {
      for (const [surfaceId, token] of Object.entries(live)) {
        if (Number.isSafeInteger(token) && token > 0 && token <= MAX_CATCHUP_FENCING_TOKEN) {
          const prev = merged[surfaceId] ?? 0;
          if (token > prev) {
            merged[surfaceId] = token;
          }
        }
      }
    }
    return merged;
  }

  protected createPersistedKeyring(initial?: readonly KeyEpochEntry[]): ClusterKeyring {
    const initialMinSeq = this.readPersistedSeqFloor();
    return new ClusterKeyring(initial, {
      graceWindowMs: this.graceWindowMs,
      initialMinSeq,
      onSeqFloorAdvance: (newFloor) => {
        if (!this.disposed) {
          this.writeMeta('envelope_seq_floor', String(newFloor));
        }
      },
    });
  }

  protected loadPersistedFencingTokens(): Record<string, number> {
    const out: Record<string, number> = {};
    const rows = this.opts.db
      .query<{ surface_id: string; highest_token: number }, []>(
        'SELECT surface_id, highest_token FROM mod_cluster_fencing_tokens',
      )
      .all();
    for (const row of rows) {
      if (Number.isSafeInteger(row.highest_token) && row.highest_token > 0) {
        out[row.surface_id] = row.highest_token;
      }
    }
    return out;
  }

  protected persistFencingToken(surfaceId: string, token: number): void {
    if (!Number.isSafeInteger(token) || token < 1) return;
    this.opts.db
      .query(
        'INSERT INTO mod_cluster_fencing_tokens (surface_id, highest_token) VALUES (?, ?) ON CONFLICT(surface_id) DO UPDATE SET highest_token = MAX(mod_cluster_fencing_tokens.highest_token, excluded.highest_token)',
      )
      .run(surfaceId, token);
  }

  protected ensureSchema(): void {
    runSchemaMigrations(this.opts.db, 'mod-cluster-mesh', MOD_CLUSTER_MESH_MIGRATIONS, {
      allowBaselineChecksumAdoption: true,
    });
  }

  protected loadLocalIdentity(requestedId?: string, requestedLabel?: string): { readonly nodeId: string; readonly label: string } {
    if (requestedId !== undefined) {
      const trimmedRequested = requestedId.trim();
      if (trimmedRequested.length === 0) {
        throw new Error('Cluster nodeId cannot be empty');
      }
      if (trimmedRequested === '*') {
        throw new Error('Cluster nodeId must not be reserved wildcard "*"');
      }
      if (trimmedRequested.length > MAX_CANDIDATE_NODE_ID_LENGTH) {
        throw new Error(`Cluster nodeId exceeds maximum length (${MAX_CANDIDATE_NODE_ID_LENGTH} characters)`);
      }
      if (trimmedRequested.includes('@')) {
        throw new Error('Cluster nodeId must not contain reserved "@" delimiter');
      }
      if (isPrototypeAuthorityKey(trimmedRequested)) {
        throw new Error(`Cluster nodeId "${trimmedRequested}" is a reserved prototype key`);
      }
    }
    const row = this.opts.db
      .query<{ node_id: string; label: string }, []>('SELECT node_id, label FROM mod_cluster_identity WHERE singleton = 1')
      .get();
    if (row) {
      const trimmedRowId = row.node_id.trim();
      if (
        trimmedRowId.length === 0 ||
        row.node_id !== trimmedRowId ||
        trimmedRowId === '*' ||
        row.node_id.length > MAX_CANDIDATE_NODE_ID_LENGTH ||
        row.node_id.includes('@') ||
        isPrototypeAuthorityKey(row.node_id)
      ) {
        throw new Error(`Persisted cluster nodeId "${row.node_id}" is invalid`);
      }
      if (requestedLabel && requestedLabel.trim() && requestedLabel.trim() !== row.label) {
        this.opts.db.query('UPDATE mod_cluster_identity SET label = ? WHERE singleton = 1').run(requestedLabel.trim());
        this.formerLabel = row.label;
        return { nodeId: row.node_id, label: requestedLabel.trim() };
      }
      return { nodeId: row.node_id, label: row.label };
    }
    const nodeId = requestedId?.trim() || `gvnode_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const label = requestedLabel?.trim() || nodeId;
    this.opts.db
      .query('INSERT INTO mod_cluster_identity (singleton, node_id, label, created_at) VALUES (1, ?, ?, ?)')
      .run(nodeId, label, this.clock.now());
    return { nodeId, label };
  }

  protected restorePersistedState(): void {
    const rawMaterial = this.secretStore.get(CLUSTER_GROUP_MATERIAL_SECRET_KEY);
    if (rawMaterial) {
      const parsed = parsePersistedGroupMaterial(rawMaterial);
      if (parsed) {
        try {
          const keyring = this.createPersistedKeyring(parsed.keyEpochs);
          this.keyring = keyring;
          this.material = {
            ...parsed,
            keyEpochs: keyring.listKeys(),
          };
        } catch {
          this.material = null;
          this.keyring = this.createPersistedKeyring();
        }
      } else {
        this.material = null;
      }
    }

    const heldRows = this.opts.db
      .query<{ path: string; edit_json: string }, []>('SELECT path, edit_json FROM mod_cluster_config_held')
      .all();
    let heldScrubbed = false;
    for (const r of heldRows) {
      const valid = parseValidHeldConfigEdit(r.path, r.edit_json);
      if (!valid) {
        heldScrubbed = true;
        continue;
      }
      this.heldEdits.set(r.path, valid);
    }
    if (heldScrubbed) {
      this.persistHeldEdits();
    }

    const authRows = this.opts.db
      .query<{ entry_key: string; entry_json: string }, []>('SELECT entry_key, entry_json FROM mod_cluster_authority')
      .all();
    const validAuthorityEntries: Record<string, AuthorityEntry> = {};
    const invalidAuthorityKeys: string[] = [];
    for (const r of authRows) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(r.entry_json);
      } catch {
        invalidAuthorityKeys.push(r.entry_key);
        continue;
      }
      if (!isValidAuthorityEntry(parsed) || authorityEntryKey(parsed.kind, parsed.id) !== r.entry_key) {
        invalidAuthorityKeys.push(r.entry_key);
        continue;
      }
      validAuthorityEntries[r.entry_key] = parsed;
    }

    const cfgRows = this.opts.db
      .query<{ path: string; entry_json: string }, []>('SELECT path, entry_json FROM mod_cluster_config_replica')
      .all();
    const validConfigEntries: Record<string, ConfigReplicaEntry> = {};
    const invalidConfigPaths: string[] = [];
    for (const r of cfgRows) {
      const valid = parseValidConfigReplicaEntry(r.path, r.entry_json);
      if (!valid) {
        invalidConfigPaths.push(r.path);
        continue;
      }
      validConfigEntries[r.path] = valid;
    }

    if (this.material) {
      const metaGroupId = this.readMeta('group_id');
      const hasPersistedAuthority = Object.keys(validAuthorityEntries).length > 0;
      if (metaGroupId === null && !hasPersistedAuthority) {
        // Vault material survived a partial leaveGroup() whose SQLite wipe succeeded:
        // retry vault cleanup best-effort and restore cleanly out of the group (zero ghost state).
        this.material = null;
        this.keyring = this.createPersistedKeyring();
        this.authority = null;
        this.revokedObservedAtMs.clear();
        try {
          this.secretStore.delete(CLUSTER_GROUP_MATERIAL_SECRET_KEY);
        } catch {
          // Best-effort deferred vault cleanup; keep node cleanly out of group in memory.
        }
      }
    }

    if (this.material) {
      this.authority = { groupId: this.material.groupId, entries: validAuthorityEntries };
      if (invalidAuthorityKeys.length > 0) {
        this.persistAuthority();
      }
      const loadedObserved = this.readPersistedRevokedObservedMap();
      this.revokedObservedAtMs = this.computeNextRevokedObservedMap(
        this.authority,
        this.clock.now(),
        loadedObserved,
      );

      this.configState = { entries: validConfigEntries };
      if (invalidConfigPaths.length > 0) {
        this.persistConfigReplica();
      }

      this.synced = this.readMeta('synced') === 'true';
      this.authorityCompactionHorizonMs = this.readPersistedCompactionHorizon();
      if (this.isMemberRevoked(this.nodeId)) {
        this.keyring.revokeAllGenerations();
        this.material = {
          ...this.material,
          keyEpochs: this.keyring.listKeys(),
        };
        try {
          this.persistMaterial();
        } catch {
          // Fail-closed: keep revoked keyring in memory even if vault write fails on restore.
        }
        this.releaseEvictedRoles();
      } else {
        let keyringChanged = false;
        for (const entry of Object.values(this.authority.entries)) {
          if (entry.kind !== 'key-epoch') continue;
          if (!isEffectivelyRevoked(this.authority, 'key-epoch', entry.id)) continue;
          const entryGen = parseCanonicalKeyEpochId(entry.id);
          if (entryGen !== null && this.keyring.revokeGeneration(entryGen)) {
            keyringChanged = true;
          }
        }
        const currentGen = this.keyring.getCurrentGeneration();
        const currentKeyBeforeCheck = this.keyring.getCurrentKey();
        let activeEpochInvalid = !currentKeyBeforeCheck || Boolean(currentKeyBeforeCheck.revoked);
        for (const epoch of this.keyring.listKeys()) {
          if (epoch.revoked) continue;
          const commitmentOk = this.verifyKeyEpochCommitment(this.authority, this.material.groupId, epoch).ok;
          const exposed = this.isKeyEpochExposedToRevokedMember(this.authority, epoch.gen);
          if (!commitmentOk || exposed) {
            if (epoch.gen === currentGen) {
              activeEpochInvalid = true;
            } else if (this.keyring.revokeGeneration(epoch.gen)) {
              keyringChanged = true;
            }
          }
        }
        if (activeEpochInvalid && this.keyring.revokeAllGenerations()) {
          keyringChanged = true;
        }
        if (keyringChanged) {
          this.material = {
            ...this.material,
            keyEpochs: this.keyring.listKeys(),
          };
          try {
            this.persistMaterial();
          } catch {
            // Fail-closed: keep revoked keyring in memory even if vault write fails on restore.
          }
        }
        const activeKeyAfterCheck = this.keyring.getCurrentKey();
        if (!activeKeyAfterCheck || activeKeyAfterCheck.revoked) {
          this.releaseEvictedRoles();
        } else {
          this.syncLocalMemberVersionIfNeeded();
          this.initElection();
        }
      }
    } else {
      if (invalidAuthorityKeys.length > 0) {
        const tx = this.opts.db.transaction(() => {
          const stmt = this.opts.db.query('DELETE FROM mod_cluster_authority WHERE entry_key = ?');
          for (const key of invalidAuthorityKeys) {
            stmt.run(key);
          }
        });
        tx();
      }
      if (invalidConfigPaths.length > 0) {
        const tx = this.opts.db.transaction(() => {
          const stmt = this.opts.db.query('DELETE FROM mod_cluster_config_replica WHERE path = ?');
          for (const path of invalidConfigPaths) {
            stmt.run(path);
          }
        });
        tx();
      }
    }
  }

  protected isGroupTransitionInFlight(): boolean {
    return this.activeTransitionEpochs.has(this.groupSessionEpoch);
  }

  /** Lets the times that were noted here by a wrong clock move with the time of this machine. */
  protected holdTimes(): void {
    if (this.material) this.time.isIn(this.material.groupId);
    this.timeEnds.push(
      this.time.hold('group', (change) => { if (change.by !== 0) this.moveTimes(change); }),
      this.time.onChange(({ by }) => { this.linkAnew(by); }),
    );
  }

  private moveTimes(change: TimeChange): void {
    const now = this.clock.now();
    const moved = (origin: string, at: number): number => at + moveOf(change, origin, at);
    // Nothing that is signed for the group may be of a time that hasn't come.
    const past = (origin: string, at: number): number => Math.min(moved(origin, at), now);
    this.keyring.moveTimes(change.by);
    const material = this.material && { ...this.material, keyEpochs: this.keyring.listKeys() };
    const authority = this.authority && {
      ...this.authority,
      entries: Object.fromEntries(Object.entries(this.authority.entries).map(([key, entry]) => [key, {
        ...entry,
        ...(entry.createdAt === undefined ? {} : { createdAt: past(entry.origin, entry.createdAt) }),
        ...(entry.revoked === undefined ? {} : { revoked: { ...entry.revoked, at: past(entry.origin, entry.revoked.at) } }),
      }])),
    };
    const revokedObservedAtMs = new Map([...this.revokedObservedAtMs].map(([key, at]) => [key, past(this.nodeId, at)]));
    const horizon = this.authorityCompactionHorizonMs;
    const authorityCompactionHorizonMs = horizon > 0
      ? Math.min(horizon, Math.max(0, now - DEFAULT_AUTHORITY_COMPACTION_RETENTION_MS) + MAX_AUTHORITY_CLOCK_SKEW_MS)
      : horizon;
    const configState = {
      entries: Object.fromEntries(Object.entries(this.configState.entries).map(([path, entry]) => (
        [path, { ...entry, updatedAt: moved(entry.origin, entry.updatedAt) }]))),
    };
    const heldEdits = new Map([...this.heldEdits].map(([path, edit]) => (
      [path, { ...edit, queuedAt: moved(this.nodeId, edit.queuedAt) }])));
    this.persistStagedState({
      ...(material ? { material, writeVault: true } : {}),
      ...(authority ? { authority, authorityCompactionHorizonMs, revokedObservedAtMs } : {}),
      configState,
      heldEdits,
    });
    this.material = material;
    this.authority = authority;
    this.authorityCompactionHorizonMs = authorityCompactionHorizonMs;
    this.revokedObservedAtMs = revokedObservedAtMs;
    this.configState = configState;
    this.heldEdits = heldEdits;
  }

  /** The other machines this one is linked with still have the time it had. They are told the new one when they are linked again. */
  private linkAnew(by: number): void {
    const { transport, settling } = this;
    if (by > CLOCK_WAS_SET_MS || by < 0) {
      const others = (transport?.connectedPeerIds?.() ?? []).filter((nodeId) => nodeId !== settling);
      queueMicrotask(() => { for (const nodeId of others) transport?.disconnectPeer?.(nodeId); });
    }
  }

  /** From now on this machine and that one, which has just proved who it is, have the same time. */
  protected settleTime(peerId: string, { ts, time, sentUpTo }: MeshTime): void {
    this.settling = peerId;
    try {
      this.time.settle(ts, time);
    } finally {
      this.settling = undefined;
    }
    this.goByGroupTime.set(peerId, this.time.isSure());
    this.keyring.begunWith(peerId, sentUpTo, this.clock.now());
  }

  /** That machine has another time than the one the two had settled on. They do it again when they are linked anew. */
  protected settleAnew(peerId: string): void {
    const { transport } = this;
    if (this.goByGroupTime.has(peerId)) queueMicrotask(() => transport?.disconnectPeer?.(peerId));
  }

  /** Whether what comes from that machine says when it was sent by the group's time, and not by its own clock as with earlier versions. */
  isInGroupTime(peerId: string): boolean {
    return this.goByGroupTime.has(peerId);
  }

  /** What this machine says of its time to one that is being linked. */
  protected toldTime(): MeshTime {
    const ts = this.clock.now();
    return { ts, time: this.time.tell(), sentUpTo: this.keyring.sentUpTo() };
  }

  protected detachAndStopCurrentElection(): void {
    const strayElection = this.election;
    if (!strayElection) return;
    this.detachCurrentElection?.();
    this.detachCurrentElection = null;
    this.election = null;
    this.pendingElectionStart = null;
    void this.trackElectionStop(strayElection.stop());
  }

  protected resetGroupSessionState(options?: { readonly revokeTransportPeers?: boolean | undefined }): void {
    const revokePeers = options?.revokeTransportPeers ?? true;
    if (revokePeers) {
      this.transport?.revokeAllPeers?.();
      this.pendingPeerChallenges.clear();
    }
    this.admissionFailures.clear();
    this.admissionInFlight.clear();
    this.globalAdmissionFailures = [];
    this.globalAdmissionInFlight = 0;
    this.pendingConfigSnapshotPeers.clear();
    this.snapshotsOut.forget();
    this.fencingSyncEligiblePeers.clear();
    this.pendingLocalVersionBroadcast = false;
    this.snapshotTransfers = new ConfigSnapshotTransfers(() => this.clock.elapsed());
  }

  protected trackElectionStop(stopPromise: Promise<void>): Promise<void> {
    const settled = stopPromise.catch(() => undefined);
    const prev = this.activeElectionStop;
    const combined = prev ? prev.then(() => settled, () => settled) : settled;
    this.activeElectionStop = combined;
    void combined.finally(() => {
      if (this.activeElectionStop === combined) {
        this.activeElectionStop = null;
      }
    });
    return settled;
  }

  protected releaseEvictedRoles(): void {
    this.detachCurrentElection?.();
    this.detachCurrentElection = null;
    const oldElection = this.election;
    this.election = null;
    this.pendingElectionStart = null;
    if (oldElection) {
      void this.trackElectionStop(oldElection.stop());
    }
    this.roles.bind({
      enabled: true,
      holdsRole: () => false,
      roleHolder: () => null,
    });
    for (const role of CLUSTER_ROLE_NAMES) {
      this.roles.announce(role, false);
    }
  }

  protected verifyKeyEpochCommitment(
    doc: AuthorityDocument,
    groupId: string,
    epoch: { readonly gen: number; readonly keyBase64Url: string },
  ): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
    if (!isValidSymmetricGroupKey(epoch.keyBase64Url)) {
      return { ok: false, reason: `Invalid symmetric group key material for generation ${epoch.gen}` };
    }
    const epochId = String(epoch.gen);
    const epochEntry = doc.entries[authorityEntryKey('key-epoch', epochId)];
    if (
      !epochEntry ||
      isEffectivelyRevoked(doc, 'key-epoch', epochId) ||
      typeof epochEntry.state.keyCommitment !== 'string' ||
      epochEntry.state.keyCommitment.length === 0
    ) {
      return {
        ok: false,
        reason: `Missing or revoked key-epoch commitment for generation ${epoch.gen}`,
      };
    }
    let computed: string;
    try {
      computed = keyCommitment(groupId, epoch.gen, epoch.keyBase64Url);
    } catch {
      return { ok: false, reason: `Invalid symmetric group key material for generation ${epoch.gen}` };
    }
    if (!secretsMatch(computed, epochEntry.state.keyCommitment)) {
      return {
        ok: false,
        reason: `Unsealed key epoch ${epoch.gen} failed keyCommitment verification`,
      };
    }
    return { ok: true };
  }

  protected readMeta(key: string): string | null {
    const row = this.opts.db
      .query<{ value_json: string }, [string]>('SELECT value_json FROM mod_cluster_meta WHERE key = ?')
      .get(key);
    return row ? row.value_json : null;
  }

  protected writeMeta(key: string, value: string | null): void {
    if (value === null) {
      this.opts.db.query('DELETE FROM mod_cluster_meta WHERE key = ?').run(key);
      return;
    }
    this.opts.db
      .query('INSERT INTO mod_cluster_meta (key, value_json) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json')
      .run(key, value);
  }

  protected writeMaterialMetaInTx(material: PersistedGroupMaterial | null): void {
    if (!material) {
      this.writeMeta('group_id', null);
      this.writeMeta('group_name', null);
      this.writeMeta('join_key_fingerprint', null);
      return;
    }
    // Store ONLY non-secret public metadata in SQLite
    this.writeMeta('group_id', material.groupId);
    this.writeMeta('group_name', material.groupName);
    this.writeMeta('join_key_fingerprint', material.joinKeyFingerprint);
  }

  protected persistMaterial(): void {
    // NEVER store raw symmetric keys or private PEMs in plaintext SQLite
    if (!this.material) {
      this.secretStore.delete(CLUSTER_GROUP_MATERIAL_SECRET_KEY);
      this.writeMaterialMetaInTx(null);
      return;
    }
    const serialized = JSON.stringify(this.material);
    this.secretStore.set(CLUSTER_GROUP_MATERIAL_SECRET_KEY, serialized, 'daemon-needed');
    this.writeMaterialMetaInTx(this.material);
  }

  protected writeAuthorityEntriesInTx(authority: AuthorityDocument | null): void {
    // As soon as it is in use as well.
    queueMicrotask(() => this.opts.onChanged?.());
    this.opts.db.exec('DELETE FROM mod_cluster_authority');
    if (!authority) return;
    const stmt = this.opts.db.query('INSERT INTO mod_cluster_authority (entry_key, entry_json) VALUES (?, ?)');
    for (const [k, v] of Object.entries(authority.entries)) {
      stmt.run(k, JSON.stringify(v));
    }
  }

  protected persistAuthorityDocument(authority: AuthorityDocument | null): void {
    const tx = this.opts.db.transaction(() => {
      this.writeAuthorityEntriesInTx(authority);
    });
    tx();
  }

  protected persistAuthority(): void {
    this.persistAuthorityDocument(this.authority);
  }

  protected writeConfigReplicaInTx(configState: ConfigReplicaState): void {
    queueMicrotask(() => this.opts.onChanged?.());
    this.opts.db.exec('DELETE FROM mod_cluster_config_replica');
    const stmt = this.opts.db.query('INSERT INTO mod_cluster_config_replica (path, entry_json) VALUES (?, ?)');
    for (const [path, entry] of Object.entries(configState.entries)) {
      stmt.run(path, JSON.stringify(entry));
    }
  }

  protected persistConfigReplica(): void {
    const configState = this.configState;
    const tx = this.opts.db.transaction(() => {
      this.writeConfigReplicaInTx(configState);
    });
    tx();
  }

  protected writeHeldEditsInTx(heldEdits: ReadonlyMap<string, HeldConfigEdit>): void {
    this.opts.db.exec('DELETE FROM mod_cluster_config_held');
    const stmt = this.opts.db.query('INSERT INTO mod_cluster_config_held (path, edit_json) VALUES (?, ?)');
    for (const [path, edit] of heldEdits.entries()) {
      stmt.run(path, JSON.stringify(edit));
    }
  }

  protected persistHeldEdits(): void {
    const heldEdits = this.heldEdits;
    const tx = this.opts.db.transaction(() => {
      this.writeHeldEditsInTx(heldEdits);
    });
    tx();
  }

  /**
   * Atomically persist staged vault material and/or SQLite tables BEFORE mutating in-memory state.
   * If SQLite fails after the vault secret has been updated, restores the prior vault secret best-effort
   * and rethrows so callers leave in-memory state unmutated.
   */
  protected persistStagedState(input: {
    readonly material?: PersistedGroupMaterial | null | undefined;
    readonly writeVault?: boolean | undefined;
    readonly authority?: AuthorityDocument | null | undefined;
    readonly authorityCompactionHorizonMs?: number | null | undefined;
    readonly revokedObservedAtMs?: ReadonlyMap<string, number> | null | undefined;
    readonly configState?: ConfigReplicaState | undefined;
    readonly heldEdits?: ReadonlyMap<string, HeldConfigEdit> | undefined;
    readonly clearFencingTokens?: boolean | undefined;
    readonly initialFencingTokens?: Readonly<Record<string, number>> | undefined;
    readonly synced?: boolean | null | undefined;
  }): void {
    const previousMaterial = this.material;
    const shouldWriteVault = Boolean(input.writeVault) && input.material !== undefined;
    let vaultWritten = false;
    try {
      if (shouldWriteVault) {
        if (input.material === null) {
          this.secretStore.delete(CLUSTER_GROUP_MATERIAL_SECRET_KEY);
        } else {
          this.secretStore.set(
            CLUSTER_GROUP_MATERIAL_SECRET_KEY,
            JSON.stringify(input.material),
            'daemon-needed',
          );
        }
        vaultWritten = true;
      }
      const tx = this.opts.db.transaction(() => {
        if (input.material !== undefined) {
          this.writeMaterialMetaInTx(input.material);
        }
        if (input.authority !== undefined) {
          this.writeAuthorityEntriesInTx(input.authority);
        }
        if (input.authorityCompactionHorizonMs !== undefined) {
          this.writeMeta(
            'authority_compaction_horizon_ms',
            input.authorityCompactionHorizonMs === null || input.authorityCompactionHorizonMs <= 0
              ? null
              : String(input.authorityCompactionHorizonMs),
          );
        }
        if (input.revokedObservedAtMs !== undefined) {
          if (input.revokedObservedAtMs === null || input.revokedObservedAtMs.size === 0) {
            this.writeMeta('authority_revoked_observed_ms', null);
          } else {
            const obj: Record<string, number> = {};
            for (const [k, v] of input.revokedObservedAtMs.entries()) {
              obj[k] = v;
            }
            this.writeMeta('authority_revoked_observed_ms', JSON.stringify(obj));
          }
        }
        if (input.configState !== undefined) {
          this.writeConfigReplicaInTx(input.configState);
        }
        if (input.heldEdits !== undefined) {
          this.writeHeldEditsInTx(input.heldEdits);
        }
        if (input.clearFencingTokens) {
          this.opts.db.exec('DELETE FROM mod_cluster_fencing_tokens');
        }
        if (input.initialFencingTokens) {
          const stmt = this.opts.db.query(
            'INSERT INTO mod_cluster_fencing_tokens (surface_id, highest_token) VALUES (?, ?) ON CONFLICT(surface_id) DO UPDATE SET highest_token = MAX(mod_cluster_fencing_tokens.highest_token, excluded.highest_token)',
          );
          for (const [surfaceId, token] of Object.entries(input.initialFencingTokens)) {
            if (Number.isSafeInteger(token) && token >= 1 && token <= MAX_FENCING_TOKEN) {
              stmt.run(surfaceId, token);
            }
          }
        }
        if (input.synced !== undefined) {
          this.writeMeta('synced', input.synced === null ? null : input.synced ? 'true' : 'false');
        }
        this.time.stamp();
      });
      tx();
    } catch (err) {
      if (vaultWritten) {
        try {
          if (previousMaterial) {
            this.secretStore.set(
              CLUSTER_GROUP_MATERIAL_SECRET_KEY,
              JSON.stringify(previousMaterial),
              'daemon-needed',
            );
          } else {
            this.secretStore.delete(CLUSTER_GROUP_MATERIAL_SECRET_KEY);
          }
        } catch {
          // Best-effort rollback of vault secret; rethrow original persistence failure.
        }
      }
      throw err;
    }
  }

  protected broadcastLocalMemberVersionUpdate(): void {
    if (
      this.disposed ||
      this.isGroupTransitionInFlight() ||
      !this.transport ||
      !this.material ||
      !this.authority ||
      this.isMemberRevoked(this.nodeId)
    ) {
      return;
    }
    const localEntry = this.findActiveMemberEntry(this.nodeId);
    if (!localEntry) return;
    const delta = buildSignedAuthorityDelta({
      groupId: this.material.groupId,
      senderNodeId: this.nodeId,
      senderIdentityPrivatePem: this.material.nodeKeys.identityPrivatePem,
      entries: [localEntry],
      issuedAt: this.clock.now(),
      ...(this.authorityCompactionHorizonMs > 0
        ? { compactionHorizonMs: this.authorityCompactionHorizonMs }
        : {}),
    });
    this.broadcastSignedAuthorityDelta(delta);
  }

  /**
   * Re-issue the local node's authoritative active `member` slot when the running software version
   * (`this.version`) differs from the persisted attested slot version (e.g. rolling upgrade restart)
   * or the slot still shows the node's id or a former name of the computer as its name,
   * persisting atomically and broadcasting a self-signed authority update to peers.
   */
  protected syncLocalMemberVersionIfNeeded(): void {
    if (
      this.disposed ||
      this.isGroupTransitionInFlight() ||
      !this.material ||
      !this.authority ||
      this.isMemberRevoked(this.nodeId) ||
      !isValidSemverVersion(this.version)
    ) {
      return;
    }
    const localEntry = this.findActiveMemberEntry(this.nodeId);
    if (!localEntry) return;
    if (
      !sameEd25519PublicKey(localEntry.state.identityPublicPem, this.material.nodeKeys.identityPublicPem) ||
      !sameX25519PublicKey(localEntry.state.agreementPublicPem, this.material.nodeKeys.agreementPublicPem)
    ) {
      return;
    }
    const attestedVersion =
      typeof localEntry.state.version === 'string' && isValidSemverVersion(localEntry.state.version)
        ? localEntry.state.version
        : null;
    const isVersionCurrent = attestedVersion !== null && compareVersions(this.version, attestedVersion) <= 0;
    const hostName = typeof localEntry.state.hostName === 'string' ? localEntry.state.hostName : this.formerLabel ?? this.label;
    const label = this.ownNameIn(localEntry, hostName);
    if (isVersionCurrent && label === localEntry.state.label && hostName === this.label) {
      return;
    }
    if (localEntry.revision >= Number.MAX_SAFE_INTEGER) {
      return;
    }
    const nowMs = this.clock.now();
    const nextAuthority = issueAuthorityEntry(this.authority, {
      kind: 'member',
      id: localEntry.id,
      origin: this.nodeId,
      state: {
        ...localEntry.state,
        nodeId: this.nodeId,
        label,
        hostName: this.label,
        version: isVersionCurrent ? attestedVersion : this.version,
        identityPublicPem: this.material.nodeKeys.identityPublicPem,
        agreementPublicPem: this.material.nodeKeys.agreementPublicPem,
        updatedAt: nowMs,
      },
    });
    const updatedEntry = nextAuthority.entries[authorityEntryKey('member', localEntry.id)];
    if (!isValidAuthorityEntry(updatedEntry)) {
      return;
    }
    this.persistStagedState({ authority: nextAuthority });
    this.authority = nextAuthority;
    if (this.transport) {
      this.pendingLocalVersionBroadcast = false;
      this.broadcastLocalMemberVersionUpdate();
    } else {
      this.pendingLocalVersionBroadcast = true;
    }
  }

  /**
   * What this machine stands in the group as, apart from a name the person has given it. That changes with the name of the
   * computer, and when another machine has the name already; one that was typed in as it was let in stays.
   */
  private ownNameIn({ state: { label } }: AuthorityEntry, hostName: string): string {
    if (typeof label !== 'string' || !label.trim() || label === this.nodeId || (hostName !== this.label && isCalledAfter(hostName, label))) {
      return ownNameBeside(this.label, this.namesOfOthers(this.nodeId));
    }
    return this.givenName(this.nodeId) ? label : this.name;
  }

  /** What this machine is called: in its group, or after its computer while it is in none. */
  get name(): string {
    return this.nameAmong(this.isMemberRevoked(this.nodeId) ? [] : this.listMembers());
  }

  private nameAmong(members: readonly ClusterMemberView[]): string {
    return members.find(({ nodeId, revoked }) => nodeId === this.nodeId && !revoked)?.label ?? this.label;
  }

  /** What a machine that is let in is called: as before, if it was in the group and that name is free. */
  protected nameOnLettingIn(nodeId: string, hostName: string): string {
    const others = this.namesOfOthers(nodeId);
    const former = this.authority && this.listMembersFrom(this.authority).find((member) => member.nodeId === nodeId);
    return former && former.hostName === hostName && !others.some((name) => isSameName(name, former.label))
      ? former.label
      : ownNameBeside(hostName, others);
  }

  /** What the other machines that are in the group are called now, and what they were called before the person named them. */
  protected namesOfOthers(nodeId: string): string[] {
    const stored = this.authority ? this.listMembersFrom(this.authority) : [];
    return [...this.listMembers(), ...stored].filter((other) => !other.revoked && other.nodeId !== nodeId).map(({ label }) => label);
  }

  /** The name the person has given a machine, on any machine of the group. */
  givenName(nodeId: string): GivenName | undefined {
    const path = machineNamePath(nodeId);
    const setting = this.heldEdits.get(path) ?? this.configState.entries[path];
    if (!setting || setting.deleted || typeof setting.value !== 'string' || !setting.value.trim()) return undefined;
    return { name: setting.value, givenAt: 'queuedAt' in setting ? setting.queuedAt : setting.updatedAt };
  }

  protected initElection(): void {
    if (this.isGroupTransitionInFlight()) {
      return;
    }
    let previouslyHeld: ClusterRoleName[] = [];
    if (this.election) {
      const previous = this.election;
      previouslyHeld = CLUSTER_ROLE_NAMES.filter((r) =>
        previous.holdsSurface(surfaceIdFor(clusterRoleSurface(r))),
      );
      this.detachCurrentElection?.();
      this.detachCurrentElection = null;
      this.election = null;
      this.pendingElectionStart = null;
      void this.trackElectionStop(previous.stop());
    } else {
      this.pendingElectionStart = null;
    }
    for (const role of previouslyHeld) {
      this.roles.announce(role, false);
    }
    if (this.disposed || !this.material) {
      this.roles.bind(null);
      return;
    }
    if (this.isGroupTransitionInFlight() || this.election) {
      return;
    }
    const activeKey = this.keyring.getCurrentKey();
    if (!activeKey || activeKey.revoked || this.isMemberRevoked(this.nodeId)) {
      this.releaseEvictedRoles();
      return;
    }
    const owningGroupId = this.material.groupId;
    let detached = false;
    const localMemberEntry = this.findActiveMemberEntry(this.nodeId);
    const attestedLocalVersion =
      localMemberEntry &&
      typeof localMemberEntry.state.version === 'string' &&
      isValidSemverVersion(localMemberEntry.state.version)
        ? localMemberEntry.state.version
        : null;
    const effectiveLocalVersion =
      attestedLocalVersion !== null && compareVersions(this.version, attestedLocalVersion) > 0
        ? attestedLocalVersion
        : this.version;
    const node = new ElectionNode({
      nodeId: this.nodeId,
      version: effectiveLocalVersion,
      clock: this.clock,
      initialFencingTokens: this.loadPersistedFencingTokens(),
      onFencingTokenAdvance: (surfaceId, token) => {
        if (!detached && !this.disposed && this.material?.groupId === owningGroupId) {
          this.persistFencingToken(surfaceId, token);
        }
      },
      resolvePeerVersion: (peerNodeId, reportedVersion) => {
        if (detached || this.disposed || this.material?.groupId !== owningGroupId || !this.authority) {
          return null;
        }
        const peerEntry = this.findActiveMemberEntry(peerNodeId);
        if (!peerEntry) return null;
        const attested =
          typeof peerEntry.state.version === 'string' && isValidSemverVersion(peerEntry.state.version)
            ? peerEntry.state.version
            : null;
        if (attested !== null) {
          return compareVersions(reportedVersion, attested) > 0 ? attested : reportedVersion;
        }
        return compareVersions(reportedVersion, effectiveLocalVersion) > 0
          ? effectiveLocalVersion
          : reportedVersion;
      },
      send: (msg) => {
        if (detached || this.material?.groupId !== owningGroupId) return;
        const each = this.leadRules?.tells(msg);
        if (!each) this.broadcastEnvelope('election', msg);
        else for (const [peerId, told] of each) if (told) this.broadcastEnvelope('election', told, peerId);
      },
      mayLead: (surfaceId, isLeft) => {
        const rules = this.rulesOf(surfaceId);
        return this.leadRules?.mayLead(surfaceId) !== false && rules?.isReady() !== false && (isLeft || rules?.isFree() !== false);
      },
      mayHandOn: (surfaceId, peerId) => !this.rulesOf(surfaceId) && this.leadRules?.mayHandOn(surfaceId, peerId) !== false,
      holdingsFor: (surfaceId) => this.leadRules?.holdingsFor(surfaceId),
      claimOf: (surfaceId, nodeId) => this.rulesOf(surfaceId)?.claimOf(nodeId) ?? 0,
      mayTakeOver: (surfaceId) => this.rulesOf(surfaceId)?.isReady() !== false,
      isAble: (surfaceId) => this.rulesOf(surfaceId)?.isAble() !== false,
    });
    for (const role of CLUSTER_ROLE_NAMES) {
      node.registerGate(
        clusterRoleGate(
          role,
          () => {
            if (detached || this.material?.groupId !== owningGroupId) return;
            this.roles.announce(role, true);
          },
          () => {
            if (detached || this.material?.groupId !== owningGroupId) return;
            this.roles.announce(role, false);
          },
        ),
      );
    }
    for (const gate of this.extraGates) {
      node.registerGate(gate);
    }
    this.election = node;
    this.detachCurrentElection = () => {
      detached = true;
    };
    this.roles.bind({
      enabled: true,
      holdsRole: (role) => node.holdsSurface(surfaceIdFor(clusterRoleSurface(role))),
      roleHolder: (role) => node.holderOf(surfaceIdFor(clusterRoleSurface(role))),
    });
    if (this.activeElectionStop === null) {
      node.start();
      return;
    }
    const deferredStart = (async (): Promise<void> => {
      while (this.activeElectionStop) {
        await this.activeElectionStop;
      }
      if (
        !detached &&
        !this.disposed &&
        !this.isGroupTransitionInFlight() &&
        this.election === node &&
        this.material?.groupId === owningGroupId
      ) {
        try {
          node.start();
        } catch {
          // Isolate transport/startup errors during deferred election start so no unhandled rejection escapes.
        }
      }
    })().finally(() => {
      if (this.pendingElectionStart === deferredStart) {
        this.pendingElectionStart = null;
      }
    });
    this.pendingElectionStart = deferredStart;
  }

  private rulesOf(surfaceId: string): GateRules | undefined {
    return this.extraGates.find(({ surface }) => surfaceIdFor(surface) === surfaceId)?.rules;
  }

  /** Seals a text so that only that machine of the group can read it. `about` is what it is, and has to be the same when it is opened. */
  sealFor(nodeId: string, text: string, about: string): WrappedKeyEnvelope {
    const member = this.listActiveAgreementMembers().find((one) => one.nodeId === nodeId);
    if (!member) throw new Error('That machine is not in the group');
    return sealForMember(member.agreementPublicPem, text, ROW_SEAL_CONTEXT, about);
  }

  /** Opens what another machine sealed for this one. Fails when it was sealed for another one or for something else. */
  openSealed(sealed: unknown, about: string): string {
    if (!this.material || !isWrappedKeyEnvelope(sealed)) throw new Error('This was not sealed for this machine');
    return openSealedEnvelope(this.material.nodeKeys.agreementPrivatePem, sealed, ROW_SEAL_CONTEXT, about).toString('utf8');
  }

  registerGate(gate: ClusterConsumerGate): string {
    if (this.disposed) {
      throw new Error(SWITCHED_OFF);
    }
    const surfaceId = surfaceIdFor(gate.surface);
    for (const role of CLUSTER_ROLE_NAMES) {
      if (surfaceIdFor(clusterRoleSurface(role)) === surfaceId) {
        throw new Error(`Duplicate cluster gate registered for surface "${surfaceLabel(gate.surface)}"`);
      }
    }
    if (this.extraGates.some((existing) => surfaceIdFor(existing.surface) === surfaceId)) {
      throw new Error(`Duplicate cluster gate registered for surface "${surfaceLabel(gate.surface)}"`);
    }
    if (this.election) {
      const registeredId = this.election.registerGate(gate);
      this.extraGates.push(gate);
      return registeredId;
    }
    this.extraGates.push(gate);
    return surfaceId;
  }

  detachTransport(): void {
    const transport = this.transport;
    const unsubscribe = this.unsubscribeTransport;
    const unsubscribeAuth = this.unsubscribePeerAuth;
    const unsubscribeDisconnect = this.unsubscribePeerDisconnect;
    this.transport = null;
    this.unsubscribeTransport = null;
    this.unsubscribePeerAuth = null;
    this.unsubscribePeerDisconnect = null;
    this.pendingPeerChallenges.clear();
    this.pendingOutboundClientChallenges.clear();
    this.pendingConfigSnapshotPeers.clear();
    this.snapshotsOut.forget();
    this.fencingSyncEligiblePeers.clear();
    try {
      transport?.setInboundAuthenticator?.(null);
      transport?.setOutboundAuthenticator?.(null);
      transport?.setCanAuthenticateOutboundPeer?.(null);
    } catch {
      // isolate transport teardown errors
    }
    try {
      unsubscribe?.();
    } catch {
      // isolate transport unsubscribe errors
    }
    try {
      unsubscribeAuth?.();
    } catch {
      // isolate auth listener unsubscribe errors
    }
    try {
      unsubscribeDisconnect?.();
    } catch {
      // isolate disconnect listener unsubscribe errors
    }
  }

  attachTransport(transport: ClusterTransport): void {
    if (this.disposed) {
      throw new Error(SWITCHED_OFF);
    }
    this.detachTransport();
    this.transport = transport;
    transport.setInboundAuthenticator?.((attempt) => this.verifyInboundPeerAuth(attempt));
    transport.setOutboundAuthenticator?.((attempt) => this.verifyOutboundPeerAuth(attempt));
    transport.setCanAuthenticateOutboundPeer?.((peerId) =>
      Boolean(
        !this.disposed &&
          this.material &&
          this.authority &&
          !this.isMemberRevoked(this.nodeId) &&
          this.findActiveMemberEntry(peerId),
      ),
    );
    this.unsubscribePeerAuth =
      transport.onPeerAuthenticated?.((peerId) => {
        this.handlePeerAuthenticated(peerId);
      }) ?? null;
    this.unsubscribePeerDisconnect =
      transport.onPeerDisconnected?.((peerId) => {
        this.pendingPeerChallenges.delete(peerId);
        this.pendingOutboundClientChallenges.delete(peerId);
        this.pendingConfigSnapshotPeers.delete(peerId);
        this.snapshotsOut.forget(peerId);
        this.fencingSyncEligiblePeers.delete(peerId);
        for (const fn of [...this.peerDisconnectListeners]) {
          try {
            fn(peerId);
          } catch {
            // isolate peer disconnect listener errors
          }
        }
      }) ?? null;
    this.unsubscribeTransport = transport.onMessage((fromPeerId, raw) => {
      this.handleIncomingRaw(fromPeerId, raw);
    });
    if (this.material && !this.isMemberRevoked(this.nodeId)) {
      this.sendPendingPeerAuths();
      this.transport.send('*', JSON.stringify({ kind: 'mesh.hello' }));
      if (this.pendingLocalVersionBroadcast) {
        this.pendingLocalVersionBroadcast = false;
        this.broadcastLocalMemberVersionUpdate();
      }
    }
  }

  protected hasConsistentJoinVerifier(): boolean {
    if (!this.material || typeof this.material.joinVerifier !== 'string' || this.material.joinVerifier.length === 0) {
      return false;
    }
    return fingerprintJoinKey(this.material.joinVerifier) === this.material.joinKeyFingerprint;
  }

  protected sendMeshAuthToPeer(peerId: string, challenge: string): void {
    if (
      !this.transport ||
      !this.material ||
      this.isGroupTransitionInFlight() ||
      this.isMemberRevoked(this.nodeId) ||
      typeof peerId !== 'string' ||
      peerId.length === 0 ||
      peerId === '*' ||
      peerId === this.nodeId
    ) {
      return;
    }
    if (this.transport.isOutboundPeerAuthenticated?.(peerId)) {
      this.pendingPeerChallenges.delete(peerId);
      this.pendingOutboundClientChallenges.delete(peerId);
      return;
    }
    const now = this.clock.elapsed();
    let peerMap = this.pendingOutboundClientChallenges.get(peerId);
    if (peerMap) {
      for (const [srvChallenge, entry] of [...peerMap.entries()]) {
        if (now - entry.createdAt > MAX_DATAGRAM_SKEW_MS) {
          peerMap.delete(srvChallenge);
        }
      }
      if (peerMap.size === 0) {
        this.pendingOutboundClientChallenges.delete(peerId);
        peerMap = undefined;
      }
    }
    const existing = peerMap?.get(challenge);
    let clientChallenge: string;
    if (existing) {
      // Reuse the active clientChallenge for an identical in-flight server challenge so duplicate
      // mesh.challenge frames or concurrent sendPendingPeerAuths() never invalidate an in-flight handshake.
      clientChallenge = existing.clientChallenge;
    } else {
      clientChallenge = randomBytes(16).toString('base64url');
      if (!peerMap) {
        if (this.pendingOutboundClientChallenges.size >= 128) {
          const oldestPeer = this.pendingOutboundClientChallenges.keys().next().value;
          if (oldestPeer !== undefined) this.pendingOutboundClientChallenges.delete(oldestPeer);
        }
        peerMap = new Map();
        this.pendingOutboundClientChallenges.set(peerId, peerMap);
      }
      while (peerMap.size >= MAX_OUTBOUND_CHALLENGES_PER_PEER) {
        const oldestChallenge = peerMap.keys().next().value;
        if (oldestChallenge === undefined) break;
        peerMap.delete(oldestChallenge);
      }
      peerMap.set(challenge, { clientChallenge, createdAt: now });
    }
    const unsigned = {
      kind: 'mesh.auth',
      groupId: this.material.groupId,
      nodeId: this.nodeId,
      targetNodeId: peerId,
      challenge,
      clientChallenge,
      ...(challenge.startsWith(ASKS_THE_TIME) ? this.toldTime() : { ts: this.clock.now() }),
    };
    const signature = signWithIdentity(this.material.nodeKeys.identityPrivatePem, canonicalJson(unsigned));
    const frame = JSON.stringify({ ...unsigned, signature });
    if (this.transport.sendHandshakeFrame) {
      this.transport.sendHandshakeFrame(peerId, frame);
    } else {
      this.transport.send(peerId, frame);
    }
  }

  protected sendPendingPeerAuths(): void {
    if (
      !this.transport ||
      !this.material ||
      !this.authority ||
      this.isGroupTransitionInFlight() ||
      this.isMemberRevoked(this.nodeId)
    ) {
      return;
    }
    for (const [peerId, challenge] of [...this.pendingPeerChallenges.entries()]) {
      if (this.transport.isOutboundPeerAuthenticated?.(peerId)) {
        this.pendingPeerChallenges.delete(peerId);
        this.pendingOutboundClientChallenges.delete(peerId);
        continue;
      }
      if (this.transport.isOutboundPeer && !this.transport.isOutboundPeer(peerId)) {
        this.pendingPeerChallenges.delete(peerId);
        this.pendingOutboundClientChallenges.delete(peerId);
        continue;
      }
      if (!this.findActiveMemberEntry(peerId)) {
        continue;
      }
      this.sendMeshAuthToPeer(peerId, challenge);
    }
  }

  protected broadcastEnvelope<T>(kind: string, payload: T, targetPeer: string | '*' = '*'): WireClusterEnvelope | null {
    if (!this.transport || !this.material || this.isMemberRevoked(this.nodeId)) {
      return null;
    }
    if (
      typeof kind !== 'string' ||
      kind.trim().length === 0 ||
      kind !== kind.trim() ||
      kind.length > MAX_ENVELOPE_KIND_LENGTH ||
      RESERVED_MESH_CONTROL_KINDS.has(kind)
    ) {
      throw new Error(`Envelope kind "${String(kind)}" is invalid or reserved for cluster transport control frames`);
    }
    const currentKey = this.keyring.getCurrentKey();
    if (!currentKey || currentKey.revoked) return null;
    const env = this.keyring.seal({
      groupId: this.material.groupId,
      senderId: this.nodeId,
      kind,
      payload,
      nowMs: this.clock.now(),
    });
    this.transport.send(targetPeer, JSON.stringify(env));
    return env;
  }

  /** Encrypt, authenticate, and send a cluster application envelope over the active mesh transport. */
  sendEnvelope<T>(kind: string, payload: T, targetPeer: string | '*' = '*'): WireClusterEnvelope {
    if (this.disposed) throw new Error(SWITCHED_OFF);
    if (this.isGroupTransitionInFlight()) throw new Error('Cluster group transition is in flight');
    if (!this.material) throw new Error('Node is not in a cluster group');
    if (!this.transport) throw new Error('No cluster mesh transport attached');
    if (
      typeof kind !== 'string' ||
      kind.trim().length === 0 ||
      kind !== kind.trim() ||
      kind.length > MAX_ENVELOPE_KIND_LENGTH ||
      RESERVED_MESH_CONTROL_KINDS.has(kind)
    ) {
      throw new Error(`Envelope kind "${String(kind)}" is invalid or reserved for cluster transport control frames`);
    }
    const env = this.broadcastEnvelope(kind, payload, targetPeer);
    if (!env) throw new Error('ClusterKeyring has no active symmetric group key');
    return env;
  }

  /** Returns true when a mesh transport is currently attached to this runtime. */
  hasTransport(): boolean {
    return this.transport !== null;
  }

  /** The bytes that still wait to go out to a machine; undefined when it is not connected. */
  waitingBytes(targetPeer: string | '*'): number | undefined {
    return this.transport?.waitingBytes ? this.transport.waitingBytes(targetPeer) : 0;
  }

  /** Subscribe to verified & decrypted inbound cluster envelopes. */
  onEnvelope(handler: (env: ClusterEnvelope) => void): () => void {
    this.envelopeListeners.add(handler);
    return () => {
      this.envelopeListeners.delete(handler);
    };
  }

  /** Subscribe to authenticated mesh peer disconnect events. */
  onPeerDisconnected(handler: (peerId: string) => void): () => void {
    this.peerDisconnectListeners.add(handler);
    return () => {
      this.peerDisconnectListeners.delete(handler);
    };
  }

  getTelemetry(): ClusterRuntimeTelemetry {
    return {
      acceptedFrames: this.acceptedFrames,
      rejectedFrames: this.rejectedFrames,
      lastRejectionReason: this.lastRejectionReason,
    };
  }

  getAuthorityHead(): AuthorityHead | null {
    return this.authority ? authorityHead(this.authority) : null;
  }

  protected stageSymmetricKeyRotation(params: {
    readonly baseAuthority: AuthorityDocument;
    readonly baseMaterial: PersistedGroupMaterial;
    readonly baseKeyring: ClusterKeyring;
    readonly revokePrevious: boolean;
    readonly nowMs: number;
  }): {
    readonly nextGen: number;
    readonly nextKeyBase64Url: string;
    readonly nextKeyring: ClusterKeyring;
    readonly nextMaterial: PersistedGroupMaterial;
    readonly nextAuthority: AuthorityDocument;
    readonly nextCompactionHorizonMs: number;
    readonly nextRevokedObservedAtMs: Map<string, number>;
    readonly delta: SignedAuthorityDelta;
  } {
    let maxAuthorityEpochGen = 0;
    for (const entry of Object.values(params.baseAuthority.entries)) {
      if (entry.kind !== 'key-epoch') continue;
      const entryGen = parseCanonicalKeyEpochId(entry.id);
      if (entryGen !== null && entryGen > maxAuthorityEpochGen) {
        maxAuthorityEpochGen = entryGen;
      }
    }
    const maxKnownGen = Math.max(params.baseKeyring.getCurrentGeneration(), maxAuthorityEpochGen);
    if (!Number.isSafeInteger(maxKnownGen) || maxKnownGen < 0 || maxKnownGen >= Number.MAX_SAFE_INTEGER) {
      throw new Error('Exhausted safe key-epoch generation space');
    }
    const nextGen = maxKnownGen + 1;
    const nextKeyBase64Url = generateSymmetricGroupKey();

    const compacted = this.compactAuthorityForWrite(params.baseAuthority, params.nowMs);
    let nextAuthority: AuthorityDocument = compacted.doc;
    const nextCompactionHorizonMs = compacted.nextCompactionHorizonMs;
    const nextRevokedObservedAtMs = compacted.nextRevokedObservedAtMs;

    // Deterministically tombstone any coexisting non-winning active duplicate `member` slots
    // (using `selectAuthoritativeMemberSlot`) BEFORE sealing and broadcasting the new `key-epoch`
    // so peers converge in one rotation with zero ping-pong storm.
    const activeMemberSlotsByLogical = new Map<string, AuthorityEntry[]>();
    for (const entry of Object.values(nextAuthority.entries)) {
      if (entry.kind !== 'member') continue;
      if (isEffectivelyRevoked(nextAuthority, 'member', entry.id)) continue;
      const logicalId = logicalMemberNodeId(entry);
      const list = activeMemberSlotsByLogical.get(logicalId) ?? [];
      list.push(entry);
      activeMemberSlotsByLogical.set(logicalId, list);
    }
    for (const [logicalId, slots] of activeMemberSlotsByLogical.entries()) {
      if (slots.length <= 1) continue;
      const winner = selectAuthoritativeMemberSlot(nextAuthority, logicalId);
      if (!winner) continue;
      for (const slot of slots) {
        if (slot.id === winner.id) continue;
        nextAuthority = revokeAuthorityEntry(nextAuthority, {
          kind: 'member',
          id: slot.id,
          origin: this.nodeId,
          reason: 'superseded-by-conflict',
          at: params.nowMs,
        });
      }
    }

    if (params.revokePrevious) {
      for (const entry of Object.values(nextAuthority.entries)) {
        if (entry.kind !== 'key-epoch' || entry.revoked) continue;
        const entryGen = parseCanonicalKeyEpochId(entry.id);
        if (entryGen !== null && entryGen < nextGen) {
          nextAuthority = revokeAuthorityEntry(nextAuthority, {
            kind: 'key-epoch',
            id: entry.id,
            origin: this.nodeId,
            reason: 'key-epoch-revoked',
            at: params.nowMs,
          });
        }
      }
    }
    const activeMembers = this.listActiveAgreementMembersFrom(nextAuthority);
    const recipientNodeIds = activeMembers.map((m) => m.nodeId).sort();
    const recipientAgreementKeyDigests = buildRecipientAgreementKeyDigests(activeMembers);
    const knownRevokedMembersDigest = computeRevokedMembersDigest(this.listRevokedMemberSlotIds(nextAuthority));
    const recipientAudienceDigest = computeActiveAudienceDigest(activeMembers);
    const compactEpochState: Record<string, unknown> = {
      gen: nextGen,
      createdAt: params.nowMs,
      keyCommitment: keyCommitment(params.baseMaterial.groupId, nextGen, nextKeyBase64Url),
      knownRevokedMembersDigest,
      recipientAudienceDigest,
    };
    const fullEpochState: Record<string, unknown> = {
      ...compactEpochState,
      recipientNodeIds,
      recipientAgreementKeyDigests,
    };
    const epochState =
      Buffer.byteLength(JSON.stringify(fullEpochState), 'utf8') <= MAX_AUTHORITY_ENTRY_STATE_BYTES - 1024
        ? fullEpochState
        : compactEpochState;
    nextAuthority = issueAuthorityEntry(nextAuthority, {
      kind: 'key-epoch',
      id: String(nextGen),
      origin: this.nodeId,
      state: epochState,
    });
    const issuedEpochEntry = nextAuthority.entries[authorityEntryKey('key-epoch', String(nextGen))];
    if (!isValidAuthorityEntry(issuedEpochEntry)) {
      throw new Error(`Constructed key-epoch authority entry "${nextGen}" failed validation`);
    }

    const joinVerifierConsistent =
      typeof params.baseMaterial.joinVerifier === 'string' &&
      params.baseMaterial.joinVerifier.length > 0 &&
      fingerprintJoinKey(params.baseMaterial.joinVerifier) === params.baseMaterial.joinKeyFingerprint;

    const delta = buildSignedAuthorityDelta({
      groupId: params.baseMaterial.groupId,
      senderNodeId: this.nodeId,
      senderIdentityPrivatePem: params.baseMaterial.nodeKeys.identityPrivatePem,
      entries: Object.values(nextAuthority.entries),
      currentKeyEpoch: {
        gen: nextGen,
        keyBase64Url: nextKeyBase64Url,
        ...(joinVerifierConsistent ? { joinVerifier: params.baseMaterial.joinVerifier } : {}),
      },
      activeMembers,
      issuedAt: params.nowMs,
      ...(nextCompactionHorizonMs > 0 ? { compactionHorizonMs: nextCompactionHorizonMs } : {}),
    });

    const nextKeyring = params.baseKeyring.clone();
    nextKeyring.installKey(nextGen, nextKeyBase64Url, params.nowMs, { revokePrevious: params.revokePrevious });
    const nextMaterial: PersistedGroupMaterial = {
      ...params.baseMaterial,
      keyEpochs: nextKeyring.listKeys(),
    };

    return {
      nextGen,
      nextKeyBase64Url,
      nextKeyring,
      nextMaterial,
      nextAuthority,
      nextCompactionHorizonMs,
      nextRevokedObservedAtMs,
      delta,
    };
  }

  isAuthorityRevoked(kind: AuthorityKind, id: string): boolean {
    if (!this.authority) return false;
    return isEffectivelyRevoked(this.authority, kind, id);
  }

  getAuthorityDocument(): AuthorityDocument | null {
    return this.authority;
  }

  /**
   * Apply a local config change. Fail-closed on path policy and raw-secret privacy.
   * If not yet synced with the group, holds the edit in `mod_cluster_config_held` until sync finishes.
   * `changedAt` says when it was changed, if that isn't now: what another machine has changed since then stays.
   */
  setReplicatedConfig(path: string, value: unknown, deleted = false, changedAt?: number): ConfigReplicaEntry | HeldConfigEdit {
    if (this.disposed) {
      throw new Error(SWITCHED_OFF);
    }
    if (this.isGroupTransitionInFlight()) {
      throw new Error('Cluster group transition is in flight');
    }
    if (this.isMemberRevoked(this.nodeId)) {
      throw new Error('Local node has been revoked from the cluster group');
    }
    const classification = classifyConfigPath(path);
    if (!classification.replicate) {
      throw new Error(classification.reason);
    }
    if (deleted && value !== undefined) {
      throw new Error('Deleted config replica entry must not carry a value');
    }
    if (!deleted) {
      assertNoRawSecretInReplica(path, value);
    }
    const at = changedAt ?? this.clock.now();
    if (!this.synced) {
      const held: HeldConfigEdit = { path, deleted, ...(deleted ? {} : { value }), queuedAt: at };
      const stagedHeld = new Map(this.heldEdits);
      stagedHeld.set(path, held);
      this.persistStagedState({ heldEdits: stagedHeld });
      this.heldEdits = stagedHeld;
      return held;
    }
    const existing = this.configState.entries[path];
    if (changedAt !== undefined && existing && existing.updatedAt > changedAt) return existing;
    let nextRevision: number;
    if (existing && existing.revision >= Number.MAX_SAFE_INTEGER) {
      if (!deleted) {
        throw new Error(`Config replica revision space exhausted for "${path}"`);
      }
      nextRevision = Number.MAX_SAFE_INTEGER;
    } else {
      nextRevision = (existing?.revision ?? 0) + 1;
    }
    const next: ConfigReplicaEntry = {
      path,
      revision: nextRevision,
      origin: this.nodeId,
      deleted,
      ...(deleted ? {} : { value }),
      updatedAt: Math.max(at, (existing?.updatedAt ?? -Infinity) + 1),
    };
    const nextConfigState: ConfigReplicaState = { entries: { ...this.configState.entries, [path]: next } };
    this.persistStagedState({ configState: nextConfigState });
    this.configState = nextConfigState;
    this.tellOfConfig({ entries: { [path]: next } });
    return next;
  }

  private tellOfConfig(changed: ConfigReplicaState, targetPeer: string | '*' = '*'): void {
    if (!this.transport || !this.material) return;
    if (Buffer.byteLength(JSON.stringify(changed), 'utf8') > MAX_ENVELOPE_BYTES) {
      this.sendConfigSnapshot(targetPeer);
      return;
    }
    try {
      this.broadcastEnvelope('config.delta', changed, targetPeer);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (!message.includes('exceeds maximum size')) throw err;
      this.sendConfigSnapshot(targetPeer);
    }
  }

  /** What one machine has told goes on to the others, as they may not be linked with that one. */
  protected passOnConfig(paths: readonly string[], from: string): void {
    if (paths.length === 0) return;
    const entries = Object.fromEntries(paths.map((path) => [path, this.configState.entries[path]!]));
    for (const nodeId of this.linkedMachines()) {
      if (nodeId === from) continue;
      try {
        this.tellOfConfig({ entries }, nodeId);
      } catch {
        // The link was lost. It gets everything when it is back.
      }
    }
  }

  private sendConfigSnapshotChunk(chunk: ConfigSnapshotChunk, targetPeer: string | '*'): boolean {
    return this.broadcastEnvelope('config.snapshot.chunk', chunk, targetPeer) !== null;
  }

  /**
   * Send a full chunked SHA-256 config snapshot to peers. A long one goes to each of them at its own speed, and after
   * the one that is on its way there already. Returns how many chunks it has, or 0 when it goes to none of them now.
   */
  sendConfigSnapshot(targetPeer: string | '*' = '*', epoch?: number): number {
    if (this.disposed) {
      throw new Error(SWITCHED_OFF);
    }
    if (this.isGroupTransitionInFlight()) {
      throw new Error('Cluster group transition is in flight');
    }
    if (this.isMemberRevoked(this.nodeId)) {
      throw new Error('Local node has been revoked from the cluster group');
    }
    if (!this.material || !this.transport) return 0;
    const currentKey = this.keyring.getCurrentKey();
    if (!currentKey || currentKey.revoked) return 0;
    const machines = targetPeer === '*' ? this.linkedMachines() : [targetPeer];
    if (machines.length > 0 && machines.every((nodeId) => this.snapshotsOut.goBehind(nodeId))) return 0;
    const snapshot = cutConfigSnapshot({
      transferId: `snap_${randomUUID().slice(0, 10)}`,
      senderId: this.nodeId,
      snapshot: this.configState,
      epoch: epoch ?? Math.max(1, this.keyring.getCurrentGeneration()),
    });
    let sent = 0;
    if (snapshot.totalChunks > SNAPSHOT_FIRST_CHUNKS) {
      for (const nodeId of machines) {
        if (this.snapshotsOut.goBehind(nodeId)) continue;
        this.snapshotsOut.begin(nodeId, snapshot);
        sent = snapshot.totalChunks;
      }
    } else {
      // It has all that is in one still on its way.
      this.snapshotsOut.forget(targetPeer === '*' ? undefined : targetPeer);
      for (let index = 0; index < snapshot.totalChunks; index += 1) {
        if (this.sendConfigSnapshotChunk(snapshot.chunk(index), targetPeer)) sent += 1;
      }
    }
    if (sent > 0 && targetPeer !== '*') {
      if (!this.pendingConfigSnapshotPeers.has(targetPeer) && this.pendingConfigSnapshotPeers.size >= 512) {
        const oldest = this.pendingConfigSnapshotPeers.keys().next().value;
        if (oldest !== undefined) this.pendingConfigSnapshotPeers.delete(oldest);
      }
      this.pendingConfigSnapshotPeers.set(targetPeer, currentKey.gen);
    }
    return sent;
  }

  private linkedMachines(): readonly string[] {
    const linked = this.transport?.connectedPeerIds?.() ?? this.listActiveAgreementMembers().map((member) => member.nodeId);
    return linked.filter((nodeId) => nodeId !== this.nodeId && this.findActiveMemberEntry(nodeId) !== null);
  }

  /** The group has another key. What is on its way under the one before may be refused, so it begins again. */
  protected resendConfigSnapshots(alsoTo: Iterable<string> = []): void {
    for (const nodeId of new Set([...this.snapshotsOut.machines, ...alsoTo])) {
      this.snapshotsOut.forget(nodeId);
      if (this.findActiveMemberEntry(nodeId)) this.sendConfigSnapshot(nodeId);
    }
  }

  getConfigReplica(): ConfigReplicaState {
    return this.configState;
  }

  /** The highest number under which a machine of the group has led a surface, as far as is known here. */
  leadNumber(surfaceId: string): number {
    return this.collectCurrentFencingTokens()[surfaceId] ?? 0;
  }

  /** Whether this machine is in a group now. */
  isInGroup(): boolean {
    return !this.disposed && this.material !== null && !this.isMemberRevoked(this.nodeId);
  }

  /** The machine that has the surface, as far as this one hears of it. */
  leadOf(surfaceId: string): string | undefined {
    return this.election?.holderOf(surfaceId) ?? undefined;
  }

  /** The same, or the machine that is to have it while nobody has. */
  leadOrNextOf(surfaceId: string): string | undefined {
    return this.election?.holderOrNextOf(surfaceId) ?? undefined;
  }

  giveUpLead(surfaceId: string): void {
    this.election?.giveUp(surfaceId);
  }

  lookAgainAtLead(surfaceId: string): void {
    this.election?.lookAgain(surfaceId);
  }

  announceLead(surfaceId: string): void {
    this.election?.announceAgain(surfaceId);
  }

  /** Says at once, for a machine that is linked just now, what this one leads and what it doesn't. */
  announceLeads(): void {
    this.election?.announceEach();
  }

  /** Notify cluster election & timers that the host woke from sleep/suspend. */
  onWakeFromSuspend(gapMs: number): void {
    if (this.disposed) return;
    this.election?.onWakeFromSuspend(gapMs);
  }

  async waitUntilSettled(): Promise<void> {
    for (;;) {
      while (this.activeElectionStop) {
        await this.activeElectionStop;
      }
      const pendingStart = this.pendingElectionStart;
      if (pendingStart) {
        await pendingStart;
      }
      const election = this.election;
      if (election) {
        await election.waitUntilSettled();
      }
      if (
        this.activeElectionStop === null &&
        this.pendingElectionStart === null &&
        this.election === election
      ) {
        return;
      }
    }
  }

  getStatus(): ClusterGroupStatus {
    const members = this.listMembers();
    const roleMap: Record<ClusterRoleName, { readonly held: boolean; readonly holder: string | null }> = {
      payments: { held: this.roles.holds('payments'), holder: this.roles.holder('payments') },
      checkin: { held: this.roles.holds('checkin'), holder: this.roles.holder('checkin') },
      occasions: { held: this.roles.holds('occasions'), holder: this.roles.holder('occasions') },
      automation: { held: this.roles.holds('automation'), holder: this.roles.holder('automation') },
    };
    const isRemoved = this.material !== null && this.isMemberRevoked(this.nodeId);
    return {
      inGroup: this.material !== null && !isRemoved,
      ...(isRemoved ? { removedFrom: this.material?.groupName } : {}),
      nodeId: this.nodeId,
      label: this.nameAmong(isRemoved ? [] : members),
      version: this.version,
      groupId: this.material?.groupId ?? null,
      groupName: this.material?.groupName ?? null,
      keyGeneration: this.keyring.getCurrentGeneration(),
      authorityDigest: this.authority ? authorityDigest(this.authority) : null,
      members,
      replicatedConfigCount: Object.keys(this.configState.entries).length,
      heldConfigEditCount: this.heldEdits.size,
      synced: this.synced,
      elections: this.election?.snapshot() ?? [],
      roles: roleMap,
    };
  }

  protected memberEntriesForNode(nodeId: string): AuthorityEntry[] {
    if (!this.authority) return [];
    return authorityMemberEntriesForNode(this.authority, nodeId);
  }

  /** What proves to others that a machine is no longer in the group, the newest first. */
  tombstonesOf(nodeId: string): readonly AuthorityEntry[] {
    return this.memberEntriesForNode(nodeId)
      .filter(({ revoked }) => revoked !== undefined)
      .sort((a, b) => (b.revoked?.at ?? 0) - (a.revoked?.at ?? 0));
  }

  protected findActiveMemberEntry(nodeId: string): AuthorityEntry | null {
    if (!this.authority) return null;
    return selectAuthoritativeMemberSlot(this.authority, nodeId);
  }

  /**
   * True if `nodeId` has a revoked member entry and NO active (non-revoked) entry
   * (and for the local node, true whenever no active slot matches BOTH local public keys).
   */
  isMemberRevoked(nodeId: string): boolean {
    if (!this.authority) return false;
    if (nodeId === this.nodeId) {
      if (
        !this.material ||
        typeof this.material.nodeKeys?.identityPublicPem !== 'string' ||
        this.material.nodeKeys.identityPublicPem.length === 0 ||
        typeof this.material.nodeKeys?.agreementPublicPem !== 'string' ||
        this.material.nodeKeys.agreementPublicPem.length === 0
      ) {
        return true;
      }
      return !isLogicalMemberActive(this.authority, this.nodeId, {
        identityPublicPem: this.material.nodeKeys.identityPublicPem,
        agreementPublicPem: this.material.nodeKeys.agreementPublicPem,
      });
    }
    return isLogicalMemberRevoked(this.authority, nodeId);
  }

  protected listRevokedMemberSlotIds(doc: AuthorityDocument): string[] {
    const out: string[] = [];
    for (const entry of Object.values(doc.entries)) {
      if (entry.kind !== 'member') continue;
      if (isEffectivelyRevoked(doc, 'member', entry.id)) {
        out.push(entry.id);
      }
    }
    return out.sort();
  }

  protected listMembersFrom(doc: AuthorityDocument): ClusterMemberView[] {
    const logicalIds = new Set<string>();
    const fallbackRevoked = new Map<string, AuthorityEntry>();
    for (const entry of Object.values(doc.entries)) {
      if (entry.kind !== 'member') continue;
      const logicalNodeId = logicalMemberNodeId(entry);
      logicalIds.add(logicalNodeId);
      const prev = fallbackRevoked.get(logicalNodeId);
      if (!prev || compareMemberSlotPriority(doc, entry, prev) < 0) {
        fallbackRevoked.set(logicalNodeId, entry);
      }
    }
    const out: ClusterMemberView[] = [];
    for (const logicalNodeId of logicalIds) {
      const entry = selectAuthoritativeMemberSlot(doc, logicalNodeId) ?? fallbackRevoked.get(logicalNodeId);
      if (!entry) continue;
      out.push({
        nodeId: logicalNodeId,
        label: typeof entry.state.label === 'string' ? entry.state.label : logicalNodeId,
        hostName: hostNameIn(entry.state) ?? logicalNodeId,
        version: typeof entry.state.version === 'string' ? entry.state.version : '0.0.0',
        identityPublicPem: typeof entry.state.identityPublicPem === 'string' ? entry.state.identityPublicPem : '',
        agreementPublicPem: typeof entry.state.agreementPublicPem === 'string' ? entry.state.agreementPublicPem : '',
        revoked: isEffectivelyRevoked(doc, 'member', entry.id),
        ...(entry.revoked?.removedUnder ? { removedUnder: entry.revoked.removedUnder } : {}),
      });
    }
    return out.sort((a, b) => compareCodeUnits(a.nodeId, b.nodeId));
  }

  listMembers(): ClusterMemberView[] {
    if (!this.authority) return [];
    return withOwnNames(this.listMembersFrom(this.authority), (nodeId) => this.givenName(nodeId));
  }

  protected listActiveAgreementMembersFrom(doc: AuthorityDocument): Array<{ readonly nodeId: string; readonly agreementPublicPem: string }> {
    return this.listMembersFrom(doc)
      .filter((m) => !m.revoked && isValidX25519PublicPem(m.agreementPublicPem))
      .map((m) => ({ nodeId: m.nodeId, agreementPublicPem: m.agreementPublicPem }));
  }

  protected listActiveAgreementMembers(): Array<{ readonly nodeId: string; readonly agreementPublicPem: string }> {
    if (!this.authority) return [];
    return this.listActiveAgreementMembersFrom(this.authority);
  }

  protected broadcastSignedAuthorityDelta(delta: SignedAuthorityDelta, targetPeer: string | '*' = '*'): void {
    if (!this.transport || !this.material || this.isGroupTransitionInFlight()) return;
    // Send as identity-class Ed25519-signed frame so returning/rekeying peers can verify without holding the new symmetric key
    const singleFrame = JSON.stringify({ kind: 'authority.signed', delta });
    if (Buffer.byteLength(singleFrame, 'utf8') <= MAX_WIRE_FRAME_BYTES) {
      this.transport.send(targetPeer, singleFrame);
      return;
    }
    // Chunk oversized signed authority deltas into Ed25519-authenticated frames so evictions and key rotations
    // NEVER silently drop past MAX_WIRE_FRAME_BYTES (128 KiB).
    const serializedDelta = Buffer.from(JSON.stringify(delta), 'utf8');
    const chunkSize = MAX_AUTHORITY_CHUNK_PAYLOAD_BYTES;
    const total = Math.max(1, Math.ceil(serializedDelta.length / chunkSize));
    if (serializedDelta.length > MAX_AUTHORITY_REASSEMBLED_BYTES || total > MAX_AUTHORITY_CHUNKS_PER_TRANSFER) {
      throw new Error(
        `Signed authority delta exceeds maximum chunked transfer size (${serializedDelta.length} > ${MAX_AUTHORITY_REASSEMBLED_BYTES} bytes)`,
      );
    }
    const sha256 = createHash('sha256').update(serializedDelta).digest('base64url');
    const transferId = `auth_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const chunkIssuedAt =
      typeof delta.issuedAt === 'number' && Number.isSafeInteger(delta.issuedAt) && delta.issuedAt >= 0
        ? delta.issuedAt
        : this.clock.now();
    for (let index = 0; index < total; index += 1) {
      const slice = serializedDelta.subarray(index * chunkSize, (index + 1) * chunkSize);
      const unsignedChunk = {
        kind: 'authority.signed.chunk' as const,
        transferId,
        groupId: this.material.groupId,
        senderNodeId: this.nodeId,
        index,
        total,
        sha256,
        issuedAt: chunkIssuedAt,
        dataBase64Url: slice.toString('base64url'),
      };
      const signature = signWithIdentity(
        this.material.nodeKeys.identityPrivatePem,
        canonicalJson(unsignedChunk),
      );
      this.transport.send(targetPeer, JSON.stringify({ ...unsignedChunk, signature }));
    }
  }

  dispose(): Promise<void> {
    if (this.disposePromise) return this.disposePromise;
    this.disposed = true;
    for (const end of this.timeEnds) end();
    this.groupSessionEpoch += 1;
    this.pendingLeavePromise = null;
    try {
      this.transport?.setInboundAuthenticator?.(null);
      this.transport?.setOutboundAuthenticator?.(null);
      this.transport?.setCanAuthenticateOutboundPeer?.(null);
    } catch {
      // isolate transport teardown errors so election stop always runs
    }
    const unsubscribe = this.unsubscribeTransport;
    this.unsubscribeTransport = null;
    try {
      unsubscribe?.();
    } catch {
      // isolate transport unsubscribe errors so election stop always runs
    }
    const unsubscribeAuth = this.unsubscribePeerAuth;
    this.unsubscribePeerAuth = null;
    try {
      unsubscribeAuth?.();
    } catch {
      // isolate auth listener unsubscribe errors so election stop always runs
    }
    const unsubscribeDisconnect = this.unsubscribePeerDisconnect;
    this.unsubscribePeerDisconnect = null;
    try {
      unsubscribeDisconnect?.();
    } catch {
      // isolate disconnect listener unsubscribe errors so election stop always runs
    }
    this.pendingPeerChallenges.clear();
    this.pendingOutboundClientChallenges.clear();
    this.pendingConfigSnapshotPeers.clear();
    this.snapshotsOut.forget();
    this.fencingSyncEligiblePeers.clear();
    this.admissionFailures.clear();
    this.admissionInFlight.clear();
    this.globalAdmissionFailures = [];
    this.globalAdmissionInFlight = 0;
    this.envelopeListeners.clear();
    this.peerDisconnectListeners.clear();
    const currentElection = this.election;
    const currentDetach = this.detachCurrentElection;
    this.election = null;
    this.detachCurrentElection = null;
    this.pendingElectionStart = null;
    if (currentElection) {
      void this.trackElectionStop(currentElection.stop());
    }
    const run = async (): Promise<void> => {
      try {
        while (this.activeElectionStop) {
          await this.activeElectionStop;
        }
      } finally {
        currentDetach?.();
        this.roles.bind(null);
        this.detachTransport();
        this.snapshotTransfers = new ConfigSnapshotTransfers(() => this.clock.elapsed());
      }
    };
    this.disposePromise = run();
    return this.disposePromise;
  }
}
