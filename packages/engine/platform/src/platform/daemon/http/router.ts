import { AddressRateLimiter, withRecordReach } from '@goodvibes/engine/daemon-api';
import { DECISION_MODEL_POLICY_HEADER, DecisionModelsDisabledError, decisionModelPolicyState } from '@goodvibes/engine/errors';
import {
  handleDiscordSurfaceWebhook,
  handleGenericWebhookSurface,
  handleNtfySurfaceWebhook,
  handleSlackSurfaceWebhook,
} from '../../adapters/index.js';
import { hasArtifactMaker, withArtifactMaker, type ArtifactTurnMaker } from '../../artifacts/turn-maker.js';
import { readControlPlaneBinding } from '../../config/control-plane-base-url.js';
import { IdempotentReplayStore, replayKeyedRequest, takesIdempotencyKey } from '../../control-plane/idempotent-replay.js';
import { correlationCtx } from '../../runtime/correlation.js';
import { DecisionModelPolicyChangedError, withDecisionModelPolicy } from '../../runtime/decision-policy.js';
import { httpMethodLabel, platformTracer } from '../../runtime/metrics.js';
import { TelemetryApiService } from '../../runtime/telemetry/api.js';
import { extractTraceContextFromHeaders, withActiveTraceContext } from '../../runtime/telemetry/trace-context.js';
import { SpanKind, SpanStatusCode } from '../../runtime/telemetry/types.js';
import { summarizeError } from '../../utils/error-display.js';
import { logger } from '../../utils/logger.js';
import { requireStopped } from '../../utils/owned-work.js';
import { createAuthFailureAudit, type AuthFailureAudit } from '../auth-failure-audit.js';
import { deriveRequestWithBody } from '../derived-request.js';
import type { JsonRecord } from '../helpers.js';
import { DAEMON_CHALLENGE_HEADER, daemonIdentityHeaders, dialledPort } from '../identity-proof.js';
import { SIGN_IN_ATTEMPTS_PER_MINUTE } from '../operator-login.js';
import type { ProgramSocket } from '../program-socket.js';
import { startsWork } from '../work-admission.js';
import { ownBrowserOrigins, refuseCookieWriteFromOtherOrigin } from './browser-origin.js';
import type { ClusterGroupVerbs } from './cluster-group-routes.js';
import { jsonErrorResponse, serviceFailureStatus } from './error-response.js';
import { gateGatewayBinding } from './gateway-binding-gate.js';
import { DaemonRequestRouter, isMarkedForAdmission } from './request-router.js';
import { assertDaemonRouteManifest, catalogPathname } from './route-manifest.js';
import { buildDaemonRouteTable } from './route-table.js';
import { createRouterAdmission, type RouterAdmission } from './router-admission.js';
import { createOwnRouteDispatcher, type DisposableOwnRouteDispatcher } from './router-own-routes.js';
import {
  dispatchPreAuthRoutes,
  handleRouterLogin,
  holdsInboundDelivery,
  PAIR_REQUESTS_PER_MINUTE,
  refuseUnauthenticatedRequest,
} from './router-pre-auth.js';
import { parseDaemonJsonBody, parseDaemonJsonText, parseOptionalDaemonJsonBody } from './router-request-body.js';
import type { DaemonStatusProviders } from './router-route-contexts.js';
import { buildRouterRouteFamilies } from './router-route-families.js';
import type { DaemonHttpRouterContext, RouterApiClientKind } from './router-types.js';
import { createServingSettingsPrecondition, type ServingSettingsSecrets } from './settings-precondition.js';
import {
  applyCorsHeaders,
  handleCorsPreflight,
  resolveWebuiServingPosture,
  serveWebuiBundle,
  type WebuiServingPosture,
} from './webui-serving.js';

export class DaemonHttpRouter {
  private readonly settingsPrecondition: ReturnType<typeof createServingSettingsPrecondition> | undefined;
  private readonly telemetryApi: TelemetryApiService | null;
  /** Supplied by the daemon facade after construction; these feed /status. */
  private statusProviders: DaemonStatusProviders = {};
  private clusterGroupVerbs: ClusterGroupVerbs | null = null;

