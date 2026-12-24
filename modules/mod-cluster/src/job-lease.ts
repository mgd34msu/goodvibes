import type { Database } from 'bun:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import type { PermissionMode } from '@goodvibes/contracts';
import { runSchemaMigrations } from '@goodvibes/kernel';
import { redactLocalText } from '@goodvibes/redaction';
import { MOD_CLUSTER_MESH_MIGRATIONS } from './migrations.ts';
import { validateMeshNodeId } from './mesh-framing.ts';
import type { ClusterSecretStore } from './mesh-types.ts';
import { MAX_ENVELOPE_BYTES, type ClusterEnvelope, type WireClusterEnvelope } from './protocol-envelope.ts';

/**
 * Distributed Cluster Job Leasing, Chunked Mesh Execution Frames & Worker Auth Token Helpers.
 *
 * DESIGN INVARIANTS:
 * - Every job lease is persisted in SQLite (`mod_cluster_job_leases`) with a strictly monotonic
 *   `fencingEpoch`. Stale workers from a partition or crash are fenced out on heartbeats,
 *   streaming deltas, results, and control frames.
 * - All 7 mesh execution frame kinds (`job.claim`, `job.heartbeat`, `job.delta`, `job.result`,
 *   `job.control`, `session.delta`, `memory.delta`) automatically chunk into SHA-256 verified
 *   `mesh.frame.chunk` envelopes strictly below `WsMeshTransport`'s 32 KiB `MAX_ENVELOPE_BYTES`.
 * - Worker bearer auth tokens live solely in the encrypted vault under `cluster.worker.<nodeId>`
 *   with scope `'daemon-needed'` and are blocked from cluster config secret replication.
 */

export const MESH_EXECUTION_FRAME_KINDS = [
  'job.claim',
  'job.heartbeat',
  'job.delta',
  'job.result',
  'job.control',
  'session.delta',
  'memory.delta',
] as const;

export type MeshExecutionFrameKind = (typeof MESH_EXECUTION_FRAME_KINDS)[number];

export const MESH_EXECUTION_CHUNK_KIND = 'mesh.frame.chunk';

/**
 * Plaintext JSON size threshold below which a frame fits directly inside a single
 * 32 KiB `MAX_ENVELOPE_BYTES` AEAD-encrypted cluster envelope with headroom for
 * base64url expansion, header fields, GCM tag, and HMAC.
 */
export const MESH_EXECUTION_DIRECT_MAX_BYTES = Math.floor(MAX_ENVELOPE_BYTES * 0.55); // ~18 KiB
export const MESH_EXECUTION_CHUNK_BYTES = 12 * 1024;
export const MESH_EXECUTION_MAX_REASSEMBLED_BYTES = 4 * 1024 * 1024; // 4 MiB hard cap
export const MESH_EXECUTION_MAX_CHUNKS = Math.ceil(MESH_EXECUTION_MAX_REASSEMBLED_BYTES / MESH_EXECUTION_CHUNK_BYTES) + 1;
export const MESH_EXECUTION_CHUNK_TTL_MS = 30_000;
export const MESH_EXECUTION_MAX_PENDING_TRANSFERS = 64;
export const MESH_EXECUTION_MAX_PENDING_PER_SENDER = 8;
export const MESH_EXECUTION_MAX_RETIRED_TRANSFERS = 512;

export const DEFAULT_JOB_LEASE_TTL_MS = 30_000;
export const MIN_JOB_LEASE_TTL_MS = 1_000;
export const MAX_JOB_LEASE_TTL_MS = 10 * 60_000;

export type JobControlAction = 'interrupt' | 'kill' | 'pause' | 'resume' | 'steer';

export type JobLeaseStatus = 'active' | 'paused' | 'completed' | 'failed' | 'expired' | 'cancelled';

export interface JobClaimFrame {
  readonly kind: 'job.claim';
  readonly jobId: string;
  readonly sessionId: string;
  readonly ownerNodeId: string;
  readonly workerNodeId: string;
  readonly fencingEpoch: number;
  readonly leaseTtlMs: number;
  readonly method: string;
  readonly params?: unknown;
  readonly permissionCeiling?: PermissionMode | undefined;
  readonly issuedAt: number;
}

export interface JobHeartbeatFrame {
  readonly kind: 'job.heartbeat';
  readonly jobId: string;
  readonly workerNodeId: string;
  readonly fencingEpoch: number;
  readonly leaseTtlMs?: number | undefined;
  readonly progress?: string | undefined;
  /** Set while the job waits for an answer that only the worker's machine can be given. */
  readonly waitingForUser?: true | undefined;
  readonly sentAt: number;
}

export interface JobDeltaFrame {
  readonly kind: 'job.delta';
  readonly jobId: string;
  readonly sessionId: string;
  readonly workerNodeId: string;
  readonly fencingEpoch: number;
  readonly seq: number;
  readonly deltaKind: 'text' | 'thinking' | 'tool_start' | 'tool_end' | 'status';
  readonly content: string;
  readonly metadata?: Readonly<Record<string, unknown>> | undefined;
  readonly sentAt: number;
}

export interface JobResultFrame {
  readonly kind: 'job.result';
  readonly jobId: string;
  readonly sessionId: string;
  readonly workerNodeId: string;
  readonly fencingEpoch: number;
  readonly ok: boolean;
  readonly result?: unknown;
  readonly error?: string | undefined;
  readonly finishedAt: number;
}

export interface JobControlFrame {
  readonly kind: 'job.control';
  readonly jobId: string;
  readonly sessionId: string;
  readonly senderNodeId: string;
  readonly targetWorkerNodeId: string;
  readonly fencingEpoch: number;
  readonly action: JobControlAction;
  readonly steerMessage?: string | undefined;
  readonly reason?: string | undefined;
  readonly issuedAt: number;
}

export interface SessionDeltaFrame {
  readonly kind: 'session.delta';
  readonly sessionId: string;
  readonly ownerNodeId: string;
  readonly fencingEpoch: number;
  readonly seq: number;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly sentAt: number;
}

export interface MemoryDeltaFrame {
  readonly kind: 'memory.delta';
  readonly originNodeId: string;
  readonly lamportRev: number;
  readonly entries: readonly Readonly<Record<string, unknown>>[];
  readonly tombstones: readonly Readonly<Record<string, unknown>>[];
  readonly sentAt: number;
}

