import {
  autonomyLevelToPermissionMode,
  type AutonomyLevel,
  type DriverId,
  type PermissionMode,
} from '@goodvibes/contracts';
import {
  MESH_EXECUTION_CHUNK_KIND,
  MeshFrameChunkAssembler,
  sendMeshExecutionFrame,
  type MeshEnvelopeSenderPort,
  type SessionDeltaFrame,
} from './job-lease.ts';
import { validateMeshNodeId } from './mesh-framing.ts';

/**
 * Fenced Session Replication & Monotonic Security Context Merge.
 *
 * SECURITY INVARIANTS:
 * - Replicated session snapshots on non-owner nodes are strictly READ-ONLY until a fenced
 *   ownership transfer with a strictly higher `fencingEpoch` promotes the new owner.
 * - Security taint (`exposure` + `taintLedger`) is merged strictly MONOTONICALLY via set union
 *   and boolean OR on `incomplete` overflow markers — replication or failover can NEVER wash
 *   away untrusted-content exposure or taint!
 * - Effective permission mode is ALWAYS the strictest intersection of:
 *     `intersectPermissionCeiling(workerMode, jobCeiling)`
 *   clamped further by BOTH origin and worker `ManagedPolicy` ceilings!
 */

export const SESSION_PERMISSION_MODE_RANK: Readonly<Record<PermissionMode, number>> = Object.freeze({
  plan: 0,
  ask: 1,
  'jev-decides': 2,
  'just-vibes': 3,
  yolo: 4,
});

export const SESSION_AUTONOMY_LEVEL_RANK: Readonly<Record<AutonomyLevel, number>> = Object.freeze({
  off: 0,
  low: 1,
  medium: 2,
  high: 3,
  max: 4,
  yolo: 5,
});

function maxAutonomyForMode(mode: PermissionMode): AutonomyLevel {
  switch (mode) {
    case 'plan':
      return 'off';
    case 'ask':
      return 'low';
    case 'jev-decides':
      return 'high';
    case 'just-vibes':
      return 'max';
    case 'yolo':
      return 'yolo';
    default:
      return 'off';
  }
}

/**
 * Structurally compatible with `@goodvibes/policy`'s `ManagedPolicyLimits` / `ManagedPolicy`.
 */
export interface ClusterManagedPolicyLimits {
  readonly maxAutonomyLevel?: AutonomyLevel | undefined;
  readonly maxPermissionMode?: PermissionMode | undefined;
  readonly allowedDrivers?: readonly DriverId[] | undefined;
  readonly allowRemoteAccess?: boolean | undefined;
  readonly allowLocalBrowser?: boolean | undefined;
  readonly allowThirdPartyPlugins?: boolean | undefined;
  readonly requireOsContainment?: boolean | undefined;
}

export interface ClusterManagedPolicy {
  readonly schemaVersion: 1;
  readonly organization: string;
  readonly supportUrl?: string | undefined;
  readonly limits?: ClusterManagedPolicyLimits | undefined;
  readonly lockedSettings?: Readonly<Record<string, unknown>> | undefined;
}

/**
 * Compute the strictest (most restrictive) permission mode between `workerMode` and `jobCeiling`.
 * Fails closed to `'plan'` if either mode is unrecognized.
 */
export function intersectPermissionCeiling(
  workerMode: PermissionMode,
  jobCeiling: PermissionMode,
): PermissionMode {
  if (!Object.hasOwn(SESSION_PERMISSION_MODE_RANK, workerMode)) return 'plan';
  if (!Object.hasOwn(SESSION_PERMISSION_MODE_RANK, jobCeiling)) return 'plan';
  return SESSION_PERMISSION_MODE_RANK[workerMode] <= SESSION_PERMISSION_MODE_RANK[jobCeiling]
    ? workerMode
    : jobCeiling;
}

function intersectAutonomyLevel(a: AutonomyLevel, b: AutonomyLevel): AutonomyLevel {
  if (!Object.hasOwn(SESSION_AUTONOMY_LEVEL_RANK, a)) return 'off';
  if (!Object.hasOwn(SESSION_AUTONOMY_LEVEL_RANK, b)) return 'off';
  return SESSION_AUTONOMY_LEVEL_RANK[a] <= SESSION_AUTONOMY_LEVEL_RANK[b] ? a : b;
}