  /** Wire receipts (update/crash announcements) and the cluster role into /status. */
  setDaemonStatusProviders(providers: DaemonStatusProviders): void {
    this.statusProviders = { ...this.statusProviders, ...providers };
  }

  /** Wire the LAN group verbs (`/api/cluster/*`), see cluster-group-routes.ts. */
  setClusterGroupVerbs(verbs: ClusterGroupVerbs): void { this.clusterGroupVerbs = verbs; }

  private readonly authFailures: AuthFailureAudit;
  /** Per-address sign-in attempts; kept for the router's life, so a listener rebind does not reset it. */
  private readonly signInLimiter = new AddressRateLimiter(SIGN_IN_ATTEMPTS_PER_MINUTE);
  /** Per-address unauthenticated pair requests: each one is stored and announced, so a stranger may not make them at line rate. */
  private readonly pairRequestLimiter = new AddressRateLimiter(PAIR_REQUESTS_PER_MINUTE);
  private servingPostureCache: { readonly revision: number; readonly posture: WebuiServingPosture } | null = null;
  /** The request path: who is calling and what is served, see request-router.ts. */
  private readonly requests: DaemonRequestRouter;
  /** A knowledge call's maker (its caller, the project it named, checked), from its admission to its route. */
  private readonly knowledgeMakers = new WeakMap<Request, ArtifactTurnMaker>();
  private readonly admission: RouterAdmission;
  private ownRouteDispatcher: DisposableOwnRouteDispatcher | null = null;

