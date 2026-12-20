import type { Server, ServerWebSocket } from 'bun';
import { unrefTimer } from '@goodvibes/contracts';
import { DEFAULT_MAX_RELAY_MESSAGE_BYTES, RELAY_PROTOCOL_VERSION } from '../relay-protocol.ts';
import { resolveSocketBackpressureLimit, type RelaySocket } from './rate-limiter.ts';
import { RelayServer, type RelayServerOptions } from './server-core.ts';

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
  unrefTimer(pruneTimer);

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
