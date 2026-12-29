import { base64UrlDecode, base64UrlEncode } from './base64url.ts';
import {
  normalizeDaemonStaticPub,
  normalizeX25519PublicKey,
  toArrayBuffer,
  type RelayCipherSuite,
  type RelayKeyAgreement,
  type RelayVerificationCode,
} from './crypto.ts';
import {
  RelaySecureChannel,
  completeRawX25519RelayHandshake,
  completeRelayHandshake,
  initiateRawX25519RelayHandshake,
  initiateRelayHandshake,
  type ClientHandshakePending,
  type X25519RawClientHandshakePending,
} from './handshake.ts';
import {
  DEFAULT_MAX_RELAY_MESSAGE_BYTES,
  DEFAULT_MAX_TUNNEL_MESSAGE_BYTES,
  DEFAULT_TUNNEL_FRAGMENT_CHUNK_BYTES,
  HTTP_METHOD_TOKEN_RE,
  MAX_RELAY_HANDSHAKE_FRAME_BYTES,
  MIN_TUNNEL_FRAGMENT_CHARGE_BYTES,
  RELAY_CODE_HEADER,
  RELAY_FRAME_OVERHEAD_BYTES,
  RELAY_IN_PIECES_HEADER,
  RELAY_PAGE_HEADER,
  RELAY_PROTOCOL_VERSION,
  TunnelFragmentJoiner,
  decodeTunnelMessage,
  encodeTunnelMessage,
  fragmentTunnelBytes,
  isNullBodyHttpStatus,
  parseRelayControlFrame,
  relayFrameCharge,
  tunnelFragmentRawChunkBytes,
  tunnelFrameLimit,
  validateTunnelHeaders,
  type RelayControlFrame,
  type RelayTunnelMessage,
} from './protocol.ts';
import { ReadReports, type LargerMessages } from './read-reports.ts';

function unrefTimer(timer: unknown): void {
  if (
    typeof timer === 'object'
    && timer !== null
    && 'unref' in timer
    && typeof timer.unref === 'function'
  ) {
    timer.unref();
  }
}

/**
 * Canonical runtime-neutral client-side Zero-Knowledge E2EE Relay Tunnel session
 * shared across `@goodvibes/client-runtime` (`ClientRelayTunnel`) and
 * `@goodvibes/mod-remote-access` (`RelayTunnelClient`).
 *
 * Uses pure WebCrypto + Fetch API (`Response`, `ReadableStream`, `AbortSignal`)
 * with zero Node-only or Bun-only built-ins.
 */

const textEncoder = new TextEncoder();

function generateTunnelRequestId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `req_${crypto.randomUUID().slice(0, 12)}`;
  }
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  return `req_${base64UrlEncode(bytes)}`;
}

export interface RelayTunnelSocketPort {
  sendText(data: string): void;
  sendBinary(data: Uint8Array): void;
  close(code?: number, reason?: string): void;
  onText(cb: (data: string) => void): void;
  onBinary(cb: (data: Uint8Array) => void): void;
  onClose(cb: (code?: number, reason?: string) => void): void;
  /** Bytes handed over that have not left this device yet. */
  readonly bufferedAmount?: number | undefined;
}

export interface RelayTunnelStreamCallbacks {
  /** `hold` keeps the rest back at the service, or lets it go on. Missing where the service doesn't know that. */
  readonly onOpen?: ((status: number, headers: Readonly<Record<string, string>>, hold?: (isHeld: boolean) => void) => void) | undefined;
  readonly onData?: ((chunk: Uint8Array) => void) | undefined;
  readonly onOverflow?: ((droppedChunks: number) => void) | undefined;
  readonly onClose?: ((error?: string) => void) | undefined;
}

export interface RelayTunnelRequestInput {
  readonly id?: string | undefined;
  readonly method: string;
  readonly path: string;
  readonly headers?: Readonly<Record<string, string>> | undefined;
  readonly body?: Uint8Array | undefined;
  readonly stream?: RelayTunnelStreamCallbacks | undefined;
}

export interface RelayTunnelResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Uint8Array;
  readonly overflowDroppedChunks?: number | undefined;
}

export const DEFAULT_CLIENT_RECV_QUEUE_FRAMES = 256;
export const DEFAULT_CLIENT_RECV_QUEUE_BYTES = DEFAULT_MAX_TUNNEL_MESSAGE_BYTES;
const PRE_CHANNEL_RECV_QUEUE_FRAMES = 8;
const PRE_CHANNEL_RECV_QUEUE_BYTES = 1024;
/** Once so much of an answer waits for the one who reads it, the service keeps the rest back until half of that is read. */
const HOLD_FROM_UNREAD_BYTES = 4 * 1024 * 1024;

export interface RelayTunnelSessionOptions {
  readonly rendezvousId: string;
  readonly daemonStaticPub: Uint8Array | string;
  readonly relayCode?: string | undefined;
  readonly cipherSuite?: RelayCipherSuite | undefined;
  readonly keyAgreement?: RelayKeyAgreement | undefined;
  readonly maxBufferedStreamBytes?: number | undefined;
  readonly maxIncomingMessageBytes?: number | undefined;
  readonly maxRecvQueueFrames?: number | undefined;
  readonly maxRecvQueueBytes?: number | undefined;
  readonly handshakeTimeoutMs?: number | undefined;
  readonly clientLabel?: string | undefined;
  /** The origin of the page this runs in, when it is one. */
  readonly page?: string | undefined;
}

interface PendingTunnelRequest {
  readonly resolve: (resp: RelayTunnelResponse) => void;
  readonly reject: (err: Error) => void;
  readonly stream?: RelayTunnelStreamCallbacks | undefined;
  streamStatus?: number | undefined;
  streamHeaders?: Readonly<Record<string, string>> | undefined;
  /** What has come of an answer that is wanted whole. */
  readonly streamChunks: Uint8Array[];
  overflowDropped: number;
}

type PendingClientHandshake =
  | { readonly mode: 'p256'; readonly pending: ClientHandshakePending }
  | { readonly mode: 'x25519'; readonly pending: X25519RawClientHandshakePending };

