import {
  WS_READY_STATE_CLOSED,
  WS_READY_STATE_CLOSING,
  resolveWebSocketCtor,
} from './mobile-adapter.ts';
import {
  DEFAULT_MAX_RELAY_MESSAGE_BYTES,
  DEFAULT_MAX_TUNNEL_MESSAGE_BYTES,
  DEFAULT_TUNNEL_FRAGMENT_CHUNK_BYTES,
  MAX_CONCURRENT_FRAGMENT_STREAMS,
  MAX_TUNNEL_FRAGMENTS,
  RELAY_CODE_HEADER,
  RELAY_FRAME_OVERHEAD_BYTES,
  RELAY_PAIRING_PREFIX,
  RELAY_PROTOCOL_VERSION,
  RelaySecureChannel,
  RelayTunnelSession,
  base64UrlDecode,
  base64UrlEncode,
  completeRelayHandshake,
  decodeRelayPairingPayloadCore,
  deriveRelayVerificationCode,
  deriveRendezvousId,
  encodeRelayPairingPayloadCore,
  initiateRelayHandshake,
  isLoopbackRelayHost,
  normalizeDaemonStaticPub,
  normalizeX25519PublicKey,
  validateRelayUrlSyntax,
  type ClientHandshakePending,
  type RelayCipherSuite,
  type RelayKeyAgreement,
  type RelayTunnelMessage,
  type RelayTunnelRequestInput,
  type RelayTunnelResponse,
  type RelayTunnelSessionOptions,
  type RelayTunnelSocketPort,
  type RelayTunnelStreamCallbacks,
  type RelayVerificationCode,
} from '@goodvibes/relay-protocol';

/**
 * Browser/Bun/Node WebCrypto-compatible Zero-Knowledge E2EE Relay Tunnel Client.
 *
 * Delegates all Noise-NK (P-256 and X25519), AEAD (`aes-256-gcm` and `chacha20-poly1305`),
 * control frame parsing, pairing codec, bounded tunnel fragment framing, and client tunnel
 * session state machine (`RelayTunnelSession`) directly to `@goodvibes/relay-protocol`
 * with zero Node-only built-ins or upward imports.
 */

export const CLIENT_RELAY_PROTOCOL_VERSION = RELAY_PROTOCOL_VERSION;
export const CLIENT_RELAY_PAIRING_PREFIX = RELAY_PAIRING_PREFIX;
export const CLIENT_RELAY_CODE_HEADER = RELAY_CODE_HEADER;
export const DEFAULT_CLIENT_RELAY_MAX_MESSAGE_BYTES = DEFAULT_MAX_RELAY_MESSAGE_BYTES;
export const DEFAULT_CLIENT_TUNNEL_MAX_BYTES = DEFAULT_MAX_TUNNEL_MESSAGE_BYTES;
export const DEFAULT_CLIENT_TUNNEL_FRAGMENT_CHUNK_BYTES = DEFAULT_TUNNEL_FRAGMENT_CHUNK_BYTES;
export const MAX_CLIENT_TUNNEL_FRAGMENTS = MAX_TUNNEL_FRAGMENTS;
export const MAX_CLIENT_CONCURRENT_FRAGMENT_STREAMS = MAX_CONCURRENT_FRAGMENT_STREAMS;

export {
  base64UrlDecode as relayBase64UrlDecode,
  base64UrlEncode as relayBase64UrlEncode,
  normalizeDaemonStaticPub,
  normalizeX25519PublicKey,
  RelaySecureChannel as ClientRelaySecureChannel,
  type ClientHandshakePending as ClientRelayHandshakePending,
  type RelayCipherSuite,
  type RelayKeyAgreement,
  type RelayTunnelMessage as ClientRelayTunnelMessage,
  type RelayVerificationCode,
};

/**
 * Self-certifying rendezvous identifier matching daemon `deriveRendezvousId`:
 * `rid_<base64url(SHA-256("goodvibes-relay-rid-v1\n" || rawPub)[0..24])>`
 */
