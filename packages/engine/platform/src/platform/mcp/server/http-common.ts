/**
 * Shared HTTP validation, JSON-RPC 2.0 parsing, Origin DNS-rebinding defense,
 * Accept negotiation, and SSE framing utilities used by both Streamable HTTP
 * (`http-server.ts`) and Legacy 2024-11-05 HTTP+SSE (`http-sse-server.ts`).
 */
import { randomBytes } from 'node:crypto';
import { readTextBodyWithinLimit } from '../../utils/request-body.js';
import {
  SERVED_MCP_PROTOCOL_VERSIONS,
  type JsonRpcNotification,
  type JsonRpcRequest,
  type JsonRpcResponse,
  type OperatorMcpNotificationEmitter,
  type OperatorMcpServer,
} from './stdio-server.js';

export const MAX_HTTP_MCP_BODY_BYTES = 1024 * 1024;
export const MAX_HTTP_MCP_BATCH_SIZE = 64;
export const DEFAULT_MCP_MAX_SESSIONS = 256;
export const DEFAULT_MCP_MAX_SSE_STREAMS = 256;
export const DEFAULT_MCP_MAX_SSE_STREAMS_PER_SESSION = 4;
export const DEFAULT_MCP_SSE_QUEUE_HIGH_WATER_MARK = 64;
export const DEFAULT_MCP_SESSION_TTL_MS = 30 * 60 * 1000;
export const DEFAULT_MCP_HEARTBEAT_INTERVAL_MS = 30_000;
export const DEFAULT_MCP_MAX_REPLAY_EVENTS = 128;

export const SERVED_VERSIONS_SET: ReadonlySet<string> = new Set<string>(SERVED_MCP_PROTOCOL_VERSIONS);
const STRICT_NON_NEGATIVE_INT = /^\d+$/;
const TEXT_ENCODER = new TextEncoder();

/** Either a fixed {@link OperatorMcpServer} or a per-request factory (e.g. carrying per-request auth/principal). */
export type OperatorMcpServerResolver = OperatorMcpServer | ((req: Request) => OperatorMcpServer);

/** Allowed browser `Origin` header values, either static or read dynamically from config per request. */
export type AllowedOriginsOption = ReadonlySet<string> | (() => ReadonlySet<string>);

/** Optional principal/owner binding key so one authenticated caller cannot use another's MCP session id. */
export type OwnerKeyResolver = (req: Request) => string | undefined;

export interface ParsedAcceptPreference {
  readonly jsonQuality: number;
  readonly sseQuality: number;
}

/** Generate a cryptographically random, URL-safe visible-ASCII MCP session identifier (192 bits). */
export function generateMcpSessionId(): string {
  return randomBytes(24).toString('base64url');
}

export function resolveMcpServer(server: OperatorMcpServerResolver, req: Request): OperatorMcpServer {
  return typeof server === 'function' ? server(req) : server;
}

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function isValidJsonRpcId(value: unknown): boolean {
  return value === undefined || typeof value === 'string'
    || (typeof value === 'number' && Number.isFinite(value));
}

export function isJsonRpcObject(value: unknown): value is JsonRpcRequest {
  if (!isPlainRecord(value)) return false;
  if (value['jsonrpc'] !== '2.0') return false;
  if (typeof value['method'] !== 'string' || value['method'].length === 0) return false;
  if (!isValidJsonRpcId(value['id'])) return false;
  if (value['params'] !== undefined && !isPlainRecord(value['params'])) return false;
  return true;
}

