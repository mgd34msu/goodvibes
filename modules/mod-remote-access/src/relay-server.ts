import { randomBytes } from 'node:crypto';
import type { Server, ServerWebSocket } from 'bun';
import { redactLocalText } from '@goodvibes/redaction';
import { resolveSafePublicDestination, type DnsLookupFn } from '@goodvibes/sandbox';
import { base64UrlDecode, base64UrlEncode, type RelayIdentityKeyPair } from './relay-crypto.ts';
import { respondRelayHandshake, type RelaySecureChannel } from './relay-handshake.ts';
import {
  DEFAULT_MAX_RELAY_MESSAGE_BYTES,
  MAX_RELAY_CONTROL_FRAME_BYTES,
  RELAY_PROTOCOL_VERSION,
  decodeDaemonPipeFrame,
  encodeDaemonPipeFrame,
  isLoopbackRelayHost,
  parseRelayControlFrame,
  signRelayRegisterProof,
  validateRelayUrl,
  verifyRelayRegisterProof,
  type RelayControlFrame,
  type RelayErrorCode,
} from './relay-protocol.ts';
import {
  DEFAULT_TUNNEL_FRAGMENT_CHUNK_BYTES,
  RELAY_CODE_HEADER,
  RELAY_VIA_HEADER,
  TunnelFragmentJoiner,
  decodeTunnelMessage,
  encodeTunnelMessage,
  fragmentTunnelBytes,
  tunnelFragmentRawChunkBytes,
  tunnelFrameLimit,
  type RelayTunnelMessage,
} from './relay-tunnel.ts';

/**
 * Zero-Knowledge Rendezvous Relay Server + Real Bun.serve WebSocket Adapter + Daemon Registration Client + Stream Pump
 * lifted from v3 `daemon-api/src/{relay-server,relay-registration}.ts`.
 *
 * Uses a minimal structural `RelaySocket` port so both real loopback/TLS WebSockets AND deterministic
 * in-memory pipes work identically with zero sleeps in isolated unit tests.
 */

export interface RelaySocket {
  readonly remoteAddress?: string | undefined;
  sendText(data: string): void;
  sendBinary(data: Uint8Array): void;
  close(code?: number, reason?: string): void;
  onText(cb: (data: string) => void): void;
  onBinary(cb: (data: Uint8Array) => void): void;
  onClose(cb: (code?: number, reason?: string) => void): void;
}

export const MAX_RATE_LIMITER_IPS = 10_000;

export class AddressRateLimiter {
  private readonly buckets = new Map<string, { count: number; resetAt: number }>();

  constructor(
    private readonly limit: number,
    private readonly windowMs = 60_000,
    private readonly nowFn: () => number = () => Date.now(),
  ) {}

  get trackedAddresses(): number {
    return this.buckets.size;
  }

  allow(ip: string): boolean {
    const now = this.nowFn();
    const existing = this.buckets.get(ip);
    if (!existing || existing.resetAt <= now) {
      if (existing) this.buckets.delete(ip);
      if (this.buckets.size >= MAX_RATE_LIMITER_IPS) {
        const oldest = this.buckets.keys().next().value;
        if (oldest !== undefined) this.buckets.delete(oldest);
      }
      this.buckets.set(ip, { count: 1, resetAt: now + this.windowMs });
      return true;
    }
    // Move active IP to tail so Map iteration order preserves true LRU recency
    this.buckets.delete(ip);
    this.buckets.set(ip, existing);
    if (existing.count >= this.limit) return false;
    existing.count += 1;
    return true;
  }
}

export interface RelayServerOptions {
  readonly maxDaemons?: number | undefined;
  readonly maxPipes?: number | undefined;
  readonly maxPipesPerDaemon?: number | undefined;
  readonly maxAttachedSockets?: number | undefined;
  readonly maxPendingChallenges?: number | undefined;
  readonly maxUnauthenticatedSocketsPerIp?: number | undefined;
  readonly challengeTtlMs?: number | undefined;
  readonly maxMessageBytes?: number | undefined;
  readonly maxControlFrameBytes?: number | undefined;
  readonly rateLimitPerMin?: number | undefined;
  readonly attachRateLimitPerMin?: number | undefined;
  readonly nowFn?: (() => number) | undefined;
  /** Optional observer invoked on every forwarded opaque binary frame (useful for zero-knowledge audits). */
  readonly onForwardBinary?: ((meta: { readonly direction: 'c2d' | 'd2c'; readonly pipeId: string; readonly bytes: Uint8Array }) => void) | undefined;
}

interface PendingDaemonChallenge {
  readonly rid: string;
  readonly pub: string;
  readonly nonce: string;
  readonly expiresAt: number;
}

interface RegisteredDaemonSlot {
  readonly rid: string;
  readonly pub: string;
  readonly socket: RelaySocket;
  readonly pipes: Set<string>;
}

interface ActivePipeSlot {
  readonly pipeId: string;
  readonly rid: string;
  readonly clientSocket: RelaySocket;
}

type SocketRole = 'unknown' | 'proving' | 'daemon' | 'client';

/**
 * Zero-knowledge WebSocket rendezvous server:
 * - Never sees plaintext HTTP/RPC payloads or device bearer tokens (pure blind E2E pipe forwarding).
 * - Proves daemon ownership via ECDSA P-256 challenge/prove before binding or replacing a `rid`.
 * - Enforces room limits (`maxDaemons`, `maxPipes`, `maxPipesPerDaemon`), frame size limits
 *   (`maxMessageBytes`, `maxControlFrameBytes`), strict role state machine, and per-IP rate limits.
 */
export class RelayServer {
  private readonly daemons = new Map<string, RegisteredDaemonSlot>();
  private readonly daemonBySocket = new Map<RelaySocket, RegisteredDaemonSlot>();
  private readonly pendingChallenges = new Map<RelaySocket, PendingDaemonChallenge>();
  private readonly pipes = new Map<string, ActivePipeSlot>();
  private readonly pipeByClient = new Map<RelaySocket, ActivePipeSlot>();
  private readonly socketRole = new Map<RelaySocket, SocketRole>();
  private readonly socketAttachedAt = new Map<RelaySocket, number>();
  private readonly socketAddress = new Map<RelaySocket, string>();
  private readonly limiter: AddressRateLimiter;
  private readonly attachLimiter: AddressRateLimiter;
  private readonly nowFn: () => number;
  private readonly maxDaemons: number;
  private readonly maxPipes: number;
  private readonly maxPipesPerDaemon: number;
  private readonly maxAttachedSockets: number;
  private readonly maxPendingChallenges: number;
  private readonly maxUnauthenticatedSocketsPerIp: number;
  private readonly challengeTtlMs: number;
  private readonly maxMessageBytes: number;
  private readonly maxControlFrameBytes: number;
  private readonly onForwardBinary?: RelayServerOptions['onForwardBinary'];

  constructor(options?: RelayServerOptions) {
    this.nowFn = options?.nowFn ?? (() => Date.now());
    this.maxDaemons = options?.maxDaemons ?? 256;
    this.maxPipes = options?.maxPipes ?? 4096;
    this.maxPipesPerDaemon = options?.maxPipesPerDaemon ?? 64;
    this.maxAttachedSockets = Math.max(1, options?.maxAttachedSockets ?? 512);
    this.maxPendingChallenges = Math.max(1, options?.maxPendingChallenges ?? 256);
    this.maxUnauthenticatedSocketsPerIp = Math.max(1, options?.maxUnauthenticatedSocketsPerIp ?? 16);
    this.challengeTtlMs = Math.max(1_000, options?.challengeTtlMs ?? 30_000);
    this.maxMessageBytes = options?.maxMessageBytes ?? DEFAULT_MAX_RELAY_MESSAGE_BYTES;
    this.maxControlFrameBytes = options?.maxControlFrameBytes ?? MAX_RELAY_CONTROL_FRAME_BYTES;
    const handshakeRate = options?.rateLimitPerMin ?? 120;
    this.limiter = new AddressRateLimiter(handshakeRate, 60_000, this.nowFn);
    this.attachLimiter = new AddressRateLimiter(
      Math.max(1, options?.attachRateLimitPerMin ?? Math.max(16, handshakeRate * 2)),
      60_000,
      this.nowFn,
    );
    this.onForwardBinary = options?.onForwardBinary;
  }

  stats(): {
    readonly registeredDaemons: number;
    readonly activePipes: number;
    readonly attachedSockets: number;
    readonly pendingChallenges: number;
  } {
    return {
      registeredDaemons: this.daemons.size,
      activePipes: this.pipes.size,
      attachedSockets: this.socketRole.size,
      pendingChallenges: this.pendingChallenges.size,
    };
  }