  constructor(private readonly context: DaemonHttpRouterContext) {
    // Every uncataloged route is declared with its effect or its reason; a manifest that is not sound stops the router here.
    assertDaemonRouteManifest(context.gatewayMethods);
    this.admission = createRouterAdmission({
      context,
      knowledgeMakers: this.knowledgeMakers,
      getRouteTable: () => this.requests.routeTable(),
    });
    this.authFailures = createAuthFailureAudit(context.runtimeBus);
    const settingsConfigOwner = context.configManager;
    const settingsAuthorityOwner = context.settingsAuthority;
    this.settingsPrecondition = context.settingsAuthority ? createServingSettingsPrecondition(context.configManager, context.settingsAuthority, () => {
      const owner = context.secretsManager;
      return owner?.prepareScopedDeletion && owner.inspectPreparedScopedDeletion && owner.assertPreparedScopedDeletion && owner.withPreparedScopedDeletion && owner.assertCompletedScopedDeletion
        ? owner as ServingSettingsSecrets : null;
    }, () => {
      if (context.configManager !== settingsConfigOwner || context.settingsAuthority !== settingsAuthorityOwner) throw new Error('Settings serving owner changed.');
    }) : undefined;
    this.telemetryApi = context.runtimeStore
      ? new TelemetryApiService({
        runtimeBus: context.runtimeBus,
        runtimeStore: context.runtimeStore,
        includeRawPrompts: () => this.getConfigValue('telemetry.includeRawPrompts') === true,
        // The snapshot's pending approvals are the broker's; read when a snapshot is asked for.
        listApprovals: () => context.approvalBroker.listApprovals(Number.MAX_SAFE_INTEGER),
      })
      : null;
    // Program socket verification is disabled (single-user product: every credential of this install is the user).
    this.programSocket = undefined;

    this.requests = new DaemonRequestRouter({
      authenticate: (req) => context.authenticateRequest(req),
      // Built by the first request that reaches the table, then kept for the
      // router's life: the daemon hands over some owners after construction,
      // and every family reads them when a request runs, not when it is built.
      routes: () => buildDaemonRouteTable(buildRouterRouteFamilies({
        context,
        admission: this.admission,
        telemetryApi: this.telemetryApi,
        settingsPrecondition: this.settingsPrecondition,
        getStatusProviders: () => this.statusProviders,
        getClusterGroupVerbs: () => this.clusterGroupVerbs,
        getServingPosture: () => this.servingPosture(),
        getConfigValue: (key) => this.getConfigValue(key),
        parseJsonBody: (req) => this.parseJsonBody(req),
        parseOptionalJsonBody: (req) => this.parseOptionalJsonBody(req),
        parseJsonText: (raw) => this.parseJsonText(raw),
        recordApiResponse: (req, path, response, clientKind) => this.recordApiResponse(req, path, response, clientKind),
        handleLogin: (req) => handleRouterLogin({ context, signInLimiter: this.signInLimiter }, req),
        ownDispatcher: (this.ownRouteDispatcher = createOwnRouteDispatcher({
          context,
          admission: this.admission,
          getConfigValue: (key) => this.getConfigValue(key),
          parseJsonBody: (req) => this.parseJsonBody(req),
          parseOptionalJsonBody: (req) => this.parseOptionalJsonBody(req),
          recordApiResponse: (req, path, response, clientKind) => this.recordApiResponse(req, path, response, clientKind),
        })),
      })),
      preAuth: (req) => dispatchPreAuthRoutes({
        context,
        authFailures: this.authFailures,
        signInLimiter: this.signInLimiter,
        pairRequestLimiter: this.pairRequestLimiter,
        principalOf: (request) => this.admission.principalOf(request),
        parseJsonBody: (request) => this.parseJsonBody(request),
        dispatchRequest: (request) => this.requests.dispatch(request),
      }, req),
      refuseUnauthenticated: (req) => refuseUnauthenticatedRequest({ context, authFailures: this.authFailures }, req),
      // A write made with the sign-in cookie is checked for the page's origin as the socket is, then for access.
      // Then every folder a turn or process will work in that the call names: a project this caller may name.
      admit: (req) => this.admission.bindCheckedRegistration(req)
        ?? refuseCookieWriteFromOtherOrigin(req, () => ownBrowserOrigins(context.configManager, context.listenerBinding))
        ?? gateGatewayBinding(req, context)
        ?? this.admission.refuseUncheckedFolders(req)
          .then((refused) => refused ?? this.admission.refuseUnreachableRecords(req))
          .then((refused) => refused ?? this.admission.refuseKnowledgeProject(req)),
      // The answer of a list or a search its method declares: what this caller may reach of it (caller-reach.ts).
      answer: (req, response) => this.admission.reachableResponse(req, response),
      // A paged list a route serves keeps only what this caller may reach before it cuts its page (caller-reach.ts).
      // A knowledge call adds as its caller, in the project it named (checked at admission): knowledge-reach.ts.
      withinReach: (req, serve) => withRecordReach(this.admission.reachFilterOfRequest(req), () => {
        const maker = this.knowledgeMakers.get(req);
        return maker !== undefined && !hasArtifactMaker() ? withArtifactMaker(maker, serve) : serve();
      }),
      // A method of a risk class the owner decides, served by a route module: sent through the dispatch, which decides it
      // once for every door (daemon/method-owner-decision.ts) and serves the route on a yes.
      decide: (req) => this.admission.decideRiskyRoute(req),
      keyedReplay: (req, serve) => {
        // Only a write whose method takes the shared key, and only when a key was sent.
        const store = context.idempotentReplay;
        const raw = req.headers.get('idempotency-key');
        if (!store || raw === null) return null;
        const descriptor = context.gatewayMethods.findByHttpBinding(req.method, catalogPathname(new URL(req.url).pathname));
        if (!takesIdempotencyKey(descriptor)) return null;
        const principalId = context.authenticateRequest(req)?.principal.principalId;
        if (!descriptor || principalId === undefined) return null;
        const key = IdempotentReplayStore.readKey(raw);
        if (key === undefined) return null;
        if (typeof key !== 'string') return Promise.resolve(Response.json(key.body, { status: key.status }));
        return replayKeyedRequest(store, {
          principalId,
          methodId: descriptor.id,
          key,
          req,
          uploadMaxBytes: context.artifactStore.getMaxBytes(),
          withBody: deriveRequestWithBody,
        }, serve);
      },
    });
  }

  /** The program socket this router opened (stopped with it). */
  private readonly programSocket: ProgramSocket | undefined;

