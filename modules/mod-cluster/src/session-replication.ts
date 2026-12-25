import {
  autonomyLevelToPermissionMode,
  type AutonomyLevel,
  type DriverId,
  type PermissionMode,
} from '@goodvibes/contracts';
import {
  MESH_EXECUTION_CHUNK_KIND,
  MESH_EXECUTION_MAX_REASSEMBLED_BYTES,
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
 * Deduplicates by `(surface, origin)` preserving earliest `at`. `incomplete` stays true once
 * either side left entries out.
 */
export function mergeExposureMonotonic(
  a: ReplicatedExposureState,
  b: ReplicatedExposureState,
): ReplicatedExposureState {
  const byKey = new Map<string, ReplicatedExposureEntry>();

  const add = (entry: ReplicatedExposureEntry): void => {
    const surface = entry.surface.trim();
    const origin = entry.origin.trim();
    if (!surface || !origin) return;
    const key = `${surface}\0${origin}`;
    const existing = byKey.get(key);
    if (!existing || entry.at < existing.at) {
      byKey.set(key, { surface, origin, at: entry.at });
    }
  };

  for (const item of a.entries) add(item);
  for (const item of b.entries) add(item);

  return {
    entries: [...byKey.values()].sort((x, y) => x.at - y.at || x.surface.localeCompare(y.surface) || x.origin.localeCompare(y.origin)),
    incomplete: a.incomplete || b.incomplete,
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
  readonly isAuthorizedOwnerTransfer?: ((ctx: {
    readonly sessionId: string;
    readonly currentOwnerNodeId: string;
    readonly currentFencingEpoch: number;
    readonly newOwnerNodeId: string;
    readonly newFencingEpoch: number;
  }) => boolean) | undefined;
}

const SESSION_PROTOTYPE_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const rec = value as Record<string, unknown>;
  for (const key of Object.getOwnPropertyNames(rec)) {
    if (SESSION_PROTOTYPE_KEYS.has(key.toLowerCase())) return false;
  }
  return true;
}

function isValidClusterManagedPolicy(value: unknown): value is ClusterManagedPolicy {
  if (!isPlainObject(value)) return false;
  if (value.schemaVersion !== 1) return false;
  if (typeof value.organization !== 'string') return false;
  if (value.supportUrl !== undefined && typeof value.supportUrl !== 'string') return false;
  if (value.lockedSettings !== undefined && !isPlainObject(value.lockedSettings)) return false;
  if (value.limits !== undefined) {
    if (!isPlainObject(value.limits)) return false;
    const limits = value.limits;
    if (limits.maxAutonomyLevel !== undefined && typeof limits.maxAutonomyLevel !== 'string') return false;
    if (limits.maxPermissionMode !== undefined && typeof limits.maxPermissionMode !== 'string') return false;
    if (
      limits.allowedDrivers !== undefined
      && (!Array.isArray(limits.allowedDrivers) || !limits.allowedDrivers.every((d) => typeof d === 'string'))
    ) {
      return false;
    }
    if (limits.allowRemoteAccess !== undefined && typeof limits.allowRemoteAccess !== 'boolean') return false;
    if (limits.allowLocalBrowser !== undefined && typeof limits.allowLocalBrowser !== 'boolean') return false;
    if (limits.allowThirdPartyPlugins !== undefined && typeof limits.allowThirdPartyPlugins !== 'boolean') return false;
    if (limits.requireOsContainment !== undefined && typeof limits.requireOsContainment !== 'boolean') return false;
  }
  return true;
}

function isValidEventSummary(value: unknown): value is SessionReplicaEventSummary {
  if (!isPlainObject(value)) return false;
  return (
    typeof value.eventSeq === 'number'
    && Number.isFinite(value.eventSeq)
    && typeof value.kind === 'string'
    && typeof value.summary === 'string'
    && typeof value.at === 'number'
    && Number.isFinite(value.at)
  );
}

function mergeManagedPoliciesMonotonic(
  a: ClusterManagedPolicy | null | undefined,
  b: ClusterManagedPolicy | null | undefined,
  fallbackOrg: string,
): ClusterManagedPolicy | undefined {
  if (!a && !b) return undefined;
  const limits = intersectManagedPolicies(a, b);
  return {
    schemaVersion: 1,
    organization: a?.organization ?? b?.organization ?? fallbackOrg,
    ...(Object.keys(limits).length > 0 ? { limits } : {}),
  };
}

function isExposureState(value: unknown): value is ReplicatedExposureState {
  if (!isPlainObject(value)) return false;
  if (typeof value.incomplete !== 'boolean' || !Array.isArray(value.entries)) return false;
  return value.entries.every(
    (e) =>
      isPlainObject(e)
      && typeof e.surface === 'string'
      && typeof e.origin === 'string'
      && typeof e.at === 'number'
      && Number.isFinite(e.at),
  );
}

function isTaintState(value: unknown): value is ReplicatedTaintState {
  if (!isPlainObject(value)) return false;
  if (typeof value.incomplete !== 'boolean' || !Array.isArray(value.sources)) return false;
  return value.sources.every(
    (s) =>
      isPlainObject(s)
      && typeof s.id === 'string'
      && typeof s.surface === 'string'
      && typeof s.origin === 'string'
      && typeof s.text === 'string'
      && typeof s.recordedAt === 'number'
      && Number.isFinite(s.recordedAt),
  );
}

export class SessionReplicationManager {
  readonly localNodeId: string;
  private readonly localManagedPolicy: ClusterManagedPolicy | null | undefined;
  private readonly isAuthorizedOwnerTransfer: SessionReplicationManagerOptions['isAuthorizedOwnerTransfer'];
  private readonly nowFn: () => number;
  private readonly snapshots = new Map<string, SessionReplicaSnapshot>();
  private readonly chunkAssembler: MeshFrameChunkAssembler;

  constructor(options: SessionReplicationManagerOptions) {
    this.localNodeId = validateMeshNodeId(options.localNodeId, 'SessionReplicationManager localNodeId');
    this.localManagedPolicy = options.localManagedPolicy;
    this.isAuthorizedOwnerTransfer = options.isAuthorizedOwnerTransfer;
    this.nowFn = options.nowFn ?? (() => Date.now());
    this.chunkAssembler = new MeshFrameChunkAssembler(this.nowFn);
  }

  getSnapshot(sessionId: string): SessionReplicaSnapshot | null {
    return this.snapshots.get(sessionId) ?? null;
  }

  /** Whoever needed the snapshot has taken it over; it can hold megabytes of text. */
  forget(sessionId: string): void {
    this.snapshots.delete(sessionId);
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
    if (input.originPolicy !== undefined && input.originPolicy !== null && !isValidClusterManagedPolicy(input.originPolicy)) {
      throw new Error(`Malformed originPolicy for session "${sessionId}"`);
    }
    if (input.workerPolicy !== undefined && input.workerPolicy !== null && !isValidClusterManagedPolicy(input.workerPolicy)) {
      throw new Error(`Malformed workerPolicy for session "${sessionId}"`);
    }
    if (input.events !== undefined && (!Array.isArray(input.events) || !input.events.every(isValidEventSummary))) {
      throw new Error(`Malformed events for session "${sessionId}"`);
    }

    const effectiveJobCeiling = existing
      ? intersectPermissionCeiling(existing.jobCeiling, input.jobCeiling)
      : input.jobCeiling;
    const originPolicy = mergeManagedPoliciesMonotonic(
      existing?.originPolicy,
      input.originPolicy ?? (existing ? undefined : this.localManagedPolicy),
      this.localManagedPolicy?.organization ?? 'cluster-origin',
    );
    const workerPolicy = mergeManagedPoliciesMonotonic(
      mergeManagedPoliciesMonotonic(existing?.workerPolicy, input.workerPolicy, 'cluster-worker'),
      this.localManagedPolicy,
      this.localManagedPolicy?.organization ?? 'cluster-worker',
    );
    const { effectiveMode, effectivePolicyLimits } = computeEffectiveSessionPermissionMode({
      workerMode: input.workerMode,
      jobCeiling: effectiveJobCeiling,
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
      jobCeiling: effectiveJobCeiling,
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
    const sentAt = this.nowFn();
    const build = (exposure: ReplicatedExposureState, taintLedger: ReplicatedTaintState): SessionDeltaFrame => {
      const payload: SessionDeltaPayload = {
        workerMode: snap.workerMode,
        jobCeiling: snap.jobCeiling,
        ...(snap.originPolicy !== undefined ? { originPolicy: snap.originPolicy } : {}),
        ...(snap.workerPolicy !== undefined ? { workerPolicy: snap.workerPolicy } : {}),
        exposure,
        taintLedger,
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
        sentAt,
      };
    };
    const byteLength = (value: unknown): number => Buffer.byteLength(JSON.stringify(value), 'utf8');
    const frame = build(snap.exposure, snap.taintLedger);
    let excess = byteLength(frame) - MESH_EXECUTION_MAX_REASSEMBLED_BYTES;
    if (excess <= 0) return frame;
    // Having read a lot must never stop the work itself from moving: the oldest texts stay behind first.
    let textsLeft = 0;
    while (excess > 0 && textsLeft < snap.taintLedger.sources.length) {
      excess -= byteLength(snap.taintLedger.sources[textsLeft]);
      textsLeft += 1;
    }
    let entriesLeft = 0;
    while (excess > 0 && entriesLeft < snap.exposure.entries.length) {
      excess -= byteLength(snap.exposure.entries[entriesLeft]);
      entriesLeft += 1;
    }
    return build(
      { entries: snap.exposure.entries.slice(entriesLeft), incomplete: snap.exposure.incomplete || entriesLeft > 0 },
      { sources: snap.taintLedger.sources.slice(textsLeft), incomplete: true },
    );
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
      if (frame.fencingEpoch === existing.fencingEpoch && frame.ownerNodeId !== existing.ownerNodeId) {
        return {
          accepted: false,
          reason: `Conflicting session owner "${frame.ownerNodeId}" at same fencingEpoch ${frame.fencingEpoch} (current owner="${existing.ownerNodeId}")`,
        };
      }
      if (
        existing.ownerNodeId === this.localNodeId
        && frame.ownerNodeId !== this.localNodeId
        && !this.isAuthorizedOwnerTransfer?.({
          sessionId: frame.sessionId,
          currentOwnerNodeId: existing.ownerNodeId,
          currentFencingEpoch: existing.fencingEpoch,
          newOwnerNodeId: frame.ownerNodeId,
          newFencingEpoch: frame.fencingEpoch,
        })
      ) {
        return {
          accepted: false,
          reason: `Refused unilateral ownership takeover of locally owned session "${frame.sessionId}" by "${frame.ownerNodeId}" (epoch ${frame.fencingEpoch}); explicit fenced transferOwnership required`,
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
    if (!isPlainObject(rawPayload)) {
      return { accepted: false, reason: 'Malformed payload in session.delta frame' };
    }
    const workerMode = rawPayload.workerMode as PermissionMode;
    const jobCeiling = rawPayload.jobCeiling as PermissionMode;
    if (
      typeof workerMode !== 'string'
      || typeof jobCeiling !== 'string'
      || !Object.hasOwn(SESSION_PERMISSION_MODE_RANK, workerMode)
      || !Object.hasOwn(SESSION_PERMISSION_MODE_RANK, jobCeiling)
    ) {
      return { accepted: false, reason: 'Invalid workerMode or jobCeiling in session.delta payload' };
    }
    if (!isExposureState(rawPayload.exposure) || !isTaintState(rawPayload.taintLedger)) {
      return { accepted: false, reason: 'Malformed exposure or taintLedger in session.delta payload' };
    }
    if (rawPayload.originPolicy !== undefined && !isValidClusterManagedPolicy(rawPayload.originPolicy)) {
      return { accepted: false, reason: 'Malformed originPolicy in session.delta payload' };
    }
    if (rawPayload.workerPolicy !== undefined && !isValidClusterManagedPolicy(rawPayload.workerPolicy)) {
      return { accepted: false, reason: 'Malformed workerPolicy in session.delta payload' };
    }
    if (rawPayload.events !== undefined && (!Array.isArray(rawPayload.events) || !rawPayload.events.every(isValidEventSummary))) {
      return { accepted: false, reason: 'Malformed events in session.delta payload' };
    }

    const effectiveJobCeiling = existing
      ? intersectPermissionCeiling(existing.jobCeiling, jobCeiling)
      : jobCeiling;
    const incomingOriginPolicy = rawPayload.originPolicy;
    const incomingWorkerPolicy = rawPayload.workerPolicy;
    const originPolicy = mergeManagedPoliciesMonotonic(
      existing?.originPolicy,
      incomingOriginPolicy,
      'cluster-origin',
    );
    // Clamp against existing worker policy, incoming worker policy, AND this local node's managed policy!
    const workerPolicy = mergeManagedPoliciesMonotonic(
      mergeManagedPoliciesMonotonic(existing?.workerPolicy, incomingWorkerPolicy, 'cluster-worker'),
      this.localManagedPolicy,
      this.localManagedPolicy?.organization ?? 'cluster-worker',
    );
    const { effectiveMode, effectivePolicyLimits } = computeEffectiveSessionPermissionMode({
      workerMode,
      jobCeiling: effectiveJobCeiling,
      originPolicy,
      workerPolicy,
    });

    const mergedExposure = mergeExposureMonotonic(
      existing?.exposure ?? emptyExposureState(),
      rawPayload.exposure,
    );
    const mergedTaint = mergeTaintLedgerMonotonic(
      existing?.taintLedger ?? emptyTaintState(),
      rawPayload.taintLedger,
    );
    const incomingEvents: readonly SessionReplicaEventSummary[] = rawPayload.events ?? [];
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
      jobCeiling: effectiveJobCeiling,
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

    // Dual-node ManagedPolicy: ALWAYS preserve origin policy AND monotonically intersect existing, new, and local worker policies.
    const originPolicy = existing.originPolicy;
    const effectiveWorkerPolicy = mergeManagedPoliciesMonotonic(
      mergeManagedPoliciesMonotonic(existing.workerPolicy, input.newWorkerPolicy, 'cluster-worker'),
      this.localManagedPolicy,
      input.newWorkerPolicy?.organization
        ?? this.localManagedPolicy?.organization
        ?? existing.workerPolicy?.organization
        ?? 'cluster-worker',
    );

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