  /** Prune expired pending registration challenges and silent unauthenticated sockets past `challengeTtlMs`. */
  pruneExpired(): void {
    this.pruneExpiredChallenges(this.nowFn());
  }

  private detachSocketState(sock: RelaySocket): void {
    this.socketRole.delete(sock);
    this.socketAttachedAt.delete(sock);
    this.socketAddress.delete(sock);
    this.pendingChallenges.delete(sock);
    const daemon = this.daemonBySocket.get(sock);
    if (daemon) {
      this.daemonBySocket.delete(sock);
      if (this.daemons.get(daemon.rid)?.socket === sock) {
        this.daemons.delete(daemon.rid);
      }
      const pids = [...daemon.pipes];
      daemon.pipes.clear();
      const clientSockets: RelaySocket[] = [];
      for (const pid of pids) {
        const pipe = this.pipes.get(pid);
        if (pipe) {
          this.pipes.delete(pid);
          this.pipeByClient.delete(pipe.clientSocket);
          this.socketRole.delete(pipe.clientSocket);
          this.socketAttachedAt.delete(pipe.clientSocket);
          this.socketAddress.delete(pipe.clientSocket);
          this.pendingChallenges.delete(pipe.clientSocket);
          clientSockets.push(pipe.clientSocket);
        }
      }
      for (const clientSock of clientSockets) {
        try { clientSock.close(1001, 'daemon-disconnected'); } catch { /* ignore */ }
      }
    }
    const clientPipe = this.pipeByClient.get(sock);
    if (clientPipe) {
      this.pipeByClient.delete(sock);
      this.pipes.delete(clientPipe.pipeId);
      const targetDaemon = this.daemons.get(clientPipe.rid);
      if (targetDaemon) {
        targetDaemon.pipes.delete(clientPipe.pipeId);
        try {
          targetDaemon.socket.sendText(JSON.stringify({ type: 'pipe-close', pipeId: clientPipe.pipeId, reason: 'client-closed' } satisfies RelayControlFrame));
        } catch { /* ignore */ }
      }
    }
  }

  private evictSocket(sock: RelaySocket, code: number, reason: string): void {
    this.detachSocketState(sock);
    try {
      sock.close(code, reason);
    } catch {
      /* ignore */
    }
  }

  private pruneExpiredChallenges(now: number): void {
    for (const [sock, pending] of [...this.pendingChallenges.entries()]) {
      if (pending.expiresAt <= now) {
        this.evictSocket(sock, 1008, 'challenge-expired');
      }
    }
    for (const [sock, attachedAt] of [...this.socketAttachedAt.entries()]) {
      if (this.socketRole.get(sock) === 'unknown' && attachedAt + this.challengeTtlMs <= now) {
        this.evictSocket(sock, 1008, 'handshake-timeout');
      }
    }
  }

  private countUnauthenticatedSocketsForIp(addr: string): number {
    let count = 0;
    for (const [sock, ip] of this.socketAddress.entries()) {
      if (ip !== addr) continue;
      const role = this.socketRole.get(sock);
      if (role === 'unknown' || role === 'proving') count += 1;
    }
    return count;
  }

  private sendError(sock: RelaySocket, code: RelayErrorCode, message: string): void {
    const frame: RelayControlFrame = { type: 'error', code, message };
    try {
      sock.sendText(JSON.stringify(frame));
    } catch {
      /* ignore */
    }
  }

  attach(socket: RelaySocket): void {
    const now = this.nowFn();
    this.pruneExpiredChallenges(now);
    const addr = socket.remoteAddress ?? 'unknown';
    if (
      this.countUnauthenticatedSocketsForIp(addr) >= this.maxUnauthenticatedSocketsPerIp
      || !this.attachLimiter.allow(addr)
    ) {
      this.sendError(socket, 'rate-limited', 'Too many unauthenticated relay connections from this address');
      this.evictSocket(socket, 1008, 'rate-limited');
      return;
    }
    if (this.socketRole.size >= this.maxAttachedSockets) {
      this.sendError(socket, 'capacity', 'Relay attached socket capacity exceeded');
      this.evictSocket(socket, 1013, 'capacity');
      return;
    }
    this.socketRole.set(socket, 'unknown');
    this.socketAttachedAt.set(socket, now);
    this.socketAddress.set(socket, addr);

    socket.onText((raw) => {
      if (!this.socketRole.has(socket)) return;
      if (Buffer.byteLength(raw, 'utf8') > this.maxControlFrameBytes) {
        this.sendError(socket, 'message-too-large', `Control frame exceeds ${this.maxControlFrameBytes} bytes`);
        this.evictSocket(socket, 1009, 'control-frame-too-large');
        return;
      }
      const frame = parseRelayControlFrame(raw, this.maxControlFrameBytes);
      if (!frame) {
        this.sendError(socket, 'bad-frame', 'Malformed control frame');
        return;
      }
      if ((frame.type === 'register' || frame.type === 'connect') && !this.limiter.allow(addr)) {
        this.sendError(socket, 'rate-limited', 'Rate limit exceeded');
        this.evictSocket(socket, 1008, 'rate-limited');
        return;
      }
      void this.handleControlFrame(socket, frame).catch(() => {
        this.evictSocket(socket, 1011, 'control-error');
      });
    });

    socket.onBinary((bytes) => {
      const role = this.socketRole.get(socket);
      if (!role) return;
      if (bytes.byteLength > this.maxMessageBytes) {
        this.sendError(socket, 'message-too-large', `Frame exceeds ${this.maxMessageBytes} bytes`);
        return;
      }
      // Daemon -> client pipe leg: [16B pipeId][ciphertext]
      const daemon = this.daemonBySocket.get(socket);
      if (role === 'daemon' && daemon) {
        let decoded: { readonly pipeId: string; readonly payload: Uint8Array };
        try {
          decoded = decodeDaemonPipeFrame(bytes);
        } catch {
          this.sendError(socket, 'bad-frame', 'Invalid daemon pipe frame');
          return;
        }
        const pipe = this.pipes.get(decoded.pipeId);
        if (pipe && pipe.rid === daemon.rid) {
          try {
            this.onForwardBinary?.({ direction: 'd2c', pipeId: decoded.pipeId, bytes: decoded.payload });
          } catch {
            /* observer never breaks forwarding */
          }
          try {
            pipe.clientSocket.sendBinary(decoded.payload);
          } catch {
            /* ignore */
          }
        }
        return;
      }

      // Client -> daemon pipe leg: bare opaque ciphertext -> relay prefixes 16B pipeId
      const clientPipe = this.pipeByClient.get(socket);
      if (role === 'client' && clientPipe) {
        const targetDaemon = this.daemons.get(clientPipe.rid);
        if (targetDaemon) {
          try {
            this.onForwardBinary?.({ direction: 'c2d', pipeId: clientPipe.pipeId, bytes });
          } catch {
            /* observer never breaks forwarding */
          }
          try {
            targetDaemon.socket.sendBinary(encodeDaemonPipeFrame(clientPipe.pipeId, bytes));
          } catch {
            /* ignore */
          }
        }
        return;
      }

      this.sendError(socket, 'not-registered', 'Binary data frame received before registration or pairing');
      this.evictSocket(socket, 1008, 'not-registered');
    });

    socket.onClose(() => {
      this.detachSocketState(socket);
    });
  }

