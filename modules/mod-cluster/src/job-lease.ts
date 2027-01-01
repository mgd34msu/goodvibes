import type { Database } from 'bun:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { unrefTimer, type PermissionMode } from '@goodvibes/contracts';
import { runSchemaMigrations } from '@goodvibes/kernel';
import type { GroupCallFrame } from './group-calls.ts';
import type { GroupCopyFrame } from './group-copies.ts';
import { FrameRefusedError, LongFrames, SHORT_FRAME_CHARS, type FrameNextFrame, type FramePartFrame, type LongFrameOptions } from './chunked-frames.ts';
import { pack, unpack } from './text-framing.ts';
import { MOD_CLUSTER_MESH_MIGRATIONS } from './migrations.ts';
import { validateMeshNodeId } from './mesh-framing.ts';
import type { ClusterSecretStore } from './mesh-types.ts';
import { MAX_DATAGRAM_SKEW_MS, MAX_ENVELOPE_BYTES, type ClusterEnvelope, type WireClusterEnvelope } from './protocol-envelope.ts';

/**
 * Distributed Cluster Job Leasing, Chunked Mesh Execution Frames & Worker Auth Token Helpers.
 *
 * DESIGN INVARIANTS:
 * - Every job lease is persisted in SQLite (`mod_cluster_job_leases`) with a strictly monotonic
 *   `fencingEpoch`. Stale workers from a partition or crash are fenced out on heartbeats,
 *   streaming deltas, results, and control frames.
 * - Every mesh execution frame kind automatically chunks into SHA-256 verified `mesh.frame.chunk`
 *   envelopes strictly below `WsMeshTransport`'s 32 KiB `MAX_ENVELOPE_BYTES`. On a slow line the
 *   chunks wait here until the connection has taken those before them.
 * - What is long goes in parts (`LongFrames`), so it may have any length. A result is kept until the
 *   machine that waits for it has it, and what a job begins with until its machine has it.
 * - Worker bearer auth tokens live solely in the encrypted vault under `cluster.worker.<nodeId>`
 *   with scope `'daemon-needed'` and are blocked from cluster config secret replication.
 */

export const MESH_EXECUTION_FRAME_KINDS = [
  'job.claim',
  'job.heartbeat',
  'job.delta',
  'job.result',
  'job.received',
  'job.control',
  'session.delta',
  'memory.delta',
  'group.copy',
  'group.call',
  'mesh.frame.part',
  'mesh.frame.next',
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
/** A link that has been silent for less than this is closed already (`SILENT_MS`), and with it what was on its way. */
export const MESH_EXECUTION_CHUNK_TTL_MS = 60_000;
export const MESH_EXECUTION_MAX_PENDING_TRANSFERS = 64;
export const MESH_EXECUTION_MAX_PENDING_PER_SENDER = 8;
export const MESH_EXECUTION_MAX_RETIRED_TRANSFERS = 512;

export const DEFAULT_JOB_LEASE_TTL_MS = 30_000;
export const MIN_JOB_LEASE_TTL_MS = 1_000;
export const MAX_JOB_LEASE_TTL_MS = 10 * 60_000;

/** Of a message in several pieces only so much waits in the connection; what is said meanwhile gets past the rest. */
const MAX_WAITING_BYTES = 64 * 1024;
const LOOK_FOR_ROOM_MS = 20;

/** When a result that was not confirmed goes again for the first time; each time after that it takes twice as long. */
const SEND_AGAIN_MS = 3_000;

/** In place of the method of a job: a machine that has the job lets that pass, and one that never got it answers that it doesn't know the method. */
const ONLY_ASKED = 'job.ask';
/** Before the id of a job, in a Stop that follows the job on its way: a machine with 4.4.0 answers it after what came before it. */
const ARRIVED = 'arrived ';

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
  /** Set while the job is paused on the worker's machine. */
  readonly paused?: true | undefined;
  /** The `issuedAt` of the last Pause or Resume the worker's machine has followed. */
  readonly followed?: number | undefined;
  /** The program and the model the agent has on the worker's machine. */
  readonly worksWith?: unknown;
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

/** The machine that gave the job away has its result, so the worker need not send it again. */
export interface JobReceivedFrame {
  readonly kind: 'job.received';
  readonly jobId: string;
  readonly ownerNodeId: string;
  readonly fencingEpoch: number;
  readonly sentAt: number;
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
  /** Says of a message whether it has arrived. */
  readonly steerId?: string | undefined;
  /** The user wrote the message, and not the agent that started this one. */
  readonly isByUser?: boolean | undefined;
  /** What the agent that wrote the message has read from outside. */
  readonly readFrom?: readonly { readonly surface: string; readonly origin: string }[] | undefined;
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
  | JobReceivedFrame
  | JobControlFrame
  | SessionDeltaFrame
  | MemoryDeltaFrame
  | GroupCopyFrame
  | GroupCallFrame
  | FramePartFrame
  | FrameNextFrame;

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
  /** The bytes that still wait to go out to a machine; undefined when it is not connected. */
  waitingBytes?(targetPeer: string | '*'): number | undefined;
}

export type FrameSender = Pick<MeshEnvelopeSenderPort, 'nodeId' | 'sendEnvelope' | 'waitingBytes'>;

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

interface MeshPiece {
  readonly kind: string;
  readonly payload: unknown;
  readonly onSent: (() => void) | undefined;
}

/** What goes to one machine, in its order. Each piece is sealed when it goes, so that it is not too old when it arrives. */
class PiecesOnTheWay {
  private pieces: MeshPiece[] = [];
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly group: FrameSender,
    private readonly targetPeer: string | '*',
  ) {}

  get isWaiting(): boolean {
    return this.pieces.length > 0;
  }

  send(pieces: readonly MeshPiece[]): void {
    this.pieces.push(...pieces);
    if (this.timer === undefined) this.go(this.group.waitingBytes?.(this.targetPeer) ?? 0);
  }

  private go(waitingBytes: number | undefined): void {
    this.timer = undefined;
    // Without the pieces before them, those that are left are of no use there when it is connected again.
    if (waitingBytes === undefined) this.pieces = [];
    let waiting = waitingBytes ?? 0;
    try {
      while (waiting <= MAX_WAITING_BYTES) {
        const piece = this.pieces.shift();
        if (!piece) return;
        this.group.sendEnvelope(piece.kind, piece.payload, this.targetPeer);
        piece.onSent?.();
        waiting = this.group.waitingBytes?.(this.targetPeer) ?? 0;
      }
    } catch (err) {
      this.pieces = [];
      throw err;
    }
    if (this.isWaiting) this.goLater();
  }

  private goLater(): void {
    this.timer = setTimeout(() => {
      try {
        this.go(this.group.waitingBytes?.(this.targetPeer));
      } catch {
        // The link was turned off.
      }
    }, LOOK_FOR_ROOM_MS);
    unrefTimer(this.timer);
  }
}

