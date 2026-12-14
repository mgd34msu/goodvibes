import { randomUUID } from 'node:crypto';
import { base64UrlDecode, base64UrlEncode } from './relay-crypto.ts';
import {
  completeRelayHandshake,
  initiateRelayHandshake,
  type ClientHandshakePending,
  type RelaySecureChannel,
} from './relay-handshake.ts';
import {
  DEFAULT_MAX_RELAY_MESSAGE_BYTES,
  RELAY_PROTOCOL_VERSION,
  parseRelayControlFrame,
  type RelayControlFrame,
} from './relay-protocol.ts';
import type { RelaySocket } from './relay-server.ts';

/**
 * Encrypted HTTP/SSE tunnel framing, bounded sequential fragment reassembly,
 * and client-side E2EE tunnel session (`RelayTunnelClient`) lifted from
 * v3 `transport-core/src/relay/tunnel.ts`.
 */

export const RELAY_VIA_HEADER = 'x-goodvibes-via-relay';
export const RELAY_CODE_HEADER = 'x-goodvibes-relay-code';
export const MAX_TUNNEL_FRAGMENTS = 65_536;
export const MAX_CONCURRENT_FRAGMENT_STREAMS = 4;
export const RELAY_FRAME_OVERHEAD_BYTES = 1024;
export const DEFAULT_MAX_TUNNEL_MESSAGE_BYTES = 32 * 1024 * 1024;
export const DEFAULT_TUNNEL_FRAGMENT_CHUNK_BYTES = 256 * 1024;

export function tunnelFrameLimit(maxMessageBytes: number): number {
  return Math.max(2048, maxMessageBytes - RELAY_FRAME_OVERHEAD_BYTES);
}

/**
 * Compute raw fragment chunk size accounting for 4/3 base64url expansion + JSON envelope + AEAD + pipeId overhead.
 */
export function tunnelFragmentRawChunkBytes(maxMessageBytes: number): number {
  const limit = Math.min(DEFAULT_TUNNEL_FRAGMENT_CHUNK_BYTES, tunnelFrameLimit(maxMessageBytes));
  return Math.max(1024, Math.floor(((limit - 256) * 3) / 4));
}

export type RelayTunnelMessage =
  | {
      readonly kind: 'request';
      readonly id: string;
      readonly method: string;
      readonly path: string;
      readonly headers: Readonly<Record<string, string>>;
      readonly bodyBase64?: string | undefined;
    }
  | { readonly kind: 'request-cancel'; readonly id: string }
  | {
      readonly kind: 'response';
      readonly id: string;
      readonly status: number;
      readonly headers: Readonly<Record<string, string>>;
      readonly bodyBase64?: string | undefined;
    }
  | {
      readonly kind: 'stream-open';
      readonly id: string;
      readonly status: number;
      readonly headers: Readonly<Record<string, string>>;
    }
  | { readonly kind: 'stream-data'; readonly id: string; readonly chunkBase64: string }
  | { readonly kind: 'stream-overflow'; readonly id: string; readonly droppedChunks: number }
  | { readonly kind: 'stream-close'; readonly id: string; readonly error?: string | undefined }
  | {
      readonly kind: 'fragment';
      readonly id: string;
      readonly index: number;
      readonly total: number;
      readonly dataBase64: string;
    };

function hasTruthyRelayFlag(raw: string | readonly string[] | undefined): boolean {
  if (raw === undefined) return false;
  const values = Array.isArray(raw) ? raw : [raw];
  for (const entry of values) {
    if (typeof entry !== 'string') continue;
    if (entry.split(',').some((part) => {
      const t = part.trim().toLowerCase();
      return t === '1' || t === 'true';
    })) {
      return true;
    }
  }
  return false;
}

export function isRelayTunneledRequest(
  headers: Headers | Readonly<Record<string, string | readonly string[] | undefined>>,
): boolean {
  if (headers instanceof Headers) {
    return hasTruthyRelayFlag(headers.get(RELAY_VIA_HEADER) ?? undefined);
  }
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === RELAY_VIA_HEADER && hasTruthyRelayFlag(v)) return true;
  }
  return false;
}