export function jsonRpcErrorResponse(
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

function deriveAllowedHosts(allowed: ReadonlySet<string>): ReadonlySet<string> {
  const hosts = new Set<string>();
  for (const origin of allowed) {
    try {
      const parsed = new URL(origin);
      hosts.add(parsed.host.toLowerCase());
      if (parsed.port === '') {
        const defaultPort = parsed.protocol === 'https:' ? '443' : parsed.protocol === 'http:' ? '80' : '';
        if (defaultPort !== '') {
          hosts.add(`${parsed.hostname.toLowerCase()}:${defaultPort}`);
        }
      }
    } catch {
      // Ignore malformed origin entries.
    }
  }
  return hosts;
}

/**
 * Enforce the MCP Streamable HTTP / HTTP+SSE `Origin` & `Host` DNS-rebinding defense.
 * - When `allowedOrigins` is configured and `Origin` is present, requests whose
 *   `Origin` is `"null"` or not in the allowed set are refused with HTTP 403.
 * - When `allowedOrigins` is configured and `Origin` is absent, if a `Host`
 *   header is present it is validated against the hosts derived from
 *   `allowedOrigins`, returning HTTP 403 on mismatch.
 */
export function checkMcpOrigin(
  req: Request,
  allowedOrigins: AllowedOriginsOption | undefined,
): Response | null {
  if (allowedOrigins === undefined) return null;
  const allowed = typeof allowedOrigins === 'function' ? allowedOrigins() : allowedOrigins;
  const origin = req.headers.get('origin');
  if (origin !== null) {
    if (origin === 'null' || !allowed.has(origin)) {
      return jsonRpcErrorResponse(403, -32600, 'Origin not allowed.');
    }
    return null;
  }
  const host = req.headers.get('host');
  if (host !== null) {
    const normalizedHost = host.trim().toLowerCase();
    const allowedHosts = deriveAllowedHosts(allowed);
    if (normalizedHost.length === 0 || !allowedHosts.has(normalizedHost)) {
      return jsonRpcErrorResponse(403, -32600, 'Host not allowed.');
    }
  }
  return null;
}

/**
 * Resolve the caller's principal/owner key. When `resolveOwnerKey` is
 * configured, fails closed with HTTP 401 if no owner key can be resolved.
 */
export function resolveRequiredOwnerKey(
  req: Request,
  resolveOwnerKey: OwnerKeyResolver | undefined,
): { readonly ok: true; readonly ownerKey: string | undefined } | { readonly ok: false; readonly response: Response } {
  if (resolveOwnerKey === undefined) {
    return { ok: true, ownerKey: undefined };
  }
  const ownerKey = resolveOwnerKey(req);
  if (ownerKey === undefined || ownerKey.trim().length === 0) {
    return {
      ok: false,
      response: jsonRpcErrorResponse(401, -32600, 'Authentication required.'),
    };
  }
  return { ok: true, ownerKey };
}

/**
 * Validate `Content-Type: application/json`, strict `Content-Length`, bounded
 * body size (`maxBodyBytes`), and JSON syntax. Returns the parsed JSON value or
 * an error `Response` (`415`, `400`, or `413`).
 */
export async function readAndParseJsonRpcBody(
  req: Request,
  maxBodyBytes: number,
): Promise<unknown | Response> {
  const contentType = req.headers.get('content-type')?.toLowerCase() ?? '';
  const mediaTypeEssence = contentType.split(';', 1)[0]?.trim() ?? '';
  if (mediaTypeEssence !== 'application/json') {
    return jsonRpcErrorResponse(415, -32600, 'Content-Type must be application/json.');
  }

  const declaredLength = req.headers.get('content-length');
  if (declaredLength !== null && !STRICT_NON_NEGATIVE_INT.test(declaredLength.trim())) {
    return jsonRpcErrorResponse(400, -32600, 'Invalid Content-Length header.');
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

  try {
    return JSON.parse(rawText) as unknown;
  } catch {
    return jsonRpcErrorResponse(400, -32700, 'Parse error: invalid JSON.');
  }
}

export async function safeHandleMcpRequest(
  server: OperatorMcpServer,
  item: JsonRpcRequest,
  notify?: OperatorMcpNotificationEmitter,
): Promise<JsonRpcResponse | null> {
  try {
    return await server.handleRequest(item, notify ? { notify } : undefined);
  } catch {
    if (item.id === undefined) return null;
    return {
      jsonrpc: '2.0',
      id: item.id,
      error: { code: -32603, message: 'Internal server error.' },
    };
  }
}

export function buildNotificationPayload(
  method: string,
  params?: Record<string, unknown>,
): JsonRpcNotification {
  return params !== undefined
    ? { jsonrpc: '2.0', method, params }
    : { jsonrpc: '2.0', method };
}

/** Format a single Server-Sent Events frame with optional `id` and `event` fields. */
export function formatSseFrame(options: {
  readonly id?: string | undefined;
  readonly event?: string | undefined;
  readonly data: string;
}): string {
  const lines: string[] = [];
  if (options.id !== undefined) {
    lines.push(`id: ${options.id.replace(/[\r\n]/g, '')}`);
  }
  if (options.event !== undefined) {
    lines.push(`event: ${options.event.replace(/[\r\n]/g, '')}`);
  }
  for (const dataLine of options.data.split(/\r\n|\n|\r/)) {
    lines.push(`data: ${dataLine}`);
  }
  return `${lines.join('\n')}\n\n`;
}

export function encodeSseChunk(frame: string): Uint8Array {
  return TEXT_ENCODER.encode(frame);
}

/**
 * Parse an HTTP `Accept` header for explicit `application/json` and
 * `text/event-stream` quality values (q-factors in `[0, 1]`).
 */
export function parseAcceptHeader(acceptHeader: string | null): ParsedAcceptPreference {
  if (!acceptHeader || acceptHeader.trim().length === 0) {
    return { jsonQuality: 1, sseQuality: 0 };
  }
  let jsonQuality = 0;
  let sseQuality = 0;
  let sawExplicitJson = false;
  let sawExplicitSse = false;
  for (const rawRange of acceptHeader.split(',')) {
    const parts = rawRange.split(';').map((part) => part.trim()).filter((part) => part.length > 0);
    const mediaType = parts[0]?.toLowerCase();
    if (!mediaType) continue;
    let q = 1;
    for (let i = 1; i < parts.length; i += 1) {
      const param = parts[i]!;
      const eqIdx = param.indexOf('=');
      if (eqIdx === -1) continue;
      const key = param.slice(0, eqIdx).trim().toLowerCase();
      if (key !== 'q') continue;
      const parsedQ = Number(param.slice(eqIdx + 1).trim());
      if (Number.isFinite(parsedQ)) {
        q = Math.max(0, Math.min(1, parsedQ));
      }
    }
    if (mediaType === 'application/json') {
      sawExplicitJson = true;
      if (q > jsonQuality) jsonQuality = q;
    } else if (mediaType === 'text/event-stream') {
      sawExplicitSse = true;
      if (q > sseQuality) sseQuality = q;
    }
  }
  if (!sawExplicitJson && !sawExplicitSse) {
    return { jsonQuality: 1, sseQuality: 0 };
  }
  return { jsonQuality, sseQuality };
}
