import { isArtifactUploadRequest } from '@goodvibes/engine/daemon-api/artifact-upload';
import {
  bindDaemonHosted,
  bindProgramProcess,
  bindProgramRegistration,
  CALL_PROGRAM_KEY_HEADER,
  readDaemonHosted,
  readProgramRegistration,
} from '@goodvibes/engine/daemon-api/control-routes';
import { missingScopeRefusal } from '@goodvibes/engine/daemon-api/error-response';
import { scopeMatches } from '@goodvibes/engine/daemon-api/route-helpers';
import type { ArtifactTurnMaker } from '../../artifacts/turn-maker.js';
import { CALLER_RULES_ABSENT, callerPathRefusal } from '../../control-plane/caller-paths.js';
import { callerReachRefusal, reachableAnswer, reachFilterOf } from '../../control-plane/caller-reach.js';
import type { EventReachContext } from '../../control-plane/event-reach.js';
import { RECORD_NOT_YOURS } from '../../control-plane/method-catalog.js';
import { riskOfDescriptor } from '../../control-plane/method-risk.js';
import { methodListsOf } from '../../control-plane/record-addresses.js';
import { SHARED_KIND_NOT_GIVEN } from '../../control-plane/shared-kinds.js';
import { callReachesKnowledge } from '../../knowledge/knowledge-reach.js';
import { LOCAL_OWNER_PRINCIPAL } from '../../pairing/principal-ids.js';
import { admitEffects } from '../../security/effect-authority.js';
import { parseStrictContentLength, readTextBodyWithinLimit } from '../../utils/request-body.js';
import { projectNamerOf, type ProjectNamer } from '../../workspace/caller-project.js';
import { isInProcessRequest } from '../client-address.js';
import { principalHasScope, type RequestPrincipal } from '../http-policy.js';
import { daemonProgramRegistrations } from '../program-registrations.js';
import { daemonSharedKindRule, sharedKindAdmission } from '../shared-kind-gifts.js';
import { buildErrorResponseBody, jsonErrorResponse } from './error-response.js';
import { catalogPathname, declaredRouteTarget, type DaemonRouteTarget } from './route-manifest.js';
import type { buildDaemonRouteTable } from './route-table.js';
import type { DaemonHttpRouterContext } from './router-types.js';

const MAX_PRE_ROUTE_JSON_BODY_BYTES = 1 * 1024 * 1024;
const ARTIFACT_UPLOAD_PATHS: ReadonlySet<string> = new Set([
  '/api/artifacts',
  '/api/knowledge/ingest/artifact',
  '/api/home-graph/artifacts',
]);

export type BoundedJsonPeek =
  | { readonly kind: 'ok'; readonly body: unknown }
  | { readonly kind: 'too-large'; readonly response: Response };

const boundedJsonPeekCache = new WeakMap<Request, Promise<BoundedJsonPeek>>();

async function readClonedTextWithinLimit(req: Request, maxBytes: number): Promise<string | Response> {
  if (!req.body) return '';
  const strictLength = parseStrictContentLength(req);
  if (strictLength !== null && strictLength > maxBytes) {
    // Declared length exceeds limit: no route will run, so drain/cancel req directly without teeing.
    return readTextBodyWithinLimit(req, maxBytes);
  }
  const cloned = req.clone();
  if (strictLength !== null && strictLength <= maxBytes) {
    const raw = await readTextBodyWithinLimit(cloned, maxBytes);
    if (raw instanceof Response) {
      await req.body?.cancel('Payload exceeds limit').catch(() => undefined);
    }
    return raw;
  }
  if (!cloned.body) return '';
  const reader = cloned.body.getReader();
  const decoder = new TextDecoder();
  let total = 0;
  let text = '';
  let completed = false;
  let cancelled = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        completed = true;
        break;
      }
      total += value.byteLength;
      if (total > maxBytes) {
        cancelled = true;
        // Cancel both tee branches concurrently: WHATWG ReadableStream.tee() waits for both branches
        // before resolving branch.cancel(), so cancelling only the clone would deadlock.
        await Promise.allSettled([
          reader.cancel('Payload exceeds limit'),
          req.body?.cancel('Payload exceeds limit'),
        ]);
        return Response.json({ error: `Payload exceeds the ${maxBytes}-byte limit.` }, { status: 413 });
      }
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    return text;
  } finally {
    if (!completed && !cancelled) {
      await Promise.allSettled([
        reader.cancel('Payload read aborted'),
        req.body?.cancel('Payload read aborted'),
      ]);
    }
    reader.releaseLock();
  }
}