  /** Resolves once the tunnel connector's child exited; rejects naming it when its exit could not be seen. */
  async dispose(): Promise<void> {
    this.ownRouteDispatcher?.dispose();
    this.ownRouteDispatcher = null;
    this.programSocket?.stop();
    this.telemetryApi?.dispose();
    this.context.batchManager?.dispose();
    const tunnel = await this.context.cloudflareTunnel?.dispose();
    if (tunnel) requireStopped('The Cloudflare tunnel connector', tunnel);
  }

  /**
   * The web UI serving posture, read from settings again only when the settings
   * revision moved. A config owner without a revision is read every time.
   */
  private servingPosture(): WebuiServingPosture {
    const revision = (this.context.configManager as { readonly revisionSource?: { revision(): number } }).revisionSource?.revision();
    const cached = this.servingPostureCache;
    if (cached && revision !== undefined && cached.revision === revision) return cached.posture;
    const posture = resolveWebuiServingPosture(this.context.configManager, this.context.gatewayMethods);
    this.servingPostureCache = revision === undefined ? null : { revision, posture };
    return posture;
  }

  /** The port this daemon listens on: the bound listener's, else the configured one. */
  private listeningPort(): number {
    return this.context.listenerBinding?.().port ?? readControlPlaneBinding((key) => this.getConfigValue(key)).port;
  }

  /**
   * The ports of the public addresses this daemon declares as its own
   * (`controlPlane.publicBaseUrl`, and `web.publicBaseUrl`, which a Tailscale
   * serve sets): a host that dials one of them can verify the identity proof.
   */
  private publicPorts(): number[] {
    const ports: number[] = [];
    for (const key of ['controlPlane.publicBaseUrl', 'web.publicBaseUrl']) {
      const value = this.getConfigValue(key);
      const port = typeof value === 'string' && value.trim() ? dialledPort(value.trim()) : undefined;
      if (port !== undefined) ports.push(port);
    }
    return ports;
  }

  private getConfigValue(key: string): unknown {
    const getter = (this.context.configManager as { readonly get?: unknown }).get;
    return typeof getter === 'function' ? getter.call(this.context.configManager, key) : undefined;
  }

  private static sanitizeRequestId(raw: string | null): string {
    return raw && /^[\x21-\x7e]{1,128}$/.test(raw) ? raw : crypto.randomUUID();
  }

  private resolveNormalizedHttpRoute(method: string, pathname: string): string {
    const descriptor = this.context.gatewayMethods.findByHttpBinding(method, catalogPathname(pathname));
    if (descriptor?.http?.path) return descriptor.http.path;
    if (pathname === '/mcp') return '/mcp';
    if (pathname.startsWith('/api/mcp')) return '/api/mcp';
    if (pathname.startsWith('/api/')) return '/api';
    return 'unmatched';
  }

