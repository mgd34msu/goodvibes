import { IdempotentReplayStore, takesIdempotencyKey } from '../control-plane/idempotent-replay.js';
import { startTurnForOwnerRequest } from '../security/turn-boundary.js';
import { withUntrustedContentScope } from '../security/untrusted-content.js';
import { clearExposure, decodeCarriedExposure, withCarriedExposure } from '../security/conversation-exposure.js';
import { randomUUID } from 'node:crypto';
import { bindRequestContext, createRequestContext, isPrincipalCurrent } from './request-context.js';
import { hasArtifactMaker, withArtifactMaker } from '../artifacts/turn-maker.js';
import { reachFilterOf } from '../control-plane/caller-reach.js';
import { callReachesKnowledge } from '../knowledge/knowledge-reach.js';
import { readClientOriginHeaders, withRecordReach } from '@goodvibes/engine/daemon-api';
import {
  currentInvocationClientOrigin,
  resolveClientOriginFromInvocation,
  withInvocationClientOrigin,
} from '../control-plane/origin-liveness.js';
import { PROJECT_FOLDER_NOT_REACHABLE, unreachableFolderWords } from '../workspace/unreachable-folder-words.js';
import { resolveGatewayPathTemplate } from './helpers.js';
import { markForAdmission } from './http/request-router.js';
import { summarizeError } from '../utils/error-display.js';
import { redactDiagnosticText } from '../utils/redaction.js';
import { validateInvocationInput } from '../control-plane/invoke-input-validation.js';
import { readGatewayVerbRefusal } from '../control-plane/routes/gateway-verb-error.js';
import { OWNER_ONLY_WHERE, ownerOnlyMethodArea, riskOfDescriptor, VALUE_DECIDED_METHOD_IDS } from '../control-plane/method-risk.js';
import {
  makesOwnerOnlyAct,
  OWNER_DECISION_NEEDED,
  OWNER_ONLY_ACT,
  ownerHimself,
  ownerOnlyActWords,
  ownersOwnSession,
  partyOfCaller,
} from './method-owner-decision.js';
import { asCallOutsideTurn } from '../security/turn-input-party.js';
import { decideInProject } from '../permissions/call-project.js';
import { bindOwnerAdmitted, bindProgramRegistration, bindSettingAct } from '@goodvibes/engine/daemon-api/control-routes';
import { buildErrorResponseBody } from './http/error-response.js';
import { EngineErrorCodes, isRefusal, refusalErrorBody } from '@goodvibes/engine/errors';
import { startsWork } from './work-admission.js';
import type { ControlPlaneAuthHelper } from './control-plane-auth.js';
import {
  admitGatewayMethodCall,
  CAPABILITY_RUN_METHOD,
  CREDENTIAL_MINT_METHOD_IDS,
  credentialMakerOf,
  knowledgeMakerOf,
  ownersOwnTurnCall,
  SETTING_WRITE_METHOD_IDS,
  settingActOf,
} from './control-plane-admission.js';
import {
  CALLS_IN_FLIGHT_PER_CALLER,
  CALLS_IN_FLIGHT_TOTAL,
  CALLS_RETRY_AFTER_MS,
  callerKey,
  readResponseTextBounded,
  refusalBody,
  type ControlPlaneCallResult,
  type ControlPlaneGatewayCallResult,
  type ControlPlaneWsDispatcher,
  type DaemonControlPlaneContext,
  type GatewayMethodCallInput,
  type WebSocketControlPlaneCallInput,
} from './control-plane-types.js';

function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value[end - 1] === '/') end -= 1;
  return end === value.length ? value : value.slice(0, end);
}

function stripOwnerDecidesSuffix(said: string): string {
  let end = said.trimEnd().length;
  if (end > 0 && said[end - 1] === '.') end -= 1;
  const lower = said.slice(0, end).toLowerCase();
  const suffix = lower.endsWith('the owner decides that change')
    ? 'the owner decides that change'
    : lower.endsWith('the owner decides it')
      ? 'the owner decides it'
      : null;
  if (suffix === null) return said.trim();
  end -= suffix.length;
  while (end > 0) {
    const ch = said[end - 1]!;
    if (ch === ':' || ch === ';' || ch === ',' || ch === '.' || /\s/.test(ch)) {
      end -= 1;
      continue;
    }
    break;
  }
  return said.slice(0, end).trim();
}

/** The `{param}` values of a path template in a path, decoded; undefined when the path does not fit the template. */
function pathParamsOf(template: string, pathname: string): Record<string, string> | undefined {
  const want = (stripTrailingSlashes(template) || '/').split('/');
  const have = (stripTrailingSlashes(pathname) || '/').split('/');
  if (want.length !== have.length) return undefined;
  const params: Record<string, string> = {};
  for (let index = 0; index < want.length; index += 1) {
    const part = want[index]!;
    if (!part.startsWith('{') || !part.endsWith('}')) continue;
    try { params[part.slice(1, -1)] = decodeURIComponent(have[index]!); } catch { return undefined; }
  }
  return params;
}