export type MeshExecutionFrame =
  | JobClaimFrame
  | JobHeartbeatFrame
  | JobDeltaFrame
  | JobResultFrame
  | JobControlFrame
  | SessionDeltaFrame
  | MemoryDeltaFrame;

export interface MeshExecutionChunkPayload {
  readonly transferId: string;
  readonly frameKind: MeshExecutionFrameKind;
  readonly senderId: string;
  readonly index: number;
  readonly totalChunks: number;
  readonly sha256: string;
  readonly dataBase64: string;
}

export interface MeshEnvelopeSenderPort {
  readonly nodeId: string;
  sendEnvelope<T>(kind: string, payload: T, targetPeer?: string | '*'): WireClusterEnvelope;
  onEnvelope(handler: (env: ClusterEnvelope) => void): () => void;
}

const VALID_FRAME_KIND_SET: ReadonlySet<string> = new Set(MESH_EXECUTION_FRAME_KINDS);
const VALID_CONTROL_ACTION_SET: ReadonlySet<string> = new Set(['interrupt', 'kill', 'pause', 'resume', 'steer']);
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const WORKER_NODE_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;
const ALLOWED_CHUNK_KEYS: ReadonlySet<string> = new Set([
  'transferId',
  'frameKind',
  'senderId',
  'index',
  'totalChunks',
  'sha256',
  'dataBase64',
]);

export function isMeshExecutionFrameKind(kind: unknown): kind is MeshExecutionFrameKind {
  return typeof kind === 'string' && VALID_FRAME_KIND_SET.has(kind);
}

export function isValidMeshExecutionChunkPayload(value: unknown): value is MeshExecutionChunkPayload {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const rec = value as Record<string, unknown>;
  for (const key of Object.getOwnPropertyNames(rec)) {
    if (!ALLOWED_CHUNK_KEYS.has(key)) return false;
  }
  if (typeof rec.transferId !== 'string' || rec.transferId.trim().length === 0 || rec.transferId.length > 128) {
    return false;
  }
  if (!isMeshExecutionFrameKind(rec.frameKind)) return false;
  if (typeof rec.senderId !== 'string' || rec.senderId.trim().length === 0 || rec.senderId !== rec.senderId.trim()) {
    return false;
  }
  if (
    typeof rec.totalChunks !== 'number'
    || !Number.isSafeInteger(rec.totalChunks)
    || rec.totalChunks < 1
    || rec.totalChunks > MESH_EXECUTION_MAX_CHUNKS
  ) {
    return false;
  }
  if (
    typeof rec.index !== 'number'
    || !Number.isSafeInteger(rec.index)
    || rec.index < 0
    || rec.index >= rec.totalChunks
  ) {
    return false;
  }
  if (typeof rec.sha256 !== 'string' || !SHA256_HEX_RE.test(rec.sha256)) return false;
  if (
    typeof rec.dataBase64 !== 'string'
    || rec.dataBase64.length === 0
    || rec.dataBase64.length > 4 * Math.ceil(MESH_EXECUTION_CHUNK_BYTES / 3)
    || !BASE64_RE.test(rec.dataBase64)
  ) {
    return false;
  }
  return true;
}

/**
 * Split any oversized `MeshExecutionFrame` into bounded SHA-256 verified chunks
 * strictly within `WsMeshTransport`'s 32 KiB `MAX_ENVELOPE_BYTES` ceiling.
 */
