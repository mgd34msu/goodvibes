import { assertNoRawSecretInReplica } from './config-replication.ts';
import {
  MESH_EXECUTION_CHUNK_KIND,
  MeshFrameChunkAssembler,
  sendMeshExecutionFrame,
  type MemoryDeltaFrame,
  type MeshEnvelopeSenderPort,
} from './job-lease.ts';
import { validateMeshNodeId } from './mesh-framing.ts';

/**
 * Encrypted Cluster Memory Replication Bridge.
 *
 * SECURITY INVARIANTS:
 * - Opt-in `'global'` and `'project'` scopes ONLY — `'session'` memories NEVER replicate.
 * - Every outbound and inbound memory entry MUST pass `assertNoRawSecretInReplica`;
 *   any raw credential literal is rejected fail-closed.
 * - Foreign embeddings/vectors are strictly forbidden on the wire; receiving nodes
 *   re-embed locally using their own `EmbeddingProvider`.
 * - Oversized deltas automatically chunk under `WsMeshTransport`'s 32 KiB `MAX_ENVELOPE_BYTES`.
 */

export type ReplicableMemoryScope = 'global' | 'project';

export interface ReplicatedMemoryEntryPayload {
  readonly id: string;
  readonly scope: ReplicableMemoryScope;
  readonly scopeId?: string | undefined;
  readonly title: string;
  readonly content: string;
  readonly tags: readonly string[];
  readonly cls: string;
  readonly confidence: number;
  readonly reviewState: string;
  readonly staleReason?: string | undefined;
  readonly provenance: readonly string[];
  readonly writtenBy?: string | undefined;
  readonly validFrom?: number | undefined;
  readonly validUntil?: number | undefined;
  readonly originNodeId: string;
  readonly lamportRev: number;
  readonly updatedAt: number;
}

export interface ReplicatedMemoryTombstonePayload {
  readonly memoryId: string;
  readonly originNodeId: string;
  readonly lamportRev: number;
  readonly deletedAt: number;
}

export interface MemoryReplicationExportBatch {
  readonly entries: readonly ReplicatedMemoryEntryPayload[];
  readonly tombstones: readonly ReplicatedMemoryTombstonePayload[];
  readonly maxLamportRev: number;
}

export interface MemoryReplicationIngestOutcome {
  readonly applied: boolean;
  readonly needsReembed?: boolean | undefined;
  readonly reason?: string | undefined;
}

export interface ReplicatedMemoryIngestContext {
  readonly authenticatedSenderId: string;
}

export interface ReplicableMemoryStorePort {
  exportReplicableMemories(
    sinceLamportRev: number,
    options?: {
      readonly scopes?: readonly ReplicableMemoryScope[] | undefined;
      readonly limit?: number | undefined;
    },
  ): MemoryReplicationExportBatch;
  ingestReplicatedMemory(
    entry: ReplicatedMemoryEntryPayload,
    context?: ReplicatedMemoryIngestContext,
  ): MemoryReplicationIngestOutcome | Promise<MemoryReplicationIngestOutcome>;
  ingestReplicatedTombstone(
    tombstone: ReplicatedMemoryTombstonePayload,
    context?: ReplicatedMemoryIngestContext,
  ): MemoryReplicationIngestOutcome | Promise<MemoryReplicationIngestOutcome>;
}

export interface MemoryReplicationBridgeTelemetry {
  readonly publishedEntries: number;
  readonly publishedTombstones: number;
  readonly acceptedEntries: number;
  readonly acceptedTombstones: number;
  readonly rejectedEntries: number;
  readonly lastRejectionReason: string | null;
}

export interface MemoryReplicationBridgeOptions {
  readonly store: ReplicableMemoryStorePort;
  readonly localNodeId: string;
  readonly allowedScopes?: readonly ReplicableMemoryScope[] | undefined;
  readonly nowFn?: (() => number) | undefined;
}

const FORBIDDEN_VECTOR_KEYS: ReadonlySet<string> = new Set([
  'embedding',
  'embeddings',
  'vector',
  'vectors',
  'embeddingBlob',
]);

const ALLOWED_MEMORY_ENTRY_KEYS: ReadonlySet<string> = new Set([
  'id',
  'scope',
  'scopeId',
  'title',
  'content',
  'tags',
  'cls',
  'confidence',
  'reviewState',
  'staleReason',
  'provenance',
  'writtenBy',
  'validFrom',
  'validUntil',
  'originNodeId',
  'lamportRev',
  'updatedAt',
]);