function extractStrictPermissionCeilingFromPolicy(
  policy: ClusterManagedPolicy | null | undefined,
): PermissionMode | undefined {
  const limits = policy?.limits;
  if (!limits) return undefined;
  let ceiling: PermissionMode | undefined;
  if (limits.maxPermissionMode !== undefined) {
    ceiling = Object.hasOwn(SESSION_PERMISSION_MODE_RANK, limits.maxPermissionMode)
      ? limits.maxPermissionMode
      : 'plan';
  }
  if (limits.maxAutonomyLevel !== undefined) {
    const mapped: PermissionMode = Object.hasOwn(SESSION_AUTONOMY_LEVEL_RANK, limits.maxAutonomyLevel)
      ? autonomyLevelToPermissionMode(limits.maxAutonomyLevel)
      : 'plan';
    ceiling = ceiling === undefined ? mapped : intersectPermissionCeiling(ceiling, mapped);
  }
  return ceiling;
}

function extractStrictAutonomyCeilingFromPolicy(
  policy: ClusterManagedPolicy | null | undefined,
): AutonomyLevel | undefined {
  const limits = policy?.limits;
  if (!limits) return undefined;
  let ceiling: AutonomyLevel | undefined;
  if (limits.maxAutonomyLevel !== undefined) {
    ceiling = Object.hasOwn(SESSION_AUTONOMY_LEVEL_RANK, limits.maxAutonomyLevel)
      ? limits.maxAutonomyLevel
      : 'off';
  }
  if (limits.maxPermissionMode !== undefined) {
    const mapped: AutonomyLevel = Object.hasOwn(SESSION_PERMISSION_MODE_RANK, limits.maxPermissionMode)
      ? maxAutonomyForMode(limits.maxPermissionMode)
      : 'off';
    ceiling = ceiling === undefined ? mapped : intersectAutonomyLevel(ceiling, mapped);
  }
  return ceiling;
}

/**
 * Compute the dual-node `ManagedPolicy` ceiling intersection between the origin node and
 * worker node. Every restriction is strictly monotonic (most restrictive wins).
 */
export function intersectManagedPolicies(
  originPolicy: ClusterManagedPolicy | null | undefined,
  workerPolicy: ClusterManagedPolicy | null | undefined,
): ClusterManagedPolicyLimits {
  const originMode = extractStrictPermissionCeilingFromPolicy(originPolicy);
  const workerMode = extractStrictPermissionCeilingFromPolicy(workerPolicy);
  const maxPermissionMode =
    originMode !== undefined && workerMode !== undefined
      ? intersectPermissionCeiling(originMode, workerMode)
      : (originMode ?? workerMode);

  const originAuto = extractStrictAutonomyCeilingFromPolicy(originPolicy);
  const workerAuto = extractStrictAutonomyCeilingFromPolicy(workerPolicy);
  const maxAutonomyLevel =
    originAuto !== undefined && workerAuto !== undefined
      ? intersectAutonomyLevel(originAuto, workerAuto)
      : (originAuto ?? workerAuto);

  const originDrivers = originPolicy?.limits?.allowedDrivers;
  const workerDrivers = workerPolicy?.limits?.allowedDrivers;
  let allowedDrivers: readonly DriverId[] | undefined;
  if (originDrivers !== undefined && workerDrivers !== undefined) {
    const workerSet = new Set(workerDrivers);
    allowedDrivers = [...new Set(originDrivers.filter((d) => workerSet.has(d)))];
  } else if (originDrivers !== undefined) {
    allowedDrivers = [...new Set(originDrivers)];
  } else if (workerDrivers !== undefined) {
    allowedDrivers = [...new Set(workerDrivers)];
  }

  const intersectAllowBool = (a?: boolean, b?: boolean): boolean | undefined => {
    if (a === false || b === false) return false;
    if (a === true && b === true) return true;
    return a ?? b;
  };

  const allowRemoteAccess = intersectAllowBool(
    originPolicy?.limits?.allowRemoteAccess,
    workerPolicy?.limits?.allowRemoteAccess,
  );
  const allowLocalBrowser = intersectAllowBool(
    originPolicy?.limits?.allowLocalBrowser,
    workerPolicy?.limits?.allowLocalBrowser,
  );
  const allowThirdPartyPlugins = intersectAllowBool(
    originPolicy?.limits?.allowThirdPartyPlugins,
    workerPolicy?.limits?.allowThirdPartyPlugins,
  );
  const requireOsContainment =
    originPolicy?.limits?.requireOsContainment === true || workerPolicy?.limits?.requireOsContainment === true
      ? true
      : (originPolicy?.limits?.requireOsContainment ?? workerPolicy?.limits?.requireOsContainment);

  return {
    ...(maxPermissionMode !== undefined ? { maxPermissionMode } : {}),
    ...(maxAutonomyLevel !== undefined ? { maxAutonomyLevel } : {}),
    ...(allowedDrivers !== undefined ? { allowedDrivers } : {}),
    ...(allowRemoteAccess !== undefined ? { allowRemoteAccess } : {}),
    ...(allowLocalBrowser !== undefined ? { allowLocalBrowser } : {}),
    ...(allowThirdPartyPlugins !== undefined ? { allowThirdPartyPlugins } : {}),
    ...(requireOsContainment !== undefined ? { requireOsContainment } : {}),
  };
}