  private async handleControlFrame(socket: RelaySocket, frame: RelayControlFrame): Promise<void> {
    const role = this.socketRole.get(socket);
    if (!role) return;

    if (frame.type === 'ping') {
      try {
        socket.sendText(JSON.stringify({ type: 'pong', ts: frame.ts } satisfies RelayControlFrame));
      } catch {
        this.evictSocket(socket, 1011, 'pong-send-failed');
      }
      return;
    }

    if (frame.type === 'register') {
      if (role !== 'unknown') {
        this.sendError(socket, 'bad-frame', `Unexpected register frame in role "${role}"`);
        return;
      }
      if (frame.version !== RELAY_PROTOCOL_VERSION) {
        this.sendError(socket, 'protocol-version', `Relay requires protocol version ${RELAY_PROTOCOL_VERSION}`);
        this.evictSocket(socket, 1002, 'protocol-version');
        return;
      }
      const now = this.nowFn();
      this.pruneExpiredChallenges(now);
      if (this.socketRole.get(socket) !== 'unknown') return;
      if (this.pendingChallenges.size >= this.maxPendingChallenges) {
        this.sendError(socket, 'capacity', 'Relay pending challenge capacity exceeded');
        this.evictSocket(socket, 1013, 'capacity');
        return;
      }
      const nonce = base64UrlEncode(randomBytes(24));
      this.pendingChallenges.set(socket, { rid: frame.rid, pub: frame.pub, nonce, expiresAt: now + this.challengeTtlMs });
      this.socketRole.set(socket, 'proving');
      try {
        socket.sendText(JSON.stringify({ type: 'challenge', nonce } satisfies RelayControlFrame));
      } catch {
        this.evictSocket(socket, 1011, 'challenge-send-failed');
      }
      return;
    }

    if (frame.type === 'prove') {
      if (role !== 'proving') {
        this.sendError(socket, 'bad-proof', 'No matching registration challenge');
        return;
      }
      const pending = this.pendingChallenges.get(socket);
      if (!pending || pending.rid !== frame.rid || pending.nonce !== frame.nonce) {
        this.sendError(socket, 'bad-proof', 'No matching registration challenge');
        return;
      }
      this.pendingChallenges.delete(socket);
      if (pending.expiresAt <= this.nowFn()) {
        this.socketRole.set(socket, 'unknown');
        this.sendError(socket, 'bad-proof', 'Registration challenge expired');
        return;
      }
      const verified = await verifyRelayRegisterProof({
        rid: pending.rid,
        publicKeyBase64Url: pending.pub,
        nonce: pending.nonce,
        signatureBase64Url: frame.sig,
      });
      if (this.socketRole.get(socket) !== 'proving') {
        return;
      }
      if (!verified.ok) {
        this.socketRole.set(socket, 'unknown');
        const code = this.daemons.has(pending.rid) ? 'rid-taken' : (verified.code ?? 'bad-proof');
        this.sendError(socket, code, 'Registration proof failed');
        return;
      }
      const prior = this.daemons.get(pending.rid);
      if (!prior && this.daemons.size >= this.maxDaemons) {
        this.socketRole.set(socket, 'unknown');
        this.sendError(socket, 'capacity', 'Relay daemon capacity exceeded');
        this.evictSocket(socket, 1013, 'capacity');
        return;
      }
      const replaced = Boolean(prior && prior.socket !== socket);
      if (prior && prior.socket !== socket) {
        // Detach prior daemon and all of its pipes from every server map BEFORE notifying/closing sockets
        this.daemons.delete(pending.rid);
        this.daemonBySocket.delete(prior.socket);
        this.socketRole.delete(prior.socket);
        this.socketAddress.delete(prior.socket);
        this.socketAttachedAt.delete(prior.socket);
        this.pendingChallenges.delete(prior.socket);
        const priorPipeIds = [...prior.pipes];
        prior.pipes.clear();
        const priorClientSockets: RelaySocket[] = [];
        for (const pid of priorPipeIds) {
          const pipe = this.pipes.get(pid);
          if (pipe) {
            this.pipes.delete(pid);
            this.pipeByClient.delete(pipe.clientSocket);
            this.socketRole.delete(pipe.clientSocket);
            this.socketAttachedAt.delete(pipe.clientSocket);
            this.socketAddress.delete(pipe.clientSocket);
            this.pendingChallenges.delete(pipe.clientSocket);
            priorClientSockets.push(pipe.clientSocket);
          }
        }
        for (const clientSock of priorClientSockets) {
          try { clientSock.close(1001, 'daemon-replaced'); } catch { /* ignore */ }
        }
        this.sendError(prior.socket, 'replaced', 'Daemon connection replaced by a newer authenticated session');
        try { prior.socket.close(1000, 'replaced'); } catch { /* ignore */ }
      }
      // Re-verify incoming daemon socket is still proving (closing prior sockets could re-entrantly close it)
      if (this.socketRole.get(socket) !== 'proving') {
        return;
      }
      const slot: RegisteredDaemonSlot = { rid: pending.rid, pub: pending.pub, socket, pipes: new Set() };
      this.daemons.set(pending.rid, slot);
      this.daemonBySocket.set(socket, slot);
      this.socketRole.set(socket, 'daemon');
      this.socketAttachedAt.delete(socket);
      try {
        socket.sendText(JSON.stringify({
          type: 'registered',
          rid: pending.rid,
          replaced,
          maxMessageBytes: this.maxMessageBytes,
        } satisfies RelayControlFrame));
      } catch {
        this.evictSocket(socket, 1011, 'register-send-failed');
      }
      return;
    }

    if (frame.type === 'connect') {
      if (role !== 'unknown') {
        this.sendError(socket, 'bad-frame', `Unexpected connect frame in role "${role}"`);
        return;
      }
      if (frame.version !== RELAY_PROTOCOL_VERSION) {
        this.sendError(socket, 'protocol-version', `Relay requires protocol version ${RELAY_PROTOCOL_VERSION}`);
        this.evictSocket(socket, 1002, 'protocol-version');
        return;
      }
      this.pruneExpiredChallenges(this.nowFn());
      if (this.socketRole.get(socket) !== 'unknown') return;
      const daemon = this.daemons.get(frame.rid);
      if (!daemon) {
        this.sendError(socket, 'daemon-offline', `Daemon "${frame.rid}" is not connected`);
        return;
      }
      if (this.pipes.size >= this.maxPipes || daemon.pipes.size >= this.maxPipesPerDaemon) {
        this.sendError(socket, 'pipe-limit', 'Relay pipe capacity exceeded');
        return;
      }
      const pipeId = randomBytes(16).toString('hex');
      const slot: ActivePipeSlot = { pipeId, rid: frame.rid, clientSocket: socket };
      this.pipes.set(pipeId, slot);
      this.pipeByClient.set(socket, slot);
      this.socketRole.set(socket, 'client');
      this.socketAttachedAt.delete(socket);
      daemon.pipes.add(pipeId);
      try {
        daemon.socket.sendText(JSON.stringify({ type: 'pipe-open', pipeId } satisfies RelayControlFrame));
      } catch {
        if (this.pipes.get(pipeId) === slot) this.pipes.delete(pipeId);
        if (this.pipeByClient.get(socket) === slot) this.pipeByClient.delete(socket);
        daemon.pipes.delete(pipeId);
        if (this.socketRole.get(socket) === 'client') {
          this.socketRole.set(socket, 'unknown');
          this.socketAttachedAt.set(socket, this.nowFn());
        }
        this.sendError(socket, 'daemon-offline', `Daemon "${frame.rid}" is not connected`);
        return;
      }
      // Verify pipe slot and client socket were not synchronously torn down during pipe-open dispatch
      if (this.pipes.get(pipeId) !== slot || this.socketRole.get(socket) !== 'client') {
        return;
      }
      try {
        socket.sendText(JSON.stringify({
          type: 'connected',
          rid: frame.rid,
          pipeId,
          maxMessageBytes: this.maxMessageBytes,
        } satisfies RelayControlFrame));
      } catch {
        this.evictSocket(socket, 1011, 'connect-send-failed');
      }
      return;
    }

    if (frame.type === 'pipe-close') {
      const pipe = this.pipes.get(frame.pipeId);
      const daemon = this.daemonBySocket.get(socket);
      if (role === 'daemon' && pipe && daemon && pipe.rid === daemon.rid) {
        this.pipes.delete(pipe.pipeId);
        this.pipeByClient.delete(pipe.clientSocket);
        daemon.pipes.delete(pipe.pipeId);
        this.evictSocket(pipe.clientSocket, 1000, frame.reason ?? 'daemon-closed');
      }
      return;
    }

    this.sendError(socket, 'bad-frame', `Unexpected control frame "${frame.type}" for role "${role}"`);
  }
}

export const MAX_STREAM_PUMP_CHUNKS = 256;

/**
 * Backpressure-bounded SSE/chunked response stream pump for tunneled daemon responses.
 * Caps queued chunks at 256 and emits explicit `stream-overflow` frames when exceeded.
 */
export class DaemonStreamPump {
  private readonly queue: Uint8Array[] = [];
  private droppedChunks = 0;
  private closed = false;

  constructor(private readonly maxChunks = MAX_STREAM_PUMP_CHUNKS) {}

  get pendingChunks(): number {
    return this.queue.length;
  }

