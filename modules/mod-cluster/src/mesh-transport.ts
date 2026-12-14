import { Database } from 'bun:sqlite';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { ServerWebSocket } from 'bun';
import { resolveSafeServiceDestination, type DnsLookupFn } from '@goodvibes/sandbox';
import {
  authorityDigest,
  authorityEntryKey,
  authorityHead,
  buildSignedAuthorityDelta,
  compareMemberSlotPriority,
  isEffectivelyRevoked,
  isLogicalMemberActive,
  isLogicalMemberRevoked,
  isPrototypeAuthorityKey,
  isValidAuthorityEntry,
  issueAuthorityEntry,
  logicalMemberNodeId,
  memberEntriesForNode as authorityMemberEntriesForNode,
  revokeAuthorityEntry,
  selectAuthoritativeMemberSlot,
  verifyAndApplyAuthorityDelta,
  type AuthorityDocument,
  type AuthorityEntry,
  type AuthorityHead,
  type AuthorityKind,
  type SignedAuthorityDelta,
} from './authority-record.ts';
import { createSystemClusterClock, type ClusterClock } from './clock.ts';
import {
  ALLOWED_HELD_CONFIG_EDIT_KEYS,
  assertNoRawSecretInReplica,
  assertReplicableConfigSecretKey,
  classifyConfigPath,
  ConfigSnapshotTransfers,
  encodeConfigSnapshotChunks,
  isReplicableConfigSecretKey,
  isValidConfigSnapshotChunk,
  mergeConfigReplica,
  normalizeConfigReplicaEntry,
  openReplicatedSecretForMember,
  sealReplicatedSecretForMembers,
  type ConfigReplicaEntry,
  type ConfigReplicaState,
  type HeldConfigEdit,
  type SealedConfigSecretBundle,
} from './config-replication.ts';
import {
  CLUSTER_ROLE_NAMES,
  clusterRoleGate,
  clusterRoleSurface,
  ClusterRoles,
  ElectionNode,
  isValidElectionMessage,
  surfaceIdFor,
  surfaceLabel,
  type ClusterConsumerGate,
  type ClusterRoleName,
  type ElectionMessage,
  type SurfaceElectionSnapshot,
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
  isValidSymmetricGroupKey,
  isValidX25519KeyPair,
  isValidX25519PublicPem,
  keyCommitment,
  secretsMatch,
  signWithIdentity,
  verifyWithIdentity,
  type NodeKeyBundle,
  type NodePublicKeys,
} from './group-crypto.ts';
import {
  canonicalJson,
  ClusterKeyring,
  MAX_DATAGRAM_SKEW_MS,
  MAX_ENVELOPE_BYTES,
  type ClusterEnvelope,
  type KeyEpochEntry,
  type WireClusterEnvelope,
} from './protocol-envelope.ts';

/**
 * Authenticated Cluster Mesh Transport & Group Runtime lifted from
 * v3 `platform/cluster/{group-runtime,group-operations,group-admissions,group-key-rotation,group-transport,memory-transport}.ts`.
 *
 * - Authenticated `ClusterEnvelope` routing over pluggable `ClusterTransport` (`MemoryClusterTransport` + `WsMeshTransport`).
 * - Join admission via async `scrypt` join-key verifier + per-sender refusal rate limit.
 * - `forget(memberNodeId)`: terminally tombstones member with `removedUnder` join-key fingerprint AND immediately
 *   rotates symmetric group key epoch sealed ONLY for remaining active members (forgotten member cannot read new traffic).
 * - `rejoin` after being forgotten requires a fresh rotated join key (proving `removedUnder` changed).
 * - Persists identity, authority CRDT, config replica, held pre-sync edits, and group meta in SQLite,
 *   and stores private key material in `secretStore` under `GOODVIBES_CLUSTER_GROUP_MATERIAL`.
 */

export type ClusterSecretScope = 'daemon-needed' | 'surface-local';

export interface ClusterSecretStore {
  get(key: string): string | null;
  set(key: string, value: string, scope?: ClusterSecretScope): void;
  delete(key: string): boolean;
}

/** Ephemeral in-memory secret store used ONLY when no external encrypted vault is injected (never touches SQLite). */
export function createEphemeralClusterSecretStore(): ClusterSecretStore {
  const map = new Map<string, string>();
  return {
    get: (key) => map.get(key) ?? null,
    set: (key, value) => {
      map.set(key, value);
    },
    delete: (key) => map.delete(key),
  };
}

export interface InboundAuthAttempt {
  readonly connId: string;
  readonly claimedPeerId: string;
  readonly challenge: string;
  readonly raw: string;
}

export interface InboundAuthDecision {
  readonly authenticated: boolean;
  readonly peerId?: string | undefined;
  readonly consumed: boolean;
  /** When true, drop the frame without counting toward pre-auth disconnect (e.g. local node has not joined a group yet). */
  readonly deferClose?: boolean | undefined;
}

export type InboundPeerAuthenticator = (attempt: InboundAuthAttempt) => InboundAuthDecision;

export interface ClusterTransport {
  send(peerId: string | '*', rawEnvelope: string): void;
  onMessage(handler: (fromPeerId: string, rawEnvelope: string) => void): () => void;
  close(): void;
  setInboundAuthenticator?(authenticator: InboundPeerAuthenticator | null): void;
  revokePeerAuth?(peerId: string): void;
  revokeAllPeers?(): void;
  rechallengeUnauthenticatedPeers?(): void;
  isOutboundPeer?(peerId: string): boolean;
}

export class MemoryClusterMesh {
  private readonly nodes = new Map<string, Set<(fromPeerId: string, raw: string) => void>>();
  private readonly partitions = new Set<string>();

  private partitionKey(a: string, b: string): string {
    return a < b ? `${a}|${b}` : `${b}|${a}`;
  }

  setPartition(nodeA: string, nodeB: string, partitioned: boolean): void {
    const key = this.partitionKey(nodeA, nodeB);
    if (partitioned) this.partitions.add(key);
    else this.partitions.delete(key);
  }

  attach(nodeId: string): ClusterTransport {
    const listeners = this.nodes.get(nodeId) ?? new Set();
    this.nodes.set(nodeId, listeners);
    let closed = false;
    return {
      send: (peerId, raw) => {
        if (closed) return;
        if (peerId === '*') {
          for (const [targetId, set] of [...this.nodes.entries()]) {
            if (closed) break;
            if (targetId === nodeId) continue;
            if (this.partitions.has(this.partitionKey(nodeId, targetId))) continue;
            for (const fn of [...set]) {
              if (closed || this.nodes.get(targetId) !== set) break;
              try {
                fn(nodeId, raw);
              } catch {
                // isolate individual listener errors
              }
            }
          }
          return;
        }
        if (this.partitions.has(this.partitionKey(nodeId, peerId))) return;
        const set = this.nodes.get(peerId);
        if (!set) return;
        for (const fn of [...set]) {
          if (closed || this.nodes.get(peerId) !== set) break;
          try {
            fn(nodeId, raw);
          } catch {
            // isolate individual listener errors
          }
        }
      },
      onMessage: (handler) => {
        if (closed) return () => {};
        listeners.add(handler);
        return () => {
          listeners.delete(handler);
        };
      },
      close: () => {
        if (closed) return;
        closed = true;
        listeners.clear();
        if (this.nodes.get(nodeId) === listeners) {
          this.nodes.delete(nodeId);
        }
      },
    };
  }
}

export interface WsMeshPeerConfig {
  readonly peerId: string;
  readonly url: string;
}

export interface WsMeshListenOptions {
  readonly host?: string | undefined;
  readonly port?: number | undefined;
  readonly localNodeId?: string | undefined;
}

export interface WsMeshListeningInfo {
  readonly host: string;
  readonly port: number;
  readonly url: string;
}

export interface WsLikeSocket {
  readonly readyState: number;
  send(data: string): void;
  close(): void;
  addEventListener(type: string, listener: (ev: { readonly data?: unknown }) => void): void;
}

export const MAX_WIRE_FRAME_BYTES = MAX_ENVELOPE_BYTES * 4; // 128 KiB hard ceiling for signed authority deltas + sealed epochs
export const MAX_INBOUND_SOCKETS = 64;
export const DEFAULT_PRE_AUTH_TIMEOUT_MS = 15_000;
const MAX_HELLO_REPLIES_PER_CONN = 5;
const MAX_AUTH_FAILURES_PER_CONN = 5;
const MAX_CANDIDATE_NODE_ID_LENGTH = 128;
const MAX_FORGET_NODE_ID_LENGTH = 256;
const MAX_WAIT_FOR_OPEN_MS = 2_147_483_647;
const MAX_ADMISSION_FAILURE_KEYS = 1024;

const ALLOWED_AUTHORITY_SIGNED_FRAME_KEYS: ReadonlySet<string> = new Set(['kind', 'delta']);
const ALLOWED_MESH_CHALLENGE_FRAME_KEYS: ReadonlySet<string> = new Set(['kind', 'challenge']);
const ALLOWED_MESH_HELLO_FRAME_KEYS: ReadonlySet<string> = new Set(['kind']);

function findUnexpectedOwnProperty(obj: Record<string, unknown>, allowed: ReadonlySet<string>): string | null {
  for (const key of Object.getOwnPropertyNames(obj)) {
    if (!allowed.has(key)) {
      return key;
    }
  }
  return null;
}

function validateMeshNodeId(raw: unknown, label: string): string {
  if (typeof raw !== 'string') {
    throw new Error(`${label} must be a string`);
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new Error(`${label} cannot be empty`);
  }
  if (raw !== trimmed) {
    throw new Error(`${label} must not have leading or trailing whitespace`);
  }
  if (raw.length > MAX_CANDIDATE_NODE_ID_LENGTH) {
    throw new Error(`${label} exceeds maximum length (${MAX_CANDIDATE_NODE_ID_LENGTH} characters)`);
  }
  if (raw === '*') {
    throw new Error(`${label} must not be reserved wildcard "*"`);
  }
  if (raw.startsWith('*@') || raw.includes('@')) {
    throw new Error(`${label} must not contain reserved "@" delimiter`);
  }
  if (isPrototypeAuthorityKey(raw)) {
    throw new Error(`${label} "${raw}" is a reserved prototype key`);
  }
  return raw;
}

function isValidTransportPeerId(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || raw !== trimmed) return false;
  if (raw.length > MAX_CANDIDATE_NODE_ID_LENGTH) return false;
  if (raw === '*' || raw.startsWith('*@') || raw.includes('@')) return false;
  if (isPrototypeAuthorityKey(raw)) return false;
  return true;
}

export interface WsMeshTransportOptions {
  readonly preAuthTimeoutMs?: number | undefined;
  readonly nowFn?: (() => number) | undefined;
}

interface InboundPeerSocketData {
  readonly connId: string;
  readonly peerId: string;
  readonly challenge: string;
  readonly connectedAt: number;
  authenticated: boolean;
  verifiedPeerId: string | null;
  helloReplies: number;
  authFailures: number;
}