/**
 * Compute the final effective permission mode for a replicated or transferred session by
 * intersecting `(workerMode, jobCeiling)` and clamping against BOTH origin and worker
 * `ManagedPolicy` ceilings.
 */
export function computeEffectiveSessionPermissionMode(input: {
  readonly workerMode: PermissionMode;
  readonly jobCeiling: PermissionMode;
  readonly originPolicy?: ClusterManagedPolicy | null | undefined;
  readonly workerPolicy?: ClusterManagedPolicy | null | undefined;
}): {
  readonly effectiveMode: PermissionMode;
  readonly effectivePolicyLimits: ClusterManagedPolicyLimits;
} {
  let effectiveMode = intersectPermissionCeiling(input.workerMode, input.jobCeiling);
  const effectivePolicyLimits = intersectManagedPolicies(input.originPolicy, input.workerPolicy);
  if (effectivePolicyLimits.maxPermissionMode !== undefined) {
    effectiveMode = intersectPermissionCeiling(effectiveMode, effectivePolicyLimits.maxPermissionMode);
  }
  if (effectivePolicyLimits.maxAutonomyLevel !== undefined) {
    const mapped = autonomyLevelToPermissionMode(effectivePolicyLimits.maxAutonomyLevel);
    effectiveMode = intersectPermissionCeiling(effectiveMode, mapped);
  }
  return { effectiveMode, effectivePolicyLimits };
}

// ---------------------------------------------------------------------------
// Monotonic Union of Exposure & Taint Ledger
// ---------------------------------------------------------------------------

export const MAX_REPLICATED_EXPOSURES = 16;
export const MAX_REPLICATED_TAINT_SOURCES = 64;
export const MAX_REPLICATED_TAINT_CHARS = 40_000;

export interface ReplicatedExposureEntry {
  readonly surface: string;
  readonly origin: string;
  readonly at: number;
}

export interface ReplicatedExposureState {
  readonly entries: readonly ReplicatedExposureEntry[];
  readonly incomplete: boolean;
}

export interface ReplicatedTaintSource {
  readonly id: string;
  readonly surface: string;
  readonly origin: string;
  readonly text: string;
  readonly recordedAt: number;
}

export interface ReplicatedTaintState {
  readonly sources: readonly ReplicatedTaintSource[];
  readonly incomplete: boolean;
}

export function emptyExposureState(): ReplicatedExposureState {
  return { entries: [], incomplete: false };
}

export function emptyTaintState(): ReplicatedTaintState {
  return { sources: [], incomplete: false };
}

/**
 * Strictly monotonic union of two untrusted-content exposure states.
 * Deduplicates by `(surface, origin)` preserving earliest `at`, sets `incomplete: true`
 * if either side was incomplete OR the union exceeds `MAX_REPLICATED_EXPOSURES`.
 */
export function mergeExposureMonotonic(
  a: ReplicatedExposureState,
  b: ReplicatedExposureState,
): ReplicatedExposureState {
  const byKey = new Map<string, ReplicatedExposureEntry>();
  let incomplete = a.incomplete || b.incomplete;

  const add = (entry: ReplicatedExposureEntry): void => {
    const surface = entry.surface.trim();
    const origin = entry.origin.trim();
    if (!surface || !origin) return;
    const key = `${surface}\0${origin}`;
    const existing = byKey.get(key);
    if (existing) {
      if (entry.at < existing.at) {
        byKey.set(key, { surface, origin, at: entry.at });
      }
      return;
    }
    if (byKey.size < MAX_REPLICATED_EXPOSURES) {
      byKey.set(key, { surface, origin, at: entry.at });
    } else {
      incomplete = true;
    }
  };

  for (const item of a.entries) add(item);
  for (const item of b.entries) add(item);

  return {
    entries: [...byKey.values()].sort((x, y) => x.at - y.at || x.surface.localeCompare(y.surface) || x.origin.localeCompare(y.origin)),
    incomplete,
  };
}

