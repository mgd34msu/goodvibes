import { resolve } from 'node:path';
import { parseJsonExactly } from '@goodvibes/redaction';
import { noRoomText, readJsonBytes, roomForGrowing } from '@goodvibes/sandbox';
import type { ToolRunOutput } from './index.ts';
import { MCP_ERROR_CODES } from './mcp/protocol.ts';

export interface JsonRpcResponse {
  readonly jsonrpc: '2.0';
  readonly id: string | number | null;
  readonly result?: unknown;
  readonly error?: { readonly code: number; readonly message: string; readonly data?: unknown };
}

export type McpWorkspaceResolution =
  | {
      readonly ok: true;
      readonly workspaceRoot: string;
      readonly additionalWorkspaceRoots?: readonly string[] | undefined;
      readonly readOnlyWorkspaceRoots?: readonly string[] | undefined;
      readonly projectId?: string | undefined;
    }
  | {
      readonly ok: false;
      readonly code: number;
      readonly message: string;
      readonly httpStatus?: number | undefined;
    };

export interface McpRequestContext {
  readonly sessionId?: string | undefined;
  readonly workspaceRoot?: string | undefined;
  readonly additionalWorkspaceRoots?: readonly string[] | undefined;
  readonly readOnlyWorkspaceRoots?: readonly string[] | undefined;
  readonly projectId?: string | undefined;
  readonly protocolVersionHeader?: string | undefined;
  readonly routingMethodHeader?: string | undefined;
  readonly routingNameHeader?: string | undefined;
  readonly routingParamHeaders?: Readonly<Record<string, string>> | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface McpServerPolicyCheck {
  (input: {
    readonly toolName: string;
    readonly riskClass: string;
    readonly args: unknown;
    readonly sessionId?: string | undefined;
    readonly workspaceRoot: string;
    readonly additionalWorkspaceRoots?: readonly string[] | undefined;
    readonly readOnlyWorkspaceRoots?: readonly string[] | undefined;
    readonly projectId?: string | undefined;
    /** As in `describeActivity` of the tool. */
    readonly temporaryFolders?: ((isSandboxed: boolean) => Readonly<Record<string, string>> | undefined) | undefined;
  }): Promise<McpServerPolicyDecision> | McpServerPolicyDecision;
}

export interface McpServerPolicyDecision {
  readonly allowed: boolean;
  readonly reason?: string;
  readonly isolateNetwork?: boolean | undefined;
  /** The user approved exactly this call. */
  readonly confirmedByUser?: true | undefined;
  /** Nothing may be written, as in plan mode. */
  readonly isReadOnlySession?: boolean | undefined;
}

export interface McpToolResultNotification {
  readonly sessionId: string;
  readonly toolName: string;
  readonly args: unknown;
  readonly result: ToolRunOutput;
  readonly workspaceRoot: string;
  readonly additionalWorkspaceRoots?: readonly string[] | undefined;
  readonly readOnlyWorkspaceRoots?: readonly string[] | undefined;
  readonly projectId?: string | undefined;
}

export interface McpHttpWorkspaceSessionState {
  readonly sessionId?: string | undefined;
  readonly pinnedWorkspaceRoot?: string | undefined;
  readonly pinnedAdditionalWorkspaceRoots?: readonly string[] | undefined;
  readonly pinnedReadOnlyWorkspaceRoots?: readonly string[] | undefined;
  readonly pinnedProjectId?: string | undefined;
}

export type McpWorkspaceResolver = (
  ctx: McpRequestContext,
  method: string,
) => McpWorkspaceResolution | Promise<McpWorkspaceResolution>;

export type McpHttpWorkspaceResolver = (
  req: Request,
  session: McpHttpWorkspaceSessionState,
  method: string,
) => McpWorkspaceResolution | Promise<McpWorkspaceResolution>;

export const WORKSPACE_INDEPENDENT_MCP_METHODS: ReadonlySet<string> = new Set([
  'initialize',
  'ping',
  'notifications/initialized',
  'notifications/cancelled',
  'server/discover',
  'tools/list',
  'prompts/list',
  'resources/list',
  'resources/templates/list',
]);

export function isWorkspaceIndependentMcpMethod(method: string): boolean {
  return WORKSPACE_INDEPENDENT_MCP_METHODS.has(method);
}

export function normalizeWorkspaceRoot(workspaceRoot: string | undefined): string | undefined {
  if (typeof workspaceRoot !== 'string') return undefined;
  const trimmed = workspaceRoot.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function normalizeWorkspaceRootList(
  roots: readonly string[] | undefined,
  primaryWorkspaceRoot?: string | undefined,
): readonly string[] | undefined {
  if (!roots || roots.length === 0) return undefined;
  const primaryResolved = primaryWorkspaceRoot ? resolve(primaryWorkspaceRoot) : undefined;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of roots) {
    const trimmed = normalizeWorkspaceRoot(raw);
    if (!trimmed) continue;
    const key = resolve(trimmed);
    if (primaryResolved !== undefined && key === primaryResolved) continue;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out.length > 0 ? out : undefined;
}

function sameWorkspaceRootSet(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  const normA = (a ?? []).map((r) => resolve(r)).sort();
  const normB = (b ?? []).map((r) => resolve(r)).sort();
  if (normA.length !== normB.length) return false;
  for (let i = 0; i < normA.length; i += 1) {
    if (normA[i] !== normB[i]) return false;
  }
  return true;
}

function normalizeOptionalString(value: string | undefined): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function extractJsonRpcMethod(raw: unknown): string | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const candidate = (raw as { method?: unknown }).method;
  return typeof candidate === 'string' && candidate.length > 0 ? candidate : undefined;
}

export function extractJsonRpcId(raw: unknown): string | number | null | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const candidate = (raw as { id?: unknown }).id;
  if (
    candidate === null
    || typeof candidate === 'string'
    || (typeof candidate === 'number' && Number.isFinite(candidate))
  ) {
    return candidate;
  }
  return undefined;
}

