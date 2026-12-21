import { createConnection, type Socket } from 'node:net';
import type { ManagedPolicy } from '@goodvibes/policy';

/**
 * Maximum buffered write bytes allowed on either side (TCP or WebSocket) of a PreviewTunnel
 * before immediately tearing down the tunnel to prevent unbounded memory growth.
 */
export const PREVIEW_TUNNEL_MAX_BACKPRESSURE_BYTES = 1024 * 1024; // 1 MiB

export type PreviewTunnelPrincipal =
  | { readonly kind: 'owner'; readonly sessionId?: string | undefined }
  | {
      readonly kind: 'device';
      readonly deviceId: string;
      readonly scopes: readonly string[];
      readonly peerCeiling?: string | undefined;
      readonly sessionId?: string | undefined;
    }
  | {
      readonly kind: 'guest';
      readonly shareId: string;
      readonly role: string;
      readonly sessionId: string;
    }
  | {
      readonly kind: 'user';
      readonly userId: string;
      readonly role: 'viewer' | 'participant' | 'editor' | 'admin';
      readonly workspaceIds?: readonly string[] | undefined;
      readonly sessionId?: string | undefined;
    };

export interface PreviewTunnelTarget {
  readonly host: '127.0.0.1' | '::1';
  readonly port: number;
}

export type PreviewTunnelValidationResult =
  | { readonly ok: true; readonly target: PreviewTunnelTarget }
  | { readonly ok: false; readonly status: number; readonly code: string; readonly message: string };

export function hasPreviewTunnelScope(principal: PreviewTunnelPrincipal | null | undefined): boolean {
  if (!principal) return false;
  if (principal.sessionId !== undefined) return false;
  if (principal.kind === 'owner') return true;
  if (principal.kind === 'guest') return false;
  if (principal.kind === 'user') {
    // Only host-global admin users (workspaceIds === undefined) may open raw loopback TCP/HTTP preview tunnels.
    return principal.role === 'admin' && principal.workspaceIds === undefined;
  }
  if (principal.peerCeiling !== undefined) return false;
  return principal.scopes.includes('admin') || principal.scopes.includes('terminal:operate');
}

/**
 * Determine whether a `/api/preview/tunnel` WebSocket upgrade requires WebAuthn step-up verification.
 * Preview tunnels open a raw bidirectional TCP write socket to loopback services and must therefore
 * enforce `remote.requireStepUpForMutations` whenever the connection arrives over a relay or
 * `remote-unpaired` transport without an already-verified step-up context.
 */
export function previewTunnelRequiresStepUp(input: {
  readonly isRelayed: boolean;
  readonly requireStepUpForMutations: boolean;
  readonly stepUpAlreadyVerified?: boolean | undefined;
}): boolean {
  return input.isRelayed && input.requireStepUpForMutations && input.stepUpAlreadyVerified !== true;
}

/**
 * Validate an incoming `/api/preview/tunnel?port=<p>` WebSocket upgrade request:
 * - Requires owner OR paired device with `'terminal:operate'` (or `'admin'`) scope (never peer links)
 * - Enforces `ManagedPolicy` `allowRemoteAccess` when non-owner or relayed
 * - Validates strictly decimal port in `[1, 65535]`
 * - Hard-blocks the daemon's own `servedPort` so callers cannot tunnel back into unauthenticated loopback endpoints
 * - Restricts target host strictly to `127.0.0.1` or `::1`
 */
export function validatePreviewTunnelRequest(input: {
  readonly principal: PreviewTunnelPrincipal | null | undefined;
  readonly rawPort: string | null | undefined;
  readonly rawHost?: string | null | undefined;
  readonly servedPort: number;
  readonly managedPolicy?: ManagedPolicy | null | undefined;
  readonly isRelayed?: boolean | undefined;
}): PreviewTunnelValidationResult {
  if (!input.principal) {
    return { ok: false, status: 401, code: 'UNAUTHORIZED', message: 'Authentication required for preview tunnel' };
  }
  if (
    input.managedPolicy?.limits?.allowRemoteAccess === false
    && (input.principal.kind !== 'owner' || input.isRelayed === true)
  ) {
    return {
      ok: false,
      status: 403,
      code: 'MANAGED_POLICY_DENIED',
      message: `Managed policy (${input.managedPolicy.organization}) prohibits remote preview tunneling.`,
    };
  }
  if (!hasPreviewTunnelScope(input.principal)) {
    return {
      ok: false,
      status: 403,
      code: 'FORBIDDEN',
      message: 'Preview tunnel requires owner authentication or "terminal:operate" device scope',
    };
  }

  const trimmedPort = (input.rawPort ?? '').trim();
  if (!/^\d{1,5}$/.test(trimmedPort)) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_PORT',
      message: 'Query parameter "port" must be an integer between 1 and 65535',
    };
  }
  const port = Number.parseInt(trimmedPort, 10);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_PORT',
      message: 'Query parameter "port" must be between 1 and 65535',
    };
  }
  if (port === input.servedPort) {
    return {
      ok: false,
      status: 403,
      code: 'FORBIDDEN_PORT',
      message: `Refused to open preview tunnel to daemon's own listening port (${input.servedPort})`,
    };
  }

  const rawHost = (input.rawHost ?? '').trim().toLowerCase();
  let host: '127.0.0.1' | '::1' = '127.0.0.1';
  if (rawHost === '' || rawHost === '127.0.0.1' || rawHost === 'localhost') {
    host = '127.0.0.1';
  } else if (rawHost === '::1' || rawHost === '[::1]') {
    host = '::1';
  } else {
    return {
      ok: false,
      status: 403,
      code: 'FORBIDDEN_HOST',
      message: 'Preview tunnel target host is restricted strictly to loopback (127.0.0.1 or ::1)',
    };
  }

  return { ok: true, target: { host, port } };
}