  get pendingDropped(): number {
    return this.droppedChunks;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  enqueue(chunk: Uint8Array): boolean {
    if (this.closed) return false;
    if (this.queue.length >= this.maxChunks) {
      this.droppedChunks += 1;
      return false;
    }
    this.queue.push(chunk);
    return true;
  }

  drain(limit = 32): { readonly chunks: readonly Uint8Array[]; readonly droppedChunks: number } {
    const chunks = this.queue.splice(0, limit);
    const dropped = this.droppedChunks;
    this.droppedChunks = 0;
    return { chunks, droppedChunks: dropped };
  }

  close(): void {
    this.closed = true;
    this.queue.length = 0;
  }
}

export type RelayRegistrationState = 'idle' | 'connecting' | 'registered' | 'reconnecting' | 'refused' | 'stopped';

export interface DaemonLocalResponse {
  readonly status: number;
  readonly headers: Record<string, string>;
  readonly body?: Uint8Array | undefined;
  /** Optional streaming response source; when supplied, daemon emits `stream-open`/`stream-data`/`stream-overflow`/`stream-close`. */
  readonly stream?: AsyncIterable<Uint8Array> | undefined;
  readonly streamMaxChunks?: number | undefined;
}

interface DaemonPipeRuntime {
  readonly pipeId: string;
  channel: RelaySecureChannel | null;
  readonly joiner: TunnelFragmentJoiner;
  readonly inflightControllers: Map<string, AbortController>;
  recvQueue: Promise<void>;
  sendQueue: Promise<void>;
  readonly presentedRelayCodes: Set<string>;
}

/**
 * Daemon-side Zero-Knowledge Relay Registration Client lifted from v3 `relay-registration.ts`:
 * - Performs `register` -> `challenge` -> `prove` -> `registered`
 * - Performs per-pipe Noise-NK `respondRelayHandshake` on first binary message
 * - Decrypts ordered tunnel requests, verifies per-device relay code, injects `x-goodvibes-via-relay: 1`,
 *   dispatches locally (single response or backpressure-bounded stream), fragments large responses,
 *   supports `request-cancel` & `ping`/`pong`, and encrypts back over the pipe
 * - Supports instant `closePipesPresenting(predicate, reason)` when a relay code or device is revoked!
 */
export class RelayDaemonRegistration {
  private state: RelayRegistrationState = 'idle';
  private socket: RelaySocket | null = null;
  private challengeReceived = false;
  private proveSent = false;
  private readonly pipes = new Map<string, DaemonPipeRuntime>();
  private readonly stateWaiters: Array<(s: RelayRegistrationState) => void> = [];
  private readonly pongWaiters = new Map<number, Array<{ readonly resolve: () => void; readonly reject: (err: Error) => void }>>();
  private nextPingSeq = 1;
  private maxMessageBytes = DEFAULT_MAX_RELAY_MESSAGE_BYTES;
  private lastError?: string | undefined;
  private lastPongAt?: number | undefined;

  waitUntilState(target: RelayRegistrationState): Promise<RelayRegistrationState> {
    if (this.state === target || this.state === 'refused' || this.state === 'stopped') {
      return Promise.resolve(this.state);
    }
    return new Promise<RelayRegistrationState>((resolve) => {
      const check = (s: RelayRegistrationState): void => {
        if (s === target || s === 'refused' || s === 'stopped') {
          const idx = this.stateWaiters.indexOf(check);
          if (idx !== -1) this.stateWaiters.splice(idx, 1);
          resolve(s);
        }
      };
      this.stateWaiters.push(check);
    });
  }

  private setState(next: RelayRegistrationState): void {
    this.state = next;
    try { this.options.onStateChange?.(next); } catch { /* observer never breaks state */ }
    for (const cb of [...this.stateWaiters]) cb(next);
  }

  private rejectAllPongWaiters(err: Error): void {
    const pending = [...this.pongWaiters.values()];
    this.pongWaiters.clear();
    for (const list of pending) {
      for (const w of list) w.reject(err);
    }
  }

  constructor(
    private readonly options: {
      readonly identity: RelayIdentityKeyPair;
      readonly verifyRelayCode?: ((code: string) => boolean) | undefined;
      readonly dispatchLocalRequest: (req: {
        readonly method: string;
        readonly path: string;
        readonly headers: Record<string, string>;
        readonly body?: Uint8Array | undefined;
        readonly signal: AbortSignal;
      }) => Promise<DaemonLocalResponse>;
      readonly maxPipes?: number | undefined;
      readonly maxInFlightRequests?: number | undefined;
      readonly onStateChange?: ((state: RelayRegistrationState) => void) | undefined;
      readonly getExtraSecrets?: (() => readonly string[]) | undefined;
    },
  ) {}

  private get maxInFlightRequests(): number {
    return Math.max(1, this.options.maxInFlightRequests ?? 64);
  }

  private countInFlightRequests(): number {
    let total = 0;
    for (const p of this.pipes.values()) {
      total += p.inflightControllers.size;
    }
    return total;
  }

  getStatus(): {
    readonly state: RelayRegistrationState;
    readonly rendezvousId: string;
    readonly activePipes: number;
    readonly lastPongAt?: number | undefined;
    readonly lastError?: string | undefined;
  } {
    return {
      state: this.state,
      rendezvousId: this.options.identity.rendezvousId,
      activePipes: this.pipes.size,
      ...(this.lastPongAt !== undefined ? { lastPongAt: this.lastPongAt } : {}),
      ...(this.lastError ? { lastError: redactLocalText(this.lastError, this.options.getExtraSecrets?.()) } : {}),
    };
  }

  async sendPing(ts?: number): Promise<number> {
    const sock = this.socket;
    if (!sock) throw new Error('RelayDaemonRegistration socket is not connected');
    const wireTs = ts ?? (this.nextPingSeq++);
    await new Promise<void>((resolve, reject) => {
      const entry = { resolve, reject };
      const waiters = this.pongWaiters.get(wireTs) ?? [];
      waiters.push(entry);
      this.pongWaiters.set(wireTs, waiters);
      try {
        sock.sendText(JSON.stringify({ type: 'ping', ts: wireTs } satisfies RelayControlFrame));
      } catch (err) {
        const idx = waiters.indexOf(entry);
        if (idx !== -1) waiters.splice(idx, 1);
        if (waiters.length === 0) this.pongWaiters.delete(wireTs);
        const msg = redactLocalText(err instanceof Error ? err.message : String(err), this.options.getExtraSecrets?.());
        reject(new Error(msg));
      }
    });
    return wireTs;
  }

  /** Attach to an open RelaySocket (real WebSocket adapter or in-memory test socket). */
  connectSocket(socket: RelaySocket): void {
    this.cleanupInternal();
    this.socket = socket;
    this.challengeReceived = false;
    this.proveSent = false;
    this.lastError = undefined;
    this.setState('connecting');

    socket.onText((raw) => {
      if (this.socket !== socket) return;
      const frame = parseRelayControlFrame(raw);
      if (!frame) return;
      void this.handleControl(frame, socket).catch((err) => {
        if (this.socket === socket) {
          const errMsg = err instanceof Error && err.message ? err.message : 'control-error';
          this.dropConnection('control-error', 1011, errMsg);
        }
      });
    });

    socket.onBinary((bytes) => {
      if (this.socket !== socket || this.state !== 'registered') return;
      let decoded: { readonly pipeId: string; readonly payload: Uint8Array };
      try {
        decoded = decodeDaemonPipeFrame(bytes);
      } catch {
        return;
      }
      const pipe = this.pipes.get(decoded.pipeId);
      if (!pipe) return;
      pipe.recvQueue = pipe.recvQueue
        .then(() => {
          if (this.socket !== socket || this.state !== 'registered' || this.pipes.get(pipe.pipeId) !== pipe) return;
          return this.handlePipePayload(pipe, decoded.payload);
        })
        .catch(() => {
          if (this.socket === socket) {
            this.closePipeInstance(pipe, 'protocol-error');
          }
        });
    });

    socket.onClose((_code, reason) => {
      if (this.socket !== socket) return;
      this.socket = null;
      this.challengeReceived = false;
      this.proveSent = false;
      const activePipes = [...this.pipes.values()];
      this.pipes.clear();
      for (const p of activePipes) {
        p.joiner.interrupt();
        p.channel?.close();
        for (const ac of p.inflightControllers.values()) ac.abort();
        p.inflightControllers.clear();
      }
      const safeReason = reason
        ? redactLocalText(reason, this.options.getExtraSecrets?.())
        : undefined;
      this.rejectAllPongWaiters(new Error(`Relay socket closed: ${safeReason ?? 'disconnected'}`));
      if (this.state !== 'stopped' && this.state !== 'refused') {
        if (safeReason) this.lastError = safeReason;
        this.setState('reconnecting');
      }
    });

    if (this.socket !== socket || this.state !== 'connecting') return;
    const regFrame: RelayControlFrame = {
      type: 'register',
      version: RELAY_PROTOCOL_VERSION,
      rid: this.options.identity.rendezvousId,
      pub: this.options.identity.publicKeyBase64Url,
    };
    try {
      socket.sendText(JSON.stringify(regFrame));
    } catch (err) {
      const msg = redactLocalText(err instanceof Error ? err.message : String(err), this.options.getExtraSecrets?.());
      this.cleanupInternal();
      this.lastError = msg;
      const currentState = this.getStatus().state;
      if (currentState !== 'stopped' && currentState !== 'refused') {
        this.setState('reconnecting');
      }
      throw new Error(msg);
    }
  }