  async handleRequest(req: Request): Promise<Response> {
    const requestId = DaemonHttpRouter.sanitizeRequestId(req.headers.get('x-request-id'));
    const inboundTrace = extractTraceContextFromHeaders(req.headers);
    const tracer = platformTracer();
    const method = httpMethodLabel(req.method);
    let pathname = '/';
    try { pathname = new URL(req.url).pathname; } catch { /* fallback to root */ }
    const authenticated = this.admission.principalOf(req) !== null;
    const shouldStartServerSpan = tracer.enabled
      && inboundTrace?.sampled !== false
      && req.method !== 'OPTIONS'
      && authenticated;
    const serverSpan = shouldStartServerSpan
      ? tracer.startSpan('http.server', {
          kind: SpanKind.SERVER,
          ...(inboundTrace ? { traceId: inboundTrace.traceId, parentSpanId: inboundTrace.parentSpanId } : {}),
          attributes: {
            'http.method': method,
            'http.route': this.resolveNormalizedHttpRoute(req.method, pathname),
            'http.request_id': requestId,
          },
        })
      : null;

    const runRequest = (): Promise<Response> => withDecisionModelPolicy(() => this.getConfigValue('judgment.policy'), () => correlationCtx.run(
      { requestId },
      async () => {
        // Opt-in cross-origin + bundle-serving posture (both default off → no CORS,
        // no bundle, daemon behaves exactly as before). CORS preflight is answered
        // pre-auth (a browser OPTIONS carries no credentials; only allowlisted
        // origins are granted, never a wildcard).
        const serving = this.servingPosture();
        if (serving.cors.enabled && req.method === 'OPTIONS') {
          return applyCorsHeaders(req, handleCorsPreflight(req, serving), serving);
        }
        // Same-origin bundle serving is pre-auth: the built app is public and
        // token-authenticates its own API calls; reserved API paths return null
        // here (API precedence) and flow to the normal auth-gated dispatch below.
        const asset = serving.serveBundle ? await serveWebuiBundle(req, serving) : null;
        // Reads still answer while admission is closed; anything that could start or change work waits for the restart.
        // A channel's inbound message and a GitHub event are the exception: they are taken and saved (the broker's held
        // input, the operation log's owed start) and started after the restart (a refused provider may not deliver again).
        const closed = asset === null ? this.context.workAdmission?.refusalResponse() ?? null : null;
        const refused = closed !== null && startsWork(req.method) && !holdsInboundDelivery(this.context, new URL(req.url).pathname, req.method) ? closed : null;
        // An error leaves as the route wrote it: its code is the fact a client reads, so nothing is attached for a model to read.
        const response = asset ?? (refused ?? await this.requests.route(req).catch((error: unknown) => this.routeFailureResponse(req, error)));
        if (response.status === 101) return response;
        // A success answers with the status its method declares (201 created, 202 accepted):
        // one declaration, read here and by the generated specs.
        const declared = response.ok && !asset
          ? this.context.gatewayMethods.findByHttpBinding(req.method, new URL(req.url).pathname)?.http?.successStatus
          : undefined;
        const observed = declared !== undefined && declared !== response.status
          ? new Response(response.body, { status: declared, headers: response.headers })
          : new Response(response.body, response);
        // Every answer to a host's identity challenge carries the proof, whatever its
        // status, so a host never takes a proof-less answer (a 200 included) for the daemon.
        if (req.headers.has(DAEMON_CHALLENGE_HEADER)) {
          const identity = daemonIdentityHeaders(req, this.context.authToken(), this.listeningPort(), this.publicPorts());
          for (const [name, value] of Object.entries(identity)) observed.headers.set(name, value);
        }
        try { observed.headers.set(DECISION_MODEL_POLICY_HEADER, JSON.stringify(decisionModelPolicyState())); }
        catch (error) {
          // An explicit policy setting write can retire its own request scope
          // after committing. Preserve the real acknowledgement; omit obsolete
          // operation metadata rather than claiming the new policy governed it.
          if (!(error instanceof DecisionModelPolicyChangedError)) throw error;
        }
        return serving.cors.enabled ? applyCorsHeaders(req, observed, serving) : observed;
      },
    ));

    const executeInTrace = (): Promise<Response> => {
      if (serverSpan && serverSpan.spanContext.isValid) {
        return withActiveTraceContext(
          {
            traceId: serverSpan.spanContext.traceId,
            spanId: serverSpan.spanContext.spanId,
            sampled: inboundTrace ? inboundTrace.sampled : true,
            ...(inboundTrace?.tracestate ? { tracestate: inboundTrace.tracestate } : {}),
          },
          runRequest,
        );
      }
      if (inboundTrace && authenticated && req.method !== 'OPTIONS') {
        return withActiveTraceContext(
          {
            traceId: inboundTrace.traceId,
            spanId: inboundTrace.parentSpanId,
            sampled: inboundTrace.sampled,
            ...(inboundTrace.tracestate ? { tracestate: inboundTrace.tracestate } : {}),
          },
          runRequest,
        );
      }
      return runRequest();
    };

    try {
      const response = await executeInTrace();
      if (serverSpan) {
        serverSpan.setAttribute('http.status_code', response.status);
        serverSpan.setStatus({
          code: response.status >= 500 ? SpanStatusCode.ERROR : SpanStatusCode.OK,
        });
      }
      return response;
    } catch (error: unknown) {
      if (serverSpan) {
        if (error instanceof Error) serverSpan.recordException(error);
        else serverSpan.setStatus({ code: SpanStatusCode.ERROR, message: String(error) });
      }
      throw error;
    } finally {
      serverSpan?.end();
    }
  }