export interface PreviewTunnelWsLike {
  send(data: string | Uint8Array): number;
  close(code?: number, reason?: string): void;
  getBufferedAmount?: (() => number) | undefined;
}

export interface PreviewTunnelSession {
  readonly target: PreviewTunnelTarget;
  onWsMessage(payload: string | ArrayBuffer | Uint8Array): void;
  onWsDrain(): void;
  close(code?: number, reason?: string): void;
}

/**
 * Create a live bidirectional WebSocket <-> loopback TCP tunnel with a strict 1 MiB
 * write-buffer backpressure cap and immediate teardown on close, error, or revocation.
 */
export function createPreviewTunnelSession(options: {
  readonly ws: PreviewTunnelWsLike;
  readonly target: PreviewTunnelTarget;
  readonly maxBackpressureBytes?: number | undefined;
  readonly onTeardown?: (() => void) | undefined;
}): PreviewTunnelSession {
  const maxBackpressureBytes = Math.max(
    64 * 1024,
    Math.floor(options.maxBackpressureBytes ?? PREVIEW_TUNNEL_MAX_BACKPRESSURE_BYTES),
  );
  let closed = false;
  let tcpPausedForWsBackpressure = false;
  let socket: Socket | null = null;

  const getWsBuffered = (): number => {
    try {
      return typeof options.ws.getBufferedAmount === 'function' ? options.ws.getBufferedAmount() : 0;
    } catch {
      return 0;
    }
  };

  const teardown = (code = 1000, reason = 'Tunnel closed'): void => {
    if (closed) return;
    closed = true;
    const sock = socket;
    socket = null;
    if (sock) {
      try {
        sock.removeAllListeners();
        sock.destroy();
      } catch {
        // ignore socket cleanup errors
      }
    }
    try {
      options.ws.close(code, reason);
    } catch {
      // ignore ws close errors
    }
    try {
      options.onTeardown?.();
    } catch {
      // ignore teardown callback errors
    }
  };

  socket = createConnection({
    host: options.target.host,
    port: options.target.port,
    family: options.target.host === '::1' ? 6 : 4,
  });
  socket.setNoDelay(true);

  socket.on('data', (chunk: Buffer) => {
    if (closed) return;
    if (getWsBuffered() + chunk.byteLength > maxBackpressureBytes) {
      teardown(1008, 'Preview tunnel WebSocket backpressure limit exceeded');
      return;
    }
    try {
      const sendRes = options.ws.send(chunk);
      if (sendRes === 0) {
        // Bun `ServerWebSocket.send()` returns `0` when the message was dropped / socket closed.
        teardown(1011, 'Preview tunnel WebSocket send dropped');
        return;
      }
      if (getWsBuffered() > maxBackpressureBytes) {
        teardown(1008, 'Preview tunnel WebSocket backpressure limit exceeded');
        return;
      }
      if (sendRes < 0 && socket && !tcpPausedForWsBackpressure) {
        // Bun `ServerWebSocket.send()` returns `-1` when queued under normal backpressure: pause TCP reads until WS `drain`.
        tcpPausedForWsBackpressure = true;
        socket.pause();
      }
    } catch {
      teardown(1011, 'Preview tunnel send failed');
    }
  });

  socket.on('error', () => {
    teardown(1011, 'Preview tunnel upstream TCP error');
  });

  socket.on('end', () => {
    teardown(1000, 'Preview tunnel upstream closed');
  });

  socket.on('close', () => {
    teardown(1000, 'Preview tunnel upstream closed');
  });

  return {
    target: options.target,
    onWsMessage(payload) {
      if (closed || !socket || socket.destroyed) return;
      const buf =
        typeof payload === 'string'
          ? Buffer.from(payload, 'utf8')
          : payload instanceof Uint8Array
            ? Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength)
            : Buffer.from(payload);
      if (buf.byteLength === 0) return;
      if (socket.writableLength + buf.byteLength > maxBackpressureBytes) {
        teardown(1008, 'Preview tunnel TCP write backpressure limit exceeded');
        return;
      }
      try {
        socket.write(buf);
      } catch {
        teardown(1011, 'Preview tunnel TCP write failed');
      }
    },
    onWsDrain() {
      if (closed || !socket || socket.destroyed) return;
      if (tcpPausedForWsBackpressure && getWsBuffered() <= Math.floor(maxBackpressureBytes / 2)) {
        tcpPausedForWsBackpressure = false;
        socket.resume();
      }
    },
    close(code = 1000, reason = 'Tunnel closed') {
      teardown(code, reason);
    },
  };
}
