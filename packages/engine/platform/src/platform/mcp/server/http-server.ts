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
import { readTextBodyWithinLimit } from '../../utils/request-body.js';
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
const STRICT_NON_NEGATIVE_INT = /^\d+$/;

export interface StreamableHttpMcpHandlerOptions {
  /** Maximum accepted request payload in bytes. Defaults to 1 MiB. */
  readonly maxBodyBytes?: number | undefined;
  /** Maximum JSON-RPC batch size. Defaults to 64. */
  readonly maxBatchSize?: number | undefined;
  /**
   * Allowed browser `Origin` header values. When provided, requests carrying an
   * `Origin` header not in this set (or `"null"`) are refused with `403` to
   * defend against DNS-rebinding / cross-origin browser requests to loopback
   * MCP endpoints per the MCP Streamable HTTP specification.
   */
  readonly allowedOrigins?: ReadonlySet<string> | undefined;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isValidJsonRpcId(value: unknown): boolean {
  return value === undefined || value === null || typeof value === 'string'
    || (typeof value === 'number' && Number.isFinite(value));
}

function isJsonRpcObject(value: unknown): value is JsonRpcRequest {
  if (!isPlainRecord(value)) return false;
  if (value['jsonrpc'] !== '2.0') return false;
  if (typeof value['method'] !== 'string' || value['method'].length === 0) return false;
  if (!isValidJsonRpcId(value['id'])) return false;
  if (value['params'] !== undefined && !isPlainRecord(value['params'])) return false;
  return true;
}

function negotiatedVersionHeader(req: Request, responses: readonly JsonRpcResponse[]): string {
  for (const resp of responses) {
    const res = resp.result;
    if (isPlainRecord(res)) {
      const pv = res['protocolVersion'];
      if (typeof pv === 'string' && SERVED_VERSIONS_SET.has(pv)) return pv;
    }
  }
  const reqVer = req.headers.get('mcp-protocol-version')?.trim();
  if (reqVer && SERVED_VERSIONS_SET.has(reqVer)) return reqVer;
  return DEFAULT_MCP_PROTOCOL_VERSION;
}

function jsonRpcErrorResponse(
  status: number,
  code: number,
  message: string,
  extraHeaders?: Record<string, string>,
): Response {
  return new Response(
    JSON.stringify({ jsonrpc: '2.0', id: null, error: { code, message } }),
    { status, headers: { 'Content-Type': 'application/json', ...extraHeaders } },
  );
}

async function safeHandleRequest(server: OperatorMcpServer, item: JsonRpcRequest): Promise<JsonRpcResponse | null> {
  try {
    return await server.handleRequest(item);
  } catch {
    if (item.id === undefined) return null;
    return {
      jsonrpc: '2.0',
      id: item.id,
      error: { code: -32603, message: 'Internal server error.' },
    };
  }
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
  const allowedOrigins = options.allowedOrigins;

  return async (req: Request): Promise<Response> => {
    if (allowedOrigins !== undefined) {
      const origin = req.headers.get('origin');
      if (origin !== null && (origin === 'null' || !allowedOrigins.has(origin))) {
        return jsonRpcErrorResponse(403, -32600, 'Origin not allowed.');
      }
    }

    if (req.method === 'DELETE') {
      return new Response(null, { status: 204 });
    }
    if (req.method !== 'POST') {
      return new Response(JSON.stringify({ error: 'Method Not Allowed. Use POST /mcp for JSON-RPC requests.' }), {
        status: 405,
        headers: { 'Content-Type': 'application/json', Allow: 'POST, DELETE' },
      });
    }

    const reqProtoVer = req.headers.get('mcp-protocol-version');
    if (reqProtoVer !== null) {
      const trimmedVer = reqProtoVer.trim();
      if (!SERVED_VERSIONS_SET.has(trimmedVer)) {
        return jsonRpcErrorResponse(
          400,
          -32600,
          `Unsupported MCP-Protocol-Version "${trimmedVer}". Supported: ${SERVED_MCP_PROTOCOL_VERSIONS.join(', ')}.`,
        );
      }
    }

    const contentType = req.headers.get('content-type')?.toLowerCase() ?? '';
    if (!contentType.includes('application/json')) {
      return jsonRpcErrorResponse(415, -32600, 'Content-Type must be application/json.');
    }

    const declaredLength = req.headers.get('content-length');
    if (declaredLength !== null) {
      const trimmedLen = declaredLength.trim();
      if (!STRICT_NON_NEGATIVE_INT.test(trimmedLen)) {
        return jsonRpcErrorResponse(400, -32600, 'Invalid Content-Length header.');
      }
      if (Number(trimmedLen) > maxBodyBytes) {
        return jsonRpcErrorResponse(413, -32600, `Request body exceeds ${maxBodyBytes} bytes.`);
      }
    }

    let rawText: string;
    try {
      const bodyResult = await readTextBodyWithinLimit(req, maxBodyBytes);
      if (bodyResult instanceof Response) {
        return jsonRpcErrorResponse(413, -32600, `Request body exceeds ${maxBodyBytes} bytes.`);
      }
      rawText = bodyResult;
    } catch {
      return jsonRpcErrorResponse(400, -32700, 'Failed to read request body.');
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      return jsonRpcErrorResponse(400, -32700, 'Parse error: invalid JSON.');
    }

    if (Array.isArray(parsed)) {
      if (parsed.length === 0 || parsed.length > maxBatchSize) {
        return jsonRpcErrorResponse(400, -32600, `Invalid JSON-RPC batch size (1..${maxBatchSize}).`);
      }
      const responses: JsonRpcResponse[] = [];
      for (const item of parsed) {
        if (req.signal.aborted) break;
        if (!isJsonRpcObject(item)) {
          responses.push({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid JSON-RPC 2.0 request object.' } });
          continue;
        }
        const reply = await safeHandleRequest(server, item);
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
      return jsonRpcErrorResponse(400, -32600, 'Invalid JSON-RPC 2.0 request object.');
    }

    const reply = await safeHandleRequest(server, parsed);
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