/**
 * Peek a non-GET/DELETE request's JSON body at most once per Request, bounded by
 * the router's 1 MiB JSON body limit. Skips non-JSON artifact upload requests
 * whose upload routes enforce their own artifact size limits, and returns a 413
 * Response immediately when an oversized JSON body is sent.
 */
export async function peekBoundedJsonBody(
  req: Request,
  maxBytes: number = MAX_PRE_ROUTE_JSON_BODY_BYTES,
): Promise<BoundedJsonPeek> {
  if (req.method === 'GET' || req.method === 'DELETE' || !req.body) {
    return { kind: 'ok', body: undefined };
  }
  let cached = boundedJsonPeekCache.get(req);
  if (!cached) {
    cached = (async (): Promise<BoundedJsonPeek> => {
      try {
        const pathname = catalogPathname(new URL(req.url).pathname);
        if (isArtifactUploadRequest(req) && ARTIFACT_UPLOAD_PATHS.has(pathname)) {
          return { kind: 'ok', body: undefined };
        }
      } catch {
        // Fall through to bounded read when URL parsing fails.
      }
      let raw: string | Response;
      try {
        raw = await readClonedTextWithinLimit(req, maxBytes);
      } catch {
        return { kind: 'ok', body: undefined };
      }
      if (raw instanceof Response) {
        return { kind: 'too-large', response: raw };
      }
      try {
        return { kind: 'ok', body: raw ? (JSON.parse(raw) as unknown) : undefined };
      } catch {
        // A body that is not JSON is left for the route to validate or refuse.
        return { kind: 'ok', body: undefined };
      }
    })();
    boundedJsonPeekCache.set(req, cached);
  }
  const result = await cached;
  return result.kind === 'too-large' ? { kind: 'too-large', response: result.response.clone() } : result;
}

export interface RouterAdmission {
  principalOf(req: Request): RequestPrincipal | null;
  projectNamerOfRequest(req: Request): ProjectNamer;
  checkedCallOf(req: Request): { readonly registration?: string; readonly daemonHosted?: true } | undefined;
  requireCallerScope(req: Request, scope: string): Response | null;
  bindCheckedRegistration(req: Request): null;
  refuseUncheckedFolders(req: Request): Promise<Response | null>;
  reachOfRequest(req: Request): {
    readonly descriptor: DaemonRouteTarget['descriptor'];
    readonly context: Parameters<typeof callerReachRefusal>[3];
    readonly params: Record<string, string>;
  } | null;
  reachFilterOfRequest(req: Request): ((kind: string, id: string) => boolean) | null;
  refuseUnreachableRecords(req: Request): Promise<Response | null>;
  refuseKnowledgeProject(req: Request): Promise<Response | null>;
  reachableResponse(req: Request, response: Response): Promise<Response | null>;
  mayReadSession(req: Request, session: { readonly id: string; readonly kind?: unknown }): boolean;
  streamAuthority(req: Request): {
    readonly principalId?: string;
    readonly isAuthorized?: () => boolean;
    readonly reachContext?: EventReachContext;
  };
  decideRiskyRoute(req: Request): Promise<Response | null> | null;
}

