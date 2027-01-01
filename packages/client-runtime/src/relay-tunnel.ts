import {
  WS_READY_STATE_CLOSED,
  WS_READY_STATE_CLOSING,
  resolveWebSocketCtor,
} from './mobile-adapter.ts';
import { NotReachedError, RELAY_BROKE } from './connection-errors.ts';
import {
  validateClientRelayUrl,
  type ClientRelayDialOptions,
  type ClientRelaySocket,
  type ClientRelayTunnelOptions,
  type ParsedRelayPairingPayload,
  type RelayTunnelConnection,
} from './relay-client.ts';
import {
  DEFAULT_MAX_TUNNEL_MESSAGE_BYTES,
  RELAY_FRAME_OVERHEAD_BYTES,
  RelayTunnelSession,
  base64UrlDecode,
  decodeRelayPairingPayloadCore,
  type RelayTunnelSessionOptions,
} from '@goodvibes/relay-protocol';

/**
 * Browser/Bun/Node WebCrypto-compatible Zero-Knowledge E2EE Relay Tunnel Client. What a start of the web app needs must not
 * import this file: it is loaded with `loadRelayTunnel`.
 *
 * Delegates all Noise-NK (P-256 and X25519), AEAD (`aes-256-gcm` and `chacha20-poly1305`),
 * control frame parsing, pairing codec, bounded tunnel fragment framing, and client tunnel
 * session state machine (`RelayTunnelSession`) directly to `@goodvibes/relay-protocol`
 * with zero Node-only built-ins or upward imports.
 */

/** Checks that the key in it belongs to the service it names. */
export function decodeRelayPairing(
  encoded: string,
  options?: { readonly allowInsecureWs?: boolean | undefined },
): ParsedRelayPairingPayload {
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
    ...(decoded.h !== undefined ? { signInMark: decoded.h } : {}),
  };
}

// ─── WebSocket Adapter & ClientRelayTunnel ───────────────────────────────────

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
      page: globalThis.location?.origin,
    };
    super(socket, sessionOpts);
  }
}

const NOT_AT_RELAY = "it isn't connected to its relay right now";
const RELAY_IS_BUSY = 'its relay has too much to do right now';
/** What a person reads when no line over a relay comes about for one of these reasons. */
const REASONS: ReadonlyMap<string | undefined, string> = new Map([
  ['daemon-offline', NOT_AT_RELAY],
  ['daemon-disconnected', NOT_AT_RELAY],
  ['daemon-stopped', NOT_AT_RELAY],
  ['daemon-closed', NOT_AT_RELAY],
  ['daemon-replaced', NOT_AT_RELAY],
  ['pipe-limit', RELAY_IS_BUSY],
  ['capacity', RELAY_IS_BUSY],
  ['rate-limited', RELAY_IS_BUSY],
  ['protocol-version', "the version of its relay doesn't fit this GoodVibes"],
  ['handshake-timeout', "it hasn't answered over its relay"],
]);

/**
 * A relay that hangs never ends a line that was begun, so the line is begun anew after this time. For a slow one that is
 * twice as long at the next try, until it was long enough.
 */
const OPENING_MS = 15_000;
const openingTimes = new Map<string, number>();

/** Opens the relay WebSocket, performs the authenticated Noise-NK handshake, and returns a live `ClientRelayTunnel`. */
export async function dialRelayTunnel(options: ClientRelayDialOptions, signal?: AbortSignal): Promise<RelayTunnelConnection> {
  const validatedRelayUrl = validateClientRelayUrl(options.relayUrl, {
    allowInsecureWs: options.allowInsecureWs,
  }).toString();
  const openingMs = openingTimes.get(validatedRelayUrl) ?? OPENING_MS;
  const late = AbortSignal.timeout(openingMs);
  const opening = signal ? AbortSignal.any([signal, late]) : late;
  const socket = await (options.socketFactory
    ? options.socketFactory(validatedRelayUrl, opening)
    : openWebSocketRelaySocket(validatedRelayUrl, {
        allowInsecureWs: options.allowInsecureWs,
        webSocketImpl: options.webSocketImpl,
        signal: opening,
      })
  ).catch((err: unknown) => {
    if (signal?.aborted) throw err;
    if (late.aborted) openingTimes.set(validatedRelayUrl, openingMs * 2);
    throw new NotReachedError(err, 'there is no connection to its relay');
  });
  openingTimes.delete(validatedRelayUrl);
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
    const { closedFor } = tunnel;
    tunnel.close('handshake-failed');
    throw signal?.aborted ? err : new NotReachedError(err, REASONS.get(closedFor) ?? RELAY_BROKE);
  }
  return tunnel;
}