/**
 * Strictly monotonic union of two untrusted-content taint ledgers.
 * Preserves all retained excerpts up to `MAX_REPLICATED_TAINT_SOURCES` and fails closed
 * by setting `incomplete: true` whenever any source is truncated or evicted.
 */
export function mergeTaintLedgerMonotonic(
  a: ReplicatedTaintState,
  b: ReplicatedTaintState,
): ReplicatedTaintState {
  const byKey = new Map<string, ReplicatedTaintSource>();
  let incomplete = a.incomplete || b.incomplete;

  const add = (src: ReplicatedTaintSource): void => {
    const trimmed = src.text.trim();
    if (!trimmed) return;
    let text = trimmed;
    if (text.length > MAX_REPLICATED_TAINT_CHARS) {
      text = text.slice(0, MAX_REPLICATED_TAINT_CHARS);
      incomplete = true;
    }
    const dedupKey = src.id.trim() || `${src.surface}\0${src.origin}\0${text.slice(0, 128)}`;
    if (byKey.has(dedupKey)) return;
    byKey.set(dedupKey, {
      id: src.id,
      surface: src.surface,
      origin: src.origin,
      text,
      recordedAt: src.recordedAt,
    });
  };

  for (const item of a.sources) add(item);
  for (const item of b.sources) add(item);

  let ordered = [...byKey.values()].sort((x, y) => x.recordedAt - y.recordedAt || x.id.localeCompare(y.id));
  if (ordered.length > MAX_REPLICATED_TAINT_SOURCES) {
    ordered = ordered.slice(ordered.length - MAX_REPLICATED_TAINT_SOURCES);
    incomplete = true;
  }

  return {
    sources: ordered,
    incomplete,
  };
}

// ---------------------------------------------------------------------------
// SessionReplicationManager
// ---------------------------------------------------------------------------

export interface SessionReplicaEventSummary {
  readonly eventSeq: number;
  readonly kind: string;
  readonly summary: string;
  readonly at: number;
}

export interface SessionReplicaSnapshot {
  readonly sessionId: string;
  readonly ownerNodeId: string;
  readonly fencingEpoch: number;
  readonly seq: number;
  readonly readOnly: boolean;
  readonly workerMode: PermissionMode;
  readonly jobCeiling: PermissionMode;
  readonly effectiveMode: PermissionMode;
  readonly originPolicy?: ClusterManagedPolicy | undefined;
  readonly workerPolicy?: ClusterManagedPolicy | undefined;
  readonly effectivePolicyLimits: ClusterManagedPolicyLimits;
  readonly exposure: ReplicatedExposureState;
  readonly taintLedger: ReplicatedTaintState;
  readonly lastEventSeq: number;
  readonly events: readonly SessionReplicaEventSummary[];
  readonly updatedAt: number;
}

export interface SessionDeltaPayload {
  readonly workerMode: PermissionMode;
  readonly jobCeiling: PermissionMode;
  readonly originPolicy?: ClusterManagedPolicy | undefined;
  readonly workerPolicy?: ClusterManagedPolicy | undefined;
  readonly exposure: ReplicatedExposureState;
  readonly taintLedger: ReplicatedTaintState;
  readonly lastEventSeq: number;
  readonly events?: readonly SessionReplicaEventSummary[] | undefined;
}

export interface SessionReplicationManagerOptions {
  readonly localNodeId: string;
  readonly localManagedPolicy?: ClusterManagedPolicy | null | undefined;
  readonly nowFn?: (() => number) | undefined;
}

function isExposureState(value: unknown): value is ReplicatedExposureState {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const rec = value as Record<string, unknown>;
  if (typeof rec.incomplete !== 'boolean' || !Array.isArray(rec.entries)) return false;
  return rec.entries.every(
    (e) =>
      Boolean(e)
      && typeof e === 'object'
      && typeof (e as Record<string, unknown>).surface === 'string'
      && typeof (e as Record<string, unknown>).origin === 'string'
      && typeof (e as Record<string, unknown>).at === 'number',
  );
}

function isTaintState(value: unknown): value is ReplicatedTaintState {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const rec = value as Record<string, unknown>;
  if (typeof rec.incomplete !== 'boolean' || !Array.isArray(rec.sources)) return false;
  return rec.sources.every(
    (s) =>
      Boolean(s)
      && typeof s === 'object'
      && typeof (s as Record<string, unknown>).id === 'string'
      && typeof (s as Record<string, unknown>).surface === 'string'
      && typeof (s as Record<string, unknown>).origin === 'string'
      && typeof (s as Record<string, unknown>).text === 'string'
      && typeof (s as Record<string, unknown>).recordedAt === 'number',
  );
}