const onTheWay = new WeakMap<FrameSender, Map<string, PiecesOnTheWay>>();

function piecesTo(group: FrameSender, targetPeer: string | '*'): PiecesOnTheWay {
  let machines = onTheWay.get(group);
  if (!machines) onTheWay.set(group, machines = new Map());
  let pieces = machines.get(targetPeer);
  if (!pieces) machines.set(targetPeer, pieces = new PiecesOnTheWay(group, targetPeer));
  return pieces;
}

/** Says something for itself, so it does not wait for a large message before it. */
const GETS_PAST: ReadonlySet<MeshExecutionFrameKind> = new Set(['job.heartbeat', 'job.received', 'mesh.frame.next']);

/**
 * Send a `MeshExecutionFrame` over an encrypted cluster mesh, automatically switching to
 * chunked `mesh.frame.chunk` envelopes when the serialized frame would exceed `MAX_ENVELOPE_BYTES`.
 * On a slow line some of them go later; `onPiece` is called for each one that has gone.
 */
export function sendMeshExecutionFrame(
  group: FrameSender,
  frame: MeshExecutionFrame,
  targetPeer: string | '*' = '*',
  options?: {
    readonly forceChunk?: boolean | undefined;
    readonly chunkBytes?: number | undefined;
    readonly onPiece?: (() => void) | undefined;
  },
): { readonly chunked: boolean; readonly envelopesSent: number } {
  const rawBytes = Buffer.byteLength(JSON.stringify(frame), 'utf8');
  const pieces = piecesTo(group, targetPeer);
  if (!options?.forceChunk && rawBytes <= MESH_EXECUTION_DIRECT_MAX_BYTES) {
    if (!pieces.isWaiting || GETS_PAST.has(frame.kind)) group.sendEnvelope(frame.kind, frame, targetPeer);
    else pieces.send([{ kind: frame.kind, payload: frame, onSent: undefined }]);
    return { chunked: false, envelopesSent: 1 };
  }
  const chunks = encodeMeshExecutionFrameChunks(frame, group.nodeId, { chunkBytes: options?.chunkBytes });
  pieces.send(chunks.map((payload) => ({ kind: MESH_EXECUTION_CHUNK_KIND, payload, onSent: options?.onPiece })));
  return { chunked: true, envelopesSent: chunks.length };
}

interface PendingMeshChunkTransfer {
  readonly transferId: string;
  readonly frameKind: MeshExecutionFrameKind;
  readonly senderId: string;
  readonly totalChunks: number;
  readonly sha256: string;
  /** When the last piece of it arrived. */
  heardAt: number;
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
      if (now - tx.heardAt > MESH_EXECUTION_CHUNK_TTL_MS) {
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
        heardAt: now,
        chunks: new Map<number, Buffer>(),
        bytesReceived: 0,
      };
      this.pending.set(key, transfer);
    } else {
      transfer.heardAt = now;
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
  /** The machine that has the job has not said yet that it stopped it. */
  readonly stopPending?: true | undefined;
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
  readonly stop_pending: number;
}

/** What `pack` has stored; undefined when it can't be read, so that only the job it belongs to suffers from that. */
function readStored(packed: string): unknown {
  try {
    return unpack(packed);
  } catch {
    return undefined;
  }
}

function clampLeaseTtl(ttlMs?: number): number {
  if (ttlMs === undefined || !Number.isFinite(ttlMs)) return DEFAULT_JOB_LEASE_TTL_MS;
  return Math.max(MIN_JOB_LEASE_TTL_MS, Math.min(MAX_JOB_LEASE_TTL_MS, Math.floor(ttlMs)));
}

function rowToJobLeaseRecord(row: RawJobLeaseRow): JobLeaseRecord {
  const parsedResult = row.result_json === null ? undefined : readStored(row.result_json);
  if (row.result_json !== null && parsedResult === undefined && row.status === 'completed') {
    return rowToJobLeaseRecord({ ...row, status: 'failed', result_json: null, error: 'It has ended there, but its result can\'t be read any more. What it wrote is in its session there.' });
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
    ...(row.stop_pending === 1 ? { stopPending: true as const } : {}),
  };
}

/** How a job ended, from what is kept of it on the machine that worked on it. */
function resultOf(lease: JobLeaseRecord): JobResultFrame {
  return {
    kind: 'job.result',
    jobId: lease.jobId,
    sessionId: lease.sessionId,
    workerNodeId: lease.workerNodeId,
    fencingEpoch: lease.fencingEpoch,
    ok: lease.status === 'completed',
    ...(lease.result !== undefined ? { result: lease.result } : {}),
    ...(lease.error !== undefined ? { error: lease.error } : {}),
    finishedAt: lease.updatedAt,
  };
}

/** The same after a restart, so that a long one goes on where it stopped. */
const claimName = (job: { readonly jobId: string; readonly fencingEpoch: number }): string => `claim ${job.jobId} ${job.fencingEpoch}`;
const resultName = (job: { readonly jobId: string; readonly fencingEpoch: number }): string => `result ${job.jobId} ${job.fencingEpoch}`;

export interface ClusterJobLeaseManagerOptions {
  readonly nowFn?: (() => number) | undefined;
  /** How much time has passed, whatever is done to that clock. Without it that is what the clock says. */
  readonly elapsedFn?: (() => number) | undefined;
  readonly defaultLeaseTtlMs?: number | undefined;
  readonly controlDispatcher?: ((frame: JobControlFrame) => void | Promise<void>) | undefined;
  /** Does one write of a very long text, so that nothing else waits for the disk because of it. */
  readonly writeLarge?: ((write: () => void) => void) | undefined;
}

type ResultListener = (frame: JobResultFrame, lease: JobLeaseRecord) => unknown;

/** What is longer is a large write. */
const LARGE_WRITE_CHARS = 100_000;

const JOB_LEASE_CHUNK_FRAME_KINDS: ReadonlySet<string> = new Set([
  'job.heartbeat',
  'job.delta',
  'job.result',
  'job.control',
  'group.copy',
  'group.call',
  'mesh.frame.part',
]);

