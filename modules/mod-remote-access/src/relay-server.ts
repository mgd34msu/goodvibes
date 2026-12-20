import { createHash, randomBytes } from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns/promises';
import * as net from 'node:net';
import * as tls from 'node:tls';
import type { Server, ServerWebSocket } from 'bun';
import { redactLocalText } from '@goodvibes/redaction';
import { isRestrictedHost, resolveSafePublicDestination, type DnsLookupFn } from '@goodvibes/sandbox';
import { base64UrlDecode, base64UrlEncode, type RelayIdentityKeyPair } from './relay-crypto.ts';
import { respondRelayHandshake, respondX25519RelayHandshake, type RelaySecureChannel } from './relay-handshake.ts';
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
  type RelayCipherSuite,
  type RelayControlFrame,
  type RelayErrorCode,
  type RelayKeyAgreement,
} from './relay-protocol.ts';
import {
  DEFAULT_MAX_TUNNEL_MESSAGE_BYTES,
  DEFAULT_TUNNEL_FRAGMENT_CHUNK_BYTES,
  MAX_CONCURRENT_FRAGMENT_STREAMS,
  MAX_TUNNEL_FRAGMENTS,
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
  /** Optional queued outbound byte count for backpressure accounting and cross-pipe isolation. */
  getBufferedAmount?(): number;
  /** Optional callback invoked when outbound socket send buffer drains. */
  onDrain?(cb: () => void): void;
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

export const MAX_PIPE_HANDSHAKE_FRAME_BYTES = 128;
const DEFAULT_CONTROL_FRAMES_PER_SOCKET_PER_MIN = 300;
const DEFAULT_MAX_BAD_CONTROL_FRAMES_PER_SOCKET = 5;
const DEFAULT_DAEMON_CONTROL_HEADROOM_BYTES = 128 * 1024;
const DEFAULT_MAX_PENDING_DAEMON_CONTROL_FRAMES = 256;
const DEFAULT_SOCKET_BACKPRESSURE_EXTRA_BYTES = 64 * 1024;
const DEFAULT_MAX_BUFFERED_BYTES_PER_IP = 16 * 1024 * 1024;
const DEFAULT_MAX_PIPE_FORWARD_BYTES_PER_WINDOW = 16 * 1024 * 1024;
const DEFAULT_MAX_PIPE_FORWARD_FRAMES_PER_WINDOW = 4_096;
const MIN_PIPE_FORWARD_FRAME_CHARGE_BYTES = 256;
const DEFAULT_PIPE_FORWARD_WINDOW_MS = 1_000;
const DEFAULT_DAEMON_OUTBOUND_BACKPRESSURE_BYTES = 2 * 1024 * 1024;

function resolveSocketBackpressureLimit(
  maxMessageBytes: number,
  explicitBackpressureLimit?: number | undefined,
): number {
  if (explicitBackpressureLimit !== undefined) {
    return Math.max(256 * 1024, explicitBackpressureLimit);
  }
  // Ensure softBinaryLimit (= socketBackpressureLimit - DEFAULT_DAEMON_CONTROL_HEADROOM_BYTES)
  // always fits at least a full maxMessageBytes + 16B pipeId wire frame with headroom.
  return Math.max(
    1024 * 1024,
    maxMessageBytes + DEFAULT_DAEMON_CONTROL_HEADROOM_BYTES + DEFAULT_SOCKET_BACKPRESSURE_EXTRA_BYTES,
  );
}

export interface RelayServerOptions {
  readonly maxDaemons?: number | undefined;
  readonly maxDaemonsPerIp?: number | undefined;
  readonly maxPipes?: number | undefined;
  readonly maxPipesPerDaemon?: number | undefined;
  readonly maxPipesPerIp?: number | undefined;
  readonly maxPipesPerIpPerDaemon?: number | undefined;
  readonly maxAttachedSockets?: number | undefined;
  readonly maxSocketsPerIp?: number | undefined;
  readonly maxPendingChallenges?: number | undefined;
  readonly maxUnauthenticatedSocketsPerIp?: number | undefined;
  readonly challengeTtlMs?: number | undefined;
  readonly pipeHandshakeTimeoutMs?: number | undefined;
  readonly pipeIdleTimeoutMs?: number | undefined;
  readonly maxMessageBytes?: number | undefined;
  readonly maxControlFrameBytes?: number | undefined;
  readonly rateLimitPerMin?: number | undefined;
  readonly attachRateLimitPerMin?: number | undefined;
  readonly pingRateLimitPerMin?: number | undefined;
  readonly controlRateLimitPerMin?: number | undefined;
  readonly maxBadControlFramesPerSocket?: number | undefined;
  readonly backpressureLimit?: number | undefined;
  readonly maxBufferedBytesPerIp?: number | undefined;
  readonly maxPipeForwardBytesPerSec?: number | undefined;
  readonly maxPipeForwardFramesPerSec?: number | undefined;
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
  readonly remoteAddress: string;
  readonly pipes: Set<string>;
  readonly pendingControlFrames: string[];
}

interface ActivePipeSlot {
  readonly pipeId: string;
  readonly rid: string;
  readonly clientSocket: RelaySocket;
  readonly clientAddress: string;
  readonly openedAt: number;
  hasBinaryActivity: boolean;
  hasDaemonBinaryActivity: boolean;
  c2dBytesBeforeDaemonReply: number;
  lastBinaryActivityAt: number;
  c2dWindowResetAt: number;
  c2dBytesInWindow: number;
  c2dFramesInWindow: number;
  d2cWindowResetAt: number;
  d2cBytesInWindow: number;
  d2cFramesInWindow: number;
  recentC2dBytes: number;
}

type SocketRole = 'unknown' | 'proving' | 'daemon' | 'client';

/**
 * Zero-knowledge WebSocket rendezvous server:
 * - Never sees plaintext HTTP/RPC payloads or device bearer tokens (pure blind E2E pipe forwarding).
 * - Proves daemon ownership via ECDSA P-256 challenge/prove before binding or replacing a `rid`.
 * - Enforces room limits (`maxDaemons`, `maxPipes`, `maxPipesPerDaemon`), frame size limits
 *   (`maxMessageBytes`, `maxControlFrameBytes`), strict role state machine, per-pipe backpressure
 *   isolation, reliable daemon control-frame delivery, and per-IP/per-socket rate limits.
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
  private readonly socketControlWindow = new Map<RelaySocket, { count: number; resetAt: number }>();
  private readonly socketPingWindow = new Map<RelaySocket, { count: number; resetAt: number }>();
  private readonly socketBadControlCount = new Map<RelaySocket, number>();
  private readonly limiter: AddressRateLimiter;
  private readonly attachLimiter: AddressRateLimiter;
  private readonly unauthPingLimiter: AddressRateLimiter;
  private readonly nowFn: () => number;
  private readonly maxDaemons: number;
  private readonly maxDaemonsPerIp: number;
  private readonly maxPipes: number;
  private readonly maxPipesPerDaemon: number;
  private readonly maxPipesPerIp: number;
  private readonly maxPipesPerIpPerDaemon: number;
  private readonly maxAttachedSockets: number;
  private readonly maxSocketsPerIp: number;
  private readonly maxPendingChallenges: number;
  private readonly maxUnauthenticatedSocketsPerIp: number;
  private readonly challengeTtlMs: number;
  private readonly pipeHandshakeTimeoutMs: number;
  private readonly pipeIdleTimeoutMs: number;
  private readonly maxMessageBytes: number;
  private readonly maxControlFrameBytes: number;
  private readonly controlRateLimitPerMin: number;
  private readonly pingRateLimitPerMin: number;
  private readonly maxBadControlFramesPerSocket: number;
  private readonly socketBackpressureLimit: number;
  private readonly maxBufferedBytesPerIp: number;
  private readonly maxPipeForwardBytesPerSec: number;
  private readonly maxPipeForwardFramesPerSec: number;
  private readonly onForwardBinary?: RelayServerOptions['onForwardBinary'];

  constructor(options?: RelayServerOptions) {
    this.nowFn = options?.nowFn ?? (() => Date.now());
    this.maxDaemons = Math.max(1, options?.maxDaemons ?? 256);
    this.maxDaemonsPerIp = Math.max(1, options?.maxDaemonsPerIp ?? Math.min(8, this.maxDaemons));
    this.maxPipes = Math.max(1, options?.maxPipes ?? 4096);
    this.maxPipesPerDaemon = Math.max(1, options?.maxPipesPerDaemon ?? 64);
    this.maxPipesPerIp = Math.max(1, options?.maxPipesPerIp ?? Math.min(32, this.maxPipes));
    this.maxPipesPerIpPerDaemon = Math.max(1, options?.maxPipesPerIpPerDaemon ?? Math.min(16, this.maxPipesPerDaemon));
    this.maxPendingChallenges = Math.max(1, options?.maxPendingChallenges ?? 256);
    this.maxUnauthenticatedSocketsPerIp = Math.max(1, options?.maxUnauthenticatedSocketsPerIp ?? 16);
    this.maxAttachedSockets = Math.max(
      1,
      options?.maxAttachedSockets ?? (this.maxDaemons + this.maxPipes + Math.max(64, this.maxPendingChallenges)),
    );
    this.maxSocketsPerIp = Math.max(
      1,
      options?.maxSocketsPerIp ?? (this.maxDaemonsPerIp + this.maxPipesPerIp + this.maxUnauthenticatedSocketsPerIp),
    );
    this.challengeTtlMs = Math.max(1_000, options?.challengeTtlMs ?? 30_000);
    this.pipeHandshakeTimeoutMs = Math.max(1_000, options?.pipeHandshakeTimeoutMs ?? this.challengeTtlMs);
    this.pipeIdleTimeoutMs = options?.pipeIdleTimeoutMs !== undefined
      ? Math.max(0, options.pipeIdleTimeoutMs)
      : 15 * 60_000;
    this.maxMessageBytes = options?.maxMessageBytes ?? DEFAULT_MAX_RELAY_MESSAGE_BYTES;
    this.maxControlFrameBytes = options?.maxControlFrameBytes ?? MAX_RELAY_CONTROL_FRAME_BYTES;
    const handshakeRate = options?.rateLimitPerMin ?? 120;
    this.controlRateLimitPerMin = Math.max(
      60,
      options?.controlRateLimitPerMin ?? Math.max(DEFAULT_CONTROL_FRAMES_PER_SOCKET_PER_MIN, handshakeRate * 2),
    );
    this.maxBadControlFramesPerSocket = Math.max(
      1,
      options?.maxBadControlFramesPerSocket ?? DEFAULT_MAX_BAD_CONTROL_FRAMES_PER_SOCKET,
    );
    this.pingRateLimitPerMin = Math.max(1, options?.pingRateLimitPerMin ?? 60);
    this.socketBackpressureLimit = resolveSocketBackpressureLimit(
      this.maxMessageBytes,
      options?.backpressureLimit,
    );
    this.maxBufferedBytesPerIp = Math.max(
      this.socketBackpressureLimit,
      options?.maxBufferedBytesPerIp ?? DEFAULT_MAX_BUFFERED_BYTES_PER_IP,
    );
    this.maxPipeForwardBytesPerSec = Math.max(
      MIN_PIPE_FORWARD_FRAME_CHARGE_BYTES,
      this.maxMessageBytes + 16,
      options?.maxPipeForwardBytesPerSec ?? DEFAULT_MAX_PIPE_FORWARD_BYTES_PER_WINDOW,
    );
    this.maxPipeForwardFramesPerSec = Math.max(
      1,
      options?.maxPipeForwardFramesPerSec ?? DEFAULT_MAX_PIPE_FORWARD_FRAMES_PER_WINDOW,
    );
    this.limiter = new AddressRateLimiter(handshakeRate, 60_000, this.nowFn);
    this.attachLimiter = new AddressRateLimiter(
      Math.max(1, options?.attachRateLimitPerMin ?? Math.max(16, handshakeRate * 2)),
      60_000,
      this.nowFn,
    );
    this.unauthPingLimiter = new AddressRateLimiter(
      this.pingRateLimitPerMin,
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
    this.socketControlWindow.delete(sock);
    this.socketPingWindow.delete(sock);
    this.socketBadControlCount.delete(sock);
    this.pendingChallenges.delete(sock);
    const daemon = this.daemonBySocket.get(sock);
    if (daemon) {
      this.daemonBySocket.delete(sock);
      daemon.pendingControlFrames.length = 0;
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
          this.socketControlWindow.delete(pipe.clientSocket);
          this.socketPingWindow.delete(pipe.clientSocket);
          this.socketBadControlCount.delete(pipe.clientSocket);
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
        this.sendDaemonControlFrame(targetDaemon, {
          type: 'pipe-close',
          pipeId: clientPipe.pipeId,
          reason: 'client-closed',
        });
      }
    }
  }

  private flushDaemonControlFrames(daemon: RegisteredDaemonSlot): void {
    if (this.daemons.get(daemon.rid) !== daemon) {
      daemon.pendingControlFrames.length = 0;
      return;
    }
    while (daemon.pendingControlFrames.length > 0) {
      const next = daemon.pendingControlFrames[0]!;
      try {
        daemon.socket.sendText(next);
        daemon.pendingControlFrames.shift();
      } catch {
        const buffered = daemon.socket.getBufferedAmount?.() ?? 0;
        if (buffered === 0 || !daemon.socket.onDrain) {
          this.evictSocket(daemon.socket, 1011, 'daemon-control-delivery-failed');
        }
        return;
      }
    }
  }

  private sendDaemonControlFrame(daemon: RegisteredDaemonSlot, frame: RelayControlFrame): boolean {
    if (this.daemons.get(daemon.rid) !== daemon) return false;
    const raw = JSON.stringify(frame);
    if (daemon.pendingControlFrames.length === 0) {
      try {
        daemon.socket.sendText(raw);
        return true;
      } catch {
        // Fall through to bounded drain queue if socket is backpressured rather than dead.
      }
    }
    const buffered = daemon.socket.getBufferedAmount?.() ?? 0;
    if (
      buffered > 0
      && typeof daemon.socket.onDrain === 'function'
      && daemon.pendingControlFrames.length < DEFAULT_MAX_PENDING_DAEMON_CONTROL_FRAMES
    ) {
      daemon.pendingControlFrames.push(raw);
      return true;
    }
    // Control frame (e.g. pipe-close) cannot be delivered or queued safely: reset the daemon
    // socket so the daemon drops all pipes cleanly instead of leaking zombie authenticated pipes.
    this.evictSocket(daemon.socket, 1011, 'daemon-control-delivery-failed');
    return false;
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
    for (const pipe of [...this.pipes.values()]) {
      if (!pipe.hasDaemonBinaryActivity && pipe.openedAt + this.pipeHandshakeTimeoutMs <= now) {
        this.evictSocket(pipe.clientSocket, 1008, 'pipe-handshake-timeout');
      } else if (this.pipeIdleTimeoutMs > 0 && pipe.lastBinaryActivityAt + this.pipeIdleTimeoutMs <= now) {
        this.evictSocket(pipe.clientSocket, 1000, 'pipe-idle-timeout');
      }
    }
  }

  private countSocketsForIp(addr: string): number {
    let count = 0;
    for (const ip of this.socketAddress.values()) {
      if (ip === addr) count += 1;
    }
    return count;
  }

  private countBufferedBytesForIp(addr: string): number {
    let total = 0;
    for (const [sock, ip] of this.socketAddress.entries()) {
      if (ip !== addr) continue;
      total += sock.getBufferedAmount?.() ?? 0;
    }
    return total;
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

  private countDaemonsForIp(addr: string): number {
    let count = 0;
    for (const daemon of this.daemons.values()) {
      if (daemon.remoteAddress === addr) count += 1;
    }
    return count;
  }

  private countPipesForIp(addr: string): number {
    let count = 0;
    for (const pipe of this.pipes.values()) {
      if (pipe.clientAddress === addr) count += 1;
    }
    return count;
  }

  private countPipesForIpOnDaemon(addr: string, rid: string): number {
    let count = 0;
    for (const pipe of this.pipes.values()) {
      if (pipe.clientAddress === addr && pipe.rid === rid) count += 1;
    }
    return count;
  }

  private allowSocketControlFrame(sock: RelaySocket, now: number): boolean {
    const existing = this.socketControlWindow.get(sock);
    if (!existing || existing.resetAt <= now) {
      this.socketControlWindow.set(sock, { count: 1, resetAt: now + 60_000 });
      return true;
    }
    if (existing.count >= this.controlRateLimitPerMin) return false;
    existing.count += 1;
    return true;
  }

  private allowSocketPing(sock: RelaySocket, role: SocketRole, addr: string, now: number): boolean {
    // Per-socket ping window ensures authenticated sockets never evict each other under NAT/proxies
    // and unauthenticated sockets can never burn quota shared with registered daemons or active pipes.
    const existing = this.socketPingWindow.get(sock);
    if (!existing || existing.resetAt <= now) {
      this.socketPingWindow.set(sock, { count: 1, resetAt: now + 60_000 });
    } else if (existing.count >= this.pingRateLimitPerMin) {
      return false;
    } else {
      existing.count += 1;
    }
    if (role === 'unknown' || role === 'proving') {
      return this.unauthPingLimiter.allow(addr);
    }
    return true;
  }

  private recordBadControlFrame(sock: RelaySocket, code: RelayErrorCode, message: string): void {
    this.sendError(sock, code, message);
    const next = (this.socketBadControlCount.get(sock) ?? 0) + 1;
    this.socketBadControlCount.set(sock, next);
    if (next >= this.maxBadControlFramesPerSocket) {
      this.evictSocket(sock, 1008, 'too-many-bad-control-frames');
    }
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
      || this.countSocketsForIp(addr) >= this.maxSocketsPerIp
      || !this.attachLimiter.allow(addr)
    ) {
      this.sendError(socket, 'rate-limited', 'Too many relay connections from this address');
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

    socket.onDrain?.(() => {
      const daemon = this.daemonBySocket.get(socket);
      if (daemon) {
        this.flushDaemonControlFrames(daemon);
      }
    });

    socket.onText((raw) => {
      if (!this.socketRole.has(socket)) return;
      if (!this.allowSocketControlFrame(socket, this.nowFn())) {
        this.sendError(socket, 'rate-limited', 'Control frame rate limit exceeded');
        this.evictSocket(socket, 1008, 'rate-limited');
        return;
      }
      if (Buffer.byteLength(raw, 'utf8') > this.maxControlFrameBytes) {
        this.sendError(socket, 'message-too-large', `Control frame exceeds ${this.maxControlFrameBytes} bytes`);
        this.evictSocket(socket, 1009, 'control-frame-too-large');
        return;
      }
      const frame = parseRelayControlFrame(raw, this.maxControlFrameBytes);
      if (!frame) {
        this.recordBadControlFrame(socket, 'bad-frame', 'Malformed control frame');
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
      // Evict pre-auth sockets on ANY binary frame before size checks so oversized frames
      // cannot bypass handshake/unauthenticated eviction.
      if (role !== 'daemon' && role !== 'client') {
        this.sendError(socket, 'not-registered', 'Binary data frame received before registration or pairing');
        this.evictSocket(socket, 1008, 'not-registered');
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
        // Check ciphertext payload size excluding the 16-byte daemon pipeId prefix.
        if (decoded.payload.byteLength > this.maxMessageBytes) {
          this.sendError(socket, 'message-too-large', `Frame exceeds ${this.maxMessageBytes} bytes`);
          if (pipe && pipe.rid === daemon.rid) {
            // Never silently drop an oversized daemon->client E2E frame (would permanently
            // desynchronize AEAD counters); close the affected client pipe so both endpoints tear down cleanly.
            this.sendError(pipe.clientSocket, 'message-too-large', `Frame exceeds ${this.maxMessageBytes} bytes`);
            this.evictSocket(pipe.clientSocket, 1009, 'message-too-large');
          }
          return;
        }
        if (pipe && pipe.rid === daemon.rid) {
          const now = this.nowFn();
          if (pipe.d2cWindowResetAt <= now) {
            pipe.d2cWindowResetAt = now + DEFAULT_PIPE_FORWARD_WINDOW_MS;
            pipe.d2cBytesInWindow = 0;
            pipe.d2cFramesInWindow = 0;
          }
          const d2cFrameWireBytes = decoded.payload.byteLength + 16;
          const d2cThroughputCharge = Math.max(MIN_PIPE_FORWARD_FRAME_CHARGE_BYTES, d2cFrameWireBytes);
          if (
            pipe.d2cBytesInWindow + d2cThroughputCharge > this.maxPipeForwardBytesPerSec
            || pipe.d2cFramesInWindow + 1 > this.maxPipeForwardFramesPerSec
          ) {
            this.sendError(pipe.clientSocket, 'rate-limited', 'Pipe binary throughput limit exceeded');
            this.evictSocket(pipe.clientSocket, 1008, 'pipe-rate-limited');
            return;
          }
          const clientBuffered = pipe.clientSocket.getBufferedAmount?.() ?? 0;
          if (
            clientBuffered + decoded.payload.byteLength > this.socketBackpressureLimit
            || this.countBufferedBytesForIp(pipe.clientAddress) + decoded.payload.byteLength > this.maxBufferedBytesPerIp
          ) {
            this.evictSocket(pipe.clientSocket, 1011, 'client-backpressure');
            return;
          }
          pipe.hasBinaryActivity = true;
          pipe.hasDaemonBinaryActivity = true;
          pipe.lastBinaryActivityAt = now;
          pipe.d2cBytesInWindow += d2cThroughputCharge;
          pipe.d2cFramesInWindow += 1;
          try {
            this.onForwardBinary?.({ direction: 'd2c', pipeId: decoded.pipeId, bytes: decoded.payload });
          } catch {
            /* observer never breaks forwarding */
          }
          try {
            pipe.clientSocket.sendBinary(decoded.payload);
          } catch {
            // Never silently drop an E2E frame (would permanently desynchronize AEAD counters);
            // close the affected pipe so both endpoints tear down cleanly.
            this.evictSocket(pipe.clientSocket, 1011, 'forward-send-failed');
          }
        }
        return;
      }

      // Client -> daemon pipe leg: bare opaque ciphertext -> relay prefixes 16B pipeId
      const clientPipe = this.pipeByClient.get(socket);
      if (role === 'client' && clientPipe) {
        const firstFrameCap = Math.min(this.maxMessageBytes, MAX_PIPE_HANDSHAKE_FRAME_BYTES);
        const preHandshakeCharge = Math.max(1, bytes.byteLength);
        if (
          !clientPipe.hasDaemonBinaryActivity
          && clientPipe.c2dBytesBeforeDaemonReply + preHandshakeCharge > firstFrameCap
        ) {
          this.sendError(socket, 'message-too-large', `Pre-handshake client traffic exceeds ${firstFrameCap} bytes`);
          this.evictSocket(socket, 1009, 'message-too-large');
          return;
        }
        if (bytes.byteLength > this.maxMessageBytes) {
          this.sendError(socket, 'message-too-large', `Frame exceeds ${this.maxMessageBytes} bytes`);
          // Never silently drop an oversized client->daemon E2E frame (sender already incremented
          // its AEAD sendCounter); evict the client pipe so both endpoints tear down cleanly.
          this.evictSocket(socket, 1009, 'message-too-large');
          return;
        }
        const now = this.nowFn();
        if (clientPipe.c2dWindowResetAt <= now) {
          clientPipe.c2dWindowResetAt = now + DEFAULT_PIPE_FORWARD_WINDOW_MS;
          clientPipe.c2dBytesInWindow = 0;
          clientPipe.c2dFramesInWindow = 0;
        }
        const frameWireBytes = bytes.byteLength + 16;
        const c2dThroughputCharge = Math.max(MIN_PIPE_FORWARD_FRAME_CHARGE_BYTES, frameWireBytes);
        if (
          clientPipe.c2dBytesInWindow + c2dThroughputCharge > this.maxPipeForwardBytesPerSec
          || clientPipe.c2dFramesInWindow + 1 > this.maxPipeForwardFramesPerSec
        ) {
          this.sendError(socket, 'rate-limited', 'Pipe binary throughput limit exceeded');
          this.evictSocket(socket, 1008, 'pipe-rate-limited');
          return;
        }
        const targetDaemon = this.daemons.get(clientPipe.rid);
        if (targetDaemon) {
          const daemonBuffered = targetDaemon.socket.getBufferedAmount?.() ?? 0;
          if (daemonBuffered === 0) {
            for (const pid of targetDaemon.pipes) {
              const p = this.pipes.get(pid);
              if (p) p.recentC2dBytes = 0;
            }
          }
          const softBinaryLimit = Math.max(
            64 * 1024,
            this.socketBackpressureLimit - DEFAULT_DAEMON_CONTROL_HEADROOM_BYTES,
          );
          if (daemonBuffered + frameWireBytes > softBinaryLimit) {
            // Cross-pipe backpressure isolation: include the incoming frame's wire bytes in
            // clientPipe's attributed volume so a burst frame cannot frame an innocent pipe,
            // and never allow a pipe without any daemon response to evict an established pipe.
            const incomingPipeVolume = clientPipe.recentC2dBytes + frameWireBytes;
            let topOffender: ActivePipeSlot | null = null;
            for (const pid of targetDaemon.pipes) {
              const p = this.pipes.get(pid);
              if (!p) continue;
              if (!clientPipe.hasDaemonBinaryActivity && p.hasDaemonBinaryActivity) continue;
              if (!topOffender || p.recentC2dBytes > topOffender.recentC2dBytes) {
                topOffender = p;
              }
            }
            if (topOffender && topOffender !== clientPipe && topOffender.recentC2dBytes > incomingPipeVolume) {
              this.evictSocket(topOffender.clientSocket, 1008, 'pipe-backpressure');
            } else {
              this.evictSocket(socket, 1011, 'pipe-backpressure');
              return;
            }
            // Re-check whether the daemon socket was torn down or still lacks room for this frame.
            if (this.daemons.get(clientPipe.rid) !== targetDaemon || !this.socketRole.has(socket)) {
              return;
            }
            const remainingBuffered = targetDaemon.socket.getBufferedAmount?.() ?? 0;
            if (remainingBuffered + frameWireBytes > softBinaryLimit) {
              this.evictSocket(socket, 1011, 'pipe-backpressure');
              return;
            }
          }
          if (this.countBufferedBytesForIp(targetDaemon.remoteAddress) + frameWireBytes > this.maxBufferedBytesPerIp) {
            this.evictSocket(socket, 1011, 'daemon-backpressure');
            return;
          }
          clientPipe.hasBinaryActivity = true;
          if (!clientPipe.hasDaemonBinaryActivity) {
            clientPipe.c2dBytesBeforeDaemonReply += preHandshakeCharge;
          }
          clientPipe.lastBinaryActivityAt = now;
          clientPipe.c2dBytesInWindow += c2dThroughputCharge;
          clientPipe.c2dFramesInWindow += 1;
          clientPipe.recentC2dBytes += frameWireBytes;
          try {
            this.onForwardBinary?.({ direction: 'c2d', pipeId: clientPipe.pipeId, bytes });
          } catch {
            /* observer never breaks forwarding */
          }
          try {
            targetDaemon.socket.sendBinary(encodeDaemonPipeFrame(clientPipe.pipeId, bytes));
          } catch {
            // Close the affected client pipe immediately so E2E counters never desynchronize silently.
            // detachSocketState delivers pipe-close via sendDaemonControlFrame (or resets the daemon if wedged).
            this.evictSocket(socket, 1011, 'forward-send-failed');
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
      const addr = this.socketAddress.get(socket) ?? socket.remoteAddress ?? 'unknown';
      if (!this.allowSocketPing(socket, role, addr, this.nowFn())) {
        this.sendError(socket, 'rate-limited', 'Ping rate limit exceeded');
        this.evictSocket(socket, 1008, 'rate-limited');
        return;
      }
      try {
        socket.sendText(JSON.stringify({ type: 'pong', ts: frame.ts } satisfies RelayControlFrame));
      } catch {
        this.evictSocket(socket, 1011, 'pong-send-failed');
      }
      return;
    }

    if (frame.type === 'register') {
      if (role !== 'unknown') {
        this.recordBadControlFrame(socket, 'bad-frame', `Unexpected register frame in role "${role}"`);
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
        this.recordBadControlFrame(socket, 'bad-proof', 'No matching registration challenge');
        return;
      }
      const pending = this.pendingChallenges.get(socket);
      if (!pending || pending.rid !== frame.rid || pending.nonce !== frame.nonce) {
        this.recordBadControlFrame(socket, 'bad-proof', 'No matching registration challenge');
        return;
      }
      this.pendingChallenges.delete(socket);
      if (pending.expiresAt <= this.nowFn()) {
        this.socketRole.set(socket, 'unknown');
        this.recordBadControlFrame(socket, 'bad-proof', 'Registration challenge expired');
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
        this.recordBadControlFrame(socket, code, 'Registration proof failed');
        return;
      }
      const prior = this.daemons.get(pending.rid);
      const addr = this.socketAddress.get(socket) ?? socket.remoteAddress ?? 'unknown';
      const isNewDaemonForAddr = !prior || prior.remoteAddress !== addr;
      if (isNewDaemonForAddr && this.countDaemonsForIp(addr) >= this.maxDaemonsPerIp) {
        this.socketRole.set(socket, 'unknown');
        this.sendError(socket, 'rate-limited', 'Too many registered daemons from this address');
        this.evictSocket(socket, 1008, 'rate-limited');
        return;
      }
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
        prior.pendingControlFrames.length = 0;
        this.socketRole.delete(prior.socket);
        this.socketAddress.delete(prior.socket);
        this.socketAttachedAt.delete(prior.socket);
        this.socketControlWindow.delete(prior.socket);
        this.socketPingWindow.delete(prior.socket);
        this.socketBadControlCount.delete(prior.socket);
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
            this.socketControlWindow.delete(pipe.clientSocket);
            this.socketPingWindow.delete(pipe.clientSocket);
            this.socketBadControlCount.delete(pipe.clientSocket);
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
      const slot: RegisteredDaemonSlot = {
        rid: pending.rid,
        pub: pending.pub,
        socket,
        remoteAddress: addr,
        pipes: new Set(),
        pendingControlFrames: [],
      };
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
        this.recordBadControlFrame(socket, 'bad-frame', `Unexpected connect frame in role "${role}"`);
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
      const daemon = this.daemons.get(frame.rid);
      if (!daemon) {
        this.sendError(socket, 'daemon-offline', `Daemon "${frame.rid}" is not connected`);
        return;
      }
      if (daemon.pendingControlFrames.length > 0) {
        this.flushDaemonControlFrames(daemon);
        if (this.socketRole.get(socket) !== 'unknown') return;
        if (this.daemons.get(frame.rid) !== daemon) {
          this.sendError(socket, 'daemon-offline', `Daemon "${frame.rid}" is not connected`);
          return;
        }
        if (daemon.pendingControlFrames.length > 0) {
          // Refuse new pipe-open while earlier control frames (e.g. pipe-close) remain queued on
          // a backpressured daemon socket so pipe-open can never overtake pipe-close on the wire.
          this.sendError(socket, 'capacity', 'Daemon control channel is backpressured; retry shortly');
          this.evictSocket(socket, 1013, 'daemon-backpressured');
          return;
        }
      }
      const addr = this.socketAddress.get(socket) ?? socket.remoteAddress ?? 'unknown';
      if (
        this.countPipesForIpOnDaemon(addr, frame.rid) >= this.maxPipesPerIpPerDaemon
        || this.countPipesForIp(addr) >= this.maxPipesPerIp
      ) {
        this.sendError(socket, 'rate-limited', 'Too many active relay pipes from this address');
        this.evictSocket(socket, 1008, 'rate-limited');
        return;
      }
      if (this.pipes.size >= this.maxPipes || daemon.pipes.size >= this.maxPipesPerDaemon) {
        this.sendError(socket, 'pipe-limit', 'Relay pipe capacity exceeded');
        this.evictSocket(socket, 1013, 'pipe-limit');
        return;
      }
      const pipeId = randomBytes(16).toString('hex');
      const slot: ActivePipeSlot = {
        pipeId,
        rid: frame.rid,
        clientSocket: socket,
        clientAddress: addr,
        openedAt: now,
        hasBinaryActivity: false,
        hasDaemonBinaryActivity: false,
        c2dBytesBeforeDaemonReply: 0,
        lastBinaryActivityAt: now,
        c2dWindowResetAt: now + DEFAULT_PIPE_FORWARD_WINDOW_MS,
        c2dBytesInWindow: 0,
        c2dFramesInWindow: 0,
        d2cWindowResetAt: now + DEFAULT_PIPE_FORWARD_WINDOW_MS,
        d2cBytesInWindow: 0,
        d2cFramesInWindow: 0,
        recentC2dBytes: 0,
      };
      this.pipes.set(pipeId, slot);
      this.pipeByClient.set(socket, slot);
      this.socketRole.set(socket, 'client');
      this.socketAttachedAt.delete(socket);
      daemon.pipes.add(pipeId);
      const pipeOpenFrame: RelayControlFrame = {
        type: 'pipe-open',
        pipeId,
        ...(frame.keyAgreement !== undefined ? { keyAgreement: frame.keyAgreement } : {}),
        ...(frame.cipherSuite !== undefined ? { cipherSuite: frame.cipherSuite } : {}),
      };
      let pipeOpenDelivered = false;
      try {
        daemon.socket.sendText(JSON.stringify(pipeOpenFrame));
        pipeOpenDelivered = true;
      } catch {
        pipeOpenDelivered = false;
      }
      if (!pipeOpenDelivered) {
        if (this.pipes.get(pipeId) === slot) this.pipes.delete(pipeId);
        if (this.pipeByClient.get(socket) === slot) this.pipeByClient.delete(socket);
        daemon.pipes.delete(pipeId);
        if (this.socketRole.get(socket) === 'client') {
          this.socketRole.set(socket, 'unknown');
          this.socketAttachedAt.set(socket, this.nowFn());
        }
        const buffered = daemon.socket.getBufferedAmount?.() ?? 0;
        if (buffered === 0 || !daemon.socket.onDrain) {
          if (this.daemons.get(frame.rid) === daemon) {
            this.evictSocket(daemon.socket, 1011, 'daemon-control-delivery-failed');
          }
          this.sendError(socket, 'daemon-offline', `Daemon "${frame.rid}" is not connected`);
        } else {
          this.sendError(socket, 'capacity', 'Daemon control channel is backpressured; retry shortly');
        }
        return;
      }
      // Verify pipe slot and client socket were not synchronously torn down during pipe-open dispatch
      if (this.pipes.get(pipeId) !== slot || this.socketRole.get(socket) !== 'client') {
        return;
      }
      try {
        const connectedFrame: RelayControlFrame = {
          type: 'connected',
          rid: frame.rid,
          pipeId,
          maxMessageBytes: this.maxMessageBytes,
          ...(frame.keyAgreement !== undefined ? { keyAgreement: frame.keyAgreement } : {}),
          ...(frame.cipherSuite !== undefined ? { cipherSuite: frame.cipherSuite } : {}),
        };
        socket.sendText(JSON.stringify(connectedFrame));
      } catch {
        this.evictSocket(socket, 1011, 'connect-send-failed');
      }
      return;
    }

    if (frame.type === 'pipe-close') {
      if (role !== 'daemon') {
        this.recordBadControlFrame(socket, 'bad-frame', `Unauthorized pipe-close frame for role "${role}"`);
        return;
      }
      const pipe = this.pipes.get(frame.pipeId);
      const daemon = this.daemonBySocket.get(socket);
      if (pipe && daemon && pipe.rid === daemon.rid) {
        this.pipes.delete(pipe.pipeId);
        this.pipeByClient.delete(pipe.clientSocket);
        daemon.pipes.delete(pipe.pipeId);
        this.evictSocket(pipe.clientSocket, 1000, frame.reason ?? 'daemon-closed');
      }
      return;
    }

    this.recordBadControlFrame(socket, 'bad-frame', `Unexpected control frame "${frame.type}" for role "${role}"`);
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

const DEFAULT_PRE_AUTH_PIPE_FRAGMENT_BYTES = 16 * 1024;
const DEFAULT_PRE_AUTH_MAX_FRAGMENTS = 16;
const DEFAULT_MAX_GLOBAL_PRE_AUTH_FRAGMENT_BYTES = 64 * 1024;
const DEFAULT_MAX_PIPE_RECV_QUEUE_FRAMES = 128;
const DEFAULT_MAX_PIPE_RECV_QUEUE_BYTES = 4 * 1024 * 1024;
const DEFAULT_PRE_AUTH_PIPE_RECV_QUEUE_FRAMES = 16;
const DEFAULT_PRE_AUTH_PIPE_RECV_QUEUE_BYTES = 64 * 1024;
const DEFAULT_DAEMON_PIPE_AUTH_TIMEOUT_MS = 30_000;
const DEFAULT_DAEMON_PIPE_IDLE_TIMEOUT_MS = 15 * 60_000;

export interface ClosePipesPresentingOptions {
  /**
   * When `false`, skip pipes that have not yet presented any relay code (e.g. brand-new
   * pre-first-request pipes still bounded by `pipeAuthTimeoutMs`). Defaults to `true` so
   * unconditional teardown (e.g. module disabled) still severs all pipes.
   */
  readonly includeUnpresented?: boolean | undefined;
}

interface DaemonPipeRuntime {
  readonly pipeId: string;
  readonly keyAgreement: RelayKeyAgreement;
  readonly cipherSuite: RelayCipherSuite;
  channel: RelaySecureChannel | null;
  authenticated: boolean;
  closing: boolean;
  readonly joiner: TunnelFragmentJoiner;
  readonly inflightControllers: Map<string, AbortController>;
  recvQueue: Promise<void>;
  sendQueue: Promise<void>;
  pendingRecvCount: number;
  pendingRecvBytes: number;
  authTimer: ReturnType<typeof setTimeout> | null;
  idleTimer: ReturnType<typeof setTimeout> | null;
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
  private readonly drainWaiters = new Set<() => void>();
  private nextPingSeq = 1;
  private activeInFlightRequests = 0;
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
      readonly maxGlobalPreAuthFragmentBytes?: number | undefined;
      readonly maxPipeRecvQueueFrames?: number | undefined;
      readonly maxPipeRecvQueueBytes?: number | undefined;
      readonly pipeAuthTimeoutMs?: number | undefined;
      readonly pipeIdleTimeoutMs?: number | undefined;
      readonly maxOutboundBufferedBytes?: number | undefined;
      readonly onStateChange?: ((state: RelayRegistrationState) => void) | undefined;
      readonly getExtraSecrets?: (() => readonly string[]) | undefined;
    },
  ) {}

  private get maxOutboundBufferedBytes(): number {
    return this.options.maxOutboundBufferedBytes !== undefined
      ? Math.max(1, Math.floor(this.options.maxOutboundBufferedBytes))
      : DEFAULT_DAEMON_OUTBOUND_BACKPRESSURE_BYTES;
  }

  private wakeDrainWaiters(): void {
    if (this.drainWaiters.size === 0) return;
    const waiters = [...this.drainWaiters];
    this.drainWaiters.clear();
    for (const wake of waiters) {
      try { wake(); } catch { /* isolate */ }
    }
  }

  private async waitForOutboundCapacity(
    expectedSocket: RelaySocket,
    pipe: DaemonPipeRuntime,
    signal?: AbortSignal | undefined,
  ): Promise<boolean> {
    const getBuffered = expectedSocket.getBufferedAmount;
    if (!getBuffered) return true;
    const limit = this.maxOutboundBufferedBytes;
    while (
      this.socket === expectedSocket
      && this.state === 'registered'
      && this.pipes.get(pipe.pipeId) === pipe
      && !pipe.channel?.closed
      && !signal?.aborted
    ) {
      if (getBuffered() < limit) return true;
      await new Promise<void>((resolve) => {
        let done = false;
        let pollTimer: ReturnType<typeof setTimeout> | null = null;
        const finish = (): void => {
          if (done) return;
          done = true;
          this.drainWaiters.delete(finish);
          if (pollTimer !== null) {
            clearTimeout(pollTimer);
            pollTimer = null;
          }
          signal?.removeEventListener('abort', finish);
          resolve();
        };
        this.drainWaiters.add(finish);
        if (signal) {
          if (signal.aborted) {
            finish();
            return;
          }
          signal.addEventListener('abort', finish, { once: true });
        }
        if (typeof expectedSocket.onDrain !== 'function') {
          // Fallback for sockets exposing bufferedAmount without an onDrain event (e.g. ws:// WebSocket).
          pollTimer = setTimeout(finish, 25);
          (pollTimer as unknown as { unref?: () => void }).unref?.();
        }
      });
    }
    return (
      this.socket === expectedSocket
      && this.state === 'registered'
      && this.pipes.get(pipe.pipeId) === pipe
      && !pipe.channel?.closed
      && !signal?.aborted
    );
  }

  private get maxInFlightRequests(): number {
    return Math.max(1, this.options.maxInFlightRequests ?? 64);
  }

  private get maxGlobalPreAuthFragmentBytes(): number {
    return Math.max(1024, this.options.maxGlobalPreAuthFragmentBytes ?? DEFAULT_MAX_GLOBAL_PRE_AUTH_FRAGMENT_BYTES);
  }

  private get maxPipeRecvQueueFrames(): number {
    return Math.max(1, this.options.maxPipeRecvQueueFrames ?? DEFAULT_MAX_PIPE_RECV_QUEUE_FRAMES);
  }

  private get maxPipeRecvQueueBytes(): number {
    return Math.max(4096, this.options.maxPipeRecvQueueBytes ?? DEFAULT_MAX_PIPE_RECV_QUEUE_BYTES);
  }

  private get pipeAuthTimeoutMs(): number {
    return this.options.pipeAuthTimeoutMs !== undefined
      ? Math.max(0, Math.floor(this.options.pipeAuthTimeoutMs))
      : DEFAULT_DAEMON_PIPE_AUTH_TIMEOUT_MS;
  }

  private get pipeIdleTimeoutMs(): number {
    return this.options.pipeIdleTimeoutMs !== undefined
      ? Math.max(0, Math.floor(this.options.pipeIdleTimeoutMs))
      : DEFAULT_DAEMON_PIPE_IDLE_TIMEOUT_MS;
  }

  private totalPreAuthFragmentBytes(): number {
    let total = 0;
    for (const p of this.pipes.values()) {
      if (!p.authenticated) {
        total += p.joiner.bufferedBytes();
      }
    }
    return total;
  }

  private clearPipeAuthTimer(pipe: DaemonPipeRuntime): void {
    if (pipe.authTimer !== null) {
      clearTimeout(pipe.authTimer);
      pipe.authTimer = null;
    }
  }

  private clearPipeIdleTimer(pipe: DaemonPipeRuntime): void {
    if (pipe.idleTimer !== null) {
      clearTimeout(pipe.idleTimer);
      pipe.idleTimer = null;
    }
  }

  private touchPipeIdleTimer(pipe: DaemonPipeRuntime): void {
    this.clearPipeIdleTimer(pipe);
    const idleMs = this.pipeIdleTimeoutMs;
    if (idleMs <= 0 || this.pipes.get(pipe.pipeId) !== pipe) return;
    pipe.idleTimer = setTimeout(() => {
      pipe.idleTimer = null;
      if (this.pipes.get(pipe.pipeId) === pipe) {
        this.closePipeInstance(pipe, 'idle-timeout');
      }
    }, idleMs);
    (pipe.idleTimer as unknown as { unref?: () => void }).unref?.();
  }

  private teardownPipeRuntime(pipe: DaemonPipeRuntime): void {
    this.clearPipeAuthTimer(pipe);
    this.clearPipeIdleTimer(pipe);
    pipe.joiner.interrupt();
    pipe.channel?.close();
    for (const ac of pipe.inflightControllers.values()) ac.abort();
    pipe.inflightControllers.clear();
    pipe.pendingRecvCount = 0;
    pipe.pendingRecvBytes = 0;
    this.wakeDrainWaiters();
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

    socket.onDrain?.(() => {
      if (this.socket === socket) {
        this.wakeDrainWaiters();
      }
    });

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
      if (!pipe || pipe.closing) return;
      const payloadBytes = decoded.payload.byteLength;
      const maxFrames = pipe.authenticated
        ? this.maxPipeRecvQueueFrames
        : Math.min(DEFAULT_PRE_AUTH_PIPE_RECV_QUEUE_FRAMES, this.maxPipeRecvQueueFrames);
      const maxBytes = pipe.authenticated
        ? this.maxPipeRecvQueueBytes
        : Math.min(DEFAULT_PRE_AUTH_PIPE_RECV_QUEUE_BYTES, this.maxPipeRecvQueueBytes);
      if (pipe.pendingRecvCount + 1 > maxFrames || pipe.pendingRecvBytes + payloadBytes > maxBytes) {
        this.closePipeInstance(pipe, 'recv-queue-overflow');
        return;
      }
      pipe.pendingRecvCount += 1;
      pipe.pendingRecvBytes += payloadBytes;
      pipe.recvQueue = pipe.recvQueue
        .then(() => {
          if (this.socket !== socket || this.state !== 'registered' || this.pipes.get(pipe.pipeId) !== pipe || pipe.closing) return;
          return this.handlePipePayload(pipe, decoded.payload);
        })
        .catch(() => {
          if (this.socket === socket) {
            this.closePipeInstance(pipe, 'protocol-error');
          }
        })
        .finally(() => {
          pipe.pendingRecvCount = Math.max(0, pipe.pendingRecvCount - 1);
          pipe.pendingRecvBytes = Math.max(0, pipe.pendingRecvBytes - payloadBytes);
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
        this.teardownPipeRuntime(p);
      }
      const safeReason = reason
        ? redactLocalText(reason, this.options.getExtraSecrets?.())
        : undefined;
      this.wakeDrainWaiters();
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
        this.teardownPipeRuntime(existing);
      }
      if (this.pipes.size >= (this.options.maxPipes ?? 512)) {
        try {
          activeSocket.sendText(JSON.stringify({ type: 'pipe-close', pipeId, reason: 'pipe-limit' } satisfies RelayControlFrame));
        } catch { /* ignore */ }
        return;
      }
      const keyAgreement: RelayKeyAgreement = frame.keyAgreement ?? 'p256';
      const cipherSuite: RelayCipherSuite = frame.cipherSuite ?? (keyAgreement === 'x25519' ? 'chacha20-poly1305' : 'aes-256-gcm');
      const initiallyAuthenticated = !this.options.verifyRelayCode;
      const pipeRuntime: DaemonPipeRuntime = {
        pipeId,
        keyAgreement,
        cipherSuite,
        channel: null,
        authenticated: initiallyAuthenticated,
        closing: false,
        joiner: new TunnelFragmentJoiner(
          initiallyAuthenticated ? DEFAULT_MAX_TUNNEL_MESSAGE_BYTES : DEFAULT_PRE_AUTH_PIPE_FRAGMENT_BYTES,
          initiallyAuthenticated ? MAX_CONCURRENT_FRAGMENT_STREAMS : 1,
          initiallyAuthenticated ? MAX_TUNNEL_FRAGMENTS : DEFAULT_PRE_AUTH_MAX_FRAGMENTS,
        ),
        inflightControllers: new Map(),
        recvQueue: Promise.resolve(),
        sendQueue: Promise.resolve(),
        pendingRecvCount: 0,
        pendingRecvBytes: 0,
        authTimer: null,
        idleTimer: null,
        presentedRelayCodes: new Set(),
      };
      const authTimeoutMs = this.pipeAuthTimeoutMs;
      if (authTimeoutMs > 0) {
        pipeRuntime.authTimer = setTimeout(() => {
          pipeRuntime.authTimer = null;
          if (this.pipes.get(pipeId) === pipeRuntime && (!pipeRuntime.channel || !pipeRuntime.authenticated)) {
            this.closePipeInstance(pipeRuntime, 'auth-timeout');
          }
        }, authTimeoutMs);
        (pipeRuntime.authTimer as unknown as { unref?: () => void }).unref?.();
      }
      this.pipes.set(pipeId, pipeRuntime);
      this.touchPipeIdleTimer(pipeRuntime);
      return;
    }
    if (frame.type === 'pipe-close') {
      const pipeId = frame.pipeId.toLowerCase();
      const p = this.pipes.get(pipeId);
      if (p) {
        this.pipes.delete(pipeId);
        this.teardownPipeRuntime(p);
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
          this.teardownPipeRuntime(p);
        }
        this.wakeDrainWaiters();
        this.rejectAllPongWaiters(new Error(`Relay registration refused (${redactedMsg})`));
        try { activeSocket.close(1000, frame.code); } catch { /* ignore */ }
        this.setState('refused');
      }
    }
  }

  private async handlePipePayload(pipe: DaemonPipeRuntime, payload: Uint8Array): Promise<void> {
    const activeSocket = this.socket;
    if (!activeSocket || this.pipes.get(pipe.pipeId) !== pipe || pipe.closing) return;
    this.touchPipeIdleTimer(pipe);

    // First message on a new pipe is Noise-NK handshake message1 (65B P-256 or 32B X25519 client ephemeral pub)
    if (!pipe.channel) {
      try {
        let responded: { readonly message2: Uint8Array; readonly channel: RelaySecureChannel };
        if (pipe.keyAgreement === 'x25519') {
          if (!this.options.identity.x25519PrivateKey || !this.options.identity.x25519RawPublicKey) {
            throw new Error('Daemon relay identity does not have an X25519 key pair configured');
          }
          responded = await respondX25519RelayHandshake(
            {
              rendezvousId: this.options.identity.rendezvousId,
              x25519PrivateKey: this.options.identity.x25519PrivateKey,
              x25519RawPublicKey: this.options.identity.x25519RawPublicKey,
            },
            payload,
            pipe.cipherSuite,
          );
        } else {
          responded = await respondRelayHandshake(this.options.identity, payload, pipe.cipherSuite);
        }
        const { message2, channel } = responded;
        if (this.socket !== activeSocket || this.pipes.get(pipe.pipeId) !== pipe) {
          channel.close();
          return;
        }
        pipe.channel = channel;
        if (pipe.authenticated) {
          this.clearPipeAuthTimer(pipe);
        }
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
    if (this.socket !== activeSocket || this.pipes.get(pipe.pipeId) !== pipe || pipe.closing) return;

    if (plaintext.byteLength > DEFAULT_MAX_TUNNEL_MESSAGE_BYTES) {
      this.closePipeInstance(pipe, 'too-large');
      return;
    }

    let tunnelMsg: RelayTunnelMessage;
    try {
      tunnelMsg = decodeTunnelMessage(plaintext);
    } catch {
      this.closePipeInstance(pipe, 'bad-tunnel-frame');
      return;
    }

    const joined = pipe.joiner.feed(tunnelMsg);
    if (joined.state === 'pending') {
      if (!pipe.authenticated && this.totalPreAuthFragmentBytes() > this.maxGlobalPreAuthFragmentBytes) {
        this.closePipeInstance(pipe, 'too-large');
      }
      return;
    }
    if (joined.state === 'error') {
      this.closePipeInstance(pipe, joined.code);
      return;
    }

    const msg = joined.message;
    if (msg.kind === 'request-cancel') {
      const ac = pipe.inflightControllers.get(msg.id);
      if (ac) {
        ac.abort();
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

    // Normalize headers (stripping untrusted hop-by-hop framing headers) and verify the relay code
    // synchronously BEFORE consuming any global `activeInFlightRequests` slot so unauthenticated
    // pipes cannot exhaust in-flight capacity with queued invalid-code bursts.
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(msg.headers)) {
      const lower = k.toLowerCase();
      if (lower === 'transfer-encoding' || lower === 'content-length') continue;
      headers[lower] = v;
    }
    const presentedCode = headers[RELAY_CODE_HEADER]?.trim();
    if (this.options.verifyRelayCode) {
      if (!presentedCode || !this.options.verifyRelayCode(presentedCode)) {
        pipe.closing = true;
        void this.sendTunnelResponse(pipe, {
          kind: 'response',
          id: msg.id,
          status: 401,
          headers: { 'content-type': 'application/json' },
          bodyBase64: Buffer.from(JSON.stringify({ error: 'Invalid or revoked relay code' })).toString('base64url'),
        })
          .catch(() => {})
          .finally(() => {
            this.closePipeInstance(pipe, 'relay-code-revoked');
          });
        return;
      }
      if (!pipe.authenticated) {
        pipe.authenticated = true;
        this.clearPipeAuthTimer(pipe);
        pipe.joiner.setLimits(DEFAULT_MAX_TUNNEL_MESSAGE_BYTES, MAX_CONCURRENT_FRAGMENT_STREAMS, MAX_TUNNEL_FRAGMENTS);
        this.touchPipeIdleTimer(pipe);
      }
    }
    if (!pipe.authenticated && pipe.inflightControllers.size >= 1) {
      this.closePipeInstance(pipe, 'unauthenticated-concurrency');
      return;
    }
    if (presentedCode) pipe.presentedRelayCodes.add(presentedCode);
    headers[RELAY_VIA_HEADER] = '1';

    // Enforce global maxInFlightRequests cap (default 64) using actual active execution count
    if (this.activeInFlightRequests >= this.maxInFlightRequests) {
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
    this.activeInFlightRequests += 1;

    // Launch request dispatch & streaming concurrently OUTSIDE `pipe.recvQueue` so `request-cancel`
    // and multiplexed requests execute immediately without head-of-line blocking!
    void this.executeTunnelRequest(pipe, msg, headers, ac).catch(() => {
      this.closePipeInstance(pipe, 'tunnel-request-error');
    });
  }

  private async executeTunnelRequest(
    pipe: DaemonPipeRuntime,
    msg: Extract<RelayTunnelMessage, { readonly kind: 'request' }>,
    headers: Record<string, string>,
    ac: AbortController,
  ): Promise<void> {
    try {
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
                await this.sendTunnelResponse(pipe, { kind: 'stream-data', id: msg.id, chunkBase64: base64UrlEncode(c) }, ac.signal);
              }
              if (droppedChunks > 0 && !ac.signal.aborted && !pump.isClosed && this.pipes.get(pipe.pipeId) === pipe) {
                await this.sendTunnelResponse(pipe, { kind: 'stream-overflow', id: msg.id, droppedChunks }, ac.signal);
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
              await this.sendTunnelResponse(pipe, { kind: 'stream-data', id: msg.id, chunkBase64: base64UrlEncode(c) }, ac.signal);
            }
            if (finalDrain.droppedChunks > 0 && !ac.signal.aborted && this.pipes.get(pipe.pipeId) === pipe) {
              await this.sendTunnelResponse(pipe, { kind: 'stream-overflow', id: msg.id, droppedChunks: finalDrain.droppedChunks }, ac.signal);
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
      this.activeInFlightRequests = Math.max(0, this.activeInFlightRequests - 1);
      if (pipe.inflightControllers.get(msg.id) === ac) {
        pipe.inflightControllers.delete(msg.id);
      }
    }
  }

  private closePipeInstance(pipe: DaemonPipeRuntime, reason = 'closed'): void {
    if (this.pipes.get(pipe.pipeId) !== pipe) return;
    this.closePipe(pipe.pipeId, reason);
  }

  private sendTunnelResponse(
    pipe: DaemonPipeRuntime,
    resp: RelayTunnelMessage,
    signal?: AbortSignal | undefined,
  ): Promise<void> {
    const task = pipe.sendQueue.then(async () => {
      const initialSock = this.socket;
      const initialCh = pipe.channel;
      if (!initialSock || !initialCh || initialCh.closed || this.pipes.get(pipe.pipeId) !== pipe || signal?.aborted) return;
      let effectiveResp = resp;
      let sendSignal = signal;
      let encoded = encodeTunnelMessage(effectiveResp);
      if (encoded.byteLength > DEFAULT_MAX_TUNNEL_MESSAGE_BYTES) {
        if (effectiveResp.kind === 'response') {
          effectiveResp = {
            kind: 'response',
            id: effectiveResp.id,
            status: 502,
            headers: { 'content-type': 'application/json' },
            bodyBase64: base64UrlEncode(new TextEncoder().encode(JSON.stringify({
              code: 'RELAY_RESPONSE_TOO_LARGE',
              error: `Tunneled response exceeds maximum message size (${DEFAULT_MAX_TUNNEL_MESSAGE_BYTES} bytes)`,
            }))),
          };
          encoded = encodeTunnelMessage(effectiveResp);
        } else if (effectiveResp.kind === 'stream-data' || effectiveResp.kind === 'stream-open') {
          pipe.inflightControllers.get(effectiveResp.id)?.abort();
          // Clear sendSignal so the terminal stream-close error frame is still delivered
          // instead of being dropped by waitForOutboundCapacity() observing the self-aborted signal.
          sendSignal = undefined;
          effectiveResp = {
            kind: 'stream-close',
            id: effectiveResp.id,
            error: `Tunneled stream frame exceeds maximum message size (${DEFAULT_MAX_TUNNEL_MESSAGE_BYTES} bytes)`,
          };
          encoded = encodeTunnelMessage(effectiveResp);
        } else {
          throw new Error(`Tunneled message exceeds maximum size (${DEFAULT_MAX_TUNNEL_MESSAGE_BYTES} bytes)`);
        }
      }
      this.touchPipeIdleTimer(pipe);
      const limit = Math.min(DEFAULT_TUNNEL_FRAGMENT_CHUNK_BYTES, tunnelFrameLimit(this.maxMessageBytes));
      if (encoded.byteLength > limit) {
        const chunkBytes = tunnelFragmentRawChunkBytes(this.maxMessageBytes);
        const frags = fragmentTunnelBytes(effectiveResp.id, encoded, chunkBytes);
        for (let i = 0; i < frags.length; i += 1) {
          const f = frags[i]!;
          const sock = this.socket;
          const ch = pipe.channel;
          if (!sock || !ch || ch.closed || this.pipes.get(pipe.pipeId) !== pipe) return;
          // Respect outbound socket backpressure before sealing each fragment.
          // Abort signal may cancel before fragment 0 (no AEAD counter consumed yet).
          const canSend = await this.waitForOutboundCapacity(sock, pipe, i === 0 ? sendSignal : undefined);
          if (!canSend || this.socket !== sock || pipe.channel !== ch || ch.closed || this.pipes.get(pipe.pipeId) !== pipe) return;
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
      const canSend = await this.waitForOutboundCapacity(initialSock, pipe, sendSignal);
      if (!canSend || this.socket !== initialSock || pipe.channel !== initialCh || initialCh.closed || this.pipes.get(pipe.pipeId) !== pipe) return;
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
    this.teardownPipeRuntime(p);
    try {
      this.socket?.sendText(JSON.stringify({ type: 'pipe-close', pipeId, reason } satisfies RelayControlFrame));
    } catch {
      /* ignore */
    }
  }

  /** Immediately sever all live E2E pipes presenting any revoked relay code. */
  closePipesPresenting(
    predicate: (relayCode: string | undefined) => boolean,
    reason = 'revoked',
    options?: ClosePipesPresentingOptions | undefined,
  ): number {
    const includeUnpresented = options?.includeUnpresented ?? true;
    let closed = 0;
    for (const [pipeId, pipe] of [...this.pipes.entries()]) {
      if (pipe.presentedRelayCodes.size === 0) {
        if (!includeUnpresented) continue;
        if (predicate(undefined)) {
          this.closePipe(pipeId, reason);
          closed += 1;
        }
        continue;
      }
      if ([...pipe.presentedRelayCodes].some((code) => predicate(code))) {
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
      this.teardownPipeRuntime(p);
    }
    this.wakeDrainWaiters();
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
      this.teardownPipeRuntime(p);
    }
    this.wakeDrainWaiters();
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
  readonly drainHandlers: Array<() => void>;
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

export interface RelayServerHostTlsOptions {
  readonly cert: string;
  readonly key: string;
  readonly ca?: string | undefined;
  readonly passphrase?: string | undefined;
}

export interface RelayServerHostOptions extends RelayServerOptions {
  readonly host?: string | undefined;
  readonly hostname?: string | undefined;
  readonly port?: number | undefined;
  readonly publicUrl?: string | undefined;
  readonly tls?: RelayServerHostTlsOptions | undefined;
  readonly onReady?: ((info: {
    readonly host: string;
    readonly port: number;
    readonly url: string;
    readonly healthUrl: string;
  }) => void) | undefined;
}

export interface RelayServerHostHandle extends BunRelayServerHandle {
  readonly host: string;
  readonly startedAt: number;
  readonly protocolVersion: number;
  stats(): ReturnType<RelayServer['stats']>;
}

/**
 * Create a real `Bun.serve` WebSocket zero-knowledge relay server wrapping `RelayServer`.
 * Defaults to loopback (`127.0.0.1`, port `0` for ephemeral test binding).
 */
export function createBunRelayServer(options?: RelayServerOptions & {
  readonly hostname?: string | undefined;
  readonly port?: number | undefined;
  readonly tls?: RelayServerHostTlsOptions | undefined;
}): BunRelayServerHandle {
  const relayServer = new RelayServer(options);
  const hostname = options?.hostname ?? '127.0.0.1';
  const port = options?.port ?? 0;

  const tlsOpt = options?.tls
    ? {
        cert: options.tls.cert,
        key: options.tls.key,
        ...(options.tls.ca !== undefined ? { ca: options.tls.ca } : {}),
        ...(options.tls.passphrase !== undefined ? { passphrase: options.tls.passphrase } : {}),
      }
    : undefined;

  const maxMsgBytes = options?.maxMessageBytes ?? DEFAULT_MAX_RELAY_MESSAGE_BYTES;
  const socketBackpressureLimit = resolveSocketBackpressureLimit(
    maxMsgBytes,
    options?.backpressureLimit,
  );

  const server = Bun.serve<BunRelaySocketData>({
    hostname,
    port,
    ...(tlsOpt ? { tls: tlsOpt } : {}),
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
            drainHandlers: [],
            closedInfo: null,
          },
        });
        if (upgraded) return undefined;
        return new Response('WebSocket upgrade required', { status: 426 });
      }
      return new Response('Not Found', { status: 404 });
    },
    websocket: {
      maxPayloadLength: maxMsgBytes + 4096,
      backpressureLimit: socketBackpressureLimit,
      closeOnBackpressureLimit: true,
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
          getBufferedAmount: () => ws.getBufferedAmount(),
          onDrain: (cb) => { ws.data.drainHandlers.push(cb); },
        };
        relayServer.attach(adapter);
      },
      drain(ws) {
        for (const cb of [...ws.data.drainHandlers]) {
          try {
            cb();
          } catch {
            /* isolate handler errors */
          }
        }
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
  const wsProto = options?.tls ? 'wss' : 'ws';
  const httpProto = options?.tls ? 'https' : 'http';
  return {
    server,
    relayServer,
    port: boundPort,
    url: `${wsProto}://${formattedHost}:${boundPort}/ws`,
    healthUrl: `${httpProto}://${formattedHost}:${boundPort}/health`,
    stop() {
      clearInterval(pruneTimer);
      server.stop(true);
    },
  };
}

/**
 * Standalone launcher for running a GoodVibes zero-knowledge relay host from CLI (`goodvibes relay serve`)
 * or daemon surfaces. Binds a `Bun.serve` WebSocket relay server with `/ws`, `/`, and `/health` routes.
 */
export function startRelayServerHost(opts?: RelayServerHostOptions): RelayServerHostHandle {
  const host = opts?.host?.trim() || opts?.hostname?.trim() || '127.0.0.1';
  const handle = createBunRelayServer({
    ...opts,
    hostname: host,
    port: opts?.port ?? 0,
  });
  const effectiveUrl = opts?.publicUrl?.trim() || handle.url;
  const startedAt = Date.now();
  opts?.onReady?.({
    host,
    port: handle.port,
    url: effectiveUrl,
    healthUrl: handle.healthUrl,
  });
  return {
    ...handle,
    host,
    url: effectiveUrl,
    startedAt,
    protocolVersion: RELAY_PROTOCOL_VERSION,
    stats: () => handle.relayServer.stats(),
  };
}

const DEFAULT_RELAY_WS_CONNECT_TIMEOUT_MS = 10_000;
const MAX_RELAY_CONNECT_ADDRESSES = 8;
const MAX_EARLY_RELAY_MESSAGES = 256;
const MAX_TLS_WS_UPGRADE_HEADER_BYTES = 16 * 1024;
const MAX_TLS_WS_MESSAGE_BYTES = Math.max(DEFAULT_MAX_RELAY_MESSAGE_BYTES + 65_536, 16 * 1024 * 1024);
const MAX_TLS_WS_FRAGMENTS = 1024;
const DEFAULT_TLS_WS_CLOSE_DESTROY_GRACE_MS = 1_000;
const TLS_WS_RX_SLAB_BYTES = 64 * 1024;
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

/**
 * Validate and normalize a pinned IP address to a bare IPv4 or IPv6 literal (`net.isIP`).
 * Rejects hostnames, malformed brackets, zone IDs, and arbitrary strings so pinned dialing
 * can never trigger an unvalidated OS DNS lookup.
 */
function normalizePinnedIpAddress(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    const inner = trimmed.slice(1, -1);
    if (net.isIP(inner) === 6) return inner;
    throw new Error(`Invalid pinned relay address "${redactLocalText(raw)}": must be a valid IPv4 or IPv6 literal`);
  }
  if (net.isIP(trimmed) !== 0) return trimmed;
  throw new Error(`Invalid pinned relay address "${redactLocalText(raw)}": must be an IPv4 or IPv6 literal`);
}

interface ByteChunkEntry {
  readonly buf: Buffer;
  start: number;
  end: number;
  readonly isSlab: boolean;
}

/**
 * Linear-time (`O(N)`) chunked byte queue with slab coalescing for small incoming TLS segments.
 * Eliminates both quadratic `Buffer.concat` copy stalls on trickled large frames and small-chunk
 * Buffer object amplification.
 */
export class ChunkedByteBuffer {
  private readonly entries: ByteChunkEntry[] = [];
  private headIdx = 0;
  private totalBytes = 0;

  get byteLength(): number {
    return this.totalBytes;
  }

  push(chunk: Buffer): void {
    const len = chunk.byteLength;
    if (len === 0) return;
    this.totalBytes += len;
    if (len >= TLS_WS_RX_SLAB_BYTES) {
      this.entries.push({ buf: Buffer.from(chunk), start: 0, end: len, isSlab: false });
      return;
    }
    const last = this.entries.length > this.headIdx ? this.entries[this.entries.length - 1] : undefined;
    if (last && last.isSlab && last.buf.byteLength - last.end >= len) {
      chunk.copy(last.buf, last.end);
      last.end += len;
      return;
    }
    const slab = Buffer.allocUnsafe(TLS_WS_RX_SLAB_BYTES);
    chunk.copy(slab, 0);
    this.entries.push({ buf: slab, start: 0, end: len, isSlab: true });
  }

  peekByte(index: number): number {
    let remaining = index;
    for (let i = this.headIdx; i < this.entries.length; i += 1) {
      const e = this.entries[i]!;
      const avail = e.end - e.start;
      if (remaining < avail) {
        return e.buf[e.start + remaining]!;
      }
      remaining -= avail;
    }
    throw new RangeError(`ChunkedByteBuffer.peekByte(${index}) out of bounds (${this.totalBytes})`);
  }

  peekUInt16BE(offset: number): number {
    return (this.peekByte(offset) << 8) | this.peekByte(offset + 1);
  }

  peekUInt32BE(offset: number): number {
    return (
      ((this.peekByte(offset) << 24) >>> 0)
      + (this.peekByte(offset + 1) << 16)
      + (this.peekByte(offset + 2) << 8)
      + this.peekByte(offset + 3)
    );
  }

  skip(length: number): void {
    let remaining = length;
    while (remaining > 0 && this.headIdx < this.entries.length) {
      const e = this.entries[this.headIdx]!;
      const avail = e.end - e.start;
      if (remaining < avail) {
        e.start += remaining;
        this.totalBytes -= remaining;
        return;
      }
      remaining -= avail;
      this.totalBytes -= avail;
      this.headIdx += 1;
    }
    this.compactHead();
  }

  consume(length: number): Buffer {
    if (length === 0) return Buffer.alloc(0);
    const out = Buffer.allocUnsafe(length);
    let written = 0;
    while (written < length && this.headIdx < this.entries.length) {
      const e = this.entries[this.headIdx]!;
      const avail = e.end - e.start;
      const toCopy = Math.min(avail, length - written);
      e.buf.copy(out, written, e.start, e.start + toCopy);
      e.start += toCopy;
      written += toCopy;
      this.totalBytes -= toCopy;
      if (e.start >= e.end) {
        this.headIdx += 1;
      }
    }
    this.compactHead();
    return out;
  }

  clear(): void {
    this.entries.length = 0;
    this.headIdx = 0;
    this.totalBytes = 0;
  }

  private compactHead(): void {
    if (this.headIdx > 0 && (this.headIdx >= 64 || this.headIdx * 2 >= this.entries.length)) {
      this.entries.splice(0, this.headIdx);
      this.headIdx = 0;
    }
  }
}

function buildMaskedWsClientFrame(opcode: number, payload: Uint8Array): Buffer {
  const len = payload.byteLength;
  const headerLen = len < 126 ? 2 : len <= 0xffff ? 4 : 10;
  const out = Buffer.allocUnsafe(headerLen + 4 + len);
  out[0] = 0x80 | (opcode & 0x0f);
  if (len < 126) {
    out[1] = 0x80 | len;
  } else if (len <= 0xffff) {
    out[1] = 0x80 | 126;
    out.writeUInt16BE(len, 2);
  } else {
    out[1] = 0x80 | 127;
    out.writeUInt32BE(Math.floor(len / 0x1_0000_0000), 2);
    out.writeUInt32BE(len >>> 0, 6);
  }
  const mask = randomBytes(4);
  out[headerLen] = mask[0]!;
  out[headerLen + 1] = mask[1]!;
  out[headerLen + 2] = mask[2]!;
  out[headerLen + 3] = mask[3]!;
  const bodyOffset = headerLen + 4;
  for (let i = 0; i < len; i += 1) {
    out[bodyOffset + i] = payload[i]! ^ mask[i & 3]!;
  }
  return out;
}

/**
 * Dial a pinned `wss://` WebSocket directly over `node:tls` (`tls.connect`) so Bun emits TLS SNI
 * (`servername`) and strictly enforces RFC 6125 certificate hostname/SAN verification via
 * `tls.checkServerIdentity` against the original URL hostname while connecting TCP exclusively
 * to the pre-validated IP literal (`pinnedAddress`).
 */
function dialSinglePinnedTlsRelayWebSocket(
  parsed: URL,
  pinnedAddress: string,
  safeDisplayUrl: string,
  timeoutMs: number,
  getExtraSecrets?: (() => readonly string[]) | undefined,
  tlsCa?: string | undefined,
  closeDestroyGraceMs?: number | undefined,
): Promise<RelaySocket> {
  let normalizedPinned: string;
  try {
    normalizedPinned = normalizePinnedIpAddress(pinnedAddress);
  } catch (err) {
    return Promise.reject(err instanceof Error ? err : new Error(String(err)));
  }
  const bareOriginalHost = parsed.hostname.replace(/^\[|\]$/g, '');
  const isIpLiteral = net.isIP(bareOriginalHost) !== 0;
  const port = parsed.port ? Number.parseInt(parsed.port, 10) : 443;
  const requestTarget = `${parsed.pathname || '/'}${parsed.search}`;
  if (/[\r\n]/.test(requestTarget) || /[\r\n]/.test(parsed.host)) {
    return Promise.reject(new Error(`Invalid relay WebSocket request target for ${safeDisplayUrl}`));
  }

  const wsKey = randomBytes(16).toString('base64');
  const expectedAccept = createHash('sha1').update(`${wsKey}${WS_GUID}`).digest('base64');
  const effectiveCloseGraceMs =
    closeDestroyGraceMs !== undefined && Number.isFinite(closeDestroyGraceMs) && closeDestroyGraceMs >= 0
      ? Math.floor(closeDestroyGraceMs)
      : DEFAULT_TLS_WS_CLOSE_DESTROY_GRACE_MS;

  return new Promise<RelaySocket>((resolve, reject) => {
    let verifiedPeerCert: tls.PeerCertificate | null = null;
    const tlsSocket = tls.connect({
      host: normalizedPinned,
      port,
      ...(isIpLiteral ? {} : { servername: bareOriginalHost }),
      ...(tlsCa !== undefined ? { ca: tlsCa } : {}),
      rejectUnauthorized: true,
      checkServerIdentity: (_host: string, cert: tls.PeerCertificate) => {
        verifiedPeerCert = cert;
        return tls.checkServerIdentity(bareOriginalHost, cert);
      },
    });

    const textHandlers: Array<(s: string) => void> = [];
    const binHandlers: Array<(b: Uint8Array) => void> = [];
    const closeHandlers: Array<(c?: number, r?: string) => void> = [];
    const drainHandlers: Array<() => void> = [];
    const pendingTextMessages: string[] = [];
    const pendingBinMessages: Uint8Array[] = [];
    let closedInfo: { readonly code: number; readonly reason: string } | null = null;
    let closeFrameSent = false;
    let opened = false;
    let settled = false;
    let upgradeDone = false;
    const upgradeChunks: Buffer[] = [];
    let upgradeBytes = 0;
    let upgradeTail: Buffer = Buffer.alloc(0);
    const rxQueue = new ChunkedByteBuffer();
    let fragOpcode: number | null = null;
    const fragChunks: Buffer[] = [];
    let fragBytes = 0;
    let fragCount = 0;
    let closeDestroyTimer: ReturnType<typeof setTimeout> | null = null;

    const clearCloseDestroyTimer = (): void => {
      if (closeDestroyTimer !== null) {
        clearTimeout(closeDestroyTimer);
        closeDestroyTimer = null;
      }
    };

    const endAndScheduleDestroy = (): void => {
      try {
        tlsSocket.end();
      } catch {
        try { tlsSocket.destroy(); } catch { /* ignore */ }
        return;
      }
      if (tlsSocket.destroyed || closeDestroyTimer !== null) return;
      closeDestroyTimer = setTimeout(() => {
        closeDestroyTimer = null;
        if (!tlsSocket.destroyed) {
          tlsSocket.destroy();
        }
      }, effectiveCloseGraceMs);
      (closeDestroyTimer as unknown as { unref?: () => void }).unref?.();
    };

    let timer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
      timer = null;
      if (settled) return;
      settled = true;
      clearCloseDestroyTimer();
      tlsSocket.destroy();
      reject(new Error(`WebSocket connection timed out after ${timeoutMs}ms for ${safeDisplayUrl}`));
    }, timeoutMs);
    (timer as unknown as { unref?: () => void }).unref?.();

    const clearConnectTimer = (): void => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    };

    const clearRxBuffers = (): void => {
      upgradeChunks.length = 0;
      upgradeBytes = 0;
      upgradeTail = Buffer.alloc(0);
      rxQueue.clear();
      fragOpcode = null;
      fragChunks.length = 0;
      fragBytes = 0;
      fragCount = 0;
      drainHandlers.length = 0;
    };

    const failConnect = (err: unknown): void => {
      clearConnectTimer();
      clearCloseDestroyTimer();
      clearRxBuffers();
      if (!settled) {
        settled = true;
        const msg = redactLocalText(err instanceof Error ? err.message : String(err), getExtraSecrets?.());
        tlsSocket.destroy();
        reject(new Error(msg));
      }
    };

    const emitClose = (code: number, reason: string): void => {
      clearConnectTimer();
      clearRxBuffers();
      const safeReason = reason ? redactLocalText(reason, getExtraSecrets?.()) : '';
      if (!settled) {
        settled = true;
        closedInfo = { code, reason: safeReason };
        reject(new Error(`WebSocket closed before open for ${safeDisplayUrl} (code=${code}${safeReason ? `, reason=${safeReason}` : ''})`));
        return;
      }
      if (!opened || closedInfo !== null) return;
      closedInfo = { code, reason: safeReason };
      const handlers = closeHandlers.splice(0, closeHandlers.length);
      for (const cb of handlers) {
        try {
          cb(closedInfo.code, closedInfo.reason);
        } catch {
          /* isolate handler errors */
        }
      }
    };

    const sendCloseFrame = (code = 1000, reason = ''): void => {
      if (closeFrameSent || tlsSocket.destroyed || !tlsSocket.writable) return;
      closeFrameSent = true;
      const reasonBytes = Buffer.from(reason, 'utf8').subarray(0, 123);
      const payload = Buffer.allocUnsafe(2 + reasonBytes.byteLength);
      payload.writeUInt16BE(code >= 1000 && code <= 4999 ? code : 1000, 0);
      reasonBytes.copy(payload, 2);
      try {
        tlsSocket.write(buildMaskedWsClientFrame(0x8, payload));
      } catch {
        /* ignore write failure during close */
      }
    };

    const deliverText = (text: string): void => {
      if (textHandlers.length === 0) {
        if (pendingTextMessages.length < MAX_EARLY_RELAY_MESSAGES) {
          pendingTextMessages.push(text);
        }
        return;
      }
      for (const cb of [...textHandlers]) {
        try {
          cb(text);
        } catch {
          /* isolate handler errors */
        }
      }
    };

    const deliverBinary = (bytes: Uint8Array): void => {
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
    };

    const failProtocol = (code: number, reason: string): void => {
      clearCloseDestroyTimer();
      sendCloseFrame(code, reason);
      tlsSocket.destroy();
      emitClose(code, reason);
    };

    const drainWsFrames = (): void => {
      while (rxQueue.byteLength >= 2 && closedInfo === null) {
        const b0 = rxQueue.peekByte(0);
        const b1 = rxQueue.peekByte(1);
        const fin = (b0 & 0x80) !== 0;
        const rsv = b0 & 0x70;
        const opcode = b0 & 0x0f;
        const masked = (b1 & 0x80) !== 0;
        if (rsv !== 0 || masked) {
          failProtocol(1002, 'protocol-error');
          return;
        }
        let payloadLen = b1 & 0x7f;
        let offset = 2;
        if (payloadLen === 126) {
          if (rxQueue.byteLength < 4) return;
          payloadLen = rxQueue.peekUInt16BE(2);
          offset = 4;
        } else if (payloadLen === 127) {
          if (rxQueue.byteLength < 10) return;
          const hi = rxQueue.peekUInt32BE(2);
          const lo = rxQueue.peekUInt32BE(6);
          if ((hi & 0x8000_0000) !== 0) {
            failProtocol(1002, 'invalid-length');
            return;
          }
          payloadLen = hi * 0x1_0000_0000 + lo;
          offset = 10;
        }
        const isControl = (opcode & 0x08) !== 0;
        if (isControl && (!fin || payloadLen > 125)) {
          failProtocol(1002, 'invalid-control-frame');
          return;
        }
        if (payloadLen > MAX_TLS_WS_MESSAGE_BYTES) {
          failProtocol(1009, 'message-too-large');
          return;
        }
        if (opcode === 0x0) {
          if (fragOpcode === null) {
            failProtocol(1002, 'unexpected-continuation');
            return;
          }
          if (fragCount + 1 > MAX_TLS_WS_FRAGMENTS) {
            failProtocol(1009, 'too-many-fragments');
            return;
          }
          if (fragBytes + payloadLen > MAX_TLS_WS_MESSAGE_BYTES) {
            failProtocol(1009, 'message-too-large');
            return;
          }
        } else if ((opcode === 0x1 || opcode === 0x2) && fragOpcode !== null) {
          failProtocol(1002, 'interleaved-data-frame');
          return;
        }
        if (rxQueue.byteLength < offset + payloadLen) return;
        rxQueue.skip(offset);
        const payload = rxQueue.consume(payloadLen);

        if (opcode === 0x9) {
          // Ping -> reply with Pong echoing payload
          if (!tlsSocket.destroyed && tlsSocket.writable) {
            try {
              tlsSocket.write(buildMaskedWsClientFrame(0xa, payload));
            } catch {
              /* ignore */
            }
          }
          continue;
        }
        if (opcode === 0xa) {
          // Pong
          continue;
        }
        if (opcode === 0x8) {
          let code = 1005;
          let reason = '';
          if (payload.byteLength >= 2) {
            code = payload.readUInt16BE(0);
            reason = payload.subarray(2).toString('utf8');
          }
          sendCloseFrame(code === 1005 ? 1000 : code, '');
          endAndScheduleDestroy();
          emitClose(code, reason);
          return;
        }
        if (opcode === 0x1 || opcode === 0x2) {
          if (fin) {
            if (opcode === 0x1) {
              deliverText(payload.toString('utf8'));
            } else {
              deliverBinary(new Uint8Array(payload));
            }
          } else {
            fragOpcode = opcode;
            fragChunks.length = 0;
            fragCount = 1;
            fragBytes = payload.byteLength;
            if (payload.byteLength > 0) {
              fragChunks.push(payload);
            }
          }
          continue;
        }
        if (opcode === 0x0) {
          fragCount += 1;
          if (payload.byteLength > 0) {
            fragChunks.push(payload);
            fragBytes += payload.byteLength;
          }
          if (fin) {
            const full = fragChunks.length === 0
              ? Buffer.alloc(0)
              : fragChunks.length === 1
                ? fragChunks[0]!
                : Buffer.concat(fragChunks, fragBytes);
            const completedOpcode = fragOpcode;
            fragOpcode = null;
            fragChunks.length = 0;
            fragBytes = 0;
            fragCount = 0;
            if (completedOpcode === 0x1) {
              deliverText(full.toString('utf8'));
            } else {
              deliverBinary(new Uint8Array(full));
            }
          }
          continue;
        }
        failProtocol(1002, 'unknown-opcode');
        return;
      }
    };

    const adapter: RelaySocket = {
      sendText: (data) => {
        if (closedInfo !== null || !opened || tlsSocket.destroyed || !tlsSocket.writable) {
          throw new Error('Relay WebSocket is not open');
        }
        tlsSocket.write(buildMaskedWsClientFrame(0x1, Buffer.from(data, 'utf8')));
      },
      sendBinary: (data) => {
        if (closedInfo !== null || !opened || tlsSocket.destroyed || !tlsSocket.writable) {
          throw new Error('Relay WebSocket is not open');
        }
        tlsSocket.write(buildMaskedWsClientFrame(0x2, data));
      },
      close: (code, reason) => {
        const closeCode = code ?? 1000;
        const closeReason = reason ?? '';
        sendCloseFrame(closeCode, closeReason);
        endAndScheduleDestroy();
        emitClose(closeCode, closeReason);
      },
      onText: (cb) => {
        textHandlers.push(cb);
        if (pendingTextMessages.length > 0) {
          const queued = pendingTextMessages.splice(0, pendingTextMessages.length);
          for (const msg of queued) {
            try { cb(msg); } catch { /* isolate handler errors */ }
          }
        }
      },
      onBinary: (cb) => {
        binHandlers.push(cb);
        if (pendingBinMessages.length > 0) {
          const queued = pendingBinMessages.splice(0, pendingBinMessages.length);
          for (const msg of queued) {
            try { cb(msg); } catch { /* isolate handler errors */ }
          }
        }
      },
      onClose: (cb) => {
        if (closedInfo !== null) {
          try { cb(closedInfo.code, closedInfo.reason); } catch { /* isolate handler errors */ }
          return;
        }
        closeHandlers.push(cb);
      },
      getBufferedAmount: () => tlsSocket.writableLength,
      onDrain: (cb) => { drainHandlers.push(cb); },
    };

    tlsSocket.on('drain', () => {
      for (const cb of [...drainHandlers]) {
        try { cb(); } catch { /* isolate handler errors */ }
      }
    });

    tlsSocket.on('secureConnect', () => {
      if (settled) {
        tlsSocket.destroy();
        return;
      }
      if (!tlsSocket.authorized) {
        const authErr = tlsSocket.authorizationError instanceof Error
          ? tlsSocket.authorizationError.message
          : String(tlsSocket.authorizationError ?? 'unauthorized');
        failConnect(new Error(`TLS verification failed for ${safeDisplayUrl}: ${authErr}`));
        return;
      }
      const peerCert = verifiedPeerCert ?? tlsSocket.getPeerCertificate(false);
      const idErr = tls.checkServerIdentity(bareOriginalHost, peerCert);
      if (idErr) {
        failConnect(new Error(`TLS hostname verification failed for ${safeDisplayUrl}: ${idErr.message}`));
        return;
      }
      const upgradeReq =
        `GET ${requestTarget} HTTP/1.1\r\n` +
        `Host: ${parsed.host}\r\n` +
        `Upgrade: websocket\r\n` +
        `Connection: Upgrade\r\n` +
        `Sec-WebSocket-Key: ${wsKey}\r\n` +
        `Sec-WebSocket-Version: 13\r\n\r\n`;
      tlsSocket.write(upgradeReq);
    });

    tlsSocket.on('data', (chunk: Buffer) => {
      if (!upgradeDone) {
        if (chunk.byteLength > 0) {
          // Check for CRLFCRLF boundary across the rolling <=3-byte tail accumulated from ALL
          // prior chunks + the first <=3 bytes of the incoming chunk, handling 3+ chunk splits
          // (e.g. "\r\n", "\r", "\n") in O(N) time without O(N^2) Buffer.concat.
          let foundHeaderEnd = false;
          if (chunk.indexOf('\r\n\r\n') !== -1) {
            foundHeaderEnd = true;
          } else if (upgradeTail.byteLength > 0) {
            const headLen = Math.min(3, chunk.byteLength);
            const bridge = Buffer.concat([
              upgradeTail,
              chunk.subarray(0, headLen),
            ]);
            if (bridge.indexOf('\r\n\r\n') !== -1) {
              foundHeaderEnd = true;
            }
          }
          upgradeChunks.push(Buffer.from(chunk));
          upgradeBytes += chunk.byteLength;
          if (!foundHeaderEnd) {
            if (upgradeBytes > MAX_TLS_WS_UPGRADE_HEADER_BYTES) {
              failConnect(new Error(`WebSocket upgrade response headers too large for ${safeDisplayUrl}`));
              return;
            }
            if (chunk.byteLength >= 3) {
              upgradeTail = Buffer.from(chunk.subarray(chunk.byteLength - 3));
            } else {
              const combinedTail = Buffer.concat([upgradeTail, chunk]);
              upgradeTail = combinedTail.byteLength > 3
                ? Buffer.from(combinedTail.subarray(combinedTail.byteLength - 3))
                : combinedTail;
            }
            return;
          }
        } else {
          return;
        }
        const combinedUpgrade = upgradeChunks.length === 1
          ? upgradeChunks[0]!
          : Buffer.concat(upgradeChunks, upgradeBytes);
        upgradeChunks.length = 0;
        upgradeBytes = 0;
        upgradeTail = Buffer.alloc(0);
        const sepIdx = combinedUpgrade.indexOf('\r\n\r\n');
        if (sepIdx === -1 || sepIdx > MAX_TLS_WS_UPGRADE_HEADER_BYTES) {
          failConnect(new Error(`WebSocket upgrade response headers too large for ${safeDisplayUrl}`));
          return;
        }
        const headerText = combinedUpgrade.subarray(0, sepIdx).toString('latin1');
        const remainder = combinedUpgrade.subarray(sepIdx + 4);
        const lines = headerText.split('\r\n');
        const statusLine = lines[0] ?? '';
        if (!/^HTTP\/1\.1\s+101(?:\s|$)/i.test(statusLine)) {
          failConnect(new Error(`WebSocket upgrade rejected for ${safeDisplayUrl} (${statusLine.trim() || 'invalid status'})`));
          return;
        }
        const headers = new Map<string, string>();
        for (let i = 1; i < lines.length; i += 1) {
          const line = lines[i]!;
          const colon = line.indexOf(':');
          if (colon <= 0) continue;
          const k = line.slice(0, colon).trim().toLowerCase();
          const v = line.slice(colon + 1).trim();
          const prev = headers.get(k);
          headers.set(k, prev ? `${prev}, ${v}` : v);
        }
        const upgradeHdr = headers.get('upgrade')?.toLowerCase() ?? '';
        const connectionHdr = headers.get('connection')?.toLowerCase() ?? '';
        const acceptHdr = headers.get('sec-websocket-accept') ?? '';
        const hasUpgradeToken = connectionHdr.split(',').some((t) => t.trim() === 'upgrade');
        if (upgradeHdr !== 'websocket' || !hasUpgradeToken || acceptHdr !== expectedAccept) {
          failConnect(new Error(`Invalid WebSocket upgrade response headers for ${safeDisplayUrl}`));
          return;
        }
        upgradeDone = true;
        opened = true;
        clearConnectTimer();
        if (settled) {
          tlsSocket.destroy();
          return;
        }
        settled = true;
        resolve(adapter);
        if (remainder.byteLength > 0) {
          rxQueue.push(remainder);
          drainWsFrames();
        }
        return;
      }
      if (closedInfo !== null) return;
      rxQueue.push(chunk);
      drainWsFrames();
    });

    tlsSocket.on('error', (err) => {
      clearCloseDestroyTimer();
      if (!settled) {
        failConnect(new Error(`WebSocket connection failed for ${safeDisplayUrl}: ${err.message}`));
        return;
      }
      emitClose(1006, err.message);
    });

    tlsSocket.on('close', () => {
      clearCloseDestroyTimer();
      emitClose(1006, '');
    });
  });
}

function dialSinglePinnedRelayWebSocket(
  parsed: URL,
  pinnedAddress: string,
  safeDisplayUrl: string,
  timeoutMs: number,
  getExtraSecrets?: (() => readonly string[]) | undefined,
  tlsCa?: string | undefined,
  closeDestroyGraceMs?: number | undefined,
): Promise<RelaySocket> {
  let normalizedPinned: string;
  try {
    normalizedPinned = normalizePinnedIpAddress(pinnedAddress);
  } catch (err) {
    return Promise.reject(err instanceof Error ? err : new Error(String(err)));
  }
  if (parsed.protocol === 'wss:') {
    return dialSinglePinnedTlsRelayWebSocket(
      parsed,
      normalizedPinned,
      safeDisplayUrl,
      timeoutMs,
      getExtraSecrets,
      tlsCa,
      closeDestroyGraceMs,
    );
  }
  const pinnedUrl = new URL(parsed.toString());
  pinnedUrl.hostname = normalizedPinned.includes(':') ? `[${normalizedPinned}]` : normalizedPinned;
  const wsOpts: Bun.WebSocketOptions = {
    headers: { Host: parsed.host },
  };

  type BunWebSocketCtor = new (url: string, options?: Bun.WebSocketOptions) => WebSocket;
  return new Promise<RelaySocket>((resolve, reject) => {
    const ws = new (WebSocket as unknown as BunWebSocketCtor)(pinnedUrl.toString(), wsOpts);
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
      getBufferedAmount: () => ws.bufferedAmount,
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
        ? redactLocalText(ev.reason, getExtraSecrets?.())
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
 * Open a real client `WebSocket` pinned directly to pre-validated IP address(es) (eliminating DNS-rebinding
 * TOCTOU) while preserving the original `Host` header, TLS SNI (`serverName`), and certificate verification.
 * Fail-closed SSRF guard: unless `options.allowLoopback === true`, validates `wss://` via `validateRelayUrl`
 * AND resolves DNS through `resolveSafePublicDestination(..., { requireHttps: true })` before dialing.
 */
export async function connectRelayWebSocket(
  wsUrl: string,
  options?: {
    readonly allowLoopback?: boolean | undefined;
    readonly dnsLookupFn?: DnsLookupFn | undefined;
    readonly pinnedAddresses?: readonly string[] | undefined;
    readonly connectTimeoutMs?: number | undefined;
    readonly getExtraSecrets?: (() => readonly string[]) | undefined;
    readonly tlsCa?: string | undefined;
    readonly closeDestroyGraceMs?: number | undefined;
  },
): Promise<RelaySocket> {
  const parsed = validateRelayUrl(wsUrl, { allowLoopback: options?.allowLoopback });
  const safeDisplayUrl = redactLocalText(`${parsed.origin}${parsed.pathname}`, options?.getExtraSecrets?.());
  const bareHost = parsed.hostname.replace(/^\[|\]$/g, '');
  let addresses: readonly string[];

  if (options?.allowLoopback && isLoopbackRelayHost(parsed.hostname)) {
    if (net.isIP(bareHost) !== 0) {
      addresses = [bareHost];
    } else {
      const lookupFn = options.dnsLookupFn ?? ((h: string) => dnsLookup(h, { all: true }));
      const records = await lookupFn(bareHost);
      if (records.length === 0) {
        throw new Error(`Blocked relay loopback host "${bareHost}": DNS resolution returned no addresses`);
      }
      const verifiedLoopback: string[] = [];
      for (const rec of records) {
        const normalized = normalizePinnedIpAddress(rec.address);
        if (!isLoopbackRelayHost(normalized)) {
          throw new Error(`Blocked relay loopback host "${bareHost}" resolving to non-loopback IP ${normalized}`);
        }
        verifiedLoopback.push(normalized);
      }
      addresses = verifiedLoopback;
    }
  } else if (options?.pinnedAddresses && options.pinnedAddresses.length > 0) {
    const validatedPinned: string[] = [];
    for (const addr of options.pinnedAddresses) {
      const normalized = normalizePinnedIpAddress(addr);
      if (isRestrictedHost(normalized)) {
        throw new Error(`Blocked pinned relay address "${normalized}": restricted host`);
      }
      validatedPinned.push(normalized);
    }
    addresses = validatedPinned;
  } else {
    const httpsUrl = new URL(parsed.toString());
    httpsUrl.protocol = 'https:';
    const dest = await resolveSafePublicDestination(httpsUrl.toString(), options?.dnsLookupFn, {
      requireHttps: true,
    });
    addresses = dest.addresses.map((addr) => normalizePinnedIpAddress(addr));
  }

  if (addresses.length === 0) {
    throw new Error(`No validated IP addresses available for relay "${safeDisplayUrl}"`);
  }

  const uniqueAddresses: string[] = [];
  for (const addr of addresses) {
    if (!uniqueAddresses.includes(addr)) {
      uniqueAddresses.push(addr);
      if (uniqueAddresses.length >= MAX_RELAY_CONNECT_ADDRESSES) break;
    }
  }

  const totalTimeoutMs = Math.max(1, Math.trunc(options?.connectTimeoutMs ?? DEFAULT_RELAY_WS_CONNECT_TIMEOUT_MS));
  const deadline = Date.now() + totalTimeoutMs;
  let lastErr: unknown;
  for (let i = 0; i < uniqueAddresses.length; i += 1) {
    const addr = uniqueAddresses[i]!;
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      lastErr = lastErr ?? new Error(`WebSocket connection timed out after ${totalTimeoutMs}ms for ${safeDisplayUrl}`);
      break;
    }
    const remainingAttempts = uniqueAddresses.length - i;
    const perAttemptMs = remainingAttempts > 1
      ? Math.max(1, Math.floor(remainingMs / remainingAttempts))
      : remainingMs;
    try {
      return await dialSinglePinnedRelayWebSocket(
        parsed,
        addr,
        safeDisplayUrl,
        perAttemptMs,
        options?.getExtraSecrets,
        options?.tlsCa,
        options?.closeDestroyGraceMs,
      );
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(`WebSocket connection failed for ${safeDisplayUrl}`);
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