  private async handleControl(frame: RelayControlFrame, expectedSocket: RelaySocket): Promise<void> {
    if (this.socket !== expectedSocket) return;
    const activeSocket = expectedSocket;
    if (frame.type === 'pong') {
      this.lastPongAt = frame.ts;
      const waiters = this.pongWaiters.get(frame.ts);
      if (waiters && waiters.length > 0) {
        const w = waiters.shift()!;
        if (waiters.length === 0) this.pongWaiters.delete(frame.ts);
        w.resolve();
      }
      return;
    }
    if (frame.type === 'challenge') {
      if (this.state !== 'connecting' || this.challengeReceived) {
        this.dropConnection('unexpected-challenge', 1002, 'Unexpected relay challenge frame');
        return;
      }
      this.challengeReceived = true;
      const sig = await signRelayRegisterProof(this.options.identity, frame.nonce);
      if (this.socket !== activeSocket || this.state !== 'connecting') return;
      const prove: RelayControlFrame = {
        type: 'prove',
        rid: this.options.identity.rendezvousId,
        nonce: frame.nonce,
        sig,
      };
      this.proveSent = true;
      try {
        activeSocket.sendText(JSON.stringify(prove));
      } catch (err) {
        if (this.socket === activeSocket) this.proveSent = false;
        throw err;
      }
      return;
    }
    if (frame.type === 'registered') {
      if (
        this.state !== 'connecting'
        || !this.proveSent
        || frame.rid !== this.options.identity.rendezvousId
      ) {
        this.dropConnection('unexpected-registered', 1002, 'Unexpected relay registered frame');
        return;
      }
      if (typeof frame.maxMessageBytes === 'number' && frame.maxMessageBytes >= 4096) {
        this.maxMessageBytes = frame.maxMessageBytes;
      }
      this.lastError = undefined;
      this.setState('registered');
      return;
    }
    if (frame.type === 'pipe-open') {
      if (this.state !== 'registered') {
        this.dropConnection('unexpected-pipe-open', 1002, 'Unexpected pipe-open before registration');
        return;
      }
      if (!/^[0-9a-f]{32}$/i.test(frame.pipeId)) {
        this.dropConnection('invalid-pipe-id', 1002, `Malformed relay pipeId: "${frame.pipeId}"`);
        return;
      }
      const pipeId = frame.pipeId.toLowerCase();
      const existing = this.pipes.get(pipeId);
      if (existing) {
        this.pipes.delete(pipeId);
        existing.joiner.interrupt();
        existing.channel?.close();
        for (const ac of existing.inflightControllers.values()) ac.abort();
        existing.inflightControllers.clear();
      }
      if (this.pipes.size >= (this.options.maxPipes ?? 512)) {
        try {
          activeSocket.sendText(JSON.stringify({ type: 'pipe-close', pipeId, reason: 'pipe-limit' } satisfies RelayControlFrame));
        } catch { /* ignore */ }
        return;
      }
      this.pipes.set(pipeId, {
        pipeId,
        channel: null,
        joiner: new TunnelFragmentJoiner(),
        inflightControllers: new Map(),
        recvQueue: Promise.resolve(),
        sendQueue: Promise.resolve(),
        presentedRelayCodes: new Set(),
      });
      return;
    }
    if (frame.type === 'pipe-close') {
      const pipeId = frame.pipeId.toLowerCase();
      const p = this.pipes.get(pipeId);
      if (p) {
        this.pipes.delete(pipeId);
        p.joiner.interrupt();
        p.channel?.close();
        for (const ac of p.inflightControllers.values()) ac.abort();
        p.inflightControllers.clear();
      }
      return;
    }
    if (frame.type === 'error') {
      const redactedMsg = redactLocalText(`${frame.code}: ${frame.message}`, this.options.getExtraSecrets?.());
      this.lastError = redactedMsg;
      if (
        frame.code === 'bad-proof'
        || frame.code === 'rid-mismatch'
        || frame.code === 'rid-taken'
        || frame.code === 'protocol-version'
        || frame.code === 'replaced'
      ) {
        this.socket = null;
        this.challengeReceived = false;
        this.proveSent = false;
        const activePipes = [...this.pipes.values()];
        this.pipes.clear();
        for (const p of activePipes) {
          p.joiner.interrupt();
          p.channel?.close();
          for (const ac of p.inflightControllers.values()) ac.abort();
          p.inflightControllers.clear();
        }
        this.rejectAllPongWaiters(new Error(`Relay registration refused (${redactedMsg})`));
        try { activeSocket.close(1000, frame.code); } catch { /* ignore */ }
        this.setState('refused');
      }
    }
  }

  private async handlePipePayload(pipe: DaemonPipeRuntime, payload: Uint8Array): Promise<void> {
    const activeSocket = this.socket;
    if (!activeSocket || this.pipes.get(pipe.pipeId) !== pipe) return;

    // First message on a new pipe is Noise-NK handshake message1 (65B client ephemeral pub)
    if (!pipe.channel) {
      try {
        const { message2, channel } = await respondRelayHandshake(this.options.identity, payload);
        if (this.socket !== activeSocket || this.pipes.get(pipe.pipeId) !== pipe) {
          channel.close();
          return;
        }
        pipe.channel = channel;
        activeSocket.sendBinary(encodeDaemonPipeFrame(pipe.pipeId, message2));
      } catch {
        this.closePipeInstance(pipe, 'handshake-failed');
      }
      return;
    }

    let plaintext: Uint8Array;
    try {
      plaintext = await pipe.channel.open(payload);
    } catch {
      this.closePipeInstance(pipe, 'decrypt-failed');
      return;
    }
    if (this.socket !== activeSocket || this.pipes.get(pipe.pipeId) !== pipe) return;

    let tunnelMsg: RelayTunnelMessage;
    try {
      tunnelMsg = decodeTunnelMessage(plaintext);
    } catch {
      this.closePipeInstance(pipe, 'bad-tunnel-frame');
      return;
    }

    const joined = pipe.joiner.feed(tunnelMsg);
    if (joined.state === 'pending') return;
    if (joined.state === 'error') {
      this.closePipeInstance(pipe, joined.code);
      return;
    }

    const msg = joined.message;
    if (msg.kind === 'request-cancel') {
      const ac = pipe.inflightControllers.get(msg.id);
      if (ac) {
        ac.abort();
        pipe.inflightControllers.delete(msg.id);
      }
      pipe.joiner.interrupt(msg.id);
      return;
    }
    if (msg.kind !== 'request') return;

    // Reject duplicate active msg.id cleanly without overwriting/leaking the in-flight AbortController
    if (pipe.inflightControllers.has(msg.id)) {
      this.closePipeInstance(pipe, 'duplicate-request-id');
      return;
    }
    // Enforce global maxInFlightRequests cap (default 64) without leaking counters
    if (this.countInFlightRequests() >= this.maxInFlightRequests) {
      void this.sendTunnelResponse(pipe, {
        kind: 'response',
        id: msg.id,
        status: 503,
        headers: { 'content-type': 'application/json', 'retry-after': '1' },
        bodyBase64: base64UrlEncode(new TextEncoder().encode(JSON.stringify({
          code: 'TOO_MANY_INFLIGHT_REQUESTS',
          error: 'Daemon relay in-flight request capacity exceeded',
        }))),
      }).catch(() => {});
      return;
    }
    const ac = new AbortController();
    pipe.inflightControllers.set(msg.id, ac);

    // Launch request dispatch & streaming concurrently OUTSIDE `pipe.recvQueue` so `request-cancel`
    // and multiplexed requests execute immediately without head-of-line blocking!
    void this.executeTunnelRequest(pipe, msg, ac).catch(() => {
      this.closePipeInstance(pipe, 'tunnel-request-error');
    });
  }

