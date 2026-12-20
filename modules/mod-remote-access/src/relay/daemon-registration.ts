import { unrefTimer } from '@goodvibes/contracts';
import { redactLocalText } from '@goodvibes/redaction';
import { base64UrlDecode, base64UrlEncode, type RelayIdentityKeyPair } from '../relay-crypto.ts';
import { respondRelayHandshake, respondX25519RelayHandshake, type RelaySecureChannel } from '../relay-handshake.ts';
import {
  DEFAULT_MAX_RELAY_MESSAGE_BYTES,
  RELAY_PROTOCOL_VERSION,
  decodeDaemonPipeFrame,
  encodeDaemonPipeFrame,
  parseRelayControlFrame,
  signRelayRegisterProof,
  type RelayCipherSuite,
  type RelayControlFrame,
  type RelayKeyAgreement,
} from '../relay-protocol.ts';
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
} from '../relay-tunnel.ts';
import {
  DEFAULT_DAEMON_OUTBOUND_BACKPRESSURE_BYTES,
  type RelaySocket,
} from './rate-limiter.ts';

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
          unrefTimer(pollTimer);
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
    unrefTimer(pipe.idleTimer);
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
        unrefTimer(pipeRuntime.authTimer);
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