export function toHttpWorkspaceSessionState(session?: {
  readonly id: string;
  readonly pinnedWorkspaceRoot?: string | undefined;
  readonly pinnedAdditionalWorkspaceRoots?: readonly string[] | undefined;
  readonly pinnedReadOnlyWorkspaceRoots?: readonly string[] | undefined;
  readonly pinnedProjectId?: string | undefined;
}): McpHttpWorkspaceSessionState {
  if (!session) return {};
  return {
    sessionId: session.id,
    ...(session.pinnedWorkspaceRoot !== undefined ? { pinnedWorkspaceRoot: session.pinnedWorkspaceRoot } : {}),
    ...(session.pinnedAdditionalWorkspaceRoots !== undefined ? { pinnedAdditionalWorkspaceRoots: session.pinnedAdditionalWorkspaceRoots } : {}),
    ...(session.pinnedReadOnlyWorkspaceRoots !== undefined ? { pinnedReadOnlyWorkspaceRoots: session.pinnedReadOnlyWorkspaceRoots } : {}),
    ...(session.pinnedProjectId !== undefined ? { pinnedProjectId: session.pinnedProjectId } : {}),
  };
}

export function isPinnedWorkspaceConflict(
  pinned: {
    readonly pinnedWorkspaceRoot?: string | undefined;
    readonly pinnedAdditionalWorkspaceRoots?: readonly string[] | undefined;
    readonly pinnedReadOnlyWorkspaceRoots?: readonly string[] | undefined;
    readonly pinnedProjectId?: string | undefined;
  },
  resolved: {
    readonly workspaceRoot: string;
    readonly additionalWorkspaceRoots?: readonly string[] | undefined;
    readonly readOnlyWorkspaceRoots?: readonly string[] | undefined;
    readonly projectId?: string | undefined;
  },
): boolean {
  if (pinned.pinnedWorkspaceRoot !== undefined) {
    if (resolve(resolved.workspaceRoot) !== resolve(pinned.pinnedWorkspaceRoot)) {
      return true;
    }
  }
  if (
    pinned.pinnedAdditionalWorkspaceRoots !== undefined
    || resolved.additionalWorkspaceRoots !== undefined
  ) {
    if (!sameWorkspaceRootSet(pinned.pinnedAdditionalWorkspaceRoots, resolved.additionalWorkspaceRoots)) {
      return true;
    }
  }
  if (
    pinned.pinnedReadOnlyWorkspaceRoots !== undefined
    || resolved.readOnlyWorkspaceRoots !== undefined
  ) {
    if (!sameWorkspaceRootSet(pinned.pinnedReadOnlyWorkspaceRoots, resolved.readOnlyWorkspaceRoots)) {
      return true;
    }
  }
  if (
    pinned.pinnedProjectId !== undefined
    && resolved.projectId !== undefined
    && resolved.projectId !== pinned.pinnedProjectId
  ) {
    return true;
  }
  return false;
}