export function encodeTunnelMessage(msg: RelayTunnelMessage): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(msg));
}

const DISALLOWED_HEADER_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const HTTP_METHOD_TOKEN_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]{1,32}$/;
const HTTP_HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]{1,256}$/;

function validateTunnelHeaders(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Malformed relay tunnel message: headers must be a plain object');
  }
  const proto = Object.getPrototypeOf(raw) as unknown;
  if (proto !== Object.prototype && proto !== null) {
    throw new Error('Malformed relay tunnel message: headers must be a plain object');
  }
  const out: Record<string, string> = {};
  const seenLower = new Set<string>();
  for (const key of Object.keys(raw)) {
    const lower = key.toLowerCase();
    if (DISALLOWED_HEADER_KEYS.has(key) || DISALLOWED_HEADER_KEYS.has(lower)) {
      throw new Error('Malformed relay tunnel message: disallowed header key');
    }
    if (!HTTP_HEADER_NAME_RE.test(key)) {
      throw new Error('Malformed relay tunnel message: invalid header key');
    }
    if (seenLower.has(lower)) {
      throw new Error('Malformed relay tunnel message: duplicate case-insensitive header key');
    }
    seenLower.add(lower);
    const val = (raw as Record<string, unknown>)[key];
    if (typeof val !== 'string') {
      throw new Error('Malformed relay tunnel message: header values must be strings');
    }
    if (/[\r\n\0]/.test(val)) {
      throw new Error('Malformed relay tunnel message: invalid header value characters');
    }
    out[key] = val;
  }
  return out;
}

export function decodeTunnelMessage(bytes: Uint8Array): RelayTunnelMessage {
  const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Malformed relay tunnel message');
  }
  const rec = parsed as Record<string, unknown>;
  const kind = rec['kind'];
  const id = rec['id'];
  if (typeof kind !== 'string' || typeof id !== 'string' || id.length === 0 || id.length > 256) {
    throw new Error('Malformed relay tunnel message: invalid kind or id');
  }

  switch (kind) {
    case 'request': {
      const method = rec['method'];
      const path = rec['path'];
      const bodyBase64 = rec['bodyBase64'];
      if (typeof method !== 'string' || !HTTP_METHOD_TOKEN_RE.test(method)) {
        throw new Error('Malformed relay tunnel request: invalid method');
      }
      const normalizedMethod = method.toUpperCase();
      if (typeof path !== 'string' || path.length === 0 || path.length > 8192) {
        throw new Error('Malformed relay tunnel request: invalid path');
      }
      if (bodyBase64 !== undefined && typeof bodyBase64 !== 'string') {
        throw new Error('Malformed relay tunnel request: invalid bodyBase64');
      }
      const headers = validateTunnelHeaders(rec['headers']);
      return {
        kind: 'request',
        id,
        method: normalizedMethod,
        path,
        headers,
        ...(bodyBase64 !== undefined ? { bodyBase64 } : {}),
      };
    }
    case 'request-cancel':
      return { kind: 'request-cancel', id };
    case 'response': {
      const status = rec['status'];
      const bodyBase64 = rec['bodyBase64'];
      if (typeof status !== 'number' || !Number.isInteger(status) || status < 100 || status > 599) {
        throw new Error('Malformed relay tunnel response: invalid status');
      }
      if (bodyBase64 !== undefined && typeof bodyBase64 !== 'string') {
        throw new Error('Malformed relay tunnel response: invalid bodyBase64');
      }
      const headers = validateTunnelHeaders(rec['headers']);
      return {
        kind: 'response',
        id,
        status,
        headers,
        ...(bodyBase64 !== undefined ? { bodyBase64 } : {}),
      };
    }
    case 'stream-open': {
      const status = rec['status'];
      if (typeof status !== 'number' || !Number.isInteger(status) || status < 100 || status > 599) {
        throw new Error('Malformed relay tunnel stream-open: invalid status');
      }
      const headers = validateTunnelHeaders(rec['headers']);
      return { kind: 'stream-open', id, status, headers };
    }
    case 'stream-data': {
      const chunkBase64 = rec['chunkBase64'];
      if (typeof chunkBase64 !== 'string') {
        throw new Error('Malformed relay tunnel stream-data: invalid chunkBase64');
      }
      return { kind: 'stream-data', id, chunkBase64 };
    }
    case 'stream-overflow': {
      const droppedChunks = rec['droppedChunks'];
      if (typeof droppedChunks !== 'number' || !Number.isInteger(droppedChunks) || droppedChunks < 0) {
        throw new Error('Malformed relay tunnel stream-overflow: invalid droppedChunks');
      }
      return { kind: 'stream-overflow', id, droppedChunks };
    }
    case 'stream-close': {
      const error = rec['error'];
      if (error !== undefined && typeof error !== 'string') {
        throw new Error('Malformed relay tunnel stream-close: invalid error');
      }
      return {
        kind: 'stream-close',
        id,
        ...(error !== undefined ? { error } : {}),
      };
    }
    case 'fragment': {
      const index = rec['index'];
      const total = rec['total'];
      const dataBase64 = rec['dataBase64'];
      if (typeof total !== 'number' || !Number.isInteger(total) || total < 1 || total > MAX_TUNNEL_FRAGMENTS) {
        throw new Error('Malformed relay tunnel fragment: invalid total');
      }
      if (typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index >= total) {
        throw new Error('Malformed relay tunnel fragment: invalid index');
      }
      if (typeof dataBase64 !== 'string') {
        throw new Error('Malformed relay tunnel fragment: invalid dataBase64');
      }
      return { kind: 'fragment', id, index, total, dataBase64 };
    }
    default:
      throw new Error(`Malformed relay tunnel message: unknown kind "${kind}"`);
  }
}

