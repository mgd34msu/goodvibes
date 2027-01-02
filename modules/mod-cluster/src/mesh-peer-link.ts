import { createHash, randomBytes, randomUUID } from 'node:crypto';
import * as tls from 'node:tls';
import type { ServerWebSocket } from 'bun';
import { NoAnswerError, pinnedHttpRequestAnyAddress, resolveSafeServiceDestination, type DnsLookupFn } from '@goodvibes/sandbox';
import {
  ALLOWED_MESH_HELLO_FRAME_KEYS,
  ASKS_THE_TIME,
  DEFAULT_PRE_AUTH_TIMEOUT_MS,
  DISCONNECTED_KIND,
  DisconnectedThereError,
  MAX_AUTH_FAILURES_PER_CONN,
  MAX_HELLO_REPLIES_PER_CONN,
  MAX_INBOUND_SOCKETS,
  MAX_OUTBOUND_PENDING_QUEUE,
  MAX_PEER_WRITE_BUFFER_BYTES,
  MAX_PRE_AUTH_CHALLENGES_PER_OUTBOUND_CONN,
  MAX_UNAUTHENTICATED_INBOUND_PER_IP,
  MAX_UNAUTHENTICATED_INBOUND_SOCKETS,
  MAX_WAIT_FOR_OPEN_MS,
  MAX_WIRE_FRAME_BYTES,
  OtherProgramError,
  RESERVED_MESH_CONTROL_KINDS,
  type ClusterTransport,
  type InboundAuthDecision,
  type InboundPeerAuthenticator,
  type InboundPeerSocketData,
  type OutboundAuthDecision,
  type OutboundPeerAuthenticator,
  type PeerDisconnectedHandler,
  type WsLikeSocket,
  type WsMeshListenOptions,
  type WsMeshListeningInfo,
  type WsMeshPeerConfig,
  type WsMeshTransportOptions,
} from './mesh-types.ts';
import {
  findUnexpectedOwnProperty,
  isValidTransportPeerId,
  validateMeshNodeId,
} from './mesh-framing.ts';
import { unrefTimer } from '@goodvibes/contracts';
import { elapsedMs } from '@goodvibes/kernel';

const IP_LITERAL_HOST_RE = /^(?:\d{1,3}(?:\.\d{1,3}){3}|\[?[0-9a-fA-F:]+\]?)$/;

function isIpLiteralHost(hostname: string): boolean {
  const bare = hostname.replace(/^\[|\]$/g, '');
  if (bare.includes(':')) return IP_LITERAL_HOST_RE.test(bare);
  return /^\d{1,3}(?:\.\d{1,3}){3}$/.test(bare);
}

function classifyWireControlKind(raw: string): string | null {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown> | null;
    if (
      parsed &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed) &&
      typeof parsed.kind === 'string' &&
      RESERVED_MESH_CONTROL_KINDS.has(parsed.kind) &&
      !Object.prototype.hasOwnProperty.call(parsed, 'encryptedPayload') &&
      !Object.prototype.hasOwnProperty.call(parsed, 'mac')
    ) {
      return parsed.kind;
    }
  } catch {
    // non-JSON
  }
  return null;
}

const MAX_PRE_AUTH_AUTHORITY_NOTICES_PER_OUTBOUND_CONN = 2;
const CONNECTING_ENDED = 'This attempt to connect was ended by a newer one, or by disconnecting.';
/** What a WebSocket reports when the connection broke off instead of being closed. */
const CLOSED_WITHOUT_A_WORD = 1006;
/** With this a GoodVibes closes a connection that is one too many. */
const NO_ROOM = 1013;

/** Whether something answers there, but no GoodVibes that listens for other machines. */
async function isOtherProgram(address: URL, addresses: readonly string[], timeLeftMs: number): Promise<boolean> {
  if (timeLeftMs <= 0) return false;
  try {
    const { status, body } = await pinnedHttpRequestAnyAddress(address, addresses, { signal: AbortSignal.timeout(timeLeftMs) });
    await body?.cancel();
    // A GoodVibes says that it has to be a WebSocket (426), or that it has no room (429, 503). A proxy before one that is off says 502 or 504.
    return status < 500 && status !== 426 && status !== 429;
  } catch (err) {
    return err instanceof NoAnswerError && err.code === 'Malformed_HTTP_Response';
  }
}

interface OutboundPeerSocketState {
  readonly ws: WsLikeSocket;
  readonly peerId: string;
  readonly createdAt: number;
  authenticated: boolean;
  preAuthChallenges: number;
  preAuthAuthorityNotices: number;
  preAuthArmedAt: number | null;
  readonly pendingQueue: string[];
  pendingQueueBytes: number;
  readonly authWaiters: Array<{
    readonly resolve: () => void;
    readonly reject: (err: Error) => void;
  }>;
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
const WS_HANDSHAKE_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_WS_HANDSHAKE_HEADER_BYTES = 16 * 1024;
const MAX_WS_FRAGMENTS = 1024;
const HEADER_INJECTION_RE = /[\r\n\0]/;

function extractWsHeaders(rawHeaders: Bun.WebSocketOptions['headers']): ReadonlyArray<readonly [string, string]> {
  if (!rawHeaders) return [];
  if (rawHeaders instanceof Headers) {
    const out: Array<readonly [string, string]> = [];
    rawHeaders.forEach((value, key) => {
      out.push([key, value]);
    });
    return out;
  }
  if (Array.isArray(rawHeaders)) {
    const out: Array<readonly [string, string]> = [];
    for (const pair of rawHeaders) {
      if (Array.isArray(pair) && pair.length >= 2 && typeof pair[0] === 'string' && typeof pair[1] === 'string') {
        out.push([pair[0], pair[1]]);
      }
    }
    return out;
  }
  const out: Array<readonly [string, string]> = [];
  for (const [k, v] of Object.entries(rawHeaders)) {
    if (typeof v === 'string') out.push([k, v]);
  }
  return out;
}

function encodeMaskedClientFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.byteLength;
  const headerLen = len < 126 ? 2 : len < 65536 ? 4 : 10;
  const out = Buffer.allocUnsafe(headerLen + 4 + len);
  out[0] = 0x80 | (opcode & 0x0f);
  let offset = 2;
  if (len < 126) {
    out[1] = 0x80 | len;
  } else if (len < 65536) {
    out[1] = 0x80 | 126;
    out.writeUInt16BE(len, 2);
    offset = 4;
  } else {
    out[1] = 0x80 | 127;
    out.writeBigUInt64BE(BigInt(len), 2);
    offset = 10;
  }
  const mask = randomBytes(4);
  mask.copy(out, offset);
  offset += 4;
  for (let i = 0; i < len; i += 1) {
    out[offset + i] = payload[i]! ^ mask[i & 3]!;
  }
  return out;
}

/**
 * RFC 6455 WebSocket client over `node:tls` for DNS-pinned / IP-literal `wss://` dials.
 * Bun 1.3.14's native `new WebSocket('wss://<ip>/...', { tls: { serverName } })` ignores
 * `tls.serverName` and skips TLS certificate hostname/SAN verification on IP-literal URLs.
 * This client always sends TLS SNI (`servername` for DNS hostnames) and enforces strict
 * RFC 6125 certificate verification via `tls.checkServerIdentity(expectedHostname, cert)`.
 */
export class PinnedTlsWebSocket implements WsLikeSocket {
  private _readyState = 0;
  private readonly listeners = new Map<string, Set<(ev: { readonly data?: unknown }) => void>>();
  private readonly socket: tls.TLSSocket;
  private readonly expectedAccept: string;
  private handshakeComplete = false;
  private closedEmitted = false;
  private readonly rxQueue: Buffer[] = [];
  private rxQueueHead = 0;
  private rxHeadOffset = 0;
  private rxTotalBytes = 0;
  private handshakeScanState = 0;
  private handshakeScannedBytes = 0;
  private fragChunks: Buffer[] | null = null;
  private fragBytes = 0;
  private fragCount = 0;