/**
 * Real Loopback/LAN WebSocket Cluster Mesh Server & Peer Client:
 * - Validates every outbound peer URL through `@goodvibes/sandbox` (`resolveSafeServiceDestination`),
 *   blocking embedded credentials, cloud metadata endpoints/DNS rebinds while permitting loopback & LAN peers.
 * - Enforces bounded wire frame sizes (`MAX_WIRE_FRAME_BYTES`) and bounded inbound socket caps (`MAX_INBOUND_SOCKETS`).
 * - Keys inbound sockets by unique connection ID so unauthenticated `?peerId=` probes can never evict live peers.
 * - Gates inbound sockets on per-connection Ed25519 challenge-response peer authentication before allowing
 *   ANY outbound broadcast (`*`) or targeted delivery to that socket.
 * - Wraps every `ws.send(...)` in `try/catch` and cleanly prunes broken sockets so one dead peer never aborts broadcasts.
 */
export class WsMeshTransport implements ClusterTransport {
  private readonly outboundSockets = new Map<string, WsLikeSocket>();
  private readonly inboundSockets = new Map<string, ServerWebSocket<InboundPeerSocketData>>();
  private readonly listeners = new Set<(fromPeerId: string, raw: string) => void>();
  private readonly authListeners = new Set<(peerId: string) => void>();
  private inboundAuthenticator: InboundPeerAuthenticator | null = null;
  private server: ReturnType<typeof Bun.serve<InboundPeerSocketData>> | null = null;
  private listeningInfo: WsMeshListeningInfo | null = null;
  private localNodeId: string | null = null;
  private closed = false;
  private droppedOversizedFrames = 0;
  private readonly preAuthTimeoutMs: number;
  private readonly nowFn: () => number;
  private preAuthPruneTimer: ReturnType<typeof setInterval> | null = null;
  private resetEpoch = 0;
  private peerConnectSeq = 0;
  private readonly peerConnectEpochs = new Map<string, number>();

  constructor(
    private readonly wsFactory: (url: string) => WsLikeSocket = (url) => new WebSocket(url) as unknown as WsLikeSocket,
    private readonly dnsLookupFn?: DnsLookupFn,
    options?: WsMeshTransportOptions,
  ) {
    const rawTimeout = options?.preAuthTimeoutMs;
    this.preAuthTimeoutMs =
      typeof rawTimeout === 'number' && Number.isFinite(rawTimeout) && rawTimeout >= 1
        ? Math.floor(rawTimeout)
        : DEFAULT_PRE_AUTH_TIMEOUT_MS;
    this.nowFn = options?.nowFn ?? (() => Date.now());
  }

  setInboundAuthenticator(authenticator: InboundPeerAuthenticator | null): void {
    this.inboundAuthenticator = authenticator;
  }

  onPeerAuthenticated(handler: (peerId: string) => void): () => void {
    this.authListeners.add(handler);
    return () => {
      this.authListeners.delete(handler);
    };
  }

  revokePeerAuth(peerId: string): void {
    this.peerConnectEpochs.delete(peerId);
    const out = this.outboundSockets.get(peerId);
    if (out) {
      this.outboundSockets.delete(peerId);
      try {
        out.close();
      } catch {
        // ignore
      }
    }
    for (const [connId, ws] of [...this.inboundSockets.entries()]) {
      if (ws.data.verifiedPeerId === peerId || (!ws.data.authenticated && ws.data.peerId === peerId)) {
        ws.data.authenticated = false;
        ws.data.verifiedPeerId = null;
        this.inboundSockets.delete(connId);
        try {
          ws.close(1008, 'Peer revoked');
        } catch {
          // ignore
        }
      }
    }
  }

  /**
   * Close and clear ALL outbound and inbound peer sockets (resetting inbound auth state)
   * while keeping the listening HTTP/WS server alive for subsequent group creation/join.
   */
  revokeAllPeers(): void {
    this.resetEpoch += 1;
    this.peerConnectEpochs.clear();
    for (const [peerId, ws] of [...this.outboundSockets.entries()]) {
      this.outboundSockets.delete(peerId);
      try {
        ws.close();
      } catch {
        // ignore
      }
    }
    this.outboundSockets.clear();
    for (const [connId, ws] of [...this.inboundSockets.entries()]) {
      ws.data.authenticated = false;
      ws.data.verifiedPeerId = null;
      this.inboundSockets.delete(connId);
      try {
        ws.close(1008, 'Group session reset');
      } catch {
        // ignore
      }
    }
    this.inboundSockets.clear();
  }

  /**
   * Close (`1008`, `'auth-timeout'`) and remove any unauthenticated inbound sockets that have
   * exceeded `preAuthTimeoutMs` without completing Ed25519 challenge-response authentication.
   */
  pruneStaleUnauthenticatedSockets(now: number = this.nowFn()): number {
    let pruned = 0;
    for (const [connId, ws] of [...this.inboundSockets.entries()]) {
      if (ws.data.authenticated) continue;
      if (
        ws.readyState !== 1 ||
        now < ws.data.connectedAt ||
        now - ws.data.connectedAt >= this.preAuthTimeoutMs
      ) {
        this.inboundSockets.delete(connId);
        pruned += 1;
        try {
          ws.close(1008, 'auth-timeout');
        } catch {
          // ignore
        }
      }
    }
    return pruned;
  }

  isOutboundPeer(peerId: string): boolean {
    const ws = this.outboundSockets.get(peerId);
    return ws !== undefined && ws.readyState === 1;
  }

  rechallengeUnauthenticatedPeers(): void {
    if (this.closed) return;
    for (const [connId, ws] of [...this.inboundSockets.entries()]) {
      if (!ws.data.authenticated && ws.readyState === 1) {
        this.safeSendInbound(connId, ws, JSON.stringify({ kind: 'mesh.challenge', challenge: ws.data.challenge }));
      }
    }
  }

  private safeSendOutbound(peerId: string, ws: WsLikeSocket, rawEnvelope: string): boolean {
    if (ws.readyState !== 1) return false;
    try {
      ws.send(rawEnvelope);
      return true;
    } catch {
      if (this.outboundSockets.get(peerId) === ws) {
        this.outboundSockets.delete(peerId);
      }
      try {
        ws.close();
      } catch {
        // ignore
      }
      return false;
    }
  }

  private safeSendInbound(connId: string, ws: ServerWebSocket<InboundPeerSocketData>, rawEnvelope: string): boolean {
    if (ws.readyState !== 1) return false;
    try {
      ws.send(rawEnvelope);
      return true;
    } catch {
      ws.data.authenticated = false;
      ws.data.verifiedPeerId = null;
      if (this.inboundSockets.get(connId) === ws) {
        this.inboundSockets.delete(connId);
      }
      try {
        ws.close();
      } catch {
        // ignore
      }
      return false;
    }
  }