/** True when the path part holds a "." or ".." segment, written plainly, percent-encoded or with a backslash. */
function hasDotSegment(path: string): boolean {
  const pathOnly = path.split(/[?#]/, 1)[0] ?? '';
  return pathOnly.split(/[/\\]/).some((segment) => {
    let decoded = segment;
    try { decoded = decodeURIComponent(segment); } catch { /* an undecodable segment cannot be a dot segment */ }
    return decoded === '.' || decoded === '..';
  });
}

export class ControlPlaneDispatchHelper implements ControlPlaneWsDispatcher {
  /** Live gateway calls (full lifetime incl. response buffering), in all and per caller. */
  private callsInFlight = 0;
  private readonly callsInFlightByCaller = new Map<string, number>();
  /** Calls refused at an in-flight limit (cumulative, for ops visibility). */
  private callsRefused = 0;

  constructor(
    private readonly context: DaemonControlPlaneContext,
    private readonly auth: ControlPlaneAuthHelper,
  ) {}

  inFlightStats(): { inFlight: number; refused: number } {
    return { inFlight: this.callsInFlight, refused: this.callsRefused };
  }

  /** Takes one in-flight slot for `caller`, or answers the refusal naming the limit it hit. Pair with {@link releaseCall}. */
  private admitCall(caller: string): { status: number; ok: false; body: unknown } | null {
    const held = this.callsInFlightByCaller.get(caller) ?? 0;
    const callerFull = held >= CALLS_IN_FLIGHT_PER_CALLER;
    if (!callerFull && this.callsInFlight < CALLS_IN_FLIGHT_TOTAL) {
      this.callsInFlightByCaller.set(caller, held + 1);
      this.callsInFlight += 1;
      return null;
    }
    this.callsRefused += 1;
    return {
      status: 503,
      ok: false,
      body: buildErrorResponseBody({
        error: callerFull
          ? `This client already has ${CALLS_IN_FLIGHT_PER_CALLER} calls in flight`
          : `The daemon already has ${CALLS_IN_FLIGHT_TOTAL} calls in flight`,
        code: callerFull ? 'CALLER_CALLS_IN_FLIGHT_LIMIT' : 'DAEMON_CALLS_IN_FLIGHT_LIMIT',
        status: 503,
        state: callerFull ? 'this connection (or, over HTTP, this principal) is at its in-flight call limit' : 'the daemon is at its total in-flight call limit',
        next: [callerFull ? 'Wait for an earlier call to finish, then retry' : 'Retry in a second'],
        retryAfterMs: CALLS_RETRY_AFTER_MS,
      }),
    };
  }

  private releaseCall(caller: string): void {
    const held = this.callsInFlightByCaller.get(caller) ?? 0;
    if (held <= 1) this.callsInFlightByCaller.delete(caller);
    else this.callsInFlightByCaller.set(caller, held - 1);
    this.callsInFlight -= 1;
  }

  async invokeWebSocketControlPlaneCall(input: WebSocketControlPlaneCallInput): Promise<ControlPlaneCallResult> {
    // The router sees the normalised path, so the descriptor and its scope are looked up by that one,
    // never by the raw text a client typed (`/api/x/../admin`, `/api/x?y`).
    if (hasDotSegment(input.path)) {
      return { status: 400, ok: false, body: refusalBody('The path contains a "." or ".." segment; send the final path.', 'INVALID_ARGUMENT', 400) };
    }
    const urlHost = this.context.host.includes(':') && !this.context.host.startsWith('[')
      ? `[${this.context.host}]`
      : this.context.host;
    let url: URL;
    try {
      url = new URL(`http://${urlHost}:${this.context.port}${input.path.startsWith('/') ? input.path : `/${input.path}`}`);
    } catch {
      return { status: 400, ok: false, body: refusalBody('The request path is not a valid URL.', 'INVALID_ARGUMENT', 400) };
    }
    const matchedDescriptor = this.context.gatewayMethods.findByHttpBinding(input.method, url.pathname);
    // A socket's method-and-path call of a method the owner decides (its risk class, method-owner-decision.ts) goes
    // through the dispatch as that method's call, as the REST door does: decided there, once, and served on a yes.
    if (matchedDescriptor && input.decided !== true && riskOfDescriptor(matchedDescriptor) !== 'none' && matchedDescriptor.http) {
      const params = pathParamsOf(matchedDescriptor.http.path, url.pathname);
      if (params) {
        const body = input.body !== null && typeof input.body === 'object' && !Array.isArray(input.body) ? input.body as Record<string, unknown> : {};
        const principalId = input.principal?.principalId;
        const connectionId = input.caller?.startsWith('connection:') ? input.caller.slice('connection:'.length) : undefined;
        const clientOrigin = input.headers
          ? readClientOriginHeaders(new Request(url.toString(), { headers: input.headers }))
          : undefined;
        const call = clientOrigin || input.registration
          ? {
            ...(clientOrigin ? { clientOrigin } : {}),
            ...(input.registration ? { registration: input.registration } : {}),
          }
          : undefined;
        return this.invokeGatewayMethodCall({
          authToken: input.authToken, methodId: matchedDescriptor.id, ...(input.signal ? { signal: input.signal } : {}),
          query: { ...(input.query ?? {}), ...params }, body: { ...body, ...params },
          ...(input.principal ? { principal: input.principal } : {}),
          context: {
            ...(principalId ? { principalId } : {}),
            ...(input.context?.principalKind ? { principalKind: input.context.principalKind } : {}),
            ...(input.context?.admin !== undefined ? { admin: input.context.admin } : {}),
            ...(input.context?.scopes ? { scopes: input.context.scopes } : {}),
            ...(connectionId ? { connectionId } : {}),
            ...(input.headers?.['x-goodvibes-explicit-user-request'] === 'true' ? { explicitUserRequest: true } : {}),
            ...(call ? { call } : {}),
          },
        });
      }
    }
    if (matchedDescriptor) {
      const denied = this.auth.validateGatewayInvocation(matchedDescriptor, input.context);
      if (denied) return denied;
      // Same input gate for the method+path WS call path (no bypass of the HTTP
      // methodId gate). Only POST/PATCH carry a validatable body here.
      if (input.method === 'POST' || input.method === 'PATCH') {
        const invalid = validateInvocationInput(matchedDescriptor, input.body);
        if (invalid) {
          return { status: 400, ok: false, body: { error: invalid.detail, code: invalid.code } };
        }
      }
    }
    // The same admission the HTTP router applies: reads answer during a self-update's hold, anything else waits for the restart.
    const closed = this.context.workAdmission?.refusal();
    if (closed && startsWork(input.method)) return { status: 503, ok: false, body: closed };
    for (const [key, value] of Object.entries(input.query ?? {})) {
      if (value === undefined || value === null) continue;
      url.searchParams.set(key, String(value));
    }
    // In-flight limit over the FULL call lifetime (dispatch + response buffering):
    // beyond it, refuse instead of retaining another operator-token Request context.
    const caller = input.caller ?? callerKey(undefined, undefined);
    const refused = this.admitCall(caller);
    if (refused) return refused;
    // Abortable request: streaming endpoints (SSE event sources) tear down on
    // request.signal abort, without this, a stream reached as a plain call
    // would pin the Request + Response + a growing buffer forever.
    const abort = new AbortController();
    const signal = input.signal ? AbortSignal.any([abort.signal, input.signal]) : abort.signal;
    try {
      let request: Request;
      try {
        const sent = input.body !== undefined ? JSON.stringify(input.body) : undefined;
        request = new Request(url.toString(), {
          method: input.method,
          headers: {
            ...(input.headers ?? {}),
            Authorization: `Bearer ${input.authToken}`,
            // Its length declared, so the route reads it whole (utils/request-body.ts), not through a reader.
            ...(sent !== undefined ? { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(sent)) } : {}),
          },
          ...(sent !== undefined ? { body: sent } : {}),
          signal,
        });
      } catch (error: unknown) {
        // An HTTP method that is not a token, or a body on GET or HEAD, cannot form a request.
        if (!(error instanceof TypeError)) throw error;
        return {
          status: 400,
          ok: false,
          body: refusalBody(`The call cannot be made as ${input.method} ${url.pathname}: the method must be an HTTP method name, and a GET or HEAD call carries no body (send its fields as query).`, 'INVALID_ARGUMENT', 400),
        };
      }
      // The caller's checked registration goes with the route this builds, in process only (control-routes.ts).
      bindProgramRegistration(request, input.registration);
      if (input.ownerAdmitted === true) bindOwnerAdmitted(request);
      bindSettingAct(request, input.settingAct);
      const bound = input.principal;
      if (bound && bound.actor === input.context?.actor && isPrincipalCurrent(bound, this.auth.authRevision())) {
        const gateway = this.context.controlPlaneGateway;
        bindRequestContext(request, createRequestContext(bound, signal,
          typeof gateway?.principalSignal === 'function' ? () => gateway.principalSignal(bound.principalId) : undefined));
      }
      // A socket's own method-and-path call has passed none of the checks a request passes (the folder check, what its
      // caller may reach, the owner's shared things, the owner's decision, its list answers filtered): the router sends it
      // through every one, as it does a request over the wire. A call the dispatch decided and checked already is served.
      if (input.decided !== true) markForAdmission(request);
      const dispatchDirect = () => this.context.dispatchApiRoutes(request);
      const directOrigin = input.decided !== true && currentInvocationClientOrigin() === undefined
        ? (() => {
            const headersOrigin = readClientOriginHeaders(request);
            const wsBody = input.body !== null && typeof input.body === 'object' && !Array.isArray(input.body)
              ? input.body as Record<string, unknown>
              : undefined;
            const wsWorkingDir = typeof wsBody?.['workingDirectory'] === 'string' ? wsBody['workingDirectory'] : undefined;
            const resolved = resolveClientOriginFromInvocation({
              context: {
                principalId: input.principal?.principalId,
                principalKind: input.context?.principalKind,
                admin: input.context?.admin,
                scopes: input.context?.scopes,
                ...(input.principal?.credentialKind ? { credentialKind: input.principal.credentialKind } : {}),
                ...(input.principal?.transport ? { transport: input.principal.transport } : {}),
                ...(input.context?.actor ? { actor: input.context.actor } : {}),
                ...(headersOrigin || input.registration ? {
                  call: {
                    ...(headersOrigin ? { clientOrigin: headersOrigin } : {}),
                    ...(input.registration ? { registration: input.registration } : {}),
                  },
                } : {}),
              },
            }, wsWorkingDir ? { projectRoot: wsWorkingDir } : undefined);
            return Object.keys(resolved).length > 0 ? resolved : undefined;
          })()
        : undefined;
      const response = await (directOrigin !== undefined
        ? withInvocationClientOrigin(directOrigin, dispatchDirect)
        : dispatchDirect()) ?? Response.json({ error: 'Not found' }, { status: 404 });
      // A streaming response cannot be delivered over the request/response call
      // frame, refuse honestly (and tear the producer down) instead of
      // buffering an endless body via text().
      const contentType = response.headers.get('content-type') ?? '';
      if (contentType.includes('text/event-stream')) {
        abort.abort();
        await response.body?.cancel().catch(() => {});
        return {
          status: 501,
          ok: false,
          body: { error: 'streaming-not-supported', message: 'This path serves an event stream; it cannot be invoked as a WS call. Subscribe via the events channel instead.' },
        };
      }
      const raw = await readResponseTextBounded(response, signal);
      let body: unknown = raw;
      if (raw.length > 0) {
        try {
          body = JSON.parse(raw);
        } catch {
          body = raw;
        }
      } else {
        body = null;
      }
      return {
        status: response.status,
        ok: response.ok,
        body,
      };
    } finally {
      this.releaseCall(caller);
    }
  }

  /**
   * One gateway call. Its untrusted-content turn and ingests are scoped to the
   * calling principal, so one owner's fresh request cannot move the watermark
   * past what another principal's session just read.
   */
  async invokeGatewayMethodCall(input: GatewayMethodCallInput): Promise<ControlPlaneGatewayCallResult> {
    const descriptor = this.context.gatewayMethods.get(input.methodId);
    // During a self-update's hold a method that could start or change work is refused with the HTTP router's code,
    // before the replay store, so the refusal is never kept as the answer to a key retried after the restart.
    const closed = descriptor ? this.context.workAdmission?.refusal() : null;
    if (closed && descriptor && startsWork(descriptor.http?.method, descriptor.effect)) return { status: 503, ok: false, body: closed };
    const store = this.context.idempotentReplay;
    if (input.idempotencyKey === undefined || !store || !takesIdempotencyKey(descriptor)) return this.invokeGatewayMethodCallOnce(input);
    const key = IdempotentReplayStore.readKey(input.idempotencyKey);
    if (key === undefined) return this.invokeGatewayMethodCallOnce(input);
    if (typeof key !== 'string') return { status: key.status, ok: false, body: key.body };
    const principalId = (input.principal ?? this.auth.describeRequestPrincipal(input.authToken))?.principalId;
    // An unauthenticated call is refused by the call itself; a key is never kept for it.
    if (principalId === undefined) return this.invokeGatewayMethodCallOnce(input);
    const answer = await store.run({ principalId, methodId: input.methodId, key, request: { query: input.query ?? null, body: input.body ?? null } },
      async () => {
        const result = await this.invokeGatewayMethodCallOnce(input);
        return { status: result.status, body: result.body };
      });
    return { status: answer.status, ok: answer.status < 400, body: answer.body, ...(answer.replayed ? { replayed: true } : {}) };
  }

  private async invokeGatewayMethodCallOnce(input: GatewayMethodCallInput): Promise<ControlPlaneCallResult> {
    // Only a principal this daemon verified names a scope. A call it did not authenticate (a public
    // method, a peer) shares one scope of its own, so what it claims about itself cannot reach another
    // principal's window.
    const descriptor = this.context.gatewayMethods.get(input.methodId);
    const authenticates = !!descriptor && descriptor.access !== 'public' && descriptor.access !== 'remote-peer';
    // One authentication per call, handed to the dispatch below.
    const principal = authenticates ? input.principal ?? this.auth.describeRequestPrincipal(input.authToken) : null;
    const principalId = principal?.principalId;
    // Clients of one principal (every shared-token client, every login of one user) each get their own
    // window: a fresh request on one connection must not end what another connection just read.
    const connectionId = principalId === undefined ? undefined : input.context?.connectionId;
    const scope = principalId === undefined ? 'unauthenticated'
      : connectionId === undefined ? `principal:${principalId}` : `principal:${principalId}:connection:${connectionId}`;
    // A paged list a route or handler serves for this call keeps only what its caller may reach before it cuts its page
    // (control-plane/caller-reach.ts `reachFilterOf`, daemon-api `keepReachable`); none for the owner at large.
    const reachFilter = reachFilterOf({
      ...(principal?.credentialKind ? { credentialKind: principal.credentialKind } : {}), ...(principal ? { principalId: principal.principalId } : {}),
      ...(principal?.actor ? { actor: principal.actor } : {}), ...(input.context?.call ? { call: input.context.call } : {}),
      ...(input.context?.clientKind ? { clientKind: input.context.clientKind } : {}),
    }, this.context.gatewayMethods.reachRules?.(), input.body);
    // A program's call from its conversation (its session, as it names it) runs inside that conversation, marked with
    // what the program says its own turn read from outside (security/conversation-exposure.ts): the daemon decides it,
    // and every later call of that conversation, as for its own turn after such a read. It only tightens.
    // Only a conversation this caller may reach (the one reach rule: the owner at large, or a session it registered or
    // was given): naming another's session marks nothing of it, and the call is one call of its own.
    const namedSession = input.context?.call?.sessionId?.trim();
    const programSession = namedSession && (reachFilter === null || reachFilter('session', namedSession) || reachFilter('chat', namedSession))
      ? namedSession : undefined;
    const carried = decodeCarriedExposure(input.context?.call?.readOutside);
    const inConversation = async <T>(fn: () => Promise<T>): Promise<T> => {
      if (input.daemonTurn === true) return fn();
      if (programSession) return withCarriedExposure(`conversation:${programSession}`, carried, fn);
      if (carried.length === 0) return fn();
      // No conversation named: this one call alone is exposed, and nothing is kept after it.
      const once = `conversation:call-${randomUUID()}`;
      try { return await withCarriedExposure(once, carried, fn); } finally { clearExposure(once); }
    };
    // A knowledge call adds as its caller, in the project it names (knowledge/knowledge-reach.ts): held by the one project
    // check (refused below by the dispatch when it may not name it), kept as checked. An outer call's maker stays.
    const knowledgeMaker = descriptor && callReachesKnowledge(descriptor.id) && !hasArtifactMaker()
      ? knowledgeMakerOf(this.context, input, principal) : undefined;
    return inConversation(() => withRecordReach(reachFilter, () => withArtifactMaker(knowledgeMaker, () => withUntrustedContentScope(scope, async () => {
      const result = await this.dispatchGatewayMethodCall(input, principal);
      // A value-deciding method's handler found the value is the owner's to decide for this caller (it changed nothing):
      // the same call goes to the owner's gate, the one decision every other held call gets.
      const code = result.body !== null && typeof result.body === 'object' ? (result.body as { readonly code?: unknown }).code : undefined;
      if (result.status === 409 && code === OWNER_DECISION_NEEDED && VALUE_DECIDED_METHOD_IDS.has(input.methodId) && input.ownerDecisionNeeded !== true) {
        // That value is the owner's own act (a setting loosened, a looser permission mode, access withdrawn that the
        // caller neither holds nor minted): anyone but the owner in person and their own model's turn is refused here, in
        // every mode, never put to the owner; their own program's call goes on to their gate.
        if (!makesOwnerOnlyAct({ actor: principal?.actor, credentialKind: principal?.credentialKind ?? undefined,
          registration: input.context?.call?.registration, ownersOwnTurn: ownersOwnTurnCall(input, principal) })) {
          const said = (result.body as { readonly error?: unknown }).error;
          const reason = typeof said === 'string' ? stripOwnerDecidesSuffix(said) : input.methodId;
          return { status: 403, ok: false, body: refusalBody(ownerOnlyActWords(`This change (${reason})`, OWNER_ONLY_WHERE[ownerOnlyMethodArea(input.methodId)]), OWNER_ONLY_ACT, 403) };
        }
        return this.dispatchGatewayMethodCall({ ...input, ownerDecisionNeeded: true }, principal);
      }
      return result;
    }))));
  }

  private async dispatchGatewayMethodCall(
    rawInput: GatewayMethodCallInput,
    authenticated: GatewayMethodCallInput['principal'] | null,
  ): Promise<ControlPlaneCallResult> {
    const admission = await admitGatewayMethodCall(this.context, this.auth, rawInput, authenticated);
    if (!admission.ok) return admission.response;
    const {
      input,
      descriptor,
      context,
      granted,
      ownerApproved,
      runsCapability,
      firstUse,
      reachable,
      decidedInRun,
      decidedByCapabilityGate,
      upstreamAct,
      callerFacts,
      ownerAdmitted,
      heldMethod,
    } = admission.admitted;

    // A fresh owner request resets the untrusted-content window; automated
    // work deliberately does not. It runs only once the call is known, the
    // principal is current and its scopes allow it, so a refused or malformed
    // frame cannot clear what strangers' content left behind. See security/turn-boundary.ts.
    // The approved call is still the caller's work: it does not start a new turn for the owner.
    startTurnForOwnerRequest(ownerApproved ? undefined : context?.explicitUserRequest);
    const caller = callerKey(input.context?.connectionId, context?.principalId ?? authenticated?.principalId);
    // Whose call this is, from the authenticated caller (never a field): what it makes that runs later (a schedule, a
    // trigger) keeps it, and those runs are that caller's turn (method-owner-decision.ts `partyOfCaller`). A turn's
    // nested call keeps its turn's party; `capabilities.run` marks its own run by who caused it (routes/capabilities.ts).
    const callParty = heldMethod || descriptor.id === CAPABILITY_RUN_METHOD || input.daemonTurn === true ? undefined
      : partyOfCaller({ actor: granted?.owner !== undefined ? authenticated?.actor : context?.actor, credentialKind: authenticated?.credentialKind ?? undefined,
        registration: input.context?.call?.registration, daemonHosted: input.context?.call?.daemonHosted === true,
        principalId: authenticated?.principalId, othersInput: input.context?.call?.othersInput === true });
    // And every step of it that reads the owner's mode or rules does so for the project the call names (checked above:
    // permissions/call-project.ts `decideInProject`; permissions/owner-is-asked.ts), never the daemon's own settings alone.
    const callProject = input.context?.call?.project;
    const bodyWorkingDir = input.body !== null && typeof input.body === 'object' && !Array.isArray(input.body)
      && typeof (input.body as Record<string, unknown>)['workingDirectory'] === 'string'
      ? (input.body as Record<string, unknown>)['workingDirectory'] as string
      : undefined;
    const resolvedInvocationOrigin = resolveClientOriginFromInvocation({
      context: {
        principalId: context?.principalId ?? authenticated?.principalId,
        principalKind: context?.principalKind,
        admin: context?.admin,
        scopes: context?.scopes,
        clientKind: context?.clientKind,
        ...(authenticated?.credentialKind ? { credentialKind: authenticated.credentialKind } : {}),
        ...(authenticated?.transport ? { transport: authenticated.transport } : {}),
        ...(context?.actor ? { actor: context.actor } : {}),
        ...(input.context?.call ? { call: input.context.call } : {}),
      },
    }, bodyWorkingDir ? { projectRoot: bodyWorkingDir } : undefined);
    const ambientOrigin = input.daemonTurn === true && currentInvocationClientOrigin() !== undefined
      ? currentInvocationClientOrigin()
      : Object.keys(resolvedInvocationOrigin).length > 0
        ? resolvedInvocationOrigin
        : undefined;
    const asCaller = <T>(fn: () => T): T => withInvocationClientOrigin(
      ambientOrigin,
      () => decideInProject(callProject, () => callParty ? asCallOutsideTurn(fn, callParty) : fn()),
    );

    if (heldMethod || this.context.gatewayMethods.hasHandler(input.methodId)) {
      // ONE contract: no call arm is unbounded. The registered-handler branch
      // shares the in-flight budget of the direct http-dispatch path: each
      // in-flight invocation retains its auth token + client-controlled frame
      // body for the handler's full latency (probed: 5,000 concurrent handler
      // invocations, invisible to wsCallStats, before this guard).
      const refused = this.admitCall(caller);
      if (refused) return refused;
      try {
        // A call handed to the gate goes to `capabilities.run` as that method call (in process only: the handler reads
        // `methodCall` from metadata the dispatch builds, never from a body), which decides it once.
        const body = await asCaller(() => this.context.gatewayMethods.invoke(heldMethod ? CAPABILITY_RUN_METHOD : input.methodId, {
          body: heldMethod ? {} : input.body,
          query: heldMethod ? undefined : input.query,
          signal: input.signal,
          // A plain field, not built on first read: handlers refuse invocation
          // fields that are accessors. For anything but a paired device's token
          // or the local credential it is a prefix test and null.
          nativeExecutionAuthority: this.auth.createNativeExecutionAuthority(input.authToken, context?.scopes ?? [], authenticated?.credentialKind,
            ownersOwnSession({ actor: authenticated?.actor, credentialKind: authenticated?.credentialKind ?? undefined }),
            // Native authority goes by the kind of credential, as released (the `local` credential: this machine's own; a
            // pairing token: its own, while still current; a sign-in: this machine's, as the user's own). It is not asked
            // who the caller is: every credential of the user holds what its kind holds.
            true) ?? undefined,
          isAuthorized: this.auth.retainGatewayAuthorization(input.authToken, descriptor, context, ownerApproved),
          context: {
            authToken: input.authToken,
            principalId: context?.principalId,
            principalKind: context?.principalKind,
            admin: context?.admin,
            scopes: context?.scopes,
            clientKind: context?.clientKind,
            ...(authenticated?.credentialKind ? { credentialKind: authenticated.credentialKind } : {}),
            // How the request reached the listener, from the principal the listener authenticated; never from the caller.
            ...(authenticated?.transport ? { transport: authenticated.transport } : {}),
            ...(context?.actor ? { actor: context.actor } : {}),
            // The project and conversation the calling program named (call-context.ts), for the handler to act in.
            ...(input.context?.call ? { call: input.context.call } : {}),
            ...(context?.explicitUserRequest === undefined && !decidedInRun && !decidedByCapabilityGate && !heldMethod && !VALUE_DECIDED_METHOD_IDS.has(descriptor.id)
              && !SETTING_WRITE_METHOD_IDS.has(descriptor.id) && !CREDENTIAL_MINT_METHOD_IDS.has(descriptor.id) && !(runsCapability !== undefined && firstUse.covered)
              ? {}
              : { metadata: {
                // The capability run's first use was decided together with it, just now: one act, one decision; the
                // capability route does not decide it again (routes/capabilities.ts). In process only; never from a body.
                ...(runsCapability !== undefined && firstUse.covered && !heldMethod ? { decidedWithFirstUse: true } : {}),
                // Who makes a credential, recorded with it (pairing-token-store.ts `PairingMaker`): the owner in person, or
                // the caller it was put to the owner for, on the owner's yes. In process only; never from a body.
                ...(!heldMethod && CREDENTIAL_MINT_METHOD_IDS.has(descriptor.id) ? { credentialMaker: credentialMakerOf(authenticated, callerFacts, ownerApproved) } : {}),
                ...(context?.explicitUserRequest === undefined ? {} : { explicitUserRequest: context.explicitUserRequest }),
                ...(decidedInRun ? { decidedInRun: true } : {}),
                ...(decidedByCapabilityGate ? { decidedByCapabilityGate: true } : {}),
                ...(heldMethod ? { methodCall: heldMethod } : {}),
                // Whether the one rule admits this caller at once (method-owner-decision.ts `callerAdmitted`).
                ...(VALUE_DECIDED_METHOD_IDS.has(descriptor.id) ? { ownerAdmitted } : {}),
                // A credential write keeps who made it and how it was decided (in process only; never from a body).
                ...(!heldMethod && SETTING_WRITE_METHOD_IDS.has(descriptor.id) ? { settingAct: settingActOf(this.context, input.authToken, context, upstreamAct, ownerApproved, ownerHimself(callerFacts)) } : {}),
              } }),
          },
        }));
        if (body instanceof Response) {
          if ((body.headers.get('content-type') ?? '').toLowerCase().includes('text/event-stream')) {
            await body.body?.cancel().catch(() => {});
            return {
              status: 501,
              ok: false,
              body: { error: 'streaming-not-supported', message: 'This method serves an event stream; it cannot be invoked as a WS call. Subscribe via the events channel instead.' },
            };
          }
          const text = await readResponseTextBounded(body, input.signal);
          let responseBody: unknown = text || null;
          if (text.length > 0) {
            try {
              responseBody = JSON.parse(text);
            } catch {
              responseBody = text;
            }
          }
          return { status: body.status, ok: body.ok, body: body.ok ? await reachable(responseBody) : responseBody };
        }
        return { status: 200, ok: true, body };
      } catch (error) {
        // A handler-registered verb (fleet.*, checkpoints.*,
        // sessions.search, see CHANGELOG 1.0.0) reports an honest caller-error
        // status (400/403/404) instead of the blanket 500 below by throwing a
        // refusal, read by shape, so a consuming runtime's own error class
        // counts too. See routes/gateway-verb-error.ts.
        const refusal = readGatewayVerbRefusal(error);
        if (refusal) {
          // A refusal error carries its own state, next steps and, for a target
          // that changed since it was reviewed, the change list: all of it goes
          // on the wire, so an agent reads what changed without parsing prose.
          const own = (error as { readonly refusal?: unknown }).refusal;
          return {
            status: refusal.status,
            ok: false,
            body: isRefusal(own) ? refusalErrorBody(own) : refusalBody(refusal.message, refusal.code, refusal.status),
          };
        }
        // A read of a project whose folder cannot be reached now (a disk not mounted, a parent renamed) is not the daemon's
        // fault: a sentence a person understands and a 503, the same for every method that reads that project's records.
        const unreachable = unreachableFolderWords(error, (input.body as Record<string, unknown> | undefined)?.['workingDirectory']);
        if (unreachable !== undefined) return { status: 503, ok: false, body: refusalBody(unreachable, PROJECT_FOLDER_NOT_REACHABLE, 503) };
        // redactSensitiveData outside classic mode answers only markers on its first call; local masking keeps the message readable.
        const message = redactDiagnosticText(summarizeError(error));
        return {
          status: 500,
          ok: false,
          body: buildErrorResponseBody(message, { status: 500 }),
        };
      } finally {
        this.releaseCall(caller);
      }
    }
    if (!descriptor.http) {
      // Cataloged, no handler registered here, and no route to synthesize a
      // request against. The code is the same one `validateGatewayInvocation`
      // uses for a declared-uninvokable method: from a caller's side both are
      // "this id exists and this daemon will not dispatch it".
      return {
        status: 501,
        ok: false,
        body: refusalBody(`Gateway method is not invokable: ${input.methodId}`, EngineErrorCodes.NOT_INVOKABLE, 501),
      };
    }
    // No handler here: the advertised path is served by its route module, if
    // any. The gateway REST arm serves only verbs with a handler, so this
    // request cannot come back to this method; a path nothing serves answers
    // the fixed 501 NOT_INVOKABLE.
    const http = descriptor.http;
    const resolvedPath = resolveGatewayPathTemplate(http.path, input.query, input.body);
    if (!resolvedPath.path) {
      return {
        status: 400,
        ok: false,
        body: {
          ...refusalBody(`Missing path parameter${resolvedPath.missing.length === 1 ? '' : 's'} for ${input.methodId}: ${resolvedPath.missing.join(', ')}`, 'INVALID_ARGUMENT', 400),
          missing: [...resolvedPath.missing],
        },
      };
    }
    const targetPath = resolvedPath.path;
    // A GET or DELETE route reads its inputs from the query: a call by method id that sends them in its body (as every
    // method call does) has its plain fields carried there, the query's own winning, so nothing it named is dropped
    // (a planning read's project, checked above as the body's `workingDirectory`).
    const bodyless = http.method === 'GET' || http.method === 'DELETE';
    const bodyFields = bodyless && input.body !== null && typeof input.body === 'object' && !Array.isArray(input.body)
      ? Object.fromEntries(Object.entries(input.body as Record<string, unknown>).filter(([, value]) => typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'))
      : {};
    const served = await asCaller(() => this.invokeWebSocketControlPlaneCall({
      authToken: input.authToken,
      signal: input.signal,
      method: http.method,
      path: targetPath,
      query: { ...bodyFields, ...(input.query ?? {}) } as GatewayMethodCallInput['query'],
      caller,
      body: http.method === 'GET' || http.method === 'DELETE' ? undefined : input.body,
      context: {
        principalKind: context?.principalKind,
        admin: context?.admin,
        scopes: context?.scopes,
        // The route this synthesizes is admitted for the same actor the call was.
        actor: context?.actor,
      },
      ...(authenticated ? { principal: authenticated } : {}),
      // The route reads these from its request as it would from a direct one: the program's label, the claim dispatch
      // kept (dropped above for any credential that cannot make it), and the call context.
      headers: {
        ...(context?.clientKind === 'tui' || context?.clientKind === 'agent' ? { 'x-goodvibes-client': context.clientKind } : {}),
        ...(context?.explicitUserRequest === true ? { 'x-goodvibes-explicit-user-request': 'true' } : {}),
        ...(input.context?.call?.project ? { 'x-goodvibes-project': encodeURIComponent(input.context.call.project) } : {}),
        ...(input.context?.call?.sessionId ? { 'x-goodvibes-session': encodeURIComponent(input.context.call.sessionId) } : {}),
        ...(input.context?.call?.clientOrigin?.program ? { 'x-goodvibes-client-program': encodeURIComponent(input.context.call.clientOrigin.program) } : {}),
        ...(input.context?.call?.clientOrigin?.pid !== undefined ? { 'x-goodvibes-client-pid': String(input.context.call.clientOrigin.pid) } : {}),
        ...(input.context?.call?.clientOrigin?.host ? { 'x-goodvibes-client-host': encodeURIComponent(input.context.call.clientOrigin.host) } : {}),
        ...(input.context?.call?.clientOrigin?.startedAt !== undefined ? { 'x-goodvibes-client-started-at': String(input.context.call.clientOrigin.startedAt) } : {}),
      },
      // Which program of the caller asked, as the router checked its registration: bound to the request in process, never
      // a header (a conversation it registers is its own).
      ...(input.context?.call?.registration ? { registration: input.context.call.registration } : {}),
      // A route whose class depends on its value is told whether the one rule admits this caller at once.
      ...(VALUE_DECIDED_METHOD_IDS.has(descriptor.id) && ownerAdmitted ? { ownerAdmitted: true as const } : {}),
      // A settings write keeps who made it and how it was decided (a machine group carries the record to every member).
      ...(SETTING_WRITE_METHOD_IDS.has(descriptor.id) ? { settingAct: settingActOf(this.context, input.authToken, context, upstreamAct, ownerApproved, ownerHimself(callerFacts)) } : {}),
      // Decided above (method-owner-decision.ts): the route serves it without deciding it again.
      decided: true,
    }));
    // A list or a search the route answered: what the caller may reach of it (control-plane/caller-reach.ts).
    return served.ok ? { ...served, body: await reachable(served.body) } : served;
  }
}