export async function resolveOperatorWorkspaceRoot(
  options: {
    readonly workspaceRoot?: string | undefined;
    readonly additionalWorkspaceRoots?: readonly string[] | undefined;
    readonly readOnlyWorkspaceRoots?: readonly string[] | undefined;
    readonly resolveWorkspaceRoot?: McpWorkspaceResolver | undefined;
  },
  ctx: McpRequestContext | undefined,
  method: string,
): Promise<McpWorkspaceResolution> {
  if (options.resolveWorkspaceRoot) {
    try {
      const resolved = await options.resolveWorkspaceRoot(ctx ?? {}, method);
      if (!resolved.ok) {
        return {
          ok: false,
          code: resolved.code,
          message: resolved.message,
          ...(resolved.httpStatus !== undefined ? { httpStatus: resolved.httpStatus } : {}),
        };
      }
      const root = normalizeWorkspaceRoot(resolved.workspaceRoot);
      if (!root) {
        return {
          ok: false,
          code: MCP_ERROR_CODES.INVALID_PARAMS,
          message: 'Resolved workspace root is empty',
        };
      }
      const projectId = normalizeOptionalString(resolved.projectId) ?? normalizeOptionalString(ctx?.projectId);
      const additionalWorkspaceRoots = normalizeWorkspaceRootList(
        resolved.additionalWorkspaceRoots ?? ctx?.additionalWorkspaceRoots ?? options.additionalWorkspaceRoots,
        root,
      );
      const readOnlyWorkspaceRoots = normalizeWorkspaceRootList(
        resolved.readOnlyWorkspaceRoots ?? ctx?.readOnlyWorkspaceRoots ?? options.readOnlyWorkspaceRoots,
      );
      return {
        ok: true,
        workspaceRoot: root,
        ...(additionalWorkspaceRoots !== undefined ? { additionalWorkspaceRoots } : {}),
        ...(readOnlyWorkspaceRoots !== undefined ? { readOnlyWorkspaceRoots } : {}),
        ...(projectId !== undefined ? { projectId } : {}),
      };
    } catch (err) {
      return {
        ok: false,
        code: MCP_ERROR_CODES.INTERNAL_ERROR,
        message: `Workspace resolution failed: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  const ctxRoot = normalizeWorkspaceRoot(ctx?.workspaceRoot);
  if (ctxRoot) {
    const projectId = normalizeOptionalString(ctx?.projectId);
    const additionalWorkspaceRoots = normalizeWorkspaceRootList(
      ctx?.additionalWorkspaceRoots ?? options.additionalWorkspaceRoots,
      ctxRoot,
    );
    const readOnlyWorkspaceRoots = normalizeWorkspaceRootList(
      ctx?.readOnlyWorkspaceRoots ?? options.readOnlyWorkspaceRoots,
    );
    return {
      ok: true,
      workspaceRoot: ctxRoot,
      ...(additionalWorkspaceRoots !== undefined ? { additionalWorkspaceRoots } : {}),
      ...(readOnlyWorkspaceRoots !== undefined ? { readOnlyWorkspaceRoots } : {}),
      ...(projectId !== undefined ? { projectId } : {}),
    };
  }

  const staticRoot = normalizeWorkspaceRoot(options.workspaceRoot);
  if (staticRoot) {
    const projectId = normalizeOptionalString(ctx?.projectId);
    const additionalWorkspaceRoots = normalizeWorkspaceRootList(
      ctx?.additionalWorkspaceRoots ?? options.additionalWorkspaceRoots,
      staticRoot,
    );
    const readOnlyWorkspaceRoots = normalizeWorkspaceRootList(
      ctx?.readOnlyWorkspaceRoots ?? options.readOnlyWorkspaceRoots,
    );
    return {
      ok: true,
      workspaceRoot: staticRoot,
      ...(additionalWorkspaceRoots !== undefined ? { additionalWorkspaceRoots } : {}),
      ...(readOnlyWorkspaceRoots !== undefined ? { readOnlyWorkspaceRoots } : {}),
      ...(projectId !== undefined ? { projectId } : {}),
    };
  }

  return {
    ok: false,
    code: MCP_ERROR_CODES.INVALID_PARAMS,
    message: `No workspace root configured or resolved for ${method}`,
  };
}

export interface MutableHttpWorkspaceSession {
  readonly id: string;
  pinnedWorkspaceRoot?: string | undefined;
  pinnedAdditionalWorkspaceRoots?: readonly string[] | undefined;
  pinnedReadOnlyWorkspaceRoots?: readonly string[] | undefined;
  pinnedProjectId?: string | undefined;
}

export type HttpWorkspaceResolutionOutcome =
  | {
      readonly action: 'proceed';
      readonly workspaceRoot?: string | undefined;
      readonly additionalWorkspaceRoots?: readonly string[] | undefined;
      readonly readOnlyWorkspaceRoots?: readonly string[] | undefined;
      readonly projectId?: string | undefined;
    }
  | {
      readonly action: 'reject';
      readonly reason: 'mutation' | 'resolution-failed';
      readonly httpStatus: number;
      readonly code: number;
      readonly message: string;
    };

export async function resolveHttpMcpWorkspaceForRequest(params: {
  readonly req: Request;
  readonly method: string | undefined;
  readonly session?: MutableHttpWorkspaceSession | undefined;
  readonly resolveHttpWorkspaceRoot?: McpHttpWorkspaceResolver | undefined;
}): Promise<HttpWorkspaceResolutionOutcome> {
  const { req, method, session, resolveHttpWorkspaceRoot } = params;
  if (!resolveHttpWorkspaceRoot) {
    return { action: 'proceed' };
  }
  if (method === 'notifications/cancelled') {
    return { action: 'proceed' };
  }

  const isPinned = session?.pinnedWorkspaceRoot !== undefined;
  const requiresWorkspace = Boolean(method) && !WORKSPACE_INDEPENDENT_MCP_METHODS.has(method!);
  const isInit = method === 'initialize';

  if (!isPinned && !requiresWorkspace && !isInit) {
    return { action: 'proceed' };
  }

  const sessionState = toHttpWorkspaceSessionState(session);
  const methodLabel = method ?? '';
  let resolved: McpWorkspaceResolution;
  try {
    resolved = await resolveHttpWorkspaceRoot(req, sessionState, methodLabel);
  } catch (err) {
    resolved = {
      ok: false,
      code: MCP_ERROR_CODES.INTERNAL_ERROR,
      message: `Workspace resolution failed: ${err instanceof Error ? err.message : String(err)}`,
      httpStatus: 500,
    };
  }

  if (resolved.ok) {
    const root = normalizeWorkspaceRoot(resolved.workspaceRoot);
    if (!root) {
      resolved = {
        ok: false,
        code: MCP_ERROR_CODES.INVALID_PARAMS,
        message: 'Resolved workspace root is empty',
        httpStatus: 400,
      };
    } else {
      const projectId = normalizeOptionalString(resolved.projectId);
      const additionalWorkspaceRoots = normalizeWorkspaceRootList(resolved.additionalWorkspaceRoots, root);
      const readOnlyWorkspaceRoots = normalizeWorkspaceRootList(resolved.readOnlyWorkspaceRoots);
      if (isPinned && session) {
        if (isPinnedWorkspaceConflict(session, { workspaceRoot: root, additionalWorkspaceRoots, readOnlyWorkspaceRoots, projectId })) {
          return {
            action: 'reject',
            reason: 'mutation',
            httpStatus: 400,
            code: MCP_ERROR_CODES.INVALID_PARAMS,
            message: 'Session workspace binding is pinned and cannot be changed mid-session',
          };
        }
        if (session.pinnedProjectId === undefined && projectId !== undefined) {
          session.pinnedProjectId = projectId;
        }
        const effectiveProjectId = projectId ?? session.pinnedProjectId;
        return {
          action: 'proceed',
          workspaceRoot: root,
          ...(additionalWorkspaceRoots !== undefined ? { additionalWorkspaceRoots } : {}),
          ...(readOnlyWorkspaceRoots !== undefined ? { readOnlyWorkspaceRoots } : {}),
          ...(effectiveProjectId !== undefined ? { projectId: effectiveProjectId } : {}),
        };
      }
      if (session && (isInit || requiresWorkspace)) {
        session.pinnedWorkspaceRoot = root;
        session.pinnedAdditionalWorkspaceRoots = additionalWorkspaceRoots;
        session.pinnedReadOnlyWorkspaceRoots = readOnlyWorkspaceRoots;
        session.pinnedProjectId = projectId;
      }
      return {
        action: 'proceed',
        workspaceRoot: root,
        ...(additionalWorkspaceRoots !== undefined ? { additionalWorkspaceRoots } : {}),
        ...(readOnlyWorkspaceRoots !== undefined ? { readOnlyWorkspaceRoots } : {}),
        ...(projectId !== undefined ? { projectId } : {}),
      };
    }
  }

  const httpStatus = resolved.httpStatus ?? 400;
  if (isPinned) {
    return {
      action: 'reject',
      reason: requiresWorkspace ? 'resolution-failed' : 'mutation',
      httpStatus,
      code: resolved.code,
      message: resolved.message,
    };
  }
  if (requiresWorkspace) {
    return {
      action: 'reject',
      reason: 'resolution-failed',
      httpStatus,
      code: resolved.code,
      message: resolved.message,
    };
  }
  return { action: 'proceed' };
}

export const wrongBody = (message: string): Response =>
  Response.json({ jsonrpc: '2.0', id: null, error: { code: -32700, message } }, { status: 400 });

/** Stands for the message of a request that brought no JSON. */
export const NO_JSON = Symbol('no JSON');

/** Reads the message that a request brings, of any size that there is memory for, or says what to answer when it can't be had. */
export async function readRequestMessage(req: Request): Promise<{ readonly message: unknown } | { readonly refusal: Response }> {
  const refused = (body: string, status: number): { readonly refusal: Response } => ({ refusal: new Response(body, { status }) });
  const isGone = (): { readonly refusal: Response } => refused('Client Closed Request', 499);
  const hasRoom = roomForGrowing();
  const announced = Number(req.headers.get('content-length') ?? 0);
  if (announced > 0 && !hasRoom(announced)) return refused(noRoomText(announced), 413);
  if (req.signal.aborted) return isGone();
  if (!req.body) return { message: NO_JSON };
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  const onAbort = (): void => {
    void reader.cancel().catch(() => {});
  };
  req.signal.addEventListener('abort', onAbort, { once: true });
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (req.signal.aborted) {
        await reader.cancel().catch(() => {});
        return isGone();
      }
      if (!value) continue;
      total += value.byteLength;
      if (!hasRoom(total)) {
        await reader.cancel().catch(() => {});
        return refused(noRoomText(total), 413);
      }
      chunks.push(value);
    }
  } catch {
    return req.signal.aborted ? isGone() : { refusal: wrongBody('Failed to read request body') };
  } finally {
    req.signal.removeEventListener('abort', onAbort);
    reader.releaseLock();
  }
  const message = await readJsonBytes(chunks, parseJsonExactly).catch(() => NO_JSON);
  return req.signal.aborted ? isGone() : { message };
}

export function buildWorkspaceRejectionResponse(
  id: string | number | null | undefined,
  code: number,
  message: string,
  httpStatus = 400,
  sessionId?: string | undefined,
): Response {
  return Response.json(
    {
      jsonrpc: '2.0',
      id: id ?? null,
      error: { code, message },
    },
    {
      status: httpStatus,
      ...(sessionId ? { headers: { 'Mcp-Session-Id': sessionId } } : {}),
    },
  );
}

export function withResolvedWorkspaceContext(
  base: McpRequestContext,
  outcome: Extract<HttpWorkspaceResolutionOutcome, { readonly action: 'proceed' }>,
): McpRequestContext {
  return {
    ...base,
    ...(outcome.workspaceRoot !== undefined ? { workspaceRoot: outcome.workspaceRoot } : {}),
    ...(outcome.additionalWorkspaceRoots !== undefined ? { additionalWorkspaceRoots: outcome.additionalWorkspaceRoots } : {}),
    ...(outcome.readOnlyWorkspaceRoots !== undefined ? { readOnlyWorkspaceRoots: outcome.readOnlyWorkspaceRoots } : {}),
    ...(outcome.projectId !== undefined ? { projectId: outcome.projectId } : {}),
  };
}

export async function runHttpMcpWorkspaceBatch(params: {
  readonly items: readonly unknown[];
  readonly req: Request;
  readonly sessionId: string;
  readonly protocolVersionHeader?: string | undefined;
  readonly getSession: () => MutableHttpWorkspaceSession | null | undefined;
  readonly touchSession?: ((session: MutableHttpWorkspaceSession) => void) | undefined;
  readonly recheckAuth: () => Promise<boolean>;
  readonly resolveHttpWorkspaceRoot?: McpHttpWorkspaceResolver | undefined;
  readonly handleMessage: (raw: unknown, ctx: McpRequestContext) => Promise<JsonRpcResponse | undefined>;
  readonly sessionMissingResponse: () => Response;
  readonly includeSessionIdOnReject?: boolean | undefined;
}): Promise<
  | { readonly status: 'ok'; readonly replies: JsonRpcResponse[] }
  | { readonly status: 'response'; readonly response: Response }
> {
  const replies: JsonRpcResponse[] = [];
  for (const item of params.items) {
    if (!(await params.recheckAuth())) {
      return { status: 'response', response: new Response('Unauthorized', { status: 401 }) };
    }
    const currentSession = params.getSession();
    if (currentSession === null) {
      return { status: 'response', response: params.sessionMissingResponse() };
    }
    if (currentSession !== undefined) {
      params.touchSession?.(currentSession);
    }
    const wsOutcome = await resolveHttpMcpWorkspaceForRequest({
      req: params.req,
      method: extractJsonRpcMethod(item),
      session: currentSession,
      resolveHttpWorkspaceRoot: params.resolveHttpWorkspaceRoot,
    });
    if (wsOutcome.action === 'reject') {
      if (wsOutcome.reason === 'mutation') {
        return {
          status: 'response',
          response: buildWorkspaceRejectionResponse(
            null,
            wsOutcome.code,
            wsOutcome.message,
            wsOutcome.httpStatus,
            params.includeSessionIdOnReject ? currentSession?.id : undefined,
          ),
        };
      }
      const itemId = extractJsonRpcId(item);
      if (itemId !== undefined) {
        replies.push({ jsonrpc: '2.0', id: itemId, error: { code: wsOutcome.code, message: wsOutcome.message } });
      }
      continue;
    }
    const res = await params.handleMessage(
      item,
      withResolvedWorkspaceContext(
        {
          sessionId: params.sessionId,
          ...(params.protocolVersionHeader !== undefined ? { protocolVersionHeader: params.protocolVersionHeader } : {}),
          signal: params.req.signal,
        },
        wsOutcome,
      ),
    );
    if (res) replies.push(res);
  }
  if (!(await params.recheckAuth())) {
    return { status: 'response', response: new Response('Unauthorized', { status: 401 }) };
  }
  return { status: 'ok', replies };
}