  /** Start a real loopback/LAN WebSocket mesh server (`port: 0` selects an ephemeral OS port). */
  listen(options?: WsMeshListenOptions): WsMeshListeningInfo {
    if (this.closed) throw new Error('WsMeshTransport is closed');
    if (this.server && this.listeningInfo) return this.listeningInfo;
    const host = options?.host?.trim() || '127.0.0.1';
    const port = options?.port ?? 0;
    if (typeof port !== 'number' || !Number.isInteger(port) || port < 0 || port > 65535) {
      throw new Error(`Invalid cluster mesh listen port: ${String(port)}`);
    }
    const validatedLocalNodeId =
      options?.localNodeId !== undefined
        ? validateMeshNodeId(options.localNodeId, 'Cluster mesh localNodeId')
        : null;
    if (validatedLocalNodeId !== null) {
      this.localNodeId = validatedLocalNodeId;
    }

    const self = this;
    const server = Bun.serve<InboundPeerSocketData>({
      hostname: host,
      port,
      fetch(req, srv) {
        if (self.closed) {
          return new Response('Service Unavailable', { status: 503 });
        }
        const parsed = new URL(req.url);
        if (parsed.pathname !== '/mesh' && parsed.pathname !== '/') {
          return new Response('Not Found', { status: 404 });
        }
        self.pruneStaleUnauthenticatedSockets();
        if (self.inboundSockets.size >= MAX_INBOUND_SOCKETS) {
          return new Response('Too Many Connections', { status: 503 });
        }
        const connId = randomUUID();
        const rawRemotePeerId = parsed.searchParams.get('peerId');
        const remotePeerId = isValidTransportPeerId(rawRemotePeerId)
          ? rawRemotePeerId
          : `inbound_${connId.slice(0, 8)}`;
        const challenge = randomBytes(16).toString('base64url');
        const upgraded = srv.upgrade(req, {
          data: {
            connId,
            peerId: remotePeerId,
            challenge,
            connectedAt: self.nowFn(),
            authenticated: false,
            verifiedPeerId: null,
            helloReplies: 0,
            authFailures: 0,
          },
        });
        if (upgraded) return undefined;
        return new Response('WebSocket upgrade required', { status: 426 });
      },
      websocket: {
        maxPayloadLength: MAX_WIRE_FRAME_BYTES,
        open(ws) {
          self.pruneStaleUnauthenticatedSockets();
          if (self.closed || self.inboundSockets.size >= MAX_INBOUND_SOCKETS) {
            try {
              ws.close(1013, 'Connection capacity reached or transport closed');
            } catch {
              // ignore
            }
            return;
          }
          self.inboundSockets.set(ws.data.connId, ws);
          self.safeSendInbound(
            ws.data.connId,
            ws,
            JSON.stringify({ kind: 'mesh.challenge', challenge: ws.data.challenge }),
          );
        },
        message(ws, rawMessage) {
          if (self.closed) return;
          if (!self.inboundSockets.has(ws.data.connId)) return;
          const text = typeof rawMessage === 'string'
            ? rawMessage
            : Buffer.from(rawMessage).toString('utf8');
          if (Buffer.byteLength(text, 'utf8') > MAX_WIRE_FRAME_BYTES) {
            self.droppedOversizedFrames += 1;
            ws.data.authenticated = false;
            ws.data.verifiedPeerId = null;
            self.inboundSockets.delete(ws.data.connId);
            try {
              ws.close(1009, 'Frame exceeds MAX_WIRE_FRAME_BYTES');
            } catch {
              // ignore
            }
            return;
          }
          if (!ws.data.authenticated) {
            try {
              const maybeHello = JSON.parse(text) as Record<string, unknown> | null;
              if (maybeHello && typeof maybeHello === 'object' && !Array.isArray(maybeHello) && maybeHello.kind === 'mesh.hello') {
                if (findUnexpectedOwnProperty(maybeHello, ALLOWED_MESH_HELLO_FRAME_KEYS) !== null) {
                  ws.data.authFailures += 1;
                  if (ws.data.authFailures >= MAX_AUTH_FAILURES_PER_CONN) {
                    self.inboundSockets.delete(ws.data.connId);
                    try {
                      ws.close(1008, 'Malformed mesh.hello frame');
                    } catch {
                      // ignore
                    }
                  }
                  return;
                }
                if (ws.data.helloReplies < MAX_HELLO_REPLIES_PER_CONN) {
                  ws.data.helloReplies += 1;
                  self.safeSendInbound(
                    ws.data.connId,
                    ws,
                    JSON.stringify({ kind: 'mesh.challenge', challenge: ws.data.challenge }),
                  );
                } else {
                  ws.data.authFailures += 1;
                  if (ws.data.authFailures >= MAX_AUTH_FAILURES_PER_CONN) {
                    self.inboundSockets.delete(ws.data.connId);
                    try {
                      ws.close(1008, 'Too many unauthenticated mesh.hello frames');
                    } catch {
                      // ignore
                    }
                  }
                }
                return;
              }
            } catch {
              // handled below
            }
            if (self.inboundAuthenticator) {
              let decision: InboundAuthDecision;
              try {
                decision = self.inboundAuthenticator({
                  connId: ws.data.connId,
                  claimedPeerId: ws.data.peerId,
                  challenge: ws.data.challenge,
                  raw: text,
                });
              } catch {
                decision = { authenticated: false, consumed: true };
              }
              if (self.closed || self.inboundSockets.get(ws.data.connId) !== ws) {
                return;
              }
              if (decision.authenticated && typeof decision.peerId === 'string' && decision.peerId.length > 0) {
                for (const [existingConnId, existingWs] of [...self.inboundSockets.entries()]) {
                  if (
                    existingConnId !== ws.data.connId &&
                    existingWs.data.authenticated &&
                    existingWs.data.verifiedPeerId === decision.peerId
                  ) {
                    existingWs.data.authenticated = false;
                    existingWs.data.verifiedPeerId = null;
                    self.inboundSockets.delete(existingConnId);
                    try {
                      existingWs.close(1000, 'Superseded by newer authenticated connection');
                    } catch {
                      // ignore
                    }
                  }
                }
                ws.data.authenticated = true;
                ws.data.verifiedPeerId = decision.peerId;
                ws.data.authFailures = 0;
                for (const fn of [...self.authListeners]) {
                  try {
                    fn(decision.peerId);
                  } catch {
                    // isolate auth listener errors
                  }
                }
                if (
                  self.closed ||
                  self.inboundSockets.get(ws.data.connId) !== ws ||
                  !ws.data.authenticated
                ) {
                  return;
                }
                if (decision.consumed) return;
              } else {
                if (!decision.deferClose) {
                  ws.data.authFailures += 1;
                  if (ws.data.authFailures >= MAX_AUTH_FAILURES_PER_CONN) {
                    self.inboundSockets.delete(ws.data.connId);
                    try {
                      ws.close(1008, 'Authentication failed');
                    } catch {
                      // ignore
                    }
                  }
                }
                // NEVER forward unauthenticated inbound frames to listeners when an authenticator is installed
                return;
              }
            }
          }
          if (self.inboundAuthenticator !== null) {
            try {
              const maybeChallenge = JSON.parse(text) as { kind?: unknown } | null;
              if (
                maybeChallenge &&
                typeof maybeChallenge === 'object' &&
                !Array.isArray(maybeChallenge) &&
                maybeChallenge.kind === 'mesh.challenge'
              ) {
                return;
              }
            } catch {
              // non-JSON frame; let listener handle/reject
            }
          }
          if (
            self.closed ||
            self.inboundSockets.get(ws.data.connId) !== ws ||
            (self.inboundAuthenticator !== null && !ws.data.authenticated)
          ) {
            return;
          }
          const senderPeerId = ws.data.verifiedPeerId ?? ws.data.peerId;
          for (const fn of [...self.listeners]) {
            if (
              self.closed ||
              self.inboundSockets.get(ws.data.connId) !== ws ||
              (self.inboundAuthenticator !== null && !ws.data.authenticated)
            ) {
              break;
            }
            try {
              fn(senderPeerId, text);
            } catch {
              // isolate individual listener errors
            }
          }
        },
        close(ws) {
          ws.data.authenticated = false;
          ws.data.verifiedPeerId = null;
          self.inboundSockets.delete(ws.data.connId);
        },
      },
    });

    const boundPort = server.port ?? port;
    this.server = server;
    const urlHost = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
    this.listeningInfo = {
      host,
      port: boundPort,
      url: `ws://${urlHost}:${boundPort}/mesh`,
    };
    const pruneIntervalMs = Math.max(250, Math.min(5_000, Math.floor(this.preAuthTimeoutMs / 2)));
    this.preAuthPruneTimer = setInterval(() => {
      if (this.closed) return;
      this.pruneStaleUnauthenticatedSockets();
    }, pruneIntervalMs);
    (this.preAuthPruneTimer as unknown as { unref?: () => void }).unref?.();
    return this.listeningInfo;
  }

  getListeningInfo(): WsMeshListeningInfo | null {
    return this.listeningInfo;
  }

  getDroppedOversizedFrames(): number {
    return this.droppedOversizedFrames;
  }

  inboundConnectionCount(): number {
    return this.inboundSockets.size;
  }

  authenticatedInboundCount(): number {
    let count = 0;
    for (const ws of this.inboundSockets.values()) {
      if (ws.readyState === 1 && ws.data.authenticated && ws.data.verifiedPeerId !== null) {
        count += 1;
      }
    }
    return count;
  }

  authenticatedPeerIds(): string[] {
    const ids = new Set<string>();
    for (const ws of this.inboundSockets.values()) {
      if (ws.readyState === 1 && ws.data.authenticated && ws.data.verifiedPeerId !== null) {
        ids.add(ws.data.verifiedPeerId);
      }
    }
    return [...ids].sort();
  }

  outboundConnectionCount(): number {
    return this.outboundSockets.size;
  }

  connectedPeerIds(): string[] {
    const ids = new Set<string>();
    for (const [peerId, ws] of this.outboundSockets.entries()) {
      if (ws.readyState === 1) ids.add(peerId);
    }
    for (const ws of this.inboundSockets.values()) {
      if (ws.readyState === 1 && ws.data.authenticated && ws.data.verifiedPeerId !== null) {
        ids.add(ws.data.verifiedPeerId);
      }
    }
    return [...ids].sort();
  }

  async connectPeer(
    peer: WsMeshPeerConfig,
    options?: { readonly localNodeId?: string | undefined; readonly waitForOpenMs?: number | undefined },
  ): Promise<void> {
    if (this.closed) throw new Error('WsMeshTransport is closed');
    const peerId = validateMeshNodeId(peer.peerId, 'Cluster mesh peerId');
    const effectiveLocalId =
      options?.localNodeId !== undefined
        ? validateMeshNodeId(options.localNodeId, 'Cluster mesh localNodeId')
        : this.localNodeId;
    if (typeof peer.url !== 'string' || peer.url.trim().length === 0) {
      throw new Error(`Cluster mesh peer "${peerId}" URL cannot be empty`);
    }
    const parsedUrl = new URL(peer.url.trim());
    if (parsedUrl.protocol !== 'ws:' && parsedUrl.protocol !== 'wss:') {
      throw new Error(`Cluster mesh peer "${peerId}" must use ws:// or wss:// (got ${parsedUrl.protocol})`);
    }
    if (parsedUrl.username || parsedUrl.password) {
      throw new Error(`Cluster mesh peer "${peerId}" URL must not contain embedded credentials`);
    }
    const httpLike = `${parsedUrl.protocol === 'wss:' ? 'https:' : 'http:'}//${parsedUrl.host}${parsedUrl.pathname}`;
    const startResetEpoch = this.resetEpoch;
    const myPeerEpoch = ++this.peerConnectSeq;
    this.peerConnectEpochs.set(peerId, myPeerEpoch);
    try {
      await resolveSafeServiceDestination(
        httpLike,
        `cluster mesh peer "${peerId}"`,
        this.dnsLookupFn ? { dnsLookupFn: this.dnsLookupFn } : undefined,
      );
    } catch (err) {
      if (this.peerConnectEpochs.get(peerId) === myPeerEpoch) {
        this.peerConnectEpochs.delete(peerId);
      }
      throw err;
    }
    const stillCurrent =
      !this.closed &&
      this.resetEpoch === startResetEpoch &&
      this.peerConnectEpochs.get(peerId) === myPeerEpoch;
    if (this.peerConnectEpochs.get(peerId) === myPeerEpoch) {
      this.peerConnectEpochs.delete(peerId);
    }
    if (this.closed) {
      throw new Error('WsMeshTransport is closed');
    }
    if (!stillCurrent) {
      throw new Error(`Outbound connection to cluster mesh peer "${peerId}" was superseded or disconnected`);
    }

    if (effectiveLocalId) {
      parsedUrl.searchParams.set('peerId', effectiveLocalId);
    }

    const existing = this.outboundSockets.get(peerId);
    if (existing) {
      this.outboundSockets.delete(peerId);
      try {
        existing.close();
      } catch {
        // ignore
      }
    }
    const ws = this.wsFactory(parsedUrl.toString());
    if (ws.readyState === 2 || ws.readyState === 3) {
      try {
        ws.close();
      } catch {
        // ignore
      }
      throw new Error(`WebSocket closed before opening for cluster mesh peer "${peerId}"`);
    }
    ws.addEventListener('message', (ev) => {
      if (this.closed || this.outboundSockets.get(peerId) !== ws || typeof ev.data !== 'string') return;
      if (Buffer.byteLength(ev.data, 'utf8') > MAX_WIRE_FRAME_BYTES) {
        this.droppedOversizedFrames += 1;
        return;
      }
      for (const fn of [...this.listeners]) {
        if (this.closed || this.outboundSockets.get(peerId) !== ws) break;
        try {
          fn(peerId, ev.data);
        } catch {
          // isolate individual listener errors
        }
      }
    });
    ws.addEventListener('close', () => {
      if (this.outboundSockets.get(peerId) === ws) this.outboundSockets.delete(peerId);
    });
    this.outboundSockets.set(peerId, ws);

    const cleanupFailedSocket = (): void => {
      if (this.outboundSockets.get(peerId) === ws) {
        this.outboundSockets.delete(peerId);
      }
      try {
        ws.close();
      } catch {
        // ignore
      }
    };

    // Wait for socket to reach OPEN (readyState === 1) if not already open
    if (ws.readyState !== 1) {
      if (ws.readyState === 2 || ws.readyState === 3) {
        cleanupFailedSocket();
        throw new Error(`WebSocket closed before opening for cluster mesh peer "${peerId}"`);
      }
      const rawWaitMs = options?.waitForOpenMs;
      const timeoutMs =
        typeof rawWaitMs === 'number' && Number.isFinite(rawWaitMs)
          ? Math.min(MAX_WAIT_FOR_OPEN_MS, Math.max(100, Math.floor(rawWaitMs)))
          : 5_000;
      await new Promise<void>((resolvePromise, rejectPromise) => {
        let settled = false;
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          cleanupFailedSocket();
          rejectPromise(new Error(`Timed out connecting to cluster mesh peer "${peerId}"`));
        }, timeoutMs);
        (timer as unknown as { unref?: () => void }).unref?.();

        ws.addEventListener('open', () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (this.closed || this.outboundSockets.get(peerId) !== ws) {
            const reason = this.closed
              ? 'WsMeshTransport is closed'
              : `Outbound connection to cluster mesh peer "${peerId}" was superseded or disconnected`;
            cleanupFailedSocket();
            rejectPromise(new Error(reason));
            return;
          }
          resolvePromise();
        });
        ws.addEventListener('error', () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          cleanupFailedSocket();
          rejectPromise(new Error(`WebSocket connection failed for cluster mesh peer "${peerId}"`));
        });
        ws.addEventListener('close', () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          cleanupFailedSocket();
          rejectPromise(new Error(`WebSocket closed before opening for cluster mesh peer "${peerId}"`));
        });
      });
    }
  }

  disconnectPeer(peerId: string): void {
    this.peerConnectEpochs.delete(peerId);
    const out = this.outboundSockets.get(peerId);
    if (out) {
      this.outboundSockets.delete(peerId);
      try {
        out.close();
      } catch {
        // ignore
      }
    }
    for (const [connId, inc] of [...this.inboundSockets.entries()]) {
      if (inc.data.verifiedPeerId === peerId || (!inc.data.authenticated && inc.data.peerId === peerId)) {
        inc.data.authenticated = false;
        inc.data.verifiedPeerId = null;
        this.inboundSockets.delete(connId);
        try {
          inc.close();
        } catch {
          // ignore
        }
      }
    }
  }

  send(peerId: string | '*', rawEnvelope: string): void {
    if (this.closed) return;
    if (Buffer.byteLength(rawEnvelope, 'utf8') > MAX_WIRE_FRAME_BYTES) {
      this.droppedOversizedFrames += 1;
      return;
    }
    if (peerId === '*') {
      const sentPeers = new Set<string>();
      for (const [id, ws] of [...this.outboundSockets.entries()]) {
        if (this.safeSendOutbound(id, ws, rawEnvelope)) {
          sentPeers.add(id);
        }
      }
      for (const [connId, ws] of [...this.inboundSockets.entries()]) {
        if (
          ws.data.authenticated &&
          ws.data.verifiedPeerId !== null &&
          !sentPeers.has(ws.data.verifiedPeerId)
        ) {
          if (this.safeSendInbound(connId, ws, rawEnvelope)) {
            sentPeers.add(ws.data.verifiedPeerId);
          }
        }
      }
      return;
    }
    const out = this.outboundSockets.get(peerId);
    if (out && this.safeSendOutbound(peerId, out, rawEnvelope)) {
      return;
    }
    for (const [connId, inc] of [...this.inboundSockets.entries()]) {
      if (inc.data.authenticated && inc.data.verifiedPeerId === peerId) {
        if (this.safeSendInbound(connId, inc, rawEnvelope)) {
          return;
        }
      }
    }
  }

  onMessage(handler: (fromPeerId: string, rawEnvelope: string) => void): () => void {
    this.listeners.add(handler);
    return () => {
      this.listeners.delete(handler);
    };
  }

  close(): void {
    this.closed = true;
    this.resetEpoch += 1;
    this.peerConnectEpochs.clear();
    this.inboundAuthenticator = null;
    if (this.preAuthPruneTimer) {
      clearInterval(this.preAuthPruneTimer);
      this.preAuthPruneTimer = null;
    }
    for (const ws of this.outboundSockets.values()) {
      try {
        ws.close();
      } catch {
        // ignore
      }
    }
    this.outboundSockets.clear();
    for (const ws of this.inboundSockets.values()) {
      ws.data.authenticated = false;
      ws.data.verifiedPeerId = null;
      try {
        ws.close();
      } catch {
        // ignore
      }
    }
    this.inboundSockets.clear();
    if (this.server) {
      try {
        this.server.stop(true);
      } catch {
        // ignore
      }
      this.server = null;
      this.listeningInfo = null;
    }
    this.listeners.clear();
    this.authListeners.clear();
  }

  dispose(): void {
    this.close();
  }
}