export class SessionReplicationManager {
  readonly localNodeId: string;
  private readonly localManagedPolicy: ClusterManagedPolicy | null | undefined;
  private readonly nowFn: () => number;
  private readonly snapshots = new Map<string, SessionReplicaSnapshot>();
  private readonly chunkAssembler: MeshFrameChunkAssembler;

  constructor(options: SessionReplicationManagerOptions) {
    this.localNodeId = validateMeshNodeId(options.localNodeId, 'SessionReplicationManager localNodeId');
    this.localManagedPolicy = options.localManagedPolicy;
    this.nowFn = options.nowFn ?? (() => Date.now());
    this.chunkAssembler = new MeshFrameChunkAssembler(this.nowFn);
  }

  getSnapshot(sessionId: string): SessionReplicaSnapshot | null {
    return this.snapshots.get(sessionId) ?? null;
  }

  listSnapshots(): SessionReplicaSnapshot[] {
    return [...this.snapshots.values()].sort((a, b) => a.sessionId.localeCompare(b.sessionId));
  }

  /**
   * Register or update a locally owned session snapshot on this node.
   */
  upsertOwnedSession(input: {
    readonly sessionId: string;
    readonly fencingEpoch: number;
    readonly workerMode: PermissionMode;
    readonly jobCeiling: PermissionMode;
    readonly originPolicy?: ClusterManagedPolicy | null | undefined;
    readonly workerPolicy?: ClusterManagedPolicy | null | undefined;
    readonly exposure?: ReplicatedExposureState | undefined;
    readonly taintLedger?: ReplicatedTaintState | undefined;
    readonly lastEventSeq?: number | undefined;
    readonly events?: readonly SessionReplicaEventSummary[] | undefined;
  }): SessionReplicaSnapshot {
    const sessionId = input.sessionId.trim();
    if (!sessionId) throw new Error('Session snapshot sessionId cannot be empty');
    if (!Number.isSafeInteger(input.fencingEpoch) || input.fencingEpoch < 1) {
      throw new Error(`Invalid session fencingEpoch: ${String(input.fencingEpoch)}`);
    }
    const existing = this.snapshots.get(sessionId);
    if (existing && input.fencingEpoch < existing.fencingEpoch) {
      throw new Error(
        `Stale fencingEpoch ${input.fencingEpoch} refused for session "${sessionId}" (current=${existing.fencingEpoch})`,
      );
    }
    if (existing && existing.readOnly && input.fencingEpoch === existing.fencingEpoch) {
      throw new Error(
        `Session "${sessionId}" is a read-only replica owned by "${existing.ownerNodeId}"; perform a fenced ownership transfer with epoch > ${existing.fencingEpoch}`,
      );
    }

    const originPolicy = input.originPolicy ?? existing?.originPolicy ?? this.localManagedPolicy ?? undefined;
    const workerPolicy = input.workerPolicy ?? existing?.workerPolicy ?? this.localManagedPolicy ?? undefined;
    const { effectiveMode, effectivePolicyLimits } = computeEffectiveSessionPermissionMode({
      workerMode: input.workerMode,
      jobCeiling: input.jobCeiling,
      originPolicy,
      workerPolicy,
    });

    const exposure = mergeExposureMonotonic(
      existing?.exposure ?? emptyExposureState(),
      input.exposure ?? emptyExposureState(),
    );
    const taintLedger = mergeTaintLedgerMonotonic(
      existing?.taintLedger ?? emptyTaintState(),
      input.taintLedger ?? emptyTaintState(),
    );
    const mergedEvents = this.mergeEvents(existing?.events ?? [], input.events ?? []);
    const seq = existing && existing.fencingEpoch === input.fencingEpoch ? existing.seq + 1 : 1;

    const snapshot: SessionReplicaSnapshot = {
      sessionId,
      ownerNodeId: this.localNodeId,
      fencingEpoch: input.fencingEpoch,
      seq,
      readOnly: false,
      workerMode: input.workerMode,
      jobCeiling: input.jobCeiling,
      effectiveMode,
      ...(originPolicy !== undefined ? { originPolicy } : {}),
      ...(workerPolicy !== undefined ? { workerPolicy } : {}),
      effectivePolicyLimits,
      exposure,
      taintLedger,
      lastEventSeq: Math.max(existing?.lastEventSeq ?? 0, input.lastEventSeq ?? 0),
      events: mergedEvents,
      updatedAt: this.nowFn(),
    };
    this.snapshots.set(sessionId, snapshot);
    return snapshot;
  }