  constructor(parsedUrl: URL, options?: Bun.WebSocketOptions) {
    const connectHost = parsedUrl.hostname.replace(/^\[|\]$/g, '');
    const port = parsedUrl.port ? Number.parseInt(parsedUrl.port, 10) : 443;
    const rawTls = options?.tls as
      | {
          readonly serverName?: unknown;
          readonly rejectUnauthorized?: unknown;
          readonly ca?: unknown;
        }
      | undefined;
    const requestedServerName =
      rawTls && typeof rawTls.serverName === 'string' && rawTls.serverName.trim().length > 0
        ? rawTls.serverName.trim().replace(/^\[|\]$/g, '')
        : '';
    const expectedHostname = requestedServerName || connectHost;

    const headerEntries = extractWsHeaders(options?.headers);
    let hostHeader = parsedUrl.host;
    const extraHeaders: Array<readonly [string, string]> = [];
    const reservedHeaders = new Set([
      'host',
      'upgrade',
      'connection',
      'sec-websocket-key',
      'sec-websocket-version',
    ]);
    for (const [key, value] of headerEntries) {
      if (HEADER_INJECTION_RE.test(key) || HEADER_INJECTION_RE.test(value)) {
        throw new Error('Invalid WebSocket header value');
      }
      const lower = key.toLowerCase();
      if (lower === 'host') {
        hostHeader = value;
      } else if (!reservedHeaders.has(lower)) {
        extraHeaders.push([key, value]);
      }
    }
    const requestTarget = `${parsedUrl.pathname || '/'}${parsedUrl.search}`;
    if (HEADER_INJECTION_RE.test(hostHeader) || HEADER_INJECTION_RE.test(requestTarget)) {
      throw new Error('Invalid WebSocket request target or Host header');
    }

    const secKey = randomBytes(16).toString('base64');
    this.expectedAccept = createHash('sha1').update(`${secKey}${WS_HANDSHAKE_GUID}`).digest('base64');

    const tlsConnectOptions: tls.ConnectionOptions = {
      host: connectHost,
      port,
      rejectUnauthorized: rawTls?.rejectUnauthorized !== false,
      ...(!isIpLiteralHost(expectedHostname) ? { servername: expectedHostname } : {}),
      checkServerIdentity: (_host: string, cert: tls.PeerCertificate) =>
        tls.checkServerIdentity(expectedHostname, cert),
    };
    if (
      typeof rawTls?.ca === 'string' ||
      Buffer.isBuffer(rawTls?.ca) ||
      Array.isArray(rawTls?.ca)
    ) {
      tlsConnectOptions.ca = rawTls.ca as string | Buffer | Array<string | Buffer>;
    }

    const requestLines = [
      `GET ${requestTarget} HTTP/1.1`,
      `Host: ${hostHeader}`,
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Key: ${secKey}`,
      'Sec-WebSocket-Version: 13',
      ...extraHeaders.map(([k, v]) => `${k}: ${v}`),
      '',
      '',
    ];
    const upgradePayload = requestLines.join('\r\n');

    this.socket = tls.connect(tlsConnectOptions);
    this.socket.once('secureConnect', () => {
      if (this._readyState !== 0) return;
      try {
        this.socket.write(upgradePayload);
      } catch {
        this.failAndClose();
      }
    });
    this.socket.on('data', (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      this.onData(buf);
    });
    this.socket.on('error', () => {
      this.failAndClose();
    });
    this.socket.on('end', () => {
      this.finishClose();
    });
    this.socket.on('close', () => {
      this.finishClose();
    });
  }

  get readyState(): number {
    return this._readyState;
  }

  get bufferedAmount(): number {
    return this.socket.writableLength;
  }

  addEventListener(type: string, listener: (ev: { readonly data?: unknown }) => void): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  send(data: string): void {
    if (this._readyState !== 1) return;
    const payload = Buffer.from(data, 'utf8');
    const frame = encodeMaskedClientFrame(0x1, payload);
    if (this.socket.writableLength + frame.byteLength > MAX_PEER_WRITE_BUFFER_BYTES) {
      this.failAndClose();
      throw new Error(
        `PinnedTlsWebSocket outbound write buffer exceeded ${MAX_PEER_WRITE_BUFFER_BYTES} bytes`,
      );
    }
    try {
      this.socket.write(frame);
    } catch {
      this.failAndClose();
    }
  }

  close(): void {
    if (this._readyState === 3) return;
    if (this._readyState === 1) {
      this._readyState = 2;
      try {
        this.socket.write(encodeMaskedClientFrame(0x8, Buffer.alloc(0)));
      } catch {
        // ignore write error during close
      }
    }
    this.finishClose();
  }

  private emit(type: string, ev: { readonly data?: unknown } = {}): void {
    const set = this.listeners.get(type);
    if (!set) return;
    for (const fn of [...set]) {
      try {
        fn(ev);
      } catch {
        // isolate listener error
      }
    }
  }

  private failAndClose(): void {
    if (!this.closedEmitted) {
      this.emit('error');
    }
    this.finishClose();
  }

  private finishClose(): void {
    this._readyState = 3;
    this.rxQueue.length = 0;
    this.rxQueueHead = 0;
    this.rxHeadOffset = 0;
    this.rxTotalBytes = 0;
    this.handshakeScanState = 0;
    this.handshakeScannedBytes = 0;
    this.fragChunks = null;
    this.fragBytes = 0;
    this.fragCount = 0;
    try {
      this.socket.destroy();
    } catch {
      // ignore
    }
    if (!this.closedEmitted) {
      this.closedEmitted = true;
      this.emit('close');
    }
  }

  private enqueueRx(chunk: Buffer): void {
    if (chunk.byteLength === 0) return;
    this.rxQueue.push(chunk);
    this.rxTotalBytes += chunk.byteLength;
  }

  private compactRxQueue(): void {
    if (this.rxQueueHead >= this.rxQueue.length) {
      this.rxQueue.length = 0;
      this.rxQueueHead = 0;
    } else if (this.rxQueueHead >= 64 && this.rxQueueHead * 2 >= this.rxQueue.length) {
      this.rxQueue.splice(0, this.rxQueueHead);
      this.rxQueueHead = 0;
    }
  }

  private peekRxByte(index: number): number {
    let remaining = index;
    for (let i = this.rxQueueHead; i < this.rxQueue.length; i += 1) {
      const chunk = this.rxQueue[i]!;
      const start = i === this.rxQueueHead ? this.rxHeadOffset : 0;
      const avail = chunk.byteLength - start;
      if (remaining < avail) {
        return chunk[start + remaining]!;
      }
      remaining -= avail;
    }
    return 0;
  }

  private discardRx(count: number): void {
    let remaining = count;
    while (remaining > 0 && this.rxQueueHead < this.rxQueue.length) {
      const head = this.rxQueue[this.rxQueueHead]!;
      const avail = head.byteLength - this.rxHeadOffset;
      if (remaining < avail) {
        this.rxHeadOffset += remaining;
        this.rxTotalBytes -= remaining;
        return;
      }
      remaining -= avail;
      this.rxTotalBytes -= avail;
      this.rxQueueHead += 1;
      this.rxHeadOffset = 0;
    }
    this.compactRxQueue();
  }

  private consumeRx(count: number): Buffer {
    if (count === 0) return Buffer.alloc(0);
    const head = this.rxQueueHead < this.rxQueue.length ? this.rxQueue[this.rxQueueHead] : undefined;
    if (head !== undefined) {
      const avail = head.byteLength - this.rxHeadOffset;
      if (avail >= count) {
        const slice = head.subarray(this.rxHeadOffset, this.rxHeadOffset + count);
        if (avail === count) {
          this.rxQueueHead += 1;
          this.rxHeadOffset = 0;
          this.compactRxQueue();
        } else {
          this.rxHeadOffset += count;
        }
        this.rxTotalBytes -= count;
        return slice;
      }
    }
    const out = Buffer.allocUnsafe(count);
    let written = 0;
    while (written < count && this.rxQueueHead < this.rxQueue.length) {
      const chunk = this.rxQueue[this.rxQueueHead]!;
      const avail = chunk.byteLength - this.rxHeadOffset;
      const take = Math.min(avail, count - written);
      chunk.copy(out, written, this.rxHeadOffset, this.rxHeadOffset + take);
      written += take;
      this.rxTotalBytes -= take;
      if (take === avail) {
        this.rxQueueHead += 1;
        this.rxHeadOffset = 0;
      } else {
        this.rxHeadOffset += take;
      }
    }
    this.compactRxQueue();
    return out;
  }

  private onData(chunk: Buffer): void {
    if (this._readyState === 3 || chunk.byteLength === 0) return;
    this.enqueueRx(chunk);

    if (!this.handshakeComplete) {
      let headerEnd = -1;
      for (let i = 0; i < chunk.byteLength; i += 1) {
        const b = chunk[i]!;
        this.handshakeScannedBytes += 1;
        if (this.handshakeScanState === 0) {
          this.handshakeScanState = b === 0x0d ? 1 : 0;
        } else if (this.handshakeScanState === 1) {
          this.handshakeScanState = b === 0x0a ? 2 : b === 0x0d ? 1 : 0;
        } else if (this.handshakeScanState === 2) {
          this.handshakeScanState = b === 0x0d ? 3 : 0;
        } else if (this.handshakeScanState === 3) {
          if (b === 0x0a) {
            headerEnd = this.handshakeScannedBytes - 4;
            this.handshakeScanState = 4;
            break;
          }
          this.handshakeScanState = b === 0x0d ? 1 : 0;
        }
        if (this.handshakeScannedBytes > MAX_WS_HANDSHAKE_HEADER_BYTES + 4) {
          this.failAndClose();
          return;
        }
      }
      if (headerEnd === -1) {
        return;
      }
      if (headerEnd > MAX_WS_HANDSHAKE_HEADER_BYTES) {
        this.failAndClose();
        return;
      }
      const rawHead = this.consumeRx(headerEnd).toString('latin1');
      this.discardRx(4);
      const lines = rawHead.split('\r\n');
      const statusLine = lines[0] ?? '';
      if (!/^HTTP\/1\.1\s+101(?:\s|$)/i.test(statusLine)) {
        this.failAndClose();
        return;
      }
      const headers = new Map<string, string>();
      for (let i = 1; i < lines.length; i += 1) {
        const line = lines[i]!;
        const colon = line.indexOf(':');
        if (colon <= 0) continue;
        const name = line.slice(0, colon).trim().toLowerCase();
        const val = line.slice(colon + 1).trim();
        const prev = headers.get(name);
        headers.set(name, prev !== undefined ? `${prev}, ${val}` : val);
      }
      const upgradeVal = (headers.get('upgrade') ?? '').toLowerCase();
      const connectionTokens = (headers.get('connection') ?? '')
        .toLowerCase()
        .split(',')
        .map((t) => t.trim());
      const acceptVal = headers.get('sec-websocket-accept') ?? '';
      if (
        upgradeVal !== 'websocket' ||
        !connectionTokens.includes('upgrade') ||
        acceptVal !== this.expectedAccept
      ) {
        this.failAndClose();
        return;
      }
      this.handshakeComplete = true;
      this._readyState = 1;
      this.emit('open');
      if (this._readyState !== 1) return;
    }

    this.drainFrames();
  }

  private drainFrames(): void {
    while (this._readyState === 1 && this.rxTotalBytes >= 2) {
      const b0 = this.peekRxByte(0);
      const b1 = this.peekRxByte(1);
      const fin = (b0 & 0x80) !== 0;
      const rsv = b0 & 0x70;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      if (rsv !== 0 || masked) {
        this.failAndClose();
        return;
      }
      let payloadLen = b1 & 0x7f;
      let headerLen = 2;
      if (payloadLen === 126) {
        if (this.rxTotalBytes < 4) return;
        payloadLen = (this.peekRxByte(2) << 8) | this.peekRxByte(3);
        headerLen = 4;
      } else if (payloadLen === 127) {
        if (this.rxTotalBytes < 10) return;
        let bigLen = 0n;
        for (let i = 2; i < 10; i += 1) {
          bigLen = (bigLen << 8n) | BigInt(this.peekRxByte(i));
        }
        if (bigLen > BigInt(MAX_WIRE_FRAME_BYTES)) {
          this.failAndClose();
          return;
        }
        payloadLen = Number(bigLen);
        headerLen = 10;
      }
      const isControl = opcode >= 0x8;
      if (isControl && (!fin || payloadLen > 125)) {
        this.failAndClose();
        return;
      }
      if (payloadLen > MAX_WIRE_FRAME_BYTES) {
        this.failAndClose();
        return;
      }
      if (this.rxTotalBytes < headerLen + payloadLen) return;
      this.discardRx(headerLen);
      const payload = this.consumeRx(payloadLen);

      if (opcode === 0x8) {
        // Close
        try {
          this.socket.write(encodeMaskedClientFrame(0x8, Buffer.alloc(0)));
        } catch {
          // ignore
        }
        this.finishClose();
        return;
      }
      if (opcode === 0x9) {
        // Ping -> Pong
        const pong = encodeMaskedClientFrame(0xA, payload);
        if (this.socket.writableLength + pong.byteLength > MAX_PEER_WRITE_BUFFER_BYTES) {
          this.failAndClose();
          return;
        }
        try {
          this.socket.write(pong);
        } catch {
          this.failAndClose();
          return;
        }
        continue;
      }
      if (opcode === 0xA) {
        // Pong
        continue;
      }
      if (opcode === 0x1) {
        if (this.fragChunks !== null) {
          this.failAndClose();
          return;
        }
        if (fin) {
          this.emit('message', { data: payload.toString('utf8') });
        } else {
          this.fragChunks = payload.byteLength > 0 ? [Buffer.from(payload)] : [];
          this.fragBytes = payload.byteLength;
          this.fragCount = 1;
        }
        continue;
      }
      if (opcode === 0x0) {
        if (this.fragChunks === null) {
          this.failAndClose();
          return;
        }
        this.fragCount += 1;
        if (this.fragCount > MAX_WS_FRAGMENTS) {
          this.failAndClose();
          return;
        }
        this.fragBytes += payload.byteLength;
        if (this.fragBytes > MAX_WIRE_FRAME_BYTES) {
          this.failAndClose();
          return;
        }
        if (payload.byteLength > 0) {
          this.fragChunks.push(Buffer.from(payload));
        }
        if (fin) {
          const full =
            this.fragChunks.length === 1
              ? this.fragChunks[0]!
              : Buffer.concat(this.fragChunks, this.fragBytes);
          this.fragChunks = null;
          this.fragBytes = 0;
          this.fragCount = 0;
          this.emit('message', { data: full.toString('utf8') });
        }
        continue;
      }
      // Unsupported opcode (e.g. binary 0x2 or reserved)
      this.failAndClose();
      return;
    }
  }
}

function openBunWebSocket(url: string, options?: Bun.WebSocketOptions): WsLikeSocket {
  try {
    const parsed = new URL(url);
    if (parsed.protocol === 'wss:') {
      const rawTls = options?.tls as { readonly serverName?: unknown } | undefined;
      const hasServerName =
        typeof rawTls?.serverName === 'string' && rawTls.serverName.trim().length > 0;
      if (hasServerName || isIpLiteralHost(parsed.hostname)) {
        return new PinnedTlsWebSocket(parsed, options);
      }
    }
  } catch {
    // Fall through to native WebSocket error handling for invalid URLs
  }
  return Reflect.construct(WebSocket, options ? [url, options] : [url]) as WsLikeSocket;
}

export class WsMeshTransport implements ClusterTransport {
  private readonly outboundSockets = new Map<string, OutboundPeerSocketState>();
  private readonly inboundSockets = new Map<string, ServerWebSocket<InboundPeerSocketData>>();
  private readonly listeners = new Set<(fromPeerId: string, raw: string) => void>();
  private readonly authListeners = new Set<(peerId: string) => void>();
  private readonly disconnectListeners = new Set<PeerDisconnectedHandler>();
  private inboundAuthenticator: InboundPeerAuthenticator | null = null;
  private outboundAuthenticator: OutboundPeerAuthenticator | null = null;
  private canAuthenticateOutboundPeer: ((peerId: string) => boolean) | null = null;
  private server: ReturnType<typeof Bun.serve<InboundPeerSocketData>> | null = null;
  private listeningInfo: WsMeshListeningInfo | null = null;
  private localNodeId: string | null = null;
  private closed = false;
  private droppedOversizedFrames = 0;
  private readonly preAuthTimeoutMs: number;
  private readonly maxUnauthenticatedSockets: number;
  private readonly maxUnauthenticatedPerIp: number;
  private readonly nowFn: () => number;
  private preAuthPruneTimer: ReturnType<typeof setInterval> | null = null;
  private resetEpoch = 0;
  private peerConnectSeq = 0;
  private readonly peerConnectEpochs = new Map<string, number>();

  constructor(
    private readonly wsFactory: (url: string, options?: Bun.WebSocketOptions) => WsLikeSocket = (url, options) =>
      openBunWebSocket(url, options),
    private readonly dnsLookupFn?: DnsLookupFn,
    options?: WsMeshTransportOptions,
  ) {
    const rawTimeout = options?.preAuthTimeoutMs;
    this.preAuthTimeoutMs =
      typeof rawTimeout === 'number' && Number.isFinite(rawTimeout) && rawTimeout >= 1
        ? Math.floor(rawTimeout)
        : DEFAULT_PRE_AUTH_TIMEOUT_MS;
    const rawMaxUnauth = options?.maxUnauthenticatedSockets;
    this.maxUnauthenticatedSockets =
      typeof rawMaxUnauth === 'number' && Number.isFinite(rawMaxUnauth) && rawMaxUnauth >= 1
        ? Math.min(MAX_INBOUND_SOCKETS, Math.floor(rawMaxUnauth))
        : MAX_UNAUTHENTICATED_INBOUND_SOCKETS;
    const rawMaxUnauthPerIp = options?.maxUnauthenticatedPerIp;
    this.maxUnauthenticatedPerIp =
      typeof rawMaxUnauthPerIp === 'number' && Number.isFinite(rawMaxUnauthPerIp) && rawMaxUnauthPerIp >= 1
        ? Math.min(this.maxUnauthenticatedSockets, Math.floor(rawMaxUnauthPerIp))
        : MAX_UNAUTHENTICATED_INBOUND_PER_IP;
    this.nowFn = options?.nowFn ?? elapsedMs;
  }

  setInboundAuthenticator(authenticator: InboundPeerAuthenticator | null): void {
    const prev = this.inboundAuthenticator;
    this.inboundAuthenticator = authenticator;
    if (authenticator !== null && authenticator !== prev) {
      for (const [connId, ws] of [...this.inboundSockets.entries()]) {
        if (ws.data.authenticated) {
          const disconnectedPeerId = ws.data.verifiedPeerId;
          ws.data.authenticated = false;
          ws.data.verifiedPeerId = null;
          this.inboundSockets.delete(connId);
          if (disconnectedPeerId !== null && !this.hasAuthenticatedConnectionForPeer(disconnectedPeerId)) {
            this.notifyPeerDisconnected(disconnectedPeerId);
          }
          try {
            ws.close(1008, 'Re-authentication required');
          } catch {
            // ignore
          }
        }
      }
    }
  }

  setOutboundAuthenticator(authenticator: OutboundPeerAuthenticator | null): void {
    const prev = this.outboundAuthenticator;
    this.outboundAuthenticator = authenticator;
    if (authenticator !== null && authenticator !== prev) {
      for (const [peerId, state] of [...this.outboundSockets.entries()]) {
        if (state.authenticated) {
          state.authenticated = false;
          state.pendingQueue.length = 0;
          state.pendingQueueBytes = 0;
          this.outboundSockets.delete(peerId);
          this.rejectOutboundWaiters(state, new Error('Re-authentication required'));
          if (!this.hasAuthenticatedConnectionForPeer(peerId)) {
            this.notifyPeerDisconnected(peerId);
          }
          try {
            state.ws.close();
          } catch {
            // ignore
          }
        }
      }
    }
  }

  setCanAuthenticateOutboundPeer(checker: ((peerId: string) => boolean) | null): void {
    this.canAuthenticateOutboundPeer = checker;
  }

  onPeerAuthenticated(handler: (peerId: string) => void): () => void {
    if (this.closed) return () => {};
    this.authListeners.add(handler);
    return () => {
      this.authListeners.delete(handler);
    };
  }

  onPeerDisconnected(handler: PeerDisconnectedHandler): () => void {
    if (this.closed) return () => {};
    this.disconnectListeners.add(handler);
    return () => {
      this.disconnectListeners.delete(handler);
    };
  }

  private hasAuthenticatedConnectionForPeer(peerId: string): boolean {
    const out = this.outboundSockets.get(peerId);
    if (out && out.authenticated && out.ws.readyState === 1) {
      return true;
    }
    for (const ws of this.inboundSockets.values()) {
      if (ws.data.authenticated && ws.data.verifiedPeerId === peerId && ws.readyState === 1) {
        return true;
      }
    }
    return false;
  }

  private ensurePreAuthPruneTimer(): void {
    if (this.closed || this.preAuthPruneTimer !== null) return;
    const pruneIntervalMs = Math.max(250, Math.min(5_000, Math.floor(this.preAuthTimeoutMs / 2)));
    this.preAuthPruneTimer = setInterval(() => {
      if (this.closed) return;
      this.pruneStaleUnauthenticatedSockets();
    }, pruneIntervalMs);
    unrefTimer(this.preAuthPruneTimer);
  }

  private armOutboundPreAuthDeadline(peerId: string, state: OutboundPeerSocketState): void {
    if (state.authenticated || this.outboundAuthenticator === null) return;
    if (state.preAuthArmedAt === null && this.canAuthenticateOutboundPeer?.(peerId)) {
      state.preAuthArmedAt = this.nowFn();
      this.ensurePreAuthPruneTimer();
    }
  }

  private notifyPeerDisconnected(peerId: string, isBroken = false): void {
    for (const fn of [...this.disconnectListeners]) {
      try {
        fn(peerId, isBroken);
      } catch {
        // isolate disconnect listener errors
      }
    }
  }

  private rejectOutboundWaiters(state: OutboundPeerSocketState, err: Error): void {
    if (state.authWaiters.length === 0) return;
    const waiters = state.authWaiters.splice(0, state.authWaiters.length);
    for (const waiter of waiters) {
      waiter.reject(err);
    }
  }

  private resolveOutboundWaiters(state: OutboundPeerSocketState): void {
    if (state.authWaiters.length === 0) return;
    const waiters = state.authWaiters.splice(0, state.authWaiters.length);
    for (const waiter of waiters) {
      waiter.resolve();
    }
  }

  private notifyPeerAuthenticated(peerId: string): void {
    for (const fn of [...this.authListeners]) {
      try {
        fn(peerId);
      } catch {
        // isolate auth listener errors
      }
    }
  }

  revokePeerAuth(peerId: string): void {
    this.peerConnectEpochs.delete(peerId);
    let hadAuthedConn = false;
    const out = this.outboundSockets.get(peerId);
    if (out) {
      if (out.authenticated) {
        hadAuthedConn = true;
      }
      out.authenticated = false;
      out.pendingQueue.length = 0;
      out.pendingQueueBytes = 0;
      this.outboundSockets.delete(peerId);
      this.rejectOutboundWaiters(out, new Error(`Cluster mesh peer "${peerId}" was revoked`));
    }
    const inboundToClose: Array<ServerWebSocket<InboundPeerSocketData>> = [];
    for (const [connId, ws] of [...this.inboundSockets.entries()]) {
      if (ws.data.verifiedPeerId === peerId || (!ws.data.authenticated && ws.data.peerId === peerId)) {
        if (ws.data.authenticated && ws.data.verifiedPeerId === peerId) {
          hadAuthedConn = true;
        }
        ws.data.authenticated = false;
        ws.data.verifiedPeerId = null;
        this.inboundSockets.delete(connId);
        inboundToClose.push(ws);
      }
    }
    if (out) {
      try {
        out.ws.close();
      } catch {
        // ignore
      }
    }
    for (const ws of inboundToClose) {
      try {
        ws.close(1008, 'Peer revoked');
      } catch {
        // ignore
      }
    }
    if (hadAuthedConn && !this.hasAuthenticatedConnectionForPeer(peerId)) {
      this.notifyPeerDisconnected(peerId);
    }
  }

  /**
   * Close and clear ALL outbound and inbound peer sockets (resetting inbound auth state)
   * while keeping the listening HTTP/WS server alive for subsequent group creation/join.
   */
  revokeAllPeers(): void {
    this.resetEpoch += 1;
    this.peerConnectEpochs.clear();
    for (const [peerId, state] of [...this.outboundSockets.entries()]) {
      state.authenticated = false;
      state.pendingQueue.length = 0;
      state.pendingQueueBytes = 0;
      this.outboundSockets.delete(peerId);
      this.rejectOutboundWaiters(state, new Error('Cluster group session reset'));
      try {
        state.ws.close();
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

  private countUnauthenticatedInbound(remoteIp?: string): { readonly total: number; readonly forIp: number } {
    let total = 0;
    let forIp = 0;
    for (const ws of this.inboundSockets.values()) {
      if (ws.data.authenticated) continue;
      total += 1;
      if (remoteIp !== undefined && ws.data.remoteIp === remoteIp) {
        forIp += 1;
      }
    }
    return { total, forIp };
  }

  private evictOldestUnauthenticatedSocket(): boolean {
    let oldestConnId: string | null = null;
    let oldestWs: ServerWebSocket<InboundPeerSocketData> | null = null;
    let oldestAt = Infinity;
    for (const [connId, ws] of this.inboundSockets.entries()) {
      if (ws.data.authenticated) continue;
      if (ws.data.connectedAt < oldestAt) {
        oldestAt = ws.data.connectedAt;
        oldestConnId = connId;
        oldestWs = ws;
      }
    }
    if (oldestConnId === null || oldestWs === null) return false;
    this.inboundSockets.delete(oldestConnId);
    try {
      oldestWs.close(1013, 'Unauthenticated socket evicted');
    } catch {
      // ignore
    }
    return true;
  }

  /**
   * Close (`1008`, `'auth-timeout'`) and remove any unauthenticated inbound or armed outbound sockets
   * that have exceeded `preAuthTimeoutMs` without completing Ed25519 challenge-response authentication.
   */
  pruneStaleUnauthenticatedSockets(now: number = this.nowFn()): number {
    let pruned = 0;
    for (const [connId, ws] of [...this.inboundSockets.entries()]) {
      if (ws.data.authenticated) continue;
      if (
        (ws.readyState !== 0 && ws.readyState !== 1) ||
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
    for (const [peerId, state] of [...this.outboundSockets.entries()]) {
      if (state.authenticated || this.outboundAuthenticator === null) continue;
      if (state.ws.readyState !== 0 && state.ws.readyState !== 1) {
        this.evictOutboundSocket(peerId, state, `Outbound socket closed before auth for cluster mesh peer "${peerId}"`);
        pruned += 1;
        continue;
      }
      if (state.ws.readyState === 0) {
        if (
          now < state.createdAt ||
          now - state.createdAt >= this.preAuthTimeoutMs ||
          (state.preAuthArmedAt !== null &&
            (now < state.preAuthArmedAt || now - state.preAuthArmedAt >= this.preAuthTimeoutMs))
        ) {
          this.evictOutboundSocket(peerId, state, `Pre-auth timeout exceeded for cluster mesh peer "${peerId}"`);
          pruned += 1;
        }
        continue;
      }
      if (state.preAuthArmedAt === null && this.canAuthenticateOutboundPeer?.(peerId)) {
        state.preAuthArmedAt = now;
        this.ensurePreAuthPruneTimer();
      }
      if (
        state.preAuthArmedAt !== null &&
        (now < state.preAuthArmedAt || now - state.preAuthArmedAt >= this.preAuthTimeoutMs)
      ) {
        this.evictOutboundSocket(peerId, state, `Pre-auth timeout exceeded for cluster mesh peer "${peerId}"`);
        pruned += 1;
      }
    }
    return pruned;
  }

  isOutboundPeer(peerId: string): boolean {
    const state = this.outboundSockets.get(peerId);
    return state !== undefined && state.ws.readyState === 1;
  }

  isOutboundPeerAuthenticated(peerId: string): boolean {
    const state = this.outboundSockets.get(peerId);
    return state !== undefined && state.ws.readyState === 1 && state.authenticated;
  }

  rechallengeUnauthenticatedPeers(): void {
    if (this.closed) return;
    for (const [connId, ws] of [...this.inboundSockets.entries()]) {
      if (!ws.data.authenticated && ws.readyState === 1) {
        this.safeSendInbound(connId, ws, JSON.stringify({ kind: 'mesh.challenge', challenge: ws.data.challenge }));
      }
    }
    for (const [peerId, state] of [...this.outboundSockets.entries()]) {
      if (!state.authenticated && state.ws.readyState === 1) {
        this.armOutboundPreAuthDeadline(peerId, state);
      }
    }
  }

  sendHandshakeFrame(peerId: string, rawFrame: string): void {
    if (this.closed) return;
    if (Buffer.byteLength(rawFrame, 'utf8') > MAX_WIRE_FRAME_BYTES) {
      this.droppedOversizedFrames += 1;
      return;
    }
    const state = this.outboundSockets.get(peerId);
    if (state) {
      if (!state.authenticated && this.outboundAuthenticator !== null) {
        if (state.preAuthArmedAt === null) {
          state.preAuthArmedAt = this.nowFn();
          this.ensurePreAuthPruneTimer();
        }
      }
      this.safeSendOutbound(peerId, state, rawFrame);
    }
  }

  private evictOutboundSocket(peerId: string, state: OutboundPeerSocketState, reason: string): void {
    const wasAuthed = state.authenticated;
    state.authenticated = false;
    state.pendingQueue.length = 0;
    state.pendingQueueBytes = 0;
    if (this.outboundSockets.get(peerId) === state) {
      this.outboundSockets.delete(peerId);
      if (wasAuthed && !this.hasAuthenticatedConnectionForPeer(peerId)) {
        this.notifyPeerDisconnected(peerId);
      }
    }
    this.rejectOutboundWaiters(state, new Error(reason));
    try {
      state.ws.close();
    } catch {
      // ignore
    }
  }

  private safeSendOutbound(peerId: string, state: OutboundPeerSocketState, rawEnvelope: string): boolean {
    if (state.ws.readyState !== 1) return false;
    const frameBytes = Buffer.byteLength(rawEnvelope, 'utf8');
    const preBuffered =
      typeof state.ws.bufferedAmount === 'number' && Number.isFinite(state.ws.bufferedAmount)
        ? state.ws.bufferedAmount
        : 0;
    if (preBuffered + frameBytes > MAX_PEER_WRITE_BUFFER_BYTES) {
      this.evictOutboundSocket(
        peerId,
        state,
        `Outbound WebSocket write buffer exceeded ${MAX_PEER_WRITE_BUFFER_BYTES} bytes for cluster mesh peer "${peerId}"`,
      );
      return false;
    }
    try {
      state.ws.send(rawEnvelope);
      const postBuffered =
        typeof state.ws.bufferedAmount === 'number' && Number.isFinite(state.ws.bufferedAmount)
          ? state.ws.bufferedAmount
          : 0;
      if (postBuffered > MAX_PEER_WRITE_BUFFER_BYTES) {
        this.evictOutboundSocket(
          peerId,
          state,
          `Outbound WebSocket write buffer exceeded ${MAX_PEER_WRITE_BUFFER_BYTES} bytes for cluster mesh peer "${peerId}"`,
        );
        return false;
      }
      return true;
    } catch {
      this.evictOutboundSocket(
        peerId,
        state,
        `Outbound WebSocket send failed for cluster mesh peer "${peerId}"`,
      );
      return false;
    }
  }

  private enqueueOutboundPending(state: OutboundPeerSocketState, rawEnvelope: string): void {
    const frameBytes = Buffer.byteLength(rawEnvelope, 'utf8');
    while (
      state.pendingQueue.length >= MAX_OUTBOUND_PENDING_QUEUE ||
      (state.pendingQueue.length > 0 && state.pendingQueueBytes + frameBytes > MAX_PEER_WRITE_BUFFER_BYTES)
    ) {
      const dropped = state.pendingQueue.shift();
      if (dropped !== undefined) {
        state.pendingQueueBytes = Math.max(0, state.pendingQueueBytes - Buffer.byteLength(dropped, 'utf8'));
      }
    }
    if (frameBytes > MAX_PEER_WRITE_BUFFER_BYTES) return;
    state.pendingQueue.push(rawEnvelope);
    state.pendingQueueBytes += frameBytes;
  }

  private flushOutboundPending(peerId: string, state: OutboundPeerSocketState): void {
    if (!state.authenticated || state.ws.readyState !== 1 || state.pendingQueue.length === 0) return;
    const queued = state.pendingQueue.splice(0, state.pendingQueue.length);
    state.pendingQueueBytes = 0;
    for (const frame of queued) {
      if (this.closed || this.outboundSockets.get(peerId) !== state || !state.authenticated) break;
      if (!this.safeSendOutbound(peerId, state, frame)) break;
    }
  }

  private evictInboundSocket(
    connId: string,
    ws: ServerWebSocket<InboundPeerSocketData>,
    closeCode?: number,
    closeReason?: string,
  ): void {
    const disconnectedPeerId = ws.data.authenticated ? ws.data.verifiedPeerId : null;
    ws.data.authenticated = false;
    ws.data.verifiedPeerId = null;
    const wasTracked = this.inboundSockets.get(connId) === ws;
    if (wasTracked) {
      this.inboundSockets.delete(connId);
    }
    if (wasTracked && disconnectedPeerId !== null && !this.hasAuthenticatedConnectionForPeer(disconnectedPeerId)) {
      this.notifyPeerDisconnected(disconnectedPeerId);
    }
    try {
      if (closeCode !== undefined) {
        ws.close(closeCode, closeReason);
      } else {
        ws.close();
      }
    } catch {
      // ignore
    }
  }

  private safeSendInbound(connId: string, ws: ServerWebSocket<InboundPeerSocketData>, rawEnvelope: string): boolean {
    if (ws.readyState !== 1) return false;
    const frameBytes = Buffer.byteLength(rawEnvelope, 'utf8');
    const preBuffered = typeof ws.getBufferedAmount === 'function' ? ws.getBufferedAmount() : 0;
    if (preBuffered + frameBytes > MAX_PEER_WRITE_BUFFER_BYTES) {
      this.evictInboundSocket(connId, ws, 1008, 'Write buffer limit exceeded');
      return false;
    }
    try {
      const sendResult = ws.send(rawEnvelope);
      const postBuffered = typeof ws.getBufferedAmount === 'function' ? ws.getBufferedAmount() : 0;
      if (sendResult === 0 || postBuffered > MAX_PEER_WRITE_BUFFER_BYTES) {
        this.evictInboundSocket(connId, ws, 1008, 'Write buffer limit exceeded');
        return false;
      }
      return true;
    } catch {
      this.evictInboundSocket(connId, ws);
      return false;
    }
  }

  /**
   * Listens for the other machines; port 0 takes any free one. When it already listens elsewhere it moves:
   * `tellMoved` runs before those that are connected at the old place are let go.
   */
  listen(options?: WsMeshListenOptions, tellMoved?: (info: WsMeshListeningInfo) => void): WsMeshListeningInfo {
    if (this.closed) throw new Error('WsMeshTransport is closed');
    const before = this.listeningInfo;
    const wantedPort = options?.port ?? 0;
    if (typeof wantedPort !== 'number' || !Number.isInteger(wantedPort) || wantedPort < 0 || wantedPort > 65535) {
      throw new Error(`Invalid cluster mesh listen port: ${String(wantedPort)}`);
    }
    const host = options?.host?.trim() || before?.host || '127.0.0.1';
    const port = wantedPort || before?.port || 0;
    if (before && before.host === host && before.port === port) return before;
    const validatedLocalNodeId =
      options?.localNodeId !== undefined
        ? validateMeshNodeId(options.localNodeId, 'Cluster mesh localNodeId')
        : null;
    if (validatedLocalNodeId !== null) {
      this.localNodeId = validatedLocalNodeId;
    }
    // The same port can't be taken on another address as long as it is held on this one.
    if (before?.port === port) this.stopListening();
    const former = this.server;
    const formerSockets = [...this.inboundSockets];

    const self = this;
    const server = Bun.serve<InboundPeerSocketData>({
      hostname: host,
      port,
      fetch(req, srv) {
        if (self.closed) {
          return new Response('Service Unavailable', { status: 503 });
        }
        const origin = req.headers.get('origin');
        if (origin !== null && origin.trim().length > 0) {
          return new Response('Forbidden: browser Origin not permitted on cluster mesh', { status: 403 });
        }
        const parsed = new URL(req.url);
        if (parsed.pathname !== '/mesh' && parsed.pathname !== '/') {
          return new Response('Not Found', { status: 404 });
        }
        self.pruneStaleUnauthenticatedSockets();
        const remoteIp = srv.requestIP(req)?.address || 'unknown';
        const unauth = self.countUnauthenticatedInbound(remoteIp);
        if (unauth.forIp >= self.maxUnauthenticatedPerIp) {
          return new Response('Too Many Unauthenticated Connections', { status: 429 });
        }
        if (unauth.total >= self.maxUnauthenticatedSockets) {
          return new Response('Too Many Unauthenticated Connections', { status: 503 });
        }
        if (self.inboundSockets.size >= MAX_INBOUND_SOCKETS) {
          if (!self.evictOldestUnauthenticatedSocket() || self.inboundSockets.size >= MAX_INBOUND_SOCKETS) {
            return new Response('Too Many Connections', { status: 503 });
          }
        }
        const connId = randomUUID();
        const rawRemotePeerId = parsed.searchParams.get('peerId');
        const remotePeerId = isValidTransportPeerId(rawRemotePeerId)
          ? rawRemotePeerId
          : `inbound_${connId.slice(0, 8)}`;
        const challenge = `${ASKS_THE_TIME}${randomBytes(16).toString('base64url')}`;
        const upgraded = srv.upgrade(req, {
          data: {
            connId,
            peerId: remotePeerId,
            remoteIp,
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
        backpressureLimit: MAX_PEER_WRITE_BUFFER_BYTES,
        closeOnBackpressureLimit: true,
        open(ws) {
          self.pruneStaleUnauthenticatedSockets();
          const unauth = self.countUnauthenticatedInbound(ws.data.remoteIp);
          if (
            self.closed ||
            unauth.forIp >= self.maxUnauthenticatedPerIp ||
            unauth.total >= self.maxUnauthenticatedSockets
          ) {
            try {
              ws.close(1013, 'Unauthenticated connection capacity reached or transport closed');
            } catch {
              // ignore
            }
            return;
          }
          if (self.inboundSockets.size >= MAX_INBOUND_SOCKETS) {
            if (!self.evictOldestUnauthenticatedSocket() || self.inboundSockets.size >= MAX_INBOUND_SOCKETS) {
              try {
                ws.close(1013, 'Connection capacity reached or transport closed');
              } catch {
                // ignore
              }
              return;
            }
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
            self.evictInboundSocket(ws.data.connId, ws, 1009, 'Frame exceeds MAX_WIRE_FRAME_BYTES');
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
                let supersededExisting = false;
                for (const [existingConnId, existingWs] of [...self.inboundSockets.entries()]) {
                  if (
                    existingConnId !== ws.data.connId &&
                    existingWs.data.authenticated &&
                    existingWs.data.verifiedPeerId === decision.peerId
                  ) {
                    supersededExisting = true;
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
                if (decision.authAckRaw) {
                  if (!self.safeSendInbound(ws.data.connId, ws, decision.authAckRaw)) {
                    if (supersededExisting && !self.hasAuthenticatedConnectionForPeer(decision.peerId)) {
                      self.notifyPeerDisconnected(decision.peerId);
                    }
                    return;
                  }
                }
                // What was on its way over the connection before this one is lost.
                if (supersededExisting && !self.hasAuthenticatedConnectionForPeer(decision.peerId)) {
                  self.notifyPeerDisconnected(decision.peerId);
                }
                if (self.closed || self.inboundSockets.get(ws.data.connId) !== ws) return;
                ws.data.authenticated = true;
                ws.data.verifiedPeerId = decision.peerId;
                ws.data.authFailures = 0;
                self.notifyPeerAuthenticated(decision.peerId);
                if (
                  self.closed ||
                  self.inboundSockets.get(ws.data.connId) !== ws ||
                  !ws.data.authenticated
                ) {
                  return;
                }
                if (decision.consumed) return;
              } else {
                if (decision.rejectionNoticeRaw) {
                  self.safeSendInbound(ws.data.connId, ws, decision.rejectionNoticeRaw);
                  if (decision.closeAfterNotice) {
                    self.inboundSockets.delete(ws.data.connId);
                    try {
                      ws.close(1008, 'Peer revoked');
                    } catch {
                      // ignore
                    }
                    return;
                  }
                }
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
        close(ws, code) {
          const disconnectedPeerId = ws.data.authenticated ? ws.data.verifiedPeerId : null;
          ws.data.authenticated = false;
          ws.data.verifiedPeerId = null;
          const wasTracked = self.inboundSockets.get(ws.data.connId) === ws;
          if (wasTracked) {
            self.inboundSockets.delete(ws.data.connId);
          }
          if (
            wasTracked &&
            disconnectedPeerId !== null &&
            !self.hasAuthenticatedConnectionForPeer(disconnectedPeerId)
          ) {
            self.notifyPeerDisconnected(disconnectedPeerId, code === CLOSED_WITHOUT_A_WORD);
          }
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
    this.ensurePreAuthPruneTimer();
    if (former) {
      tellMoved?.(this.listeningInfo);
      this.endListener(former, formerSockets);
    }
    return this.listeningInfo;
  }

  /** The machines that connected to this one lose their link; those this one connected to keep it. */
  stopListening(): void {
    const { server } = this;
    if (!server) return;
    this.server = null;
    this.listeningInfo = null;
    this.endListener(server, [...this.inboundSockets]);
  }

  private endListener(server: Pick<ReturnType<typeof Bun.serve>, 'stop'>, sockets: ReadonlyArray<readonly [string, ServerWebSocket<InboundPeerSocketData>]>): void {
    for (const [connId, ws] of sockets) this.evictInboundSocket(connId, ws, 1001, 'No longer listening here');
    void server.stop();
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
    for (const [peerId, state] of this.outboundSockets.entries()) {
      if (state.ws.readyState === 1 && state.authenticated) ids.add(peerId);
    }
    for (const ws of this.inboundSockets.values()) {
      if (ws.readyState === 1 && ws.data.authenticated && ws.data.verifiedPeerId !== null) {
        ids.add(ws.data.verifiedPeerId);
      }
    }
    return [...ids].sort();
  }

  waitingBytes(peerId: string | '*'): number | undefined {
    const waiting: number[] = [];
    for (const [id, state] of this.outboundSockets) {
      if (state.authenticated && (peerId === '*' || id === peerId)) waiting.push(state.ws.bufferedAmount ?? 0);
    }
    for (const ws of this.inboundSockets.values()) {
      const id = ws.data.authenticated ? ws.data.verifiedPeerId : null;
      if (id !== null && (peerId === '*' || id === peerId)) waiting.push(ws.getBufferedAmount());
    }
    return waiting.length > 0 ? Math.max(...waiting) : undefined;
  }

  async connectPeer(
    peer: WsMeshPeerConfig,
    options?: {
      readonly localNodeId?: string | undefined;
      readonly waitForOpenMs?: number | undefined;
      /** When no GoodVibes answers, a second request finds out whether something else does. */
      readonly saysWhatIsThere?: boolean | undefined;
    },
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
    const notAnswered = (): Error =>
      new Error(`No GoodVibes answered at ${parsedUrl.host}. Check the address, and whether that machine is on.`);
    const notTheOne = (): Error =>
      new Error(`What answered at ${parsedUrl.host} did not show that it is the machine you meant.`);
    const notGoodVibes = (): Error =>
      new OtherProgramError(`No GoodVibes listens for other machines at ${parsedUrl.host}, something else answers there. Check the address and the port.`);
    /** A GoodVibes asks who is there at once, unless it has no room for another connection or is just ending. */
    const whyNoProof = ({ preAuthChallenges, preAuthAuthorityNotices }: OutboundPeerSocketState, code?: unknown): Error =>
      (preAuthChallenges + preAuthAuthorityNotices > 0 || code === NO_ROOM || code === CLOSED_WITHOUT_A_WORD ? notTheOne() : notGoodVibes());
    const startResetEpoch = this.resetEpoch;
    const myPeerEpoch = ++this.peerConnectSeq;
    this.peerConnectEpochs.set(peerId, myPeerEpoch);
    let resolvedAddresses: readonly string[];
    try {
      const resolved = await resolveSafeServiceDestination(
        httpLike,
        'the address of the machine',
        this.dnsLookupFn ? { dnsLookupFn: this.dnsLookupFn } : undefined,
      );
      resolvedAddresses = resolved.addresses;
    } catch (err) {
      if (this.peerConnectEpochs.get(peerId) === myPeerEpoch) {
        this.peerConnectEpochs.delete(peerId);
      }
      throw err;
    }
    const checkStillCurrent = (): void => {
      if (this.closed) {
        throw new Error('WsMeshTransport is closed');
      }
      if (this.resetEpoch !== startResetEpoch || this.peerConnectEpochs.get(peerId) !== myPeerEpoch) {
        throw new Error(CONNECTING_ENDED);
      }
    };

    try {
      checkStillCurrent();
      const uniqueAddresses = [...new Set(resolvedAddresses.filter((addr) => addr.trim().length > 0))];
      if (uniqueAddresses.length === 0) {
        throw notAnswered();
      }

      if (effectiveLocalId) {
        parsedUrl.searchParams.set('peerId', effectiveLocalId);
      }

      const originalHostname = parsedUrl.hostname.replace(/^\[|\]$/g, '');
      const originalHostHeader = parsedUrl.host;
      const isLiteral = isIpLiteralHost(originalHostname);
      const dialTargets: readonly { readonly dialUrl: string; readonly wsOptions?: Bun.WebSocketOptions | undefined }[] =
        isLiteral
          ? [{ dialUrl: parsedUrl.toString() }]
          : uniqueAddresses.map((pinnedIp) => {
              const pinnedUrl = new URL(parsedUrl.toString());
              pinnedUrl.hostname = pinnedIp.includes(':') ? `[${pinnedIp}]` : pinnedIp;
              return {
                dialUrl: pinnedUrl.toString(),
                wsOptions: {
                  headers: { host: originalHostHeader },
                  ...(parsedUrl.protocol === 'wss:' ? { tls: { serverName: originalHostname } } : {}),
                },
              };
            });

      const existing = this.outboundSockets.get(peerId);
      if (existing) {
        const wasAuthed = existing.authenticated;
        existing.authenticated = false;
        existing.pendingQueue.length = 0;
        existing.pendingQueueBytes = 0;
        this.outboundSockets.delete(peerId);
        this.rejectOutboundWaiters(
          existing,
          new Error(CONNECTING_ENDED),
        );
        if (wasAuthed && !this.hasAuthenticatedConnectionForPeer(peerId)) {
          this.notifyPeerDisconnected(peerId);
        }
        try {
          existing.ws.close();
        } catch {
          // ignore
        }
      }

      const rawWaitMs = options?.waitForOpenMs;
      const timeoutMs =
        typeof rawWaitMs === 'number' && Number.isFinite(rawWaitMs)
          ? Math.min(MAX_WAIT_FOR_OPEN_MS, Math.max(100, Math.floor(rawWaitMs)))
          : 5_000;
      const deadlineMs = performance.now() + timeoutMs;

      let openWs: WsLikeSocket | null = null;
      let openState: OutboundPeerSocketState | null = null;
      let openCleanup: ((reasonErr?: Error) => void) | null = null;
      let lastDialError: Error | null = null;

      for (let i = 0; i < dialTargets.length; i += 1) {
        checkStillCurrent();
        const target = dialTargets[i]!;
        const remainingAddresses = dialTargets.length - i;
        const remainingBudgetMs = deadlineMs - performance.now();
        if (remainingBudgetMs <= 0) {
          lastDialError = notAnswered();
          break;
        }
        const attemptTimeoutMs =
          remainingAddresses > 1
            ? Math.max(100, Math.floor(remainingBudgetMs / remainingAddresses))
            : Math.max(100, remainingBudgetMs);

        let ws: WsLikeSocket;
        try {
          ws = this.wsFactory(target.dialUrl, target.wsOptions);
        } catch {
          lastDialError = notAnswered();
          continue;
        }
        if (ws.readyState === 2 || ws.readyState === 3) {
          try {
            ws.close();
          } catch {
            // ignore
          }
          lastDialError = notAnswered();
          continue;
        }

        const state: OutboundPeerSocketState = {
          ws,
          peerId,
          createdAt: this.nowFn(),
          authenticated: this.outboundAuthenticator === null,
          preAuthChallenges: 0,
          preAuthAuthorityNotices: 0,
          preAuthArmedAt: null,
          pendingQueue: [],
          pendingQueueBytes: 0,
          authWaiters: [],
        };
        const cleanupFailedSocket = (reasonErr?: Error): void => {
          const wasAuthed = state.authenticated;
          state.authenticated = false;
          state.pendingQueue.length = 0;
          state.pendingQueueBytes = 0;
          const wasActive = this.outboundSockets.get(peerId) === state;
          if (wasActive) {
            this.outboundSockets.delete(peerId);
          }
          if (reasonErr) {
            this.rejectOutboundWaiters(state, reasonErr);
          }
          if (wasActive && wasAuthed && !this.hasAuthenticatedConnectionForPeer(peerId)) {
            this.notifyPeerDisconnected(peerId);
          }
          try {
            ws.close();
          } catch {
            // ignore
          }
        };

        ws.addEventListener('message', (ev) => {
          if (this.closed || this.outboundSockets.get(peerId) !== state || typeof ev.data !== 'string') return;
          if (Buffer.byteLength(ev.data, 'utf8') > MAX_WIRE_FRAME_BYTES) {
            this.droppedOversizedFrames += 1;
            return;
          }
          const controlKind = classifyWireControlKind(ev.data);
          if (!state.authenticated && this.outboundAuthenticator !== null) {
            if (controlKind === 'mesh.auth.ok' || controlKind === DISCONNECTED_KIND) {
              let decision: OutboundAuthDecision;
              try {
                decision = this.outboundAuthenticator({ expectedPeerId: peerId, raw: ev.data });
              } catch {
                decision = { authenticated: false, consumed: true };
              }
              if (this.closed || this.outboundSockets.get(peerId) !== state) return;
              if (decision.authenticated && decision.peerId === peerId) {
                state.authenticated = true;
                state.preAuthChallenges = 0;
                state.preAuthAuthorityNotices = 0;
                state.preAuthArmedAt = null;
                if (decision.isTimeMoved) {
                  state.pendingQueue.length = 0;
                  state.pendingQueueBytes = 0;
                }
                this.flushOutboundPending(peerId, state);
                if (this.closed || this.outboundSockets.get(peerId) !== state || !state.authenticated) {
                  return;
                }
                this.resolveOutboundWaiters(state);
                if (this.closed || this.outboundSockets.get(peerId) !== state || !state.authenticated) {
                  return;
                }
                this.notifyPeerAuthenticated(peerId);
                return;
              }
              cleanupFailedSocket(decision.isDisconnectedThere ? new DisconnectedThereError() : notTheOne());
              return;
            }
            // Before server identity auth completes, allow ONLY mesh.challenge (to complete mutual auth)
            // and bounded single-frame Ed25519-signed authority.signed revocation notices (so evicted peers release roles).
            // Chunked authority.signed.chunk transfers are NEVER accepted pre-auth to prevent chunk-slot DoS.
            if (controlKind === 'mesh.challenge') {
              state.preAuthChallenges += 1;
              if (state.preAuthChallenges > MAX_PRE_AUTH_CHALLENGES_PER_OUTBOUND_CONN) {
                cleanupFailedSocket(notTheOne());
                return;
              }
              this.armOutboundPreAuthDeadline(peerId, state);
              if (state.preAuthArmedAt !== null) {
                const now = this.nowFn();
                if (now < state.preAuthArmedAt || now - state.preAuthArmedAt >= this.preAuthTimeoutMs) {
                  cleanupFailedSocket(notTheOne());
                  return;
                }
              }
            } else if (controlKind === 'authority.signed') {
              state.preAuthAuthorityNotices += 1;
              if (state.preAuthAuthorityNotices > MAX_PRE_AUTH_AUTHORITY_NOTICES_PER_OUTBOUND_CONN) {
                cleanupFailedSocket(notTheOne());
                return;
              }
              if (state.preAuthArmedAt === null) {
                state.preAuthArmedAt = this.nowFn();
                this.ensurePreAuthPruneTimer();
              }
              const now = this.nowFn();
              if (now < state.preAuthArmedAt || now - state.preAuthArmedAt >= this.preAuthTimeoutMs) {
                cleanupFailedSocket(notTheOne());
                return;
              }
            } else {
              return;
            }
          } else if (controlKind === 'mesh.auth.ok' || controlKind === DISCONNECTED_KIND) {
            return;
          }
          for (const fn of [...this.listeners]) {
            if (this.closed || this.outboundSockets.get(peerId) !== state) break;
            try {
              fn(peerId, ev.data);
            } catch {
              // isolate individual listener errors
            }
          }
        });
        ws.addEventListener('close', ({ code }) => {
          const wasAuthed = state.authenticated;
          state.authenticated = false;
          state.pendingQueue.length = 0;
          state.pendingQueueBytes = 0;
          const wasActive = this.outboundSockets.get(peerId) === state;
          if (wasActive) this.outboundSockets.delete(peerId);
          this.rejectOutboundWaiters(state, whyNoProof(state, code));
          if (wasActive && wasAuthed && !this.hasAuthenticatedConnectionForPeer(peerId)) {
            this.notifyPeerDisconnected(peerId, code === undefined || code === CLOSED_WITHOUT_A_WORD);
          }
        });
        this.outboundSockets.set(peerId, state);

        // Wait for socket to reach OPEN (readyState === 1) if not already open
        if (ws.readyState !== 1) {
          if (ws.readyState === 2 || ws.readyState === 3) {
            cleanupFailedSocket();
            lastDialError = notAnswered();
            continue;
          }
          try {
            await new Promise<void>((resolvePromise, rejectPromise) => {
              let settled = false;
              const timer = setTimeout(() => {
                if (settled) return;
                settled = true;
                cleanupFailedSocket();
                rejectPromise(notAnswered());
              }, attemptTimeoutMs);
              unrefTimer(timer);

              ws.addEventListener('open', () => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                if (this.closed || this.outboundSockets.get(peerId) !== state) {
                  const reason = this.closed
                    ? 'WsMeshTransport is closed'
                    : CONNECTING_ENDED;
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
                rejectPromise(notAnswered());
              });
              ws.addEventListener('close', () => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                cleanupFailedSocket();
                rejectPromise(notAnswered());
              });
            });
          } catch (err) {
            checkStillCurrent();
            lastDialError = err instanceof Error ? err : new Error(String(err));
            continue;
          }
        }

        openWs = ws;
        openState = state;
        openCleanup = cleanupFailedSocket;
        break;
      }

      if (!openWs || !openState || !openCleanup) {
        if (options?.saysWhatIsThere && await isOtherProgram(new URL(httpLike), uniqueAddresses, deadlineMs - performance.now())) {
          checkStillCurrent();
          throw notGoodVibes();
        }
        throw lastDialError ?? notAnswered();
      }

      const ws = openWs;
      const state = openState;
      const cleanupFailedSocket = openCleanup;

      const assertSocketStillLive = (): void => {
        if (this.closed || this.outboundSockets.get(peerId) !== state || ws.readyState !== 1) {
          const err = !this.closed && ws.readyState !== 1
            ? notTheOne()
            : new Error(this.closed ? 'WsMeshTransport is closed' : CONNECTING_ENDED);
          cleanupFailedSocket(err);
          throw err;
        }
      };
      assertSocketStillLive();

      // When runtime is already in a group and knows `peerId` as an active member,
      // wait for mutual Ed25519 challenge-response (`mesh.auth` -> `mesh.auth.ok`) before resolving!
      if (
        !state.authenticated &&
        this.outboundAuthenticator !== null &&
        this.canAuthenticateOutboundPeer?.(peerId)
      ) {
        assertSocketStillLive();
        const remainingMs = Math.max(100, deadlineMs - performance.now());
        await new Promise<void>((resolveAuth, rejectAuth) => {
          let settled = false;
          const timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            const err = whyNoProof(state);
            cleanupFailedSocket(err);
            rejectAuth(err);
          }, remainingMs);
          unrefTimer(timer);
          state.authWaiters.push({
            resolve: () => {
              if (settled) return;
              settled = true;
              clearTimeout(timer);
              resolveAuth();
            },
            reject: (err) => {
              if (settled) return;
              settled = true;
              clearTimeout(timer);
              rejectAuth(err);
            },
          });
        });
        assertSocketStillLive();
      }
    } finally {
      if (this.peerConnectEpochs.get(peerId) === myPeerEpoch) {
        this.peerConnectEpochs.delete(peerId);
      }
    }
  }

  disconnectPeer(peerId: string): void {
    this.peerConnectEpochs.delete(peerId);
    let hadAuthedConn = false;
    const out = this.outboundSockets.get(peerId);
    if (out) {
      if (out.authenticated) {
        hadAuthedConn = true;
      }
      out.authenticated = false;
      out.pendingQueue.length = 0;
      out.pendingQueueBytes = 0;
      this.outboundSockets.delete(peerId);
      this.rejectOutboundWaiters(
        out,
        new Error(CONNECTING_ENDED),
      );
    }
    const inboundToClose: Array<ServerWebSocket<InboundPeerSocketData>> = [];
    for (const [connId, inc] of [...this.inboundSockets.entries()]) {
      if (inc.data.verifiedPeerId === peerId || (!inc.data.authenticated && inc.data.peerId === peerId)) {
        if (inc.data.authenticated && inc.data.verifiedPeerId === peerId) {
          hadAuthedConn = true;
        }
        inc.data.authenticated = false;
        inc.data.verifiedPeerId = null;
        this.inboundSockets.delete(connId);
        inboundToClose.push(inc);
      }
    }
    if (out) {
      try {
        out.ws.close();
      } catch {
        // ignore
      }
    }
    for (const inc of inboundToClose) {
      try {
        inc.close();
      } catch {
        // ignore
      }
    }
    if (hadAuthedConn && !this.hasAuthenticatedConnectionForPeer(peerId)) {
      this.notifyPeerDisconnected(peerId);
    }
  }

  send(peerId: string | '*', rawEnvelope: string): void {
    if (this.closed) return;
    if (Buffer.byteLength(rawEnvelope, 'utf8') > MAX_WIRE_FRAME_BYTES) {
      this.droppedOversizedFrames += 1;
      return;
    }
    const controlKind = classifyWireControlKind(rawEnvelope);
    const isHandshake = controlKind === 'mesh.auth' || controlKind === 'mesh.hello';

    if (peerId === '*') {
      if (isHandshake) {
        for (const [id, state] of [...this.outboundSockets.entries()]) {
          this.safeSendOutbound(id, state, rawEnvelope);
        }
        return;
      }
      const sentPeers = new Set<string>();
      // 1. Authenticated outbound sockets first
      for (const [id, state] of [...this.outboundSockets.entries()]) {
        if (state.authenticated && this.safeSendOutbound(id, state, rawEnvelope)) {
          sentPeers.add(id);
        }
      }
      // 2. Authenticated inbound sockets (never eclipsed by unauthenticated outbound!)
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
      // 3. Queue for open unauthenticated outbound sockets whose mutual auth is still in progress
      for (const [id, state] of [...this.outboundSockets.entries()]) {
        if (!state.authenticated && !sentPeers.has(id) && state.ws.readyState === 1) {
          this.enqueueOutboundPending(state, rawEnvelope);
        }
      }
      return;
    }

    const out = this.outboundSockets.get(peerId);
    if (isHandshake) {
      if (out) {
        this.safeSendOutbound(peerId, out, rawEnvelope);
      }
      return;
    }
    // 1. Authenticated outbound socket
    if (out && out.authenticated && this.safeSendOutbound(peerId, out, rawEnvelope)) {
      return;
    }
    // 2. Authenticated inbound socket (never eclipsed by an unauthenticated outbound socket!)
    for (const [connId, inc] of [...this.inboundSockets.entries()]) {
      if (inc.data.authenticated && inc.data.verifiedPeerId === peerId) {
        if (this.safeSendInbound(connId, inc, rawEnvelope)) {
          return;
        }
      }
    }
    // 3. Gate pre-auth outbound send until server identity auth completes
    if (out && !out.authenticated && out.ws.readyState === 1) {
      this.enqueueOutboundPending(out, rawEnvelope);
    }
  }

  onMessage(handler: (fromPeerId: string, rawEnvelope: string) => void): () => void {
    if (this.closed) return () => {};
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
    this.outboundAuthenticator = null;
    this.canAuthenticateOutboundPeer = null;
    if (this.preAuthPruneTimer) {
      clearInterval(this.preAuthPruneTimer);
      this.preAuthPruneTimer = null;
    }
    for (const state of this.outboundSockets.values()) {
      state.authenticated = false;
      state.pendingQueue.length = 0;
      state.pendingQueueBytes = 0;
      this.rejectOutboundWaiters(state, new Error('WsMeshTransport is closed'));
      try {
        state.ws.close();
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
    this.disconnectListeners.clear();
  }

  dispose(): void {
    this.close();
  }
}