interface PersistedGroupMaterial {
  readonly groupId: string;
  readonly groupName: string;
  readonly joinKeyFingerprint: string;
  readonly joinVerifier: string;
  readonly nodeKeys: NodeKeyBundle;
  readonly keyEpochs: readonly KeyEpochEntry[];
}

export interface ClusterMemberView {
  readonly nodeId: string;
  readonly label: string;
  readonly version: string;
  readonly identityPublicPem: string;
  readonly agreementPublicPem: string;
  readonly revoked: boolean;
  readonly removedUnder?: string | undefined;
}

export interface ClusterGroupStatus {
  readonly inGroup: boolean;
  readonly nodeId: string;
  readonly label: string;
  readonly version: string;
  readonly groupId: string | null;
  readonly groupName: string | null;
  readonly keyGeneration: number;
  readonly authorityDigest: string | null;
  readonly members: readonly ClusterMemberView[];
  readonly replicatedConfigCount: number;
  readonly heldConfigEditCount: number;
  readonly synced: boolean;
  readonly elections: readonly SurfaceElectionSnapshot[];
  readonly roles: Readonly<Record<ClusterRoleName, { readonly held: boolean; readonly holder: string | null }>>;
}

export interface ClusterGroupRuntimeOptions {
  readonly db: Database;
  readonly nodeId?: string | undefined;
  readonly label?: string | undefined;
  readonly version?: string | undefined;
  readonly secretStore?: ClusterSecretStore | undefined;
  readonly clock?: ClusterClock | undefined;
  readonly transport?: ClusterTransport | undefined;
  readonly graceWindowMs?: number | undefined;
}

export interface ClusterRuntimeTelemetry {
  readonly acceptedFrames: number;
  readonly rejectedFrames: number;
  readonly lastRejectionReason: string | null;
}

export const MAX_KEY_EPOCH_JUMP = 1024;

const ADMISSION_WINDOW_MS = 60_000;
const ADMISSION_MAX_FAILURES = 5;
const CANONICAL_KEY_EPOCH_ID_PATTERN = /^[1-9]\d*$/;

function parseCanonicalKeyEpochId(id: string): number | null {
  if (!CANONICAL_KEY_EPOCH_ID_PATTERN.test(id)) return null;
  const parsed = Number(id);
  return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : null;
}

function fingerprintJoinKey(verifier: string): string {
  return createHash('sha256').update(verifier).digest('hex').slice(0, 16);
}

function digestAgreementPublicPem(agreementPublicPem: string): string {
  return createHash('sha256').update(agreementPublicPem, 'utf8').digest('base64url');
}

function buildRecipientAgreementKeyDigests(
  members: ReadonlyArray<{ readonly nodeId: string; readonly agreementPublicPem: string }>,
): Record<string, string> {
  const digests: Record<string, string> = {};
  const sorted = [...members].sort((a, b) => a.nodeId.localeCompare(b.nodeId));
  for (const member of sorted) {
    if (isPrototypeAuthorityKey(member.nodeId)) continue;
    Object.defineProperty(digests, member.nodeId, {
      value: digestAgreementPublicPem(member.agreementPublicPem),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return digests;
}

const ALLOWED_PERSISTED_GROUP_MATERIAL_KEYS: ReadonlySet<string> = new Set([
  'groupId',
  'groupName',
  'joinKeyFingerprint',
  'joinVerifier',
  'nodeKeys',
  'keyEpochs',
]);

const ALLOWED_NODE_KEY_BUNDLE_KEYS: ReadonlySet<string> = new Set([
  'identityPublicPem',
  'identityPrivatePem',
  'agreementPublicPem',
  'agreementPrivatePem',
]);

const ALLOWED_KEY_EPOCH_ENTRY_KEYS: ReadonlySet<string> = new Set([
  'gen',
  'keyBase64Url',
  'createdAt',
  'rotatedOutAt',
  'revoked',
]);

function parsePersistedGroupMaterial(raw: string): PersistedGroupMaterial | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return null;
  }
  const obj = parsed as Record<string, unknown>;
  if (findUnexpectedOwnProperty(obj, ALLOWED_PERSISTED_GROUP_MATERIAL_KEYS) !== null) {
    return null;
  }
  if (
    !isValidGroupId(obj.groupId) ||
    typeof obj.groupName !== 'string' ||
    obj.groupName.trim().length === 0 ||
    obj.groupName !== obj.groupName.trim() ||
    typeof obj.joinKeyFingerprint !== 'string' ||
    obj.joinKeyFingerprint.trim().length === 0 ||
    obj.joinKeyFingerprint !== obj.joinKeyFingerprint.trim() ||
    typeof obj.joinVerifier !== 'string' ||
    obj.joinVerifier.trim().length === 0 ||
    obj.joinVerifier !== obj.joinVerifier.trim()
  ) {
    return null;
  }
  if (!obj.nodeKeys || typeof obj.nodeKeys !== 'object' || Array.isArray(obj.nodeKeys)) {
    return null;
  }
  const nk = obj.nodeKeys as Record<string, unknown>;
  if (findUnexpectedOwnProperty(nk, ALLOWED_NODE_KEY_BUNDLE_KEYS) !== null) {
    return null;
  }
  if (
    typeof nk.identityPublicPem !== 'string' ||
    typeof nk.identityPrivatePem !== 'string' ||
    typeof nk.agreementPublicPem !== 'string' ||
    typeof nk.agreementPrivatePem !== 'string' ||
    !isValidEd25519KeyPair(nk.identityPublicPem, nk.identityPrivatePem) ||
    !isValidX25519KeyPair(nk.agreementPublicPem, nk.agreementPrivatePem)
  ) {
    return null;
  }
  if (!Array.isArray(obj.keyEpochs) || obj.keyEpochs.length === 0) {
    return null;
  }
  const validEpochs: KeyEpochEntry[] = [];
  for (const item of obj.keyEpochs) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return null;
    }
    const e = item as Record<string, unknown>;
    if (findUnexpectedOwnProperty(e, ALLOWED_KEY_EPOCH_ENTRY_KEYS) !== null) {
      return null;
    }
    if (
      typeof e.gen !== 'number' ||
      !Number.isSafeInteger(e.gen) ||
      e.gen < 1 ||
      !isValidSymmetricGroupKey(e.keyBase64Url) ||
      typeof e.createdAt !== 'number' ||
      !Number.isFinite(e.createdAt)
    ) {
      return null;
    }
    if (e.rotatedOutAt !== undefined && (typeof e.rotatedOutAt !== 'number' || !Number.isFinite(e.rotatedOutAt))) {
      return null;
    }
    if (e.revoked !== undefined && typeof e.revoked !== 'boolean') {
      return null;
    }
    validEpochs.push({
      gen: e.gen,
      keyBase64Url: e.keyBase64Url,
      createdAt: e.createdAt,
      ...(e.rotatedOutAt !== undefined ? { rotatedOutAt: e.rotatedOutAt } : {}),
      ...(e.revoked !== undefined ? { revoked: e.revoked } : {}),
    });
  }
  return {
    groupId: obj.groupId,
    groupName: obj.groupName,
    joinKeyFingerprint: obj.joinKeyFingerprint,
    joinVerifier: obj.joinVerifier,
    nodeKeys: {
      identityPublicPem: nk.identityPublicPem,
      identityPrivatePem: nk.identityPrivatePem,
      agreementPublicPem: nk.agreementPublicPem,
      agreementPrivatePem: nk.agreementPrivatePem,
    },
    keyEpochs: validEpochs,
  };
}