  /**
   * Fail-closed guard: throws if the local node does not hold writable fenced ownership.
   */
  assertWritable(sessionId: string): SessionReplicaSnapshot {
    const snap = this.snapshots.get(sessionId);
    if (!snap) {
      throw new Error(`Session "${sessionId}" not found in replication manager`);
    }
    if (snap.readOnly || snap.ownerNodeId !== this.localNodeId) {
      throw new Error(
        `Session "${sessionId}" is a read-only replica owned by "${snap.ownerNodeId}" (epoch ${snap.fencingEpoch}); mutations require fenced ownership transfer`,
      );
    }
    return snap;
  }

  /**
   * Build an outbound `session.delta` mesh frame for a session owned by this node.
   */
  exportDeltaFrame(sessionId: string): SessionDeltaFrame {
    const snap = this.assertWritable(sessionId);
    const payload: SessionDeltaPayload = {
      workerMode: snap.workerMode,
      jobCeiling: snap.jobCeiling,
      ...(snap.originPolicy !== undefined ? { originPolicy: snap.originPolicy } : {}),
      ...(snap.workerPolicy !== undefined ? { workerPolicy: snap.workerPolicy } : {}),
      exposure: snap.exposure,
      taintLedger: snap.taintLedger,
      lastEventSeq: snap.lastEventSeq,
      events: snap.events,
    };
    return {
      kind: 'session.delta',
      sessionId: snap.sessionId,
      ownerNodeId: snap.ownerNodeId,
      fencingEpoch: snap.fencingEpoch,
      seq: snap.seq,
      payload: { ...payload },
      sentAt: this.nowFn(),
    };
  }

  publishDelta(
    group: Pick<MeshEnvelopeSenderPort, 'nodeId' | 'sendEnvelope'>,
    sessionId: string,
    targetPeer: string | '*' = '*',
  ): { readonly chunked: boolean; readonly envelopesSent: number } {
    const frame = this.exportDeltaFrame(sessionId);
    return sendMeshExecutionFrame(group, frame, targetPeer);
  }

