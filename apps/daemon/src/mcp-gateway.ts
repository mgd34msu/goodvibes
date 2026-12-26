import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { PermissionMode, RiskClass, ToolActivitySummary } from '@goodvibes/contracts';
import type { DriverMcpServerSpec } from '@goodvibes/driver-core';
import { extractOutgoingTaintSpecForTool } from '@goodvibes/policy';
import { parseJsonExactly } from '@goodvibes/redaction';
import {
  assertNoUnconsumedSecretRefs,
  mcpFiles,
  parseToolInput,
  toolFailureText,
  type McpReadResourceResult,
  type McpResourceContentItem,
} from '@goodvibes/tools-core';
import { keepForProgram } from './attachment-files.ts';
import {
  assertPrincipalCanAccessSession,
  FORWARDING_HEADERS,
  hasRelayedHeader,
  isAdminPrincipal,
  isLoopbackAddress,
  isLoopbackHostName,
  isPeerPrincipal,
  isRestrictedDevicePrincipal,
  isSessionScopedPrincipal,
  parseHostHeaderHostname,
  reclampSessionCeilingForLiveGlobal,
} from './auth-principals.ts';
import type { DaemonContext, McpClientEntry } from './daemon-context.ts';
import { GatewayCalls, type GatewayCallContext } from './mcp-gateway-calls.ts';
import { MCP_RESTART_WAIT_MS } from './mcp-manager.ts';
import type { HttpRequestContext } from './http/loopback-uid.ts';
import { BodyTooLargeError, readBoundedRequestText, type HttpRequestHelpers } from './http/shared.ts';
import {
  hardenMcpAppServedHtml,
  MAX_SANDBOXED_HTML_BYTES,
  MCP_APPS_OPAQUE_CSP,
  SandboxedHtmlHardeningError,
  SandboxedHtmlTooLargeError,
} from './mcp-app-html.ts';
import { folderWithoutChat } from './mcp-pages.ts';
import { projectFolderOf } from './work-project.ts';

// ---------------------------------------------------------------------------
// Upstream MCP Gateway (`/mcp/up/:name`) & Opaque-Origin MCP Apps Route
// ---------------------------------------------------------------------------

export const MCP_GATEWAY_TOKEN_PREFIX = 'gv_mcpgw_';
export { MCP_APPS_OPAQUE_CSP };
const MAX_GATEWAY_BODY_BYTES = 1024 * 1024;
export const MAX_APP_HTML_BYTES = MAX_SANDBOXED_HTML_BYTES;
export const MAX_MCP_SSE_PENDING_EVENTS = 256;
export const MAX_MCP_SSE_PENDING_BYTES = 4 * 1024 * 1024;
export const MAX_MCP_SSE_STREAMS_PER_SESSION = 16;
const VALID_SERVER_NAME_RE = /^[A-Za-z0-9._-]{1,64}$/;

export interface ReadBoundedMcpResourceOk {
  readonly ok: true;
  readonly contents: readonly McpResourceContentItem[];
  readonly decodedTexts: readonly string[];
}

export interface ReadBoundedMcpResourceErr {
  readonly ok: false;
  readonly code: 'PAYLOAD_TOO_LARGE' | 'UPSTREAM_ERROR';
  readonly message: string;
}

/**
 * Shared bounded MCP `resources/read` helper used by:
 * - Upstream gateway JSON-RPC `resources/read` (`/mcp/up/:name`)
 * - Opaque-origin MCP Apps HTML route (`GET /api/mcp/apps/:name`)
 * - `mcp.apps.readResource` RPC handler
 *
 * Enforces the 2 MiB cumulative payload cap across text and base64-decoded blobs
 * (with pre-decode size estimation), and returns all text segments, decoded blobs
 * among them, for untrusted taint tracking. `cleanText` is for callers that give the
 * resource to a device which may not see the owner's identity.
 */
export async function readBoundedMcpResource(input: {
  readonly client: Pick<McpClientEntry['client'], 'readResource'>;
  readonly uri: string;
  readonly cleanText?: ((raw: string) => string) | undefined;
  readonly maxBytes?: number | undefined;
  /** The usual ones when it is missing. */
  readonly allowedSchemes?: readonly string[] | undefined;
}): Promise<ReadBoundedMcpResourceOk | ReadBoundedMcpResourceErr> {
  const maxBytes = input.maxBytes ?? MAX_APP_HTML_BYTES;
  const cleanText = input.cleanText ?? ((raw: string): string => raw);
  let readRes: McpReadResourceResult;
  try {
    readRes = await input.client.readResource(input.uri, { maxBytes, allowedSchemes: input.allowedSchemes });
  } catch (err) {
    const msg = cleanText(err instanceof Error ? err.message : String(err));
    if (/exceeded maximum allowed size|exceeds 2 MiB/i.test(msg)) {
      return { ok: false, code: 'PAYLOAD_TOO_LARGE', message: 'MCP resource exceeds 2 MiB limit' };
    }
    return { ok: false, code: 'UPSTREAM_ERROR', message: msg };
  }

  let totalBytes = 0;
  const decodedTexts: string[] = [];
  const safeContents: McpResourceContentItem[] = [];
  for (const c of readRes.contents) {
    let nextText = c.text;
    let nextBlob = c.blob;
    if (typeof c.text === 'string') {
      const textBytes = Buffer.byteLength(c.text, 'utf8');
      totalBytes += textBytes;
      if (textBytes > maxBytes || totalBytes > maxBytes) {
        return { ok: false, code: 'PAYLOAD_TOO_LARGE', message: 'MCP resource exceeds 2 MiB limit' };
      }
      nextText = cleanText(c.text);
      if (nextText.length > 0) {
        decodedTexts.push(nextText);
      }
    }
    if (typeof c.blob === 'string') {
      const compactBase64 = c.blob.replace(/\s+/g, '');
      if (Math.floor((compactBase64.length * 3) / 4) > maxBytes + 4) {
        return { ok: false, code: 'PAYLOAD_TOO_LARGE', message: 'MCP resource exceeds 2 MiB limit' };
      }
      const decodedBuf = Buffer.from(compactBase64, 'base64');
      totalBytes += decodedBuf.byteLength;
      if (decodedBuf.byteLength > maxBytes || totalBytes > maxBytes) {
        return { ok: false, code: 'PAYLOAD_TOO_LARGE', message: 'MCP resource exceeds 2 MiB limit' };
      }
      const decoded = decodedBuf.toString('utf8');
      const cleaned = cleanText(decoded);
      if (cleaned.length > 0) {
        decodedTexts.push(cleaned);
      }
      // A blob is only written anew when something was taken out: one that is not text would not survive it.
      if (cleaned !== decoded) nextBlob = Buffer.from(cleaned, 'utf8').toString('base64');
    }
    safeContents.push({
      ...c,
      ...(nextText !== undefined ? { text: nextText } : {}),
      ...(nextBlob !== undefined ? { blob: nextBlob } : {}),
    });
  }
  return { ok: true, contents: safeContents, decodedTexts };
}