function normalizeAndValidateHeadersRecord(
  headersInit?: HeadersInit | Readonly<Record<string, string>>,
): Record<string, string> {
  if (!headersInit) return {};
  const merged = new Map<string, string>();
  const addEntry = (rawKey: string, rawVal: string): void => {
    const key = rawKey.toLowerCase();
    const existing = merged.get(key);
    merged.set(key, existing !== undefined ? `${existing}, ${rawVal}` : rawVal);
  };
  if (headersInit instanceof Headers) {
    headersInit.forEach((v, k) => {
      addEntry(k, v);
    });
  } else if (Array.isArray(headersInit)) {
    for (const pair of headersInit) {
      if (pair.length >= 2 && typeof pair[0] === 'string' && typeof pair[1] === 'string') {
        addEntry(pair[0], pair[1]);
      }
    }
  } else {
    for (const [k, v] of Object.entries(headersInit)) {
      if (typeof v === 'string') addEntry(k, v);
    }
  }
  const candidate = Object.create(null) as Record<string, string>;
  for (const [k, v] of merged.entries()) {
    candidate[k] = v;
  }
  return validateTunnelHeaders(candidate);
}

function createFetchResponse(
  body: BodyInit | null,
  status: number,
  headers: Readonly<Record<string, string>>,
): Response {
  if (!Number.isInteger(status) || status < 200 || status > 599) {
    throw new RangeError(`Unsupported HTTP status code for Fetch Response: ${status}`);
  }
  if (isNullBodyHttpStatus(status)) {
    return new Response(null, { status, headers });
  }
  return new Response(body, { status, headers });
}

/** GoodVibes 4.4.0 and older send an answer in one message of the relay, and say in numbers when it doesn't fit. */
function tooLargeInPlainWords(body: Uint8Array): Uint8Array {
  if (body.byteLength > 1_000 || !/"code":"(?:RELAY_)?RESPONSE_TOO_LARGE"/.test(new TextDecoder().decode(body))) return body;
  return textEncoder.encode(JSON.stringify({
    ok: false,
    code: 'RESPONSE_TOO_LARGE',
    message: 'This is too large to come over a relay from GoodVibes 4.4.0 or older. Update GoodVibes on that computer.',
  }));
}