export function createRouterAdmission(deps: {
  readonly context: DaemonHttpRouterContext;
  readonly knowledgeMakers: WeakMap<Request, ArtifactTurnMaker>;
  readonly getRouteTable: () => ReturnType<typeof buildDaemonRouteTable>;
}): RouterAdmission {
  const { context, knowledgeMakers, getRouteTable } = deps;

  /** The request's authenticated principal, or null. */
  const principalOf = (req: Request): RequestPrincipal | null => {
    return context.authenticateRequest(req)?.principal ?? null;
  };

  /** Who names the project a request names (workspace/caller-project.ts `projectNamerOf`, on the one owner definition). */
  const projectNamerOfRequest = (req: Request): ProjectNamer => {
    const principal = principalOf(req);
    if (!principal) return { ownersProgram: false };
    return projectNamerOf({
      credentialKind: principal.credentialKind,
      actor: principal.actor,
      registration: readProgramRegistration(req),
      principalId: principal.principalId,
      ...(readDaemonHosted(req) ? { daemonHosted: true } : {}),
    });
  };

  /** What the daemon bound about a request's program (its checked registration, and whether it serves it to itself). */
  const checkedCallOf = (req: Request): { readonly registration?: string; readonly daemonHosted?: true } | undefined => {
    const registration = readProgramRegistration(req);
    const daemonHosted = readDaemonHosted(req);
    if (!registration && !daemonHosted) return undefined;
    return { ...(registration ? { registration } : {}), ...(daemonHosted ? { daemonHosted: true as const } : {}) };
  };

  /**
   * Null when the caller holds `scope` (the admin token holds every scope), the
   * 403 naming the missing scope otherwise. A request with no recognised
   * principal holds none.
   */
  const requireCallerScope = (req: Request, scope: string): Response | null => {
    const principal = context.authenticateRequest(req)?.principal;
    if (principal && principalHasScope(principal, scope)) return null;
    const refusal = missingScopeRefusal('this request', [scope], principal?.scopes);
    return refusal ? jsonErrorResponse(refusal, { status: 403 }) : null;
  };

  /**
   * The registration a terminal program sent (`x-goodvibes-program-key`), checked once for this request against its own
   * principal and credential kind (daemon/program-registrations.ts) and bound to it in process; a key that is not this
   * caller's names nothing. Always null: it never refuses a request by itself.
   */
  const bindCheckedRegistration = (req: Request): null => {
    // A request the daemon serves to itself in process (a turn it hosts): bound as such, never from a header.
    if (isInProcessRequest(req)) bindDaemonHosted(req);
    const sent = req.headers.get(CALL_PROGRAM_KEY_HEADER)?.trim();
    if (!sent) return null;
    const principal = principalOf(req);
    // The Agent's credential (the owner's model, kind `agent`; the terminal app's and the Agent's model tools both use
    // it) is no credential a registration is issued to: the program sends the registration the daemon issued it for the
    // operator token it registered with, and only that names it (method-owner-decision.ts `ownersAgentProgram`).
    // Without it, that credential is a script.
    const program = principal?.credentialKind === 'agent'
      ? daemonProgramRegistrations().verify(sent, LOCAL_OWNER_PRINCIPAL, 'local')
      : daemonProgramRegistrations().verify(sent, principal?.principalId, principal?.credentialKind);
    bindProgramRegistration(req, program);
    // The registered process too, so a question it raises is held while that process runs (approvals-raise.ts).
    if (program !== undefined) bindProgramProcess(req, daemonProgramRegistrations().processOf(sent));
    return null;
  };

  /**
   * A REST call to a method that declares folders a turn or process works in, or files on this disk (`workFolders`,
   * `daemonFiles`): the same one check the method catalog applies before a handler (control-plane/caller-paths.ts), for
   * the credential that made the call, before the route reads the body. The refusal, or null.
   */
  const refuseUncheckedFolders = async (req: Request): Promise<Response | null> => {
    // No rules to read is never no check: only the owner in person names a folder then (caller-paths.ts).
    const rules = context.gatewayMethods.pathRules?.() ?? CALLER_RULES_ABSENT;
    const url = new URL(req.url);
    // Every route: a method's binding, an alias of one, or an effect row with its declared folders (route-manifest.ts).
    const target = declaredRouteTarget(context.gatewayMethods, req.method, catalogPathname(url.pathname));
    if (!target) return null;
    const descriptor = target.descriptor;
    if ((descriptor.workFolders ?? []).length === 0 && (descriptor.daemonFiles ?? []).length === 0) return null;
    const principal = principalOf(req);
    const query = { ...Object.fromEntries(url.searchParams.entries()), ...target.params };
    let body: unknown;
    if (req.method !== 'GET' && req.method !== 'DELETE') {
      // A body that is not JSON (an upload of the caller's own file) is the route's own to read.
      const peek = await peekBoundedJsonBody(req);
      if (peek.kind === 'too-large') return peek.response;
      body = peek.body;
    }
    let project: string | undefined;
    try { project = req.headers.get('x-goodvibes-project') ? decodeURIComponent(req.headers.get('x-goodvibes-project')!) : undefined; } catch { project = undefined; }
    const checkedCall = checkedCallOf(req);
    const refusal = callerPathRefusal(descriptor, body, query, {
      ...(principal?.credentialKind ? { credentialKind: principal.credentialKind } : {}),
      ...(principal ? { principalId: principal.principalId } : {}),
      ...(principal?.actor ? { actor: principal.actor } : {}),
      ...(project || checkedCall ? { call: { ...checkedCall, ...(project ? { project } : {}) } } : {}),
    }, rules);
    return refusal === undefined ? null
      : Response.json(buildErrorResponseBody({ message: `Not done: ${refusal}. Nothing was read or changed.`, code: 'PROJECT_NOT_ALLOWED', status: 403 }), { status: 403 });
  };

  /** The caller a REST request reaches records as (control-plane/caller-reach.ts), and its method. */
  const reachOfRequest = (req: Request): {
    readonly descriptor: DaemonRouteTarget['descriptor'];
    readonly context: Parameters<typeof callerReachRefusal>[3];
    readonly params: Record<string, string>;
  } | null => {
    const url = new URL(req.url);
    const pathname = catalogPathname(url.pathname);
    // Every route: a method's binding, an alias of one (its method, the values the request path gives that method's
    // path), or an effect row (its declared addresses, kept under its id; route-manifest.ts). None: a route declared
    // public, its own credential's, or retired.
    const target = declaredRouteTarget(context.gatewayMethods, req.method, pathname);
    if (!target) return null;
    const principal = principalOf(req);
    let project: string | undefined;
    try { project = req.headers.get('x-goodvibes-project') ? decodeURIComponent(req.headers.get('x-goodvibes-project')!) : undefined; } catch { project = undefined; }
    // The route's own path values: what it names by id in its path.
    const params: Record<string, string> = { ...Object.fromEntries(url.searchParams.entries()), ...target.params };
    const descriptor = target.descriptor;
    const checkedCall = checkedCallOf(req);
    return {
      descriptor,
      params,
      context: {
        ...(principal?.credentialKind ? { credentialKind: principal.credentialKind } : {}),
        ...(principal ? { principalId: principal.principalId } : {}),
        ...(principal?.actor ? { actor: principal.actor } : {}),
        ...(project || checkedCall ? { call: { ...checkedCall, ...(project ? { project } : {}) } } : {}),
      },
    };
  };

  /**
   * The request's caller's reach, as the filter a paged list applies before it cuts its page (caller-reach.ts
   * `reachFilterOf`); null for the owner at large. Read for every request, whatever its route: who asks is the same.
   */
  const reachFilterOfRequest = (req: Request): ((kind: string, id: string) => boolean) | null => {
    const rules = context.gatewayMethods.reachRules?.();
    const principal = principalOf(req);
    // Nobody this daemon authenticated, or no rules to tell records apart: unknown is someone else, given no record.
    if (!principal) return () => false;
    if (!rules) return reachFilterOf({ credentialKind: principal.credentialKind, principalId: principal.principalId, actor: principal.actor }, undefined);
    const checkedCall = checkedCallOf(req);
    return reachFilterOf({
      credentialKind: principal.credentialKind,
      principalId: principal.principalId,
      actor: principal.actor,
      ...(checkedCall ? { call: checkedCall } : {}),
    }, rules);
  };

  /**
   * A REST call naming by id a record its caller may not reach (control-plane/caller-reach.ts): refused before the route
   * reads it, in the words that never say whether it exists. Null: it may reach every one it names.
   */
  const refuseUnreachableRecords = async (req: Request): Promise<Response | null> => {
    // No rules to read is never no check: only the owner in person reaches a record by id then (caller-reach.ts).
    const rules = context.gatewayMethods.reachRules?.() ?? CALLER_RULES_ABSENT;
    const reach = reachOfRequest(req);
    if (!reach) return null;
    let body: unknown;
    if (req.method !== 'GET' && req.method !== 'DELETE') {
      const peek = await peekBoundedJsonBody(req);
      if (peek.kind === 'too-large') return peek.response;
      body = peek.body;
    }
    const refusal = await callerReachRefusal(reach.descriptor.id, body, reach.params, reach.context, rules);
    if (refusal !== undefined) {
      return Response.json(buildErrorResponseBody({ message: `Not done: ${refusal}. Nothing was read or changed.`, code: RECORD_NOT_YOURS, status: 403 }), { status: 403 });
    }
    // The owner's shared things by their REST routes too (control-plane/shared-kinds.ts): the same rule the dispatch
    // reads. A public or peer route is admitted by its own proof.
    if (reach.descriptor.access === 'public' || reach.descriptor.access === 'remote-peer') return null;
    const shared = await sharedKindAdmission(daemonSharedKindRule(), reach.descriptor.id, body ?? reach.params, reach.context, req.signal);
    if (shared.ok) return null;
    return Response.json(buildErrorResponseBody({ message: `Not done: ${shared.reason}. Nothing was read or changed.`, code: SHARED_KIND_NOT_GIVEN, status: 403 }), { status: 403 });
  };

  /**
   * A knowledge call over REST (the family of the owner's shared kind `knowledge`, control-plane/shared-kinds.ts): the
   * project it names (`x-goodvibes-project`, else `workingDirectory` in its body or query), held by the one project
   * check for its caller, and the caller, kept as what it adds is recorded (knowledge/knowledge-reach.ts: that project's
   * knowledge; naming none, the owner's shared knowledge, which only the owner and those the owner gave it add to). The refusal of a
   * project it may not name, or null.
   */
  const refuseKnowledgeProject = async (req: Request): Promise<Response | null> => {
    const url = new URL(req.url);
    const target = declaredRouteTarget(context.gatewayMethods, req.method, catalogPathname(url.pathname));
    if (!target || !callReachesKnowledge(target.descriptor.id)) return null;
    const principal = principalOf(req);
    let raw: string | undefined;
    try { raw = req.headers.get('x-goodvibes-project') ? decodeURIComponent(req.headers.get('x-goodvibes-project')!) : undefined; } catch { raw = undefined; }
    if (!raw && req.method !== 'GET' && req.method !== 'DELETE') {
      const peek = await peekBoundedJsonBody(req);
      if (peek.kind === 'too-large') return peek.response;
      const body = peek.body;
      const named = body !== null && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>)['workingDirectory'] : undefined;
      if (typeof named === 'string') raw = named;
    }
    raw = (raw ?? url.searchParams.get('workingDirectory') ?? '').trim() || undefined;
    let project: string | undefined;
    if (raw) {
      const verdict = (context.gatewayMethods.pathRules?.() ?? CALLER_RULES_ABSENT).project(raw, projectNamerOfRequest(req));
      if (!verdict.ok) {
        return Response.json(buildErrorResponseBody({ message: `Not done: ${verdict.reason}. Nothing was read or changed.`, code: 'PROJECT_NOT_ALLOWED', status: 403 }), { status: 403 });
      }
      project = verdict.project;
    }
    if (principal || project) knowledgeMakers.set(req, { ...(principal ? { createdBy: principal.principalId } : {}), ...(project ? { project } : {}) });
    return null;
  };

  /** A REST answer of a list or a search its method declares, as the caller may read it; null: as served. */
  const reachableResponse = async (req: Request, response: Response): Promise<Response | null> => {
    if (!response.ok || !(response.headers.get('content-type') ?? '').includes('application/json')) return null;
    const rules = context.gatewayMethods.reachRules?.() ?? CALLER_RULES_ABSENT;
    const reach = reachOfRequest(req);
    if (!reach || methodListsOf(reach.descriptor.id).length === 0) return null;
    let answer: unknown;
    try { answer = await response.clone().json(); } catch { return null; }
    const filtered = await reachableAnswer(reach.descriptor.id, answer, reach.context, rules);
    if (filtered === answer) return null;
    const headers = new Headers(response.headers);
    headers.delete('content-length');
    return new Response(JSON.stringify(filtered), { status: response.status, headers });
  };

  /**
   * Whether the request's caller may read a shared session: any session but a
   * hosted one, and a hosted one only as its owners and admins
   * (session.transcript.read on its owners, as sessions.hosted.list decides).
   */
  const mayReadSession = (req: Request, session: { readonly id: string; readonly kind?: unknown }): boolean => {
    if (session.kind !== 'hosted') return true;
    const actor = principalOf(req)?.actor;
    if (actor === undefined) return false;
    return admitEffects(actor, ['session.transcript.read'], { owners: context.sessionOwners?.(session.id) ?? [] }).kind === 'allowed';
  };

  /**
   * Who an event stream belongs to and whether its credential still holds,
   * so a revoked credential's streams close: by `closeClientsOf` at once, or
   * at the next frame after a single session ended.
   */
  const streamAuthority = (req: Request): { readonly principalId?: string; readonly isAuthorized?: () => boolean; readonly reachContext?: EventReachContext } => {
    const opened = context.authenticateRequest(req)?.principal;
    if (!opened) return {};
    const checkedCall = checkedCallOf(req);
    // Who follows: only the events about records this caller may reach (control-plane/event-reach.ts).
    const reachContext = reachOfRequest(req)?.context ?? {
      credentialKind: opened.credentialKind,
      principalId: opened.principalId,
      actor: opened.actor,
      ...(checkedCall ? { call: checkedCall } : {}),
    };
    // A stream's grant is fixed when it opens: a credential whose rights narrowed
    // since then closes it (the client reopens it under the narrower grant), so a
    // frame the narrower grant does not cover is never written.
    const covered = (now: RequestPrincipal): boolean => (now.admin || !opened.admin)
      && opened.scopes.every((scope) => now.scopes.some((granted) => scopeMatches(granted, scope)));
    return {
      principalId: opened.principalId,
      reachContext,
      isAuthorized: () => {
        const now = context.authenticateRequest(req)?.principal;
        return now !== undefined && now.principalId === opened.principalId && (now === opened || covered(now));
      },
    };
  };

  /**
   * A REST request for a method a route module serves (no handler: the dispatch's invoke arm never sees it) whose risk
   * class is not `none`: sent through the dispatch as that method's call (the same `invokeGatewayRestVerb` a handler's
   * route takes, its path parameters folded in), so it is decided there as every other door is. The dispatch serves the
   * route itself when the call may run (a request it makes in process, which never comes back here). Every such call
   * goes this way whatever its body: one that is not a method's JSON input is refused there (400), never served around
   * the decision. Null: served as it is (a method of no risk, or one a handler serves, which the dispatch reaches).
   */
  const decideRiskyRoute = (req: Request): Promise<Response | null> | null => {
    const pathname = catalogPathname(new URL(req.url).pathname);
    // A method's binding or an alias of one (an effect row declares how it is decided: route-manifest.ts `decided`).
    const descriptor = declaredRouteTarget(context.gatewayMethods, req.method, pathname)?.method;
    if (!descriptor?.http || context.gatewayMethods.hasHandler(descriptor.id)) return null;
    if (riskOfDescriptor(descriptor) === 'none') return null;
    const refuse = (error: string, status: number): Promise<Response> => Promise.resolve(Response.json({ error, code: status === 400 ? 'INVALID_ARGUMENT' : 'NOT_INVOKABLE', status }, { status }));
    const invoke = getRouteTable().handlers.invokeGatewayRestVerb;
    if (typeof invoke !== 'function') return refuse(`${descriptor.id} is decided by the owner's rule, and this daemon cannot send it through its dispatch. Nothing was changed.`, 501);
    const trimSlashes = (value: string): string => {
      let end = value.length;
      while (end > 0 && value[end - 1] === '/') end -= 1;
      return end === value.length ? value : value.slice(0, end);
    };
    const template = (trimSlashes(descriptor.http.path) || '/').split('/');
    const parts = (trimSlashes(pathname) || '/').split('/');
    if (template.length !== parts.length) return refuse(`${pathname} does not fit ${descriptor.http.path}.`, 400);
    const params: Record<string, string> = {};
    for (let index = 0; index < template.length; index += 1) {
      const want = template[index]!;
      if (!want.startsWith('{') || !want.endsWith('}')) continue;
      try { params[want.slice(1, -1)] = decodeURIComponent(parts[index]!); } catch { return refuse(`${want} in ${pathname} is not a readable path value.`, 400); }
    }
    return Promise.resolve(invoke({ methodId: descriptor.id, req, params }));
  };

  return {
    principalOf,
    projectNamerOfRequest,
    checkedCallOf,
    requireCallerScope,
    bindCheckedRegistration,
    refuseUncheckedFolders,
    reachOfRequest,
    reachFilterOfRequest,
    refuseUnreachableRecords,
    refuseKnowledgeProject,
    reachableResponse,
    mayReadSession,
    streamAuthority,
    decideRiskyRoute,
  };
}