  /**
   * Ingest an inbound `session.delta` frame, maintaining a strictly READ-ONLY replica on
   * non-owner nodes and monotonically merging exposure + taint + dual-node policy ceilings.
   */
  ingestSessionDelta(
    authenticatedSenderId: string,
    frame: SessionDeltaFrame,
  ): { readonly accepted: boolean; readonly reason?: string | undefined; readonly snapshot?: SessionReplicaSnapshot | undefined } {
    if (!frame || typeof frame !== 'object' || Array.isArray(frame)) {
      return { accepted: false, reason: 'Malformed session.delta frame' };
    }
    if (typeof frame.sessionId !== 'string' || !frame.sessionId.trim()) {
      return { accepted: false, reason: 'Invalid sessionId in session.delta frame' };
    }
    if (frame.ownerNodeId !== authenticatedSenderId) {
      return {
        accepted: false,
        reason: `Session delta owner mismatch ("${frame.ownerNodeId}" !== "${authenticatedSenderId}")`,
      };
    }
    if (!Number.isSafeInteger(frame.fencingEpoch) || frame.fencingEpoch < 1) {
      return { accepted: false, reason: `Invalid fencingEpoch ${String(frame.fencingEpoch)}` };
    }
    if (!Number.isSafeInteger(frame.seq) || frame.seq < 1) {
      return { accepted: false, reason: `Invalid delta seq ${String(frame.seq)}` };
    }

    const existing = this.snapshots.get(frame.sessionId);
    if (existing) {
      if (frame.fencingEpoch < existing.fencingEpoch) {
        return {
          accepted: false,
          reason: `Stale session fencingEpoch ${frame.fencingEpoch} rejected (current=${existing.fencingEpoch})`,
        };
      }
      if (frame.fencingEpoch === existing.fencingEpoch && frame.seq <= existing.seq) {
        return {
          accepted: false,
          reason: `Duplicate or out-of-order session delta seq ${frame.seq} (current=${existing.seq})`,
        };
      }
    }

    const rawPayload = frame.payload;
    if (!rawPayload || typeof rawPayload !== 'object' || Array.isArray(rawPayload)) {
      return { accepted: false, reason: 'Malformed payload in session.delta frame' };
    }
    const workerMode = rawPayload.workerMode as PermissionMode;
    const jobCeiling = rawPayload.jobCeiling as PermissionMode;
    if (!Object.hasOwn(SESSION_PERMISSION_MODE_RANK, workerMode) || !Object.hasOwn(SESSION_PERMISSION_MODE_RANK, jobCeiling)) {
      return { accepted: false, reason: 'Invalid workerMode or jobCeiling in session.delta payload' };
    }
    if (!isExposureState(rawPayload.exposure) || !isTaintState(rawPayload.taintLedger)) {
      return { accepted: false, reason: 'Malformed exposure or taintLedger in session.delta payload' };
    }

    const originPolicy = (rawPayload.originPolicy as ClusterManagedPolicy | undefined) ?? existing?.originPolicy;
    // Clamp against BOTH the origin policy AND this local node's managed policy!
    const workerPolicy = (rawPayload.workerPolicy as ClusterManagedPolicy | undefined) ?? this.localManagedPolicy ?? existing?.workerPolicy;
    const { effectiveMode, effectivePolicyLimits } = computeEffectiveSessionPermissionMode({
      workerMode,
      jobCeiling,
      originPolicy,
      workerPolicy: this.localManagedPolicy
        ? {
            schemaVersion: 1,
            organization: this.localManagedPolicy.organization,
            limits: intersectManagedPolicies(workerPolicy, this.localManagedPolicy),
          }
        : workerPolicy,
    });

    const mergedExposure = mergeExposureMonotonic(
      existing?.exposure ?? emptyExposureState(),
      rawPayload.exposure,
    );
    const mergedTaint = mergeTaintLedgerMonotonic(
      existing?.taintLedger ?? emptyTaintState(),
      rawPayload.taintLedger,
    );
    const incomingEvents = Array.isArray(rawPayload.events)
      ? (rawPayload.events as SessionReplicaEventSummary[])
      : [];
    const lastEventSeq = typeof rawPayload.lastEventSeq === 'number' && Number.isFinite(rawPayload.lastEventSeq)
      ? Math.max(existing?.lastEventSeq ?? 0, rawPayload.lastEventSeq)
      : (existing?.lastEventSeq ?? 0);

    const snapshot: SessionReplicaSnapshot = {
      sessionId: frame.sessionId,
      ownerNodeId: frame.ownerNodeId,
      fencingEpoch: frame.fencingEpoch,
      seq: frame.seq,
      readOnly: frame.ownerNodeId !== this.localNodeId,
      workerMode,
      jobCeiling,
      effectiveMode,
      ...(originPolicy !== undefined ? { originPolicy } : {}),
      ...(workerPolicy !== undefined ? { workerPolicy } : {}),
      effectivePolicyLimits,
      exposure: mergedExposure,
      taintLedger: mergedTaint,
      lastEventSeq,
      events: this.mergeEvents(existing?.events ?? [], incomingEvents),
      updatedAt: this.nowFn(),
    };
    this.snapshots.set(frame.sessionId, snapshot);
    return { accepted: true, snapshot };
  }