async function extractBodyBytes(body?: BodyInit | null, signal?: AbortSignal | null): Promise<Uint8Array | undefined> {
  if (signal?.aborted) {
    throw new Error('Relay tunnel fetch aborted');
  }
  if (body === undefined || body === null) return undefined;
  if (typeof body === 'string') return textEncoder.encode(body);
  if (body instanceof Uint8Array) return body;
  if (body instanceof ArrayBuffer) return new Uint8Array(body);
  if (ArrayBuffer.isView(body)) return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
  if (typeof URLSearchParams !== 'undefined' && body instanceof URLSearchParams) {
    return textEncoder.encode(body.toString());
  }
  if (typeof Blob !== 'undefined' && body instanceof Blob) {
    if (Math.ceil((body.size * 4) / 3) > DEFAULT_MAX_TUNNEL_MESSAGE_BYTES) {
      throw new Error(`Relay tunnel request body exceeds maximum tunnel message size (${DEFAULT_MAX_TUNNEL_MESSAGE_BYTES} bytes)`);
    }
    const ab = await new Promise<ArrayBuffer>((resolve, reject) => {
      if (signal?.aborted) {
        reject(new Error('Relay tunnel fetch aborted'));
        return;
      }
      const onAbort = (): void => {
        reject(new Error('Relay tunnel fetch aborted'));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      void body.arrayBuffer().then(
        (buf) => {
          signal?.removeEventListener('abort', onAbort);
          resolve(buf);
        },
        (err) => {
          signal?.removeEventListener('abort', onAbort);
          reject(err instanceof Error ? err : new Error(String(err)));
        },
      );
    });
    return new Uint8Array(ab);
  }
  throw new Error('Unsupported request body type for relay tunnel fetch');
}

function toTunnelPath(input: string | URL): string {
  const raw = input instanceof URL ? input.toString() : input;
  if (raw.startsWith('/')) return raw;
  try {
    const parsed = new URL(raw);
    return `${parsed.pathname || '/'}${parsed.search}`;
  } catch {
    return raw.startsWith('/') ? raw : `/${raw}`;
  }
}

/**
 * Canonical client-side Zero-Knowledge E2EE Relay Tunnel session.
 * Performs `connect` (with optional `keyAgreement` / `cipherSuite` negotiation) ->
 * Noise-NK handshake (P-256 or X25519, AES-256-GCM or ChaCha20-Poly1305) ->
 * encrypted bidirectional HTTP/stream framing with fragmentation, overflow recovery,
 * `fetch()` SSE bridging, heartbeat `ping`/`pong`, and clean teardown.
 */
export class RelayTunnelSession {
  private channel: RelaySecureChannel | null = null;
  private pendingHandshake: PendingClientHandshake | null = null;
  private readonly joiner: TunnelFragmentJoiner;
  private readonly pendingRequests = new Map<string, PendingTunnelRequest>();
  private readonly pongWaiters = new Map<number, Array<{ readonly resolve: () => void; readonly reject: (err: Error) => void }>>();
  private readonly closeListeners = new Set<(error?: Error) => void>();
  private readonly daemonStaticPub: Uint8Array;
  readonly keyAgreement: RelayKeyAgreement;
  readonly cipherSuite: RelayCipherSuite;
  private readonly negotiateKeyAgreement: boolean;
  private readonly negotiateCipherSuite: boolean;
  private readonly maxBufferedStreamBytes: number;
  private readonly maxIncomingMessageBytes: number;
  private readonly maxRecvQueueFrames: number;
  private readonly maxRecvQueueBytes: number;
  private readonly handshakeTimeoutMs: number;
  private readonly clientLabel: string;
  private nextPingSeq = 1;
  private receivedAt = 0;
  private pieces = 0;
  private readonly readReports = new ReadReports((total) => {
    if (!this.closed) void this.sendTunnelMessage('read', { kind: 'read', id: 'read', total }).catch(() => {});
  });
  private maxMessageBytes = DEFAULT_MAX_RELAY_MESSAGE_BYTES;
  private pipeId: string | null = null;
  private closed = false;
  /** Why it was closed. */
  private closedBy: Error | null = null;
  /** Why it takes nothing more, while what came in before is still read. */
  private endingFor: Error | null = null;
  /** The same as the relay, the service or this end names it, such as `daemon-offline`. */
  closedFor: string | undefined;
  private pendingRecvCount = 0;
  private pendingRecvBytes = 0;
  private recvQueue: Promise<void> = Promise.resolve();
  private sendQueue: Promise<void> = Promise.resolve();
  private connectPromise: Promise<void> | null = null;
  private connectResolve?: (() => void) | undefined;
  private connectReject?: ((err: Error) => void) | undefined;
  private handshakeTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly socket: RelayTunnelSocketPort,
    private readonly options: RelayTunnelSessionOptions,
  ) {
    this.clientLabel = options.clientLabel ?? 'RelayTunnelSession';
    this.keyAgreement = options.keyAgreement ?? 'p256';
    this.cipherSuite = options.cipherSuite ?? (this.keyAgreement === 'x25519' ? 'chacha20-poly1305' : 'aes-256-gcm');
    this.negotiateKeyAgreement = options.keyAgreement !== undefined && options.keyAgreement !== 'p256';
    this.negotiateCipherSuite =
      (options.cipherSuite !== undefined && options.cipherSuite !== 'aes-256-gcm')
      || this.keyAgreement !== 'p256';
    this.daemonStaticPub = this.keyAgreement === 'x25519'
      ? normalizeX25519PublicKey(options.daemonStaticPub)
      : normalizeDaemonStaticPub(options.daemonStaticPub);
    this.maxBufferedStreamBytes = Math.max(1, options.maxBufferedStreamBytes ?? DEFAULT_MAX_TUNNEL_MESSAGE_BYTES);
    const rawMaxIncoming = options.maxIncomingMessageBytes;
    this.maxIncomingMessageBytes =
      typeof rawMaxIncoming === 'number' && Number.isFinite(rawMaxIncoming) && rawMaxIncoming >= 1024
        ? Math.min(Math.floor(rawMaxIncoming), DEFAULT_MAX_TUNNEL_MESSAGE_BYTES)
        : DEFAULT_MAX_TUNNEL_MESSAGE_BYTES;
    const rawMaxRecvFrames = options.maxRecvQueueFrames;
    this.maxRecvQueueFrames =
      typeof rawMaxRecvFrames === 'number' && Number.isFinite(rawMaxRecvFrames) && rawMaxRecvFrames >= 1
        ? Math.floor(rawMaxRecvFrames)
        : DEFAULT_CLIENT_RECV_QUEUE_FRAMES;
    const rawMaxRecvBytes = options.maxRecvQueueBytes;
    this.maxRecvQueueBytes =
      typeof rawMaxRecvBytes === 'number' && Number.isFinite(rawMaxRecvBytes) && rawMaxRecvBytes >= 1024
        ? Math.min(Math.floor(rawMaxRecvBytes), DEFAULT_CLIENT_RECV_QUEUE_BYTES)
        : DEFAULT_CLIENT_RECV_QUEUE_BYTES;
    this.joiner = new TunnelFragmentJoiner(this.maxIncomingMessageBytes);
    const rawTimeout = options.handshakeTimeoutMs;
    this.handshakeTimeoutMs = typeof rawTimeout === 'number' && Number.isFinite(rawTimeout) && rawTimeout > 0
      ? Math.max(1, Math.trunc(rawTimeout))
      : 15_000;

    socket.onText((raw) => {
      if (this.closed) return;
      this.receivedAt = Date.now();
      const frame = parseRelayControlFrame(raw);
      if (!frame) return;
      void this.handleControl(frame).catch((err) => {
        this.failAndClose(err instanceof Error ? err : new Error(String(err)), 1002, 'control-error');
      });
    });

    socket.onBinary((bytes) => {
      if (this.closed) return;
      this.receivedAt = Date.now();
      const frameLimit = this.maxIncomingBinaryFrameBytes();
      const frameBytes = bytes.byteLength;
      if (frameBytes > frameLimit) {
        this.failAndClose(
          new Error(`Incoming relay binary frame (${frameBytes} bytes) exceeded limit (${frameLimit} bytes)`),
          1009,
          'message-too-large',
        );
        return;
      }
      const maxQueueFrames = this.channel
        ? this.maxRecvQueueFrames
        : Math.min(PRE_CHANNEL_RECV_QUEUE_FRAMES, this.maxRecvQueueFrames);
      const maxQueueBytes = this.channel
        ? this.maxRecvQueueBytes
        : Math.min(PRE_CHANNEL_RECV_QUEUE_BYTES, this.maxRecvQueueBytes);
      if (
        this.pendingRecvCount + 1 > maxQueueFrames
        || this.pendingRecvBytes + frameBytes > maxQueueBytes
      ) {
        this.failAndClose(
          new Error(`Incoming relay receive queue exceeded limit (${maxQueueFrames} frames / ${maxQueueBytes} bytes)`),
          1009,
          'recv-queue-overflow',
        );
        return;
      }
      this.pendingRecvCount += 1;
      this.pendingRecvBytes += frameBytes;
      this.recvQueue = this.recvQueue
        .then(async () => {
          const isHandshake = this.channel === null;
          await this.handleBinary(bytes);
          if (!isHandshake) this.readReports.count(relayFrameCharge(frameBytes));
        })
        .catch((err) => {
          this.failAndClose(err instanceof Error ? err : new Error(String(err)), 1002, 'tunnel-error');
        })
        .finally(() => {
          this.pendingRecvCount = Math.max(0, this.pendingRecvCount - 1);
          this.pendingRecvBytes = Math.max(0, this.pendingRecvBytes - frameBytes);
        });
    });

    socket.onClose((_code, reason) => {
      const err = new Error(`Relay tunnel closed: ${reason ?? 'disconnected'}`);
      this.endingFor ??= err;
      this.onceRead(() => this.teardown(err, reason));
    });
  }

  /** What came in before is still read, and given to whoever asked for it: the last answer says why the line was closed. */
  private onceRead(end: () => void): void {
    if (this.pendingRecvCount > 0) void this.recvQueue.then(() => setTimeout(end, 0));
    else end();
  }

  /** A line that takes nothing is closed, also when it hasn't said so yet. */
  private endAfterFailedSend(cause: unknown): Error {
    if (this.endingFor) return this.endingFor;
    const err = new Error('Relay tunnel closed: send-failed', { cause });
    this.endingFor = err;
    this.onceRead(() => this.failAndClose(err, 1011, 'send-failed'));
    return err;
  }

  private maxIncomingBinaryFrameBytes(): number {
    if (!this.channel) {
      return MAX_RELAY_HANDSHAKE_FRAME_BYTES;
    }
    const baseLimit = Math.min(DEFAULT_MAX_RELAY_MESSAGE_BYTES, this.maxIncomingMessageBytes);
    return Math.min(Math.max(this.maxMessageBytes, baseLimit), this.maxIncomingMessageBytes) + RELAY_FRAME_OVERHEAD_BYTES;
  }

  get activePipeId(): string | null {
    return this.pipeId;
  }

  get secureChannel(): RelaySecureChannel | null {
    return this.channel;
  }

  get transcriptHash(): Uint8Array | null {
    return this.channel?.transcriptHash ?? null;
  }

  get verificationCode(): RelayVerificationCode | null {
    return this.channel?.verificationCode ?? null;
  }

  get isConnected(): boolean {
    return !this.closed && this.endingFor === null && this.channel !== null;
  }

  /** When the relay last sent anything, a piece of a larger message included. */
  get lastReceivedAt(): number {
    return this.receivedAt;
  }

  get largerMessages(): LargerMessages {
    // An answer that is wanted whole can be a message of several pieces, or come as a stream
    const isHalfHere = ({ stream, streamStatus }: PendingTunnelRequest): boolean => !stream && streamStatus !== undefined;
    return { pieces: this.pieces, isUnfinished: this.joiner.pendingCount() > 0 || [...this.pendingRequests.values()].some(isHalfHere) };
  }

  /** Bytes that have not left this device yet, 0 when the socket does not tell. */
  get bufferedAmount(): number {
    return this.socket.bufferedAmount ?? 0;
  }

  onClose(cb: (error?: Error) => void): () => void {
    this.closeListeners.add(cb);
    return () => {
      this.closeListeners.delete(cb);
    };
  }

  private clearHandshakeTimer(): void {
    if (this.handshakeTimer !== null) {
      clearTimeout(this.handshakeTimer);
      this.handshakeTimer = null;
    }
  }

  connect(signal?: AbortSignal): Promise<void> {
    if (this.closed) return Promise.reject(new Error(`${this.clientLabel} is closed`));
    if (this.channel) return Promise.resolve();
    if (signal?.aborted) return Promise.reject(new Error('Relay tunnel handshake aborted'));
    if (this.connectPromise) return this.connectPromise;

    const p = new Promise<void>((resolve, reject) => {
      const onAbort = (): void => {
        this.failAndClose(new Error('Relay tunnel handshake aborted'), 1000, 'aborted');
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      const cleanupAbort = (): void => {
        signal?.removeEventListener('abort', onAbort);
      };

      this.connectResolve = () => {
        cleanupAbort();
        resolve();
      };
      this.connectReject = (err: Error) => {
        cleanupAbort();
        reject(err);
      };

      this.clearHandshakeTimer();
      const timer = setTimeout(() => {
        if (this.handshakeTimer === timer) this.handshakeTimer = null;
        if (this.closed || this.channel !== null) return;
        this.failAndClose(new Error('Relay tunnel handshake timed out'), 1008, 'handshake-timeout');
      }, this.handshakeTimeoutMs);
      unrefTimer(timer);
      this.handshakeTimer = timer;

      const frame: RelayControlFrame = {
        type: 'connect',
        version: RELAY_PROTOCOL_VERSION,
        rid: this.options.rendezvousId,
        ...(this.negotiateKeyAgreement ? { keyAgreement: this.keyAgreement } : {}),
        ...(this.negotiateCipherSuite ? { cipherSuite: this.cipherSuite } : {}),
      };
      try {
        this.socket.sendText(JSON.stringify(frame));
      } catch (err) {
        this.failAndClose(err instanceof Error ? err : new Error(String(err)), 1011, 'connect-send-failed');
      }
    });

    this.connectPromise = p;
    void p.then(
      () => { if (this.connectPromise === p) this.connectPromise = null; },
      () => { if (this.connectPromise === p) this.connectPromise = null; },
    );
    return p;
  }

  async ping(ts?: number): Promise<number> {
    if (this.closed) throw new Error(`${this.clientLabel} is closed`);
    const wireTs = ts ?? (this.nextPingSeq++);
    await new Promise<void>((resolve, reject) => {
      const entry = { resolve, reject };
      const waiters = this.pongWaiters.get(wireTs) ?? [];
      waiters.push(entry);
      this.pongWaiters.set(wireTs, waiters);
      try {
        this.socket.sendText(JSON.stringify({ type: 'ping', ts: wireTs } satisfies RelayControlFrame));
      } catch (err) {
        const idx = waiters.indexOf(entry);
        if (idx !== -1) waiters.splice(idx, 1);
        if (waiters.length === 0) this.pongWaiters.delete(wireTs);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
    return wireTs;
  }

  async request(input: RelayTunnelRequestInput): Promise<RelayTunnelResponse> {
    if (!this.channel || this.closed) {
      throw new Error(`${this.clientLabel} is not connected`);
    }
    const id = input.id ?? generateTunnelRequestId();
    if (typeof id !== 'string' || id.length === 0 || id.length > 256) {
      throw new Error('Invalid relay tunnel request id');
    }
    if (this.pendingRequests.has(id)) {
      throw new Error(`Duplicate active tunnel request id "${id}"`);
    }
    const method = input.method.toUpperCase();
    if (!HTTP_METHOD_TOKEN_RE.test(method)) {
      throw new Error(`Invalid relay tunnel request method "${input.method}"`);
    }
    if (typeof input.path !== 'string' || input.path.length === 0 || input.path.length > 8192) {
      throw new Error('Invalid relay tunnel request path');
    }
    if (input.body && Math.ceil((input.body.byteLength * 4) / 3) > DEFAULT_MAX_TUNNEL_MESSAGE_BYTES) {
      throw new Error(`Relay tunnel request body exceeds maximum tunnel message size (${DEFAULT_MAX_TUNNEL_MESSAGE_BYTES} bytes)`);
    }
    const headers = normalizeAndValidateHeadersRecord(input.headers);
    if (this.options.relayCode && !Object.keys(headers).some((k) => k.toLowerCase() === RELAY_CODE_HEADER)) {
      headers[RELAY_CODE_HEADER] = this.options.relayCode;
      validateTunnelHeaders(headers);
    }
    headers[RELAY_IN_PIECES_HEADER] = '1';
    if (this.options.page) headers[RELAY_PAGE_HEADER] = this.options.page;
    const msg: RelayTunnelMessage = {
      kind: 'request',
      id,
      method,
      path: input.path,
      headers,
      ...(input.body ? { bodyBase64: base64UrlEncode(input.body) } : {}),
      readReports: true,
      tellsSoon: true,
    };

    const promise = new Promise<RelayTunnelResponse>((resolve, reject) => {
      this.pendingRequests.set(id, {
        resolve,
        reject,
        ...(input.stream ? { stream: input.stream } : {}),
        streamChunks: [],
        overflowDropped: 0,
      });
    });
    // Prevent unhandled rejection if teardown() settles `promise` before sendTunnelMessage() rejects.
    promise.catch(() => {});

    try {
      await this.sendTunnelMessage(id, msg);
    } catch (err) {
      this.pendingRequests.delete(id);
      throw err;
    }
    return promise;
  }

  async cancelRequest(id: string): Promise<void> {
    if (!this.channel || this.closed) {
      const pending = this.pendingRequests.get(id);
      if (pending) {
        this.pendingRequests.delete(id);
        const reason = `Tunnel request "${id}" cancelled`;
        try { pending.stream?.onClose?.(reason); } catch { /* observer error */ }
        pending.reject(new Error(reason));
      }
      return;
    }
    try {
      await this.sendTunnelMessage(id, { kind: 'request-cancel', id });
    } finally {
      const pending = this.pendingRequests.get(id);
      if (pending) {
        this.pendingRequests.delete(id);
        const reason = `Tunnel request "${id}" cancelled`;
        try { pending.stream?.onClose?.(reason); } catch { /* observer error */ }
        pending.reject(new Error(reason));
      }
    }
  }

  /**
   * Standards-compliant `fetch()` adapter over the encrypted Noise-NK relay pipe.
   * Automatically bridges SSE (`text/event-stream` / `/api/events`) into a live
   * `ReadableStream<Uint8Array>` with `AbortSignal` -> `request-cancel` propagation.
   */
  async fetch(input: string | URL, init?: RequestInit): Promise<Response> {
    if (!this.channel || this.closed) {
      throw new Error(`${this.clientLabel} is not connected`);
    }
    if (init?.signal?.aborted) {
      throw new Error('Relay tunnel fetch aborted');
    }
    const path = toTunnelPath(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    const headers = normalizeAndValidateHeadersRecord(init?.headers);
    const body = await extractBodyBytes(init?.body, init?.signal);
    if (init?.signal?.aborted) {
      throw new Error('Relay tunnel fetch aborted');
    }
    if (!this.channel || this.closed) {
      throw new Error(`${this.clientLabel} is not connected`);
    }
    const accept = Object.entries(headers).find(([k]) => k.toLowerCase() === 'accept')?.[1] ?? '';
    // What comes from a dev server may be of any size, and go on for as long as that one writes it.
    const wantsStream = accept.toLowerCase().includes('text/event-stream') || path.startsWith('/api/events') || path.startsWith('/api/preview/');
    const reqId = generateTunnelRequestId();

    if (!wantsStream) {
      const onAbort = (): void => {
        void this.cancelRequest(reqId).catch(() => {});
      };
      init?.signal?.addEventListener('abort', onAbort, { once: true });
      try {
        const resp = await this.request({
          id: reqId,
          method,
          path,
          headers,
          ...(body ? { body } : {}),
        });
        return createFetchResponse(
          isNullBodyHttpStatus(resp.status) ? null : toArrayBuffer(resp.body),
          resp.status,
          resp.headers,
        );
      } finally {
        init?.signal?.removeEventListener('abort', onAbort);
      }
    }

    return new Promise<Response>((resolve, reject) => {
      let opened = false;
      let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;
      let streamClosed = false;

      const closeReadable = (err?: Error): void => {
        if (streamClosed) return;
        streamClosed = true;
        if (!streamController) return;
        try {
          if (err) streamController.error(err);
          else streamController.close();
        } catch {
          /* ignore */
        }
      };

      const onAbort = (): void => {
        void this.cancelRequest(reqId).catch(() => {});
        const abortErr = new Error('Relay tunnel stream aborted');
        closeReadable(abortErr);
        if (!opened) {
          opened = true;
          reject(abortErr);
        }
      };
      init?.signal?.addEventListener('abort', onAbort, { once: true });

      const cleanupAbort = (): void => {
        init?.signal?.removeEventListener('abort', onAbort);
      };

      const minStreamChunkCharge = Math.min(
        MIN_TUNNEL_FRAGMENT_CHARGE_BYTES,
        Math.max(1, Math.floor(this.maxBufferedStreamBytes / 16)),
      );
      let hold: ((isHeld: boolean) => void) | undefined;
      let isHeld = false;
      /** What has arrived and waits for the reader. */
      const unreadBytes = (): number => this.maxBufferedStreamBytes - (streamController?.desiredSize ?? this.maxBufferedStreamBytes);
      const holdFrom = Math.min(HOLD_FROM_UNREAD_BYTES, this.maxBufferedStreamBytes / 4);
      const readable = new ReadableStream<Uint8Array>(
        {
          start(controller): void {
            streamController = controller;
          },
          // Called whenever something has been read
          pull: (): void => {
            if (!isHeld || streamClosed || unreadBytes() > holdFrom / 2) return;
            isHeld = false;
            hold?.(false);
          },
          cancel: (): void => {
            cleanupAbort();
            streamClosed = true;
            void this.cancelRequest(reqId).catch(() => {});
          },
        },
        {
          highWaterMark: this.maxBufferedStreamBytes,
          size: (chunk): number => Math.max(chunk?.byteLength ?? 0, minStreamChunkCharge),
        },
      );

      if (init?.signal?.aborted) {
        cleanupAbort();
        const abortErr = new Error('Relay tunnel stream aborted');
        closeReadable(abortErr);
        opened = true;
        reject(abortErr);
        return;
      }

      const enqueueOrAbort = (chunk: Uint8Array): void => {
        if (streamClosed || !streamController) return;
        const charge = Math.max(chunk.byteLength, minStreamChunkCharge);
        const desired = streamController.desiredSize;
        if (desired !== null && desired < charge) {
          cleanupAbort();
          const overflowErr = new Error(`Relay tunnel stream buffer exceeded ${this.maxBufferedStreamBytes} bytes`);
          closeReadable(overflowErr);
          void this.cancelRequest(reqId).catch(() => {});
          return;
        }
        try {
          streamController.enqueue(chunk);
        } catch {
          /* ignore */
        }
        if (!hold || isHeld || unreadBytes() < holdFrom) return;
        isHeld = true;
        hold(true);
      };

      let isEventStream = true;
      const reqPromise = this.request({
        id: reqId,
        method,
        path,
        headers,
        ...(body ? { body } : {}),
        stream: {
          onOpen: (status, respHeaders, holdAnswer) => {
            if (opened) return;
            hold = holdAnswer;
            const nullBody = isNullBodyHttpStatus(status);
            let response: Response;
            try {
              response = createFetchResponse(nullBody ? null : readable, status, respHeaders);
            } catch (err) {
              opened = true;
              cleanupAbort();
              const errorObj = err instanceof Error ? err : new Error(String(err));
              closeReadable(errorObj);
              void this.cancelRequest(reqId).catch(() => {});
              reject(errorObj);
              return;
            }
            opened = true;
            const ctKey = Object.keys(respHeaders).find((k) => k.toLowerCase() === 'content-type');
            const ct = ctKey ? respHeaders[ctKey]?.toLowerCase() ?? '' : '';
            isEventStream = ct === '' || ct.includes('text/event-stream');
            if (nullBody) {
              closeReadable();
            }
            resolve(response);
          },
          onData: (chunk) => {
            enqueueOrAbort(chunk);
          },
          onOverflow: (droppedChunks) => {
            if (streamClosed || !streamController) return;
            if (!isEventStream) {
              cleanupAbort();
              const overflowErr = new Error(`Relay tunnel stream overflowed (${droppedChunks} chunks dropped)`);
              closeReadable(overflowErr);
              void this.cancelRequest(reqId).catch(() => {});
              return;
            }
            const gapEvent = `event: gap\ndata: ${JSON.stringify({ expectedSeq: 0, currentSeq: 0, droppedChunks, requiresResync: true })}\n\n`;
            enqueueOrAbort(textEncoder.encode(gapEvent));
          },
          onClose: (error) => {
            cleanupAbort();
            closeReadable(error ? new Error(error) : undefined);
          },
        },
      });

      void reqPromise.then(
        (resp) => {
          cleanupAbort();
          if (!opened) {
            let response: Response;
            try {
              response = createFetchResponse(
                isNullBodyHttpStatus(resp.status) ? null : toArrayBuffer(resp.body),
                resp.status,
                resp.headers,
              );
            } catch (err) {
              opened = true;
              const errorObj = err instanceof Error ? err : new Error(String(err));
              closeReadable(errorObj);
              reject(errorObj);
              return;
            }
            opened = true;
            closeReadable();
            resolve(response);
          } else {
            closeReadable();
          }
        },
        (err) => {
          cleanupAbort();
          const errorObj = err instanceof Error ? err : new Error(String(err));
          closeReadable(errorObj);
          if (!opened) {
            opened = true;
            reject(errorObj);
          }
        },
      );
    });
  }

  close(reason = 'client-closed'): void {
    this.failAndClose(new Error(`Relay tunnel closed: ${reason}`), 1000, reason);
  }

  private failAndClose(err: Error, code: number, reason: string): void {
    if (this.closed) return;
    this.teardown(err, reason);
    try {
      this.socket.close(code, reason);
    } catch {
      /* ignore */
    }
  }

  private sendTunnelMessage(id: string, msg: RelayTunnelMessage): Promise<void> {
    const encoded = encodeTunnelMessage(msg);
    if (encoded.byteLength > DEFAULT_MAX_TUNNEL_MESSAGE_BYTES) {
      return Promise.reject(
        new Error(`Relay tunnel message (${encoded.byteLength} bytes) exceeds maximum tunnel message size (${DEFAULT_MAX_TUNNEL_MESSAGE_BYTES} bytes)`),
      );
    }
    const limit = Math.min(DEFAULT_TUNNEL_FRAGMENT_CHUNK_BYTES, tunnelFrameLimit(this.maxMessageBytes));
    let frags: RelayTunnelMessage[] | undefined;
    if (encoded.byteLength > limit) {
      const chunkBytes = tunnelFragmentRawChunkBytes(this.maxMessageBytes);
      try {
        frags = fragmentTunnelBytes(id, encoded, chunkBytes);
      } catch (err) {
        return Promise.reject(err instanceof Error ? err : new Error(String(err)));
      }
      const totalCharged =
        (frags.length - 1) * Math.max(chunkBytes, MIN_TUNNEL_FRAGMENT_CHARGE_BYTES)
        + Math.max(encoded.byteLength - (frags.length - 1) * chunkBytes, MIN_TUNNEL_FRAGMENT_CHARGE_BYTES);
      if (totalCharged > DEFAULT_MAX_TUNNEL_MESSAGE_BYTES) {
        return Promise.reject(
          new Error(`Relay tunnel fragmented message (${totalCharged} charged bytes) exceeds maximum tunnel message size (${DEFAULT_MAX_TUNNEL_MESSAGE_BYTES} bytes)`),
        );
      }
    }
    const task = this.sendQueue.then(async () => {
      if (!frags) return this.sealAndSend(encoded);
      for (const f of frags) await this.sealAndSend(encodeTunnelMessage(f));
    }).catch((err: unknown) => { throw this.closedBy ?? err; });
    this.sendQueue = task.catch(() => {});
    return task;
  }

  private async sealAndSend(bytes: Uint8Array): Promise<void> {
    const channel = this.channelToSend();
    const sealed = await channel.seal(bytes);
    if (this.channelToSend() !== channel) throw new Error(`${this.clientLabel} is closed`);
    try {
      this.socket.sendBinary(sealed);
    } catch (err) {
      throw this.endAfterFailedSend(err);
    }
  }

  /** The other end counts what is sealed, so nothing goes out after a message that didn't. */
  private channelToSend(): RelaySecureChannel {
    if (this.endingFor) throw this.endingFor;
    if (!this.channel || this.channel.closed || this.closed) throw new Error(`${this.clientLabel} is closed`);
    return this.channel;
  }

  private async handleControl(frame: RelayControlFrame): Promise<void> {
    if (this.closed) return;
    if (frame.type === 'pong') {
      const waiters = this.pongWaiters.get(frame.ts);
      if (waiters && waiters.length > 0) {
        const w = waiters.shift()!;
        if (waiters.length === 0) this.pongWaiters.delete(frame.ts);
        w.resolve();
      }
      return;
    }
    if (frame.type === 'connected') {
      if (this.pipeId !== null || this.pendingHandshake !== null || this.channel !== null) {
        this.failAndClose(new Error('Unexpected duplicate relay connected frame'), 1002, 'unexpected-connected');
        return;
      }
      if (frame.rid !== this.options.rendezvousId) {
        this.failAndClose(
          new Error(`Relay connected frame rid mismatch: expected "${this.options.rendezvousId}", got "${frame.rid}"`),
          1002,
          'rid-mismatch',
        );
        return;
      }
      if (this.negotiateKeyAgreement && frame.keyAgreement === undefined) {
        this.failAndClose(
          new Error(`Relay connected frame omitted requested keyAgreement "${this.keyAgreement}"`),
          1002,
          'handshake-suite-mismatch',
        );
        return;
      }
      if (frame.keyAgreement !== undefined && frame.keyAgreement !== this.keyAgreement) {
        this.failAndClose(
          new Error(`Relay connected frame keyAgreement mismatch: expected "${this.keyAgreement}", got "${frame.keyAgreement}"`),
          1002,
          'handshake-suite-mismatch',
        );
        return;
      }
      if (this.negotiateCipherSuite && frame.cipherSuite === undefined) {
        this.failAndClose(
          new Error(`Relay connected frame omitted requested cipherSuite "${this.cipherSuite}"`),
          1002,
          'handshake-suite-mismatch',
        );
        return;
      }
      if (frame.cipherSuite !== undefined && frame.cipherSuite !== this.cipherSuite) {
        this.failAndClose(
          new Error(`Relay connected frame cipherSuite mismatch: expected "${this.cipherSuite}", got "${frame.cipherSuite}"`),
          1002,
          'handshake-suite-mismatch',
        );
        return;
      }
      this.pipeId = frame.pipeId;
      if (typeof frame.maxMessageBytes === 'number' && Number.isFinite(frame.maxMessageBytes) && frame.maxMessageBytes >= 4096) {
        this.maxMessageBytes = Math.min(Math.floor(frame.maxMessageBytes), this.maxIncomingMessageBytes);
      }
      try {
        if (this.keyAgreement === 'x25519') {
          const pending = initiateRawX25519RelayHandshake(
            this.options.rendezvousId,
            this.daemonStaticPub,
            this.cipherSuite,
          );
          if (this.closed) {
            pending.ephemeralRawPrivateKey.fill(0);
            return;
          }
          this.pendingHandshake = { mode: 'x25519', pending };
          this.socket.sendBinary(pending.message1);
        } else {
          const pending = await initiateRelayHandshake(
            this.options.rendezvousId,
            this.daemonStaticPub,
            this.cipherSuite,
          );
          if (this.closed) return;
          this.pendingHandshake = { mode: 'p256', pending };
          this.socket.sendBinary(pending.message1);
        }
      } catch (err) {
        this.failAndClose(err instanceof Error ? err : new Error(String(err)), 1002, 'handshake-init-failed');
      }
      return;
    }
    if (frame.type === 'error') {
      this.failAndClose(new Error(`Relay error (${frame.code}): ${frame.message}`), 1000, frame.code);
    }
  }

  private async handleBinary(bytes: Uint8Array): Promise<void> {
    if (this.closed) return;
    if (!this.channel) {
      if (!this.pendingHandshake) return;
      if (bytes.byteLength > MAX_RELAY_HANDSHAKE_FRAME_BYTES) {
        this.failAndClose(
          new Error(`Relay handshake frame (${bytes.byteLength} bytes) exceeded limit (${MAX_RELAY_HANDSHAKE_FRAME_BYTES} bytes)`),
          1009,
          'message-too-large',
        );
        return;
      }
      const pending = this.pendingHandshake;
      this.pendingHandshake = null;
      try {
        const channel = pending.mode === 'x25519'
          ? await completeRawX25519RelayHandshake(pending.pending, bytes)
          : await completeRelayHandshake(pending.pending, bytes);
        if (pending.mode === 'x25519') {
          pending.pending.ephemeralRawPrivateKey.fill(0);
        }
        if (this.closed) {
          channel.close();
          return;
        }
        this.clearHandshakeTimer();
        this.channel = channel;
        const res = this.connectResolve;
        this.connectPromise = null;
        this.connectResolve = undefined;
        this.connectReject = undefined;
        res?.();
      } catch (err) {
        if (pending.mode === 'x25519') {
          pending.pending.ephemeralRawPrivateKey.fill(0);
        }
        this.failAndClose(err instanceof Error ? err : new Error(String(err)), 1002, 'handshake-failed');
      }
      return;
    }

    let plaintext: Uint8Array;
    try {
      plaintext = await this.channel.open(bytes);
    } catch (err) {
      this.failAndClose(err instanceof Error ? err : new Error(String(err)), 1002, 'decrypt-failed');
      return;
    }
    if (this.closed) return;

    if (plaintext.byteLength > this.maxIncomingMessageBytes) {
      this.failAndClose(
        new Error(`Decrypted tunnel message (${plaintext.byteLength} bytes) exceeded limit (${this.maxIncomingMessageBytes} bytes)`),
        1009,
        'message-too-large',
      );
      return;
    }

    let msg: RelayTunnelMessage;
    try {
      msg = decodeTunnelMessage(plaintext, this.maxIncomingMessageBytes);
    } catch {
      this.failAndClose(new Error('Malformed decrypted tunnel message'), 1002, 'bad-tunnel-frame');
      return;
    }
    if (msg.readReports) this.readReports.want();

    if (msg.kind === 'fragment') this.pieces += 1;
    const joined = this.joiner.feed(msg);
    if (joined.state === 'pending') return;
    if (joined.state === 'error') {
      this.failAndClose(new Error(`Tunnel fragment error (${joined.code}): ${joined.reason}`), 1002, joined.code);
      return;
    }

    const inner = joined.message;
    const pending = this.pendingRequests.get(inner.id);
    if (!pending) return;
    if (inner.kind === 'stream-data' && !pending.stream) this.pieces += 1;

    if (inner.kind === 'response') {
      this.pendingRequests.delete(inner.id);
      let body: Uint8Array;
      try {
        body = inner.bodyBase64 ? base64UrlDecode(inner.bodyBase64) : new Uint8Array(0);
      } catch {
        pending.reject(new Error('Malformed base64url response body in tunnel frame'));
        return;
      }
      pending.resolve({ status: inner.status, headers: inner.headers, body: inner.status === 502 ? tooLargeInPlainWords(body) : body });
      return;
    }
    if (inner.kind === 'stream-open') {
      pending.streamStatus = inner.status;
      pending.streamHeaders = inner.headers;
      const { id } = inner;
      const hold = (isHeld: boolean): void => {
        if (this.pendingRequests.get(id) === pending) void this.sendTunnelMessage(id, { kind: 'stream-hold', id, isHeld }).catch(() => {});
      };
      try { pending.stream?.onOpen?.(inner.status, inner.headers, inner.canHold ? hold : undefined); } catch { /* observer error */ }
      return;
    }
    if (inner.kind === 'stream-data') {
      let chunk: Uint8Array;
      try {
        chunk = base64UrlDecode(inner.chunkBase64);
      } catch {
        this.pendingRequests.delete(inner.id);
        const reason = 'Malformed base64url stream chunk in tunnel frame';
        try { pending.stream?.onClose?.(reason); } catch { /* observer error */ }
        pending.reject(new Error(reason));
        return;
      }
      if (pending.stream?.onData) {
        try { pending.stream.onData(chunk); } catch { /* observer error */ }
      } else if (chunk.byteLength > 0) {
        pending.streamChunks.push(chunk);
      }
      return;
    }
    if (inner.kind === 'stream-overflow') {
      pending.overflowDropped += inner.droppedChunks;
      try { pending.stream?.onOverflow?.(inner.droppedChunks); } catch { /* observer error */ }
      return;
    }
    if (inner.kind === 'stream-close') {
      this.pendingRequests.delete(inner.id);
      try { pending.stream?.onClose?.(inner.error); } catch { /* observer error */ }
      if (inner.error) {
        pending.reject(new Error(`Tunnel stream closed with error: ${inner.error}`));
        return;
      }
      let total = 0;
      for (const c of pending.streamChunks) total += c.byteLength;
      const body = new Uint8Array(total);
      let off = 0;
      for (const c of pending.streamChunks) {
        body.set(c, off);
        off += c.byteLength;
      }
      pending.resolve({
        status: pending.streamStatus ?? 200,
        headers: pending.streamHeaders ?? {},
        body,
        ...(pending.overflowDropped > 0 ? { overflowDroppedChunks: pending.overflowDropped } : {}),
      });
    }
  }

  private teardown(err: Error, reason: string | undefined): void {
    if (this.closed) return;
    this.closed = true;
    this.closedBy = err;
    this.closedFor = reason;
    this.pendingRecvCount = 0;
    this.pendingRecvBytes = 0;
    this.clearHandshakeTimer();
    this.readReports.stop();
    if (this.pendingHandshake?.mode === 'x25519') {
      this.pendingHandshake.pending.ephemeralRawPrivateKey.fill(0);
    }
    this.pendingHandshake = null;
    this.joiner.interrupt();
    this.channel?.close();
    this.channel = null;
    const rej = this.connectReject;
    this.connectPromise = null;
    this.connectResolve = undefined;
    this.connectReject = undefined;
    rej?.(err);
    const pendingList = [...this.pendingRequests.values()];
    this.pendingRequests.clear();
    const closeReason = err.message || 'tunnel-closed';
    for (const req of pendingList) {
      try { req.stream?.onClose?.(closeReason); } catch { /* observer error */ }
      req.reject(err);
    }
    const pendingPongs = [...this.pongWaiters.values()];
    this.pongWaiters.clear();
    for (const list of pendingPongs) {
      for (const w of list) w.reject(err);
    }
    for (const cb of [...this.closeListeners]) {
      try { cb(err); } catch { /* observer error */ }
    }
  }
}
