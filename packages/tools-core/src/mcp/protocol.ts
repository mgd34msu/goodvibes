/**
 * MCP protocol revision matrix, routing headers, and session-ID validators covering all 5
 * supported revisions (`2026-07-28`, `2025-11-25`, `2025-06-18`, `2025-03-26`, `2024-11-05`),
 * lifted from `main@0793f5bee:platform/mcp/{protocol,http-headers}.ts`.
 */

export const MCP_PROTOCOL_VERSIONS = [
  '2026-07-28',
  '2025-11-25',
  '2025-06-18',
  '2025-03-26',
  '2024-11-05',
] as const;

export type McpProtocolVersion = (typeof MCP_PROTOCOL_VERSIONS)[number];

export const LATEST_MCP_PROTOCOL_VERSION: McpProtocolVersion = '2026-07-28';
export const DEFAULT_LEGACY_HANDSHAKE_VERSION: McpProtocolVersion = '2025-11-25';

export const MCP_ERROR_CODES = {
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
  RESOURCE_NOT_FOUND: -32002,
  HEADER_MISMATCH: -32020,
  MISSING_CLIENT_CAPABILITY: -32021,
  UNSUPPORTED_PROTOCOL_VERSION: -32022,
} as const;

export const NAMED_MCP_METHODS: Readonly<Record<string, 'name' | 'uri'>> = {
  'tools/call': 'name',
  'prompts/get': 'name',
  'resources/read': 'uri',
};

export const MCP_META_PROTOCOL_VERSION_KEY = 'io.modelcontextprotocol/protocolVersion';

export const MCP_SESSION_ID_RE = /^[\x21-\x7e]+$/;

export function isSupportedMcpProtocolVersion(version: string): version is McpProtocolVersion {
  return (MCP_PROTOCOL_VERSIONS as readonly string[]).includes(version);
}

export function isStatelessMcpVersion(version: McpProtocolVersion): boolean {
  return version === '2026-07-28';
}

export function supportsProtocolVersionHeader(version: McpProtocolVersion): boolean {
  return version === '2026-07-28' || version === '2025-11-25' || version === '2025-06-18';
}

/** Batch requests are forbidden starting with MCP `2025-06-18`. */
export function allowsMcpBatchRequests(version: McpProtocolVersion): boolean {
  return version === '2025-03-26' || version === '2024-11-05';
}

export function validateMcpSessionId(sessionId: string | null | undefined): string | undefined {
  if (!sessionId) return undefined;
  const trimmed = sessionId.trim();
  if (!trimmed || trimmed.length > 256 || !MCP_SESSION_ID_RE.test(trimmed)) return undefined;
  return trimmed;
}

/**
 * Encode a routing header value per MCP `2026-07-28` (`=?base64?...?=` for non-ASCII, control chars,
 * leading/trailing HTTP OWS whitespace, or values colliding with the `=?base64?` prefix).
 */
export function encodeMcpRoutingHeaderValue(value: string): string {
  const hasEdgeWhitespace =
    value.length > 0
    && (value.startsWith(' ') || value.endsWith(' ') || value.startsWith('\t') || value.endsWith('\t'));
  if (!hasEdgeWhitespace && /^[\x20-\x7e]*$/.test(value) && !value.startsWith('=?base64?')) {
    return value;
  }
  return `=?base64?${Buffer.from(value, 'utf8').toString('base64')}?=`;
}

export function decodeMcpRoutingHeaderValue(headerVal: string): string {
  const m = /^=\?base64\?([A-Za-z0-9+/=]+)\?=$/.exec(headerVal.trim());
  if (!m) return headerVal;
  return Buffer.from(m[1]!, 'base64').toString('utf8');
}

function setHeaderCaseInsensitive(headers: Record<string, string>, name: string, value: string): void {
  const lower = name.toLowerCase();
  for (const existing of Object.keys(headers)) {
    if (existing.toLowerCase() === lower && existing !== name) {
      delete headers[existing];
    }
  }
  headers[name] = value;
}

export function buildMcpRequestHeaders(options: {
  readonly protocolVersion: McpProtocolVersion;
  readonly method?: string | undefined;
  readonly name?: string | undefined;
  readonly params?: Readonly<Record<string, string>> | undefined;
  readonly sessionId?: string | undefined;
  readonly acceptSse?: boolean | undefined;
  readonly extraHeaders?: Readonly<Record<string, string>> | undefined;
}): Record<string, string> {
  const headers: Record<string, string> = {};
  setHeaderCaseInsensitive(headers, 'Content-Type', 'application/json');
  setHeaderCaseInsensitive(
    headers,
    'Accept',
    options.acceptSse === false ? 'application/json' : 'application/json, text/event-stream',
  );
  if (options.extraHeaders) {
    for (const [k, v] of Object.entries(options.extraHeaders)) {
      if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
      setHeaderCaseInsensitive(headers, k, v);
    }
  }
  if (supportsProtocolVersionHeader(options.protocolVersion)) {
    setHeaderCaseInsensitive(headers, 'MCP-Protocol-Version', options.protocolVersion);
  }
  if (isStatelessMcpVersion(options.protocolVersion)) {
    if (options.method) setHeaderCaseInsensitive(headers, 'Mcp-Method', encodeMcpRoutingHeaderValue(options.method));
    if (options.name) setHeaderCaseInsensitive(headers, 'Mcp-Name', encodeMcpRoutingHeaderValue(options.name));
    if (options.params) {
      for (const [k, v] of Object.entries(options.params)) {
        if (/^[A-Za-z0-9_-]+$/.test(k)) {
          setHeaderCaseInsensitive(headers, `Mcp-Param-${k}`, encodeMcpRoutingHeaderValue(v));
        }
      }
    }
  }
  if (options.sessionId) {
    setHeaderCaseInsensitive(headers, 'Mcp-Session-Id', options.sessionId);
  }
  return headers;
}

export function buildStatelessClientMeta(options: {
  readonly protocolVersion: McpProtocolVersion;
  readonly clientInfo: { readonly name: string; readonly version: string };
  readonly clientCapabilities: Record<string, unknown>;
}): Record<string, unknown> {
  return {
    'io.modelcontextprotocol/protocolVersion': options.protocolVersion,
    'io.modelcontextprotocol/clientInfo': options.clientInfo,
    'io.modelcontextprotocol/clientCapabilities': options.clientCapabilities,
  };
}