export async function deriveClientRendezvousId(rawPublicKey: Uint8Array): Promise<string> {
  return deriveRendezvousId(rawPublicKey);
}

export interface ClientRelaySasCode {
  readonly numericCode: string;
  readonly hexFingerprint: string;
  readonly words: readonly [string, string, string, string];
}

export async function deriveClientRelaySasCode(transcriptHash: Uint8Array): Promise<ClientRelaySasCode> {
  const code = deriveRelayVerificationCode(transcriptHash);
  return {
    numericCode: code.numericCode,
    hexFingerprint: code.hexFingerprint,
    words: code.words,
  };
}

export interface ParsedRelayPairingPayload {
  readonly relayUrl: string;
  readonly rendezvousId: string;
  readonly daemonStaticPub: Uint8Array;
  readonly daemonStaticPubBase64Url: string;
  readonly relayCode: string;
  readonly label?: string | undefined;
}

export function validateClientRelayUrl(
  rawUrl: string,
  options?: { readonly allowInsecureWs?: boolean | undefined },
): URL {
  const parsed = validateRelayUrlSyntax(rawUrl, { allowInsecureWs: true });
  if (parsed.protocol === 'ws:') {
    if (options?.allowInsecureWs || isLoopbackRelayHost(parsed.hostname)) {
      return parsed;
    }
    throw new Error(`Non-loopback relay URL must use wss:// (got ${parsed.protocol})`);
  }
  return parsed;
}

/**
 * Encode a parsed relay pairing payload back into a canonical `gvrelay1.<base64url(JSON)>` string.
 */
export function encodeRelayPairingPayload(pairing: ParsedRelayPairingPayload): string {
  const pubB64 = pairing.daemonStaticPubBase64Url?.trim() || base64UrlEncode(pairing.daemonStaticPub);
  return encodeRelayPairingPayloadCore({
    p: 1,
    u: pairing.relayUrl,
    r: pairing.rendezvousId,
    k: pubB64,
    c: pairing.relayCode,
    ...(pairing.label !== undefined ? { l: pairing.label } : {}),
  });
}

/**
 * Decode and cryptographically verify a `gvrelay1.<base64url(JSON)>` pairing string.
 */
export async function parseRelayPairingPayload(
  encoded: string,
  options?: { readonly allowInsecureWs?: boolean | undefined },
): Promise<ParsedRelayPairingPayload> {
  const decoded = decodeRelayPairingPayloadCore(encoded, {
    validateUrl: (raw) => validateClientRelayUrl(raw, options),
  });
  const parsedUrl = new URL(decoded.u.trim());
  const rawPub = base64UrlDecode(decoded.k);
  return {
    relayUrl: parsedUrl.toString(),
    rendezvousId: decoded.r,
    daemonStaticPub: rawPub,
    daemonStaticPubBase64Url: decoded.k,
    relayCode: decoded.c,
    ...(decoded.l !== undefined ? { label: decoded.l } : {}),
  };
}

export async function initiateClientRelayHandshake(
  rendezvousId: string,
  daemonStaticPub: Uint8Array,
  cipherSuite: RelayCipherSuite = 'aes-256-gcm',
): Promise<ClientHandshakePending> {
  return initiateRelayHandshake(rendezvousId, normalizeDaemonStaticPub(daemonStaticPub), cipherSuite);
}

export async function completeClientRelayHandshake(
  pending: ClientHandshakePending,
  message2: Uint8Array,
): Promise<RelaySecureChannel> {
  return completeRelayHandshake(pending, message2);
}

// ─── Socket Port, WebSocket Adapter & ClientRelayTunnel ──────────────────────

export type ClientRelaySocket = RelayTunnelSocketPort;
export type ClientTunnelStreamCallbacks = RelayTunnelStreamCallbacks;
export type ClientTunnelRequestInput = RelayTunnelRequestInput;
export type ClientTunnelResponse = RelayTunnelResponse;

