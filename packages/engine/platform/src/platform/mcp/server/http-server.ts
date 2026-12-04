/**
 * Streamable HTTP MCP server transport (`POST /mcp`, `DELETE /mcp`) over the
 * transport-agnostic {@link OperatorMcpServer} protocol core.
 *
 * Implements MCP Streamable HTTP (`2026-07-28` stateless `server/discover` +
 * `resources/templates/list`, plus `2025-06-18`, `2025-03-26`, and `2024-11-05`
 * `initialize`):
 * - `POST /mcp`: accepts a JSON-RPC 2.0 request or bounded batch (up to 64
 *   items, 1 MiB max body), invokes `server.handleRequest(...)`, returns `202`
 *   for pure notifications or `200 application/json` with `MCP-Protocol-Version`.
 * - `DELETE /mcp`: stateless session termination acknowledgment (`204`).
 * - Any other method: `405 Method Not Allowed` with `Allow: POST, DELETE`.
 */
import {
  DEFAULT_MCP_PROTOCOL_VERSION,
  SERVED_MCP_PROTOCOL_VERSIONS,
  type JsonRpcRequest,
  type JsonRpcResponse,
  type OperatorMcpServer,
} from './stdio-server.js';

const MAX_HTTP_MCP_BODY_BYTES = 1024 * 1024;
const MAX_HTTP_MCP_BATCH_SIZE = 64;
const SERVED_VERSIONS_SET = new Set<string>(SERVED_MCP_PROTOCOL_VERSIONS);

export interface StreamableHttpMcpHandlerOptions {
  /** Maximum accepted request payload in bytes. Defaults to 1 MiB. */
  readonly maxBodyBytes?: number | undefined;
  /** Maximum JSON-RPC batch size. Defaults to 64. */
  readonly maxBatchSize?: number | undefined;
}

function isJsonRpcObject(value: unknown): value is JsonRpcRequest {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return record['jsonrpc'] === '2.0' && typeof record['method'] === 'string' && record['method'].length > 0;
}

function negotiatedVersionHeader(req: Request, responses: readonly JsonRpcResponse[]): string {
  for (const resp of responses) {
    const res = resp.result;
    if (res && typeof res === 'object' && !Array.isArray(res)) {
      const pv = (res as Record<string, unknown>)['protocolVersion'];
      if (typeof pv === 'string' && SERVED_VERSIONS_SET.has(pv)) return pv;
    }
  }
  const reqVer = req.headers.get('mcp-protocol-version')?.trim();
  if (reqVer && SERVED_VERSIONS_SET.has(reqVer)) return reqVer;
  return DEFAULT_MCP_PROTOCOL_VERSION;
}

/**
 * Create a Fetch-API `Request -> Response` handler serving an
 * {@link OperatorMcpServer} over Streamable HTTP.
 */
export function createStreamableHttpMcpHandler(
  server: OperatorMcpServer,
  options: StreamableHttpMcpHandlerOptions = {},
): (req: Request) => Promise<Response> {
  const maxBodyBytes = options.maxBodyBytes ?? MAX_HTTP_MCP_BODY_BYTES;
  const maxBatchSize = options.maxBatchSize ?? MAX_HTTP_MCP_BATCH_SIZE;

  return async (req: Request): Promise<Response> => {
    if (req.method === 'DELETE') {
      return new Response(null, { status: 204 });
    }
    if (req.method !== 'POST') {
      return new Response(JSON.stringify({ error: 'Method Not Allowed. Use POST /mcp for JSON-RPC requests.' }), {
        status: 405,
        headers: { 'Content-Type': 'application/json', Allow: 'POST, DELETE' },
      });
    }

    const contentType = req.headers.get('content-type')?.toLowerCase() ?? '';
    if (!contentType.includes('application/json')) {
      return new Response(
        JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Content-Type must be application/json.' } }),
        { status: 415, headers: { 'Content-Type': 'application/json' } },
      );
    }

    const declaredLength = req.headers.get('content-length');
    if (declaredLength !== null && Number(declaredLength) > maxBodyBytes) {
      return new Response(
        JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32600, message: `Request body exceeds ${maxBodyBytes} bytes.` } }),
        { status: 413, headers: { 'Content-Type': 'application/json' } },
      );
    }

    let rawBytes: Uint8Array;
    try {
      rawBytes = new Uint8Array(await req.arrayBuffer());
    } catch {
      return new Response(
        JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Failed to read request body.' } }),
        { status: 400, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (rawBytes.byteLength > maxBodyBytes) {
      return new Response(
        JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32600, message: `Request body exceeds ${maxBodyBytes} bytes.` } }),
        { status: 413, headers: { 'Content-Type': 'application/json' } },
      );
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(new TextDecoder().decode(rawBytes));
    } catch {
      return new Response(
        JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error: invalid JSON.' } }),
        { status: 400, headers: { 'Content-Type': 'application/json' } },
      );
    }

    if (Array.isArray(parsed)) {
      if (parsed.length === 0 || parsed.length > maxBatchSize) {
        return new Response(
          JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32600, message: `Invalid JSON-RPC batch size (1..${maxBatchSize}).` } }),
          { status: 400, headers: { 'Content-Type': 'application/json' } },
        );
      }
      const responses: JsonRpcResponse[] = [];
      for (const item of parsed) {
        if (!isJsonRpcObject(item)) {
          responses.push({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid JSON-RPC 2.0 request object.' } });
          continue;
        }
        const reply = await server.handleRequest(item);
        if (reply !== null) responses.push(reply);
      }
      if (responses.length === 0) {
        return new Response(null, {
          status: 202,
          headers: { 'MCP-Protocol-Version': negotiatedVersionHeader(req, []) },
        });
      }
      return new Response(JSON.stringify(responses), {
        status: 200,
        headers: {
          'Content-Type': 'application/json',
          'MCP-Protocol-Version': negotiatedVersionHeader(req, responses),
        },
      });
    }

    if (!isJsonRpcObject(parsed)) {
      return new Response(
        JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid JSON-RPC 2.0 request object.' } }),
        { status: 400, headers: { 'Content-Type': 'application/json' } },
      );
    }

    const reply = await server.handleRequest(parsed);
    if (reply === null) {
      return new Response(null, {
        status: 202,
        headers: { 'MCP-Protocol-Version': negotiatedVersionHeader(req, []) },
      });
    }
    return new Response(JSON.stringify(reply), {
      status: 200,
      headers: {
        'Content-Type': 'application/json',
        'MCP-Protocol-Version': negotiatedVersionHeader(req, [reply]),
      },
    });
  };
}