  private async executeTunnelRequest(
    pipe: DaemonPipeRuntime,
    msg: Extract<RelayTunnelMessage, { readonly kind: 'request' }>,
    ac: AbortController,
  ): Promise<void> {
    try {
      // Normalize headers (stripping untrusted hop-by-hop framing headers), enforce relay code verification,
      // and ALWAYS stamp `x-goodvibes-via-relay: 1`
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(msg.headers)) {
        const lower = k.toLowerCase();
        if (lower === 'transfer-encoding' || lower === 'content-length') continue;
        headers[lower] = v;
      }
      const presentedCode = headers[RELAY_CODE_HEADER]?.trim();
      if (this.options.verifyRelayCode) {
        if (!presentedCode || !this.options.verifyRelayCode(presentedCode)) {
          await this.sendTunnelResponse(pipe, {
            kind: 'response',
            id: msg.id,
            status: 401,
            headers: { 'content-type': 'application/json' },
            bodyBase64: Buffer.from(JSON.stringify({ error: 'Invalid or revoked relay code' })).toString('base64url'),
          });
          this.closePipeInstance(pipe, 'relay-code-revoked');
          return;
        }
      }
      if (presentedCode) pipe.presentedRelayCodes.add(presentedCode);
      headers[RELAY_VIA_HEADER] = '1';

      const bodyBytes = msg.bodyBase64 !== undefined ? base64UrlDecode(msg.bodyBase64) : undefined;
      if (bodyBytes !== undefined) {
        headers['content-length'] = String(bodyBytes.byteLength);
      }
      let resp: DaemonLocalResponse;
      try {
        resp = await this.options.dispatchLocalRequest({
          method: msg.method,
          path: msg.path,
          headers,
          signal: ac.signal,
          ...(bodyBytes ? { body: bodyBytes } : {}),
        });
      } catch (err) {
        if (!ac.signal.aborted && this.pipes.get(pipe.pipeId) === pipe) {
          await this.sendTunnelResponse(pipe, {
            kind: 'response',
            id: msg.id,
            status: 502,
            headers: { 'content-type': 'application/json' },
            bodyBase64: base64UrlEncode(new TextEncoder().encode(JSON.stringify({
              error: redactLocalText(err instanceof Error ? err.message : String(err), this.options.getExtraSecrets?.()),
            }))),
          });
        }
        return;
      }

      if (ac.signal.aborted || this.pipes.get(pipe.pipeId) !== pipe) return;

      if (resp.stream) {
        await this.sendTunnelResponse(pipe, {
          kind: 'stream-open',
          id: msg.id,
          status: resp.status,
          headers: resp.headers,
        });
        if (ac.signal.aborted || this.pipes.get(pipe.pipeId) !== pipe) return;
        const pump = new DaemonStreamPump(resp.streamMaxChunks ?? MAX_STREAM_PUMP_CHUNKS);
        let drainPromise: Promise<void> | null = null;
        let drainError: unknown = null;

        const runDrainLoop = async (): Promise<void> => {
          try {
            while (!ac.signal.aborted && !pump.isClosed && this.pipes.get(pipe.pipeId) === pipe && (pump.pendingChunks > 0 || pump.pendingDropped > 0)) {
              const { chunks, droppedChunks } = pump.drain(1);
              for (const c of chunks) {
                if (ac.signal.aborted || pump.isClosed || this.pipes.get(pipe.pipeId) !== pipe) return;
                await this.sendTunnelResponse(pipe, { kind: 'stream-data', id: msg.id, chunkBase64: base64UrlEncode(c) });
              }
              if (droppedChunks > 0 && !ac.signal.aborted && !pump.isClosed && this.pipes.get(pipe.pipeId) === pipe) {
                await this.sendTunnelResponse(pipe, { kind: 'stream-overflow', id: msg.id, droppedChunks });
              }
            }
          } catch (err) {
            drainError = err;
          }
        };

        const scheduleDrain = (): void => {
          if (drainPromise || drainError) return;
          const p = runDrainLoop().finally(() => {
            if (drainPromise === p) drainPromise = null;
            if (!ac.signal.aborted && !pump.isClosed && !drainError && this.pipes.get(pipe.pipeId) === pipe && (pump.pendingChunks > 0 || pump.pendingDropped > 0)) {
              scheduleDrain();
            }
          });
          drainPromise = p;
        };

        const onAbort = (): void => {
          pump.close();
        };
        ac.signal.addEventListener('abort', onAbort, { once: true });

        try {
          for await (const chunk of resp.stream) {
            if (ac.signal.aborted || drainError || this.pipes.get(pipe.pipeId) !== pipe) break;
            pump.enqueue(chunk);
            scheduleDrain();
          }
          while (drainPromise) {
            await drainPromise;
          }
          if (drainError) throw drainError;
          // Final sweep for any remaining queued chunks or overflow counters
          while (!ac.signal.aborted && this.pipes.get(pipe.pipeId) === pipe && (pump.pendingChunks > 0 || pump.pendingDropped > 0)) {
            const finalDrain = pump.drain(MAX_STREAM_PUMP_CHUNKS);
            for (const c of finalDrain.chunks) {
              if (ac.signal.aborted || this.pipes.get(pipe.pipeId) !== pipe) break;
              await this.sendTunnelResponse(pipe, { kind: 'stream-data', id: msg.id, chunkBase64: base64UrlEncode(c) });
            }
            if (finalDrain.droppedChunks > 0 && !ac.signal.aborted && this.pipes.get(pipe.pipeId) === pipe) {
              await this.sendTunnelResponse(pipe, { kind: 'stream-overflow', id: msg.id, droppedChunks: finalDrain.droppedChunks });
            }
          }
          if (!ac.signal.aborted && this.pipes.get(pipe.pipeId) === pipe) {
            await this.sendTunnelResponse(pipe, { kind: 'stream-close', id: msg.id });
          }
        } catch (err) {
          pump.close();
          while (drainPromise) {
            await drainPromise;
          }
          if (!ac.signal.aborted && this.pipes.get(pipe.pipeId) === pipe) {
            await this.sendTunnelResponse(pipe, {
              kind: 'stream-close',
              id: msg.id,
              error: redactLocalText(err instanceof Error ? err.message : String(err), this.options.getExtraSecrets?.()),
            });
          }
        } finally {
          ac.signal.removeEventListener('abort', onAbort);
          pump.close();
        }
        return;
      }

      await this.sendTunnelResponse(pipe, {
        kind: 'response',
        id: msg.id,
        status: resp.status,
        headers: resp.headers,
        bodyBase64: base64UrlEncode(resp.body ?? new Uint8Array(0)),
      });
    } catch {
      this.closePipeInstance(pipe, 'tunnel-request-error');
    } finally {
      if (pipe.inflightControllers.get(msg.id) === ac) {
        pipe.inflightControllers.delete(msg.id);
      }
    }
  }

  private closePipeInstance(pipe: DaemonPipeRuntime, reason = 'closed'): void {
    if (this.pipes.get(pipe.pipeId) !== pipe) return;
    this.closePipe(pipe.pipeId, reason);
  }

  private sendTunnelResponse(pipe: DaemonPipeRuntime, resp: RelayTunnelMessage): Promise<void> {
    const task = pipe.sendQueue.then(async () => {
      const initialSock = this.socket;
      const initialCh = pipe.channel;
      if (!initialSock || !initialCh || initialCh.closed || this.pipes.get(pipe.pipeId) !== pipe) return;
      const encoded = encodeTunnelMessage(resp);
      const limit = Math.min(DEFAULT_TUNNEL_FRAGMENT_CHUNK_BYTES, tunnelFrameLimit(this.maxMessageBytes));
      if (encoded.byteLength > limit) {
        const chunkBytes = tunnelFragmentRawChunkBytes(this.maxMessageBytes);
        const frags = fragmentTunnelBytes(resp.id, encoded, chunkBytes);
        for (const f of frags) {
          const sock = this.socket;
          const ch = pipe.channel;
          if (!sock || !ch || ch.closed || this.pipes.get(pipe.pipeId) !== pipe) return;
          const sealed = await ch.seal(encodeTunnelMessage(f));
          if (this.socket !== sock || pipe.channel !== ch || ch.closed || this.pipes.get(pipe.pipeId) !== pipe) return;
          try {
            sock.sendBinary(encodeDaemonPipeFrame(pipe.pipeId, sealed));
          } catch (err) {
            this.closePipeInstance(pipe, 'send-failed');
            throw err;
          }
        }
        return;
      }
      const sealed = await initialCh.seal(encoded);
      if (this.socket !== initialSock || pipe.channel !== initialCh || initialCh.closed || this.pipes.get(pipe.pipeId) !== pipe) return;
      try {
        initialSock.sendBinary(encodeDaemonPipeFrame(pipe.pipeId, sealed));
      } catch (err) {
        this.closePipeInstance(pipe, 'send-failed');
        throw err;
      }
    });
    pipe.sendQueue = task.catch(() => {});
    return task;
  }

  closePipe(pipeId: string, reason = 'closed'): void {
    const p = this.pipes.get(pipeId);
    if (!p) return;
    this.pipes.delete(pipeId);
    p.joiner.interrupt();
    p.channel?.close();
    for (const ac of p.inflightControllers.values()) ac.abort();
    p.inflightControllers.clear();
    try {
      this.socket?.sendText(JSON.stringify({ type: 'pipe-close', pipeId, reason } satisfies RelayControlFrame));
    } catch {
      /* ignore */
    }
  }

