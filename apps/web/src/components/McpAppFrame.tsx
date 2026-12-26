import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AppWindow, RefreshCw, ShieldAlert } from 'lucide-react';
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import { GOODVIBES_VERSION } from '@goodvibes/contracts/version';
import { isTauriDesktop } from '../lib/desktop-bridge.ts';
import { errMsg } from '../lib/rpc-helpers.ts';
import { safeAtob } from '../lib/safe-browser.ts';
import {
  MAX_SANDBOXED_HTML_BYTES,
  SandboxedHtmlTooLargeError,
  hardenSandboxedSrcDocHtml,
} from '../lib/sandbox-html-csp.ts';
import { isStepUpCancelledError } from '../lib/step-up-rpc.ts';
import { useHostEpoch } from '../lib/use-host-epoch.ts';
import { useStepUpRpc } from '../lib/use-step-up-rpc.ts';
import { StepUpVerificationModal } from './Overlays.tsx';
import { PageFrame } from './PageFrame.tsx';

export interface McpAppFrameProps {
  readonly client: GoodVibesClient | null;
  readonly serverId: string;
  readonly resourceUri: string;
  readonly sessionId?: string | undefined;
  readonly httpBaseUrl?: string | undefined;
  readonly onNotify?: ((msg: string, tone?: 'info' | 'success' | 'error') => void) | undefined;
}

interface PendingMcpAppToolCall {
  readonly requestId: string | number | null;
  readonly toolName: string;
  readonly toolArgs: Record<string, unknown>;
}

/**
 * Extract the first valid `ui://...` MCP App resource URI from free-form tool detail text.
 */