const ALLOWED_TOMBSTONE_KEYS: ReadonlySet<string> = new Set([
  'memoryId',
  'originNodeId',
  'lamportRev',
  'deletedAt',
]);

export function validateReplicatedMemoryEntryPayload(raw: unknown): ReplicatedMemoryEntryPayload {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Malformed replicated memory entry');
  }
  const rec = raw as Record<string, unknown>;
  for (const key of Object.getOwnPropertyNames(rec)) {
    if (FORBIDDEN_VECTOR_KEYS.has(key)) {
      throw new Error(`Foreign embedding field "${key}" is forbidden in replicated memory entry`);
    }
    if (!ALLOWED_MEMORY_ENTRY_KEYS.has(key)) {
      throw new Error(`Unexpected property "${key}" on replicated memory entry`);
    }
  }
  if (typeof rec.id !== 'string' || rec.id.trim().length === 0 || rec.id.length > 128) {
    throw new Error('Invalid replicated memory id');
  }
  if (rec.scope !== 'global' && rec.scope !== 'project') {
    throw new Error(`Refusing non-replicable memory scope "${String(rec.scope)}"`);
  }
  if (rec.scopeId !== undefined && typeof rec.scopeId !== 'string') {
    throw new Error('Invalid replicated memory scopeId');
  }
  if (typeof rec.title !== 'string' || rec.title.trim().length === 0) {
    throw new Error('Invalid replicated memory title');
  }
  if (typeof rec.content !== 'string' || rec.content.trim().length === 0) {
    throw new Error('Invalid replicated memory content');
  }
  if (!Array.isArray(rec.tags) || !rec.tags.every((t) => typeof t === 'string')) {
    throw new Error('Invalid replicated memory tags');
  }
  if (typeof rec.cls !== 'string' || rec.cls.trim().length === 0) {
    throw new Error('Invalid replicated memory class');
  }
  if (typeof rec.confidence !== 'number' || !Number.isFinite(rec.confidence)) {
    throw new Error('Invalid replicated memory confidence');
  }
  if (typeof rec.reviewState !== 'string' || rec.reviewState.trim().length === 0) {
    throw new Error('Invalid replicated memory reviewState');
  }
  if (rec.staleReason !== undefined && typeof rec.staleReason !== 'string') {
    throw new Error('Invalid replicated memory staleReason');
  }
  if (!Array.isArray(rec.provenance) || !rec.provenance.every((p) => typeof p === 'string')) {
    throw new Error('Invalid replicated memory provenance');
  }
  if (rec.writtenBy !== undefined && typeof rec.writtenBy !== 'string') {
    throw new Error('Invalid replicated memory writtenBy');
  }
  if (rec.validFrom !== undefined && (typeof rec.validFrom !== 'number' || !Number.isFinite(rec.validFrom))) {
    throw new Error('Invalid replicated memory validFrom');
  }
  if (rec.validUntil !== undefined && (typeof rec.validUntil !== 'number' || !Number.isFinite(rec.validUntil))) {
    throw new Error('Invalid replicated memory validUntil');
  }
  const originNodeId = validateMeshNodeId(rec.originNodeId, 'Replicated memory originNodeId');
  if (typeof rec.lamportRev !== 'number' || !Number.isSafeInteger(rec.lamportRev) || rec.lamportRev < 0) {
    throw new Error(`Invalid replicated memory lamportRev: ${String(rec.lamportRev)}`);
  }
  if (typeof rec.updatedAt !== 'number' || !Number.isFinite(rec.updatedAt)) {
    throw new Error('Invalid replicated memory updatedAt');
  }

  // Fail-closed secret inspection across every string field in the replica entry.
  assertNoRawSecretInReplica(`memory.${rec.id}.title`, rec.title);
  assertNoRawSecretInReplica(`memory.${rec.id}.content`, rec.content);
  assertNoRawSecretInReplica(`memory.${rec.id}.tags`, rec.tags);
  assertNoRawSecretInReplica(`memory.${rec.id}.provenance`, rec.provenance);
  if (rec.scopeId !== undefined) assertNoRawSecretInReplica(`memory.${rec.id}.scopeId`, rec.scopeId);
  if (rec.staleReason !== undefined) assertNoRawSecretInReplica(`memory.${rec.id}.staleReason`, rec.staleReason);
  if (rec.writtenBy !== undefined) assertNoRawSecretInReplica(`memory.${rec.id}.writtenBy`, rec.writtenBy);

  return {
    id: rec.id,
    scope: rec.scope,
    ...(rec.scopeId !== undefined ? { scopeId: rec.scopeId } : {}),
    title: rec.title,
    content: rec.content,
    tags: [...(rec.tags as string[])],
    cls: rec.cls,
    confidence: rec.confidence,
    reviewState: rec.reviewState,
    ...(rec.staleReason !== undefined ? { staleReason: rec.staleReason } : {}),
    provenance: [...(rec.provenance as string[])],
    ...(rec.writtenBy !== undefined ? { writtenBy: rec.writtenBy } : {}),
    ...(rec.validFrom !== undefined ? { validFrom: rec.validFrom } : {}),
    ...(rec.validUntil !== undefined ? { validUntil: rec.validUntil } : {}),
    originNodeId,
    lamportRev: rec.lamportRev,
    updatedAt: rec.updatedAt,
  };
}