  /** Immediately sever all live E2E pipes presenting any revoked relay code. */
  closePipesPresenting(predicate: (relayCode: string | undefined) => boolean, reason = 'revoked'): number {
    let closed = 0;
    for (const [pipeId, pipe] of [...this.pipes.entries()]) {
      const matched = pipe.presentedRelayCodes.size === 0
        ? predicate(undefined)
        : [...pipe.presentedRelayCodes].some((code) => predicate(code));
      if (matched) {
        this.closePipe(pipeId, reason);
        closed += 1;
      }
    }
    return closed;
  }

  private cleanupInternal(): void {
    this.challengeReceived = false;
    this.proveSent = false;
    const sock = this.socket;
    this.socket = null;
    const activePipes = [...this.pipes.values()];
    this.pipes.clear();
    for (const p of activePipes) {
      p.joiner.interrupt();
      p.channel?.close();
      for (const ac of p.inflightControllers.values()) ac.abort();
      p.inflightControllers.clear();
    }
    this.rejectAllPongWaiters(new Error('RelayDaemonRegistration stopped'));
    try { sock?.close(1000, 'daemon-stopped'); } catch { /* ignore */ }
  }

  /** Force-abandon a silent/half-open or protocol-violating connection and transition to `'reconnecting'`. */
  dropConnection(reason = 'keepalive-timeout', closeCode = 1011, lastErrorOverride?: string): void {
    if (this.state === 'stopped' || this.state === 'refused') return;
    const safeReason = redactLocalText(reason, this.options.getExtraSecrets?.());
    const safeError = lastErrorOverride !== undefined
      ? redactLocalText(lastErrorOverride, this.options.getExtraSecrets?.())
      : safeReason;
    this.lastError = safeError;
    this.challengeReceived = false;
    this.proveSent = false;
    const sock = this.socket;
    this.socket = null;
    const activePipes = [...this.pipes.values()];
    this.pipes.clear();
    for (const p of activePipes) {
      p.joiner.interrupt();
      p.channel?.close();
      for (const ac of p.inflightControllers.values()) ac.abort();
      p.inflightControllers.clear();
    }
    this.rejectAllPongWaiters(new Error(`Relay connection dropped: ${safeError}`));
    try { sock?.close(closeCode, safeReason); } catch { /* ignore */ }
    this.setState('reconnecting');
  }

  stop(): void {
    this.cleanupInternal();
    this.setState('stopped');
  }
}

// ─── Real Loopback/Network WebSocket Adapters ────────────────────────────────

interface BunRelaySocketData {
  readonly remoteAddress: string;
  readonly textHandlers: Array<(s: string) => void>;
  readonly binHandlers: Array<(b: Uint8Array) => void>;
  readonly closeHandlers: Array<(c?: number, r?: string) => void>;
  closedInfo: { readonly code: number; readonly reason: string } | null;
}

export interface BunRelayServerHandle {
  readonly server: Server<BunRelaySocketData>;
  readonly relayServer: RelayServer;
  readonly port: number;
  readonly url: string;
  readonly healthUrl: string;
  stop(): void;
}

/**
 * Create a real `Bun.serve` WebSocket zero-knowledge relay server wrapping `RelayServer`.
 * Defaults to loopback (`127.0.0.1`, port `0` for ephemeral test binding).
 */
export function createBunRelayServer(options?: RelayServerOptions & {
  readonly hostname?: string | undefined;
  readonly port?: number | undefined;
}): BunRelayServerHandle {
  const relayServer = new RelayServer(options);
  const hostname = options?.hostname ?? '127.0.0.1';
  const port = options?.port ?? 0;

  const server = Bun.serve<BunRelaySocketData>({
    hostname,
    port,
    fetch(req, srv) {
      const url = new URL(req.url);
      if (url.pathname === '/health') {
        return Response.json({ ok: true, protocol: RELAY_PROTOCOL_VERSION, ...relayServer.stats() });
      }
      if (url.pathname === '/ws' || url.pathname === '/') {
        const ip = srv.requestIP(req)?.address ?? '127.0.0.1';
        const upgraded = srv.upgrade(req, {
          data: {
            remoteAddress: ip,
            textHandlers: [],
            binHandlers: [],
            closeHandlers: [],
            closedInfo: null,
          },
        });
        if (upgraded) return undefined;
        return new Response('WebSocket upgrade required', { status: 426 });
      }
      return new Response('Not Found', { status: 404 });
    },
    websocket: {
      maxPayloadLength: (options?.maxMessageBytes ?? DEFAULT_MAX_RELAY_MESSAGE_BYTES) + 4096,
      open(ws: ServerWebSocket<BunRelaySocketData>) {
        const adapter: RelaySocket = {
          remoteAddress: ws.data.remoteAddress,
          sendText: (data) => {
            if (ws.data.closedInfo !== null || ws.readyState !== WebSocket.OPEN) {
              throw new Error('Relay ServerWebSocket is not open');
            }
            const sent = ws.send(data);
            if (sent === 0 && data.length > 0) {
              throw new Error('Relay ServerWebSocket send dropped');
            }
          },
          sendBinary: (data) => {
            if (ws.data.closedInfo !== null || ws.readyState !== WebSocket.OPEN) {
              throw new Error('Relay ServerWebSocket is not open');
            }
            const sent = ws.send(data);
            if (sent === 0 && data.byteLength > 0) {
              throw new Error('Relay ServerWebSocket send dropped');
            }
          },
          close: (code, reason) => { try { ws.close(code, reason); } catch { /* ignore */ } },
          onText: (cb) => { ws.data.textHandlers.push(cb); },
          onBinary: (cb) => { ws.data.binHandlers.push(cb); },
          onClose: (cb) => {
            if (ws.data.closedInfo !== null) {
              try {
                cb(ws.data.closedInfo.code, ws.data.closedInfo.reason);
              } catch {
                /* isolate handler errors */
              }
              return;
            }
            ws.data.closeHandlers.push(cb);
          },
        };
        relayServer.attach(adapter);
      },
      message(ws, message) {
        if (typeof message === 'string') {
          for (const cb of [...ws.data.textHandlers]) {
            try {
              cb(message);
            } catch {
              /* isolate handler errors */
            }
          }
        } else {
          const bytes = new Uint8Array(message);
          for (const cb of [...ws.data.binHandlers]) {
            try {
              cb(bytes);
            } catch {
              /* isolate handler errors */
            }
          }
        }
      },
      close(ws, code, reason) {
        if (ws.data.closedInfo !== null) return;
        ws.data.closedInfo = { code, reason };
        const handlers = ws.data.closeHandlers.splice(0, ws.data.closeHandlers.length);
        for (const cb of handlers) {
          try {
            cb(code, reason);
          } catch {
            /* isolate handler errors */
          }
        }
      },
    },
  });

  const pruneIntervalMs = Math.max(1_000, Math.min(30_000, Math.floor((options?.challengeTtlMs ?? 30_000) / 2)));
  const pruneTimer = setInterval(() => {
    relayServer.pruneExpired();
  }, pruneIntervalMs);
  (pruneTimer as unknown as { unref?: () => void }).unref?.();

  const boundPort = server.port ?? port;
  const formattedHost = hostname.includes(':') && !hostname.startsWith('[') ? `[${hostname}]` : hostname;
  return {
    server,
    relayServer,
    port: boundPort,
    url: `ws://${formattedHost}:${boundPort}/ws`,
    healthUrl: `http://${formattedHost}:${boundPort}/health`,
    stop() {
      clearInterval(pruneTimer);
      server.stop(true);
    },
  };
}

const DEFAULT_RELAY_WS_CONNECT_TIMEOUT_MS = 10_000;
const MAX_EARLY_RELAY_MESSAGES = 256;

/**
 * Open a real client `WebSocket` and adapt it to `RelaySocket`, resolving once the socket is open.
 * Fail-closed SSRF guard: unless `options.allowLoopback === true`, validates `wss://` via `validateRelayUrl`
 * AND resolves DNS through `resolveSafePublicDestination(..., { requireHttps: true })` before connecting.
 */