/**
 * Split a large encoded tunnel message into sequential `fragment` frames when exceeding `chunkBytes`.
 */
export function fragmentTunnelBytes(
  id: string,
  encoded: Uint8Array,
  chunkBytes = DEFAULT_TUNNEL_FRAGMENT_CHUNK_BYTES,
): RelayTunnelMessage[] {
  const step = Math.max(1024, chunkBytes);
  const total = Math.max(1, Math.ceil(encoded.byteLength / step));
  if (total > MAX_TUNNEL_FRAGMENTS) {
    throw new Error(`Tunnel payload requires ${total} fragments (exceeds max ${MAX_TUNNEL_FRAGMENTS})`);
  }
  const out: RelayTunnelMessage[] = [];
  for (let i = 0; i < total; i += 1) {
    const slice = encoded.subarray(i * step, Math.min(encoded.byteLength, (i + 1) * step));
    out.push({
      kind: 'fragment',
      id,
      index: i,
      total,
      dataBase64: base64UrlEncode(slice),
    });
  }
  return out;
}

export type FragmentJoinOutcome =
  | { readonly state: 'pending' }
  | { readonly state: 'complete'; readonly message: RelayTunnelMessage }
  | { readonly state: 'error'; readonly code: 'malformed' | 'too-large'; readonly reason: string };

/**
 * Bounded, strictly sequential in-order fragment joiner (`TunnelFragmentJoiner`).
 * Rejects out-of-order/inconsistent totals (`malformed`), caps cumulative bytes (`too-large`),
 * and clears abandoned partials on `interrupt()`.
 */
export class TunnelFragmentJoiner {
  private readonly inflight = new Map<string, { readonly total: number; nextIndex: number; totalBytes: number; readonly chunks: Uint8Array[] }>();
  private totalBufferedBytes = 0;

  constructor(
    private readonly maxBytes = DEFAULT_MAX_TUNNEL_MESSAGE_BYTES,
    private readonly maxConcurrent = MAX_CONCURRENT_FRAGMENT_STREAMS,
  ) {}