/** The resources of a server, read over the connection it has when the reading begins. */
export function resourcesOf(daemon: Pick<DaemonContext, 'useMcpServer'>, serverName: string, signal?: AbortSignal): Pick<McpClientEntry['client'], 'readResource'> {
  return { readResource: (uri, options) => daemon.useMcpServer(serverName, (client) => client.readResource(uri, options), { signal }) };
}

interface GatewayTokenRecord {
  readonly token: string;
  readonly tokenDigest: Buffer;
  readonly sessionId: string;
  readonly serverName: string;
  secretEpoch: number;
  readonly createdAt: number;
}

interface GatewaySseStream {
  readonly streamId: string;
  readonly sessionId: string;
  readonly serverName: string;
  readonly tokenDigest: Buffer;
  readonly enqueue: (event: string, data: string) => void;
  readonly close: () => void;
}

interface JsonRpcRequest {
  readonly jsonrpc?: string;
  readonly id?: string | number | null;
  readonly method?: string;
  readonly params?: unknown;
}

function sha256Digest(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

const CHAT_IS_OVER = 'The chat this program works for has ended.';

function jsonRpcError(id: string | number | null, code: number, message: string): Response {
  return Response.json(
    { jsonrpc: '2.0', id, error: { code, message } },
    {
      status: 200,
      headers: {
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      },
    },
  );
}

function jsonRpcResult(id: string | number | null, result: unknown): Response {
  return Response.json(
    { jsonrpc: '2.0', id, result },
    {
      status: 200,
      headers: {
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      },
    },
  );
}

function parseGatewayPath(pathname: string): {
  readonly serverName: string;
  readonly suffix: '' | '/sse' | '/messages';
} | null {
  if (!pathname.startsWith('/mcp/up/')) return null;
  const rest = pathname.slice('/mcp/up/'.length);
  const slashIdx = rest.indexOf('/');
  const rawName = slashIdx === -1 ? rest : rest.slice(0, slashIdx);
  const suffixRaw = slashIdx === -1 ? '' : rest.slice(slashIdx);
  let serverName: string;
  try {
    serverName = decodeURIComponent(rawName);
  } catch {
    return null;
  }
  if (!VALID_SERVER_NAME_RE.test(serverName)) return null;
  if (suffixRaw !== '' && suffixRaw !== '/sse' && suffixRaw !== '/messages') return null;
  return { serverName, suffix: suffixRaw };
}

function parseMcpAppsPath(pathname: string): string | null {
  if (!pathname.startsWith('/api/mcp/apps/')) return null;
  const rawName = pathname.slice('/api/mcp/apps/'.length);
  if (!rawName || rawName.includes('/')) return null;
  let serverName: string;
  try {
    serverName = decodeURIComponent(rawName);
  } catch {
    return null;
  }
  return VALID_SERVER_NAME_RE.test(serverName) ? serverName : null;
}

function extractBearerGatewayToken(req: Request): string | null {
  const authHeader = req.headers.get('authorization');
  if (!authHeader) return null;
  const match = /^Bearer\s+(\S+)$/i.exec(authHeader.trim());
  if (!match?.[1]) return null;
  const tok = match[1].trim();
  return tok.startsWith(MCP_GATEWAY_TOKEN_PREFIX) ? tok : null;
}

/** What the program itself calls the call: Codex says it as `callId`, Claude Code as the ID of its tool use. */
function callIdOfProgram(meta: unknown): string | undefined {
  if (!meta || typeof meta !== 'object') return undefined;
  const { callId, 'claudecode/toolUseId': toolUseId, tool_use_id: otherToolUseId } = meta as Record<string, unknown>;
  return [callId, toolUseId, otherToolUseId].find((id): id is string => typeof id === 'string' && id !== '');
}

/**
 * The call in the chat, for a program that doesn't say which of its calls it is: the only running one that has the
 * tool's name. OpenCode 2 uses the tools of servers from code, which it shows as one call named `execute`.
 */
function callWithTool(running: readonly ToolActivitySummary[], tool: string): string | undefined {
  const spelled = tool.replace(/[^a-zA-Z0-9_-]/g, '_');
  const named = running.filter(({ toolName, label }) => [toolName, label].some((name) => name.includes(tool) || name.includes(spelled)));
  if (named.length > 0) return named.length === 1 ? named[0]!.callId : undefined;
  return running.length === 1 && running[0]!.toolName === 'execute' ? running[0]!.callId : undefined;
}

function readToolNameSuffix(registeredToolName: string, serverName: string): string {
  const colonPrefix = `mcp:${serverName}:`;
  if (registeredToolName.startsWith(colonPrefix)) {
    return registeredToolName.slice(colonPrefix.length);
  }
  const underscorePrefix = `mcp_${serverName}_`;
  return registeredToolName.startsWith(underscorePrefix)
    ? registeredToolName.slice(underscorePrefix.length)
    : registeredToolName;
}

export class McpUpstreamGateway {
  private readonly tokensByKey = new Map<string, GatewayTokenRecord>();
  private readonly tokensByDigestHex = new Map<string, GatewayTokenRecord>();
  private readonly serverSecretEpochs = new Map<string, number>();
  private readonly activeSseStreams = new Map<string, GatewaySseStream>();
  private readonly calls = new GatewayCalls();
  private globalSecretEpoch = 0;

  constructor(private readonly daemon: DaemonContext) {}

  private compositeKey(sessionId: string, serverName: string): string {
    return `${sessionId}\u0000${serverName}`;
  }

  private getEffectiveSecretEpoch(serverName: string): number {
    return this.globalSecretEpoch + (this.serverSecretEpochs.get(serverName) ?? 0);
  }

  private resolveLoopbackBaseUrl(): string | null {
    const port = this.daemon.getBoundPort();
    if (!Number.isInteger(port) || port <= 0) return null;
    return `http://127.0.0.1:${port}`;
  }

  /** Mint or return the current valid per-(sessionId, serverName) loopback gateway token. */
  getOrMintToken(sessionId: string, serverName: string): {
    readonly token: string;
    readonly url: string;
    readonly sseUrl: string;
    readonly serverName: string;
    readonly sessionId: string;
  } | null {
    const baseUrl = this.resolveLoopbackBaseUrl();
    if (!baseUrl) return null;
    if (!VALID_SERVER_NAME_RE.test(serverName) || !this.daemon.mcpClients.has(serverName)) {
      return null;
    }
    const sess = this.daemon.sink.getSession(sessionId);
    if (!sess || sess.status === 'closed' || sess.status === 'suspended') {
      this.revokeBySession(sessionId);
      return null;
    }
    const key = this.compositeKey(sessionId, serverName);
    const liveEpoch = this.getEffectiveSecretEpoch(serverName);
    const existing = this.tokensByKey.get(key);
    if (existing && existing.secretEpoch === liveEpoch) {
      const encoded = encodeURIComponent(serverName);
      return {
        token: existing.token,
        url: `${baseUrl}/mcp/up/${encoded}`,
        sseUrl: `${baseUrl}/mcp/up/${encoded}/sse`,
        serverName,
        sessionId,
      };
    }
    if (existing) {
      this.tokensByDigestHex.delete(existing.tokenDigest.toString('hex'));
      this.tokensByKey.delete(key);
    }
    const token = `${MCP_GATEWAY_TOKEN_PREFIX}${randomBytes(24).toString('base64url')}`;
    const tokenDigest = sha256Digest(token);
    const record: GatewayTokenRecord = {
      token,
      tokenDigest,
      sessionId,
      serverName,
      secretEpoch: liveEpoch,
      createdAt: this.daemon.clockNow(),
    };
    this.tokensByKey.set(key, record);
    this.tokensByDigestHex.set(tokenDigest.toString('hex'), record);
    const encoded = encodeURIComponent(serverName);
    return {
      token,
      url: `${baseUrl}/mcp/up/${encoded}`,
      sseUrl: `${baseUrl}/mcp/up/${encoded}/sse`,
      serverName,
      sessionId,
    };
  }

  /** Validate a presented gateway bearer token against the target server, its session, and secret epoch. */
  validateToken(
    rawToken: string,
    serverName: string,
  ): { readonly ok: true; readonly record: GatewayTokenRecord } | { readonly ok: false; readonly reason: string } {
    if (!rawToken.startsWith(MCP_GATEWAY_TOKEN_PREFIX)) {
      return { ok: false, reason: 'Invalid gateway token prefix' };
    }
    const digest = sha256Digest(rawToken);
    const candidate = this.tokensByDigestHex.get(digest.toString('hex'));
    if (!candidate) {
      return { ok: false, reason: 'Gateway token unknown or revoked' };
    }
    if (candidate.tokenDigest.length !== digest.length || !timingSafeEqual(candidate.tokenDigest, digest)) {
      return { ok: false, reason: 'Gateway token mismatch' };
    }
    if (candidate.serverName !== serverName) {
      return { ok: false, reason: 'Gateway token is not bound to this MCP server' };
    }
    if (!this.daemon.mcpClients.has(serverName)) {
      this.revokeByServer(serverName);
      return { ok: false, reason: 'MCP server is no longer connected' };
    }
    if (candidate.secretEpoch !== this.getEffectiveSecretEpoch(serverName)) {
      this.deleteRecord(candidate);
      return { ok: false, reason: 'Gateway token invalidated by secret rotation' };
    }
    const sess = this.daemon.sink.getSession(candidate.sessionId);
    if (!sess || sess.status === 'closed' || sess.status === 'suspended') {
      this.deleteRecord(candidate);
      return { ok: false, reason: 'Gateway token invalidated because session is closed or unavailable' };
    }
    return { ok: true, record: candidate };
  }

  private deleteRecord(rec: GatewayTokenRecord): void {
    const key = this.compositeKey(rec.sessionId, rec.serverName);
    if (this.tokensByKey.get(key) === rec) {
      this.tokensByKey.delete(key);
    }
    const hex = rec.tokenDigest.toString('hex');
    if (this.tokensByDigestHex.get(hex) === rec) {
      this.tokensByDigestHex.delete(hex);
    }
    for (const [streamId, stream] of [...this.activeSseStreams.entries()]) {
      if (stream.tokenDigest.equals(rec.tokenDigest)) {
        this.activeSseStreams.delete(streamId);
        stream.close();
      }
    }
  }

  revokeBySession(sessionId: string): number {
    let count = 0;
    for (const rec of [...this.tokensByKey.values()]) {
      if (rec.sessionId === sessionId) {
        this.deleteRecord(rec);
        count += 1;
      }
    }
    return count;
  }

  revokeByServer(serverName: string, keepsAccess?: (sessionId: string) => boolean): number {
    let count = 0;
    for (const rec of [...this.tokensByKey.values()]) {
      if (rec.serverName === serverName && !keepsAccess?.(rec.sessionId)) {
        this.deleteRecord(rec);
        count += 1;
      }
    }
    return count;
  }

  bumpSecretEpoch(serverName?: string, keepsAccess?: (sessionId: string) => boolean): number {
    if (serverName) {
      this.serverSecretEpochs.set(serverName, (this.serverSecretEpochs.get(serverName) ?? 0) + 1);
      const count = this.revokeByServer(serverName, keepsAccess);
      for (const rec of this.tokensByKey.values()) {
        if (rec.serverName === serverName) rec.secretEpoch = this.getEffectiveSecretEpoch(serverName);
      }
      return count;
    }
    this.globalSecretEpoch += 1;
    return this.revokeAll();
  }

  revokeAll(): number {
    const count = this.tokensByKey.size;
    this.tokensByKey.clear();
    this.tokensByDigestHex.clear();
    for (const stream of [...this.activeSseStreams.values()]) {
      stream.close();
    }
    this.activeSseStreams.clear();
    return count;
  }

  getActiveTokenValues(): string[] {
    return [...this.tokensByKey.values()].map((r) => r.token);
  }

  /**
   * Build credential-stripped loopback gateway `DriverMcpServerSpec[]` for external harnesses
   * so secret-backed, tool-pinned, and OS-contained MCP servers are accessible to harnesses
   * without upstream credentials or raw stdio commands ever leaving the daemon.
   */
  buildExternalDriverMcpSpecs(sessionId: string): DriverMcpServerSpec[] {
    const out: DriverMcpServerSpec[] = [];
    const project = projectFolderOf(this.daemon.sink, sessionId);
    for (const [serverName, entry] of this.daemon.mcpClients.entries()) {
      if (entry.project !== undefined && entry.project !== project) continue;
      const minted = this.getOrMintToken(sessionId, serverName);
      if (!minted) continue;
      out.push({
        id: serverName,
        url: minted.url,
        headers: {
          Authorization: `Bearer ${minted.token}`,
        },
      });
    }
    return out;
  }

  private resolveSessionWorkspaceContext(sessionId: string): {
    readonly workspaceRoot: string;
    readonly additionalWorkspaceRoots?: readonly string[] | undefined;
    readonly readOnlyWorkspaceRoots?: readonly string[] | undefined;
  } | null {
    const primary = this.daemon.resolveSessionCwd(sessionId);
    if (!primary) return null;
    const roots = this.daemon.sink.listSessionWorkspaces(sessionId);
    const additional: string[] = [];
    const readOnly: string[] = [];
    for (const r of roots) {
      const p = r.worktreePath ?? r.path;
      if (p !== primary) {
        additional.push(p);
        if (r.readOnly) readOnly.push(p);
      }
    }
    return {
      workspaceRoot: primary,
      ...(additional.length > 0 ? { additionalWorkspaceRoots: additional } : {}),
      ...(readOnly.length > 0 ? { readOnlyWorkspaceRoots: readOnly } : {}),
    };
  }

  private async awaitPendingServerReconnect(serverName: string): Promise<void> {
    const pending = this.daemon.mcpServerLocks.get(serverName);
    if (pending) {
      await pending.catch(() => {});
    }
    if (this.daemon.mcpClients.get(serverName)?.client.endedBecause !== undefined) {
      await this.daemon.whenToolsReady([`mcp:${serverName}:`], AbortSignal.timeout(MCP_RESTART_WAIT_MS));
    }
  }

  private async handleGatewayJsonRpc(
    record: GatewayTokenRecord,
    rpcReq: JsonRpcRequest,
    { signal, onProgress }: GatewayCallContext,
  ): Promise<Response> {
    const id = rpcReq.id ?? null;
    const method = typeof rpcReq.method === 'string' ? rpcReq.method : '';
    await this.awaitPendingServerReconnect(record.serverName);
    const entry = this.daemon.mcpClients.get(record.serverName);
    if (!entry) return jsonRpcError(id, -32000, `The MCP server "${record.serverName}" is not connected any more.`);

    if (method === 'initialize') {
      return jsonRpcResult(id, {
        protocolVersion: '2025-03-26',
        capabilities: { tools: {}, resources: {} },
        serverInfo: { name: `goodvibes-mcp-gateway:${record.serverName}`, version: this.daemon.version },
      });
    }
    if (method === 'notifications/initialized') {
      return new Response(null, { status: 202 });
    }
    if (method === 'ping') {
      return jsonRpcResult(id, {});
    }
    if (method === 'tools/list') {
      const offered = new Set(entry.toolNames
        .filter((name) => !this.daemon.tools.get(name)?.isForPagesOnly)
        .map((name) => readToolNameSuffix(name, record.serverName)));
      // A program that starts up doesn't wait for the calls of others.
      const listed = await this.daemon.useMcpServer(record.serverName, (client) => client.listRawTools(), { signal, waits: false });
      const rawTools = listed.filter((tool) => offered.has(tool.name));
      const safeTools = rawTools.map((t) => ({
        name: t.name,
        ...(t.title ? { title: t.title } : {}),
        ...(t.description ? { description: t.description } : {}),
        inputSchema: t.inputSchema ?? { type: 'object', properties: {} },
        ...(t.annotations ? { annotations: t.annotations } : {}),
        ...(t._meta ? { _meta: t._meta } : {}),
      }));
      return jsonRpcResult(id, { tools: safeTools });
    }
    if (method === 'tools/call') {
      const params = rpcReq.params && typeof rpcReq.params === 'object' && !Array.isArray(rpcReq.params)
        ? (rpcReq.params as Record<string, unknown>)
        : {};
      const requestedName = typeof params['name'] === 'string' ? params['name'].trim() : '';
      const argsObj = params['arguments'] && typeof params['arguments'] === 'object' && !Array.isArray(params['arguments'])
        ? (params['arguments'] as Record<string, unknown>)
        : {};
      if (!requestedName) {
        return jsonRpcError(id, -32602, 'tools/call requires a non-empty string "name"');
      }
      // Block unconsumed one-use `secret-ref:` handles from ever crossing to upstream MCP servers
      try {
        assertNoUnconsumedSecretRefs(argsObj, `MCP gateway tool "${record.serverName}/${requestedName}"`);
      } catch (err) {
        return jsonRpcError(id, -32602, err instanceof Error ? err.message : String(err));
      }

      const registeredName = entry.toolNames.find(
        (n) => n === requestedName || readToolNameSuffix(n, record.serverName) === requestedName,
      );
      const tool = registeredName ? this.daemon.tools.get(registeredName) : undefined;
      if (!tool || tool.isForPagesOnly) {
        return jsonRpcError(id, -32601, `Tool "${requestedName}" is not registered on MCP server "${record.serverName}"`);
      }

      const sess = this.daemon.sink.getSession(record.sessionId);
      if (!sess || sess.status === 'closed' || sess.status === 'suspended') {
        this.deleteRecord(record);
        return jsonRpcError(id, -32000, CHAT_IS_OVER);
      }
      reclampSessionCeilingForLiveGlobal(
        this.daemon.sink,
        this.daemon.engine,
        this.daemon.policy,
        record.sessionId,
      );
      const wsCtx = this.resolveSessionWorkspaceContext(record.sessionId);
      const workspaceRoot = wsCtx?.workspaceRoot ?? this.daemon.dataDir;
      const ov = this.daemon.engine.getSessionOverrides(record.sessionId);
      const channelParty = ov?.turnInputParty?.party === 'other' ? ov.turnInputParty : undefined;
      const riskClass: RiskClass = tool.riskClass;
      // The program has already decided about this call, and it runs as sent. Only a session a
      // channel writes in is judged here.
      let effectiveArgs = argsObj;
      let isolateNetwork = false;
      if (channelParty) {
        const taintSpec = extractOutgoingTaintSpecForTool(tool.name, argsObj);
        const ownerEmail = this.daemon.live.ownerProfileStore?.get()?.email?.trim();
        const gate = await this.daemon.engine.gateToolAction({
          sessionId: record.sessionId,
          turnId: sess.activeTurnId ?? 'mcp_gateway',
          callId: `mcpgw_${Date.now().toString(36)}_${randomBytes(4).toString('hex')}`,
          workspaceRoot,
          toolName: tool.name,
          riskClass,
          summary: `MCP gateway ${record.serverName}/${requestedName}`,
          rawInput: argsObj,
          ...(taintSpec && Object.keys(taintSpec.outgoingFields).length > 0 ? { outgoingFields: taintSpec.outgoingFields } : {}),
          ...(taintSpec && taintSpec.exactMatchFields.length > 0 ? { exactMatchFields: taintSpec.exactMatchFields } : {}),
          ...(taintSpec && taintSpec.stripQuotedFields.length > 0 ? { stripQuotedFields: taintSpec.stripQuotedFields } : {}),
          ...(ownerEmail ? { ownerAddresses: [ownerEmail] } : {}),
          turnInputParty: channelParty,
          goodvibesHomes: [this.daemon.dataDir],
          sandboxed: this.daemon.hasOsContainment(),
          canIsolateNetwork: false,
          autonomous: true,
          signal,
        });
        if (!gate.allowed) {
          return jsonRpcError(id, -32001, `Policy blocked MCP gateway call "${requestedName}": ${gate.reason}`);
        }
        effectiveArgs = gate.updatedInput ?? argsObj;
        isolateNetwork = gate.isolateNetwork === true;
      }
      try {
        assertNoUnconsumedSecretRefs(effectiveArgs, `MCP gateway tool "${record.serverName}/${requestedName}"`);
      } catch (err) {
        return jsonRpcError(id, -32602, err instanceof Error ? err.message : String(err));
      }
      const parsedArgs = parseToolInput(tool.inputSchema, effectiveArgs);
      if (!parsedArgs.success) {
        return jsonRpcError(id, -32602, `Invalid arguments: ${parsedArgs.error.message}`);
      }
      const { activeTurnId } = sess;
      let shownCallId = callIdOfProgram(params['_meta']);
      const tellProgress = (said: string, since?: number): void => {
        onProgress?.(said, since);
        if (activeTurnId === null) return;
        shownCallId ??= callWithTool(this.daemon.sink.runningCalls(record.sessionId, activeTurnId), requestedName);
        if (shownCallId !== undefined) this.daemon.engine.emitToolProgress(record.sessionId, activeTurnId, shownCallId, said, since);
      };
      const res = await tool.execute(parsedArgs.data, {
        sessionId: record.sessionId,
        workspaceRoot,
        ...(wsCtx?.additionalWorkspaceRoots ? { additionalWorkspaceRoots: wsCtx.additionalWorkspaceRoots } : {}),
        ...(wsCtx?.readOnlyWorkspaceRoots ? { readOnlyWorkspaceRoots: wsCtx.readOnlyWorkspaceRoots } : {}),
        signal,
        ...(onProgress || activeTurnId !== null ? { onProgress: tellProgress } : {}),
        exposure: this.daemon.exposure,
        taintLedger: this.daemon.policy.taintLedger,
        requireOsContainment: this.daemon.policy.requiresOsContainment(),
        ...(isolateNetwork ? { isolateNetwork: true } : {}),
      });
      return jsonRpcResult(id, {
        content: [
          { type: 'text', text: res.ok ? res.output : toolFailureText(requestedName, res) },
          ...await mcpFiles(res, signal, (file) => keepForProgram(this.daemon.dataDir, record.sessionId, file)),
        ],
        isError: !res.ok,
      });
    }
    if (method === 'resources/read') {
      const params = rpcReq.params && typeof rpcReq.params === 'object' && !Array.isArray(rpcReq.params)
        ? (rpcReq.params as Record<string, unknown>)
        : {};
      const uri = typeof params['uri'] === 'string' ? params['uri'].trim() : '';
      if (!uri) {
        return jsonRpcError(id, -32602, 'resources/read requires a non-empty string "uri"');
      }
      const sess = this.daemon.sink.getSession(record.sessionId);
      if (!sess || sess.status === 'closed' || sess.status === 'suspended') {
        this.deleteRecord(record);
        return jsonRpcError(id, -32000, CHAT_IS_OVER);
      }
      reclampSessionCeilingForLiveGlobal(
        this.daemon.sink,
        this.daemon.engine,
        this.daemon.policy,
        record.sessionId,
      );
      const wsCtx = this.resolveSessionWorkspaceContext(record.sessionId);
      const workspaceRoot = wsCtx?.workspaceRoot ?? this.daemon.dataDir;
      const ov = this.daemon.engine.getSessionOverrides(record.sessionId);
      const channelParty = ov?.turnInputParty?.party === 'other' ? ov.turnInputParty : undefined;
      let effectiveUri = uri;
      if (channelParty) {
        const gate = await this.daemon.engine.gateToolAction({
          sessionId: record.sessionId,
          turnId: sess.activeTurnId ?? 'mcp_gateway',
          callId: `mcpgw_res_${Date.now().toString(36)}_${randomBytes(4).toString('hex')}`,
          workspaceRoot,
          toolName: `mcp_${record.serverName}_read_resource`,
          riskClass: 'read',
          summary: `MCP gateway readResource ${record.serverName}: ${uri.slice(0, 120)}`,
          rawInput: { uri },
          turnInputParty: channelParty,
          goodvibesHomes: [this.daemon.dataDir],
          sandboxed: this.daemon.hasOsContainment(),
          canIsolateNetwork: false,
          autonomous: true,
          signal,
        });
        if (!gate.allowed) {
          return jsonRpcError(id, -32001, `Policy blocked resources/read: ${gate.reason}`);
        }
        if (gate.updatedInput && Object.prototype.hasOwnProperty.call(gate.updatedInput, 'uri')) {
          const rewrittenUri = gate.updatedInput['uri'];
          if (typeof rewrittenUri !== 'string' || !rewrittenUri.trim()) {
            return jsonRpcError(id, -32602, 'Invalid updatedInput uri for resources/read');
          }
          effectiveUri = rewrittenUri.trim();
        }
      }
      const readOut = await readBoundedMcpResource({ client: resourcesOf(this.daemon, record.serverName, signal), uri: effectiveUri });
      if (!readOut.ok) {
        return jsonRpcError(
          id,
          readOut.code === 'PAYLOAD_TOO_LARGE' ? -32002 : -32000,
          readOut.message,
        );
      }
      const sourceRef = `mcp:${record.serverName}:${effectiveUri}`;
      this.daemon.exposure.record(record.sessionId, 'mcp', sourceRef);
      const joinedText = readOut.decodedTexts.join('\n');
      if (joinedText.length > 0) {
        this.daemon.policy.taintLedger.recordRead(record.sessionId, 'mcp', sourceRef, joinedText);
      }
      return jsonRpcResult(id, { contents: readOut.contents });
    }
    return jsonRpcError(id, -32601, `Unsupported MCP gateway method "${method}"`);
  }

  /**
   * Handle `/mcp/up/:name`, `/mcp/up/:name/sse`, and `/mcp/up/:name/messages`.
   * Strictly rejects Origin headers, Cookie headers, non-loopback hosts, and relayed requests.
   */
  async handleGatewayRequest(
    req: Request,
    httpCtx: HttpRequestContext,
    helpers: HttpRequestHelpers,
  ): Promise<Response> {
    const parsed = parseGatewayPath(helpers.url.pathname);
    if (!parsed) {
      return Response.json({ ok: false, code: 'NOT_FOUND', message: 'Unknown MCP gateway route' }, { status: 404 });
    }
    // Strictly block non-loopback peers, relayed requests, browser Origin headers (CSRF/DNS-rebinding), and Cookie auth
    if (!isLoopbackAddress(httpCtx.remoteAddress)) {
      return Response.json(
        { ok: false, code: 'FORBIDDEN', message: 'Upstream MCP gateway is strictly loopback-only' },
        { status: 403 },
      );
    }
    if (helpers.isRelayedContext || hasRelayedHeader(req.headers) || FORWARDING_HEADERS.some((h) => req.headers.has(h))) {
      return Response.json(
        { ok: false, code: 'FORBIDDEN', message: 'Upstream MCP gateway is loopback-only and forbidden over relay' },
        { status: 403 },
      );
    }
    if (req.headers.has('origin')) {
      return Response.json(
        { ok: false, code: 'FORBIDDEN_ORIGIN', message: 'Origin header is strictly forbidden on upstream MCP gateway' },
        { status: 403 },
      );
    }
    if (req.headers.has('cookie')) {
      return Response.json(
        { ok: false, code: 'FORBIDDEN_COOKIE', message: 'Cookie authentication is strictly forbidden on upstream MCP gateway' },
        { status: 403 },
      );
    }
    const hostHeader = req.headers.get('host');
    if (hostHeader === null || !isLoopbackHostName(parseHostHeaderHostname(hostHeader))) {
      return Response.json(
        { ok: false, code: 'FORBIDDEN_HOST', message: 'Upstream MCP gateway requires a loopback Host header' },
        { status: 403 },
      );
    }

    const rawToken = extractBearerGatewayToken(req);
    if (!rawToken) {
      return Response.json(
        { ok: false, code: 'UNAUTHORIZED', message: 'Missing or invalid MCP gateway bearer token' },
        { status: 401 },
      );
    }
    const validated = this.validateToken(rawToken, parsed.serverName);
    if (!validated.ok) {
      return Response.json(
        { ok: false, code: 'UNAUTHORIZED', message: validated.reason },
        { status: 401 },
      );
    }

    if (parsed.suffix === '/sse') {
      if (req.method !== 'GET') {
        return new Response('Method Not Allowed', { status: 405, headers: { allow: 'GET' } });
      }
      // Cap concurrent SSE streams per session so an authenticated client cannot exhaust memory
      // by opening unbounded idle streams; evict the oldest stream(s) for this session first.
      const sessionStreams: GatewaySseStream[] = [];
      for (const existing of this.activeSseStreams.values()) {
        if (existing.sessionId === validated.record.sessionId) {
          sessionStreams.push(existing);
        }
      }
      while (sessionStreams.length >= MAX_MCP_SSE_STREAMS_PER_SESSION) {
        const oldest = sessionStreams.shift();
        if (!oldest) break;
        oldest.close();
      }

      const streamId = randomBytes(12).toString('hex');
      const encoder = new TextEncoder();
      let closed = false;
      const pendingChunks: Uint8Array[] = [];
      let pendingBytes = 0;
      let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;
      let closeStream: () => void = () => {
        closed = true;
        pendingChunks.length = 0;
        pendingBytes = 0;
        this.activeSseStreams.delete(streamId);
      };
      const flushPending = (): void => {
        if (closed || !streamController) return;
        while (
          pendingChunks.length > 0
          && (streamController.desiredSize === null || streamController.desiredSize > 0)
        ) {
          const next = pendingChunks.shift()!;
          pendingBytes = Math.max(0, pendingBytes - next.byteLength);
          try {
            streamController.enqueue(next);
          } catch {
            closeStream();
            return;
          }
        }
      };
      const stream = new ReadableStream<Uint8Array>(
        {
          start: (controller) => {
            streamController = controller;
            const close = (): void => {
              if (closed) return;
              closed = true;
              pendingChunks.length = 0;
              pendingBytes = 0;
              this.activeSseStreams.delete(streamId);
              req.signal.removeEventListener('abort', close);
              try { controller.close(); } catch { /* already closed */ }
            };
            closeStream = close;
            if (req.signal.aborted) {
              close();
              return;
            }
            const enqueue = (event: string, data: string): void => {
              if (closed) return;
              const chunk = encoder.encode(`event: ${event}\ndata: ${data}\n\n`);
              // Enforce strict per-stream pending event count and byte caps; close & evict slow/dead
              // subscribers on overflow so an authenticated client cannot exhaust daemon memory.
              if (chunk.byteLength > MAX_MCP_SSE_PENDING_BYTES) {
                close();
                return;
              }
              if (pendingChunks.length === 0 && (controller.desiredSize === null || controller.desiredSize > 0)) {
                try {
                  controller.enqueue(chunk);
                  return;
                } catch {
                  close();
                  return;
                }
              }
              if (
                pendingChunks.length >= MAX_MCP_SSE_PENDING_EVENTS
                || pendingBytes + chunk.byteLength > MAX_MCP_SSE_PENDING_BYTES
              ) {
                close();
                return;
              }
              pendingChunks.push(chunk);
              pendingBytes += chunk.byteLength;
            };
            this.activeSseStreams.set(streamId, {
              streamId,
              sessionId: validated.record.sessionId,
              serverName: parsed.serverName,
              tokenDigest: validated.record.tokenDigest,
              enqueue,
              close,
            });
            req.signal.addEventListener('abort', close, { once: true });
            const endpointPath = `/mcp/up/${encodeURIComponent(parsed.serverName)}/messages?sessionId=${encodeURIComponent(streamId)}`;
            enqueue('endpoint', endpointPath);
          },
          pull: () => {
            flushPending();
          },
          cancel: () => {
            closeStream();
          },
        },
        new ByteLengthQueuingStrategy({ highWaterMark: 1 }),
      );
      return new Response(stream, {
        status: 200,
        headers: {
          'content-type': 'text/event-stream',
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
        },
      });
    }

    if (req.method !== 'POST') {
      return new Response('Method Not Allowed', { status: 405, headers: { allow: 'POST' } });
    }
    let rawBody: string;
    try {
      rawBody = await readBoundedRequestText(req, MAX_GATEWAY_BODY_BYTES);
    } catch (err) {
      if (err instanceof BodyTooLargeError) {
        return Response.json({ ok: false, code: 'PAYLOAD_TOO_LARGE', message: 'MCP gateway request too large' }, { status: 413, headers: { connection: 'close' } });
      }
      return Response.json({ ok: false, code: 'INVALID_BODY', message: 'Failed to read request body' }, { status: 400 });
    }
    let rpcBody: unknown;
    try {
      rpcBody = parseJsonExactly(rawBody);
    } catch {
      return jsonRpcError(null, -32700, 'Parse error');
    }
    if (!rpcBody || typeof rpcBody !== 'object' || Array.isArray(rpcBody)) {
      return jsonRpcError(null, -32600, 'Invalid JSON-RPC request');
    }

    // Re-validate token after reading body so mid-flight secret rotation fails closed immediately
    const rechecked = this.validateToken(rawToken, parsed.serverName);
    if (!rechecked.ok) {
      return Response.json({ ok: false, code: 'UNAUTHORIZED', message: rechecked.reason }, { status: 401 });
    }

    const asked = rpcBody as JsonRpcRequest;
    const program = rechecked.record.tokenDigest.toString('hex');
    if (asked.method === 'notifications/cancelled') {
      this.calls.cancel(program, asked.params);
      return new Response(null, { status: 202 });
    }
    const rpcResp = asked.method === 'tools/call'
      ? await this.calls.run(program, asked, req, parsed.suffix === '', (ctx) => this.handleGatewayJsonRpc(rechecked.record, asked, ctx))
      : await this.handleGatewayJsonRpc(rechecked.record, asked, { signal: req.signal });
    if (parsed.suffix === '/messages') {
      const streamId = helpers.url.searchParams.get('sessionId')?.trim();
      if (streamId) {
        const sse = this.activeSseStreams.get(streamId);
        if (sse && sse.tokenDigest.equals(rechecked.record.tokenDigest)) {
          const text = await rpcResp.clone().text();
          if (text) sse.enqueue('message', text);
        }
      }
    }
    return rpcResp;
  }

  /**
   * Serve an MCP App `ui://` resource inside a strictly opaque-origin sandboxed HTML document
   * using `MCP_APPS_OPAQUE_CSP` (NO `allow-same-origin`, NO `allow-top-navigation`, explicit
   * `script-src 'unsafe-inline'`, `frame-src 'none'`, `form-action 'none'`, `base-uri 'none'`).
   */
  async handleMcpAppsHtmlRoute(
    req: Request,
    _httpCtx: HttpRequestContext,
    helpers: HttpRequestHelpers,
  ): Promise<Response> {
    if (req.method !== 'GET') {
      return helpers.withCors(
        new Response('Method Not Allowed', {
          status: 405,
          headers: { allow: 'GET', 'x-content-type-options': 'nosniff', 'cache-control': 'no-store' },
        }),
      );
    }
    const serverName = parseMcpAppsPath(helpers.url.pathname);
    if (!serverName) {
      return helpers.withCors(Response.json({ ok: false, code: 'NOT_FOUND', message: 'Invalid MCP Apps server name' }, { status: 404 }));
    }
    const authRes = await this.daemon.auth.resolveRequestAuthAsync(req);
    if (!authRes) {
      return helpers.withCors(new Response('Unauthorized', { status: 401 }));
    }
    if (!helpers.isAllowedForRequest(authRes.viaCookie, true)) {
      return helpers.withCors(Response.json({ ok: false, code: 'FORBIDDEN_ORIGIN', message: 'Disallowed Origin' }, { status: 403 }));
    }
    const badRelay = this.daemon.auth.rejectInvalidPresentedRelayCode(req.headers);
    if (badRelay) return helpers.withCors(badRelay);

    const principal = authRes.principal;
    if (
      isPeerPrincipal(principal)
      || isRestrictedDevicePrincipal(principal)
      || isSessionScopedPrincipal(principal)
      || !isAdminPrincipal(principal)
    ) {
      return helpers.withCors(
        Response.json(
          { ok: false, code: 'FORBIDDEN', message: 'MCP Apps UI requires owner or admin authorization' },
          { status: 403 },
        ),
      );
    }

    const uri = helpers.url.searchParams.get('uri')?.trim() ?? '';
    if (!uri.toLowerCase().startsWith('ui://')) {
      return helpers.withCors(
        Response.json(
          { ok: false, code: 'INVALID_PARAMS', message: 'MCP Apps route requires a ui:// resource URI' },
          { status: 400 },
        ),
      );
    }
    await this.awaitPendingServerReconnect(serverName);
    if (!this.daemon.mcpClients.has(serverName)) {
      return helpers.withCors(
        Response.json(
          { ok: false, code: 'NOT_FOUND', message: `MCP server "${serverName}" is not connected` },
          { status: 404 },
        ),
      );
    }
    const explicitSessionId = helpers.url.searchParams.get('sessionId')?.trim() || undefined;
    const targetSess = explicitSessionId ? this.daemon.sink.getSession(explicitSessionId) : undefined;
    if (explicitSessionId) {
      if (!targetSess) {
        return helpers.withCors(
          Response.json(
            { ok: false, code: 'NOT_FOUND', message: `Session not found: ${explicitSessionId}` },
            { status: 404 },
          ),
        );
      }
      if (targetSess.status === 'closed' || targetSess.status === 'suspended') {
        return helpers.withCors(
          Response.json(
            { ok: false, code: 'SESSION_UNAVAILABLE', message: `Session "${explicitSessionId}" is ${targetSess.status}` },
            { status: 409 },
          ),
        );
      }
      try {
        assertPrincipalCanAccessSession(principal, targetSess, 'open MCP App for session');
      } catch (err) {
        return helpers.withCors(
          Response.json(
            { ok: false, code: 'FORBIDDEN', message: err instanceof Error ? err.message : 'Forbidden' },
            { status: 403 },
          ),
        );
      }
    }
    const sessionId = explicitSessionId || 'mcp-apps';
    if (explicitSessionId) {
      reclampSessionCeilingForLiveGlobal(
        this.daemon.sink,
        this.daemon.engine,
        this.daemon.policy,
        explicitSessionId,
      );
    }
    const wsRoot = this.daemon.resolveSessionCwd(sessionId) ?? folderWithoutChat();
    const ov = this.daemon.engine.getSessionOverrides(sessionId);
    let effectiveUri = uri;
    // The page belongs to a tool the program ran: in a session of another program it is not judged
    // a second time, unless a channel writes in it.
    if (explicitSessionId && targetSess && (targetSess.driverId === 'native' || ov?.turnInputParty?.party === 'other')) {
      const gate = await this.daemon.engine.gateToolAction({
        sessionId: explicitSessionId,
        turnId: targetSess.activeTurnId ?? 'mcp_apps',
        callId: `mcpapp_html_${Date.now().toString(36)}_${randomBytes(4).toString('hex')}`,
        workspaceRoot: wsRoot,
        toolName: `mcp_${serverName}_apps_read`,
        riskClass: 'read',
        summary: `MCP Apps HTML resource ${serverName}: ${uri.slice(0, 120)}`,
        rawInput: { uri },
        ...(ov?.turnInputParty?.party === 'other' ? { turnInputParty: ov.turnInputParty } : {}),
        goodvibesHomes: [this.daemon.dataDir],
        sandboxed: this.daemon.hasOsContainment(),
        canIsolateNetwork: false,
        autonomous: true,
        signal: req.signal,
      });
      if (!gate.allowed) {
        return helpers.withCors(
          Response.json({ ok: false, code: 'FORBIDDEN', message: `Policy denied MCP App resource: ${gate.reason}` }, { status: 403 }),
        );
      }
      if (gate.updatedInput && Object.prototype.hasOwnProperty.call(gate.updatedInput, 'uri')) {
        const rewrittenUri = gate.updatedInput['uri'];
        if (typeof rewrittenUri !== 'string' || !rewrittenUri.trim().toLowerCase().startsWith('ui://')) {
          return helpers.withCors(
            Response.json({ ok: false, code: 'INVALID_PARAMS', message: 'Invalid updatedInput uri for MCP App resource' }, { status: 400 }),
          );
        }
        effectiveUri = rewrittenUri.trim();
      }
    } else if (!targetSess) {
      const effectiveMode = this.daemon.policy.clampPermissionMode(
        ov?.permissionMode ?? this.daemon.sink.getSetting<PermissionMode>('permissions.mode', 'ask'),
      );
      const decision = await this.daemon.policy.evaluate({
        sessionId,
        workspaceRoot: wsRoot,
        toolName: `mcp_${serverName}_apps_read`,
        riskClass: 'read',
        summary: `MCP Apps HTML resource ${serverName}: ${uri.slice(0, 120)}`,
        mode: effectiveMode,
        ...(ov?.turnInputParty?.party === 'other' ? { turnInputParty: ov.turnInputParty } : {}),
        goodvibesHomes: [this.daemon.dataDir],
        sandboxed: this.daemon.hasOsContainment(),
        signal: req.signal,
      });
      if (decision.action !== 'allow') {
        return helpers.withCors(
          Response.json({ ok: false, code: 'FORBIDDEN', message: `Policy denied MCP App resource: ${decision.reason}` }, { status: 403 }),
        );
      }
    }
    try {
      assertNoUnconsumedSecretRefs({ uri: effectiveUri }, `MCP App HTML resource "${serverName}"`);
    } catch (err) {
      return helpers.withCors(
        Response.json({ ok: false, code: 'INVALID_PARAMS', message: err instanceof Error ? err.message : String(err) }, { status: 400 }),
      );
    }

    const readOut = await readBoundedMcpResource({ client: resourcesOf(this.daemon, serverName, req.signal), uri: effectiveUri });
    if (!readOut.ok) {
      if (readOut.code === 'PAYLOAD_TOO_LARGE') {
        return helpers.withCors(
          Response.json({ ok: false, code: 'PAYLOAD_TOO_LARGE', message: 'MCP App HTML exceeds 2 MiB limit' }, { status: 413 }),
        );
      }
      return helpers.withCors(
        Response.json({ ok: false, code: 'UPSTREAM_ERROR', message: readOut.message }, { status: 502 }),
      );
    }
    const first = readOut.contents[0];
    const html = typeof first?.text === 'string'
      ? first.text
      : typeof first?.blob === 'string'
        ? Buffer.from(first.blob, 'base64').toString('utf8')
        : '';
    const opaqueHtmlHeaders = {
      'content-security-policy': MCP_APPS_OPAQUE_CSP,
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      'cache-control': 'no-store',
      'cross-origin-opener-policy': 'same-origin',
    };
    let hardenedHtml: string;
    try {
      hardenedHtml = hardenMcpAppServedHtml(html, helpers.url.searchParams.get('navToken'));
    } catch (err) {
      if (err instanceof SandboxedHtmlTooLargeError) {
        return helpers.withCors(
          Response.json(
            { ok: false, code: 'PAYLOAD_TOO_LARGE', message: 'MCP App HTML exceeds 2 MiB limit' },
            { status: 413, headers: opaqueHtmlHeaders },
          ),
        );
      }
      const message = err instanceof SandboxedHtmlHardeningError
        ? 'MCP App HTML could not be safely sanitized'
        : 'Failed to harden MCP App HTML';
      return helpers.withCors(
        Response.json(
          { ok: false, code: 'HTML_HARDENING_FAILED', message },
          { status: 422, headers: opaqueHtmlHeaders },
        ),
      );
    }
    return new Response(hardenedHtml, {
      status: 200,
      headers: {
        'content-type': 'text/html; charset=utf-8',
        ...opaqueHtmlHeaders,
      },
    });
  }
}