const ALLOWED_MESH_AUTH_FRAME_KEYS: ReadonlySet<string> = new Set([
  'kind',
  'groupId',
  'nodeId',
  'targetNodeId',
  'challenge',
  'ts',
  'signature',
]);

const ALLOWED_CONFIG_SECRET_BUNDLE_KEYS: ReadonlySet<string> = new Set([
  'secretKey',
  'revision',
  'origin',
  'sealedByMember',
]);

export function parseValidHeldConfigEdit(rowPath: string, editJson: string): HeldConfigEdit | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(editJson);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return null;
  }
  const obj = parsed as Record<string, unknown>;
  for (const key of Object.getOwnPropertyNames(obj)) {
    if (!ALLOWED_HELD_CONFIG_EDIT_KEYS.has(key)) {
      return null;
    }
  }
  if (
    typeof obj.path !== 'string' ||
    obj.path !== rowPath ||
    typeof obj.deleted !== 'boolean' ||
    typeof obj.queuedAt !== 'number' ||
    !Number.isFinite(obj.queuedAt)
  ) {
    return null;
  }
  if (obj.deleted && obj.value !== undefined) {
    return null;
  }
  if (!classifyConfigPath(rowPath).replicate) {
    return null;
  }
  if (obj.value !== undefined) {
    try {
      assertNoRawSecretInReplica(rowPath, obj.value);
    } catch {
      return null;
    }
  }
  return {
    path: obj.path,
    deleted: obj.deleted,
    ...(obj.deleted ? {} : { value: obj.value }),
    queuedAt: obj.queuedAt,
  };
}

export function parseValidConfigReplicaEntry(rowPath: string, entryJson: string): ConfigReplicaEntry | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(entryJson);
  } catch {
    return null;
  }
  if (!classifyConfigPath(rowPath).replicate) {
    return null;
  }
  try {
    return normalizeConfigReplicaEntry(parsed as ConfigReplicaEntry, rowPath);
  } catch {
    return null;
  }
}

/**
 * Full Cluster Group Runtime owning:
 * - node cryptographic identity (Ed25519 + X25519)
 * - AEAD AES-256-GCM + HMAC-SHA-256 `ClusterKeyring` (dual-gen with grace window & replay protection)
 * - 13-kind CRDT `AuthorityDocument` with Ed25519 identity-class sync
 * - fail-closed `ConfigReplicaState` + held pre-sync edits + chunked SHA-256 snapshot transfers + X25519 secret sync
 * - per-surface spread `ElectionNode` + fencing tokens + holdings ledger + singleton `ClusterRoles`
 * - NEVER stores raw symmetric group keys or private PEMs in plaintext SQLite (`secretStore` ONLY!)
 */
export class ClusterGroupRuntime {
  readonly nodeId: string;
  readonly version: string;
  readonly roles = new ClusterRoles();

  private label: string;
  private readonly clock: ClusterClock;
  private readonly secretStore: ClusterSecretStore;
  private readonly graceWindowMs: number | undefined;
  private transport: ClusterTransport | null = null;
  private unsubscribeTransport: (() => void) | null = null;

  private material: PersistedGroupMaterial | null = null;
  private keyring: ClusterKeyring;
  private authority: AuthorityDocument | null = null;
  private configState: ConfigReplicaState = { entries: {} };
  private heldEdits = new Map<string, HeldConfigEdit>();
  private readonly secretRevisions = new Map<string, number>();
  private synced = false;
  private snapshotTransfers: ConfigSnapshotTransfers;
  private readonly admissionFailures = new Map<string, number[]>();
  private readonly admissionInFlight = new Map<string, number>();
  private groupSessionEpoch = 0;
  private readonly activeTransitionEpochs = new Set<number>();
  private disposed = false;
  private disposePromise: Promise<void> | null = null;
  private pendingLeavePromise: Promise<void> | null = null;
  private activeElectionStop: Promise<void> | null = null;
  private pendingElectionStart: Promise<void> | null = null;
  private election: ElectionNode | null = null;
  private detachCurrentElection: (() => void) | null = null;
  private readonly extraGates: ClusterConsumerGate[] = [];
  private readonly envelopeListeners = new Set<(env: ClusterEnvelope) => void>();
  private readonly pendingPeerChallenges = new Map<string, string>();
  private acceptedFrames = 0;
  private rejectedFrames = 0;
  private lastRejectionReason: string | null = null;