  private deleteInflight(id: string): void {
    const existing = this.inflight.get(id);
    if (existing) {
      this.totalBufferedBytes = Math.max(0, this.totalBufferedBytes - existing.totalBytes);
      this.inflight.delete(id);
    }
  }

  feed(msg: RelayTunnelMessage): FragmentJoinOutcome {
    if (msg.kind !== 'fragment') {
      return { state: 'complete', message: msg };
    }
    if (!Number.isInteger(msg.total) || msg.total < 1 || msg.total > MAX_TUNNEL_FRAGMENTS) {
      return { state: 'error', code: 'malformed', reason: `Invalid fragment total: ${msg.total}` };
    }
    if (!Number.isInteger(msg.index) || msg.index < 0 || msg.index >= msg.total) {
      return { state: 'error', code: 'malformed', reason: `Invalid fragment index: ${msg.index}/${msg.total}` };
    }

    let bytes: Uint8Array;
    try {
      bytes = base64UrlDecode(msg.dataBase64);
    } catch {
      return { state: 'error', code: 'malformed', reason: 'Invalid base64url in tunnel fragment' };
    }

    let state = this.inflight.get(msg.id);
    if (!state) {
      if (msg.index !== 0) {
        return { state: 'error', code: 'malformed', reason: `Expected fragment 0 for "${msg.id}", got ${msg.index}` };
      }
      if (this.inflight.size >= this.maxConcurrent) {
        return {
          state: 'error',
          code: 'too-large',
          reason: `Concurrent fragmented tunnel messages exceed cap (${this.maxConcurrent})`,
        };
      }
      state = { total: msg.total, nextIndex: 0, totalBytes: 0, chunks: [] };
      this.inflight.set(msg.id, state);
    } else if (state.total !== msg.total || msg.index !== state.nextIndex) {
      this.deleteInflight(msg.id);
      return { state: 'error', code: 'malformed', reason: `Out-of-order or mismatched fragment for "${msg.id}"` };
    }

    if (state.totalBytes + bytes.byteLength > this.maxBytes || this.totalBufferedBytes + bytes.byteLength > this.maxBytes) {
      this.deleteInflight(msg.id);
      return { state: 'error', code: 'too-large', reason: `Reassembled tunnel message exceeds ${this.maxBytes} bytes` };
    }

    state.totalBytes += bytes.byteLength;
    this.totalBufferedBytes += bytes.byteLength;
    state.chunks.push(bytes);
    state.nextIndex += 1;

    if (state.nextIndex < state.total) {
      return { state: 'pending' };
    }

    this.deleteInflight(msg.id);
    const merged = new Uint8Array(state.totalBytes);
    let offset = 0;
    for (const c of state.chunks) {
      merged.set(c, offset);
      offset += c.byteLength;
    }
    try {
      const inner = decodeTunnelMessage(merged);
      if (inner.kind === 'fragment') {
        return { state: 'error', code: 'malformed', reason: 'Nested fragment frames are forbidden' };
      }
      if (typeof inner.id !== 'string' || inner.id !== msg.id) {
        return {
          state: 'error',
          code: 'malformed',
          reason: `Reassembled tunnel message id "${String(inner.id)}" does not match outer fragment id "${msg.id}"`,
        };
      }
      return { state: 'complete', message: inner };
    } catch {
      return { state: 'error', code: 'malformed', reason: 'Reassembled tunnel JSON is invalid' };
    }
  }

  interrupt(id?: string): void {
    if (id) {
      this.deleteInflight(id);
    } else {
      this.inflight.clear();
      this.totalBufferedBytes = 0;
    }
  }

  pendingCount(): number {
    return this.inflight.size;
  }

  bufferedBytes(): number {
    return this.totalBufferedBytes;
  }
}

export interface TunnelClientResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Uint8Array;
  readonly overflowDroppedChunks?: number | undefined;
}