function extractMeshChunkFrameKind(payload: unknown): string | undefined {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return undefined;
  const fk = (payload as Record<string, unknown>)['frameKind'];
  return typeof fk === 'string' ? fk : undefined;
}

export class ClusterJobLeaseManager {
  private readonly nowFn: () => number;
  private readonly defaultLeaseTtlMs: number;
  private readonly controlDispatcher?: ((frame: JobControlFrame) => void | Promise<void>) | undefined;
  private readonly writeLarge: (write: () => void) => void;
  private readonly deltaListeners = new Set<(frame: JobDeltaFrame) => void>();
  private readonly controlListeners = new Set<(frame: JobControlFrame) => void>();
  private readonly resultListeners = new Set<ResultListener>();
  private readonly heartbeatListeners = new Set<(frame: JobHeartbeatFrame) => void>();
  private readonly expiredListeners = new Set<(lease: JobLeaseRecord) => void>();
  private readonly stoppedListeners = new Set<(lease: JobLeaseRecord) => void>();
  private readonly chunkAssembler: MeshFrameChunkAssembler;
  private readonly longFrames: LongFrames;
  /** The results that were sent and not confirmed yet, by their job, with the time they go again. */
  private readonly sending = new Map<string, { readonly ownerNodeId: string; readonly tries: number; readonly againAt: number }>();
  /** The linked machines with 4.4.0: when they were heard last, and since when all that they are to say of a job would have come. */
  private readonly earlierVersions = new Map<string, { heardAt: number; silentSince: number }>();
  /** Asked when a job that was given up is heard of again: whether it can go on here. */
  takesUpAgain: ((lease: JobLeaseRecord) => boolean) | undefined;
  /** The name of one of the user's machines. */
  labelOf: (nodeId: string) => string = (nodeId) => nodeId;
  /** Gets what arrives in parts and isn't handled here: what a job begins with, the texts it goes on from, and memories. */
  onLongFrame: ((senderId: string, frame: MeshExecutionFrame) => void) | undefined;
  /** Gets what the machines of the group copy from each other. */
  onCopy: ((senderId: string, frame: GroupCopyFrame) => void) | undefined;
  /** Gets what they ask of each other, and the answers. */
  onCall: ((senderId: string, frame: GroupCallFrame) => void) | undefined;

