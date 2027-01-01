import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { compactWireIds } from '@goodvibes/client-runtime';
import {
  ANSWER_LATER_STATUS,
  CALL_ENDED,
  EventDomainSchema,
  eventWithFilesUpTo,
  getEventDomain,
  SPOKEN_CALLS,
  STREAM_FILES_CHARS,
  unrefTimer,
  type EventDomain,
  type EventEnvelope,
  type PermissionMode,
  type ProjectRecord,
  type RiskClass,
  type RpcOutcome,
} from '@goodvibes/contracts';
import { hasLongText, isLongerThan, jsonOf, LongJson } from '@goodvibes/contracts/large-json';
import type { JudgmentPort } from '@goodvibes/judgment';
import { ClientLiveDeltaTracker, EventFeed } from '@goodvibes/kernel';
import {
  isMutatingMethod,
  RELAY_CODE_HEADER,
  STEP_UP_ASSERTION_HEADER,
} from '../opt-in-ports.ts';
import { extractOutgoingTaintSpecForTool, type PolicyRequest } from '@goodvibes/policy';
import { Pace, resolvePathThroughSymlinks } from '@goodvibes/sandbox';
import {
  createUniversalHttpMcpHandler,
  type McpHttpWorkspaceSessionState,
  type McpWorkspaceResolution,
} from '@goodvibes/tools-core';
import {
  authorizePrincipalSessionScope,
  getPrincipalRedactionContext,
  isPeerPrincipal,
  isRelayedHttpRequest,
  isRemoteAccess,
  isRestrictedDevicePrincipal,
  PEER_DENIED_EVENT_DOMAINS,
  relayStepUpVerifiedStorage,
  requestLoginStorage,
  requestOriginStorage,
  requestPrincipalStorage,
  requestRelayedStorage,
  requestRpcTransportStorage,
  requestTransportStorage,
  RESTRICTED_DEVICE_DENIED_EVENT_DOMAINS,
  sanitizeEventEnvelopeForPrincipal,
  securityHeaders,
  snapshotForConnection,
  stepCallStorage,
  toPrincipalIdempotencyScope,
  toPrincipalKey,
  validateWorkspaceInUse,
  whyNot,
  type ActiveSseClient,
  type AuthPrincipal,
  type DeviceAuthKind,
  type ResolvedRequestAuth,
  type WsData,
} from '../auth-principals.ts';
import { CleanedReplies } from '../streamed-reply-redaction.ts';
import type { DaemonContext } from '../daemon-context.ts';
import { MCP_RESTART_WAIT_MS } from '../mcp-manager.ts';
import { tellingQuestions } from '../remote-work-questions.ts';
import { eventWithContents } from '../tool-output-files.ts';
import { TextsOnce } from '../text-delta-dedup.ts';
import { HeldNotes, type Note } from './change-notifications.ts';
import { countConnection } from './connected-devices.ts';
import type { HttpRequestContext } from './loopback-uid.ts';
import { callOfRequest, readCall, rpcParts, type ReadCall } from './chunked-rpc-body.ts';
import {
  BodyTooLargeError,
  markWsDataRemoteNonLoopback,
  NOT_ITS_ADDRESS,
  readRequestPieces,
  type HttpRequestHelpers,
  type HttpRouterState,
} from './shared.ts';
import { SharedEvents } from './shared-events.ts';
import { AnswerPortions, heldForSlowClient } from './response-backpressure.ts';
import { createBunWebsocketHandler } from './ws-handler.ts';

/** So much of the event stream is made before its reader takes it. */
const SSE_QUEUE_BYTES = 65_536;
/**
 * WebKit on Linux, which the desktop app shows its pages with there: of a piece of an answer that goes on it gives the page
 * the first 124 bytes, and often the rest only when more comes.
 */
const holdsPiecesBack = (browser: string | null): boolean => browser !== null && /\bLinux\b.*\bAppleWebKit\//.test(browser) && !browser.includes('Chrome/');
/** After such pauses more comes for it. The first one can be too early on a busy computer. */
const MORE_AFTER_MS = [30, 220, 750] as const;
/** Apps up to 4.4.0 end the stream at a line over 4 MB, `data: ` counted, and get to the same line again. */
const OLDER_CLIENT_LINE_CHARS = 4 * 1024 * 1024 - 16;
/** So long a request waits for the end of its call where the app can be told of that later. After it the answer takes one more request. */
const REQUEST_HELD_MS = 100;

async function takesLongerThan(work: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const later = new Promise<true>((resolve) => { timer = setTimeout(() => resolve(true), ms); });
  try {
    return await Promise.race([work.then(() => false), later]);
  } finally {
    clearTimeout(timer);
  }
}

const tooLarge = (err: BodyTooLargeError): Response =>
  Response.json({ ok: false, code: 'PAYLOAD_TOO_LARGE', message: err.message }, { status: 413, headers: { connection: 'close' } });

const eventStreamHeaders = (): Record<string, string> => ({
  'Content-Type': 'text/event-stream; charset=utf-8',
  'Cache-Control': 'no-cache, no-transform',
  Connection: 'keep-alive',
  'X-Accel-Buffering': 'no',
  ...securityHeaders(),
});

function* partsOf(head: string, json: string | LongJson): Generator<string> {
  yield head;
  if (typeof json === 'string') yield json;
  else yield* json;
  yield '\n\n';
}

/**
 * What came of a call. With a very long text in it, such as a calendar file, it goes out piece by piece as the client reads it,
 * and nothing else waits for all of it.
 */
function answerWith(res: RpcOutcome, httpCtx: HttpRequestContext): Response {
  const status = res.ok ? 200 : res.status;
  if (!hasLongText(res)) return Response.json(res, { status });
  const pieces = new LongJson(res)[Symbol.iterator]();
  const encoder = new TextEncoder();
  const pace = new Pace();
  return heldForSlowClient(new Response(new ReadableStream<Uint8Array>({
    pull: async (controller) => {
      if (pace.isDue()) await pace.rest();
      const { done, value } = pieces.next();
      if (done) controller.close();
      else controller.enqueue(encoder.encode(value));
    },
  }), { status, headers: { 'content-type': 'application/json;charset=utf-8' } }), httpCtx);
}

export interface RpcSseWsHandlers {
  readonly universalHttpMcp: ReturnType<typeof createUniversalHttpMcpHandler>;
  readonly handleWsUpgrade: (
    req: Request,
    httpCtx: HttpRequestContext,
    helpers: HttpRequestHelpers,
  ) => Response | Promise<Response | undefined> | undefined;
  readonly handleSseEvents: (
    req: Request,
    httpCtx: HttpRequestContext,
    helpers: HttpRequestHelpers,
  ) => Response | Promise<Response>;
  /** Opens a connection that several tabs get their events over, or ends the stream of a tab that has `left` it. */
  readonly handleSharedEvents: (
    req: Request,
    httpCtx: HttpRequestContext,
    helpers: HttpRequestHelpers,
  ) => Response | Promise<Response>;
  readonly handleMcpRequest: (
    req: Request,
    httpCtx: HttpRequestContext,
    helpers: HttpRequestHelpers,
  ) => Promise<Response>;
  readonly handleRpcPost: (
    req: Request,
    httpCtx: HttpRequestContext,
    helpers: HttpRequestHelpers,
  ) => Response | Promise<Response>;
  readonly handleRpcParts: (req: Request, helpers: HttpRequestHelpers) => Promise<Response>;
  readonly createBunWebsocketHandler: () => NonNullable<Parameters<typeof Bun.serve<WsData>>[0]['websocket']>;
}