export async function connectRelayWebSocket(
  wsUrl: string,
  options?: {
    readonly allowLoopback?: boolean | undefined;
    readonly dnsLookupFn?: DnsLookupFn | undefined;
    readonly connectTimeoutMs?: number | undefined;
    readonly getExtraSecrets?: (() => readonly string[]) | undefined;
  },
): Promise<RelaySocket> {
  const parsed = validateRelayUrl(wsUrl, { allowLoopback: options?.allowLoopback });
  const safeDisplayUrl = redactLocalText(`${parsed.origin}${parsed.pathname}`, options?.getExtraSecrets?.());
  if (!(options?.allowLoopback && isLoopbackRelayHost(parsed.hostname))) {
    const httpsUrl = new URL(parsed.toString());
    httpsUrl.protocol = 'https:';
    await resolveSafePublicDestination(httpsUrl.toString(), options?.dnsLookupFn, {
      requireHttps: true,
    });
  }
  const timeoutMs = Math.max(1, Math.trunc(options?.connectTimeoutMs ?? DEFAULT_RELAY_WS_CONNECT_TIMEOUT_MS));
  return new Promise<RelaySocket>((resolve, reject) => {
    const ws = new WebSocket(parsed.toString());
    ws.binaryType = 'arraybuffer';
    const textHandlers: Array<(s: string) => void> = [];
    const binHandlers: Array<(b: Uint8Array) => void> = [];
    const closeHandlers: Array<(c?: number, r?: string) => void> = [];
    const pendingTextMessages: string[] = [];
    const pendingBinMessages: Uint8Array[] = [];
    let closedInfo: { readonly code: number; readonly reason: string } | null = null;
    let opened = false;
    let settled = false;

    let timer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
      timer = null;
      if (settled) return;
      settled = true;
      try { ws.close(1000, 'connect-timeout'); } catch { /* ignore */ }
      reject(new Error(`WebSocket connection timed out after ${timeoutMs}ms for ${safeDisplayUrl}`));
    }, timeoutMs);
    (timer as unknown as { unref?: () => void }).unref?.();

    const clearConnectTimer = (): void => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    };

    const adapter: RelaySocket = {
      sendText: (data) => {
        if (closedInfo !== null || ws.readyState !== WebSocket.OPEN) {
          throw new Error('Relay WebSocket is not open');
        }
        ws.send(data);
      },
      sendBinary: (data) => {
        if (closedInfo !== null || ws.readyState !== WebSocket.OPEN) {
          throw new Error('Relay WebSocket is not open');
        }
        ws.send(data);
      },
      close: (code, reason) => { try { ws.close(code, reason); } catch { /* ignore */ } },
      onText: (cb) => {
        textHandlers.push(cb);
        if (pendingTextMessages.length > 0) {
          const queued = pendingTextMessages.splice(0, pendingTextMessages.length);
          for (const msg of queued) {
            try {
              cb(msg);
            } catch {
              /* isolate handler errors */
            }
          }
        }
      },
      onBinary: (cb) => {
        binHandlers.push(cb);
        if (pendingBinMessages.length > 0) {
          const queued = pendingBinMessages.splice(0, pendingBinMessages.length);
          for (const msg of queued) {
            try {
              cb(msg);
            } catch {
              /* isolate handler errors */
            }
          }
        }
      },
      onClose: (cb) => {
        if (closedInfo !== null) {
          try {
            cb(closedInfo.code, closedInfo.reason);
          } catch {
            /* isolate handler errors */
          }
          return;
        }
        closeHandlers.push(cb);
      },
    };

    ws.addEventListener('open', () => {
      clearConnectTimer();
      if (settled) {
        try { ws.close(1000, 'connect-timeout'); } catch { /* ignore */ }
        return;
      }
      opened = true;
      settled = true;
      resolve(adapter);
    });
    ws.addEventListener('error', () => {
      clearConnectTimer();
      if (!settled) {
        settled = true;
        reject(new Error(`WebSocket connection failed for ${safeDisplayUrl}`));
      }
    });
    ws.addEventListener('message', (ev) => {
      if (!opened) return;
      if (typeof ev.data === 'string') {
        if (textHandlers.length === 0) {
          if (pendingTextMessages.length < MAX_EARLY_RELAY_MESSAGES) {
            pendingTextMessages.push(ev.data);
          }
          return;
        }
        for (const cb of [...textHandlers]) {
          try {
            cb(ev.data);
          } catch {
            /* isolate handler errors */
          }
        }
      } else if (ev.data instanceof ArrayBuffer || ArrayBuffer.isView(ev.data)) {
        const bytes = ev.data instanceof ArrayBuffer
          ? new Uint8Array(ev.data)
          : new Uint8Array(ev.data.buffer, ev.data.byteOffset, ev.data.byteLength).slice();
        if (binHandlers.length === 0) {
          if (pendingBinMessages.length < MAX_EARLY_RELAY_MESSAGES) {
            pendingBinMessages.push(bytes);
          }
          return;
        }
        for (const cb of [...binHandlers]) {
          try {
            cb(bytes);
          } catch {
            /* isolate handler errors */
          }
        }
      }
    });
    ws.addEventListener('close', (ev) => {
      clearConnectTimer();
      const safeReason = ev.reason
        ? redactLocalText(ev.reason, options?.getExtraSecrets?.())
        : '';
      if (!settled) {
        settled = true;
        closedInfo = { code: ev.code, reason: safeReason };
        reject(new Error(`WebSocket closed before open for ${safeDisplayUrl} (code=${ev.code}${safeReason ? `, reason=${safeReason}` : ''})`));
        return;
      }
      if (!opened || closedInfo !== null) return;
      closedInfo = { code: ev.code, reason: safeReason };
      const handlers = closeHandlers.splice(0, closeHandlers.length);
      for (const cb of handlers) {
        try {
          cb(closedInfo.code, closedInfo.reason);
        } catch {
          /* isolate handler errors */
        }
      }
    });
  });
}

/**
 * Create a paired in-memory `RelaySocket` pipe for deterministic zero-sleep relay integration tests.
 */
export function createMemoryRelaySocketPair(remoteAddress = '127.0.0.1'): { readonly left: RelaySocket; readonly right: RelaySocket } {
  const leftText: Array<(s: string) => void> = [];
  const leftBin: Array<(b: Uint8Array) => void> = [];
  const leftClose: Array<(c?: number, r?: string) => void> = [];
  const rightText: Array<(s: string) => void> = [];
  const rightBin: Array<(b: Uint8Array) => void> = [];
  const rightClose: Array<(c?: number, r?: string) => void> = [];
  let closedInfo: { readonly code?: number | undefined; readonly reason?: string | undefined } | null = null;

  const fireClose = (code?: number, reason?: string): void => {
    if (closedInfo !== null) return;
    closedInfo = { code, reason };
    const leftHandlers = leftClose.splice(0, leftClose.length);
    const rightHandlers = rightClose.splice(0, rightClose.length);
    for (const cb of leftHandlers) {
      try { cb(code, reason); } catch { /* isolate handler errors */ }
    }
    for (const cb of rightHandlers) {
      try { cb(code, reason); } catch { /* isolate handler errors */ }
    }
  };

  const deliverText = (handlers: Array<(s: string) => void>, data: string): void => {
    if (closedInfo !== null) {
      throw new Error('Relay WebSocket is not open');
    }
    for (const cb of [...handlers]) {
      if (closedInfo !== null) break;
      try { cb(data); } catch { /* isolate handler errors */ }
    }
  };

  const deliverBinary = (handlers: Array<(b: Uint8Array) => void>, data: Uint8Array): void => {
    if (closedInfo !== null) {
      throw new Error('Relay WebSocket is not open');
    }
    for (const cb of [...handlers]) {
      if (closedInfo !== null) break;
      try { cb(new Uint8Array(data)); } catch { /* isolate handler errors */ }
    }
  };

  const attachClose = (handlers: Array<(c?: number, r?: string) => void>, cb: (c?: number, r?: string) => void): void => {
    if (closedInfo !== null) {
      try { cb(closedInfo.code, closedInfo.reason); } catch { /* isolate handler errors */ }
      return;
    }
    handlers.push(cb);
  };

  const left: RelaySocket = {
    remoteAddress,
    sendText: (d) => deliverText(rightText, d),
    sendBinary: (d) => deliverBinary(rightBin, d),
    close: (c, r) => fireClose(c, r),
    onText: (cb) => { leftText.push(cb); },
    onBinary: (cb) => { leftBin.push(cb); },
    onClose: (cb) => attachClose(leftClose, cb),
  };
  const right: RelaySocket = {
    remoteAddress,
    sendText: (d) => deliverText(leftText, d),
    sendBinary: (d) => deliverBinary(leftBin, d),
    close: (c, r) => fireClose(c, r),
    onText: (cb) => { rightText.push(cb); },
    onBinary: (cb) => { rightBin.push(cb); },
    onClose: (cb) => attachClose(rightClose, cb),
  };
  return { left, right };
}