  /**
   * Perform a fenced ownership transfer to `newOwnerNodeId` with a strictly higher `newFencingEpoch`.
   * Computes monotonic union of `exposure` + `taintLedger`, `intersectPermissionCeiling(workerMode, jobCeiling)`,
   * and dual-node `ManagedPolicy` ceiling intersection!
   * Replicas become writable ONLY on `newOwnerNodeId`; previous owner is immediately fenced to `readOnly: true`.
   */
  transferOwnership(input: {
    readonly sessionId: string;
    readonly newOwnerNodeId: string;
    readonly newFencingEpoch: number;
    readonly newWorkerMode?: PermissionMode | undefined;
    readonly newJobCeiling?: PermissionMode | undefined;
    readonly newWorkerPolicy?: ClusterManagedPolicy | null | undefined;
    readonly incomingExposure?: ReplicatedExposureState | undefined;
    readonly incomingTaintLedger?: ReplicatedTaintState | undefined;
  }): SessionReplicaSnapshot {
    const newOwnerNodeId = validateMeshNodeId(input.newOwnerNodeId, 'Session transfer newOwnerNodeId');
    const existing = this.snapshots.get(input.sessionId);
    if (!existing) {
      throw new Error(`Cannot transfer ownership of unknown session "${input.sessionId}"`);
    }
    if (!Number.isSafeInteger(input.newFencingEpoch) || input.newFencingEpoch <= existing.fencingEpoch) {
      throw new Error(
        `Ownership transfer for session "${input.sessionId}" requires strictly monotonic fencingEpoch > ${existing.fencingEpoch} (got ${input.newFencingEpoch})`,
      );
    }

    // Never widen jobCeiling across ownership transfers — intersect with existing jobCeiling!
    const nextJobCeiling =
      input.newJobCeiling !== undefined
        ? intersectPermissionCeiling(existing.jobCeiling, input.newJobCeiling)
        : existing.jobCeiling;
    const nextWorkerMode = input.newWorkerMode ?? existing.workerMode;

    // Dual-node ManagedPolicy: ALWAYS preserve origin policy AND intersect with new worker policy + local policy.
    const originPolicy = existing.originPolicy;
    const combinedWorkerLimits = intersectManagedPolicies(
      input.newWorkerPolicy ?? existing.workerPolicy,
      this.localManagedPolicy,
    );
    const hasCombinedWorkerLimits = Object.keys(combinedWorkerLimits).length > 0;
    const effectiveWorkerPolicy: ClusterManagedPolicy | undefined = hasCombinedWorkerLimits
      ? {
          schemaVersion: 1,
          organization:
            input.newWorkerPolicy?.organization
            ?? this.localManagedPolicy?.organization
            ?? existing.workerPolicy?.organization
            ?? 'cluster-worker',
          limits: combinedWorkerLimits,
        }
      : undefined;

    const { effectiveMode, effectivePolicyLimits } = computeEffectiveSessionPermissionMode({
      workerMode: nextWorkerMode,
      jobCeiling: nextJobCeiling,
      originPolicy,
      workerPolicy: effectiveWorkerPolicy,
    });

    const mergedExposure = mergeExposureMonotonic(
      existing.exposure,
      input.incomingExposure ?? emptyExposureState(),
    );
    const mergedTaint = mergeTaintLedgerMonotonic(
      existing.taintLedger,
      input.incomingTaintLedger ?? emptyTaintState(),
    );

    const transferred: SessionReplicaSnapshot = {
      sessionId: existing.sessionId,
      ownerNodeId: newOwnerNodeId,
      fencingEpoch: input.newFencingEpoch,
      seq: 1,
      readOnly: newOwnerNodeId !== this.localNodeId,
      workerMode: nextWorkerMode,
      jobCeiling: nextJobCeiling,
      effectiveMode,
      ...(originPolicy !== undefined ? { originPolicy } : {}),
      ...(effectiveWorkerPolicy !== undefined ? { workerPolicy: effectiveWorkerPolicy } : {}),
      effectivePolicyLimits,
      exposure: mergedExposure,
      taintLedger: mergedTaint,
      lastEventSeq: existing.lastEventSeq,
      events: existing.events,
      updatedAt: this.nowFn(),
    };

    this.snapshots.set(existing.sessionId, transferred);
    return transferred;
  }

  pendingChunkCount(): number {
    return this.chunkAssembler.pendingCount();
  }

  /**
   * Attach to a `ClusterGroupRuntime` to automatically ingest encrypted direct and chunked
   * `session.delta` frames.
   */
  attachToGroup(
    group: MeshEnvelopeSenderPort,
    onApplied?: (snapshot: SessionReplicaSnapshot) => void,
  ): () => void {
    return group.onEnvelope((env) => {
      if (env.kind === MESH_EXECUTION_CHUNK_KIND) {
        const frameKind =
          env.payload && typeof env.payload === 'object' && !Array.isArray(env.payload)
            ? (env.payload as Record<string, unknown>)['frameKind']
            : undefined;
        if (frameKind !== 'session.delta') {
          return;
        }
        const res = this.chunkAssembler.ingest(env.senderId, env.payload);
        if (res.status === 'complete' && res.frame.kind === 'session.delta') {
          const applied = this.ingestSessionDelta(env.senderId, res.frame);
          if (applied.accepted && applied.snapshot) {
            onApplied?.(applied.snapshot);
          }
        }
        return;
      }
      if (env.kind === 'session.delta' && env.payload && typeof env.payload === 'object' && !Array.isArray(env.payload)) {
        const applied = this.ingestSessionDelta(env.senderId, env.payload as SessionDeltaFrame);
        if (applied.accepted && applied.snapshot) {
          onApplied?.(applied.snapshot);
        }
      }
    });
  }

  private mergeEvents(
    a: readonly SessionReplicaEventSummary[],
    b: readonly SessionReplicaEventSummary[],
  ): readonly SessionReplicaEventSummary[] {
    const bySeq = new Map<number, SessionReplicaEventSummary>();
    for (const ev of a) bySeq.set(ev.eventSeq, ev);
    for (const ev of b) bySeq.set(ev.eventSeq, ev);
    const ordered = [...bySeq.values()].sort((x, y) => x.eventSeq - y.eventSeq);
    return ordered.length > 500 ? ordered.slice(ordered.length - 500) : ordered;
  }
}