  constructor(private readonly opts: ClusterGroupRuntimeOptions) {
    this.clock = opts.clock ?? createSystemClusterClock();
    this.secretStore = opts.secretStore ?? createEphemeralClusterSecretStore();
    this.graceWindowMs = opts.graceWindowMs;
    this.keyring = new ClusterKeyring(undefined, { graceWindowMs: this.graceWindowMs });
    this.version = opts.version ?? '4.0.0';
    this.snapshotTransfers = new ConfigSnapshotTransfers(() => this.clock.now());
    this.ensureSchema();

    const meta = this.loadLocalIdentity(opts.nodeId, opts.label);
    this.nodeId = meta.nodeId;
    this.label = meta.label;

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

  private ensureSchema(): void {
    this.opts.db.exec(`
      CREATE TABLE IF NOT EXISTS mod_cluster_identity (
        singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
        node_id TEXT NOT NULL,
        label TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS mod_cluster_meta (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS mod_cluster_authority (
        entry_key TEXT PRIMARY KEY,
        entry_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS mod_cluster_config_replica (
        path TEXT PRIMARY KEY,
        entry_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS mod_cluster_config_held (
        path TEXT PRIMARY KEY,
        edit_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS mod_cluster_secret_revisions (
        secret_key TEXT PRIMARY KEY,
        revision INTEGER NOT NULL
      );
    `);
  }

  private loadLocalIdentity(requestedId?: string, requestedLabel?: string): { readonly nodeId: string; readonly label: string } {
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

  private restorePersistedState(): void {
    const rawMaterial = this.secretStore.get(CLUSTER_GROUP_MATERIAL_SECRET_KEY);
    if (rawMaterial) {
      const parsed = parsePersistedGroupMaterial(rawMaterial);
      if (parsed) {
        try {
          const keyring = new ClusterKeyring(parsed.keyEpochs, { graceWindowMs: this.graceWindowMs });
          this.keyring = keyring;
          this.material = {
            ...parsed,
            keyEpochs: keyring.listKeys(),
          };
        } catch {
          this.material = null;
          this.keyring = new ClusterKeyring(undefined, { graceWindowMs: this.graceWindowMs });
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
      this.authority = { groupId: this.material.groupId, entries: validAuthorityEntries };
      if (invalidAuthorityKeys.length > 0) {
        this.persistAuthority();
      }

      this.configState = { entries: validConfigEntries };
      if (invalidConfigPaths.length > 0) {
        this.persistConfigReplica();
      }

      const secretRevRows = this.opts.db
        .query<{ secret_key: string; revision: number }, []>('SELECT secret_key, revision FROM mod_cluster_secret_revisions')
        .all();
      for (const r of secretRevRows) {
        if (Number.isSafeInteger(r.revision) && r.revision >= 0) {
          this.secretRevisions.set(r.secret_key, r.revision);
        }
      }

      this.synced = this.readMeta('synced') === 'true';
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

  private isGroupTransitionInFlight(): boolean {
    return this.activeTransitionEpochs.has(this.groupSessionEpoch);
  }

  private persistSecretRevision(secretKey: string, revision: number): void {
    this.opts.db
      .query(
        'INSERT INTO mod_cluster_secret_revisions (secret_key, revision) VALUES (?, ?) ON CONFLICT(secret_key) DO UPDATE SET revision = excluded.revision',
      )
      .run(secretKey, revision);
    this.secretRevisions.set(secretKey, revision);
  }

  private detachAndStopCurrentElection(): void {
    const strayElection = this.election;
    if (!strayElection) return;
    this.detachCurrentElection?.();
    this.detachCurrentElection = null;
    this.election = null;
    this.pendingElectionStart = null;
    void this.trackElectionStop(strayElection.stop());
  }

  private resetGroupSessionState(options?: { readonly revokeTransportPeers?: boolean | undefined }): void {
    const revokePeers = options?.revokeTransportPeers ?? true;
    if (revokePeers) {
      this.transport?.revokeAllPeers?.();
      this.pendingPeerChallenges.clear();
    }
    this.admissionFailures.clear();
    this.admissionInFlight.clear();
    this.snapshotTransfers = new ConfigSnapshotTransfers(() => this.clock.now());
  }

  private trackElectionStop(stopPromise: Promise<void>): Promise<void> {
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

  private releaseEvictedRoles(): void {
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

  private verifyKeyEpochCommitment(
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

  private readMeta(key: string): string | null {
    const row = this.opts.db
      .query<{ value_json: string }, [string]>('SELECT value_json FROM mod_cluster_meta WHERE key = ?')
      .get(key);
    return row ? row.value_json : null;
  }

  private writeMeta(key: string, value: string | null): void {
    if (value === null) {
      this.opts.db.query('DELETE FROM mod_cluster_meta WHERE key = ?').run(key);
      return;
    }
    this.opts.db
      .query('INSERT INTO mod_cluster_meta (key, value_json) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json')
      .run(key, value);
  }

  private writeMaterialMetaInTx(material: PersistedGroupMaterial | null): void {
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

  private persistMaterial(): void {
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

  private writeAuthorityEntriesInTx(authority: AuthorityDocument | null): void {
    this.opts.db.exec('DELETE FROM mod_cluster_authority');
    if (!authority) return;
    const stmt = this.opts.db.query('INSERT INTO mod_cluster_authority (entry_key, entry_json) VALUES (?, ?)');
    for (const [k, v] of Object.entries(authority.entries)) {
      stmt.run(k, JSON.stringify(v));
    }
  }

  private persistAuthorityDocument(authority: AuthorityDocument | null): void {
    const tx = this.opts.db.transaction(() => {
      this.writeAuthorityEntriesInTx(authority);
    });
    tx();
  }

  private persistAuthority(): void {
    this.persistAuthorityDocument(this.authority);
  }

  private writeConfigReplicaInTx(configState: ConfigReplicaState): void {
    this.opts.db.exec('DELETE FROM mod_cluster_config_replica');
    const stmt = this.opts.db.query('INSERT INTO mod_cluster_config_replica (path, entry_json) VALUES (?, ?)');
    for (const [path, entry] of Object.entries(configState.entries)) {
      stmt.run(path, JSON.stringify(entry));
    }
  }

  private persistConfigReplica(): void {
    const configState = this.configState;
    const tx = this.opts.db.transaction(() => {
      this.writeConfigReplicaInTx(configState);
    });
    tx();
  }

  private writeHeldEditsInTx(heldEdits: ReadonlyMap<string, HeldConfigEdit>): void {
    this.opts.db.exec('DELETE FROM mod_cluster_config_held');
    const stmt = this.opts.db.query('INSERT INTO mod_cluster_config_held (path, edit_json) VALUES (?, ?)');
    for (const [path, edit] of heldEdits.entries()) {
      stmt.run(path, JSON.stringify(edit));
    }
  }

  private persistHeldEdits(): void {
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
  private persistStagedState(input: {
    readonly material?: PersistedGroupMaterial | null | undefined;
    readonly writeVault?: boolean | undefined;
    readonly authority?: AuthorityDocument | null | undefined;
    readonly configState?: ConfigReplicaState | undefined;
    readonly heldEdits?: ReadonlyMap<string, HeldConfigEdit> | undefined;
    readonly clearSecretRevisions?: boolean | undefined;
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
        if (input.configState !== undefined) {
          this.writeConfigReplicaInTx(input.configState);
        }
        if (input.heldEdits !== undefined) {
          this.writeHeldEditsInTx(input.heldEdits);
        }
        if (input.clearSecretRevisions) {
          this.opts.db.exec('DELETE FROM mod_cluster_secret_revisions');
        }
        if (input.synced !== undefined) {
          this.writeMeta('synced', input.synced === null ? null : input.synced ? 'true' : 'false');
        }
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

  private initElection(): void {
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
    const node = new ElectionNode({
      nodeId: this.nodeId,
      version: this.version,
      clock: this.clock,
      send: (msg) => {
        if (detached || this.material?.groupId !== owningGroupId) return;
        this.broadcastEnvelope('election', msg);
      },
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

  registerGate(gate: ClusterConsumerGate): string {
    if (this.disposed) {
      throw new Error('Cluster group runtime is disposed');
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
    this.transport = null;
    this.unsubscribeTransport = null;
    this.pendingPeerChallenges.clear();
    try {
      transport?.setInboundAuthenticator?.(null);
    } catch {
      // isolate transport teardown errors
    }
    try {
      unsubscribe?.();
    } catch {
      // isolate transport unsubscribe errors
    }
  }

  attachTransport(transport: ClusterTransport): void {
    if (this.disposed) {
      throw new Error('Cluster group runtime is disposed');
    }
    this.detachTransport();
    this.transport = transport;
    transport.setInboundAuthenticator?.((attempt) => this.verifyInboundPeerAuth(attempt));
    this.unsubscribeTransport = transport.onMessage((fromPeerId, raw) => {
      this.handleIncomingRaw(fromPeerId, raw);
    });
    if (this.material && !this.isMemberRevoked(this.nodeId)) {
      this.sendPendingPeerAuths();
      this.transport.send('*', JSON.stringify({ kind: 'mesh.hello' }));
    }
  }

  private hasConsistentJoinVerifier(): boolean {
    if (!this.material || typeof this.material.joinVerifier !== 'string' || this.material.joinVerifier.length === 0) {
      return false;
    }
    return fingerprintJoinKey(this.material.joinVerifier) === this.material.joinKeyFingerprint;
  }

  private sendMeshAuthToPeer(peerId: string, challenge: string): void {
    if (
      !this.transport ||
      !this.material ||
      this.isMemberRevoked(this.nodeId) ||
      typeof peerId !== 'string' ||
      peerId.length === 0 ||
      peerId === '*' ||
      peerId === this.nodeId
    ) {
      return;
    }
    const unsigned = {
      kind: 'mesh.auth',
      groupId: this.material.groupId,
      nodeId: this.nodeId,
      targetNodeId: peerId,
      challenge,
      ts: this.clock.now(),
    };
    const signature = signWithIdentity(this.material.nodeKeys.identityPrivatePem, canonicalJson(unsigned));
    this.transport.send(peerId, JSON.stringify({ ...unsigned, signature }));
  }

  private sendPendingPeerAuths(): void {
    if (!this.transport || !this.material || !this.authority || this.isMemberRevoked(this.nodeId)) return;
    for (const [peerId, challenge] of [...this.pendingPeerChallenges.entries()]) {
      if (this.transport.isOutboundPeer && !this.transport.isOutboundPeer(peerId)) {
        this.pendingPeerChallenges.delete(peerId);
        continue;
      }
      if (!this.findActiveMemberEntry(peerId)) {
        continue;
      }
      this.sendMeshAuthToPeer(peerId, challenge);
    }
  }

  private verifyInboundPeerAuth(attempt: InboundAuthAttempt): InboundAuthDecision {
    if (this.disposed) {
      return { authenticated: false, consumed: true };
    }
    if (!this.material || !this.authority) {
      let isMeshAuth = false;
      try {
        const parsed = JSON.parse(attempt.raw) as { kind?: unknown } | null;
        isMeshAuth = Boolean(parsed && typeof parsed === 'object' && !Array.isArray(parsed) && parsed.kind === 'mesh.auth');
      } catch {
        isMeshAuth = false;
      }
      if (isMeshAuth) {
        this.rejectedFrames += 1;
        this.lastRejectionReason = 'Rejected mesh.auth while not in a cluster group';
      }
      return { authenticated: false, consumed: isMeshAuth, deferClose: true };
    }
    if (this.isMemberRevoked(this.nodeId)) {
      this.rejectedFrames += 1;
      this.lastRejectionReason = 'Rejected inbound mesh.auth while local node is revoked from the cluster group';
      return { authenticated: false, consumed: true };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(attempt.raw);
    } catch {
      return { authenticated: false, consumed: false };
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { authenticated: false, consumed: false };
    }
    const frame = parsed as Record<string, unknown>;
    if (frame.kind !== 'mesh.auth') {
      return { authenticated: false, consumed: false };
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
      typeof frame.nodeId !== 'string' ||
      frame.nodeId.length === 0 ||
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
    const senderEntry = this.findActiveMemberEntry(frame.nodeId);
    if (!senderEntry || isEffectivelyRevoked(this.authority, 'member', senderEntry.id)) {
      this.rejectedFrames += 1;
      this.lastRejectionReason = `Unknown or revoked mesh.auth sender "${frame.nodeId}"`;
      return { authenticated: false, consumed: true };
    }
    const identityPublicPem = typeof senderEntry.state.identityPublicPem === 'string'
      ? senderEntry.state.identityPublicPem
      : '';
    if (!identityPublicPem) {
      this.rejectedFrames += 1;
      this.lastRejectionReason = `Missing identityPublicPem for mesh.auth sender "${frame.nodeId}"`;
      return { authenticated: false, consumed: true };
    }
    const unsigned = {
      kind: 'mesh.auth',
      groupId: frame.groupId,
      nodeId: frame.nodeId,
      targetNodeId: frame.targetNodeId,
      challenge: frame.challenge,
      ts: frame.ts,
    };
    if (!verifyWithIdentity(identityPublicPem, canonicalJson(unsigned), frame.signature)) {
      this.rejectedFrames += 1;
      this.lastRejectionReason = `Invalid Ed25519 signature on mesh.auth from "${frame.nodeId}"`;
      return { authenticated: false, consumed: true };
    }
    return { authenticated: true, peerId: frame.nodeId, consumed: true };
  }

  private broadcastEnvelope<T>(kind: string, payload: T, targetPeer: string | '*' = '*'): WireClusterEnvelope | null {
    if (!this.transport || !this.material || this.isMemberRevoked(this.nodeId)) return null;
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
    if (this.disposed) throw new Error('Cluster group runtime is disposed');
    if (!this.material) throw new Error('Node is not in a cluster group');
    if (!this.transport) throw new Error('No cluster mesh transport attached');
    const env = this.broadcastEnvelope(kind, payload, targetPeer);
    if (!env) throw new Error('ClusterKeyring has no active symmetric group key');
    return env;
  }

  /** Subscribe to verified & decrypted inbound cluster envelopes. */
  onEnvelope(handler: (env: ClusterEnvelope) => void): () => void {
    this.envelopeListeners.add(handler);
    return () => {
      this.envelopeListeners.delete(handler);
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

  /** Create a brand new encrypted cluster group and generate its join key + generation 1 symmetric key. */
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
    const nextKeyring = new ClusterKeyring(nextMaterial.keyEpochs, { graceWindowMs: this.graceWindowMs });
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
        knownRevokedMemberIds: [],
      },
    });

    try {
      this.persistStagedState({
        material: nextMaterial,
        writeVault: true,
        authority: doc,
        configState: { entries: {} },
        heldEdits: new Map(),
        clearSecretRevisions: true,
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
      this.configState = { entries: {} };
      this.heldEdits.clear();
      this.secretRevisions.clear();
      this.synced = true;
    } finally {
      this.activeTransitionEpochs.delete(createEpoch);
    }

    this.sendPendingPeerAuths();
    this.transport?.send('*', JSON.stringify({ kind: 'mesh.hello' }));
    this.transport?.rechallengeUnauthenticatedPeers?.();
    this.initElection();

    return { groupId, name, joinKey, keyGeneration: 1 };
  }

  private pruneAdmissionFailures(now: number): void {
    for (const [id, timestamps] of [...this.admissionFailures.entries()]) {
      const fresh = timestamps.filter((t) => now - t < ADMISSION_WINDOW_MS);
      if (fresh.length === 0) {
        this.admissionFailures.delete(id);
      } else if (fresh.length !== timestamps.length) {
        this.admissionFailures.set(id, fresh);
      }
    }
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
        };
      }
    | {
        readonly ok: false;
        readonly reason: string;
        readonly code:
          | 'NOT_IN_GROUP'
          | 'INVALID_CANDIDATE_ID'
          | 'INVALID_CANDIDATE_KEYS'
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
    let derived: string;
    try {
      derived = await deriveJoinVerifier(input.joinKey, initialGroupId);
    } finally {
      if (this.groupSessionEpoch === initialSessionEpoch) {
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
        entry.state.identityPublicPem !== input.candidatePublicKeys.identityPublicPem ||
        entry.state.agreementPublicPem !== input.candidatePublicKeys.agreementPublicPem,
    );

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
        label: input.candidateLabel,
        version: input.candidateVersion,
        identityPublicPem: input.candidatePublicKeys.identityPublicPem,
        agreementPublicPem: input.candidatePublicKeys.agreementPublicPem,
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
    if (keypairChanged || revokedAnySlot) {
      // Active member was re-admitted with a different keypair or a redundant active member slot
      // was tombstoned: immediately rotate symmetric epoch so `knownRevokedMemberIds` covers every
      // revoked member slot in `nextAuthority` (and lock out any superseded keypair).
      const rotated = this.rotateSymmetricKeyInternal({
        revokePrevious: true,
        baseAuthority: nextAuthority,
      });
      delta = rotated.delta;
      if (keypairChanged) {
        this.pendingPeerChallenges.delete(candidateNodeId);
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
      });

      this.persistAuthorityDocument(nextAuthority);
      this.authority = nextAuthority;
      this.broadcastSignedAuthorityDelta(delta);
    }

    this.sendPendingPeerAuths();
    this.transport?.send(candidateNodeId, JSON.stringify({ kind: 'mesh.hello' }));
    this.transport?.rechallengeUnauthenticatedPeers?.();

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
      },
    };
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
    };
  }): { readonly ok: true; readonly keyGeneration: number } | { readonly ok: false; readonly reason: string } {
    if (this.disposed) {
      return { ok: false, reason: 'Cluster group runtime is disposed' };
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
      fingerprintJoinKey(input.bundle.joinVerifier) !== input.bundle.joinKeyFingerprint
    ) {
      return { ok: false, reason: 'Admission bundle joinVerifier does not match joinKeyFingerprint' };
    }
    const emptyDoc: AuthorityDocument = { groupId: input.bundle.groupId, entries: {} };
    const applied = verifyAndApplyAuthorityDelta({
      doc: emptyDoc,
      delta: input.bundle.authorityDelta,
      senderKeys: input.bundle.senderPublicKeys,
      localNodeId: this.nodeId,
      localAgreementPrivatePem: input.nodeKeys.agreementPrivatePem,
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
    let mergedConfigState: ConfigReplicaState;
    try {
      mergedConfigState = mergeConfigReplica({ entries: {} }, input.bundle.configSnapshot).state;
    } catch (err) {
      return { ok: false, reason: err instanceof Error ? err.message : 'Invalid config snapshot in admission bundle' };
    }

    const epoch: KeyEpochEntry = {
      gen: applied.unsealedKeyEpoch.gen,
      keyBase64Url: applied.unsealedKeyEpoch.keyBase64Url,
      createdAt: this.clock.now(),
    };
    let nextKeyring: ClusterKeyring;
    try {
      nextKeyring = new ClusterKeyring([epoch], { graceWindowMs: this.graceWindowMs });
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
      configState: mergedConfigState,
      clearSecretRevisions: true,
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
    const targetEntries = this.memberEntriesForNode(trimmedTarget);
    const idsToRevoke = targetEntries.length > 0
      ? targetEntries.filter((e) => !e.revoked).map((e) => e.id)
      : [trimmedTarget];
    const revokedSlotIds = idsToRevoke.length > 0 ? idsToRevoke : [trimmedTarget];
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
    const rotated = this.rotateSymmetricKeyInternal({
      revokePrevious: true,
      baseAuthority: stagedAuthority,
    });
    const peerIdsToRevoke = new Set<string>([trimmedTarget]);
    for (const id of revokedSlotIds) {
      peerIdsToRevoke.add(id);
      const entry = stagedAuthority.entries[authorityEntryKey('member', id)];
      if (entry) {
        peerIdsToRevoke.add(logicalMemberNodeId(entry));
      }
    }
    for (const id of peerIdsToRevoke) {
      this.pendingPeerChallenges.delete(id);
      this.transport?.revokePeerAuth?.(id);
    }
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

  private stageSymmetricKeyRotation(params: {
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

    let nextAuthority: AuthorityDocument = params.baseAuthority;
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
    const knownRevokedMemberIds = this.listRevokedMemberSlotIds(nextAuthority);
    nextAuthority = issueAuthorityEntry(nextAuthority, {
      kind: 'key-epoch',
      id: String(nextGen),
      origin: this.nodeId,
      state: {
        gen: nextGen,
        createdAt: params.nowMs,
        keyCommitment: keyCommitment(params.baseMaterial.groupId, nextGen, nextKeyBase64Url),
        recipientNodeIds,
        recipientAgreementKeyDigests,
        knownRevokedMemberIds,
      },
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
      delta,
    };
  }

  private rotateSymmetricKeyInternal(options?: {
    readonly revokePrevious?: boolean | undefined;
    readonly baseMaterial?: PersistedGroupMaterial | undefined;
    readonly baseAuthority?: AuthorityDocument | undefined;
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
    });

    this.keyring = staged.nextKeyring;
    this.material = staged.nextMaterial;
    this.authority = staged.nextAuthority;
    this.broadcastSignedAuthorityDelta(staged.delta);
    if (
      !this.disposed &&
      !this.isGroupTransitionInFlight() &&
      !this.election &&
      !this.isMemberRevoked(this.nodeId)
    ) {
      this.initElection();
    }
    return { gen: staged.nextGen, delta: staged.delta };
  }

  renameGroup(newName: string): void {
    if (this.disposed) throw new Error('Cluster group runtime is disposed');
    if (!this.material || !this.authority) throw new Error('Node is not in a cluster group');
    if (this.isMemberRevoked(this.nodeId)) {
      throw new Error('Local node has been revoked from the cluster group');
    }
    const trimmed = newName.trim();
    if (!trimmed) throw new Error('Cluster group name cannot be empty');
    const nextMaterial: PersistedGroupMaterial = { ...this.material, groupName: trimmed };
    const nextAuthority = issueAuthorityEntry(this.authority, {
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
    });
    this.persistStagedState({
      material: nextMaterial,
      writeVault: true,
      authority: nextAuthority,
    });
    this.material = nextMaterial;
    this.authority = nextAuthority;
    this.broadcastSignedAuthorityDelta(delta);
  }

  async leaveGroup(): Promise<void> {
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
        this.detachAndStopCurrentElection();
        this.roles.bind(null);
        this.resetGroupSessionState();
        this.material = null;
        this.keyring = new ClusterKeyring(undefined, { graceWindowMs: this.graceWindowMs });
        this.authority = null;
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
            this.writeConfigReplicaInTx({ entries: {} });
            this.writeHeldEditsInTx(new Map());
            this.opts.db.exec('DELETE FROM mod_cluster_secret_revisions');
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
    const nextDoc =
      input.action === 'issue'
        ? issueAuthorityEntry(this.authority, {
            kind: input.kind,
            id: input.id,
            origin: this.nodeId,
            parentKey: input.parentKey,
            state: input.state,
          })
        : revokeAuthorityEntry(this.authority, {
            kind: input.kind,
            id: input.id,
            origin: this.nodeId,
            reason: input.reason,
            at: this.clock.now(),
          });
    const constructed = nextDoc.entries[authorityEntryKey(input.kind, input.id)];
    if (!isValidAuthorityEntry(constructed)) {
      throw new Error(`Invalid authority entry for "${input.kind}:${input.id}"`);
    }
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
    });
    this.persistAuthorityDocument(nextDoc);
    this.authority = nextDoc;
    this.broadcastSignedAuthorityDelta(delta);
    return this.authority;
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
   */
  setReplicatedConfig(path: string, value: unknown, deleted = false): ConfigReplicaEntry | HeldConfigEdit {
    if (this.disposed) {
      throw new Error('Cluster group runtime is disposed');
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
    const now = this.clock.now();
    if (!this.synced) {
      const held: HeldConfigEdit = { path, deleted, ...(deleted ? {} : { value }), queuedAt: now };
      const stagedHeld = new Map(this.heldEdits);
      stagedHeld.set(path, held);
      this.persistStagedState({ heldEdits: stagedHeld });
      this.heldEdits = stagedHeld;
      return held;
    }
    const existing = this.configState.entries[path];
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
      updatedAt: now,
    };
    const nextConfigState: ConfigReplicaState = { entries: { ...this.configState.entries, [path]: next } };
    this.persistStagedState({ configState: nextConfigState });
    this.configState = nextConfigState;
    if (this.transport && this.material) {
      const deltaPayload: ConfigReplicaState = { entries: { [path]: next } };
      if (Buffer.byteLength(JSON.stringify(deltaPayload), 'utf8') > MAX_ENVELOPE_BYTES) {
        this.sendConfigSnapshot();
      } else {
        try {
          this.broadcastEnvelope('config.delta', deltaPayload);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          if (message.includes('exceeds maximum size')) {
            this.sendConfigSnapshot();
          } else {
            throw err;
          }
        }
      }
    }
    return next;
  }

  /** Replicate a daemon secret to all active cluster members using per-member X25519 sealing. */
  replicateSecret(secretKey: string, value: string): SealedConfigSecretBundle {
    if (this.disposed) throw new Error('Cluster group runtime is disposed');
    if (!this.material || !this.authority) throw new Error('Node is not in a cluster group');
    if (this.isMemberRevoked(this.nodeId)) {
      throw new Error('Local node has been revoked from the cluster group');
    }
    const currentKey = this.keyring.getCurrentKey();
    if (!currentKey || currentKey.revoked) {
      throw new Error('ClusterKeyring has no active symmetric group key');
    }
    assertReplicableConfigSecretKey(secretKey);
    const prevRevision = this.secretRevisions.get(secretKey) ?? 0;
    if (prevRevision >= Number.MAX_SAFE_INTEGER) {
      throw new Error(`Replicated secret revision space exhausted for "${secretKey}"`);
    }
    const clockRev = Math.min(Math.max(0, Math.floor(this.clock.now())), Number.MAX_SAFE_INTEGER);
    const nextRevision = Math.max(clockRev, prevRevision + 1);
    const bundle = sealReplicatedSecretForMembers({
      secretKey,
      value,
      revision: nextRevision,
      origin: this.nodeId,
      members: this.listActiveAgreementMembers(),
    });
    const sealedEnv = this.keyring.seal({
      groupId: this.material.groupId,
      senderId: this.nodeId,
      kind: 'config.secret',
      payload: bundle,
      nowMs: this.clock.now(),
    });
    this.persistSecretRevision(secretKey, nextRevision);
    this.transport?.send('*', JSON.stringify(sealedEnv));
    return bundle;
  }

  /** Send a full chunked SHA-256 config snapshot to peers. */
  sendConfigSnapshot(targetPeer: string | '*' = '*', epoch?: number): number {
    if (this.disposed) {
      throw new Error('Cluster group runtime is disposed');
    }
    if (this.isMemberRevoked(this.nodeId)) {
      throw new Error('Local node has been revoked from the cluster group');
    }
    if (!this.material || !this.transport) return 0;
    const currentKey = this.keyring.getCurrentKey();
    if (!currentKey || currentKey.revoked) return 0;
    const chunks = encodeConfigSnapshotChunks({
      transferId: `snap_${randomUUID().slice(0, 10)}`,
      senderId: this.nodeId,
      snapshot: this.configState,
      epoch: epoch ?? Math.max(1, this.keyring.getCurrentGeneration()),
    });
    let sent = 0;
    for (const chunk of chunks) {
      if (this.broadcastEnvelope('config.snapshot.chunk', chunk, targetPeer) !== null) {
        sent += 1;
      }
    }
    return sent;
  }

  getConfigReplica(): ConfigReplicaState {
    return this.configState;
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
    return {
      inGroup: this.material !== null,
      nodeId: this.nodeId,
      label: this.label,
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

  private memberEntriesForNode(nodeId: string): AuthorityEntry[] {
    if (!this.authority) return [];
    return authorityMemberEntriesForNode(this.authority, nodeId);
  }

  private findActiveMemberEntry(nodeId: string): AuthorityEntry | null {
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

  private listRevokedMemberSlotIds(doc: AuthorityDocument): string[] {
    const out: string[] = [];
    for (const entry of Object.values(doc.entries)) {
      if (entry.kind !== 'member') continue;
      if (isEffectivelyRevoked(doc, 'member', entry.id)) {
        out.push(entry.id);
      }
    }
    return out.sort();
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
  private isKeyEpochExposedToRevokedMember(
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

    const rawDigests = epochEntry.state.recipientAgreementKeyDigests;
    if (typeof rawDigests !== 'object' || rawDigests === null || Array.isArray(rawDigests)) {
      return true;
    }
    const digestRecord = rawDigests as Record<string, unknown>;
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

    const knownRevoked = epochEntry.state.knownRevokedMemberIds;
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
    for (const revokedSlotId of this.listRevokedMemberSlotIds(doc)) {
      if (!knownSet.has(revokedSlotId)) {
        return true;
      }
    }

    return false;
  }

  private listMembersFrom(doc: AuthorityDocument): ClusterMemberView[] {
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
        version: typeof entry.state.version === 'string' ? entry.state.version : '0.0.0',
        identityPublicPem: typeof entry.state.identityPublicPem === 'string' ? entry.state.identityPublicPem : '',
        agreementPublicPem: typeof entry.state.agreementPublicPem === 'string' ? entry.state.agreementPublicPem : '',
        revoked: isEffectivelyRevoked(doc, 'member', entry.id),
        ...(entry.revoked?.removedUnder ? { removedUnder: entry.revoked.removedUnder } : {}),
      });
    }
    return out.sort((a, b) => a.nodeId.localeCompare(b.nodeId));
  }

  listMembers(): ClusterMemberView[] {
    if (!this.authority) return [];
    return this.listMembersFrom(this.authority);
  }

  private quarantineAfterFailedMandatoryUpdate(revokedOrRotatedPeers: ReadonlySet<string>): void {
    for (const peerId of revokedOrRotatedPeers) {
      this.pendingPeerChallenges.delete(peerId);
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
    if (this.disposed) return { ok: false, reason: 'Cluster group runtime is disposed' };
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
        unsealedJoinVerifier.length > 0 &&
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
    const currentEpochExposed =
      currentGenAfterMerge >= 1 &&
      (conflictingDeltaSealedCurrentKey ||
        conflictingDeltaExposesUnrevokedPriorEpoch ||
        (revokedOrRotatedPeers.size > 0 && !installedNewHigherEpoch && !replacedCurrentEpoch) ||
        this.isKeyEpochExposedToRevokedMember(res.doc, currentGenAfterMerge, rotatedActivePeerIds));
    const requiresForcedRotation = !currentCommitmentValid || currentEpochExposed;

    let finalAuthority: AuthorityDocument = res.doc;
    let finalKeyring: ClusterKeyring = stagedKeyring;
    let finalMaterial: PersistedGroupMaterial = stagedMaterial;
    let finalMaterialChanged = materialChanged;
    let forcedRotationDelta: SignedAuthorityDelta | null = null;

    if (requiresForcedRotation) {
      try {
        const stagedRotation = this.stageSymmetricKeyRotation({
          baseAuthority: res.doc,
          baseMaterial: stagedMaterial,
          baseKeyring: stagedKeyring,
          revokePrevious: true,
          nowMs: this.clock.now(),
        });
        finalAuthority = stagedRotation.nextAuthority;
        finalKeyring = stagedRotation.nextKeyring;
        finalMaterial = stagedRotation.nextMaterial;
        finalMaterialChanged = true;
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
    try {
      this.persistStagedState({
        ...(finalMaterialChanged ? { material: finalMaterial, writeVault: true } : {}),
        authority: finalAuthority,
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

    // Commit staged state only after atomic persistence succeeds.
    this.authority = finalAuthority;
    this.keyring = finalKeyring;
    if (finalMaterialChanged) {
      this.material = finalMaterial;
    }
    for (const peerId of revokedOrRotatedPeers) {
      this.pendingPeerChallenges.delete(peerId);
      this.transport?.revokePeerAuth?.(peerId);
    }
    if (forcedRotationDelta) {
      this.broadcastSignedAuthorityDelta(forcedRotationDelta);
    }

    const finalActiveKey = this.keyring.getCurrentKey();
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
      this.initElection();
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
    }

    return { ok: true };
  }

  private listActiveAgreementMembersFrom(doc: AuthorityDocument): Array<{ readonly nodeId: string; readonly agreementPublicPem: string }> {
    return this.listMembersFrom(doc)
      .filter((m) => !m.revoked && isValidX25519PublicPem(m.agreementPublicPem))
      .map((m) => ({ nodeId: m.nodeId, agreementPublicPem: m.agreementPublicPem }));
  }

  private listActiveAgreementMembers(): Array<{ readonly nodeId: string; readonly agreementPublicPem: string }> {
    if (!this.authority) return [];
    return this.listActiveAgreementMembersFrom(this.authority);
  }

  private broadcastSignedAuthorityDelta(delta: SignedAuthorityDelta): void {
    if (!this.transport || !this.material) return;
    // Send as identity-class Ed25519-signed frame so returning/rekeying peers can verify without holding the new symmetric key
    this.transport.send('*', JSON.stringify({ kind: 'authority.signed', delta }));
  }

  private flushHeldEdits(): void {
    if (this.heldEdits.size === 0 || this.disposed || !this.synced || this.isMemberRevoked(this.nodeId)) return;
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
          this.setReplicatedConfig(edit.path, edit.value, edit.deleted);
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

  private handleIncomingRaw(fromPeerId: string, raw: string): void {
    if (this.disposed) return;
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
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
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
      if (frame.kind === 'mesh.auth') {
        return;
      }
    }
    if (!this.material || !this.authority) return;
    // Identity-class Ed25519-signed authority deltas bypass symmetric group-key check (for returning offline nodes)
    if (
      parsed &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed) &&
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
    let validatedSnapshotResult:
      | { readonly status: 'pending'; readonly received: number; readonly total: number }
      | { readonly status: 'complete'; readonly snapshot: ConfigReplicaState; readonly epoch: number }
      | undefined;
    let validatedSecret:
      | { readonly secretKey: string; readonly value: string; readonly revision: number; readonly origin: string }
      | null
      | undefined;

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
      case 'config.delta': {
        try {
          mergeConfigReplica(this.configState, env.payload as ConfigReplicaState);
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
          return;
        }
        let result;
        try {
          result = this.snapshotTransfers.receiveChunk(env.payload);
        } catch (err) {
          this.rejectedFrames += 1;
          this.lastRejectionReason = err instanceof Error ? err.message : 'Snapshot chunk processing failed';
          return;
        }
        if (result.status === 'rejected') {
          this.rejectedFrames += 1;
          this.lastRejectionReason = result.reason;
          return;
        }
        if (result.status === 'complete') {
          try {
            mergeConfigReplica(this.configState, result.snapshot);
          } catch (err) {
            this.rejectedFrames += 1;
            this.lastRejectionReason = err instanceof Error ? err.message : String(err);
            return;
          }
        }
        validatedSnapshotResult = result;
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
            const lastRevision = this.secretRevisions.get(opened.secretKey);
            if (lastRevision !== undefined && opened.revision <= lastRevision) {
              this.rejectedFrames += 1;
              this.lastRejectionReason = `Config secret revision downgrade rejected for "${opened.secretKey}" (${opened.revision} <= ${lastRevision})`;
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

    this.acceptedFrames += 1;
    for (const listener of [...this.envelopeListeners]) {
      if (this.disposed || this.groupSessionEpoch !== entryEpoch) break;
      try {
        listener(env);
      } catch {
        // isolate individual listeners
      }
    }

    if (
      this.disposed ||
      this.groupSessionEpoch !== entryEpoch ||
      !this.material ||
      !this.authority ||
      this.material.groupId !== env.groupId ||
      this.isMemberRevoked(this.nodeId) ||
      !this.findActiveMemberEntry(env.senderId)
    ) {
      return;
    }

    switch (env.kind) {
      case 'election': {
        try {
          this.election?.handleMessage(env.payload as ElectionMessage);
        } catch (err) {
          this.rejectedFrames += 1;
          this.lastRejectionReason = err instanceof Error ? err.message : 'Election message dispatch failed';
        }
        break;
      }
      case 'config.delta': {
        try {
          const res = mergeConfigReplica(this.configState, env.payload as ConfigReplicaState);
          if (res.changedPaths.length > 0) {
            this.persistStagedState({ configState: res.state });
            this.configState = res.state;
          }
        } catch (err) {
          this.rejectedFrames += 1;
          this.lastRejectionReason = err instanceof Error ? err.message : String(err);
        }
        break;
      }
      case 'config.snapshot.chunk': {
        if (validatedSnapshotResult?.status === 'complete') {
          let snapshotApplied = false;
          try {
            const res = mergeConfigReplica(this.configState, validatedSnapshotResult.snapshot);
            this.persistStagedState({ configState: res.state, synced: true });
            this.configState = res.state;
            this.synced = true;
            snapshotApplied = true;
          } catch (err) {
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
      case 'config.secret': {
        if (validatedSecret) {
          try {
            const lastRevision = this.secretRevisions.get(validatedSecret.secretKey);
            if (lastRevision !== undefined && validatedSecret.revision <= lastRevision) {
              this.rejectedFrames += 1;
              this.lastRejectionReason = `Config secret revision downgrade rejected for "${validatedSecret.secretKey}" (${validatedSecret.revision} <= ${lastRevision})`;
              break;
            }
            const previousSecret = this.secretStore.get(validatedSecret.secretKey);
            this.secretStore.set(validatedSecret.secretKey, validatedSecret.value, 'daemon-needed');
            try {
              this.persistSecretRevision(validatedSecret.secretKey, validatedSecret.revision);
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
            this.rejectedFrames += 1;
            this.lastRejectionReason = err instanceof Error ? err.message : 'Tampered or unaddressed sealed config secret';
          }
        }
        break;
      }
      default:
        break;
    }
  }

  dispose(): Promise<void> {
    if (this.disposePromise) return this.disposePromise;
    this.disposed = true;
    this.groupSessionEpoch += 1;
    this.pendingLeavePromise = null;
    try {
      this.transport?.setInboundAuthenticator?.(null);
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
    this.pendingPeerChallenges.clear();
    this.admissionFailures.clear();
    this.admissionInFlight.clear();
    this.envelopeListeners.clear();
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
        this.snapshotTransfers = new ConfigSnapshotTransfers(() => this.clock.now());
      }
    };
    this.disposePromise = run();
    return this.disposePromise;
  }
}