export interface ClientRelayTunnelOptions {
  readonly rendezvousId: string;
  readonly daemonStaticPub: Uint8Array | string;
  readonly relayCode?: string | undefined;
  readonly cipherSuite?: RelayCipherSuite | undefined;
  readonly keyAgreement?: RelayKeyAgreement | undefined;
  readonly maxBufferedStreamBytes?: number | undefined;
  readonly handshakeTimeoutMs?: number | undefined;
}

export interface ClientRelayDialOptions extends ClientRelayTunnelOptions {
  readonly relayUrl: string;
  readonly allowInsecureWs?: boolean | undefined;
  readonly webSocketImpl?: typeof WebSocket | undefined;
  readonly socketFactory?: ((url: string, signal?: AbortSignal) => Promise<ClientRelaySocket>) | undefined;
}

export interface ClientRelayOptions {
  readonly relayUrl?: string | undefined;
  readonly rendezvousId?: string | undefined;
  readonly daemonStaticPub?: Uint8Array | string | undefined;
  readonly relayCode?: string | undefined;
  readonly cipherSuite?: RelayCipherSuite | undefined;
  readonly keyAgreement?: RelayKeyAgreement | undefined;
  readonly handshakeTimeoutMs?: number | undefined;
  readonly maxBufferedStreamBytes?: number | undefined;
  readonly socketFactory?: ((url: string, signal?: AbortSignal) => Promise<ClientRelaySocket>) | undefined;
  readonly dialer?: RelayTunnelDialer | undefined;
}

export interface RelayTunnelConnection {
  readonly isConnected: boolean;
  /** When the relay last sent anything, a piece of a larger message included. */
  readonly lastReceivedAt?: number | undefined;
  /** Bytes that have not left this device yet. */
  readonly bufferedAmount?: number | undefined;
  readonly activePipeId: string | null;
  readonly transcriptHash: Uint8Array | null;
  readonly verificationCode: RelayVerificationCode | null;
  ping(ts?: number): Promise<number>;
  request(input: ClientTunnelRequestInput): Promise<ClientTunnelResponse>;
  cancelRequest(id: string): Promise<void>;
  fetch(input: string | URL, init?: RequestInit): Promise<Response>;
  close(reason?: string): void;
  onClose(cb: (error?: Error) => void): () => void;
}

export interface RelayTunnelDialer {
  dial(options: ClientRelayDialOptions, signal?: AbortSignal): Promise<RelayTunnelConnection>;
}

export interface WrapWebSocketRelaySocketOptions {
  readonly maxBinaryFrameBytes?: number | undefined;
  readonly maxPendingFrames?: number | undefined;
  readonly maxPendingBytes?: number | undefined;
}

const DEFAULT_WS_RELAY_MAX_BINARY_FRAME_BYTES = DEFAULT_MAX_TUNNEL_MESSAGE_BYTES + RELAY_FRAME_OVERHEAD_BYTES;
const DEFAULT_WS_RELAY_MAX_PENDING_FRAMES = 256;
const DEFAULT_WS_RELAY_MAX_PENDING_BYTES = DEFAULT_MAX_TUNNEL_MESSAGE_BYTES;

/**
 * Wrap an open WebSocket instance into a `ClientRelaySocket`.
 */