export interface TunnelStreamCallbacks {
  readonly onOpen?: ((status: number, headers: Readonly<Record<string, string>>) => void) | undefined;
  readonly onData?: ((chunk: Uint8Array) => void) | undefined;
  readonly onOverflow?: ((droppedChunks: number) => void) | undefined;
  readonly onClose?: ((error?: string) => void) | undefined;
}

interface PendingClientRequest {
  readonly resolve: (resp: TunnelClientResponse) => void;
  readonly reject: (err: Error) => void;
  readonly stream?: TunnelStreamCallbacks | undefined;
  streamStatus?: number | undefined;
  streamHeaders?: Readonly<Record<string, string>> | undefined;
  readonly streamChunks: Uint8Array[];
  streamBufferedBytes: number;
  overflowDropped: number;
}

/**
 * Client-side Zero-Knowledge E2EE Relay Tunnel session.
 * Performs relay `connect` -> Noise-NK handshake -> encrypted bidirectional HTTP/stream framing
 * with fragmentation, overflow recovery, heartbeat `ping`/`pong`, and clean teardown.
 */
export class RelayTunnelClient {
  private channel: RelaySecureChannel | null = null;
  private pendingHandshake: ClientHandshakePending | null = null;
  private readonly joiner = new TunnelFragmentJoiner();
  private readonly pendingRequests = new Map<string, PendingClientRequest>();
  private readonly pongWaiters = new Map<number, Array<{ readonly resolve: () => void; readonly reject: (err: Error) => void }>>();
  private nextPingSeq = 1;
  private maxMessageBytes = DEFAULT_MAX_RELAY_MESSAGE_BYTES;
  private pipeId: string | null = null;
  private closed = false;
  private recvQueue: Promise<void> = Promise.resolve();
  private sendQueue: Promise<void> = Promise.resolve();
  private connectPromise: Promise<void> | null = null;
  private connectResolve?: (() => void) | undefined;
  private connectReject?: ((err: Error) => void) | undefined;
  private handshakeTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly maxBufferedStreamBytes: number;
  private readonly handshakeTimeoutMs: number;

  constructor(
    private readonly socket: RelaySocket,
    private readonly options: {
      readonly rendezvousId: string;
      readonly daemonStaticPub: Uint8Array;
      readonly relayCode?: string | undefined;
      readonly maxBufferedStreamBytes?: number | undefined;
      readonly handshakeTimeoutMs?: number | undefined;
    },
  ) {
    this.maxBufferedStreamBytes = Math.max(1, options.maxBufferedStreamBytes ?? DEFAULT_MAX_TUNNEL_MESSAGE_BYTES);
    const rawTimeout = options.handshakeTimeoutMs;
    this.handshakeTimeoutMs = (typeof rawTimeout === 'number' && Number.isFinite(rawTimeout) && rawTimeout > 0)
      ? Math.max(1, Math.trunc(rawTimeout))
      : 15_000;
    socket.onText((raw) => {
      if (this.closed) return;
      const frame = parseRelayControlFrame(raw);
      if (!frame) return;
      void this.handleControl(frame).catch((err) => {
        this.failAndClose(err instanceof Error ? err : new Error(String(err)), 1002, 'control-error');
      });
    });
    socket.onBinary((bytes) => {
      if (this.closed) return;
      this.recvQueue = this.recvQueue
        .then(() => this.handleBinary(bytes))
        .catch((err) => {
          this.failAndClose(err instanceof Error ? err : new Error(String(err)), 1002, 'tunnel-error');
        });
    });
    socket.onClose((_code, reason) => {
      this.teardown(new Error(`Relay tunnel closed: ${reason ?? 'disconnected'}`));
    });
  }

  get activePipeId(): string | null {
    return this.pipeId;
  }

  get secureChannel(): RelaySecureChannel | null {
    return this.channel;
  }

  get isConnected(): boolean {
    return !this.closed && this.channel !== null;
  }

  private clearHandshakeTimer(): void {
    if (this.handshakeTimer !== null) {
      clearTimeout(this.handshakeTimer);
      this.handshakeTimer = null;
    }
  }