export function encodeMeshExecutionFrameChunks(
  frame: MeshExecutionFrame,
  senderId: string,
  options?: { readonly chunkBytes?: number | undefined; readonly transferId?: string | undefined },
): MeshExecutionChunkPayload[] {
  const validSender = validateMeshNodeId(senderId, 'Mesh frame senderId');
  const raw = Buffer.from(JSON.stringify(frame), 'utf8');
  if (raw.byteLength > MESH_EXECUTION_MAX_REASSEMBLED_BYTES) {
    throw new Error(
      `Mesh execution frame "${frame.kind}" (${raw.byteLength} bytes) exceeds maximum size (${MESH_EXECUTION_MAX_REASSEMBLED_BYTES} bytes)`,
    );
  }
  const chunkSize = Math.max(
    512,
    Math.min(MESH_EXECUTION_CHUNK_BYTES, Math.floor(options?.chunkBytes ?? MESH_EXECUTION_CHUNK_BYTES)),
  );
  const transferId = options?.transferId?.trim() || `mf_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
  const sha256 = createHash('sha256').update(raw).digest('hex');
  const totalChunks = Math.max(1, Math.ceil(raw.byteLength / chunkSize));
  if (totalChunks > MESH_EXECUTION_MAX_CHUNKS) {
    throw new Error(`Mesh execution frame "${frame.kind}" requires too many chunks (${totalChunks})`);
  }
  const chunks: MeshExecutionChunkPayload[] = [];
  for (let i = 0; i < totalChunks; i += 1) {
    const slice = raw.subarray(i * chunkSize, (i + 1) * chunkSize);
    chunks.push({
      transferId,
      frameKind: frame.kind,
      senderId: validSender,
      index: i,
      totalChunks,
      sha256,
      dataBase64: slice.toString('base64'),
    });
  }
  return chunks;
}

/**
 * Send a `MeshExecutionFrame` over an encrypted cluster mesh, automatically switching to
 * chunked `mesh.frame.chunk` envelopes when the serialized frame would exceed `MAX_ENVELOPE_BYTES`.
 */
export function sendMeshExecutionFrame(
  group: Pick<MeshEnvelopeSenderPort, 'nodeId' | 'sendEnvelope'>,
  frame: MeshExecutionFrame,
  targetPeer: string | '*' = '*',
  options?: { readonly forceChunk?: boolean | undefined; readonly chunkBytes?: number | undefined },
): { readonly chunked: boolean; readonly envelopesSent: number } {
  const rawBytes = Buffer.byteLength(JSON.stringify(frame), 'utf8');
  if (!options?.forceChunk && rawBytes <= MESH_EXECUTION_DIRECT_MAX_BYTES) {
    group.sendEnvelope(frame.kind, frame, targetPeer);
    return { chunked: false, envelopesSent: 1 };
  }
  const chunks = encodeMeshExecutionFrameChunks(frame, group.nodeId, { chunkBytes: options?.chunkBytes });
  for (const chunk of chunks) {
    group.sendEnvelope(MESH_EXECUTION_CHUNK_KIND, chunk, targetPeer);
  }
  return { chunked: true, envelopesSent: chunks.length };
}

interface PendingMeshChunkTransfer {
  readonly transferId: string;
  readonly frameKind: MeshExecutionFrameKind;
  readonly senderId: string;
  readonly totalChunks: number;
  readonly sha256: string;
  readonly createdAt: number;
  readonly chunks: Map<number, Buffer>;
  bytesReceived: number;
}

export type MeshChunkIngestResult =
  | { readonly status: 'pending'; readonly received: number; readonly total: number }
  | { readonly status: 'complete'; readonly frame: MeshExecutionFrame }
  | { readonly status: 'rejected'; readonly reason: string };

/**
 * Bounded, SHA-256 verified reassembler for chunked `mesh.frame.chunk` execution envelopes.
 * Rejects mismatched sender identity, inconsistent headers, replays of retired transfers,
 * and SHA-256 mismatches fail-closed.
 */
export class MeshFrameChunkAssembler {
  private readonly pending = new Map<string, PendingMeshChunkTransfer>();
  private readonly retired = new Map<string, number>();

  constructor(private readonly nowFn: () => number = () => Date.now()) {}

  private transferKey(senderId: string, transferId: string): string {
    return `${senderId}\0${transferId}`;
  }

  private pruneExpired(now: number): void {
    for (const [key, tx] of this.pending.entries()) {
      if (now - tx.createdAt > MESH_EXECUTION_CHUNK_TTL_MS) {
        this.pending.delete(key);
        this.retireKey(key, now);
      }
    }
    for (const [key, retiredAt] of this.retired.entries()) {
      if (now - retiredAt > MESH_EXECUTION_CHUNK_TTL_MS * 2) {
        this.retired.delete(key);
      }
    }
  }

  private retireKey(key: string, now: number): void {
    this.retired.set(key, now);
    while (this.retired.size > MESH_EXECUTION_MAX_RETIRED_TRANSFERS) {
      const oldest = this.retired.keys().next().value;
      if (oldest === undefined) break;
      this.retired.delete(oldest);
    }
  }

  ingest(authenticatedSenderId: string, rawChunk: unknown): MeshChunkIngestResult {
    const now = this.nowFn();
    this.pruneExpired(now);

    if (!isValidMeshExecutionChunkPayload(rawChunk)) {
      return { status: 'rejected', reason: 'Malformed mesh execution chunk payload' };
    }
    if (rawChunk.senderId !== authenticatedSenderId) {
      return {
        status: 'rejected',
        reason: `Mesh chunk sender mismatch ("${rawChunk.senderId}" !== "${authenticatedSenderId}")`,
      };
    }

    const key = this.transferKey(authenticatedSenderId, rawChunk.transferId);
    if (this.retired.has(key)) {
      return { status: 'rejected', reason: `Retired or replayed chunk transfer "${rawChunk.transferId}"` };
    }

    const decoded = Buffer.from(rawChunk.dataBase64, 'base64');
    if (decoded.byteLength === 0 || decoded.byteLength > MESH_EXECUTION_CHUNK_BYTES) {
      return { status: 'rejected', reason: 'Mesh chunk decoded byte length out of bounds' };
    }

    let transfer = this.pending.get(key);
    if (!transfer) {
      if (this.pending.size >= MESH_EXECUTION_MAX_PENDING_TRANSFERS) {
        return { status: 'rejected', reason: 'Too many concurrent pending mesh chunk transfers' };
      }
      let senderCount = 0;
      for (const existing of this.pending.values()) {
        if (existing.senderId === authenticatedSenderId) senderCount += 1;
      }
      if (senderCount >= MESH_EXECUTION_MAX_PENDING_PER_SENDER) {
        return { status: 'rejected', reason: 'Per-sender pending mesh chunk transfer limit reached' };
      }
      transfer = {
        transferId: rawChunk.transferId,
        frameKind: rawChunk.frameKind,
        senderId: authenticatedSenderId,
        totalChunks: rawChunk.totalChunks,
        sha256: rawChunk.sha256,
        createdAt: now,
        chunks: new Map<number, Buffer>(),
        bytesReceived: 0,
      };
      this.pending.set(key, transfer);
    } else {
      if (
        transfer.frameKind !== rawChunk.frameKind
        || transfer.totalChunks !== rawChunk.totalChunks
        || transfer.sha256 !== rawChunk.sha256
      ) {
        this.pending.delete(key);
        this.retireKey(key, now);
        return { status: 'rejected', reason: 'Inconsistent metadata across chunks; transfer retired' };
      }
    }

    if (!transfer.chunks.has(rawChunk.index)) {
      if (transfer.bytesReceived + decoded.byteLength > MESH_EXECUTION_MAX_REASSEMBLED_BYTES) {
        this.pending.delete(key);
        this.retireKey(key, now);
        return { status: 'rejected', reason: 'Reassembled mesh frame exceeds maximum size ceiling' };
      }
      transfer.chunks.set(rawChunk.index, decoded);
      transfer.bytesReceived += decoded.byteLength;
    }

    if (transfer.chunks.size < transfer.totalChunks) {
      return { status: 'pending', received: transfer.chunks.size, total: transfer.totalChunks };
    }

    const orderedBuffers: Buffer[] = [];
    for (let i = 0; i < transfer.totalChunks; i += 1) {
      const part = transfer.chunks.get(i);
      if (!part) {
        this.pending.delete(key);
        this.retireKey(key, now);
        return { status: 'rejected', reason: `Missing chunk index ${i}` };
      }
      orderedBuffers.push(part);
    }

    this.pending.delete(key);
    this.retireKey(key, now);

    const combined = Buffer.concat(orderedBuffers);
    const actualHash = createHash('sha256').update(combined).digest('hex');
    if (actualHash !== transfer.sha256) {
      return { status: 'rejected', reason: 'Reassembled mesh frame SHA-256 checksum mismatch' };
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(combined.toString('utf8'));
    } catch {
      return { status: 'rejected', reason: 'Reassembled mesh frame is not valid JSON' };
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { status: 'rejected', reason: 'Reassembled mesh frame must be a JSON object' };
    }
    const frameKind = (parsed as Record<string, unknown>).kind;
    if (frameKind !== transfer.frameKind) {
      return {
        status: 'rejected',
        reason: `Reassembled frame kind "${String(frameKind)}" does not match chunk header "${transfer.frameKind}"`,
      };
    }
    return { status: 'complete', frame: parsed as MeshExecutionFrame };
  }

  pendingCount(): number {
    return this.pending.size;
  }
}

// ---------------------------------------------------------------------------
// Vault-Backed Worker Credential Helpers (`cluster.worker.<nodeId>`)
// ---------------------------------------------------------------------------

export const CLUSTER_WORKER_AUTH_SECRET_PREFIX = 'cluster.worker.';

export function clusterWorkerAuthSecretKey(nodeId: string): string {
  const validNodeId = validateMeshNodeId(nodeId, 'Worker nodeId');
  if (!WORKER_NODE_ID_RE.test(validNodeId) || validNodeId.startsWith('.') || validNodeId.endsWith('.') || validNodeId.includes('..')) {
    throw new Error(`Invalid worker nodeId for credential vault key: "${nodeId}"`);
  }
  return `${CLUSTER_WORKER_AUTH_SECRET_PREFIX}${validNodeId}`;
}

/**
 * Store a cluster worker bearer auth token in the encrypted vault with explicit
 * `'daemon-needed'` scope. Because `'cluster.worker.'` is listed in
 * `DISALLOWED_REPLICATED_SECRET_PREFIXES`, these node tokens NEVER replicate across peers.
 */
export function setWorkerAuthToken(
  secrets: ClusterSecretStore,
  nodeId: string,
  token: string,
): string {
  const trimmedToken = token.trim();
  if (trimmedToken.length === 0) {
    throw new Error('Worker auth token cannot be empty');
  }
  const secretKey = clusterWorkerAuthSecretKey(nodeId);
  const validNodeId = secretKey.slice(CLUSTER_WORKER_AUTH_SECRET_PREFIX.length);
  secrets.set(`cluster.worker.${validNodeId}`, trimmedToken, 'daemon-needed');
  return secretKey;
}

export function getWorkerAuthToken(secrets: ClusterSecretStore, nodeId: string): string | null {
  const secretKey = clusterWorkerAuthSecretKey(nodeId);
  return secrets.get(secretKey);
}

export function deleteWorkerAuthToken(secrets: ClusterSecretStore, nodeId: string): boolean {
  const secretKey = clusterWorkerAuthSecretKey(nodeId);
  return secrets.delete(secretKey);
}

// ---------------------------------------------------------------------------
// SQLite-Backed ClusterJobLeaseManager
// ---------------------------------------------------------------------------

export interface JobLeaseRecord {
  readonly jobId: string;
  readonly sessionId: string;
  readonly ownerNodeId: string;
  readonly workerNodeId: string;
  readonly fencingEpoch: number;
  readonly status: JobLeaseStatus;
  readonly leaseTtlMs: number;
  readonly claimedAt: number;
  readonly lastHeartbeatAt: number;
  readonly expiresAt: number;
  readonly controlState?: JobControlAction | undefined;
  readonly result?: unknown;
  readonly error?: string | undefined;
  readonly updatedAt: number;
}

interface RawJobLeaseRow {
  readonly job_id: string;
  readonly session_id: string;
  readonly owner_node_id: string;
  readonly worker_node_id: string;
  readonly fencing_epoch: number;
  readonly status: string;
  readonly lease_ttl_ms: number;
  readonly claimed_at: number;
  readonly last_heartbeat_at: number;
  readonly expires_at: number;
  readonly control_state: string | null;
  readonly result_json: string | null;
  readonly error: string | null;
  readonly updated_at: number;
}

function clampLeaseTtl(ttlMs?: number): number {
  if (ttlMs === undefined || !Number.isFinite(ttlMs)) return DEFAULT_JOB_LEASE_TTL_MS;
  return Math.max(MIN_JOB_LEASE_TTL_MS, Math.min(MAX_JOB_LEASE_TTL_MS, Math.floor(ttlMs)));
}

function rowToJobLeaseRecord(row: RawJobLeaseRow): JobLeaseRecord {
  let parsedResult: unknown = undefined;
  if (row.result_json !== null) {
    try {
      parsedResult = JSON.parse(row.result_json);
    } catch {
      parsedResult = row.result_json;
    }
  }
  return {
    jobId: row.job_id,
    sessionId: row.session_id,
    ownerNodeId: row.owner_node_id,
    workerNodeId: row.worker_node_id,
    fencingEpoch: row.fencing_epoch,
    status: row.status as JobLeaseStatus,
    leaseTtlMs: row.lease_ttl_ms,
    claimedAt: row.claimed_at,
    lastHeartbeatAt: row.last_heartbeat_at,
    expiresAt: row.expires_at,
    ...(row.control_state && VALID_CONTROL_ACTION_SET.has(row.control_state)
      ? { controlState: row.control_state as JobControlAction }
      : {}),
    ...(parsedResult !== undefined ? { result: parsedResult } : {}),
    ...(row.error !== null ? { error: row.error } : {}),
    updatedAt: row.updated_at,
  };
}

export interface ClusterJobLeaseManagerOptions {
  readonly nowFn?: (() => number) | undefined;
  readonly defaultLeaseTtlMs?: number | undefined;
  readonly getExtraSecrets?: (() => readonly string[]) | undefined;
  readonly controlDispatcher?: ((frame: JobControlFrame) => void | Promise<void>) | undefined;
}

const JOB_LEASE_CHUNK_FRAME_KINDS: ReadonlySet<string> = new Set([
  'job.heartbeat',
  'job.delta',
  'job.result',
  'job.control',
]);

function extractMeshChunkFrameKind(payload: unknown): string | undefined {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return undefined;
  const fk = (payload as Record<string, unknown>)['frameKind'];
  return typeof fk === 'string' ? fk : undefined;
}

export class ClusterJobLeaseManager {
  private readonly nowFn: () => number;
  private readonly defaultLeaseTtlMs: number;
  private readonly getExtraSecrets?: (() => readonly string[]) | undefined;
  private readonly controlDispatcher?: ((frame: JobControlFrame) => void | Promise<void>) | undefined;
  private readonly deltaListeners = new Set<(frame: JobDeltaFrame) => void>();
  private readonly controlListeners = new Set<(frame: JobControlFrame) => void>();
  private readonly resultListeners = new Set<(frame: JobResultFrame, lease: JobLeaseRecord) => void>();
  private readonly heartbeatListeners = new Set<(frame: JobHeartbeatFrame) => void>();
  private readonly chunkAssembler: MeshFrameChunkAssembler;

  constructor(
    private readonly db: Database,
    options?: ClusterJobLeaseManagerOptions,
  ) {
    this.nowFn = options?.nowFn ?? (() => Date.now());
    this.defaultLeaseTtlMs = clampLeaseTtl(options?.defaultLeaseTtlMs);
    this.getExtraSecrets = options?.getExtraSecrets;
    this.controlDispatcher = options?.controlDispatcher;
    this.chunkAssembler = new MeshFrameChunkAssembler(this.nowFn);

    runSchemaMigrations(this.db, 'mod-cluster-mesh', MOD_CLUSTER_MESH_MIGRATIONS, {
      allowBaselineChecksumAdoption: true,
    });
  }

  onDelta(listener: (frame: JobDeltaFrame) => void): () => void {
    this.deltaListeners.add(listener);
    return () => {
      this.deltaListeners.delete(listener);
    };
  }

  onControl(listener: (frame: JobControlFrame) => void): () => void {
    this.controlListeners.add(listener);
    return () => {
      this.controlListeners.delete(listener);
    };
  }

  onResult(listener: (frame: JobResultFrame, lease: JobLeaseRecord) => void): () => void {
    this.resultListeners.add(listener);
    return () => {
      this.resultListeners.delete(listener);
    };
  }

  /** Every heartbeat a worker sends over the mesh that renewed its lease. */
  onHeartbeat(listener: (frame: JobHeartbeatFrame) => void): () => void {
    this.heartbeatListeners.add(listener);
    return () => {
      this.heartbeatListeners.delete(listener);
    };
  }

  getLease(jobId: string): JobLeaseRecord | null {
    const row = this.db
      .query<RawJobLeaseRow, [string]>('SELECT * FROM mod_cluster_job_leases WHERE job_id = ?')
      .get(jobId);
    return row ? rowToJobLeaseRecord(row) : null;
  }

  listLeases(filter?: {
    readonly status?: JobLeaseStatus | undefined;
    readonly workerNodeId?: string | undefined;
    readonly sessionId?: string | undefined;
    readonly limit?: number | undefined;
  }): JobLeaseRecord[] {
    const clauses: string[] = [];
    const params: (string | number)[] = [];
    if (filter?.status) {
      clauses.push('status = ?');
      params.push(filter.status);
    }
    if (filter?.workerNodeId) {
      clauses.push('worker_node_id = ?');
      params.push(filter.workerNodeId);
    }
    if (filter?.sessionId) {
      clauses.push('session_id = ?');
      params.push(filter.sessionId);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = Math.max(1, Math.min(500, Math.floor(filter?.limit ?? 200)));
    params.push(limit);
    const rows = this.db
      .query<RawJobLeaseRow, (string | number)[]>(
        `SELECT * FROM mod_cluster_job_leases ${where} ORDER BY updated_at DESC, job_id ASC LIMIT ?`,
      )
      .all(...params);
    return rows.map(rowToJobLeaseRecord);
  }

  /**
   * Claim a new job lease or reclaim an expired/failed/cancelled lease with a strictly higher
   * `fencingEpoch`. Refuses to steal an active, unexpired lease held by another worker.
   */
  claimJob(input: {
    readonly jobId: string;
    readonly sessionId: string;
    readonly ownerNodeId: string;
    readonly workerNodeId: string;
    readonly leaseTtlMs?: number | undefined;
    readonly minFencingEpoch?: number | undefined;
  }): JobLeaseRecord {
    const jobId = input.jobId.trim();
    const sessionId = input.sessionId.trim();
    if (!jobId) throw new Error('Job lease jobId cannot be empty');
    if (!sessionId) throw new Error('Job lease sessionId cannot be empty');
    const ownerNodeId = validateMeshNodeId(input.ownerNodeId, 'Job lease ownerNodeId');
    const workerNodeId = validateMeshNodeId(input.workerNodeId, 'Job lease workerNodeId');
    const ttlMs = clampLeaseTtl(input.leaseTtlMs ?? this.defaultLeaseTtlMs);
    const now = this.nowFn();

    const tx = this.db.transaction((): JobLeaseRecord => {
      const existing = this.db
        .query<RawJobLeaseRow, [string]>('SELECT * FROM mod_cluster_job_leases WHERE job_id = ?')
        .get(jobId);

      let nextEpoch = 1;
      if (existing) {
        const isLiveLease =
          (existing.status === 'active' || existing.status === 'paused') && existing.expires_at > now;
        if (isLiveLease) {
          throw new Error(
            `Job "${jobId}" already has an active lease held by "${existing.worker_node_id}" (epoch ${existing.fencing_epoch}, expires at ${existing.expires_at})`,
          );
        }
        if (existing.status === 'completed') {
          throw new Error(`Job "${jobId}" has already completed and cannot be re-claimed`);
        }
        nextEpoch = existing.fencing_epoch + 1;
      }

      if (input.minFencingEpoch !== undefined) {
        if (!Number.isSafeInteger(input.minFencingEpoch) || input.minFencingEpoch < 1) {
          throw new Error(`Invalid minFencingEpoch: ${String(input.minFencingEpoch)}`);
        }
        nextEpoch = Math.max(nextEpoch, input.minFencingEpoch);
      }

      const expiresAt = now + ttlMs;
      this.db
        .query(`
          INSERT INTO mod_cluster_job_leases (
            job_id, session_id, owner_node_id, worker_node_id, fencing_epoch,
            status, lease_ttl_ms, claimed_at, last_heartbeat_at, expires_at,
            control_state, result_json, error, updated_at
          )
          VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, NULL, NULL, NULL, ?)
          ON CONFLICT(job_id) DO UPDATE SET
            session_id = excluded.session_id,
            owner_node_id = excluded.owner_node_id,
            worker_node_id = excluded.worker_node_id,
            fencing_epoch = excluded.fencing_epoch,
            status = 'active',
            lease_ttl_ms = excluded.lease_ttl_ms,
            claimed_at = excluded.claimed_at,
            last_heartbeat_at = excluded.last_heartbeat_at,
            expires_at = excluded.expires_at,
            control_state = NULL,
            result_json = NULL,
            error = NULL,
            updated_at = excluded.updated_at
        `)
        .run(jobId, sessionId, ownerNodeId, workerNodeId, nextEpoch, ttlMs, now, now, expiresAt, now);

      return this.getLease(jobId)!;
    });

    return tx();
  }

  /**
   * Renew a worker's active job lease TTL. Rejects stale fencing epochs, wrong worker IDs,
   * already-expired leases, or terminal jobs fail-closed.
   */
  renewHeartbeat(input: {
    readonly jobId: string;
    readonly workerNodeId: string;
    readonly fencingEpoch: number;
    readonly leaseTtlMs?: number | undefined;
  }): { readonly ok: boolean; readonly reason?: string | undefined; readonly lease?: JobLeaseRecord | undefined } {
    const now = this.nowFn();
    if (typeof input.jobId !== 'string' || !input.jobId) {
      return { ok: false, reason: 'Malformed jobId in job.heartbeat frame' };
    }
    const existing = this.getLease(input.jobId);
    if (!existing) {
      return { ok: false, reason: `Unknown job lease "${input.jobId}"` };
    }
    if (existing.status !== 'active' && existing.status !== 'paused') {
      return { ok: false, reason: `Job lease "${input.jobId}" is not active (status=${existing.status})` };
    }
    if (existing.workerNodeId !== input.workerNodeId) {
      return {
        ok: false,
        reason: `Worker "${input.workerNodeId}" does not hold lease for "${input.jobId}" (holder="${existing.workerNodeId}")`,
      };
    }
    if (existing.fencingEpoch !== input.fencingEpoch) {
      return {
        ok: false,
        reason: `Stale fencing epoch ${input.fencingEpoch} for job "${input.jobId}" (current=${existing.fencingEpoch})`,
      };
    }
    if (existing.expiresAt <= now) {
      this.db
        .query("UPDATE mod_cluster_job_leases SET status = 'expired', updated_at = ? WHERE job_id = ? AND fencing_epoch = ? AND status IN ('active', 'paused')")
        .run(now, input.jobId, existing.fencingEpoch);
      return { ok: false, reason: `Job lease "${input.jobId}" already expired at ${existing.expiresAt}` };
    }

    const ttlMs = clampLeaseTtl(input.leaseTtlMs ?? existing.leaseTtlMs);
    const expiresAt = now + ttlMs;
    const changes = this.db
      .query(`
        UPDATE mod_cluster_job_leases
        SET lease_ttl_ms = ?, last_heartbeat_at = ?, expires_at = ?, updated_at = ?
        WHERE job_id = ? AND worker_node_id = ? AND fencing_epoch = ? AND status IN ('active', 'paused') AND expires_at > ?
      `)
      .run(ttlMs, now, expiresAt, now, input.jobId, input.workerNodeId, input.fencingEpoch, now).changes;

    if (changes === 0) {
      return { ok: false, reason: 'Concurrent lease modification rejected heartbeat renewal' };
    }
    return { ok: true, lease: this.getLease(input.jobId)! };
  }

  /**
   * Sweep and mark all expired `'active'` / `'paused'` job leases as `'expired'` so they
   * can be safely reclaimed by another worker with a strictly higher fencing epoch.
   */
  reclaimExpiredLeases(nowOverride?: number): JobLeaseRecord[] {
    const now = nowOverride !== undefined && Number.isFinite(nowOverride) ? nowOverride : this.nowFn();
    const tx = this.db.transaction((): JobLeaseRecord[] => {
      const staleRows = this.db
        .query<RawJobLeaseRow, [number]>(
          "SELECT * FROM mod_cluster_job_leases WHERE status IN ('active', 'paused') AND expires_at <= ? ORDER BY expires_at ASC, job_id ASC",
        )
        .all(now);
      if (staleRows.length === 0) return [];
      this.db
        .query(
          "UPDATE mod_cluster_job_leases SET status = 'expired', error = COALESCE(error, 'Lease expired before heartbeat renewal'), updated_at = ? WHERE status IN ('active', 'paused') AND expires_at <= ?",
        )
        .run(now, now);
      return staleRows.map((r) => ({
        ...rowToJobLeaseRecord(r),
        status: 'expired' as const,
        error: r.error ?? 'Lease expired before heartbeat renewal',
        updatedAt: now,
      }));
    });
    return tx();
  }

  /**
   * Reclaim an expired/failed/cancelled lease and immediately re-assign it to a replacement
   * worker with `fencingEpoch = previousEpoch + 1`.
   */
  reclaimAndReassign(input: {
    readonly jobId: string;
    readonly newWorkerNodeId: string;
    readonly ownerNodeId?: string | undefined;
    readonly leaseTtlMs?: number | undefined;
  }): JobLeaseRecord {
    this.reclaimExpiredLeases();
    const existing = this.getLease(input.jobId);
    if (!existing) {
      throw new Error(`Cannot reclaim unknown job lease "${input.jobId}"`);
    }
    return this.claimJob({
      jobId: existing.jobId,
      sessionId: existing.sessionId,
      ownerNodeId: input.ownerNodeId ?? existing.ownerNodeId,
      workerNodeId: input.newWorkerNodeId,
      leaseTtlMs: input.leaseTtlMs ?? existing.leaseTtlMs,
      minFencingEpoch: existing.fencingEpoch + 1,
    });
  }

  /**
   * Validate a streaming `job.delta` frame against the active lease and fencing epoch,
   * forwarding verified deltas to registered streaming callbacks.
   */
  recordDelta(frame: JobDeltaFrame): { readonly accepted: boolean; readonly reason?: string | undefined } {
    const now = this.nowFn();
    if (typeof frame.jobId !== 'string' || !frame.jobId || typeof frame.content !== 'string') {
      return { accepted: false, reason: 'Malformed job.delta frame' };
    }
    const lease = this.getLease(frame.jobId);
    if (!lease) {
      return { accepted: false, reason: `Unknown job lease "${frame.jobId}"` };
    }
    if (lease.status !== 'active' && lease.status !== 'paused') {
      return { accepted: false, reason: `Job lease "${frame.jobId}" is not active (status=${lease.status})` };
    }
    if (lease.workerNodeId !== frame.workerNodeId) {
      return { accepted: false, reason: `Worker "${frame.workerNodeId}" does not own job "${frame.jobId}"` };
    }
    if (lease.fencingEpoch !== frame.fencingEpoch) {
      return {
        accepted: false,
        reason: `Stale fencing epoch ${frame.fencingEpoch} rejected for job.delta (current=${lease.fencingEpoch})`,
      };
    }
    if (lease.expiresAt <= now) {
      return { accepted: false, reason: `Expired lease rejected for job.delta on "${frame.jobId}"` };
    }

    const safeFrame: JobDeltaFrame = {
      ...frame,
      content: redactLocalText(frame.content, this.getExtraSecrets?.()),
    };
    for (const listener of [...this.deltaListeners]) {
      listener(safeFrame);
    }
    return { accepted: true };
  }

  /**
   * Complete or fail a leased job after verifying worker ownership and fencing epoch.
   */
  completeJob(frame: JobResultFrame): {
    readonly accepted: boolean;
    readonly reason?: string | undefined;
    readonly lease?: JobLeaseRecord | undefined;
  } {
    const now = this.nowFn();
    if (typeof frame.jobId !== 'string' || !frame.jobId || (frame.error !== undefined && typeof frame.error !== 'string')) {
      return { accepted: false, reason: 'Malformed job.result frame' };
    }
    const lease = this.getLease(frame.jobId);
    if (!lease) {
      return { accepted: false, reason: `Unknown job lease "${frame.jobId}"` };
    }
    if (lease.status !== 'active' && lease.status !== 'paused') {
      return { accepted: false, reason: `Job lease "${frame.jobId}" is already terminal (status=${lease.status})` };
    }
    if (lease.workerNodeId !== frame.workerNodeId) {
      return { accepted: false, reason: `Worker "${frame.workerNodeId}" does not own job "${frame.jobId}"` };
    }
    if (lease.fencingEpoch !== frame.fencingEpoch) {
      return {
        accepted: false,
        reason: `Stale fencing epoch ${frame.fencingEpoch} rejected for job.result (current=${lease.fencingEpoch})`,
      };
    }
    if (lease.expiresAt <= now) {
      this.db
        .query("UPDATE mod_cluster_job_leases SET status = 'expired', updated_at = ? WHERE job_id = ? AND fencing_epoch = ? AND status IN ('active', 'paused')")
        .run(now, frame.jobId, lease.fencingEpoch);
      return { accepted: false, reason: `Expired lease rejected for job.result on "${frame.jobId}"` };
    }

    const nextStatus: JobLeaseStatus = frame.ok ? 'completed' : 'failed';
    const serializedResult =
      frame.result !== undefined
        ? redactLocalText(JSON.stringify(frame.result), this.getExtraSecrets?.())
        : null;
    const safeError =
      frame.error !== undefined ? redactLocalText(frame.error, this.getExtraSecrets?.()) : null;

    const changes = this.db
      .query(`
        UPDATE mod_cluster_job_leases
        SET status = ?, result_json = ?, error = ?, updated_at = ?
        WHERE job_id = ? AND worker_node_id = ? AND fencing_epoch = ? AND status IN ('active', 'paused') AND expires_at > ?
      `)
      .run(nextStatus, serializedResult, safeError, now, frame.jobId, frame.workerNodeId, frame.fencingEpoch, now).changes;

    if (changes === 0) {
      return { accepted: false, reason: 'Concurrent lease state transition rejected job.result' };
    }
    const updated = this.getLease(frame.jobId)!;
    for (const listener of [...this.resultListeners]) {
      listener(frame, updated);
    }
    return { accepted: true, lease: updated };
  }

  /**
   * Dispatch a fenced remote `job.control` frame (`interrupt` | `kill` | `pause` | `resume` | `steer`)
   * targeting the job's current worker and fencing epoch.
   */
  async dispatchControl(input: {
    readonly jobId: string;
    readonly senderNodeId: string;
    readonly action: JobControlAction;
    readonly steerMessage?: string | undefined;
    readonly reason?: string | undefined;
    readonly meshSender?: Pick<MeshEnvelopeSenderPort, 'nodeId' | 'sendEnvelope'> | undefined;
    readonly dispatch?: ((frame: JobControlFrame) => void | Promise<void>) | undefined;
  }): Promise<JobControlFrame> {
    if (!VALID_CONTROL_ACTION_SET.has(input.action)) {
      throw new Error(`Invalid job control action: "${String(input.action)}"`);
    }
    const senderNodeId = validateMeshNodeId(input.senderNodeId, 'Control senderNodeId');
    const lease = this.getLease(input.jobId);
    if (!lease) {
      throw new Error(`Cannot control unknown job "${input.jobId}"`);
    }
    if (senderNodeId !== lease.ownerNodeId) {
      throw new Error(
        `Unauthorized job.control sender "${senderNodeId}" for job "${input.jobId}" (owner is "${lease.ownerNodeId}")`,
      );
    }
    if (lease.status !== 'active' && lease.status !== 'paused') {
      throw new Error(`Cannot dispatch "${input.action}" to non-active job "${input.jobId}" (status=${lease.status})`);
    }
    const now = this.nowFn();
    const isCancellation = input.action === 'kill' || input.action === 'interrupt';
    if (!isCancellation && lease.expiresAt <= now) {
      throw new Error(
        `Cannot dispatch "${input.action}" to expired job lease "${input.jobId}" (expired at ${lease.expiresAt})`,
      );
    }
    if (input.action === 'steer' && (!input.steerMessage || input.steerMessage.trim().length === 0)) {
      throw new Error('job.control action "steer" requires a non-empty steerMessage');
    }

    const safeSteer =
      input.steerMessage !== undefined
        ? redactLocalText(input.steerMessage.trim(), this.getExtraSecrets?.())
        : undefined;
    const safeReason =
      input.reason !== undefined
        ? redactLocalText(input.reason.trim(), this.getExtraSecrets?.())
        : undefined;

    const frame: JobControlFrame = {
      kind: 'job.control',
      jobId: lease.jobId,
      sessionId: lease.sessionId,
      senderNodeId,
      targetWorkerNodeId: lease.workerNodeId,
      fencingEpoch: lease.fencingEpoch,
      action: input.action,
      ...(safeSteer !== undefined ? { steerMessage: safeSteer } : {}),
      ...(safeReason !== undefined ? { reason: safeReason } : {}),
      issuedAt: now,
    };

    let nextStatus: JobLeaseStatus = lease.status;
    if (input.action === 'pause') nextStatus = 'paused';
    else if (input.action === 'resume') nextStatus = 'active';
    else if (isCancellation) nextStatus = 'cancelled';

    const updateRes = isCancellation
      ? this.db
          .query(`
            UPDATE mod_cluster_job_leases
            SET status = ?, control_state = ?, updated_at = ?
            WHERE job_id = ? AND fencing_epoch = ? AND status IN ('active', 'paused')
          `)
          .run(nextStatus, input.action, now, lease.jobId, lease.fencingEpoch)
      : this.db
          .query(`
            UPDATE mod_cluster_job_leases
            SET status = ?, control_state = ?, updated_at = ?
            WHERE job_id = ? AND fencing_epoch = ? AND status IN ('active', 'paused') AND expires_at > ?
          `)
          .run(nextStatus, input.action, now, lease.jobId, lease.fencingEpoch, now);
    if (updateRes.changes !== 1) {
      throw new Error(
        `Cannot dispatch "${input.action}" to job "${input.jobId}": lease expired or state changed concurrently`,
      );
    }

    if (input.meshSender) {
      sendMeshExecutionFrame(input.meshSender, frame, lease.workerNodeId);
    }
    const dispatcher = input.dispatch ?? this.controlDispatcher;
    if (dispatcher) {
      await dispatcher(frame);
    }
    for (const listener of [...this.controlListeners]) {
      listener(frame);
    }
    return frame;
  }

  /**
   * Worker-side handler for inbound `job.control` frames enforcing fencing epoch equality.
   */
  handleControlFrame(frame: JobControlFrame): { readonly accepted: boolean; readonly reason?: string | undefined } {
    if (!VALID_CONTROL_ACTION_SET.has(frame.action)) {
      return { accepted: false, reason: `Unknown job control action "${String(frame.action)}"` };
    }
    if (typeof frame.jobId !== 'string' || !frame.jobId) {
      return { accepted: false, reason: 'Malformed jobId in job.control frame' };
    }
    const lease = this.getLease(frame.jobId);
    if (!lease) {
      return { accepted: false, reason: `Unknown job lease "${frame.jobId}"` };
    }
    if (frame.senderNodeId !== lease.ownerNodeId) {
      return {
        accepted: false,
        reason: `Unauthorized job.control sender "${frame.senderNodeId}" (owner is "${lease.ownerNodeId}")`,
      };
    }
    if (lease.sessionId !== frame.sessionId) {
      return {
        accepted: false,
        reason: `Session mismatch for job.control ("${frame.sessionId}" !== "${lease.sessionId}")`,
      };
    }
    if (lease.status !== 'active' && lease.status !== 'paused') {
      return {
        accepted: false,
        reason: `Cannot apply job.control action "${frame.action}" to lease in status "${lease.status}"`,
      };
    }
    if (lease.fencingEpoch !== frame.fencingEpoch) {
      return {
        accepted: false,
        reason: `Stale fencing epoch ${frame.fencingEpoch} rejected for job.control (current=${lease.fencingEpoch})`,
      };
    }
    if (lease.workerNodeId !== frame.targetWorkerNodeId) {
      return {
        accepted: false,
        reason: `Target worker mismatch for job.control ("${frame.targetWorkerNodeId}" !== "${lease.workerNodeId}")`,
      };
    }

    const now = this.nowFn();
    const isCancellation = frame.action === 'kill' || frame.action === 'interrupt';
    if (!isCancellation && lease.expiresAt <= now) {
      return {
        accepted: false,
        reason: `Expired lease rejected for job.control "${frame.action}" on "${frame.jobId}"`,
      };
    }

    let nextStatus: JobLeaseStatus = lease.status;
    if (frame.action === 'pause') nextStatus = 'paused';
    else if (frame.action === 'resume') nextStatus = 'active';
    else if (isCancellation) nextStatus = 'cancelled';

    const res = isCancellation
      ? this.db
          .query("UPDATE mod_cluster_job_leases SET status = ?, control_state = ?, updated_at = ? WHERE job_id = ? AND fencing_epoch = ? AND status IN ('active', 'paused')")
          .run(nextStatus, frame.action, now, lease.jobId, lease.fencingEpoch)
      : this.db
          .query("UPDATE mod_cluster_job_leases SET status = ?, control_state = ?, updated_at = ? WHERE job_id = ? AND fencing_epoch = ? AND status IN ('active', 'paused') AND expires_at > ?")
          .run(nextStatus, frame.action, now, lease.jobId, lease.fencingEpoch, now);
    if (res.changes !== 1) {
      return { accepted: false, reason: `Job lease "${lease.jobId}" expired or state changed concurrently` };
    }

    for (const listener of [...this.controlListeners]) {
      listener(frame);
    }
    return { accepted: true };
  }

  /**
   * Attach to a `ClusterGroupRuntime` to automatically process encrypted direct & chunked
   * `job.heartbeat`, `job.delta`, `job.result`, and `job.control` frames.
   */
  attachToGroup(group: MeshEnvelopeSenderPort): () => void {
    return group.onEnvelope((env) => {
      if (env.kind === MESH_EXECUTION_CHUNK_KIND) {
        const frameKind = extractMeshChunkFrameKind(env.payload);
        if (!frameKind || !JOB_LEASE_CHUNK_FRAME_KINDS.has(frameKind)) {
          return;
        }
        const res = this.chunkAssembler.ingest(env.senderId, env.payload);
        if (res.status === 'complete') {
          this.dispatchInboundFrame(env.senderId, res.frame);
        }
        return;
      }
      if (isMeshExecutionFrameKind(env.kind) && env.payload && typeof env.payload === 'object' && !Array.isArray(env.payload)) {
        this.dispatchInboundFrame(env.senderId, env.payload as MeshExecutionFrame);
      }
    });
  }

  private dispatchInboundFrame(senderId: string, frame: MeshExecutionFrame): void {
    switch (frame.kind) {
      case 'job.heartbeat':
        if (frame.workerNodeId === senderId && this.renewHeartbeat(frame).ok) {
          for (const listener of [...this.heartbeatListeners]) listener(frame);
        }
        break;
      case 'job.delta':
        if (frame.workerNodeId === senderId) {
          this.recordDelta(frame);
        }
        break;
      case 'job.result':
        if (frame.workerNodeId === senderId) {
          this.completeJob(frame);
        }
        break;
      case 'job.control':
        if (frame.senderNodeId === senderId) {
          this.handleControlFrame(frame);
        }
        break;
      case 'job.claim':
      case 'session.delta':
      case 'memory.delta':
        break;
    }
  }
}