export function wrapWebSocketAsRelaySocket(
  ws: WebSocket,
  options?: WrapWebSocketRelaySocketOptions,
): ClientRelaySocket {
  ws.binaryType = 'arraybuffer';
  const maxBinaryFrameBytes =
    typeof options?.maxBinaryFrameBytes === 'number'
    && Number.isFinite(options.maxBinaryFrameBytes)
    && options.maxBinaryFrameBytes >= 128
      ? Math.floor(options.maxBinaryFrameBytes)
      : DEFAULT_WS_RELAY_MAX_BINARY_FRAME_BYTES;
  const maxPendingFrames =
    typeof options?.maxPendingFrames === 'number'
    && Number.isFinite(options.maxPendingFrames)
    && options.maxPendingFrames >= 1
      ? Math.floor(options.maxPendingFrames)
      : DEFAULT_WS_RELAY_MAX_PENDING_FRAMES;
  const maxPendingBytes =
    typeof options?.maxPendingBytes === 'number'
    && Number.isFinite(options.maxPendingBytes)
    && options.maxPendingBytes >= 128
      ? Math.floor(options.maxPendingBytes)
      : DEFAULT_WS_RELAY_MAX_PENDING_BYTES;

  const textListeners = new Set<(data: string) => void>();
  const binaryListeners = new Set<(data: Uint8Array) => void>();
  const closeListeners = new Set<(code?: number, reason?: string) => void>();
  let closedNotified = ws.readyState === WS_READY_STATE_CLOSED;
  let closedCode: number | undefined = closedNotified ? 1006 : undefined;
  let closedReason: string | undefined = closedNotified ? 'websocket-closed' : undefined;
  let pendingQueue: Promise<void> | null = null;
  let pendingCount = 0;
  let pendingBytes = 0;

  const deliverText = (text: string): void => {
    if (closedNotified) return;
    for (const cb of [...textListeners]) cb(text);
  };

  const deliverBinary = (bytes: Uint8Array): void => {
    if (closedNotified) return;
    for (const cb of [...binaryListeners]) cb(bytes);
  };

  const notifyClose = (code?: number, reason?: string): void => {
    if (closedNotified) return;
    closedNotified = true;
    closedCode = code;
    closedReason = reason;
    pendingCount = 0;
    pendingBytes = 0;
    const listeners = [...closeListeners];
    closeListeners.clear();
    for (const cb of listeners) {
      try { cb(code, reason); } catch { /* ignore */ }
    }
  };

  const failSocketLimit = (code: number, reason: string): void => {
    try {
      ws.close(code, reason);
    } catch {
      /* ignore */
    }
    notifyClose(code, reason);
  };

  const enqueueAsync = (byteSize: number, work: () => Promise<void>): boolean => {
    if (closedNotified) return false;
    const charged = Math.max(0, byteSize);
    if (pendingCount + 1 > maxPendingFrames || pendingBytes + charged > maxPendingBytes) {
      failSocketLimit(1009, 'recv-queue-overflow');
      return false;
    }
    pendingCount += 1;
    pendingBytes += charged;
    const prev = pendingQueue ?? Promise.resolve();
    const next = prev.then(work, work);
    const tracked = next.finally(() => {
      pendingCount = Math.max(0, pendingCount - 1);
      pendingBytes = Math.max(0, pendingBytes - charged);
      if (pendingQueue === tracked) {
        pendingQueue = null;
      }
    });
    pendingQueue = tracked;
    return true;
  };

  ws.addEventListener('message', (ev) => {
    if (closedNotified) return;
    const data = ev.data as unknown;
    if (typeof data === 'string') {
      if (pendingQueue !== null) {
        enqueueAsync(data.length, async () => { deliverText(data); });
      } else {
        deliverText(data);
      }
      return;
    }
    if (data instanceof ArrayBuffer) {
      if (data.byteLength > maxBinaryFrameBytes) {
        failSocketLimit(1009, 'message-too-large');
        return;
      }
      const bytes = new Uint8Array(data);
      if (pendingQueue !== null) {
        enqueueAsync(bytes.byteLength, async () => { deliverBinary(bytes); });
      } else {
        deliverBinary(bytes);
      }
      return;
    }
    if (ArrayBuffer.isView(data)) {
      if (data.byteLength > maxBinaryFrameBytes) {
        failSocketLimit(1009, 'message-too-large');
        return;
      }
      const bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
      if (pendingQueue !== null) {
        enqueueAsync(bytes.byteLength, async () => { deliverBinary(bytes); });
      } else {
        deliverBinary(bytes);
      }
      return;
    }
    if (typeof Blob !== 'undefined' && data instanceof Blob) {
      if (data.size > maxBinaryFrameBytes) {
        failSocketLimit(1009, 'message-too-large');
        return;
      }
      if (pendingCount + 1 > maxPendingFrames || pendingBytes + data.size > maxPendingBytes) {
        failSocketLimit(1009, 'recv-queue-overflow');
        return;
      }
      // Kick off Blob decode only after passing size & queue bounds, while preserving strict
      // arrival-order delivery so Noise AEAD counters cannot desynchronize.
      let bufPromise: Promise<ArrayBuffer>;
      try {
        bufPromise = data.arrayBuffer();
      } catch {
        failSocketLimit(1002, 'blob-decode-failed');
        return;
      }
      // Attach a noop rejection listener immediately so a queued Blob rejecting after socket
      // close (or while earlier frames are pending) never becomes an unhandled rejection.
      bufPromise.catch(() => {});
      enqueueAsync(data.size, async () => {
        if (closedNotified) return;
        try {
          const buf = await bufPromise;
          if (closedNotified) return;
          if (buf.byteLength > maxBinaryFrameBytes) {
            failSocketLimit(1009, 'message-too-large');
            return;
          }
          deliverBinary(new Uint8Array(buf));
        } catch {
          failSocketLimit(1002, 'blob-decode-failed');
        }
      });
    }
  });

  ws.addEventListener('close', (ev) => {
    const closeEv = ev as { readonly code?: number; readonly reason?: string };
    notifyClose(closeEv.code, closeEv.reason);
  });

  ws.addEventListener('error', () => {
    if (ws.readyState === WS_READY_STATE_CLOSED || ws.readyState === WS_READY_STATE_CLOSING) {
      notifyClose(1006, 'websocket-error');
    }
  });

  return {
    get bufferedAmount(): number {
      return ws.bufferedAmount;
    },
    sendText(data: string): void {
      ws.send(data);
    },
    sendBinary(data: Uint8Array): void {
      ws.send(data);
    },
    close(code?: number, reason?: string): void {
      try {
        if (code !== undefined) ws.close(code, reason);
        else ws.close();
      } catch {
        /* ignore */
      }
      notifyClose(code, reason);
    },
    onText(cb): void {
      textListeners.add(cb);
    },
    onBinary(cb): void {
      binaryListeners.add(cb);
    },
    onClose(cb): void {
      if (closedNotified) {
        try { cb(closedCode, closedReason); } catch { /* ignore */ }
        return;
      }
      closeListeners.add(cb);
    },
  };
}