export function validateReplicatedMemoryTombstonePayload(raw: unknown): ReplicatedMemoryTombstonePayload {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Malformed replicated memory tombstone');
  }
  const rec = raw as Record<string, unknown>;
  for (const key of Object.getOwnPropertyNames(rec)) {
    if (!ALLOWED_TOMBSTONE_KEYS.has(key)) {
      throw new Error(`Unexpected property "${key}" on replicated memory tombstone`);
    }
  }
  if (typeof rec.memoryId !== 'string' || rec.memoryId.trim().length === 0 || rec.memoryId.length > 128) {
    throw new Error('Invalid replicated memory tombstone memoryId');
  }
  const originNodeId = validateMeshNodeId(rec.originNodeId, 'Replicated memory tombstone originNodeId');
  if (typeof rec.lamportRev !== 'number' || !Number.isSafeInteger(rec.lamportRev) || rec.lamportRev < 0) {
    throw new Error('Invalid replicated memory tombstone lamportRev');
  }
  if (typeof rec.deletedAt !== 'number' || !Number.isFinite(rec.deletedAt)) {
    throw new Error('Invalid replicated memory tombstone deletedAt');
  }
  return {
    memoryId: rec.memoryId,
    originNodeId,
    lamportRev: rec.lamportRev,
    deletedAt: rec.deletedAt,
  };
}

export class MemoryReplicationBridge {
  private readonly store: ReplicableMemoryStorePort;
  private readonly localNodeId: string;
  private readonly allowedScopes: readonly ReplicableMemoryScope[];
  private readonly nowFn: () => number;
  private readonly chunkAssembler: MeshFrameChunkAssembler;
  private lastPublishedLamportRev = 0;

  private publishedEntries = 0;
  private publishedTombstones = 0;
  private acceptedEntries = 0;
  private acceptedTombstones = 0;
  private rejectedEntries = 0;
  private lastRejectionReason: string | null = null;

  constructor(options: MemoryReplicationBridgeOptions) {
    this.store = options.store;
    this.localNodeId = validateMeshNodeId(options.localNodeId, 'MemoryReplicationBridge localNodeId');
    this.allowedScopes = options.allowedScopes ? [...options.allowedScopes] : ['global', 'project'];
    this.nowFn = options.nowFn ?? (() => Date.now());
    this.chunkAssembler = new MeshFrameChunkAssembler(this.nowFn);
  }

  getTelemetry(): MemoryReplicationBridgeTelemetry {
    return {
      publishedEntries: this.publishedEntries,
      publishedTombstones: this.publishedTombstones,
      acceptedEntries: this.acceptedEntries,
      acceptedTombstones: this.acceptedTombstones,
      rejectedEntries: this.rejectedEntries,
      lastRejectionReason: this.lastRejectionReason,
    };
  }