  constructor(
    private readonly db: Database,
    options?: ClusterJobLeaseManagerOptions,
  ) {
    this.nowFn = options?.nowFn ?? (() => Date.now());
    this.defaultLeaseTtlMs = clampLeaseTtl(options?.defaultLeaseTtlMs);
    this.controlDispatcher = options?.controlDispatcher;
    this.writeLarge = options?.writeLarge ?? ((write) => write());
    const elapsedFn = options?.elapsedFn ?? this.nowFn;
    this.chunkAssembler = new MeshFrameChunkAssembler(elapsedFn);
    this.longFrames = new LongFrames(sendMeshExecutionFrame, MESH_EXECUTION_MAX_REASSEMBLED_BYTES, elapsedFn);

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

  /** A job given away here is over. The listener gives back `true` when it has stored all that came of it. */
  onResult(listener: ResultListener): () => void {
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

  /** A job whose machine has not been heard from in time, once for each. */
  onExpired(listener: (lease: JobLeaseRecord) => void): () => void {
    this.expiredListeners.add(listener);
    return () => {
      this.expiredListeners.delete(listener);
    };
  }

  /** The machine that had a job says that it has stopped it. */
  onStopped(listener: (lease: JobLeaseRecord) => void): () => void {
    this.stoppedListeners.add(listener);
    return () => {
      this.stoppedListeners.delete(listener);
    };
  }

  /** Remember which session here works on a job of another machine. */
  setWorkerSession(jobId: string, sessionId: string): void {
    this.db.query('UPDATE mod_cluster_job_leases SET worker_session_id = ? WHERE job_id = ?').run(sessionId, jobId);
  }

  /** The session here in which that agent of another machine works or has worked, whichever machine has asked for it. */
  workerSessionOf(agentSessionId: string, workerNodeId: string): string | undefined {
    return this.db.query<{ worker_session_id: string }, [string, string]>(`
      SELECT worker_session_id FROM mod_cluster_job_leases
      WHERE session_id = ? AND worker_node_id = ? AND worker_session_id IS NOT NULL ORDER BY claimed_at LIMIT 1
    `).get(agentSessionId, workerNodeId)?.worker_session_id;
  }

  /** The job of another machine that a session here has worked on, with that session. */
  workerJob(jobId: string): { readonly sessionId: string; readonly agentSessionId: string; readonly ownerNodeId: string } | undefined {
    return this.db.query<{ readonly sessionId: string; readonly agentSessionId: string; readonly ownerNodeId: string }, [string]>(`
      SELECT worker_session_id AS sessionId, session_id AS agentSessionId, owner_node_id AS ownerNodeId
      FROM mod_cluster_job_leases WHERE job_id = ? AND worker_session_id IS NOT NULL
    `).get(jobId) ?? undefined;
  }

  /** All the sessions here in which that agent of another machine has worked. */
  workerSessionsOf(agentSessionId: string): readonly string[] {
    return this.db.query<{ worker_session_id: string }, [string]>(
      'SELECT DISTINCT worker_session_id FROM mod_cluster_job_leases WHERE session_id = ? AND worker_session_id IS NOT NULL',
    ).all(agentSessionId).map(({ worker_session_id }) => worker_session_id);
  }

  /** Whether a session here worked on a job of another machine. */
  isWorkerSession(sessionId: string): boolean {
    return this.db.query<{ job_id: string }, [string]>(
      'SELECT job_id FROM mod_cluster_job_leases WHERE worker_session_id = ? LIMIT 1',
    ).get(sessionId) !== null;
  }

  /**
   * On the machine that works on a job: keep what it was started with, until it is over. On the one that gives it away:
   * keep it until that machine says that it has the job, because it may be lost with the link.
   */
  keepClaim(frame: JobClaimFrame): void {
    const claim = pack(frame);
    this.store(claim, () => {
      this.db.query(`
        INSERT OR REPLACE INTO mod_cluster_job_claims (job_id, claim)
        SELECT job_id, ? FROM mod_cluster_job_leases WHERE job_id = ? AND worker_node_id = ? AND fencing_epoch = ?
      `).run(claim, frame.jobId, frame.workerNodeId, frame.fencingEpoch);
    });
  }

  /** `write` stores this text. */
  private store(text: string | null, write: () => void): void {
    if (text !== null && text.length > LARGE_WRITE_CHARS) this.writeLarge(write);
    else write();
  }

  /** The agents of other machines that were not over here when GoodVibes ended, with their sessions. */
  listOpenClaims(workerNodeId: string): { readonly frame: JobClaimFrame; readonly sessionId: string | undefined }[] {
    // Up to version 4.4.0 it was not kept what an agent was started with, and a step has the id of its workflow run.
    const rows = this.db.query<RawJobLeaseRow & { readonly claim: string | null; readonly worker_session_id: string | null }, [string, string]>(`
      SELECT leases.*, claims.claim FROM mod_cluster_job_leases AS leases LEFT JOIN mod_cluster_job_claims AS claims USING (job_id)
      WHERE worker_node_id = ? AND owner_node_id != ? AND (
        (claim IS NOT NULL AND status IN ('active', 'paused', 'expired'))
        OR (worker_session_id IS NOT NULL AND status IN ('active', 'paused') AND session_id NOT LIKE 'workflow:%')
      )
    `).all(workerNodeId, workerNodeId);
    return rows.flatMap((row) => {
      const claim = row.claim === null ? undefined : readStored(row.claim) as Partial<JobClaimFrame> | undefined;
      // An agent goes on in its session without that. Of a step, and of an agent that has not begun, nothing else is known.
      if (!claim && (row.worker_session_id === null || row.session_id.startsWith('workflow:'))) {
        this.keepResult({
          kind: 'job.result', jobId: row.job_id, sessionId: row.session_id, workerNodeId, fencingEpoch: row.fencing_epoch, ok: false,
          error: 'GoodVibes was restarted there, and what this was to do can\'t be read any more. It may be done there in part.', finishedAt: this.nowFn(),
        });
        return [];
      }
      return [{
        frame: {
          method: 'delegate.spawn',
          ...claim,
          kind: 'job.claim' as const,
          jobId: row.job_id,
          sessionId: row.session_id,
          ownerNodeId: row.owner_node_id,
          workerNodeId: row.worker_node_id,
          fencingEpoch: row.fencing_epoch,
          leaseTtlMs: row.lease_ttl_ms,
          issuedAt: row.claimed_at,
        },
        sessionId: row.worker_session_id ?? undefined,
      }];
    });
  }

  /** On the machine that works on a job: keep how it ended, until the machine that waits for it knows. */
  keepResult(frame: JobResultFrame): void {
    this.forgetClaim(frame.jobId);
    const result = frame.result !== undefined ? pack(frame.result) : null;
    this.store(result, () => {
      this.db.query(`
        UPDATE mod_cluster_job_leases SET status = ?, result_json = ?, error = ?, result_due = 1, updated_at = ?
        WHERE job_id = ? AND worker_node_id = ? AND fencing_epoch = ? AND status IN ('active', 'paused', 'expired')
      `).run(
        frame.ok ? 'completed' : 'failed',
        result,
        frame.error ?? null,
        frame.finishedAt,
        frame.jobId,
        frame.workerNodeId,
        frame.fencingEpoch,
      );
    });
  }

  /** On the machine that works on a job: it goes on with it, however long the other one is not to be reached. */
  keepOwnLease(jobId: string, workerNodeId: string): void {
    const now = this.nowFn();
    this.db.query(`
      UPDATE mod_cluster_job_leases
      SET status = CASE status WHEN 'expired' THEN 'active' ELSE status END, last_heartbeat_at = ?, expires_at = ? + lease_ttl_ms, updated_at = ?
      WHERE job_id = ? AND worker_node_id = ? AND status IN ('active', 'paused', 'expired')
    `).run(now, now, now, jobId, workerNodeId);
  }

  /** The other machine has the result. */
  private forgetResult(job: { readonly jobId: string; readonly fencingEpoch: number }): void {
    this.sending.delete(job.jobId);
    this.longFrames.forget(job.jobId, resultName(job));
    this.db.query('UPDATE mod_cluster_job_leases SET result_due = 0, result_json = NULL WHERE job_id = ?').run(job.jobId);
  }

  /**
   * Once after the update from 4.4.0, which gave a result up that was too long for it or whose link broke off five times:
   * `resultIn` makes it again from the session here that worked on the job. One that did arrive then is only confirmed.
   */
  bringBackGivenUp(workerNodeId: string, resultIn: (sessionId: string, job: JobLeaseRecord) => unknown): void {
    const rows = this.db.query<RawJobLeaseRow & { readonly worker_session_id: string }, [string]>(
      'SELECT * FROM mod_cluster_job_leases WHERE result_due = 2 AND worker_node_id = ?',
    ).all(workerNodeId);
    if (rows.length === 0) return;
    for (const row of rows) {
      const job = rowToJobLeaseRecord(row);
      const result = resultIn(row.worker_session_id, job);
      if (result === undefined) continue;
      const packed = pack(result);
      this.store(packed, () => {
        this.db.query('UPDATE mod_cluster_job_leases SET result_due = 1, result_json = ? WHERE job_id = ?').run(packed, job.jobId);
      });
    }
    this.db.query('UPDATE mod_cluster_job_leases SET result_due = 0 WHERE result_due = 2').run();
  }

  /** The results for machines that are not linked with this one any more go to nobody. */
  forgetResultsFor(isRemoved: (ownerNodeId: string) => boolean): void {
    const owners = this.db.query<{ owner_node_id: string }, []>('SELECT DISTINCT owner_node_id FROM mod_cluster_job_leases WHERE result_due = 1').all();
    for (const { owner_node_id } of owners) {
      if (!isRemoved(owner_node_id)) continue;
      this.db.query('UPDATE mod_cluster_job_leases SET result_due = 0, result_json = NULL WHERE result_due = 1 AND owner_node_id = ?').run(owner_node_id);
    }
  }

  /** What this machine was working on for others ended with the last run of GoodVibes, except the jobs it still has. */
  endWorkerJobs(workerNodeId: string, error: string, stillHere: readonly string[] = []): void {
    this.db.query(`
      UPDATE mod_cluster_job_leases SET status = 'failed', error = ?, result_due = 1, updated_at = ?
      WHERE worker_node_id = ? AND owner_node_id != ? AND status IN ('active', 'paused')
        AND job_id NOT IN (SELECT value FROM json_each(?))
    `).run(error, this.nowFn(), workerNodeId, workerNodeId, JSON.stringify(stillHere));
  }

  /**
   * Whether the machine of a job given away here has finished it and hasn't handed over what came of it. One with 4.4.0
   * says every ten seconds that it has a job. A result of over 4 MB never leaves it, and one whose link broke off five
   * times it doesn't send again. Undefined while that is not clear.
   */
  isResultHeldBack(job: { readonly jobId: string; readonly workerNodeId: string }): boolean | undefined {
    const machine = this.earlierVersions.get(job.workerNodeId);
    const lease = machine && this.getLease(job.jobId);
    if (!lease) return false;
    // The job itself is still on its way there.
    if (this.isUnconfirmed(job.jobId)) return undefined;
    const lastWordAt = Math.max(lease.lastHeartbeatAt, machine.silentSince);
    if (machine.heardAt - lastWordAt >= (2 / 3) * lease.leaseTtlMs) return true;
    return this.nowFn() - lastWordAt < 1.5 * lease.leaseTtlMs ? undefined : false;
  }

  /** A large message of this machine is still arriving, and what it says of its jobs may come after it. */
  private hearMoreOf(workerNodeId: string): void {
    const now = this.nowFn();
    const earlier = this.earlierVersions.get(workerNodeId);
    if (earlier) earlier.silentSince = now;
    this.db.query(`
      UPDATE mod_cluster_job_leases SET expires_at = ? + lease_ttl_ms
      WHERE worker_node_id = ? AND status IN ('active', 'paused') AND expires_at BETWEEN ? AND ? + lease_ttl_ms / 2
    `).run(now, workerNodeId, now, now);
  }

  /** The clock by which the jobs go was set. How much time each of them has left stays the same. */
  clockSetForward(by: number): void {
    this.db.query(`
      UPDATE mod_cluster_job_leases SET last_heartbeat_at = last_heartbeat_at + ?1, expires_at = expires_at + ?1 WHERE status IN ('active', 'paused')
    `).run(by);
    for (const [jobId, sent] of this.sending) this.sending.set(jobId, { ...sent, againAt: sent.againAt + by });
    for (const machine of this.earlierVersions.values()) {
      machine.heardAt += by;
      machine.silentSince += by;
    }
  }

  /** Gives every job, or one, more time to be heard of. */
  extendLeases(ms: number, jobId?: string): void {
    const until = this.nowFn() + ms;
    this.db.query(
      "UPDATE mod_cluster_job_leases SET expires_at = ? WHERE status IN ('active', 'paused') AND expires_at < ? AND (? IS NULL OR job_id = ?)",
    ).run(until, until, jobId ?? null, jobId ?? null);
  }

  /** The jobs this machine has stopped or given up whose machine has not said yet that it stopped them. */
  listPendingStops(ownerNodeId: string): JobLeaseRecord[] {
    return this.db.query<RawJobLeaseRow, [string]>(
      'SELECT * FROM mod_cluster_job_leases WHERE stop_pending = 1 AND owner_node_id = ? ORDER BY updated_at ASC',
    ).all(ownerNodeId).map(rowToJobLeaseRecord);
  }

  /** Nobody here waits for this job any more: its machine is to stop it when it can be reached. */
  requestStop(jobId: string): void {
    this.longFrames.forgetJob(jobId);
    this.forgetClaim(jobId);
    this.db.query(
      "UPDATE mod_cluster_job_leases SET stop_pending = 1, updated_at = ? WHERE job_id = ? AND status IN ('expired', 'failed')",
    ).run(this.nowFn(), jobId);
  }

  /** The Stop is done, or there is nobody left to tell it to. */
  settleStop(jobId: string): void {
    const lease = this.getLease(jobId);
    if (!lease?.stopPending) return;
    this.db.query('UPDATE mod_cluster_job_leases SET stop_pending = 0, updated_at = ? WHERE job_id = ?').run(this.nowFn(), jobId);
    for (const listener of [...this.stoppedListeners]) listener(lease);
  }

  /** Tell the machine that has the job once more to stop it. */
  repeatStop(lease: JobLeaseRecord, meshSender: Pick<MeshEnvelopeSenderPort, 'nodeId' | 'sendEnvelope'>): void {
    sendMeshExecutionFrame(meshSender, {
      kind: 'job.control',
      jobId: lease.jobId,
      sessionId: lease.sessionId,
      senderNodeId: lease.ownerNodeId,
      targetWorkerNodeId: lease.workerNodeId,
      fencingEpoch: lease.fencingEpoch,
      action: lease.controlState === 'interrupt' ? 'interrupt' : 'kill',
      issuedAt: this.nowFn(),
    }, lease.workerNodeId);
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
  }): JobLeaseRecord[] {
    const clauses: string[] = [];
    const params: string[] = [];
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
    return this.db
      .query<RawJobLeaseRow, string[]>(`SELECT * FROM mod_cluster_job_leases ${where} ORDER BY updated_at DESC, job_id ASC`)
      .all(...params)
      .map(rowToJobLeaseRecord);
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
            stop_pending = 0,
            result_due = 0,
            worker_session_id = NULL,
            updated_at = excluded.updated_at
        `)
        .run(jobId, sessionId, ownerNodeId, workerNodeId, nextEpoch, ttlMs, now, now, expiresAt, now);
      this.forgetClaim(jobId);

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
      this.expireLease(existing, now);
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

  private expireLease(lease: JobLeaseRecord, now: number): void {
    const { changes } = this.db
      .query("UPDATE mod_cluster_job_leases SET status = 'expired', updated_at = ? WHERE job_id = ? AND fencing_epoch = ? AND status IN ('active', 'paused')")
      .run(now, lease.jobId, lease.fencingEpoch);
    if (changes > 0) this.notifyExpired({ ...lease, status: 'expired', updatedAt: now });
  }

  private notifyExpired(lease: JobLeaseRecord): void {
    for (const listener of [...this.expiredListeners]) listener(lease);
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
    const expired = tx();
    for (const lease of expired) this.notifyExpired(lease);
    return expired;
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

    for (const listener of [...this.deltaListeners]) {
      listener(frame);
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
    // Whatever its end was there, the job this machine had stopped has ended.
    if (lease.stopPending && lease.workerNodeId === frame.workerNodeId && lease.fencingEpoch === frame.fencingEpoch) {
      this.settleStop(lease.jobId);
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
      this.expireLease(lease, now);
      return { accepted: false, reason: `Expired lease rejected for job.result on "${frame.jobId}"` };
    }

    const over: JobLeaseRecord = {
      ...lease,
      status: frame.ok ? 'completed' : 'failed',
      result: frame.result,
      error: frame.error,
      updatedAt: now,
    };
    this.longFrames.forgetJob(lease.jobId);
    // The lease ends when the listeners have stored what became of the job. If GoodVibes ends before that, the job is
    // still open when it runs again, and its machine sends the result once more.
    let isStored = false;
    try {
      for (const listener of [...this.resultListeners]) isStored = listener(frame, over) === true || isStored;
    } finally {
      this.forgetClaim(frame.jobId);
      const result = isStored || frame.result === undefined ? null : pack(frame.result);
      this.store(result, () => {
        this.db.query(`
          UPDATE mod_cluster_job_leases
          SET status = ?, result_json = ?, error = ?, updated_at = ?
          WHERE job_id = ? AND worker_node_id = ? AND fencing_epoch = ? AND status IN ('active', 'paused')
        `).run(over.status, result, frame.error ?? null, now, frame.jobId, frame.workerNodeId, frame.fencingEpoch);
      });
    }
    return { accepted: true, lease: over };
  }

  /** Gives a job to its machine; throws when that one does not take it. It goes there again after a lost link and a restart. */
  sendClaim(group: FrameSender, frame: JobClaimFrame): void {
    this.keepClaim(frame);
    try {
      this.passOnClaim(group, frame);
    } catch (err) {
      this.forgetClaim(frame.jobId);
      throw new Error(this.refusal(frame.workerNodeId, err));
    }
  }

  private passOnClaim(group: FrameSender, frame: JobClaimFrame): void {
    const { jobId, sessionId, workerNodeId, fencingEpoch } = frame;
    this.longFrames.send(group, frame, workerNodeId, {
      name: claimName(frame),
      jobId,
      fencingEpoch,
      onPiece: () => this.extendLeases(frame.leaseTtlMs, jobId),
      onArrived: () => {
        if (this.takesParts(workerNodeId)) {
          this.forgetClaim(jobId);
          return;
        }
        try {
          // That machine drops a long one that took more than 30 seconds, and says nothing of it.
          sendMeshExecutionFrame(group, { ...frame, method: ONLY_ASKED, params: {} }, workerNodeId);
          sendMeshExecutionFrame(group, {
            kind: 'job.control',
            jobId: ARRIVED + jobId,
            sessionId,
            senderNodeId: group.nodeId,
            targetWorkerNodeId: workerNodeId,
            fencingEpoch,
            action: 'interrupt',
            issuedAt: this.nowFn(),
          }, workerNodeId);
        } catch {
          // The link was lost. The job goes there again when it is back.
        }
      },
      onRefused: (err) => this.claimRefused(frame, err),
    });
  }

  private claimRefused({ jobId, sessionId, workerNodeId, fencingEpoch }: JobClaimFrame, err: FrameRefusedError): void {
    this.forgetClaim(jobId);
    this.completeJob({
      kind: 'job.result', jobId, sessionId, workerNodeId, fencingEpoch, ok: false, error: this.refusal(workerNodeId, err), finishedAt: this.nowFn(),
    });
  }

  /** Whether the machine of a job given away here has not said yet that the job arrived. */
  isUnconfirmed(jobId: string): boolean {
    return this.db.query('SELECT 1 FROM mod_cluster_job_claims WHERE job_id = ?').get(jobId) !== null;
  }

  /** Whether the machine of a job given away here has not all yet of the long text the job begins with. */
  isClaimOnTheWay(jobId: string): boolean {
    return this.db.query('SELECT 1 FROM mod_cluster_job_claims WHERE job_id = ? AND OCTET_LENGTH(claim) > ?').get(jobId, SHORT_FRAME_CHARS) !== null;
  }

  /** Sends one of the messages about a job. What was sent for the job before arrives before it. */
  sendAbout(group: FrameSender, job: { readonly jobId: string; readonly fencingEpoch: number }, frame: MeshExecutionFrame, nodeId: string, options?: LongFrameOptions): void {
    try {
      this.longFrames.send(group, frame, nodeId, { ...options, jobId: job.jobId, fencingEpoch: job.fencingEpoch });
    } catch (err) {
      throw new Error(this.refusal(nodeId, err));
    }
  }

  /** Sends something that has time, one after the other of its kind. Replies, Stop and signs of life get past it. */
  sendBeside(group: FrameSender, frame: MeshExecutionFrame, nodeId: string): void {
    try {
      this.longFrames.send(group, frame, nodeId, { jobId: frame.kind, hasTime: true });
    } catch (err) {
      throw new Error(this.refusal(nodeId, err));
    }
  }

  /**
   * The same for something that is only good for as long as the link is there: whoever sends it goes on by itself with the
   * next one. What goes in one lane waits for what is long before it, and gets past what is long in another.
   */
  sendWhileLinked(group: FrameSender, frame: GroupCopyFrame | GroupCallFrame, nodeId: string, lane = ''): void {
    if (group.waitingBytes && group.waitingBytes(nodeId) === undefined) throw new Error('The link to that machine was lost.');
    this.longFrames.send(group, frame, nodeId, { jobId: `${frame.kind} ${nodeId} ${lane}`, hasTime: true, isKept: true });
  }

  /** Whether that machine takes messages of any length; undefined until it has said so. */
  takesParts(nodeId: string): boolean | undefined {
    return this.longFrames.takesParts(nodeId);
  }

  private refusal(nodeId: string, err: unknown): string {
    const message = err instanceof Error ? err.message : String(err);
    return err instanceof FrameRefusedError ? `${this.labelOf(nodeId)} ${message}.` : message;
  }

  private forgetClaim(jobId: string): void {
    this.db.query('DELETE FROM mod_cluster_job_claims WHERE job_id = ?').run(jobId);
  }

  /** The machine is linked and says what it takes: it gets what has not arrived there. */
  private hear(group: FrameSender, nodeId: string, takesParts: boolean): void {
    if (this.longFrames.takesParts(nodeId) === takesParts) return;
    const now = this.nowFn();
    if (!takesParts) this.earlierVersions.set(nodeId, { heardAt: now, silentSince: now });
    this.longFrames.hear(group, nodeId, takesParts);
    const kept = this.db.query<RawJobLeaseRow & { readonly claim: string }, [string, string]>(`
      SELECT leases.*, claims.claim FROM mod_cluster_job_claims AS claims JOIN mod_cluster_job_leases AS leases USING (job_id)
      WHERE owner_node_id = ? AND worker_node_id = ? AND status IN ('active', 'paused', 'expired')
    `).all(group.nodeId, nodeId);
    for (const row of kept) {
      // What was given up here, or can't be read any more, is not begun, and goes on when that machine has it already.
      const frame: JobClaimFrame = (row.status === 'expired' ? undefined : readStored(row.claim) as JobClaimFrame | undefined) ?? {
        kind: 'job.claim',
        jobId: row.job_id,
        sessionId: row.session_id,
        ownerNodeId: row.owner_node_id,
        workerNodeId: row.worker_node_id,
        fencingEpoch: row.fencing_epoch,
        leaseTtlMs: row.lease_ttl_ms,
        method: ONLY_ASKED,
        params: {},
        issuedAt: row.claimed_at,
      };
      try {
        this.passOnClaim(group, frame);
      } catch (err) {
        // Otherwise the link was lost again.
        if (err instanceof FrameRefusedError) this.claimRefused(frame, err);
      }
    }
  }

  /** Sends a result to the machine that waits for it. */
  sendResult(group: FrameSender, ownerNodeId: string, frame: JobResultFrame): void {
    const tries = (this.sending.get(frame.jobId)?.tries ?? 0) + 1;
    const now = this.nowFn();
    this.sending.set(frame.jobId, { ownerNodeId, tries, againAt: now + Math.min(SEND_AGAIN_MS * 2 ** (tries - 1), MAX_DATAGRAM_SKEW_MS) });
    // It holds all that was still to come of the job.
    this.longFrames.forget(frame.jobId);
    try {
      this.longFrames.send(group, frame, ownerNodeId, { name: resultName(frame), jobId: frame.jobId, fencingEpoch: frame.fencingEpoch, isKept: true });
    } catch (err) {
      // That machine gets it once it is updated.
      if (err instanceof FrameRefusedError) this.sending.set(frame.jobId, { ownerNodeId, tries, againAt: Infinity });
      throw err;
    }
  }

  /** Sends the results once more that this machine may not have got, each when it is time for it. */
  repeatResults(group: FrameSender, ownerNodeId: string): void {
    const now = this.nowFn();
    const due = this.db.query<{ job_id: string; fencing_epoch: number }, [string, string]>(`
      SELECT job_id, fencing_epoch FROM mod_cluster_job_leases
      WHERE result_due = 1 AND owner_node_id = ? AND worker_node_id = ? AND status IN ('completed', 'failed') ORDER BY updated_at
    `).all(ownerNodeId, group.nodeId);
    this.longFrames.repeat(group, ownerNodeId);
    for (const { job_id, fencing_epoch } of due) {
      if (now < (this.sending.get(job_id)?.againAt ?? 0)) continue;
      if (this.longFrames.isOnTheWay(resultName({ jobId: job_id, fencingEpoch: fencing_epoch }))) continue;
      const lease = this.getLease(job_id);
      try {
        if (lease) this.sendResult(group, ownerNodeId, resultOf(lease));
      } catch {
        // The link was lost, or the machine has an earlier version, for which this result is too long.
      }
    }
  }

  /** What was on its way to this machine is lost. */
  linkLost(nodeId: string): void {
    this.longFrames.lost(nodeId);
    this.earlierVersions.delete(nodeId);
    for (const [jobId, { ownerNodeId }] of this.sending) if (ownerNodeId === nodeId) this.sending.delete(jobId);
  }

  /** A part of a long message of that machine. It says that the machine still has the job the message is about. */
  private takePart(group: MeshEnvelopeSenderPort, senderId: string, part: FramePartFrame): void {
    const { jobId, fencingEpoch } = part;
    if (typeof jobId === 'string' && typeof fencingEpoch === 'number') {
      const job = { jobId, workerNodeId: senderId, fencingEpoch };
      this.takeUpLate(job);
      const lease = this.getLease(jobId);
      const isOpen = (lease?.status === 'active' || lease?.status === 'paused')
        && lease.workerNodeId === senderId && lease.fencingEpoch === fencingEpoch;
      if (isOpen) {
        this.extendLeases(lease.leaseTtlMs, jobId);
      } else if (part.frameKind === 'job.result') {
        // Nobody waits for it here any more.
        this.longFrames.forgetJob(jobId);
        this.confirmResult(group, job);
        return;
      }
    }
    this.longFrames.receive(group, senderId, part, (frame) => {
      if (frame.kind === 'job.claim' || frame.kind === 'session.delta' || frame.kind === 'memory.delta') this.onLongFrame?.(senderId, frame);
      else this.dispatchInboundFrame(group, senderId, frame);
    });
  }

  /** Gives a job up whose machine does not come back. */
  giveUp(jobId: string): void {
    this.longFrames.forgetJob(jobId);
    const lease = this.getLease(jobId);
    // Those who hear of it still ask whether the job had arrived there.
    if (lease) this.expireLease(lease, this.nowFn());
    this.forgetClaim(jobId);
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
    readonly steerId?: string | undefined;
    readonly isByUser?: boolean | undefined;
    readonly readFrom?: JobControlFrame['readFrom'];
    readonly reason?: string | undefined;
    readonly meshSender?: FrameSender | undefined;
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


    const frame: JobControlFrame = {
      kind: 'job.control',
      jobId: lease.jobId,
      sessionId: lease.sessionId,
      senderNodeId,
      targetWorkerNodeId: lease.workerNodeId,
      fencingEpoch: lease.fencingEpoch,
      action: input.action,
      ...(input.steerMessage !== undefined ? { steerMessage: input.steerMessage.trim() } : {}),
      ...(input.steerId !== undefined ? { steerId: input.steerId } : {}),
      ...(input.isByUser ? { isByUser: true } : {}),
      ...(input.readFrom?.length ? { readFrom: input.readFrom } : {}),
      ...(input.reason !== undefined ? { reason: input.reason.trim() } : {}),
      issuedAt: now,
    };

    let nextStatus: JobLeaseStatus = lease.status;
    if (input.action === 'pause') nextStatus = 'paused';
    else if (input.action === 'resume') nextStatus = 'active';
    else if (isCancellation) nextStatus = 'cancelled';
    if (isCancellation) {
      this.longFrames.forgetJob(lease.jobId);
      this.forgetClaim(lease.jobId);
    }

    const updateRes = isCancellation
      ? this.db
          .query(`
            UPDATE mod_cluster_job_leases
            SET status = ?, control_state = ?, stop_pending = 1, updated_at = ?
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

    if (input.meshSender && input.action === 'steer') {
      this.sendAbout(input.meshSender, lease, frame, lease.workerNodeId, {
        onRefused: (err) => {
          for (const listener of [...this.deltaListeners]) {
            listener({
              kind: 'job.delta',
              jobId: lease.jobId,
              sessionId: lease.sessionId,
              workerNodeId: lease.workerNodeId,
              fencingEpoch: lease.fencingEpoch,
              seq: now,
              deltaKind: 'status',
              content: '',
              metadata: { notTaken: this.refusal(lease.workerNodeId, err) },
              sentAt: now,
            });
          }
        },
      });
    } else if (input.meshSender) {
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
    const isCancellation = frame.action === 'kill' || frame.action === 'interrupt';
    // The work here may still go on after its lease has run out, and a Stop ends it all the same.
    const isOpen = lease.status === 'active' || lease.status === 'paused' || (isCancellation && lease.status === 'expired');
    if (!isOpen) {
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
          .query("UPDATE mod_cluster_job_leases SET status = ?, control_state = ?, updated_at = ? WHERE job_id = ? AND fencing_epoch = ? AND status IN ('active', 'paused', 'expired')")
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
      const earlier = this.earlierVersions.get(env.senderId);
      if (earlier) earlier.heardAt = this.nowFn();
      if (env.kind === MESH_EXECUTION_CHUNK_KIND) {
        this.hearMoreOf(env.senderId);
        const frameKind = extractMeshChunkFrameKind(env.payload);
        if (!frameKind || !JOB_LEASE_CHUNK_FRAME_KINDS.has(frameKind)) {
          return;
        }
        const res = this.chunkAssembler.ingest(env.senderId, env.payload);
        if (res.status === 'complete') {
          this.dispatchInboundFrame(group, env.senderId, res.frame);
        }
        return;
      }
      if (!env.payload || typeof env.payload !== 'object' || Array.isArray(env.payload)) return;
      if (env.kind === 'node.heartbeat') {
        this.hear(group, env.senderId, (env.payload as Record<string, unknown>)['takesParts'] === true);
      } else if (isMeshExecutionFrameKind(env.kind)) {
        this.dispatchInboundFrame(group, env.senderId, env.payload as MeshExecutionFrame);
      }
    });
  }

  private dispatchInboundFrame(group: MeshEnvelopeSenderPort, senderId: string, frame: MeshExecutionFrame): void {
    switch (frame.kind) {
      case 'job.heartbeat':
        if (frame.workerNodeId === senderId) {
          this.forgetClaim(frame.jobId);
          this.takeUpLate(frame);
          if (!this.renewHeartbeat(frame).ok) break;
          for (const listener of [...this.heartbeatListeners]) listener(frame);
        }
        break;
      case 'job.delta':
        if (frame.workerNodeId === senderId) {
          this.recordDelta(frame);
        }
        break;
      case 'job.result':
        if (frame.workerNodeId === senderId && typeof frame.jobId === 'string') {
          if (frame.jobId.startsWith(ARRIVED)) {
            this.forgetClaim(frame.jobId.slice(ARRIVED.length));
            const earlier = this.earlierVersions.get(senderId);
            if (earlier) earlier.silentSince = this.nowFn();
            break;
          }
          this.forgetClaim(frame.jobId);
          const isTooSlow = this.earlierVersions.has(senderId) && this.getLease(frame.jobId)?.status !== 'expired';
          this.takeUpLate(frame);
          this.completeJob(typeof frame.error === 'string' && frame.error.includes(ONLY_ASKED) ? {
            ...frame,
            error: isTooSlow
              ? 'It was not begun. The version of GoodVibes there takes a long text only when it arrives within 30 seconds. Update GoodVibes there.'
              : 'It was not begun, because the link was lost before it arrived there.',
          } : frame);
          this.confirmResult(group, frame);
        }
        break;
      case 'job.received': {
        const lease = this.getLease(frame.jobId);
        if (frame.ownerNodeId === senderId && lease?.ownerNodeId === senderId && lease.fencingEpoch === frame.fencingEpoch) {
          this.forgetResult(frame);
        }
        break;
      }
      case 'job.control':
        if (frame.senderNodeId === senderId) {
          // It may be for a job that has not all arrived yet.
          if (frame.action === 'kill' || frame.action === 'interrupt') this.longFrames.forgetJob(frame.jobId);
          this.handleControlFrame(frame);
        }
        break;
      case 'mesh.frame.part':
        this.takePart(group, senderId, frame);
        break;
      case 'mesh.frame.next': {
        // That machine has a further part of what goes there, so it is there for the job.
        const jobId = this.longFrames.next(group, senderId, frame);
        if (jobId !== undefined) this.extendLeases(this.defaultLeaseTtlMs, jobId);
        break;
      }
      case 'group.copy':
        this.onCopy?.(senderId, frame);
        break;
      case 'group.call':
        this.onCall?.(senderId, frame);
        break;
      case 'job.claim':
      case 'session.delta':
      case 'memory.delta':
        break;
    }
  }

  /** A machine that could not be reached in time says that it still has a job, or how it ended. */
  private takeUpLate(frame: { readonly jobId: string; readonly workerNodeId: string; readonly fencingEpoch: number }): void {
    const lease = typeof frame.jobId === 'string' ? this.getLease(frame.jobId) : null;
    if (!lease || lease.workerNodeId !== frame.workerNodeId || lease.fencingEpoch !== frame.fencingEpoch || lease.stopPending) return;
    const now = this.nowFn();
    const isLate = lease.status === 'expired'
      ? this.takesUpAgain?.(lease) === true
      : (lease.status === 'active' || lease.status === 'paused') && lease.expiresAt <= now;
    if (!isLate) return;
    this.db.query(
      "UPDATE mod_cluster_job_leases SET status = CASE status WHEN 'expired' THEN 'active' ELSE status END, error = NULL, expires_at = ? + lease_ttl_ms, updated_at = ? WHERE job_id = ?",
    ).run(now, now, lease.jobId);
  }

  /** Whatever became of the result here, sending it once more would change nothing. */
  private confirmResult(group: MeshEnvelopeSenderPort, frame: { readonly jobId: string; readonly workerNodeId: string; readonly fencingEpoch: number }): void {
    if (typeof frame.jobId !== 'string') return;
    try {
      sendMeshExecutionFrame(group, {
        kind: 'job.received',
        jobId: frame.jobId,
        ownerNodeId: group.nodeId,
        fencingEpoch: frame.fencingEpoch,
        sentAt: this.nowFn(),
      }, frame.workerNodeId);
    } catch {
      // The worker sends its result again, and that one is answered.
    }
  }
}
