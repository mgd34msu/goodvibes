import { useEffect, useRef, useState } from 'react';
import { AppWindow, RefreshCw, ShieldAlert } from 'lucide-react';
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import { errMsg } from '../lib/rpc-helpers.ts';
import { safeAtob } from '../lib/safe-browser.ts';
import { useHostEpoch } from '../lib/use-host-epoch.ts';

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

/**
 * Build the opaque-origin daemon route for an MCP App `ui://` iframe.
 * Always produces `/api/mcp/apps/<serverId>?uri=<encodedUri>` (or rooted on validated http(s) base).
 */
export function buildMcpAppFrameUrl(
  httpBaseUrl: string | undefined,
  serverId: string,
  resourceUri: string,
): string {
  const path = `/api/mcp/apps/${encodeURIComponent(serverId)}?uri=${encodeURIComponent(resourceUri)}`;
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

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return val !== null && typeof val === 'object' && !Array.isArray(val);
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
    const decoded = safeAtob(preferred.blob.replace(/\s+/g, ''));
    if (decoded !== null) {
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
 * - Loads `ui://` HTML via authenticated `mcp.apps.readResource` into opaque-origin `srcDoc` so Tauri,
 *   cross-origin Bearer hosts, and E2EE Relay connections never fail with 401.
 * - Mediates `postMessage` JSON-RPC bridge calling `mcp.apps.readResource`, `mcp.apps.callTool`, and `mcp.apps.updateModelContext`.
 * - Requires explicit user confirmation (`approved: true`) before executing any tool call requested by the iframe.
 * - Records untrusted `ui/update-model-context` updates in daemon exposure/taint state and displays a notice.
 */
export function McpAppFrame(props: McpAppFrameProps) {
  const { client, serverId, resourceUri, sessionId, httpBaseUrl, onNotify } = props;
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const pendingContextUpdateRef = useRef<unknown>(undefined);
  const [pendingToolCall, setPendingToolCall] = useState<PendingMcpAppToolCall | null>(null);
  const [untrustedContextNotice, setUntrustedContextNotice] = useState<string | null>(null);
  const [resourcePreview, setResourcePreview] = useState<string>('');
  const [frameSrcDoc, setFrameSrcDoc] = useState<string | null>(null);
  const [loadingFrameDoc, setLoadingFrameDoc] = useState(false);
  const [loadingResource, setLoadingResource] = useState(false);
  const [executingTool, setExecutingTool] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);

  const normalizedUri = resourceUri.trim();
  const isValidUiUri = normalizedUri.startsWith('ui://') && !normalizedUri.includes('..');
  const frameSrc = isValidUiUri ? buildMcpAppFrameUrl(httpBaseUrl, serverId, normalizedUri) : '';

  const hostGuard = useHostEpoch(client, `${serverId}:${normalizedUri}:${sessionId ?? ''}`, () => {
    pendingContextUpdateRef.current = undefined;
    setPendingToolCall(null);
    setUntrustedContextNotice(null);
    setResourcePreview('');
    setFrameSrcDoc(null);
    setLoadingFrameDoc(false);
    setLoadingResource(false);
    setExecutingTool(false);
    setErrorText(null);
  });

  useEffect(() => {
    if (!client || !isValidUiUri) {
      setFrameSrcDoc(null);
      setLoadingFrameDoc(false);
      return;
    }
    const req = hostGuard.capture();
    setLoadingFrameDoc(true);
    setErrorText(null);
    void client.call<unknown>('mcp.apps.readResource', {
      serverName: serverId,
      uri: normalizedUri,
      ...(sessionId ? { sessionId } : {}),
    }).then((res) => {
      if (!hostGuard.isCurrent(req)) return;
      const html = extractMcpAppHtmlFromResource(res);
      if (html !== null) {
        setFrameSrcDoc(html);
      } else {
        setFrameSrcDoc('<p>MCP App resource returned no renderable HTML content.</p>');
      }
    }).catch((err) => {
      if (!hostGuard.isCurrent(req)) return;
      const msg = errMsg(err);
      setFrameSrcDoc(null);
      setErrorText(msg);
      onNotify?.(msg, 'error');
    }).finally(() => {
      if (hostGuard.isCurrent(req)) setLoadingFrameDoc(false);
    });
  }, [client, hostGuard, isValidUiUri, normalizedUri, onNotify, serverId, sessionId]);

  const postToFrame = (payload: Record<string, unknown>): void => {
    const win = iframeRef.current?.contentWindow;
    if (!win) return;
    // Sandboxed iframe without allow-same-origin has opaque origin 'null'
    win.postMessage({ jsonrpc: '2.0', ...payload }, '*');
  };

  useEffect(() => {
    if (!isValidUiUri) return undefined;
    const onMessage = (ev: MessageEvent): void => {
      const frameWin = iframeRef.current?.contentWindow;
      if (!frameWin || ev.source !== frameWin) return;
      // Enforce opaque sandboxed origin
      if (ev.origin !== 'null') return;
      if (!isPlainRecord(ev.data)) return;
      const msg = ev.data;
      if (msg['jsonrpc'] !== '2.0' || typeof msg['method'] !== 'string') return;
      const method = msg['method'];
      const idRaw = msg['id'];
      const requestId = typeof idRaw === 'string' || typeof idRaw === 'number' ? idRaw : null;
      const params = isPlainRecord(msg['params']) ? msg['params'] : {};

      if (method === 'ui/initialize') {
        if (requestId !== null) {
          postToFrame({
            id: requestId,
            result: {
              protocolVersion: '2026-01-26',
              hostInfo: { name: 'goodvibes-web', version: '4.1' },
              capabilities: { resources: true, tools: true, modelContext: true },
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
        const req = hostGuard.capture();
        void client.call('mcp.apps.readResource', {
          serverName: serverId,
          uri,
          ...(sessionId ? { sessionId } : {}),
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
        // Require explicit user confirmation before executing any MCP App tool call
        setPendingToolCall({ requestId, toolName, toolArgs });
        return;
      }

      if (method === 'ui/update-model-context') {
        const rawContext = params['content'] ?? params;
        const contentPreview = typeof rawContext === 'string'
          ? rawContext.slice(0, 600)
          : JSON.stringify(rawContext).slice(0, 600);
        setUntrustedContextNotice(contentPreview);
        pendingContextUpdateRef.current = rawContext;
        if (!client) {
          if (requestId !== null) {
            postToFrame({ id: requestId, error: { code: -32000, message: 'Daemon client disconnected' } });
          }
          return;
        }
        const req = hostGuard.capture();
        void client.call('mcp.apps.updateModelContext', {
          serverName: serverId,
          uri: normalizedUri,
          sessionId: sessionId || 'mcp-apps',
          context: rawContext,
        }).then(() => {
          if (!hostGuard.isCurrent(req)) return;
          if (requestId !== null) {
            postToFrame({ id: requestId, result: { accepted: true, markedUntrusted: true } });
          }
        }).catch((err) => {
          if (!hostGuard.isCurrent(req)) return;
          const msg = errMsg(err);
          setErrorText(msg);
          if (requestId !== null) {
            postToFrame({ id: requestId, error: { code: -32000, message: msg } });
          }
        });
        return;
      }

      if (requestId !== null) {
        postToFrame({ id: requestId, error: { code: -32601, message: `Unsupported MCP App bridge method: ${method}` } });
      }
    };

    window.addEventListener('message', onMessage);
    return () => {
      window.removeEventListener('message', onMessage);
    };
  }, [client, hostGuard, serverId, normalizedUri, sessionId, isValidUiUri]);

  const loadResourceText = async (): Promise<void> => {
    if (!client || !isValidUiUri || loadingResource) return;
    const req = hostGuard.capture();
    setLoadingResource(true);
    setErrorText(null);
    try {
      const res = await client.call<unknown>('mcp.apps.readResource', {
        serverName: serverId,
        uri: normalizedUri,
        ...(sessionId ? { sessionId } : {}),
      });
      if (!hostGuard.isCurrent(req)) return;
      setResourcePreview(JSON.stringify(res, null, 2).slice(0, 4000));
    } catch (err) {
      if (!hostGuard.isCurrent(req)) return;
      const msg = errMsg(err);
      setErrorText(msg);
      onNotify?.(msg, 'error');
    } finally {
      if (hostGuard.isCurrent(req)) setLoadingResource(false);
    }
  };

  const approvePendingToolCall = async (): Promise<void> => {
    const pending = pendingToolCall;
    if (!pending || !client || executingTool) return;
    const req = hostGuard.capture();
    setExecutingTool(true);
    setErrorText(null);
    const contextToForward = pendingContextUpdateRef.current;
    try {
      const result = await client.call<unknown>('mcp.apps.callTool', {
        serverName: serverId,
        toolName: pending.toolName,
        args: pending.toolArgs,
        approved: true,
        ...(contextToForward !== undefined ? { updateModelContext: contextToForward } : {}),
        ...(sessionId ? { sessionId } : {}),
      });
      if (!hostGuard.isCurrent(req)) return;
      pendingContextUpdateRef.current = undefined;
      if (pending.requestId !== null) {
        postToFrame({ id: pending.requestId, result });
      }
      setPendingToolCall(null);
      onNotify?.(`Executed MCP App tool "${pending.toolName}"`, 'success');
    } catch (err) {
      if (!hostGuard.isCurrent(req)) return;
      const msg = errMsg(err);
      if (pending.requestId !== null) {
        postToFrame({ id: pending.requestId, error: { code: -32000, message: msg } });
      }
      setPendingToolCall(null);
      setErrorText(msg);
      onNotify?.(msg, 'error');
    } finally {
      if (hostGuard.isCurrent(req)) setExecutingTool(false);
    }
  };

  const denyPendingToolCall = (): void => {
    const pending = pendingToolCall;
    if (!pending) return;
    if (pending.requestId !== null) {
      postToFrame({ id: pending.requestId, error: { code: -32001, message: 'User denied MCP App tool call' } });
    }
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
            {JSON.stringify(pendingToolCall.toolArgs, null, 2).slice(0, 1200)}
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

      {client ? (
        loadingFrameDoc ? (
          <div className="gv-card gv-muted" style={{ fontSize: 12 }}>
            Loading authenticated MCP App resource…
          </div>
        ) : frameSrcDoc !== null ? (
          <iframe
            ref={iframeRef}
            title={`MCP App ${serverId} ${normalizedUri}`}
            sandbox="allow-scripts"
            srcDoc={frameSrcDoc}
            referrerPolicy="no-referrer"
            style={{ width: '100%', minHeight: 240, border: '1px solid var(--gv-border)', borderRadius: 6 }}
          />
        ) : null
      ) : (
        <iframe
          ref={iframeRef}
          title={`MCP App ${serverId} ${normalizedUri}`}
          sandbox="allow-scripts"
          src={frameSrc}
          referrerPolicy="no-referrer"
          style={{ width: '100%', minHeight: 240, border: '1px solid var(--gv-border)', borderRadius: 6 }}
        />
      )}

      {resourcePreview && (
        <pre className="gv-code" style={{ maxHeight: 180, overflow: 'auto', fontSize: 11 }}>
          {resourcePreview}
        </pre>
      )}
    </div>
  );
}