  /**
   * Build and publish a `memory.delta` frame (automatically chunked if > `MAX_ENVELOPE_BYTES`)
   * after stripping any entry that violates scope or raw-secret invariants.
   */
  publishDelta(
    group: Pick<MeshEnvelopeSenderPort, 'nodeId' | 'sendEnvelope'>,
    options?: {
      readonly sinceLamportRev?: number | undefined;
      readonly targetPeer?: string | '*' | undefined;
      readonly forceChunk?: boolean | undefined;
      readonly limit?: number | undefined;
    },
  ): {
    readonly sent: boolean;
    readonly chunked: boolean;
    readonly envelopesSent: number;
    readonly exportedEntries: number;
    readonly exportedTombstones: number;
    readonly rejectedOutbound: number;
    readonly maxLamportRev: number;
  } {
    const since = options?.sinceLamportRev ?? this.lastPublishedLamportRev;
    const batch = this.store.exportReplicableMemories(since, {
      scopes: this.allowedScopes,
      ...(options?.limit !== undefined ? { limit: options.limit } : {}),
    });
    const safeEntries: Record<string, unknown>[] = [];
    const safeTombstones: Record<string, unknown>[] = [];
    let rejectedOutbound = 0;

    for (const rawEntry of batch.entries) {
      try {
        const validated = validateReplicatedMemoryEntryPayload(rawEntry);
        if (!this.allowedScopes.includes(validated.scope)) {
          throw new Error(`Scope "${validated.scope}" is not opted-in for replication`);
        }
        safeEntries.push({ ...validated });
      } catch (err) {
        rejectedOutbound += 1;
        this.rejectedEntries += 1;
        this.lastRejectionReason = err instanceof Error ? err.message : String(err);
      }
    }

    for (const rawTomb of batch.tombstones) {
      try {
        const validated = validateReplicatedMemoryTombstonePayload(rawTomb);
        safeTombstones.push({ ...validated });
      } catch (err) {
        rejectedOutbound += 1;
        this.rejectedEntries += 1;
        this.lastRejectionReason = err instanceof Error ? err.message : String(err);
      }
    }

    if (safeEntries.length === 0 && safeTombstones.length === 0) {
      return {
        sent: false,
        chunked: false,
        envelopesSent: 0,
        exportedEntries: 0,
        exportedTombstones: 0,
        rejectedOutbound,
        maxLamportRev: Math.max(since, batch.maxLamportRev),
      };
    }

    const frame: MemoryDeltaFrame = {
      kind: 'memory.delta',
      originNodeId: this.localNodeId,
      lamportRev: batch.maxLamportRev,
      entries: safeEntries,
      tombstones: safeTombstones,
      sentAt: this.nowFn(),
    };

    const sendRes = sendMeshExecutionFrame(group, frame, options?.targetPeer ?? '*', {
      forceChunk: options?.forceChunk,
    });
    this.lastPublishedLamportRev = Math.max(this.lastPublishedLamportRev, batch.maxLamportRev);
    this.publishedEntries += safeEntries.length;
    this.publishedTombstones += safeTombstones.length;

    return {
      sent: true,
      chunked: sendRes.chunked,
      envelopesSent: sendRes.envelopesSent,
      exportedEntries: safeEntries.length,
      exportedTombstones: safeTombstones.length,
      rejectedOutbound,
      maxLamportRev: batch.maxLamportRev,
    };
  }