export function extractUiResourceUriFromText(text: string | undefined): string | undefined {
  if (!text) return undefined;
  const match = /\b(ui:\/\/[A-Za-z0-9._~:/?#[\]@!$&'()*+,;=%-]+)\b/.exec(text);
  const candidate = match?.[1]?.trim();
  if (!candidate || candidate.includes('..') || /[\x00-\x1f\x7f\s]/.test(candidate)) return undefined;
  return candidate;
}

const ALIVE_PING_TIMEOUT_MS = 250;

/**
 * Build the opaque-origin daemon route for an MCP App `ui://` iframe.
 * Always produces `/api/mcp/apps/<serverId>?uri=<encodedUri>` (or rooted on validated http(s) base),
 * optionally attaching `sessionId` and a per-render 64-hex `navToken` for byte-0 revocation + liveness binding.
 */
export function buildMcpAppFrameUrl(
  httpBaseUrl: string | undefined,
  serverId: string,
  resourceUri: string,
  sessionId?: string | undefined,
  navToken?: string | undefined,
): string {
  const cleanSessionId = sessionId?.trim();
  const cleanNavToken = navToken?.trim();
  const path = `/api/mcp/apps/${encodeURIComponent(serverId)}?uri=${encodeURIComponent(resourceUri)}${cleanSessionId ? `&sessionId=${encodeURIComponent(cleanSessionId)}` : ''}${cleanNavToken ? `&navToken=${encodeURIComponent(cleanNavToken)}` : ''}`;
  const rawBase = (httpBaseUrl ?? '').trim().replace(/\/+$/, '');
  if (!rawBase) return path;
  try {
    const parsed = new URL(rawBase);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}${path}`;
    }
  } catch {
    // Reject non-HTTP(S) URLs and fall back to relative path
  }
  return path;
}

function createNavigationRevokeToken(): string {
  if (typeof crypto !== 'undefined') {
    if (typeof crypto.getRandomValues === 'function') {
      const bytes = new Uint8Array(32);
      crypto.getRandomValues(bytes);
      return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    }
    if (typeof crypto.randomUUID === 'function') {
      return `${crypto.randomUUID()}${crypto.randomUUID()}`.replace(/-/g, '');
    }
  }
  let out = '';
  while (out.length < 64) {
    out += Math.floor(Math.random() * 0xffffffff).toString(16).padStart(8, '0');
  }
  return out.slice(0, 64);
}

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return val !== null && typeof val === 'object' && !Array.isArray(val);
}

/**
 * Safely serialize arbitrary structured-clone `postMessage` payloads for display
 * without throwing on circular references, `BigInt` values, or unserializable primitives.
 */
export function safeFormatJsonPreview(value: unknown, maxChars: number, indent?: number): string {
  if (typeof value === 'string') return value.slice(0, maxChars);
  try {
    const seen = new WeakSet<object>();
    const serialized = JSON.stringify(
      value,
      (_key, val: unknown) => {
        if (typeof val === 'bigint') return `${val.toString()}n`;
        if (typeof val === 'object' && val !== null) {
          if (seen.has(val)) return '[Circular]';
          seen.add(val);
        }
        return val;
      },
      indent,
    );
    if (typeof serialized === 'string') return serialized.slice(0, maxChars);
    return String(value).slice(0, maxChars);
  } catch {
    return '[Unserializable payload]';
  }
}

/**
 * Parse an MCP server name from a registered daemon tool name:
 * supports `mcp:<serverName>:<tool>`, `mcp__<serverName>__<tool>`, and `mcp_<serverName>_<tool>`.
 */
export function parseMcpServerNameFromToolName(toolName: string): string {
  const trimmed = toolName.trim();
  const colonMatch = /^mcp:([^:]+):/.exec(trimmed);
  if (colonMatch?.[1]) return colonMatch[1];
  const doubleUnderscoreMatch = /^mcp__([^_]+)__/.exec(trimmed);
  if (doubleUnderscoreMatch?.[1]) return doubleUnderscoreMatch[1];
  const singleUnderscoreMatch = /^mcp_([^_]+)_/.exec(trimmed);
  if (singleUnderscoreMatch?.[1]) return singleUnderscoreMatch[1];
  return trimmed;
}

interface McpResourceContentItem {
  readonly uri?: string | undefined;
  readonly mimeType?: string | undefined;
  readonly text?: string | undefined;
  readonly blob?: string | undefined;
}

function extractMcpAppHtmlFromResource(res: unknown): string | null {
  if (!isPlainRecord(res) || !Array.isArray(res['contents'])) return null;
  const items = res['contents'].filter((item): item is McpResourceContentItem => isPlainRecord(item));
  const preferred =
    items.find((c) => typeof c.mimeType === 'string' && c.mimeType.toLowerCase().includes('html') && (typeof c.text === 'string' || typeof c.blob === 'string'))
    ?? items.find((c) => typeof c.text === 'string' || typeof c.blob === 'string');
  if (!preferred) return null;
  if (typeof preferred.text === 'string') return preferred.text;
  if (typeof preferred.blob === 'string') {
    const cleanB64 = preferred.blob.replace(/\s+/g, '');
    const estimatedBytes = Math.floor((cleanB64.length * 3) / 4);
    if (estimatedBytes > MAX_SANDBOXED_HTML_BYTES + 4) {
      throw new SandboxedHtmlTooLargeError(estimatedBytes, MAX_SANDBOXED_HTML_BYTES);
    }
    const decoded = safeAtob(cleanB64);
    if (decoded !== null) {
      if (decoded.length > MAX_SANDBOXED_HTML_BYTES) {
        throw new SandboxedHtmlTooLargeError(decoded.length, MAX_SANDBOXED_HTML_BYTES);
      }
      const bytes = new Uint8Array(decoded.length);
      for (let i = 0; i < decoded.length; i += 1) bytes[i] = decoded.charCodeAt(i);
      return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
    }
  }
  return null;
}

/**
 * Sandboxed opaque-origin renderer for MCP Apps (`ui://` resources).
 * - Renders `<iframe sandbox="allow-scripts" />` (STRICTLY NO `allow-same-origin` or `allow-top-navigation`).
 * - Prefers direct opaque-origin `<iframe src="/api/mcp/apps/..." />` for same-origin cookie-authenticated
 *   daemon sessions so the browser enforces the daemon's authoritative HTTP CSP header.
 * - Falls back to authenticated `mcp.apps.readResource` into a `PageFrame` on Bearer, Tauri,
 *   cross-origin, and E2EE Relay connections so they never fail with 401 or inherit the parent WebUI CSP.
 * - Mediates `postMessage` JSON-RPC bridge calling `mcp.apps.readResource`, `mcp.apps.callTool`, and
 *   `mcp.apps.updateModelContext` with step-up support.
 * - Asks for a tool call requested by the iframe only when the session's level needs the user's word (`approved: true`).
 * - Fails closed on `ui/update-model-context` when no active session is bound.
 */
export function McpAppFrame(props: McpAppFrameProps) {
  const { client, serverId, resourceUri, sessionId, httpBaseUrl, onNotify } = props;
  const { callWithStepUp, pendingPrompt, handleVerified, handleCancel } = useStepUpRpc(client);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const onNotifyRef = useRef(onNotify);
  onNotifyRef.current = onNotify;
  const pendingContextUpdateRef = useRef<unknown>(undefined);
  const pendingToolCallRef = useRef<PendingMcpAppToolCall | null>(null);
  const executingToolRef = useRef(false);
  const runToolCallRef = useRef<(pending: PendingMcpAppToolCall, approved: boolean) => Promise<void>>(async () => {});
  const frameLoadCountRef = useRef(0);
  const initializedRef = useRef(false);
  const navigationViolationRef = useRef(false);
  const alivePortRef = useRef<MessagePort | null>(null);
  const alivePortBoundRef = useRef(false);
  const pendingAlivePingsRef = useRef<Map<string, (alive: boolean) => void>>(new Map());
  const [directNavEpoch, setDirectNavEpoch] = useState(0);
  const [pendingToolCall, setPendingToolCall] = useState<PendingMcpAppToolCall | null>(null);
  const [untrustedContextNotice, setUntrustedContextNotice] = useState<string | null>(null);
  const [resourcePreview, setResourcePreview] = useState<string>('');
  const [frameHtml, setFrameHtml] = useState<string | null>(null);
  const [navigationViolation, setNavigationViolation] = useState(false);
  const [loadingFrameDoc, setLoadingFrameDoc] = useState(false);
  const [loadingResource, setLoadingResource] = useState(false);
  const [executingTool, setExecutingTool] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);

  const normalizedUri = resourceUri.trim();
  const normalizedSessionId = sessionId?.trim() || undefined;
  const isValidUiUri = normalizedUri.startsWith('ui://') && !normalizedUri.includes('..');
  const baseFrameSrc = isValidUiUri
    ? buildMcpAppFrameUrl(httpBaseUrl, serverId, normalizedUri, normalizedSessionId)
    : '';

  const isRelayTransport = Boolean(
    client && (
      client.getActiveTransport?.() === 'relay'
      || client.getActiveRoute?.()?.kind === 'relay'
    ),
  );
  const activeBearerToken = client?.getAuthToken?.();
  const isCrossOriginFrame = (() => {
    if (!baseFrameSrc || typeof window === 'undefined' || !window.location?.origin || window.location.origin === 'null') {
      return false;
    }
    try {
      return new URL(baseFrameSrc, window.location.href).origin !== window.location.origin;
    } catch {
      return true;
    }
  })();
  const needsFetchedHtml = Boolean(
    client && (
      isRelayTransport
      || Boolean(activeBearerToken)
      || isTauriDesktop()
      || isCrossOriginFrame
    ),
  );

  const directFrameKey = `${serverId}\u0000${normalizedUri}\u0000${normalizedSessionId ?? ''}\u0000${httpBaseUrl ?? ''}`;
  const directNavToken = useMemo(
    () => (!needsFetchedHtml && isValidUiUri ? createNavigationRevokeToken() : null),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- regenerates token strictly on frame identity or host reset
    [needsFetchedHtml, isValidUiUri, directFrameKey, directNavEpoch],
  );
  const frameSrc = isValidUiUri
    ? buildMcpAppFrameUrl(httpBaseUrl, serverId, normalizedUri, normalizedSessionId, directNavToken ?? undefined)
    : '';
  const navigationRevokeTokenRef = useRef<string | null>(directNavToken);

  const closeAlivePort = useCallback((): void => {
    const pending = Array.from(pendingAlivePingsRef.current.values());
    pendingAlivePingsRef.current.clear();
    for (const settle of pending) {
      settle(false);
    }
    const port = alivePortRef.current;
    alivePortRef.current = null;
    if (port) {
      try {
        port.onmessage = null;
      } catch {
        // ignore
      }
      try {
        port.close();
      } catch {
        // ignore
      }
    }
  }, []);

  useEffect(() => () => {
    closeAlivePort();
  }, [closeAlivePort]);

  const hostGuard = useHostEpoch(client, `${serverId}:${normalizedUri}:${normalizedSessionId ?? ''}`, () => {
    closeAlivePort();
    pendingContextUpdateRef.current = undefined;
    pendingToolCallRef.current = null;
    executingToolRef.current = false;
    frameLoadCountRef.current = 0;
    initializedRef.current = false;
    navigationViolationRef.current = false;
    alivePortBoundRef.current = false;
    navigationRevokeTokenRef.current = null;
    setDirectNavEpoch((n) => n + 1);
    setPendingToolCall(null);
    setUntrustedContextNotice(null);
    setResourcePreview('');
    setFrameHtml(null);
    setNavigationViolation(false);
    setLoadingFrameDoc(false);
    setLoadingResource(false);
    setExecutingTool(false);
    setErrorText(null);
  });

  useEffect(() => {
    if (!needsFetchedHtml) {
      closeAlivePort();
      frameLoadCountRef.current = 0;
      initializedRef.current = false;
      navigationViolationRef.current = false;
      alivePortBoundRef.current = false;
      navigationRevokeTokenRef.current = directNavToken;
      setNavigationViolation(false);
    }
  }, [closeAlivePort, directNavToken, frameSrc, needsFetchedHtml]);

  useEffect(() => {
    if (!needsFetchedHtml || !client || !isValidUiUri) {
      if (needsFetchedHtml) {
        closeAlivePort();
        frameLoadCountRef.current = 0;
        initializedRef.current = false;
        navigationViolationRef.current = false;
        alivePortBoundRef.current = false;
        navigationRevokeTokenRef.current = null;
        setNavigationViolation(false);
      }
      setFrameHtml(null);
      setLoadingFrameDoc(false);
      return;
    }
    const req = hostGuard.capture();
    closeAlivePort();
    frameLoadCountRef.current = 0;
    initializedRef.current = false;
    navigationViolationRef.current = false;
    alivePortBoundRef.current = false;
    navigationRevokeTokenRef.current = null;
    setNavigationViolation(false);
    setLoadingFrameDoc(true);
    setErrorText(null);
    void callWithStepUp<unknown>('mcp.apps.readResource', {
      serverName: serverId,
      uri: normalizedUri,
      ...(normalizedSessionId ? { sessionId: normalizedSessionId } : {}),
    }).then((res) => {
      if (!hostGuard.isCurrent(req)) return;
      const html = extractMcpAppHtmlFromResource(res);
      const revokeToken = createNavigationRevokeToken();
      const hardened = hardenSandboxedSrcDocHtml(
        html ?? '<p>MCP App resource returned no renderable HTML content.</p>',
        { navigationRevokeToken: revokeToken },
      );
      closeAlivePort();
      frameLoadCountRef.current = 0;
      initializedRef.current = false;
      navigationViolationRef.current = false;
      alivePortBoundRef.current = false;
      navigationRevokeTokenRef.current = revokeToken;
      setNavigationViolation(false);
      setFrameHtml(hardened);
    }).catch((err) => {
      if (!hostGuard.isCurrent(req)) return;
      setFrameHtml(null);
      if (!isStepUpCancelledError(err)) {
        const msg = errMsg(err);
        setErrorText(msg);
        onNotifyRef.current?.(msg, 'error');
      }
    }).finally(() => {
      if (hostGuard.isCurrent(req)) setLoadingFrameDoc(false);
    });
  }, [callWithStepUp, client, closeAlivePort, hostGuard, isValidUiUri, needsFetchedHtml, normalizedSessionId, normalizedUri, serverId]);

  const triggerNavigationViolation = useCallback((): void => {
    if (navigationViolationRef.current) return;
    closeAlivePort();
    navigationViolationRef.current = true;
    navigationRevokeTokenRef.current = null;
    alivePortBoundRef.current = false;
    initializedRef.current = false;
    pendingContextUpdateRef.current = undefined;
    pendingToolCallRef.current = null;
    setPendingToolCall(null);
    setNavigationViolation(true);
    const msg = 'Blocked unexpected MCP App iframe navigation; postMessage bridge disconnected.';
    setErrorText(msg);
    onNotifyRef.current?.(msg, 'error');
  }, [closeAlivePort]);

  const verifyFrameAlive = useCallback(async (): Promise<boolean> => {
    if (navigationViolationRef.current || frameLoadCountRef.current !== 1) return false;
    const port = alivePortRef.current;
    const expectedToken = navigationRevokeTokenRef.current;
    if (!port || expectedToken === null) {
      triggerNavigationViolation();
      return false;
    }
    const nonce = createNavigationRevokeToken();
    const alive = await new Promise<boolean>((resolve) => {
      let settled = false;
      const finish = (ok: boolean): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        pendingAlivePingsRef.current.delete(nonce);
        resolve(ok);
      };
      const timer = setTimeout(() => {
        finish(false);
      }, ALIVE_PING_TIMEOUT_MS);
      if (typeof timer === 'object' && timer !== null && 'unref' in timer && typeof timer.unref === 'function') {
        timer.unref();
      }
      pendingAlivePingsRef.current.set(nonce, finish);
      try {
        port.postMessage({ __gvMcpAlivePing: nonce });
      } catch {
        finish(false);
      }
    });
    if (!alive) {
      if (!navigationViolationRef.current && navigationRevokeTokenRef.current === expectedToken) {
        triggerNavigationViolation();
      }
      return false;
    }
    if (
      navigationViolationRef.current
      || frameLoadCountRef.current !== 1
      || navigationRevokeTokenRef.current !== expectedToken
      || alivePortRef.current !== port
    ) {
      return false;
    }
    return true;
  }, [triggerNavigationViolation]);

  const handleFrameLoad = (): void => {
    if (navigationViolationRef.current) return;
    // Safari reports another load for a link to a mark in the page, so the page is asked whether it is still there.
    if (frameLoadCountRef.current > 0) void verifyFrameAlive();
    else frameLoadCountRef.current = 1;
  };

  const postToFrame = useCallback((payload: Record<string, unknown>): void => {
    if (navigationViolationRef.current) return;
    const win = iframeRef.current?.contentWindow;
    if (!win) return;
    // Sandboxed iframe without allow-same-origin has opaque origin 'null'
    win.postMessage({ jsonrpc: '2.0', ...payload }, '*');
  }, []);

  useEffect(() => {
    if (!isValidUiUri) return undefined;
    const onMessage = (ev: MessageEvent): void => {
      if (navigationViolationRef.current) return;
      const frameWin = iframeRef.current?.contentWindow;
      if (!frameWin || ev.source !== frameWin) return;
      // Enforce opaque sandboxed origin
      if (ev.origin !== 'null') return;
      if (!isPlainRecord(ev.data)) return;
      const msg = ev.data;
      // Immediate capture-phase pagehide/beforeunload revocation beacon tears down the iframe
      // BEFORE a slow-loading or chunked navigated page can render or call postMessage.
      const activeRevokeToken = navigationRevokeTokenRef.current;
      if (
        activeRevokeToken !== null
        && typeof msg['__gvMcpFrameUnloading'] === 'string'
        && msg['__gvMcpFrameUnloading'] === activeRevokeToken
      ) {
        triggerNavigationViolation();
        return;
      }
      // Single-shot byte-0 MessageChannel liveness port binding (sent before initial onLoad #1).
      if ('__gvMcpAlivePort' in msg) {
        const presentedToken = msg['__gvMcpAlivePort'];
        const transferredPort = ev.ports && ev.ports.length > 0 ? ev.ports[0] : undefined;
        const isValidPort = Boolean(
          transferredPort
          && typeof transferredPort.postMessage === 'function'
          && typeof transferredPort.close === 'function',
        );
        if (
          activeRevokeToken === null
          || typeof presentedToken !== 'string'
          || presentedToken !== activeRevokeToken
        ) {
          if (isValidPort) {
            try { transferredPort?.close(); } catch { /* ignore */ }
          }
          return;
        }
        if (alivePortBoundRef.current) {
          if (isValidPort) {
            try { transferredPort?.close(); } catch { /* ignore */ }
          }
          triggerNavigationViolation();
          return;
        }
        if (!isValidPort || !transferredPort) return;
        alivePortBoundRef.current = true;
        alivePortRef.current = transferredPort;
        transferredPort.onmessage = (pongEv: MessageEvent): void => {
          const pongData = pongEv?.data;
          if (!isPlainRecord(pongData)) return;
          const pongNonce = pongData['__gvMcpAlivePong'];
          if (typeof pongNonce !== 'string') return;
          const resolvePending = pendingAlivePingsRef.current.get(pongNonce);
          if (resolvePending) {
            pendingAlivePingsRef.current.delete(pongNonce);
            resolvePending(true);
          }
        };
        try {
          transferredPort.start?.();
        } catch {
          // ignore
        }
        return;
      }
      // Reject all postMessage requests received before initial onLoad #1 or after navigation
      if (frameLoadCountRef.current !== 1) return;
      if (msg['jsonrpc'] !== '2.0' || typeof msg['method'] !== 'string') return;
      const method = msg['method'];
      const idRaw = msg['id'];
      const requestId = typeof idRaw === 'string' || typeof idRaw === 'number' ? idRaw : null;
      const params = isPlainRecord(msg['params']) ? msg['params'] : {};
      const req = hostGuard.capture();

      void (async () => {
        const alive = await verifyFrameAlive();
        if (!alive || !hostGuard.isCurrent(req)) return;

        if (method === 'ui/initialize') {
          if (initializedRef.current) {
            triggerNavigationViolation();
            return;
          }
          initializedRef.current = true;
          if (requestId !== null) {
            postToFrame({
              id: requestId,
              result: {
                protocolVersion: '2026-01-26',
                hostInfo: { name: 'goodvibes-web', version: GOODVIBES_VERSION },
                capabilities: {
                  resources: true,
                  tools: true,
                  ...(normalizedSessionId ? { modelContext: true } : {}),
                },
              },
            });
          }
          return;
        }

        if (method === 'resources/read') {
          const uri = typeof params['uri'] === 'string' ? params['uri'].trim() : normalizedUri;
          if (!client) {
            if (requestId !== null) postToFrame({ id: requestId, error: { code: -32000, message: 'Daemon client disconnected' } });
            return;
          }
          void callWithStepUp('mcp.apps.readResource', {
            serverName: serverId,
            uri,
            ...(normalizedSessionId ? { sessionId: normalizedSessionId } : {}),
          }).then((result) => {
            if (!hostGuard.isCurrent(req)) return;
            if (requestId !== null) postToFrame({ id: requestId, result });
          }).catch((err) => {
            if (!hostGuard.isCurrent(req)) return;
            if (requestId !== null) postToFrame({ id: requestId, error: { code: -32000, message: errMsg(err) } });
          });
          return;
        }

        if (method === 'tools/call') {
          const toolName = typeof params['name'] === 'string'
            ? params['name'].trim()
            : (typeof params['toolName'] === 'string' ? params['toolName'].trim() : '');
          const toolArgs = isPlainRecord(params['arguments'])
            ? params['arguments']
            : (isPlainRecord(params['args']) ? params['args'] : {});
          if (!toolName) {
            if (requestId !== null) postToFrame({ id: requestId, error: { code: -32602, message: 'Missing tool name' } });
            return;
          }
          // Prevent TOCTOU overwrite of an open confirmation modal or in-flight execution
          if (pendingToolCallRef.current !== null || executingToolRef.current) {
            if (requestId !== null) {
              postToFrame({
                id: requestId,
                error: { code: -32002, message: 'Another MCP App tool call is already pending confirmation or running' },
              });
            }
            return;
          }
          const nextPending: PendingMcpAppToolCall = { requestId, toolName, toolArgs };
          pendingToolCallRef.current = nextPending;
          void runToolCallRef.current(nextPending, false);
          return;
        }

        if (method === 'ui/update-model-context') {
          if (!normalizedSessionId) {
            if (requestId !== null) {
              postToFrame({
                id: requestId,
                error: { code: -32000, message: 'An active session is required for ui/update-model-context' },
              });
            }
            return;
          }
          const rawContext = params['content'] ?? params;
          const contentPreview = safeFormatJsonPreview(rawContext, 600);
          setUntrustedContextNotice(contentPreview);
          pendingContextUpdateRef.current = rawContext;
          if (!client) {
            if (requestId !== null) {
              postToFrame({ id: requestId, error: { code: -32000, message: 'Daemon client disconnected' } });
            }
            return;
          }
          void callWithStepUp('mcp.apps.updateModelContext', {
            serverName: serverId,
            uri: normalizedUri,
            sessionId: normalizedSessionId,
            context: rawContext,
          }).then(() => {
            if (!hostGuard.isCurrent(req)) return;
            if (requestId !== null) {
              postToFrame({ id: requestId, result: { accepted: true, markedUntrusted: true } });
            }
          }).catch((err) => {
            if (!hostGuard.isCurrent(req)) return;
            const msg = errMsg(err);
            if (!isStepUpCancelledError(err)) {
              setErrorText(msg);
            }
            if (requestId !== null) {
              postToFrame({ id: requestId, error: { code: -32000, message: msg } });
            }
          });
          return;
        }

        if (requestId !== null) {
          postToFrame({ id: requestId, error: { code: -32601, message: `Unsupported MCP App bridge method: ${method}` } });
        }
      })();
    };

    window.addEventListener('message', onMessage);
    return () => {
      window.removeEventListener('message', onMessage);
    };
  }, [callWithStepUp, client, hostGuard, serverId, normalizedUri, normalizedSessionId, isValidUiUri, postToFrame, triggerNavigationViolation, verifyFrameAlive]);

  const loadResourceText = async (): Promise<void> => {
    if (!client || !isValidUiUri || loadingResource) return;
    const req = hostGuard.capture();
    setLoadingResource(true);
    setErrorText(null);
    try {
      const res = await callWithStepUp<unknown>('mcp.apps.readResource', {
        serverName: serverId,
        uri: normalizedUri,
        ...(normalizedSessionId ? { sessionId: normalizedSessionId } : {}),
      });
      if (!hostGuard.isCurrent(req)) return;
      setResourcePreview(safeFormatJsonPreview(res, 4000, 2));
    } catch (err) {
      if (!hostGuard.isCurrent(req)) return;
      if (!isStepUpCancelledError(err)) {
        const msg = errMsg(err);
        setErrorText(msg);
        onNotify?.(msg, 'error');
      }
    } finally {
      if (hostGuard.isCurrent(req)) setLoadingResource(false);
    }
  };

  /** Runs a call the app asked for. Without the user's word the level decides, and the question only shows when it needs one. */
  const runToolCall = async (pending: PendingMcpAppToolCall, approved: boolean): Promise<void> => {
    if (!client) {
      setPendingToolCall(pending);
      return;
    }
    if (executingToolRef.current || navigationViolationRef.current) return;
    const req = hostGuard.capture();
    executingToolRef.current = true;
    setExecutingTool(true);
    setErrorText(null);
    const contextToForward = pendingContextUpdateRef.current;
    try {
      const alive = await verifyFrameAlive();
      if (!alive || !hostGuard.isCurrent(req)) return;
      const result = await callWithStepUp<unknown>('mcp.apps.callTool', {
        serverName: serverId,
        toolName: pending.toolName,
        args: pending.toolArgs,
        approved,
        ...(contextToForward !== undefined ? { updateModelContext: contextToForward } : {}),
        ...(normalizedSessionId ? { sessionId: normalizedSessionId } : {}),
      });
      if (!hostGuard.isCurrent(req)) return;
      pendingContextUpdateRef.current = undefined;
      if (pending.requestId !== null) {
        postToFrame({ id: pending.requestId, result });
      }
      pendingToolCallRef.current = null;
      setPendingToolCall(null);
      onNotify?.(`Executed MCP App tool "${pending.toolName}"`, 'success');
    } catch (err) {
      if (!hostGuard.isCurrent(req)) return;
      const msg = errMsg(err);
      if (!approved && msg.includes('Explicit user approval')) {
        setPendingToolCall(pending);
        return;
      }
      if (pending.requestId !== null) {
        postToFrame({ id: pending.requestId, error: { code: -32000, message: msg } });
      }
      pendingToolCallRef.current = null;
      setPendingToolCall(null);
      if (!isStepUpCancelledError(err)) {
        setErrorText(msg);
        onNotify?.(msg, 'error');
      }
    } finally {
      if (hostGuard.isCurrent(req)) {
        executingToolRef.current = false;
        setExecutingTool(false);
      }
    }
  };

  runToolCallRef.current = runToolCall;

  const approvePendingToolCall = async (): Promise<void> => {
    const pending = pendingToolCallRef.current ?? pendingToolCall;
    if (pending && client) await runToolCall(pending, true);
  };

  const denyPendingToolCall = (): void => {
    const pending = pendingToolCallRef.current ?? pendingToolCall;
    if (!pending || executingToolRef.current) return;
    if (pending.requestId !== null) {
      postToFrame({ id: pending.requestId, error: { code: -32001, message: 'User denied MCP App tool call' } });
    }
    pendingToolCallRef.current = null;
    setPendingToolCall(null);
    onNotify?.(`Denied MCP App tool "${pending.toolName}"`, 'info');
  };

  if (!isValidUiUri) {
    return (
      <div className="gv-banner-warn" role="alert" style={{ fontSize: 12 }}>
        Refused MCP App render: resource URI must use the <code>ui://</code> scheme without traversal.
      </div>
    );
  }

  return (
    <div className="gv-card gv-dest-stack" data-testid="mcp-app-frame" style={{ gap: 8 }}>
      <div className="gv-row-between">
        <strong className="gv-row" style={{ gap: 6, fontSize: 12 }}>
          <AppWindow size={13} /> MCP App · <code className="gv-mono">{serverId}</code>
        </strong>
        <div className="gv-row" style={{ gap: 6 }}>
          <span className="gv-pill gv-mono">{resourceUri}</span>
          <button
            type="button"
            className="gv-btn"
            disabled={!client || loadingResource}
            onClick={() => void loadResourceText()}
          >
            <RefreshCw size={11} /> Inspect Resource
          </button>
        </div>
      </div>

      {untrustedContextNotice !== null && (
        <div className="gv-banner-warn" role="status" data-testid="mcp-app-untrusted-notice" style={{ fontSize: 12 }}>
          <div className="gv-row" style={{ gap: 6 }}>
            <ShieldAlert size={13} />
            <strong>Untrusted MCP App Context Update</strong>
          </div>
          <div className="gv-muted" style={{ fontSize: 11, marginTop: 2 }}>
            Context provided via <code>ui/update-model-context</code> is treated as untrusted external content and tracked in session exposure.
          </div>
          <pre className="gv-code" style={{ maxHeight: 100, overflow: 'auto', fontSize: 11, marginTop: 4 }}>
            {untrustedContextNotice}
          </pre>
        </div>
      )}

      {pendingToolCall && (
        <div className="gv-banner-warn" role="alert" data-testid="mcp-app-tool-confirm" style={{ fontSize: 12 }}>
          <strong>Confirm MCP App Tool Call: <code>{pendingToolCall.toolName}</code></strong>
          <pre className="gv-code" style={{ maxHeight: 120, overflow: 'auto', fontSize: 11, marginTop: 4 }}>
            {safeFormatJsonPreview(pendingToolCall.toolArgs, 1200, 2)}
          </pre>
          <div className="gv-row" style={{ gap: 6, marginTop: 6 }}>
            <button
              type="button"
              className="gv-btn gv-btn-accent"
              disabled={executingTool}
              onClick={() => void approvePendingToolCall()}
            >
              {executingTool ? 'Running…' : 'Approve & Run Tool'}
            </button>
            <button
              type="button"
              className="gv-btn gv-btn-danger"
              disabled={executingTool}
              onClick={denyPendingToolCall}
            >
              Deny
            </button>
          </div>
        </div>
      )}

      {errorText && (
        <div className="gv-banner-warn" role="alert" style={{ fontSize: 12 }}>
          {errorText}
        </div>
      )}

      {needsFetchedHtml ? (
        loadingFrameDoc ? (
          <div className="gv-card gv-muted" style={{ fontSize: 12 }}>
            Loading authenticated MCP App resource…
          </div>
        ) : frameHtml !== null && !navigationViolation ? (
          <PageFrame
            frameRef={iframeRef}
            title={`MCP App ${serverId} ${normalizedUri}`}
            html={frameHtml}
            onLoad={handleFrameLoad}
            onLeft={triggerNavigationViolation}
            style={{ width: '100%', minHeight: 240, border: '1px solid var(--gv-border)', borderRadius: 6 }}
          />
        ) : null
      ) : !navigationViolation ? (
        <iframe
          ref={iframeRef}
          title={`MCP App ${serverId} ${normalizedUri}`}
          sandbox="allow-scripts"
          src={frameSrc}
          referrerPolicy="no-referrer"
          onLoad={handleFrameLoad}
          style={{ width: '100%', minHeight: 240, border: '1px solid var(--gv-border)', borderRadius: 6 }}
        />
      ) : null}

      {resourcePreview && (
        <pre className="gv-code" style={{ maxHeight: 180, overflow: 'auto', fontSize: 11 }}>
          {resourcePreview}
        </pre>
      )}

      <StepUpVerificationModal
        open={pendingPrompt !== null}
        prompt={pendingPrompt}
        client={client}
        onCancel={handleCancel}
        onVerified={handleVerified}
      />
    </div>
  );
}