/**
 * Open a WebSocket to a relay endpoint and return an adapted `ClientRelaySocket`.
 */
export function openWebSocketRelaySocket(
  url: string,
  options?: {
    readonly allowInsecureWs?: boolean | undefined;
    readonly webSocketImpl?: typeof WebSocket | undefined;
    readonly signal?: AbortSignal | undefined;
  },
): Promise<ClientRelaySocket> {
  if (options?.signal?.aborted) {
    return Promise.reject(new Error('Relay WebSocket dial aborted'));
  }
  let validatedUrl: string;
  try {
    validatedUrl = validateClientRelayUrl(url, { allowInsecureWs: options?.allowInsecureWs }).toString();
  } catch (err) {
    return Promise.reject(err instanceof Error ? err : new Error(String(err)));
  }
  let WsCtor: typeof WebSocket;
  try {
    WsCtor = resolveWebSocketCtor(options?.webSocketImpl);
  } catch (err) {
    return Promise.reject(err instanceof Error ? err : new Error(String(err)));
  }
  return new Promise<ClientRelaySocket>((resolve, reject) => {
    let settled = false;
    let ws: WebSocket;
    try {
      ws = new WsCtor(validatedUrl);
      ws.binaryType = 'arraybuffer';
    } catch (err) {
      reject(err instanceof Error ? err : new Error(String(err)));
      return;
    }

    const cleanup = (): void => {
      options?.signal?.removeEventListener('abort', onAbort);
    };

    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      try { ws.close(1000, 'aborted'); } catch { /* ignore */ }
      reject(new Error('Relay WebSocket dial aborted'));
    };

    options?.signal?.addEventListener('abort', onAbort, { once: true });

    ws.addEventListener('open', () => {
      if (settled) {
        try { ws.close(1000, 'late-open'); } catch { /* ignore */ }
        return;
      }
      settled = true;
      cleanup();
      resolve(wrapWebSocketAsRelaySocket(ws));
    }, { once: true });

    ws.addEventListener('error', () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error(`Relay WebSocket failed to connect to ${validatedUrl}`));
    }, { once: true });

    ws.addEventListener('close', () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error(`Relay WebSocket closed before open (${validatedUrl})`));
    }, { once: true });
  });
}