  connect(): Promise<void> {
    if (this.closed) return Promise.reject(new Error('RelayTunnelClient is closed'));
    if (this.channel) return Promise.resolve();
    if (this.connectPromise) return this.connectPromise;
    const p = new Promise<void>((resolve, reject) => {
      this.connectResolve = resolve;
      this.connectReject = reject;
      this.clearHandshakeTimer();
      const timer = setTimeout(() => {
        if (this.handshakeTimer === timer) this.handshakeTimer = null;
        if (this.closed || this.channel !== null) return;
        this.failAndClose(new Error('Relay tunnel handshake timed out'), 1008, 'handshake-timeout');
      }, this.handshakeTimeoutMs);
      (timer as unknown as { unref?: () => void }).unref?.();
      this.handshakeTimer = timer;
      const frame: RelayControlFrame = {
        type: 'connect',
        version: RELAY_PROTOCOL_VERSION,
        rid: this.options.rendezvousId,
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
    if (this.closed) throw new Error('RelayTunnelClient is closed');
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

  async request(input: {
    readonly id?: string | undefined;
    readonly method: string;
    readonly path: string;
    readonly headers?: Readonly<Record<string, string>> | undefined;
    readonly body?: Uint8Array | undefined;
    readonly stream?: TunnelStreamCallbacks | undefined;
  }): Promise<TunnelClientResponse> {
    if (!this.channel || this.closed) {
      throw new Error('RelayTunnelClient is not connected');
    }
    const id = input.id ?? `req_${randomUUID().slice(0, 12)}`;
    if (this.pendingRequests.has(id)) {
      throw new Error(`Duplicate active tunnel request id "${id}"`);
    }
    const headers: Record<string, string> = { ...(input.headers ?? {}) };
    if (this.options.relayCode && !Object.keys(headers).some((k) => k.toLowerCase() === RELAY_CODE_HEADER)) {
      headers[RELAY_CODE_HEADER] = this.options.relayCode;
    }
    const msg: RelayTunnelMessage = {
      kind: 'request',
      id,
      method: input.method.toUpperCase(),
      path: input.path,
      headers,
      ...(input.body ? { bodyBase64: base64UrlEncode(input.body) } : {}),
    };
    const promise = new Promise<TunnelClientResponse>((resolve, reject) => {
      this.pendingRequests.set(id, {
        resolve,
        reject,
        ...(input.stream ? { stream: input.stream } : {}),
        streamChunks: [],
        streamBufferedBytes: 0,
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
    if (!this.channel || this.closed) return;
    await this.sendTunnelMessage(id, { kind: 'request-cancel', id });
    const pending = this.pendingRequests.get(id);
    if (pending) {
      this.pendingRequests.delete(id);
      const reason = `Tunnel request "${id}" cancelled`;
      try { pending.stream?.onClose?.(reason); } catch { /* observer error */ }
      pending.reject(new Error(reason));
    }
  }

  close(reason = 'client-closed'): void {
    this.failAndClose(new Error(`Relay tunnel closed: ${reason}`), 1000, reason);
  }

  private failAndClose(err: Error, code: number, reason: string): void {
    if (this.closed) return;
    this.teardown(err);
    try {
      this.socket.close(code, reason);
    } catch {
      /* ignore */
    }
  }

  private sendTunnelMessage(id: string, msg: RelayTunnelMessage): Promise<void> {
    const task = this.sendQueue.then(async () => {
      const initialChannel = this.channel;
      if (!initialChannel || initialChannel.closed || this.closed) {
        throw new Error('RelayTunnelClient is closed');
      }
      const encoded = encodeTunnelMessage(msg);
      const limit = Math.min(DEFAULT_TUNNEL_FRAGMENT_CHUNK_BYTES, tunnelFrameLimit(this.maxMessageBytes));
      if (encoded.byteLength > limit) {
        const chunkBytes = tunnelFragmentRawChunkBytes(this.maxMessageBytes);
        const frags = fragmentTunnelBytes(id, encoded, chunkBytes);
        for (const f of frags) {
          const ch = this.channel;
          if (!ch || ch.closed || this.closed) {
            throw new Error('RelayTunnelClient is closed');
          }
          const sealed = await ch.seal(encodeTunnelMessage(f));
          if (this.closed || this.channel !== ch || ch.closed) {
            throw new Error('RelayTunnelClient is closed');
          }
          try {
            this.socket.sendBinary(sealed);
          } catch (err) {
            const e = err instanceof Error ? err : new Error(String(err));
            this.failAndClose(e, 1011, 'send-failed');
            throw e;
          }
        }
        return;
      }
      const sealed = await initialChannel.seal(encoded);
      if (this.closed || this.channel !== initialChannel || initialChannel.closed) {
        throw new Error('RelayTunnelClient is closed');
      }
      try {
        this.socket.sendBinary(sealed);
      } catch (err) {
        const e = err instanceof Error ? err : new Error(String(err));
        this.failAndClose(e, 1011, 'send-failed');
        throw e;
      }
    });
    this.sendQueue = task.catch(() => {});
    return task;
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
      this.pipeId = frame.pipeId;
      if (typeof frame.maxMessageBytes === 'number' && frame.maxMessageBytes >= 4096) {
        this.maxMessageBytes = frame.maxMessageBytes;
      }
      try {
        this.pendingHandshake = await initiateRelayHandshake(
          this.options.rendezvousId,
          this.options.daemonStaticPub,
        );
        if (this.closed) {
          this.pendingHandshake = null;
          return;
        }
        this.socket.sendBinary(this.pendingHandshake.message1);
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
      const pending = this.pendingHandshake;
      this.pendingHandshake = null;
      try {
        const channel = await completeRelayHandshake(pending, bytes);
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

    let msg: RelayTunnelMessage;
    try {
      msg = decodeTunnelMessage(plaintext);
    } catch {
      this.failAndClose(new Error('Malformed decrypted tunnel message'), 1002, 'bad-tunnel-frame');
      return;
    }

    const joined = this.joiner.feed(msg);
    if (joined.state === 'pending') return;
    if (joined.state === 'error') {
      this.failAndClose(new Error(`Tunnel fragment error (${joined.code}): ${joined.reason}`), 1002, joined.code);
      return;
    }

    const inner = joined.message;
    const pending = this.pendingRequests.get(inner.id);
    if (!pending) return;

    if (inner.kind === 'response') {
      this.pendingRequests.delete(inner.id);
      let body: Uint8Array;
      try {
        body = inner.bodyBase64 ? base64UrlDecode(inner.bodyBase64) : new Uint8Array(0);
      } catch {
        pending.reject(new Error('Malformed base64url response body in tunnel frame'));
        return;
      }
      pending.resolve({ status: inner.status, headers: inner.headers, body });
      return;
    }
    if (inner.kind === 'stream-open') {
      pending.streamStatus = inner.status;
      pending.streamHeaders = inner.headers;
      try { pending.stream?.onOpen?.(inner.status, inner.headers); } catch { /* observer error */ }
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
      } else {
        if (pending.streamBufferedBytes + chunk.byteLength > this.maxBufferedStreamBytes) {
          this.pendingRequests.delete(inner.id);
          pending.streamChunks.length = 0;
          pending.streamBufferedBytes = 0;
          void this.sendTunnelMessage(inner.id, { kind: 'request-cancel', id: inner.id }).catch(() => {});
          try { pending.stream?.onClose?.('stream-buffer-limit-exceeded'); } catch { /* observer error */ }
          pending.reject(new Error(`Buffered tunnel stream exceeded ${this.maxBufferedStreamBytes} bytes`));
          return;
        }
        pending.streamChunks.push(chunk);
        pending.streamBufferedBytes += chunk.byteLength;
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

  private teardown(err: Error): void {
    if (this.closed) return;
    this.closed = true;
    this.clearHandshakeTimer();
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
  }
}
