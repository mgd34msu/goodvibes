import { randomBytes } from 'node:crypto';
import { base64UrlEncode } from '../relay-crypto.ts';
import {
  DEFAULT_MAX_RELAY_MESSAGE_BYTES,
  MAX_RELAY_CONTROL_FRAME_BYTES,
  RELAY_PROTOCOL_VERSION,
  decodeDaemonPipeFrame,
  encodeDaemonPipeFrame,
  parseRelayControlFrame,
  verifyRelayRegisterProof,
  type RelayControlFrame,
  type RelayErrorCode,
} from '../relay-protocol.ts';
import {
  AddressRateLimiter,
  DEFAULT_DAEMON_CONTROL_HEADROOM_BYTES,
  resolveSocketBackpressureLimit,
  type RelaySocket,
} from './rate-limiter.ts';

export const MAX_PIPE_HANDSHAKE_FRAME_BYTES = 128;
const DEFAULT_CONTROL_FRAMES_PER_SOCKET_PER_MIN = 300;
const DEFAULT_MAX_BAD_CONTROL_FRAMES_PER_SOCKET = 5;
const DEFAULT_MAX_PENDING_DAEMON_CONTROL_FRAMES = 256;
const DEFAULT_MAX_BUFFERED_BYTES_PER_IP = 16 * 1024 * 1024;
const DEFAULT_MAX_PIPE_FORWARD_BYTES_PER_WINDOW = 16 * 1024 * 1024;
const DEFAULT_MAX_PIPE_FORWARD_FRAMES_PER_WINDOW = 4_096;
const MIN_PIPE_FORWARD_FRAME_CHARGE_BYTES = 256;
const DEFAULT_PIPE_FORWARD_WINDOW_MS = 1_000;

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