/**
 * Client-side Zero-Knowledge E2EE Relay Tunnel session backed by canonical
 * `@goodvibes/relay-protocol` `RelayTunnelSession`.
 */
export class ClientRelayTunnel extends RelayTunnelSession implements RelayTunnelConnection {
  constructor(socket: ClientRelaySocket, options: ClientRelayTunnelOptions) {
    const sessionOpts: RelayTunnelSessionOptions = {
      ...options,
      clientLabel: 'ClientRelayTunnel',
    };
    super(socket, sessionOpts);
  }
}

/**
 * Default WebSocket-backed `RelayTunnelDialer` that opens the relay WebSocket,
 * performs the authenticated Noise-NK handshake, and returns a live `ClientRelayTunnel`.
 */
export class DefaultRelayTunnelDialer implements RelayTunnelDialer {
  async dial(options: ClientRelayDialOptions, signal?: AbortSignal): Promise<RelayTunnelConnection> {
    const validatedRelayUrl = validateClientRelayUrl(options.relayUrl, {
      allowInsecureWs: options.allowInsecureWs,
    }).toString();
    const socket = options.socketFactory
      ? await options.socketFactory(validatedRelayUrl, signal)
      : await openWebSocketRelaySocket(validatedRelayUrl, {
          allowInsecureWs: options.allowInsecureWs,
          webSocketImpl: options.webSocketImpl,
          signal,
        });
    if (signal?.aborted) {
      socket.close(1000, 'aborted');
      throw new Error('Relay tunnel dial aborted');
    }
    let tunnel: ClientRelayTunnel;
    try {
      tunnel = new ClientRelayTunnel(socket, {
        rendezvousId: options.rendezvousId,
        daemonStaticPub: options.daemonStaticPub,
        relayCode: options.relayCode,
        cipherSuite: options.cipherSuite,
        keyAgreement: options.keyAgreement,
        handshakeTimeoutMs: options.handshakeTimeoutMs,
        maxBufferedStreamBytes: options.maxBufferedStreamBytes,
      });
    } catch (err) {
      try {
        socket.close(1000, 'init-failed');
      } catch {
        /* ignore close errors */
      }
      throw err;
    }
    try {
      await tunnel.connect(signal);
    } catch (err) {
      tunnel.close('handshake-failed');
      throw err;
    }
    return tunnel;
  }
}

// ─── Cold-Device Relayed Pairing Redemption ──────────────────────────────────

import type {
  RedeemPairingCodeOverRelayOptions,
  RelayedPairingRedeemResult,
} from './relay-pair-redeem.ts';

export type {
  RedeemPairingCodeOverRelayOptions,
  RelayedPairingRedeemResult,
};

/**
 * Redeem a one-time daemon pairing code over an authenticated E2EE Noise-NK relay tunnel
 * (`POST /api/pair/redeem`). Lazy-loads the redemption helper so cold-pair logic never
 * bloats initial eager WebUI bundles.
 */
export async function redeemPairingCodeOverRelay(
  opts: RedeemPairingCodeOverRelayOptions,
): Promise<RelayedPairingRedeemResult> {
  const { redeemPairingCodeOverRelay: runRedeem } = await import('./relay-pair-redeem.ts');
  return runRedeem(opts);
}