export function createRpcSseWsHandlers(daemon: DaemonContext, state: HttpRouterState): RpcSseWsHandlers {
  const {
    dataDir,
    clockNow,
    sink,
    policy,
    tools,
    registry,
    exposure,
    live,
    auth,
    codeIndexes,
    hasOsContainment,
  } = daemon;
  const { sessionScopeLookup, stepUpVerifiedWsTickets } = state;

  // Universal HTTP MCP endpoint (Streamable HTTP `/mcp`, `/api/mcp` + MCP 2024-11-05 HTTP+SSE `/mcp/sse`, `/mcp/messages`)
  // Strictly owner-only: paired devices and peer links must use scoped `/api/rpc` & `/ws` subject to `peerCeiling`.
  const mcpSseClosers = new WeakMap<Request, () => void>();
  const mcpSseCleanups = new WeakMap<Request, () => void>();
  const validMcpRiskClasses = new Set<RiskClass>(['read', 'write', 'exec', 'network', 'admin']);

  const resolveHttpMcpRegisteredProject = (
    req: Request,
    session: McpHttpWorkspaceSessionState,
  ): McpWorkspaceResolution => {
    const projects = sink.listProjects();
    const registeredList = projects.length > 0
      ? projects.map((p) => p.id).join(', ')
      : '(none)';

    const validateRegisteredProject = (project: ProjectRecord): McpWorkspaceResolution => {
      try {
        const safeRoot = validateWorkspaceInUse(project.path);
        return { ok: true, workspaceRoot: safeRoot, projectId: project.id };
      } catch (err) {
        return {
          ok: false,
          code: -32602,
          message: err instanceof Error ? err.message : `Invalid workspace path for project "${project.id}"`,
          httpStatus: 400,
        };
      }
    };

    const matchProjectByWorkspace = (rawWorkspace: string): {
      readonly ok: true;
      readonly project: ProjectRecord;
    } | {
      readonly ok: false;
      readonly error: McpWorkspaceResolution;
    } => {
      let safeWorkspace: string;
      try {
        safeWorkspace = validateWorkspaceInUse(rawWorkspace);
      } catch (err) {
        return {
          ok: false,
          error: {
            ok: false,
            code: -32602,
            message: err instanceof Error ? err.message : `Invalid workspace path "${rawWorkspace}"`,
            httpStatus: 400,
          },
        };
      }
      let safeReal: string;
      try {
        safeReal = resolvePathThroughSymlinks(safeWorkspace);
      } catch {
        safeReal = safeWorkspace;
      }
      const matched = projects.find((p) => {
        const projResolved = resolve(p.path);
        if (projResolved === safeWorkspace) return true;
        try {
          return resolvePathThroughSymlinks(projResolved) === safeReal;
        } catch {
          return false;
        }
      });
      if (!matched) {
        return {
          ok: false,
          error: {
            ok: false,
            code: -32602,
            message: `Workspace "${safeWorkspace}" is not a registered project. Registered projects: ${registeredList}`,
            httpStatus: 400,
          },
        };
      }
      return { ok: true, project: matched };
    };

    let reqUrl: URL | null = null;
    try {
      reqUrl = new URL(req.url);
    } catch {
      reqUrl = null;
    }

    const headerProjectId = req.headers.get('x-goodvibes-project-id')?.trim() || undefined;
    const queryProjectId = reqUrl?.searchParams.get('projectId')?.trim() || undefined;
    const headerWorkspace = req.headers.get('x-goodvibes-workspace')?.trim() || undefined;
    const queryWorkspace = reqUrl?.searchParams.get('workspace')?.trim() || undefined;
    const headerSessionId = req.headers.get('x-goodvibes-session-id')?.trim() || undefined;
    const querySessionId = reqUrl?.searchParams.get('sessionId')?.trim() || undefined;
    const headerAdditionalRaw = req.headers.get('x-goodvibes-additional-workspaces')?.trim() || undefined;
    const queryAdditionalRaw = reqUrl?.searchParams.get('additionalWorkspaces')?.trim() || undefined;

    const enrichWithAdditionalWorkspaces = (base: McpWorkspaceResolution): McpWorkspaceResolution => {
      if (!base.ok) return base;
      const additional: string[] = [];
      const readOnly: string[] = [];
      const seen = new Set<string>([resolve(base.workspaceRoot)]);
      const addExtra = (rawPath: string, isRo?: boolean): McpWorkspaceResolution | null => {
        let safeExtra: string;
        try {
          safeExtra = validateWorkspaceInUse(rawPath);
        } catch (err) {
          return {
            ok: false,
            code: -32602,
            message: err instanceof Error ? err.message : `Invalid additional workspace "${rawPath}"`,
            httpStatus: 400,
          };
        }
        const key = resolve(safeExtra);
        if (seen.has(key)) return null;
        seen.add(key);
        additional.push(safeExtra);
        if (isRo) readOnly.push(safeExtra);
        return null;
      };

      const explicitSessionId = headerSessionId ?? querySessionId;
      if (explicitSessionId) {
        const sessRoots = sink.listSessionWorkspaces(explicitSessionId);
        for (const r of sessRoots) {
          const errRes = addExtra(r.worktreePath ?? r.path, r.readOnly === true);
          if (errRes) return errRes;
        }
      }
      const explicitAdditionalStr = headerAdditionalRaw ?? queryAdditionalRaw;
      if (explicitAdditionalStr) {
        for (const token of explicitAdditionalStr.split(',').map((s) => s.trim()).filter(Boolean)) {
          const byId = projects.find((p) => p.id === token);
          if (byId) {
            const errRes = addExtra(byId.path);
            if (errRes) return errRes;
          } else {
            const matched = matchProjectByWorkspace(token);
            if (!matched.ok) return matched.error;
            const errRes = addExtra(matched.project.path);
            if (errRes) return errRes;
          }
        }
      } else if (session.pinnedAdditionalWorkspaceRoots && session.pinnedAdditionalWorkspaceRoots.length > 0) {
        const pinnedRo = new Set((session.pinnedReadOnlyWorkspaceRoots ?? []).map((r) => resolve(r)));
        for (const pinnedExtra of session.pinnedAdditionalWorkspaceRoots) {
          const matchedPinnedExtra = matchProjectByWorkspace(pinnedExtra);
          if (!matchedPinnedExtra.ok) {
            return {
              ok: false,
              code: -32602,
              message: `Pinned additional MCP workspace "${pinnedExtra}" is no longer a registered project. Registered projects: ${registeredList}`,
              httpStatus: 400,
            };
          }
          const errRes = addExtra(matchedPinnedExtra.project.path, pinnedRo.has(resolve(pinnedExtra)));
          if (errRes) return errRes;
        }
      }
      return {
        ...base,
        ...(additional.length > 0 ? { additionalWorkspaceRoots: additional } : {}),
        ...(readOnly.length > 0 ? { readOnlyWorkspaceRoots: readOnly } : {}),
      };
    };

    if (headerProjectId && queryProjectId && headerProjectId !== queryProjectId) {
      return {
        ok: false,
        code: -32602,
        message: 'Conflicting X-GoodVibes-Project-Id header and projectId query parameter',
        httpStatus: 400,
      };
    }
    if (headerWorkspace && queryWorkspace && resolve(headerWorkspace) !== resolve(queryWorkspace)) {
      return {
        ok: false,
        code: -32602,
        message: 'Conflicting X-GoodVibes-Workspace header and workspace query parameter',
        httpStatus: 400,
      };
    }

    const explicitProjectId = headerProjectId ?? queryProjectId;
    const explicitWorkspace = headerWorkspace ?? queryWorkspace;

    // 1. Explicit header/query selector strictly validated against registered projects
    if (explicitProjectId !== undefined || explicitWorkspace !== undefined) {
      let projectById: ProjectRecord | undefined;
      if (explicitProjectId !== undefined) {
        projectById = projects.find((p) => p.id === explicitProjectId);
        if (!projectById) {
          return {
            ok: false,
            code: -32602,
            message: `Unknown MCP project "${explicitProjectId}". Registered projects: ${registeredList}`,
            httpStatus: 400,
          };
        }
      }
      let projectByWs: ProjectRecord | undefined;
      if (explicitWorkspace !== undefined) {
        const matchedWs = matchProjectByWorkspace(explicitWorkspace);
        if (!matchedWs.ok) return matchedWs.error;
        projectByWs = matchedWs.project;
      }
      if (projectById && projectByWs && projectById.id !== projectByWs.id) {
        return {
          ok: false,
          code: -32602,
          message: `Conflicting projectId ("${projectById.id}") and workspace ("${projectByWs.id}") selectors`,
          httpStatus: 400,
        };
      }
      return enrichWithAdditionalWorkspaces(validateRegisteredProject(projectById ?? projectByWs!));
    }

    // 2. Re-validate already pinned session against live sink.listProjects() on every call
    if (session.pinnedProjectId !== undefined) {
      const livePinned = projects.find((p) => p.id === session.pinnedProjectId);
      if (!livePinned) {
        return {
          ok: false,
          code: -32602,
          message: `Pinned MCP project "${session.pinnedProjectId}" is no longer registered. Registered projects: ${registeredList}`,
          httpStatus: 400,
        };
      }
      return enrichWithAdditionalWorkspaces(validateRegisteredProject(livePinned));
    }
    if (session.pinnedWorkspaceRoot !== undefined) {
      const matchedPinned = matchProjectByWorkspace(session.pinnedWorkspaceRoot);
      if (!matchedPinned.ok) {
        return {
          ok: false,
          code: -32602,
          message: `Pinned MCP workspace "${session.pinnedWorkspaceRoot}" is no longer a registered project. Registered projects: ${registeredList}`,
          httpStatus: 400,
        };
      }
      return enrichWithAdditionalWorkspaces(validateRegisteredProject(matchedPinned.project));
    }

    // 3. Single registered project fallback
    if (projects.length === 1) {
      return enrichWithAdditionalWorkspaces(validateRegisteredProject(projects[0]!));
    }

    // 4. Fail closed (0 or >1 registered projects with no explicit selector) — NEVER fall back to process.cwd()
    if (projects.length === 0) {
      return {
        ok: false,
        code: -32602,
        message: 'No registered projects available for HTTP MCP. Register a project first (registered projects: none).',
        httpStatus: 400,
      };
    }
    return {
      ok: false,
      code: -32602,
      message: `Multiple registered projects exist (${registeredList}); specify X-GoodVibes-Project-Id / X-GoodVibes-Workspace header or ?projectId= / ?workspace= query parameter.`,
      httpStatus: 400,
    };
  };

  const universalHttpMcp = createUniversalHttpMcpHandler({
    tools,
    whenToolsAreThere: async (signal) => {
      const connecting = daemon.mcpServersInFirstTry(undefined, MCP_RESTART_WAIT_MS);
      if (!daemon.pluginHost.isLoading(['register.tool']) && connecting.length === 0) return;
      const tooLong = AbortSignal.timeout(MCP_RESTART_WAIT_MS);
      const limit = signal ? AbortSignal.any([signal, tooLong]) : tooLong;
      await daemon.pluginHost.whenLoaded(['register.tool'], limit);
      await daemon.whenFirstTriesAreOver(connecting, limit, MCP_RESTART_WAIT_MS);
    },
    resolveHttpWorkspaceRoot: (req, session) => resolveHttpMcpRegisteredProject(req, session),
    exposure,
    taintLedger: policy.taintLedger,
    requireOsContainment: () => policy.requiresOsContainment(),
    isAllowedHost: auth.isAllowedMcpHost,
    isAllowedOrigin: auth.isAllowedMcpOrigin,
    get judgmentPort(): JudgmentPort | undefined {
      return live.currentJudgmentPort;
    },
    resolveOwnerKey: (req) => {
      const principal = auth.resolveRequestPrincipal(req, false);
      if (!principal || principal.kind !== 'owner') return undefined;
      return 'owner';
    },
    isRequestStillAuthorized: (req) => {
      if (req.signal.aborted) return false;
      if (live.daemonStopped) return false;
      const liveAuth = auth.resolveRequestAuth(req);
      if (!liveAuth || liveAuth.principal.kind !== 'owner') return false;
      if (!auth.isCookieSessionAlive(liveAuth.cookieId)) return false;
      if (auth.rejectInvalidPresentedRelayCode(req.headers, { recordLastSeen: false }) !== null) return false;
      return true;
    },
    isStreamAlive: (req) => {
      const closeTrackedSse = (): false => {
        mcpSseClosers.get(req)?.();
        return false;
      };
      if (req.signal.aborted || live.daemonStopped) return closeTrackedSse();
      const liveAuth = auth.resolveRequestAuth(req);
      if (!liveAuth || liveAuth.principal.kind !== 'owner') {
        return closeTrackedSse();
      }
      if (!auth.isCookieSessionAlive(liveAuth.cookieId)) {
        return closeTrackedSse();
      }
      if (auth.rejectInvalidPresentedRelayCode(req.headers, { recordLastSeen: false }) !== null) {
        return closeTrackedSse();
      }
      return true;
    },
    onStreamClose: (req) => {
      mcpSseCleanups.get(req)?.();
    },
    onSessionEnd: (sessionId) => {
      if (sink.isClosed()) return;
      sink.toolMemory.forget(sessionId);
      void daemon.execution?.pythonPtc.teardownSession(sessionId).catch(() => {});
    },
    policyCheck: async (req) => {
      const riskClass: RiskClass = validMcpRiskClasses.has(req.riskClass as RiskClass)
        ? (req.riskClass as RiskClass)
        : 'admin';
      const argsRec = req.args && typeof req.args === 'object' && !Array.isArray(req.args)
        ? (req.args as Record<string, unknown>)
        : {};
      const cmd = typeof argsRec['command'] === 'string' ? argsRec['command'] : undefined;
      const targetPaths: string[] = [];
      for (const k of ['path', 'dir', 'cwd']) {
        const v = argsRec[k];
        if (typeof v === 'string' && v.trim()) targetPaths.push(v);
      }
      const sid = req.sessionId ?? 'daemon-http-mcp';
      const mode = sink.getSetting<PermissionMode>('permissions.mode', 'jev-decides');
      const mcpTaintSpec = extractOutgoingTaintSpecForTool(req.toolName, argsRec);
      const mcpOwnerEmail = live.ownerProfileStore?.get()?.email?.trim();
      const asked: PolicyRequest = {
        sessionId: sid,
        workspaceRoot: req.workspaceRoot,
        ...(req.additionalWorkspaceRoots && req.additionalWorkspaceRoots.length > 0
          ? { additionalWorkspaceRoots: req.additionalWorkspaceRoots }
          : {}),
        toolName: req.toolName,
        riskClass,
        summary: `HTTP MCP ${req.toolName}`,
        mode,
        goodvibesHomes: [dataDir],
        sandboxed: await hasOsContainment(),
        temporaryFolders: req.temporaryFolders,
        rawInput: argsRec,
        ownsItsInput: tools.get(req.toolName)?.ownsItsInput,
        ...(mcpTaintSpec && Object.keys(mcpTaintSpec.outgoingFields).length > 0 ? { outgoingFields: mcpTaintSpec.outgoingFields } : {}),
        ...(mcpTaintSpec && mcpTaintSpec.exactMatchFields.length > 0 ? { exactMatchFields: mcpTaintSpec.exactMatchFields } : {}),
        ...(mcpTaintSpec && mcpTaintSpec.stripQuotedFields.length > 0 ? { stripQuotedFields: mcpTaintSpec.stripQuotedFields } : {}),
        ...(mcpOwnerEmail ? { ownerAddresses: [mcpOwnerEmail] } : {}),
        ...(cmd ? { command: cmd } : {}),
        ...(targetPaths.length > 0 ? { targetPaths } : {}),
      };
      const dec = await policy.evaluate(asked);
      return {
        allowed: dec.action === 'allow',
        reason: dec.reason,
        ...(dec.action === 'allow' && policy.hasConfirmed(asked, dec.deletes ?? []) ? { confirmedByUser: true } : {}),
        ...(dec.action !== 'deny' && dec.isolateNetwork === true ? { isolateNetwork: true } : {}),
        isReadOnlySession: mode === 'plan',
      };
    },
    onToolResult: ({ toolName, args, result, workspaceRoot: wsRoot, additionalWorkspaceRoots }) => {
      if (!result.ok) return;
      if (toolName === 'write' || toolName === 'edit' || toolName === 'multi_edit' || toolName === 'undo_edit' || tools.get(toolName)?.writesPath) {
        const reindexInput = toolName === 'undo_edit' && result.summary ? { path: result.summary } : args;
        codeIndexes.noteWrite({ workspaceRoot: wsRoot, additionalWorkspaceRoots }, reindexInput);
        const argPath = args && typeof args === 'object' && !Array.isArray(args)
          && typeof (args as Record<string, unknown>)['path'] === 'string'
          ? (args as Record<string, unknown>)['path'] as string
          : undefined;
        const writtenRel = toolName === 'undo_edit' ? (result.summary ?? argPath) : (argPath ?? result.summary);
        if (writtenRel) live.watchersRegistry?.noteOwnWrite(resolve(wsRoot, writtenRel));
      }
    },
  });

  const handleWsUpgrade: RpcSseWsHandlers['handleWsUpgrade'] = (req, httpCtx, helpers) => {
    const { url, reqOrigin, allowedCorsOrigin, isAllowedForRequest, classifyRequestTransport } = helpers;
    const syncAuthRes = auth.resolveRequestAuth(req);
    const protoHeader = req.headers.get('sec-websocket-protocol') ?? '';
    const protos = protoHeader.split(',').map((s) => s.trim()).filter(Boolean);
    const ticketProto = protos.find((p) => p.startsWith('gv-ticket.'));
    let ticketEntry: ReturnType<typeof auth.wsTickets.get>;
    if (ticketProto) {
      const ticketVal = ticketProto.slice('gv-ticket.'.length);
      ticketEntry = auth.wsTickets.get(ticketVal);
      auth.wsTickets.delete(ticketVal); // Strictly single-use even when cookie/Bearer auth is also present
      stepUpVerifiedWsTickets.delete(ticketVal);
    }
    const finishWsUpgrade = (initialAuthRes: ReturnType<typeof auth.resolveRequestAuth>): Response | undefined => {
      let authRes = initialAuthRes;
      if (!authRes && !auth.hasExplicitBearerAuth(req.headers) && ticketEntry && ticketEntry.expiresAt > clockNow() && ticketEntry.origin === reqOrigin) {
        const cookieStillValid = !ticketEntry.cookieId
          || (() => {
            const s = auth.browserSessions.get(ticketEntry.cookieId);
            return Boolean(s && clockNow() <= s.expiresAt);
          })();
        const p = cookieStillValid ? auth.revalidateStoredPrincipal(ticketEntry) : null;
        if (p) {
          authRes = {
            principal: p,
            viaCookie: Boolean(ticketEntry.cookieId),
            rawToken: ticketEntry.rawToken,
            authSource: ticketEntry.authSource,
            ...(ticketEntry.cookieId ? { cookieId: ticketEntry.cookieId } : {}),
          };
        }
      }
      if (!authRes) return new Response('Unauthorized', { status: 401 });
      if (!isAllowedForRequest(authRes.viaCookie)) {
        return new Response('Forbidden Origin', { status: 403 });
      }
      const badRelayCode = auth.rejectInvalidPresentedRelayCode(req.headers);
      if (badRelayCode) return badRelayCode;
      const presentedRelayCode = req.headers.get(RELAY_CODE_HEADER)?.trim() || undefined;
      const negotiatedSubprotocol = protos.includes('goodvibes-v4') ? 'goodvibes-v4' : undefined;
      const compactWireParam = url.searchParams.get('compact')?.trim().toLowerCase();
      const compactWire = compactWireParam === '1' || compactWireParam === 'true';
      const wsTransport = classifyRequestTransport(authRes);
      const wsIsRelayed = isRelayedHttpRequest(req.headers);
      if (!httpCtx.upgradeWs) {
        return new Response('WebSocket upgrade not supported on this transport', { status: 400 });
      }
      const wsData: WsData = {
        principal: authRes.principal,
        rawToken: authRes.rawToken,
        ...(authRes.authSource ? { authSource: authRes.authSource } : {}),
        ...(authRes.cookieId ? { cookieId: authRes.cookieId } : {}),
        ...(presentedRelayCode ? { presentedRelayCode } : {}),
        transport: wsTransport,
        isRelayed: wsIsRelayed,
        ...(compactWire ? { compactWire: true } : {}),
        loadsFilesLater: url.searchParams.get('files') === 'later',
        wantsTextsOnce: url.searchParams.get('texts') === 'once',
        stream: url.searchParams.get('stream') ?? undefined,
        ...(allowedCorsOrigin ? { allowedOrigin: allowedCorsOrigin } : {}),
        boundPort: httpCtx.boundPort,
      };
      if (helpers.isRemoteNonLoopback) {
        markWsDataRemoteNonLoopback(wsData);
      }
      const upgraded = httpCtx.upgradeWs(req, {
        ...(negotiatedSubprotocol ? { headers: { 'Sec-WebSocket-Protocol': negotiatedSubprotocol } } : {}),
        data: wsData,
      });
      return upgraded ? undefined : new Response('WebSocket upgrade failed', { status: 400 });
    };
    const needsAsyncCfAuth = !syncAuthRes && !ticketEntry && !auth.hasExplicitBearerAuth(req.headers) && req.headers.has('cf-access-jwt-assertion');
    if (needsAsyncCfAuth) {
      return (async () => finishWsUpgrade(await auth.resolveRequestAuthAsync(req)))();
    }
    return finishWsUpgrade(syncAuthRes);
  };

  /** Lets `answer` give whoever asks its events, or says why it gets none. */
  const withEventReader = (
    req: Request,
    { withCors, isAllowedForRequest }: HttpRequestHelpers,
    answer: (authRes: ResolvedRequestAuth) => Response,
  ): Response | Promise<Response> => {
    const syncAuthRes = auth.resolveRequestAuth(req);
    const needsAsyncCfAuth = !syncAuthRes && !auth.hasExplicitBearerAuth(req.headers) && req.headers.has('cf-access-jwt-assertion');
    const finish = (authRes: ResolvedRequestAuth | null): Response => {
      if (!authRes) return withCors(new Response('Unauthorized', { status: 401 }));
      const refused = (code: string, message: string): Response => withCors(Response.json({ ok: false, code, message }, { status: 403 }));
      if (!isAllowedForRequest(authRes.viaCookie, true)) return refused('FORBIDDEN_ORIGIN', NOT_ITS_ADDRESS);
      const badRelayCode = auth.rejectInvalidPresentedRelayCode(req.headers);
      if (badRelayCode) return withCors(badRelayCode);
      const denied = auth.authorizeDaemonRpc(authRes.principal, 'shell.snapshot', 'read');
      return denied ? refused('FORBIDDEN', denied) : answer(authRes);
    };
    return needsAsyncCfAuth ? auth.resolveRequestAuthAsync(req).then(finish) : finish(syncAuthRes);
  };

  const sharedEvents = new SharedEvents();
  const handleSharedEvents: RpcSseWsHandlers['handleSharedEvents'] = (req, httpCtx, helpers) => withEventReader(req, helpers, () => {
    const { url: { searchParams }, withCors } = helpers;
    const name = searchParams.get('name') ?? '';
    const left = searchParams.get('left');
    if (left !== null) {
      sharedEvents.of(name)?.leave(Number(left));
      return withCors(Response.json({ ok: true }));
    }
    const body = /^\w{32}$/.test(name) ? sharedEvents.open(name, httpCtx) : undefined;
    return withCors(body
      ? new Response(body, { headers: eventStreamHeaders() })
      : Response.json({ ok: false, code: 'INVALID_PARAMS', message: 'A new connection for events needs a new name of 32 characters' }, { status: 400 }));
  });

  const handleSseEvents: RpcSseWsHandlers['handleSseEvents'] = (req, ownConnection, helpers) => {
    const { url, withCors } = helpers;
    const answer = (authRes: ResolvedRequestAuth): Response => {
      const ssePresentedRelayCode = req.headers.get(RELAY_CODE_HEADER)?.trim() || undefined;
      const { principal } = authRes;
      const over = url.searchParams.get('over');
      const shared = over === null ? undefined : sharedEvents.of(over);
      if (over !== null && !shared) {
        return withCors(Response.json({ ok: false, code: 'SHARED_EVENTS_GONE', message: 'The connection that was to bring these events has ended' }, { status: 410 }));
      }
      // Over a shared one it goes as fast as that takes it, and ends when that says so
      const { remotePort, endWhenIdle, ...neither } = ownConnection;
      const httpCtx: HttpRequestContext = shared ? neither : ownConnection;
      const { signal } = shared ? new AbortController() : req;

      const compactWireParam = url.searchParams.get('compact')?.trim().toLowerCase();
      const compactWire = compactWireParam === '1' || compactWireParam === 'true';
      const encodeSsePayload = (payload: unknown): string =>
        JSON.stringify(compactWire ? compactWireIds(payload) : payload);
      const eventJson = (envelope: EventEnvelope): string | LongJson => jsonOf(compactWire ? compactWireIds(envelope) : envelope);
      const filesLater = url.searchParams.get('files') === 'later';
      const textsOnce = url.searchParams.get('texts') === 'once' ? new TextsOnce() : undefined;
      // An app of GoodVibes up to 4.4.0
      const isOlderClient = compactWire && !url.searchParams.has('files');

      const requestedSessionFilter = url.searchParams.get('sessionId')?.trim() || undefined;
      if (principal.sessionId && requestedSessionFilter && requestedSessionFilter !== principal.sessionId) {
        return withCors(
          Response.json(
            { ok: false, code: 'FORBIDDEN', message: whyNot(principal) },
            { status: 403 },
          ),
        );
      }
      const sessionFilter = principal.sessionId ?? requestedSessionFilter;
      const rawDomains = url.searchParams.get('domains')?.trim();
      let domainFilter: ReadonlySet<EventDomain> | undefined;
      if (rawDomains) {
        const parsedDomains: EventDomain[] = [];
        for (const part of rawDomains.split(',')) {
          const candidate = part.trim();
          if (!candidate) continue;
          const checked = EventDomainSchema.safeParse(candidate);
          if (!checked.success) {
            return withCors(
              Response.json(
                { ok: false, code: 'INVALID_PARAMS', message: `Unknown event domain: "${candidate}"` },
                { status: 400 },
              ),
            );
          }
          parsedDomains.push(checked.data);
        }
        if (parsedDomains.length > 0) domainFilter = new Set<EventDomain>(parsedDomains);
      }
      const isPeerSse = isPeerPrincipal(principal);
      const isRestrictedSse = isRestrictedDevicePrincipal(principal);
      if (isPeerSse && domainFilter) {
        for (const d of domainFilter) {
          if (PEER_DENIED_EVENT_DOMAINS.has(d)) {
            return withCors(
              Response.json(
                { ok: false, code: 'FORBIDDEN', message: whyNot(principal) },
                { status: 403 },
              ),
            );
          }
        }
      }
      if (isRestrictedSse && domainFilter) {
        for (const d of domainFilter) {
          if (RESTRICTED_DEVICE_DENIED_EVENT_DOMAINS.has(d)) {
            return withCors(
              Response.json(
                { ok: false, code: 'FORBIDDEN', message: whyNot(principal) },
                { status: 403 },
              ),
            );
          }
        }
      }

      const lastEventHeader = req.headers.get('last-event-id');
      const sinceRaw = lastEventHeader?.trim() || url.searchParams.get('sinceSeq')?.trim() || '0';
      const sinceSeq = Math.max(0, Number.parseInt(sinceRaw, 10) || 0);
      const encoder = new TextEncoder();
      let cleanup = (): void => {};
      let readOn = (): void => {};

      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          let closed = false;
          let hasWritten = false;
          const portions = new AnswerPortions(httpCtx, () => readOn(), undefined, () => clientHandle.close());
          /** Very long events are made while they are read. `of` is kept as long, for others who read the same (`LongEvents`). */
          const longEvents: { readonly parts: Iterator<string>; readonly of: EventEnvelope }[] = [];
          const isLineFree = (): boolean => (controller.desiredSize ?? 1) > 0 && portions.hasRoom();
          const hasRoom = (): boolean => longEvents.length === 0 && isLineFree();
          const goOnWithLongEvents = (): void => {
            for (let [first] = longEvents; first && isLineFree() && !closed; [first] = longEvents) {
              const next = first.parts.next();
              if (next.done) {
                longEvents.shift();
                sendMoreSoon();
              } else enqueueText(next.value);
            }
          };
          const enqueueText = (text: string): void => {
            write(text);
            sendMoreSoon();
          };
          const write = (text: string): void => {
            if (closed) return;
            const bytes = encoder.encode(text);
            hasWritten = true;
            portions.give(bytes.byteLength);
            try {
              controller.enqueue(bytes);
            } catch {
              cleanup();
            }
          };
          const needsMore = holdsPiecesBack(req.headers.get('user-agent'));
          let moreTimer: ReturnType<typeof setTimeout> | undefined;
          const sendMoreSoon = (pauses: readonly number[] = MORE_AFTER_MS): void => {
            clearTimeout(moreTimer);
            const [pause, ...others] = pauses;
            if (!needsMore || closed || pause === undefined) return;
            moreTimer = setTimeout(() => {
              if (hasRoom()) write(':\n\n');
              sendMoreSoon(others);
            }, pause);
            unrefTimer(moreTimer);
          };
          let currentPrincipal: AuthPrincipal = principal;
          const revalidateSsePrincipal = (): AuthPrincipal | null => {
            if (closed) return null;
            if (!auth.isCookieSessionAlive(authRes.cookieId)) {
              clientHandle.close();
              return null;
            }
            const liveSsePrincipal = auth.revalidateStoredPrincipal({
              rawToken: authRes.rawToken,
              principal: currentPrincipal,
              authSource: authRes.authSource,
            });
            if (!liveSsePrincipal) {
              clientHandle.close();
              return null;
            }
            if (ssePresentedRelayCode && !auth.isPresentedRelayCodeActive(ssePresentedRelayCode)) {
              clientHandle.close();
              return null;
            }
            currentPrincipal = liveSsePrincipal;
            clientHandle.principal = liveSsePrincipal;
            return liveSsePrincipal;
          };
          const isRoomAllowedForSsePrincipal = (roomId: string, p: AuthPrincipal): boolean => {
            if (p.kind !== 'user' || p.workspaceIds === undefined) return true;
            try {
              const row = sink.db
                .query<{ project_id: string | null }, [string]>('SELECT project_id FROM rooms WHERE id = ?')
                .get(roomId);
              if (!row) return false;
              if (row.project_id) {
                return p.workspaceIds.includes(row.project_id);
              }
              const part = sink.db
                .query<{ id: string }, [string, string]>(
                  'SELECT id FROM room_participants WHERE room_id = ? AND principal_id = ? LIMIT 1',
                )
                .get(roomId, toPrincipalKey(p));
              return Boolean(part);
            } catch {
              return false;
            }
          };
          const cleanedReplies = new CleanedReplies((messageId) => sink.replySoFar(messageId));
          /** For apps since 4.5.0. Other readers may leave out the pieces without an id. */
          const pieces = url.searchParams.has('files') ? new ClientLiveDeltaTracker() : undefined;
          /** False when only a part of it went out, and the event is to be given once more for the rest. */
          const giveEvent = (whole: EventEnvelope): boolean => {
            if (sessionFilter && whole.sessionId && whole.sessionId !== sessionFilter) return true;
            if (domainFilter && !domainFilter.has(getEventDomain(whole.event))) return true;
            const { sent, isLast } = pieces && textsOnce
              ? pieces.partInPlaceOf(whole)
              : { sent: pieces ? pieces.inPlaceOf(whole, true) : whole, isLast: true };
            if (sent) {
              sendEvent(sent);
              pieces?.given(isLast ? whole : sent);
            }
            return isLast;
          };
          const sendEvent = (env: EventEnvelope): void => {
            const liveSsePrincipal = revalidateSsePrincipal();
            if (!liveSsePrincipal) return;
            const sanitizedEnv = sanitizeEventEnvelopeForPrincipal(
              env,
              liveSsePrincipal,
              undefined,
              (sid) => sink.getSession(sid)?.projectId,
              isRoomAllowedForSsePrincipal,
              (sid) => sink.getSession(sid),
            );
            if (!sanitizedEnv) return;
            const envelopes = isRestrictedDevicePrincipal(liveSsePrincipal)
              ? cleanedReplies.inPlaceOf(env, sanitizedEnv, getPrincipalRedactionContext(liveSsePrincipal))
              : [sanitizedEnv];
            for (const one of envelopes) {
              const { seq } = one;
              const envelope = textsOnce?.inPlaceOf(one) ?? one;
              const data = eventJson(filesLater
                ? eventWithFilesUpTo(eventWithContents(dataDir, envelope, STREAM_FILES_CHARS), STREAM_FILES_CHARS)
                : eventWithContents(dataDir, envelope));
              const head = `event: event\n${seq > 0 ? `id: ${seq}\n` : ''}data: `;
              if (isOlderClient && seq > 0 && isLongerThan(data, OLDER_CLIENT_LINE_CHARS)) {
                // It starts over behind the event, and loads the conversation it shows anew
                enqueueText(`event: gap\ndata: ${JSON.stringify({ expectedSeq: seq, currentSeq: sink.getCurrentSeq(), requiresResync: true })}\n\n`);
              } else if (typeof data === 'string' && longEvents.length === 0) {
                enqueueText(`${head}${data}\n\n`);
              } else {
                longEvents.push({ of: env, parts: partsOf(head, data) });
              }
            }
            goOnWithLongEvents();
          };
          const notes = new HeldNotes({
            hasRoom,
            textOf: (note) => `event: event\ndata: ${encodeSsePayload(note)}\n\n`,
            send: enqueueText,
            connectAnew: () => clientHandle.close(),
          });

          const clientHandle: ActiveSseClient = {
            ...(principal.kind === 'device'
              ? { deviceId: principal.deviceId, authKind: (isPeerSse ? 'peer' : 'device') as DeviceAuthKind }
              : {}),
            principalKey: toPrincipalKey(principal),
            ...(authRes.cookieId ? { cookieId: authRes.cookieId } : {}),
            ...(ssePresentedRelayCode ? { relayCode: ssePresentedRelayCode } : {}),
            principal: currentPrincipal,
            revalidatePrincipal: revalidateSsePrincipal,
            sendCustomEvent: (note: Note, whenFull?: Note): boolean => {
              if (!revalidateSsePrincipal()) return false;
              notes.send(note, whenFull);
              return !closed;
            },
            close: () => {
              if (closed) return;
              cleanup();
              try { controller.close(); } catch { /* already closed */ }
              // What has been given to it by then doesn't stay for one that reads nothing
              httpCtx.endWhenIdle?.();
            },
          };

          const feed = new EventFeed(sink, {
            sessionId: sessionFilter,
            hasRoom,
            give: giveEvent,
            giveState: async (after) => {
              const rawSnap = await sink.getShellSnapshotAsync();
              const snap = await snapshotForConnection(rawSnap, () => (live.daemonStopped || sink.isClosed() ? null : revalidateSsePrincipal()));
              if (!snap) {
                clientHandle.close();
                return undefined;
              }
              if (after !== undefined) {
                const currentSeq = Math.max(rawSnap.cursor, sink.getCurrentSeq());
                enqueueText(`event: gap\ndata: ${JSON.stringify({ expectedSeq: after + 1, currentSeq })}\n\n`);
              }
              enqueueText(`event: snapshot\nid: ${snap.cursor}\ndata: ${encodeSsePayload(snap)}\n\n`);
              return closed ? undefined : snap.cursor;
            },
          }, sinceSeq);
          let unsubDurable = (): void => {};
          let unsubLive = (): void => {};
          let forgetStream = (): void => {};
          let endCount = (): void => {};
          let keepAlive: ReturnType<typeof setInterval> | null = null;
          const onAbort = (): void => { clientHandle.close(); };

          cleanup = (): void => {
            if (closed) return;
            closed = true;
            auth.activeSseClients.delete(clientHandle);
            unsubDurable();
            unsubLive();
            forgetStream();
            endCount();
            feed.end();
            portions.end();
            longEvents.length = 0;
            clearTimeout(moreTimer);
            notes.clear();
            if (keepAlive) {
              clearInterval(keepAlive);
              keepAlive = null;
            }
            signal.removeEventListener('abort', onAbort);
          };

          if (signal.aborted) {
            cleanup();
            try { controller.close(); } catch { /* already closed */ }
            return;
          }

          auth.activeSseClients.add(clientHandle);
          signal.addEventListener('abort', onAbort, { once: true });

          if (!auth.isCookieSessionAlive(authRes.cookieId)) {
            clientHandle.close();
            return;
          }
          if (ssePresentedRelayCode) {
            if (!live.remoteAccessService) {
              clientHandle.close();
              return;
            }
            live.remoteAccessService.revokeExpiredPairingRelayCodes();
            if (!live.remoteAccessService.relayCodes.isCodeActive(ssePresentedRelayCode)) {
              clientHandle.close();
              return;
            }
          }

          endCount = countConnection(daemon, principal);
          const shown = daemon.pluginHost.screen.noteFor(principal, clockNow());
          if (shown) clientHandle.sendCustomEvent?.(shown);
          unsubDurable = sink.subscribe((env) => feed.stored(env));
          unsubLive = sink.subscribeLiveDelta((env) => feed.live(env));
          const streamName = url.searchParams.get('stream');
          if (textsOnce && pieces && streamName) {
            forgetStream = auth.eventStreams.add(principal, streamName, {
              loads: (detail) => {
                pieces.loads(detail.session.id, detail.cursor);
                textsOnce.loads(detail);
              },
              tell: (note) => { clientHandle.sendCustomEvent?.(note); },
            });
          }
          const readFeed = (): Promise<void> => feed.readOn().catch(() => clientHandle.close());
          readOn = () => {
            if (closed) return;
            goOnWithLongEvents();
            notes.goOn();
            void readFeed();
          };

          keepAlive = setInterval(() => {
            if (authRes.cookieId) {
              const entry = auth.browserSessions.get(authRes.cookieId);
              if (!entry || clockNow() > entry.expiresAt || !auth.revalidateStoredPrincipal(entry)) {
                if (entry) auth.endRefusedSession(authRes.cookieId, entry);
                else auth.revokeCookieConnections(authRes.cookieId);
                clientHandle.close();
                return;
              }
            } else if (!auth.revalidateStoredPrincipal(authRes)) {
              clientHandle.close();
              return;
            }
            if (ssePresentedRelayCode) {
              if (!live.remoteAccessService) {
                clientHandle.close();
                return;
              }
              live.remoteAccessService.revokeExpiredPairingRelayCodes();
              if (!live.remoteAccessService.relayCodes.isCodeActive(ssePresentedRelayCode)) {
                clientHandle.close();
                return;
              }
            }
            if (hasRoom()) enqueueText(': keepalive\n\n');
          }, 20_000);
          unrefTimer(keepAlive);
          // Some take a connection for open only when something has come.
          void readFeed().then(() => { if (!hasWritten) enqueueText(': connected\n\n'); });
        },
        pull() {
          readOn();
        },
        cancel() {
          cleanup();
        },
      }, new ByteLengthQueuingStrategy({ highWaterMark: SSE_QUEUE_BYTES }));

      if (!shared) return withCors(new Response(stream, { headers: eventStreamHeaders() }));
      void shared.bring(Number(url.searchParams.get('as')), stream);
      return withCors(Response.json({ ok: true }));
    };
    return withEventReader(req, helpers, answer);
  };

  const handleMcpRequest: RpcSseWsHandlers['handleMcpRequest'] = async (req, httpCtx, helpers) => {
    const { url, allowedCorsOrigin, withCors, isAllowedForRequest, evaluateHttpRouteStepUp } = helpers;
    const syncAuthRes = auth.resolveRequestAuth(req);
    const needsAsyncCfAuth = !syncAuthRes && !auth.hasExplicitBearerAuth(req.headers) && req.headers.has('cf-access-jwt-assertion');
    const authRes = needsAsyncCfAuth ? await auth.resolveRequestAuthAsync(req) : syncAuthRes;
    if (!authRes) return withCors(new Response('Unauthorized', { status: 401 }));
    if (!isAllowedForRequest(authRes.viaCookie, req.method === 'GET')) {
      return withCors(new Response('Forbidden Origin', { status: 403 }));
    }
    const principal = authRes.principal;
    if (principal.kind !== 'owner') {
      return withCors(new Response(whyNot(principal), { status: 403 }));
    }
    const badRelayCode = auth.rejectInvalidPresentedRelayCode(req.headers);
    if (badRelayCode) return withCors(badRelayCode);
    const presentedRelayCode = req.headers.get(RELAY_CODE_HEADER)?.trim() || undefined;
    const reqIsRelayed = isRelayedHttpRequest(req.headers);
    if (req.signal.aborted) {
      return withCors(new Response('Client Closed Request', { status: 499 }));
    }
    let liveAuth = authRes;
    if (helpers.shouldRequireStepUp(reqIsRelayed) && isMutatingMethod(req.method) && relayStepUpVerifiedStorage.getStore() !== true) {
      const assertionHeader = req.headers.get(STEP_UP_ASSERTION_HEADER)
        ?? req.headers.get('x-goodvibes-step-up-assertion')
        ?? undefined;
      const stepUpBlock = await evaluateHttpRouteStepUp({
        principal: liveAuth.principal,
        bindingMethod: req.method.toUpperCase(),
        bindingPath: url.pathname,
        assertionHeader,
        validatedOrigin: allowedCorsOrigin,
        boundPort: httpCtx.boundPort,
        isRelayed: reqIsRelayed,
      });
      if (req.signal.aborted) {
        return withCors(new Response('Client Closed Request', { status: 499 }));
      }
      if (live.daemonStopped || sink.isClosed()) {
        return withCors(new Response('Service Unavailable', { status: 503 }));
      }
      if (stepUpBlock) {
        return withCors(Response.json(stepUpBlock, { status: stepUpBlock.status }));
      }
      const postStepUpAuth = needsAsyncCfAuth ? await auth.resolveRequestAuthAsync(req) : auth.resolveRequestAuth(req);
      if (!auth.isSameAuthContinuity(authRes, postStepUpAuth) || postStepUpAuth.principal.kind !== 'owner') {
        return withCors(new Response('Unauthorized', { status: 401 }));
      }
      const postStepUpBadRelay = auth.rejectInvalidPresentedRelayCode(req.headers, { recordLastSeen: false });
      if (postStepUpBadRelay) return withCors(postStepUpBadRelay);
      liveAuth = postStepUpAuth;
    }
    // Bind verified async auth (including Cloudflare Access JWT with expiry/email claims) onto req.headers
    // so universalHttpMcp's sync re-validation callbacks re-check live expiry/revocation without rejecting CF JWTs.
    auth.bindResolvedAuthToHeaders(req.headers, liveAuth);
    const livePrincipal = liveAuth.principal;
    if (req.method === 'GET') {
      const streamAbort = new AbortController();
      const combinedSignal = AbortSignal.any([req.signal, streamAbort.signal]);
      const mcpReq = new Request(req, { signal: combinedSignal });
      auth.bindResolvedAuthToHeaders(mcpReq.headers, liveAuth);
      let cleaned = false;
      const cleanupMcpSse = (): void => {
        if (cleaned) return;
        cleaned = true;
        mcpSseClosers.delete(mcpReq);
        mcpSseCleanups.delete(mcpReq);
        auth.activeSseClients.delete(mcpSseClient);
        req.signal.removeEventListener('abort', cleanupMcpSse);
        streamAbort.signal.removeEventListener('abort', cleanupMcpSse);
      };
      const mcpSseClient = {
        ...(liveAuth.cookieId ? { cookieId: liveAuth.cookieId } : {}),
        ...(presentedRelayCode ? { relayCode: presentedRelayCode } : {}),
        close: () => {
          cleanupMcpSse();
          if (!streamAbort.signal.aborted) {
            streamAbort.abort();
          }
        },
      };
      mcpSseClosers.set(mcpReq, () => mcpSseClient.close());
      mcpSseCleanups.set(mcpReq, cleanupMcpSse);
      auth.activeSseClients.add(mcpSseClient);
      req.signal.addEventListener('abort', cleanupMcpSse, { once: true });
      streamAbort.signal.addEventListener('abort', cleanupMcpSse, { once: true });
      try {
        const resp = await requestPrincipalStorage.run(livePrincipal, () =>
          requestTransportStorage.run('remote-unpaired', () =>
            requestRelayedStorage.run(reqIsRelayed, () =>
              requestOriginStorage.run(allowedCorsOrigin, () => universalHttpMcp.handle(mcpReq)),
            ),
          ),
        );
        const contentType = (resp.headers.get('content-type') ?? '').toLowerCase();
        if (!contentType.includes('text/event-stream') || req.signal.aborted || streamAbort.signal.aborted) {
          cleanupMcpSse();
        } else {
          const relayCodeRevoked = presentedRelayCode
            ? !auth.isPresentedRelayCodeActive(presentedRelayCode)
            : false;
          if (!auth.isCookieSessionAlive(liveAuth.cookieId) || relayCodeRevoked) {
            mcpSseClient.close();
          }
        }
        return withCors(resp);
      } catch (err) {
        cleanupMcpSse();
        throw err;
      }
    }
    const resp = await requestPrincipalStorage.run(livePrincipal, () =>
      requestTransportStorage.run('remote-unpaired', () =>
        requestRelayedStorage.run(reqIsRelayed, () =>
          requestOriginStorage.run(allowedCorsOrigin, () => universalHttpMcp.handle(req)),
        ),
      ),
    );
    return withCors(resp);
  };

  const handleRpcPost: RpcSseWsHandlers['handleRpcPost'] = (req, httpCtx, helpers) => {
    const { url, allowedCorsOrigin, withCors, isAllowedForRequest, classifyRequestTransport, evaluateDaemonStepUp } = helpers;
    const syncAuthRes = auth.resolveRequestAuth(req);
    const needsAsyncCfAuth = !syncAuthRes && !auth.hasExplicitBearerAuth(req.headers) && req.headers.has('cf-access-jwt-assertion');
    if (!syncAuthRes && !needsAsyncCfAuth) return withCors(new Response('Unauthorized', { status: 401 }));
    const headerIdempotencyKey = req.headers.get('x-idempotency-key') ?? undefined;
    if (req.signal.aborted) {
      return withCors(new Response('Client Closed Request', { status: 499 }));
    }
    return (async () => {
      const authRes = needsAsyncCfAuth ? await auth.resolveRequestAuthAsync(req) : syncAuthRes;
      if (!authRes) return withCors(new Response('Unauthorized', { status: 401 }));
      if (!isAllowedForRequest(authRes.viaCookie)) {
        return withCors(Response.json({ ok: false, code: 'FORBIDDEN_ORIGIN', message: NOT_ITS_ADDRESS }, { status: 403 }));
      }
      const badRelayCode = auth.rejectInvalidPresentedRelayCode(req.headers);
      if (badRelayCode) return withCors(badRelayCode);
      // The checks of the relay saw the call as it is here
      const relayed = callOfRequest.get(req);
      let read: ReadCall;
      try {
        if (relayed !== undefined) read = { ok: true, call: relayed };
        // Parts that are named here were not named to those checks
        else if (requestRelayedStorage.getStore() === true) read = await readCall(await readRequestPieces(req));
        else read = await rpcParts.read(await readRequestPieces(req));
      } catch (err) {
        if (err instanceof BodyTooLargeError) return withCors(tooLarge(err));
        if (req.signal.aborted) {
          return withCors(new Response('Client Closed Request', { status: 499 }));
        }
        return withCors(Response.json({ ok: false, code: 'INVALID_BODY', message: 'Failed to read request body' }, { status: 400 }));
      }
      if (req.signal.aborted) {
        return withCors(new Response('Client Closed Request', { status: 499 }));
      }
      if (live.daemonStopped) {
        return withCors(new Response('Service Unavailable', { status: 503 }));
      }
      const postBodyAuth = needsAsyncCfAuth ? await auth.resolveRequestAuthAsync(req) : auth.resolveRequestAuth(req);
      if (!auth.isSameAuthContinuity(authRes, postBodyAuth)) {
        return withCors(new Response('Unauthorized', { status: 401 }));
      }
      let liveAuth = postBodyAuth;
      const postBodyBadRelay = auth.rejectInvalidPresentedRelayCode(req.headers, { recordLastSeen: false });
      if (postBodyBadRelay) return withCors(postBodyBadRelay);
      if (!read.ok) return withCors(read.refusal);
      const parsed = read.call;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return withCors(Response.json({ ok: false, code: 'INVALID_PARAMS', message: 'RPC payload must be a JSON object' }, { status: 400 }));
      }
      const rec = parsed as Record<string, unknown>;
      const methodName = rec['method'];
      if (typeof methodName !== 'string' || methodName.length === 0) {
        return withCors(Response.json({ ok: false, code: 'INVALID_PARAMS', message: 'method must be a non-empty string' }, { status: 400 }));
      }
      if (rec['idempotencyKey'] !== undefined && typeof rec['idempotencyKey'] !== 'string') {
        return withCors(Response.json({ ok: false, code: 'INVALID_PARAMS', message: 'idempotencyKey must be a string' }, { status: 400 }));
      }
      const rawIdempotencyKey = (rec['idempotencyKey'] as string | undefined) ?? headerIdempotencyKey;
      // Never allow secretPrompt.submit or secretPrompt.cancel to participate in idempotency caching
      const idempotencyKey =
        methodName === 'secretPrompt.submit' || methodName === 'secretPrompt.cancel'
          ? undefined
          : rawIdempotencyKey;
      const rawParams = rec['params'];
      const cleanParams =
        rawParams && typeof rawParams === 'object' && !Array.isArray(rawParams) && '_stepUpAssertion' in (rawParams as Record<string, unknown>)
          ? (() => {
              const { _stepUpAssertion: _ignored, ...rest } = rawParams as Record<string, unknown>;
              return rest;
            })()
          : rawParams;
      const legacyParamAssertion =
        rawParams && typeof rawParams === 'object' && !Array.isArray(rawParams)
        && typeof (rawParams as Record<string, unknown>)['_stepUpAssertion'] === 'string'
          ? ((rawParams as Record<string, unknown>)['_stepUpAssertion'] as string)
          : undefined;
      // Enforce single-session continuation scoping BEFORE WebAuthn step-up so out-of-scope calls
      // immediately fail closed with 403 Forbidden rather than prompting 428 Step-Up Required.
      const preStepUpScopeDenied = authorizePrincipalSessionScope(
        liveAuth.principal,
        methodName,
        cleanParams,
        sessionScopeLookup,
      );
      if (preStepUpScopeDenied) {
        return withCors(
          Response.json(
            { ok: false, code: 'FORBIDDEN', message: preStepUpScopeDenied },
            { status: 403 },
          ),
        );
      }
      let reqTransport = classifyRequestTransport(liveAuth);
      let reqIsRelayed = isRelayedHttpRequest(req.headers);
      if (helpers.shouldRequireStepUp(reqIsRelayed) && relayStepUpVerifiedStorage.getStore() !== true) {
        const assertionHeader = req.headers.get(STEP_UP_ASSERTION_HEADER)
          ?? req.headers.get('x-goodvibes-step-up-assertion')
          ?? (typeof rec['stepUpAssertion'] === 'string' ? rec['stepUpAssertion'] : legacyParamAssertion);
        const stepUpBlock = await evaluateDaemonStepUp({
          principal: liveAuth.principal,
          methodName,
          params: cleanParams,
          bindingMethod: 'POST',
          bindingPath: `/api/rpc/${methodName}`,
          assertionHeader,
          validatedOrigin: allowedCorsOrigin,
          boundPort: httpCtx.boundPort,
          isRelayed: reqIsRelayed,
        });
        if (req.signal.aborted) {
          return withCors(new Response('Client Closed Request', { status: 499 }));
        }
        if (live.daemonStopped || sink.isClosed()) {
          return withCors(new Response('Service Unavailable', { status: 503 }));
        }
        if (stepUpBlock) {
          return withCors(Response.json(stepUpBlock, { status: stepUpBlock.status }));
        }
        const postStepUpAuth = needsAsyncCfAuth ? await auth.resolveRequestAuthAsync(req) : auth.resolveRequestAuth(req);
        if (!auth.isSameAuthContinuity(authRes, postStepUpAuth)) {
          return withCors(new Response('Unauthorized', { status: 401 }));
        }
        const postStepUpBadRelay = auth.rejectInvalidPresentedRelayCode(req.headers, { recordLastSeen: false });
        if (postStepUpBadRelay) return withCors(postStepUpBadRelay);
        liveAuth = postStepUpAuth;
        reqTransport = classifyRequestTransport(liveAuth);
        reqIsRelayed = isRelayedHttpRequest(req.headers);
      }
      const livePrincipal = liveAuth.principal;
      const sessionScopeDenied = authorizePrincipalSessionScope(
        livePrincipal,
        methodName,
        cleanParams,
        sessionScopeLookup,
      );
      if (sessionScopeDenied) {
        return withCors(
          Response.json(
            { ok: false, code: 'FORBIDDEN', message: sessionScopeDenied },
            { status: 403 },
          ),
        );
      }
      const login = {
        ...liveAuth,
        relayCode: req.headers.get(RELAY_CODE_HEADER)?.trim() || undefined,
        isRelayed: reqIsRelayed,
        isRemoteAccess: isRemoteAccess(reqIsRelayed, reqTransport),
      };
      const callId = typeof rec['callId'] === 'string' && rec['callId'].length <= 256 ? rec['callId'] : undefined;
      const principalScope = toPrincipalIdempotencyScope(livePrincipal);
      const work = requestPrincipalStorage.run(livePrincipal, () =>
        requestLoginStorage.run(login, () =>
          requestTransportStorage.run(reqTransport, () =>
            requestRpcTransportStorage.run('http', () =>
              requestRelayedStorage.run(reqIsRelayed, () =>
                requestOriginStorage.run(allowedCorsOrigin, () => {
                  const invoke = () => registry.invoke(
                    methodName,
                    cleanParams,
                    idempotencyKey,
                    (method, riskClass) => auth.authorizeDaemonRpc(livePrincipal, method, riskClass),
                    principalScope,
                    callId,
                  );
                  if (methodName !== 'workflows.executeStep') return invoke();
                  // A step run for another machine ends when that machine drops the request, unless it can ask after it by its name.
                  return callId
                    ? tellingQuestions(daemon, (isAsking) => registry.tellAsking(principalScope, callId, isAsking), invoke)
                    : stepCallStorage.run({ signal: req.signal }, invoke);
                }),
              ),
            ),
          ),
        ),
      );
      const stream = url.searchParams.get('stream');
      // Who is on a call hears the answer one request sooner when this one waits for it
      const isHeld = methodName === SPOKEN_CALLS.next;
      if (callId && stream && !isHeld && await takesLongerThan(work, REQUEST_HELD_MS) && auth.eventStreams.has(livePrincipal, stream)) {
        const tellEnd = (): void => auth.eventStreams.tell(livePrincipal, stream, {
          seq: 0,
          eventId: `live_${randomUUID().slice(0, 12)}`,
          ts: clockNow(),
          event: { type: CALL_ENDED, callId },
        });
        if (registry.letGoOfCall(principalScope, callId, tellEnd)) return withCors(Response.json({ ok: true }, { status: ANSWER_LATER_STATUS }));
      }
      return withCors(answerWith(await work, httpCtx));
    })();
  };

  /**
   * Takes in one part of a call, gives out one part of an answer, or lets go of all of them. What a call may do is
   * looked at once it is whole, and an answer has an id that only its caller was told.
   */
  const handleRpcParts: RpcSseWsHandlers['handleRpcParts'] = async (req, helpers) => {
    const { withCors, isAllowedForRequest } = helpers;
    const authRes = await auth.resolveRequestAuthAsync(req);
    if (!authRes) return withCors(new Response('Unauthorized', { status: 401 }));
    if (!isAllowedForRequest(authRes.viaCookie)) {
      return withCors(Response.json({ ok: false, code: 'FORBIDDEN_ORIGIN', message: NOT_ITS_ADDRESS }, { status: 403 }));
    }
    const badRelayCode = auth.rejectInvalidPresentedRelayCode(req.headers, { recordLastSeen: false });
    if (badRelayCode) return withCors(badRelayCode);
    const { searchParams } = new URL(req.url);
    const id = searchParams.get('id') ?? '';
    const part = Number(searchParams.get('part') ?? NaN);
    if (req.method === 'GET') return withCors(rpcParts.get(id, part));
    if (req.method === 'DELETE') return withCors(rpcParts.forget(id));
    if (req.method !== 'POST') return withCors(new Response('Method Not Allowed', { status: 405, headers: { allow: 'GET, POST, DELETE, OPTIONS' } }));
    try {
      return withCors(rpcParts.add(id, part, Number(searchParams.get('of') ?? NaN), Buffer.concat(await readRequestPieces(req))));
    } catch (err) {
      return withCors(err instanceof BodyTooLargeError
        ? tooLarge(err)
        : Response.json({ ok: false, code: 'INVALID_BODY', message: 'Failed to read request body' }, { status: 400 }));
    }
  };

  return {
    universalHttpMcp,
    handleWsUpgrade,
    handleSseEvents,
    handleSharedEvents,
    handleMcpRequest,
    handleRpcPost,
    handleRpcParts,
    createBunWebsocketHandler: () => createBunWebsocketHandler(daemon, sessionScopeLookup),
  };
}