  /**
   * Validate and ingest an inbound `memory.delta` frame. Rejects any secret-bearing,
   * session-scoped, or foreign-vector entry fail-closed without polluting the local store.
   */
  async ingestDeltaFrame(
    authenticatedSenderId: string,
    frame: MemoryDeltaFrame,
  ): Promise<{
    readonly acceptedEntries: number;
    readonly acceptedTombstones: number;
    readonly rejected: number;
    readonly errors: readonly string[];
  }> {
    if (!frame || typeof frame !== 'object' || Array.isArray(frame)) {
      const reason = 'Malformed memory.delta frame';
      this.rejectedEntries += 1;
      this.lastRejectionReason = reason;
      return { acceptedEntries: 0, acceptedTombstones: 0, rejected: 1, errors: [reason] };
    }
    let verifiedSenderId: string;
    try {
      verifiedSenderId = validateMeshNodeId(authenticatedSenderId, 'Memory delta authenticatedSenderId');
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      this.rejectedEntries += 1;
      this.lastRejectionReason = reason;
      return { acceptedEntries: 0, acceptedTombstones: 0, rejected: 1, errors: [reason] };
    }
    if (frame.originNodeId !== verifiedSenderId) {
      const reason = `Memory delta sender mismatch ("${frame.originNodeId}" !== "${verifiedSenderId}")`;
      this.rejectedEntries += 1;
      this.lastRejectionReason = reason;
      return { acceptedEntries: 0, acceptedTombstones: 0, rejected: 1, errors: [reason] };
    }
    if (!Array.isArray(frame.entries) || !Array.isArray(frame.tombstones)) {
      const reason = 'Malformed memory.delta frame: entries and tombstones must be arrays';
      this.rejectedEntries += 1;
      this.lastRejectionReason = reason;
      return { acceptedEntries: 0, acceptedTombstones: 0, rejected: 1, errors: [reason] };
    }

    let acceptedEntries = 0;
    let acceptedTombstones = 0;
    let rejected = 0;
    const errors: string[] = [];

    for (const rawEntry of frame.entries) {
      try {
        const validated = validateReplicatedMemoryEntryPayload(rawEntry);
        if (!this.allowedScopes.includes(validated.scope)) {
          throw new Error(`Scope "${validated.scope}" is not opted-in on receiving node`);
        }
        if (validated.originNodeId !== verifiedSenderId) {
          throw new Error(
            `Replicated memory entry originNodeId "${validated.originNodeId}" does not match authenticated sender "${verifiedSenderId}"`,
          );
        }
        const res = await this.store.ingestReplicatedMemory(validated, {
          authenticatedSenderId: verifiedSenderId,
        });
        if (res.applied) {
          acceptedEntries += 1;
          this.acceptedEntries += 1;
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        rejected += 1;
        this.rejectedEntries += 1;
        this.lastRejectionReason = msg;
        errors.push(msg);
      }
    }

    for (const rawTomb of frame.tombstones) {
      try {
        const validated = validateReplicatedMemoryTombstonePayload(rawTomb);
        if (validated.originNodeId !== verifiedSenderId) {
          throw new Error(
            `Replicated memory tombstone originNodeId "${validated.originNodeId}" does not match authenticated sender "${verifiedSenderId}"`,
          );
        }
        const res = await this.store.ingestReplicatedTombstone(validated, {
          authenticatedSenderId: verifiedSenderId,
        });
        if (res.applied) {
          acceptedTombstones += 1;
          this.acceptedTombstones += 1;
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        rejected += 1;
        this.rejectedEntries += 1;
        this.lastRejectionReason = msg;
        errors.push(msg);
      }
    }

    return { acceptedEntries, acceptedTombstones, rejected, errors };
  }

  pendingChunkCount(): number {
    return this.chunkAssembler.pendingCount();
  }

  /**
   * Attach to a `ClusterGroupRuntime` to receive encrypted direct and chunked `memory.delta` frames.
   */
  attachToGroup(
    group: MeshEnvelopeSenderPort,
    onIngested?: (result: {
      readonly senderId: string;
      readonly acceptedEntries: number;
      readonly acceptedTombstones: number;
      readonly rejected: number;
      readonly errors: readonly string[];
    }) => void,
  ): () => void {
    return group.onEnvelope((env) => {
      if (env.kind === MESH_EXECUTION_CHUNK_KIND) {
        const frameKind =
          env.payload && typeof env.payload === 'object' && !Array.isArray(env.payload)
            ? (env.payload as Record<string, unknown>)['frameKind']
            : undefined;
        if (frameKind !== 'memory.delta') {
          return;
        }
        const chunkRes = this.chunkAssembler.ingest(env.senderId, env.payload);
        if (chunkRes.status === 'complete' && chunkRes.frame.kind === 'memory.delta') {
          void this.ingestDeltaFrame(env.senderId, chunkRes.frame)
            .then((res) => {
              onIngested?.({ senderId: env.senderId, ...res });
            })
            .catch((err) => {
              const reason = err instanceof Error ? err.message : String(err);
              this.rejectedEntries += 1;
              this.lastRejectionReason = reason;
              onIngested?.({ senderId: env.senderId, acceptedEntries: 0, acceptedTombstones: 0, rejected: 1, errors: [reason] });
            });
        } else if (chunkRes.status === 'rejected') {
          this.rejectedEntries += 1;
          this.lastRejectionReason = chunkRes.reason;
        }
        return;
      }
      if (env.kind === 'memory.delta' && env.payload && typeof env.payload === 'object' && !Array.isArray(env.payload)) {
        void this.ingestDeltaFrame(env.senderId, env.payload as MemoryDeltaFrame)
          .then((res) => {
            onIngested?.({ senderId: env.senderId, ...res });
          })
          .catch((err) => {
            const reason = err instanceof Error ? err.message : String(err);
            this.rejectedEntries += 1;
            this.lastRejectionReason = reason;
            onIngested?.({ senderId: env.senderId, acceptedEntries: 0, acceptedTombstones: 0, rejected: 1, errors: [reason] });
          });
      }
    });
  }
}