  /**
   * The answer to a route that threw, the same for an HTTP request and a
   * WebSocket call: a bare rejection reaches the caller as a dropped connection
   * or an unanswered call with nothing to act on. A changed decision-model
   * policy is rethrown for the request scope that owns it.
   */
  private routeFailureResponse(req: Request, error: unknown): Response {
    if (error instanceof DecisionModelPolicyChangedError) throw error;
    // Decision models are off (no decision model) and this feature needs one: the owner's setting, not a daemon fault.
    if (error instanceof DecisionModelsDisabledError) {
      return jsonErrorResponse({
        error: error.message,
        code: 'DECISION_MODELS_DISABLED',
        category: 'bad_request',
        state: 'no decision model is in use (none is chosen, or decision models are turned off)',
        next: ['Choose a Decision model in settings to use this; or use the alternative the message names'],
      }, { status: 409 });
    }
    logger.error('[daemon-http] request handler failed', { method: req.method, path: new URL(req.url).pathname, error: summarizeError(error) });
    const status = serviceFailureStatus(error, 500);
    // An error the daemon raised on purpose names itself; anything else may carry a path or a query, so it gets a fixed sentence.
    const classified = typeof error === 'object' && error !== null && typeof (error as { readonly category?: unknown }).category === 'string';
    return classified
      ? jsonErrorResponse(error, { status })
      : Response.json({
        error: 'The daemon could not complete this request.',
        code: 'INTERNAL_ERROR',
        guidance: status === 503 ? 'Retry shortly.' : 'The failure is in the daemon log; retrying the same request is unlikely to help.',
      }, { status });
  }

  /** The route that serves this request, for a caller that already established who is asking. */
  async dispatchApiRoutes(req: Request): Promise<Response | null> {
    // A request built for a caller that has not passed the checks (a socket's method-and-path call): through every one
    // of them first, as a request over the wire is (request-router.ts `markForAdmission`).
    if (isMarkedForAdmission(req)) return this.requests.routeAuthenticated(req).catch((error: unknown) => this.routeFailureResponse(req, error));
    return this.requests.dispatch(req).catch((error: unknown) => this.routeFailureResponse(req, error));
  }

  async parseJsonBody(req: Request): Promise<JsonRecord | Response> {
    return parseDaemonJsonBody(req);
  }

  async parseOptionalJsonBody(req: Request): Promise<JsonRecord | null | Response> {
    return parseOptionalDaemonJsonBody(req);
  }

  parseJsonText(rawBody: string): JsonRecord | Response {
    return parseDaemonJsonText(rawBody);
  }

  recordApiResponse(
    req: Request,
    path: string,
    response: Response,
    clientKind: RouterApiClientKind = 'web',
  ): Response {
    this.context.controlPlaneGateway.recordApiRequest({
      method: req.method,
      path,
      status: response.status,
      clientKind,
      ...(response.status >= 400 ? { error: `${req.method} ${path} -> ${response.status}` } : {}),
    });
    return response;
  }

  async handleSlackWebhook(req: Request): Promise<Response> {
    return handleSlackSurfaceWebhook(req, this.context.buildSurfaceAdapterContext());
  }

  async handleDiscordWebhook(req: Request): Promise<Response> {
    return handleDiscordSurfaceWebhook(req, this.context.buildSurfaceAdapterContext());
  }

  async handleNtfyWebhook(req: Request): Promise<Response> {
    return handleNtfySurfaceWebhook(req, this.context.buildSurfaceAdapterContext());
  }

  async handleGenericWebhook(req: Request): Promise<Response> {
    return handleGenericWebhookSurface(req, this.context.buildGenericWebhookAdapterContext());
  }
}
