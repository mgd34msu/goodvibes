import type { ModuleHttpRequest } from '@goodvibes/contracts';
import { GITHUB_ACTIONS_APP, parseGitHubWebhookEvent, runOfCheckRun, runOfCommitStatus, runOfWorkflow } from '@goodvibes/forge-github';
import type { CiCheckRun } from '@goodvibes/mod-ci-watch';
import { isMutatingMethod, STEP_UP_ASSERTION_HEADER } from '../opt-in-ports.ts';
import { PLUGIN_CHANNEL_WEBHOOK_PREFIX } from '@goodvibes/tools-core';
import {
  isPeerPrincipal,
  isRelayedHttpRequest,
  isSessionScopedPrincipal,
  relayStepUpVerifiedStorage,
  requestOriginStorage,
  requestPrincipalStorage,
  requestRelayedStorage,
  requestRpcTransportStorage,
  requestTransportStorage,
  securityHeaders,
  toPrincipalKey,
  type AuthPrincipal,
  type RequestTransportKind,
} from '../auth-principals.ts';
import type { DaemonContext } from '../daemon-context.ts';
import {
  sanitizeModuleHttpRouteHeaders,
  sanitizePluginChannelWebhookHeaders,
} from '../plugin-loader.ts';
import type { HttpRequestContext } from './loopback-uid.ts';
import {
  authorizeModuleHttpRouteDeviceScopes,
  BodyTooLargeError,
  createBoundedPerIpRateLimiter,
  MAX_RPC_BODY_BYTES,
  readBoundedRequestText,
  type HttpRequestHelpers,
} from './shared.ts';

type MatchedModuleRoute = NonNullable<ReturnType<DaemonContext['registry']['matchHttpRoute']>>;

export interface WebhookRouteHandlers {
  readonly handleGithubWebhook: (req: Request, helpers: HttpRequestHelpers) => Response | Promise<Response>;
  readonly handleModuleHttpRoute: (
    req: Request,
    httpCtx: HttpRequestContext,
    helpers: HttpRequestHelpers,
    matchedModuleRoute: MatchedModuleRoute,
  ) => Response | Promise<Response>;
  readonly handlePluginChannelWebhook: (req: Request, helpers: HttpRequestHelpers) => Response | Promise<Response> | null;
}

const WEBHOOK_RATE_LIMIT_MAX_REQUESTS = 60;
const WEBHOOK_RATE_LIMIT_WINDOW_MS = 60_000;
const WEBHOOK_RATE_LIMIT_MAX_IPS = 10_000;

function extractPluginChannelInboundMessages(
  raw: unknown,
  surface: string,
): Array<{ readonly sender: string; readonly content: string; readonly sessionId?: string | undefined }> {
  const parseOne = (
    item: unknown,
  ): { readonly sender: string; readonly content: string; readonly sessionId?: string | undefined } | null => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
    const rec = item as Record<string, unknown>;
    const rawContent = typeof rec['content'] === 'string'
      ? rec['content']
      : typeof rec['text'] === 'string'
        ? rec['text']
        : typeof rec['body'] === 'string'
          ? rec['body']
          : undefined;
    if (!rawContent || !rawContent.trim()) return null;
    const rawSender = typeof rec['sender'] === 'string' && rec['sender'].trim()
      ? rec['sender'].trim()
      : typeof rec['from'] === 'string' && rec['from'].trim()
        ? rec['from'].trim()
        : `${surface}-user`;
    const sid = typeof rec['sessionId'] === 'string' && rec['sessionId'].trim()
      ? rec['sessionId'].trim()
      : undefined;
    return { sender: rawSender, content: rawContent, ...(sid ? { sessionId: sid } : {}) };
  };
  const list: Array<{ readonly sender: string; readonly content: string; readonly sessionId?: string | undefined }> = [];
  if (!raw || typeof raw !== 'object') return list;
  if (Array.isArray(raw)) {
    for (const item of raw) {
      const parsed = parseOne(item);
      if (parsed) list.push(parsed);
    }
    return list;
  }
  const rec = raw as Record<string, unknown>;
  const container = rec['inbound'] ?? rec['messages'] ?? rec['message'];
  if (Array.isArray(container)) {
    for (const item of container) {
      const parsed = parseOne(item);
      if (parsed) list.push(parsed);
    }
    return list;
  }
  if (container && typeof container === 'object') {
    const parsed = parseOne(container);
    if (parsed) list.push(parsed);
    return list;
  }
  const direct = parseOne(rec);
  if (direct) list.push(direct);
  return list;
}

export function createWebhookRouteHandlers(daemon: DaemonContext): WebhookRouteHandlers {
  const {
    clockNow,
    secrets,
    sink,
    pluginHost,
    live,
    auth,
    githubWebhookDeduplicator,
    screenUntrustedContent,
    handleCiFailure,
  } = daemon;

  const pluginChannelWebhookRateLimiter = createBoundedPerIpRateLimiter(
    WEBHOOK_RATE_LIMIT_MAX_REQUESTS,
    WEBHOOK_RATE_LIMIT_WINDOW_MS,
    WEBHOOK_RATE_LIMIT_MAX_IPS,
  );
  const githubWebhookRateLimiter = createBoundedPerIpRateLimiter(
    WEBHOOK_RATE_LIMIT_MAX_REQUESTS,
    WEBHOOK_RATE_LIMIT_WINDOW_MS,
    WEBHOOK_RATE_LIMIT_MAX_IPS,
  );
  const publicModuleWebhookRateLimiter = createBoundedPerIpRateLimiter(
    WEBHOOK_RATE_LIMIT_MAX_REQUESTS,
    WEBHOOK_RATE_LIMIT_WINDOW_MS,
    WEBHOOK_RATE_LIMIT_MAX_IPS,
  );

  const handleGithubWebhook: WebhookRouteHandlers['handleGithubWebhook'] = (req, helpers) => {
    const { withCors, resolveClientIp } = helpers;
    const rateCheck = githubWebhookRateLimiter.consume(resolveClientIp(), clockNow());
    if (!rateCheck.allowed) {
      return withCors(
        Response.json(
          { ok: false, code: 'RATE_LIMITED', message: 'Too many GitHub webhook requests; retry later' },
          {
            status: 429,
            headers: {
              'Retry-After': String(rateCheck.retryAfterSec),
              'cache-control': 'no-store',
              ...securityHeaders(),
            },
          },
        ),
      );
    }
    const cl = Number.parseInt(req.headers.get('content-length') ?? '0', 10);
    if (Number.isFinite(cl) && cl > MAX_RPC_BODY_BYTES) {
      return withCors(
        Response.json({ ok: false, code: 'PAYLOAD_TOO_LARGE', message: 'Webhook body exceeds limit' }, { status: 413 }),
      );
    }
    return (async () => {
      const webhookSecret =
        (await secrets.resolveRefAsync('GITHUB_WEBHOOK_SECRET'))
        ?? (await secrets.resolveRefAsync('github.webhookSecret'));
      if (!webhookSecret) {
        return withCors(
          Response.json(
            { ok: false, code: 'WEBHOOK_UNCONFIGURED', message: 'GitHub webhook secret is not configured' },
            { status: 503 },
          ),
        );
      }
      let rawText: string;
      try {
        rawText = await readBoundedRequestText(req, MAX_RPC_BODY_BYTES);
      } catch (err) {
        if (err instanceof BodyTooLargeError) {
          return withCors(
            Response.json({ ok: false, code: 'PAYLOAD_TOO_LARGE', message: 'Webhook body exceeds limit' }, { status: 413 }),
          );
        }
        return withCors(Response.json({ ok: false, code: 'INVALID_BODY', message: 'Failed to read webhook body' }, { status: 400 }));
      }
      if (live.daemonStopped || sink.isClosed()) {
        return withCors(new Response('Service Unavailable', { status: 503 }));
      }
      if (Buffer.byteLength(rawText, 'utf8') > MAX_RPC_BODY_BYTES) {
        return withCors(
          Response.json({ ok: false, code: 'PAYLOAD_TOO_LARGE', message: 'Webhook body exceeds limit' }, { status: 413 }),
        );
      }
      let event;
      try {
        event = parseGitHubWebhookEvent(req.headers, rawText, { secret: webhookSecret });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const isSigErr = /signature/i.test(msg);
        return withCors(
          Response.json(
            { ok: false, code: isSigErr ? 'INVALID_SIGNATURE' : 'INVALID_WEBHOOK', message: msg },
            { status: isSigErr ? 401 : 400 },
          ),
        );
      }
      if (!githubWebhookDeduplicator.record(event.deliveryId)) {
        return withCors(
          Response.json({ ok: true, duplicate: true, event: event.event, deliveryId: event.deliveryId }, { status: 200 }),
        );
      }
      let matchedCount = 0;
      let newlyFailingCount = 0;
      let quarantinedExcerpt = false;
      const repo = event.repository;
      if (
        live.ciWatchService
        && repo
        && (event.event === 'check_run' || event.event === 'check_suite' || event.event === 'workflow_run' || event.event === 'status')
      ) {
        const payload = event.payload;
        let ref: string | undefined;
        let prNumber: number | undefined = event.number;
        let suiteId: number | undefined;
        let endedAt: string | undefined;
        const checks: CiCheckRun[] = [];
        const commitOf = (from: Record<string, unknown>): string | undefined => {
          const sha = from['head_sha'] ?? from['sha'];
          return typeof sha === 'string' && sha ? sha : undefined;
        };
        if (event.event === 'check_run' && payload['check_run'] && typeof payload['check_run'] === 'object') {
          const cr = payload['check_run'] as Record<string, unknown>;
          const cs = cr['check_suite'] && typeof cr['check_suite'] === 'object'
            ? (cr['check_suite'] as Record<string, unknown>)
            : undefined;
          ref = (typeof cs?.['head_branch'] === 'string' && cs['head_branch'])
            || (typeof cr['head_sha'] === 'string' && cr['head_sha'])
            || undefined;
          const app = cr['app'] && typeof cr['app'] === 'object' ? (cr['app'] as Record<string, unknown>) : undefined;
          if (app?.['slug'] === GITHUB_ACTIONS_APP && typeof cs?.['id'] === 'number') suiteId = cs['id'];
          if (typeof cr['completed_at'] === 'string') endedAt = cr['completed_at'];
          const prs = Array.isArray(cr['pull_requests']) ? cr['pull_requests'] : [];
          const firstPr = prs[0] && typeof prs[0] === 'object' ? (prs[0] as Record<string, unknown>) : undefined;
          if (prNumber === undefined && typeof firstPr?.['number'] === 'number') {
            prNumber = firstPr['number'];
          }
          const outObj = cr['output'] && typeof cr['output'] === 'object'
            ? (cr['output'] as Record<string, unknown>)
            : undefined;
          const rawExcerpt = typeof outObj?.['summary'] === 'string'
            ? outObj['summary']
            : typeof outObj?.['text'] === 'string'
              ? outObj['text']
              : undefined;
          let screenedExcerpt: string | undefined;
          if (rawExcerpt) {
            const screened = await screenUntrustedContent(`github-webhook:${repo.fullName}`, rawExcerpt);
            if (screened.held) {
              quarantinedExcerpt = true;
              screenedExcerpt = undefined;
            } else {
              screenedExcerpt = screened.text;
            }
          }
          const rawCheckName = typeof cr['name'] === 'string' && cr['name'].trim() ? cr['name'].trim() : 'check_run';
          const screenedName = await screenUntrustedContent(`github-webhook-name:${repo.fullName}`, rawCheckName);
          if (screenedName.held) {
            quarantinedExcerpt = true;
          }
          checks.push({
            name: screenedName.held ? 'check_run' : screenedName.text,
            status: typeof cr['status'] === 'string' ? cr['status'] : 'completed',
            conclusion: typeof cr['conclusion'] === 'string' ? cr['conclusion'] : null,
            run: runOfCheckRun({
              name: rawCheckName,
              id: typeof cr['id'] === 'number' ? cr['id'] : undefined,
              details_url: typeof cr['details_url'] === 'string' ? cr['details_url'] : undefined,
              app: { slug: typeof app?.['slug'] === 'string' ? app['slug'] : undefined },
            }),
            commit: commitOf(cr),
            ...(typeof cr['details_url'] === 'string' ? { detailsUrl: cr['details_url'] } : {}),
            ...(screenedExcerpt ? { jobLogExcerpt: screenedExcerpt } : {}),
          });
        } else if (event.event === 'workflow_run' && payload['workflow_run'] && typeof payload['workflow_run'] === 'object') {
          const wr = payload['workflow_run'] as Record<string, unknown>;
          ref = (typeof wr['head_branch'] === 'string' && wr['head_branch'])
            || (typeof wr['head_sha'] === 'string' && wr['head_sha'])
            || undefined;
          const rawWorkflowName = typeof wr['name'] === 'string' && wr['name'].trim() ? wr['name'].trim() : 'workflow_run';
          const screenedWfName = await screenUntrustedContent(`github-webhook-name:${repo.fullName}`, rawWorkflowName);
          if (screenedWfName.held) {
            quarantinedExcerpt = true;
          }
          checks.push({
            name: screenedWfName.held ? 'workflow_run' : screenedWfName.text,
            status: typeof wr['status'] === 'string' ? wr['status'] : 'completed',
            conclusion: typeof wr['conclusion'] === 'string' ? wr['conclusion'] : null,
            ...(typeof wr['id'] === 'number' ? { run: runOfWorkflow(wr['id'], typeof wr['run_attempt'] === 'number' ? wr['run_attempt'] : undefined) } : {}),
            commit: commitOf(wr),
            ...(typeof wr['html_url'] === 'string' ? { detailsUrl: wr['html_url'] } : {}),
          });
        } else if (event.event === 'check_suite' && payload['check_suite'] && typeof payload['check_suite'] === 'object') {
          const cs = payload['check_suite'] as Record<string, unknown>;
          ref = (typeof cs['head_branch'] === 'string' && cs['head_branch'])
            || (typeof cs['head_sha'] === 'string' && cs['head_sha'])
            || undefined;
          const app = cs['app'] && typeof cs['app'] === 'object' ? (cs['app'] as Record<string, unknown>) : undefined;
          const appName = typeof app?.['name'] === 'string' && app['name'].trim() ? app['name'].trim() : 'check_suite';
          const screenedApp = await screenUntrustedContent(`github-webhook-name:${repo.fullName}`, appName);
          if (screenedApp.held) {
            quarantinedExcerpt = true;
          }
          checks.push({
            name: screenedApp.held ? 'check_suite' : screenedApp.text,
            status: typeof cs['status'] === 'string' ? cs['status'] : 'completed',
            conclusion: typeof cs['conclusion'] === 'string' ? cs['conclusion'] : null,
            commit: commitOf(cs),
          });
          // Which run a suite is of only GitHub Actions knows; another app also tells of its checks one by one.
          if (app?.['slug'] === GITHUB_ACTIONS_APP && typeof cs['id'] === 'number') suiteId = cs['id'];
        } else if (event.event === 'status') {
          const branches = Array.isArray(payload['branches']) ? payload['branches'] : [];
          const firstBranch = branches[0] && typeof branches[0] === 'object' ? (branches[0] as Record<string, unknown>) : undefined;
          ref = (typeof firstBranch?.['name'] === 'string' && firstBranch['name'])
            || (typeof payload['sha'] === 'string' && payload['sha'])
            || undefined;
          const state = typeof payload['state'] === 'string' ? payload['state'] : 'pending';
          const rawStatusCtx = typeof payload['context'] === 'string' && payload['context'].trim() ? payload['context'].trim() : 'status';
          const screenedStatusCtx = await screenUntrustedContent(`github-webhook-name:${repo.fullName}`, rawStatusCtx);
          if (screenedStatusCtx.held) {
            quarantinedExcerpt = true;
          }
          checks.push({
            name: screenedStatusCtx.held ? 'status' : screenedStatusCtx.text,
            status: state === 'pending' ? 'in_progress' : 'completed',
            conclusion: state === 'pending' ? null : state === 'success' ? 'success' : 'failure',
            run: runOfCommitStatus({
              context: rawStatusCtx,
              id: typeof payload['id'] === 'number' ? payload['id'] : undefined,
              target_url: typeof payload['target_url'] === 'string' ? payload['target_url'] : undefined,
            }),
            commit: commitOf(payload),
            ...(typeof payload['target_url'] === 'string' ? { detailsUrl: payload['target_url'] } : {}),
          });
        }
        if (ref && checks.length > 0) {
          const suiteIsOver = event.event === 'check_suite' && checks.every((c) => c.status === 'completed');
          const ciEvent = await live.ciWatchService.weighFailures({
            forge: 'github',
            owner: repo.owner,
            repo: repo.name,
            ref,
            commit: checks[0]?.commit,
            ...(prNumber !== undefined ? { prNumber } : {}),
            checks,
          }, { suiteId, endedAt });
          const ingested = live.ciWatchService.ingestWebhookCheckEvent(ciEvent);
          matchedCount = ingested.matched.length;
          newlyFailingCount = ingested.newlyFailing.length;
          // Fail closed: never launch an autonomous model repair turn with a held/quarantined webhook excerpt
          if (!quarantinedExcerpt) {
            for (const failingTarget of ingested.newlyFailing) {
              handleCiFailure(failingTarget, ingested.checks);
            }
          }
          if (suiteIsOver) {
            void live.ciWatchService.checkAfterWebhook(ingested.matched, ingested.checks, (target, all, newlyFailing) => {
              if (newlyFailing && !live.daemonStopped) handleCiFailure(target, all);
            });
          }
        }
      }
      return withCors(
        Response.json(
          {
            ok: true,
            event: event.event,
            deliveryId: event.deliveryId,
            matchedWatches: matchedCount,
            newlyFailing: newlyFailingCount,
            ...(quarantinedExcerpt ? { quarantined: true } : {}),
          },
          { status: 200 },
        ),
      );
    })();
  };

  const handleModuleHttpRoute: WebhookRouteHandlers['handleModuleHttpRoute'] = (
    req,
    httpCtx,
    helpers,
    matchedModuleRoute,
  ) => {
    const {
      url,
      allowedCorsOrigin,
      withCors,
      resolveClientIp,
      isAllowedForRequest,
      classifyRequestTransport,
      evaluateHttpRouteStepUp,
    } = helpers;
    if (matchedModuleRoute.auth === 'public') {
      const rateCheck = publicModuleWebhookRateLimiter.consume(resolveClientIp(), clockNow());
      if (!rateCheck.allowed) {
        return withCors(
          Response.json(
            { ok: false, code: 'RATE_LIMITED', message: 'Too many public webhook requests; retry later' },
            {
              status: 429,
              headers: {
                'Retry-After': String(rateCheck.retryAfterSec),
                'cache-control': 'no-store',
                ...securityHeaders(),
              },
            },
          ),
        );
      }
    }
    return (async () => {
      let routePrincipal: AuthPrincipal | undefined;
      let routeTransport: RequestTransportKind = 'remote-unpaired';
      let routeIsRelayed = false;
      let routeAuthRes: ReturnType<typeof auth.resolveRequestAuth> = null;
      let needsAsyncRouteCf = false;
      if (matchedModuleRoute.auth !== 'public') {
        const syncRouteAuth = auth.resolveRequestAuth(req);
        needsAsyncRouteCf = !syncRouteAuth && !auth.hasExplicitBearerAuth(req.headers) && req.headers.has('cf-access-jwt-assertion');
        routeAuthRes = needsAsyncRouteCf ? await auth.resolveRequestAuthAsync(req) : syncRouteAuth;
        if (!routeAuthRes) return withCors(new Response('Unauthorized', { status: 401 }));
        if (!isAllowedForRequest(routeAuthRes.viaCookie, req.method === 'GET')) {
          return withCors(new Response('Forbidden Origin', { status: 403 }));
        }
        const badRelayCode = auth.rejectInvalidPresentedRelayCode(req.headers);
        if (badRelayCode) return withCors(badRelayCode);
        if (matchedModuleRoute.auth === 'owner' && routeAuthRes.principal.kind !== 'owner') {
          return withCors(
            Response.json(
              { ok: false, code: 'FORBIDDEN', message: `Route ${matchedModuleRoute.method} ${matchedModuleRoute.path} requires owner authentication` },
              { status: 403 },
            ),
          );
        }
        if (isSessionScopedPrincipal(routeAuthRes.principal)) {
          return withCors(
            Response.json(
              {
                ok: false,
                code: 'FORBIDDEN',
                message: `Forbidden: continuation token scoped to session "${routeAuthRes.principal.sessionId}" cannot access module HTTP route ${matchedModuleRoute.method} ${matchedModuleRoute.path}`,
              },
              { status: 403 },
            ),
          );
        }
        if (isPeerPrincipal(routeAuthRes.principal)) {
          return withCors(
            Response.json(
              {
                ok: false,
                code: 'FORBIDDEN',
                message: `Forbidden: peer link "${routeAuthRes.principal.kind === 'device' ? routeAuthRes.principal.deviceId : 'peer'}" cannot access module HTTP route ${matchedModuleRoute.method} ${matchedModuleRoute.path}`,
              },
              { status: 403 },
            ),
          );
        }
        const scopeDenied = authorizeModuleHttpRouteDeviceScopes(routeAuthRes.principal, matchedModuleRoute);
        if (scopeDenied) {
          return withCors(
            Response.json(
              { ok: false, code: 'FORBIDDEN_SCOPE', message: scopeDenied },
              { status: 403 },
            ),
          );
        }
        routePrincipal = routeAuthRes.principal;
        routeTransport = classifyRequestTransport(routeAuthRes);
        routeIsRelayed = isRelayedHttpRequest(req.headers, routeTransport);
      }
      if (req.signal.aborted) {
        return withCors(new Response('Client Closed Request', { status: 499 }));
      }
      if (routeAuthRes && helpers.shouldRequireStepUp(routeIsRelayed) && isMutatingMethod(req.method) && relayStepUpVerifiedStorage.getStore() !== true) {
        const assertionHeader = req.headers.get(STEP_UP_ASSERTION_HEADER)
          ?? req.headers.get('x-goodvibes-step-up-assertion')
          ?? undefined;
        const stepUpBlock = await evaluateHttpRouteStepUp({
          principal: routeAuthRes.principal,
          bindingMethod: req.method.toUpperCase(),
          bindingPath: url.pathname,
          assertionHeader,
          validatedOrigin: allowedCorsOrigin,
          boundPort: httpCtx.boundPort,
          isRelayed: routeIsRelayed,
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
        const postStepUpAuth = needsAsyncRouteCf ? await auth.resolveRequestAuthAsync(req) : auth.resolveRequestAuth(req);
        if (!auth.isSameAuthContinuity(routeAuthRes, postStepUpAuth)) {
          return withCors(new Response('Unauthorized', { status: 401 }));
        }
        if (matchedModuleRoute.auth === 'owner' && postStepUpAuth.principal.kind !== 'owner') {
          return withCors(
            Response.json(
              { ok: false, code: 'FORBIDDEN', message: `Route ${matchedModuleRoute.method} ${matchedModuleRoute.path} requires owner authentication` },
              { status: 403 },
            ),
          );
        }
        if (isSessionScopedPrincipal(postStepUpAuth.principal)) {
          return withCors(
            Response.json(
              {
                ok: false,
                code: 'FORBIDDEN',
                message: `Forbidden: continuation token scoped to session "${postStepUpAuth.principal.sessionId}" cannot access module HTTP route ${matchedModuleRoute.method} ${matchedModuleRoute.path}`,
              },
              { status: 403 },
            ),
          );
        }
        if (isPeerPrincipal(postStepUpAuth.principal)) {
          return withCors(
            Response.json(
              {
                ok: false,
                code: 'FORBIDDEN',
                message: `Forbidden: peer link "${postStepUpAuth.principal.kind === 'device' ? postStepUpAuth.principal.deviceId : 'peer'}" cannot access module HTTP route ${matchedModuleRoute.method} ${matchedModuleRoute.path}`,
              },
              { status: 403 },
            ),
          );
        }
        const postStepUpScopeDenied = authorizeModuleHttpRouteDeviceScopes(postStepUpAuth.principal, matchedModuleRoute);
        if (postStepUpScopeDenied) {
          return withCors(
            Response.json(
              { ok: false, code: 'FORBIDDEN_SCOPE', message: postStepUpScopeDenied },
              { status: 403 },
            ),
          );
        }
        const postStepUpBadRelay = auth.rejectInvalidPresentedRelayCode(req.headers, { recordLastSeen: false });
        if (postStepUpBadRelay) return withCors(postStepUpBadRelay);
        routeAuthRes = postStepUpAuth;
        routePrincipal = postStepUpAuth.principal;
        routeTransport = classifyRequestTransport(postStepUpAuth);
        routeIsRelayed = isRelayedHttpRequest(req.headers, routeTransport);
      }
      const query: Record<string, string> = {};
      for (const [k, v] of url.searchParams.entries()) query[k] = v;
      const rawHeaders: Record<string, string> = {};
      req.headers.forEach((v, k) => { rawHeaders[k] = v; });
      const headersObj = sanitizeModuleHttpRouteHeaders(rawHeaders, {
        stripAuthorization: matchedModuleRoute.auth !== 'public',
      });
      let rawBody: string | undefined;
      let parsedBody: unknown;
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        const cl = Number.parseInt(req.headers.get('content-length') ?? '0', 10);
        if (Number.isFinite(cl) && cl > MAX_RPC_BODY_BYTES) {
          return withCors(Response.json({ ok: false, code: 'PAYLOAD_TOO_LARGE', message: 'Request body exceeds limit' }, { status: 413 }));
        }
        try {
          rawBody = await readBoundedRequestText(req, MAX_RPC_BODY_BYTES);
        } catch (err) {
          if (err instanceof BodyTooLargeError) {
            return withCors(Response.json({ ok: false, code: 'PAYLOAD_TOO_LARGE', message: 'Request body exceeds limit' }, { status: 413 }));
          }
          if (req.signal.aborted) {
            return withCors(new Response('Client Closed Request', { status: 499 }));
          }
          return withCors(
            Response.json(
              { ok: false, code: 'INVALID_BODY', message: 'Failed to read request body' },
              { status: 400, headers: securityHeaders() },
            ),
          );
        }
        if (req.signal.aborted) {
          return withCors(new Response('Client Closed Request', { status: 499 }));
        }
        if (live.daemonStopped || sink.isClosed()) {
          return withCors(new Response('Service Unavailable', { status: 503 }));
        }
        if (routeAuthRes) {
          const postBodyAuth = needsAsyncRouteCf ? await auth.resolveRequestAuthAsync(req) : auth.resolveRequestAuth(req);
          if (!auth.isSameAuthContinuity(routeAuthRes, postBodyAuth)) {
            return withCors(new Response('Unauthorized', { status: 401 }));
          }
          if (matchedModuleRoute.auth === 'owner' && postBodyAuth.principal.kind !== 'owner') {
            return withCors(
              Response.json(
                { ok: false, code: 'FORBIDDEN', message: `Route ${matchedModuleRoute.method} ${matchedModuleRoute.path} requires owner authentication` },
                { status: 403 },
              ),
            );
          }
          if (isSessionScopedPrincipal(postBodyAuth.principal)) {
            return withCors(
              Response.json(
                {
                  ok: false,
                  code: 'FORBIDDEN',
                  message: `Forbidden: continuation token scoped to session "${postBodyAuth.principal.sessionId}" cannot access module HTTP route ${matchedModuleRoute.method} ${matchedModuleRoute.path}`,
                },
                { status: 403 },
              ),
            );
          }
          if (isPeerPrincipal(postBodyAuth.principal)) {
            return withCors(
              Response.json(
                {
                  ok: false,
                  code: 'FORBIDDEN',
                  message: `Forbidden: peer link "${postBodyAuth.principal.kind === 'device' ? postBodyAuth.principal.deviceId : 'peer'}" cannot access module HTTP route ${matchedModuleRoute.method} ${matchedModuleRoute.path}`,
                },
                { status: 403 },
              ),
            );
          }
          const postBodyScopeDenied = authorizeModuleHttpRouteDeviceScopes(postBodyAuth.principal, matchedModuleRoute);
          if (postBodyScopeDenied) {
            return withCors(
              Response.json(
                { ok: false, code: 'FORBIDDEN_SCOPE', message: postBodyScopeDenied },
                { status: 403 },
              ),
            );
          }
          const postBodyBadRelay = auth.rejectInvalidPresentedRelayCode(req.headers, { recordLastSeen: false });
          if (postBodyBadRelay) return withCors(postBodyBadRelay);
          routeAuthRes = postBodyAuth;
          routePrincipal = postBodyAuth.principal;
          routeTransport = classifyRequestTransport(postBodyAuth);
          routeIsRelayed = isRelayedHttpRequest(req.headers, routeTransport);
        }
        if (Buffer.byteLength(rawBody, 'utf8') > MAX_RPC_BODY_BYTES) {
          return withCors(Response.json({ ok: false, code: 'PAYLOAD_TOO_LARGE', message: 'Request body exceeds limit' }, { status: 413 }));
        }
        const ct = (req.headers.get('content-type') ?? '').toLowerCase();
        if (ct.includes('application/json') && rawBody.trim().length > 0) {
          try {
            parsedBody = JSON.parse(rawBody);
          } catch {
            return withCors(Response.json({ ok: false, code: 'INVALID_JSON', message: 'Malformed JSON body' }, { status: 400 }));
          }
        } else {
          parsedBody = rawBody;
        }
      }
      const modReq: ModuleHttpRequest = {
        method: matchedModuleRoute.method,
        path: url.pathname,
        query,
        params: matchedModuleRoute.params,
        headers: headersObj,
        ...(rawBody !== undefined ? { rawBody, body: parsedBody } : {}),
        ...(routePrincipal
          ? { principal: toPrincipalKey(routePrincipal) }
          : {}),
      };
      const execRoute = async () => matchedModuleRoute.handler(modReq);
      let modRes: Awaited<ReturnType<typeof execRoute>>;
      try {
        modRes = routePrincipal
          ? await requestPrincipalStorage.run(routePrincipal, () =>
              requestTransportStorage.run(routeTransport, () =>
                requestRpcTransportStorage.run('http', () =>
                  requestRelayedStorage.run(routeIsRelayed, () =>
                    requestOriginStorage.run(allowedCorsOrigin, execRoute),
                  ),
                ),
              ),
            )
          : await execRoute();
      } catch (err) {
        return withCors(
          Response.json(
            {
              ok: false,
              code: 'MODULE_ROUTE_ERROR',
              message: err instanceof Error ? err.message : 'Module HTTP route handler failed',
            },
            { status: 500, headers: securityHeaders() },
          ),
        );
      }
      const respHeaders = new Headers({ ...securityHeaders(), ...(modRes.headers ?? {}) });
      if (modRes.body === undefined || modRes.body === null) {
        return withCors(new Response(null, { status: modRes.status, headers: respHeaders }));
      }
      if (typeof modRes.body === 'string') {
        if (!respHeaders.has('content-type')) respHeaders.set('content-type', 'text/plain; charset=utf-8');
        return withCors(new Response(modRes.body, { status: modRes.status, headers: respHeaders }));
      }
      if (!respHeaders.has('content-type')) respHeaders.set('content-type', 'application/json; charset=utf-8');
      return withCors(new Response(JSON.stringify(modRes.body), { status: modRes.status, headers: respHeaders }));
    })();
  };

  const handlePluginChannelWebhook: WebhookRouteHandlers['handlePluginChannelWebhook'] = (req, helpers) => {
    const { url, withCors, resolveClientIp } = helpers;
    if (!url.pathname.startsWith(PLUGIN_CHANNEL_WEBHOOK_PREFIX)) {
      return null;
    }
    const rateCheck = pluginChannelWebhookRateLimiter.consume(resolveClientIp(), clockNow());
    if (!rateCheck.allowed) {
      return withCors(
        Response.json(
          { ok: false, code: 'RATE_LIMITED', message: 'Too many plugin channel webhook requests; retry later' },
          {
            status: 429,
            headers: {
              'Retry-After': String(rateCheck.retryAfterSec),
              'cache-control': 'no-store',
              ...securityHeaders(),
            },
          },
        ),
      );
    }
    if (req.method !== 'POST' && req.method !== 'GET' && req.method !== 'PUT') return null;
    const known = pluginHost.findChannelByWebhookPath(url.pathname);
    if (!known && !pluginHost.isLoading(['register.channel'])) return null;
    return (async () => {
      if (!known) await pluginHost.whenLoaded(['register.channel'], req.signal);
      const matchedPluginChannel = known ?? pluginHost.findChannelByWebhookPath(url.pathname);
      if (req.signal.aborted) {
        return withCors(new Response('Client Closed Request', { status: 499 }));
      }
      if (!matchedPluginChannel) {
        return withCors(Response.json({ ok: false, code: 'NOT_FOUND', message: `Unknown API route: ${url.pathname}` }, { status: 404 }));
      }
      if (live.daemonStopped || sink.isClosed()) {
        return withCors(new Response('Service Unavailable', { status: 503 }));
      }
      const rawHeaders: Record<string, string> = {};
      req.headers.forEach((v, k) => { rawHeaders[k] = v; });
      const headersObj = sanitizePluginChannelWebhookHeaders(rawHeaders);
      let rawBody = '';
      if (req.method !== 'GET') {
        const cl = Number.parseInt(req.headers.get('content-length') ?? '0', 10);
        if (Number.isFinite(cl) && cl > MAX_RPC_BODY_BYTES) {
          return withCors(Response.json({ ok: false, code: 'PAYLOAD_TOO_LARGE', message: 'Webhook body exceeds limit' }, { status: 413 }));
        }
        try {
          rawBody = await readBoundedRequestText(req, MAX_RPC_BODY_BYTES);
        } catch (err) {
          if (err instanceof BodyTooLargeError) {
            return withCors(Response.json({ ok: false, code: 'PAYLOAD_TOO_LARGE', message: 'Webhook body exceeds limit' }, { status: 413 }));
          }
          return withCors(Response.json({ ok: false, code: 'INVALID_BODY', message: 'Failed to read webhook body' }, { status: 400 }));
        }
        if (Buffer.byteLength(rawBody, 'utf8') > MAX_RPC_BODY_BYTES) {
          return withCors(Response.json({ ok: false, code: 'PAYLOAD_TOO_LARGE', message: 'Webhook body exceeds limit' }, { status: 413 }));
        }
      }
      try {
        const invoked = await pluginHost.invokeChannelWebhook(matchedPluginChannel.webhookPath, rawBody, headersObj);
        const inboundItems = extractPluginChannelInboundMessages(invoked.result, invoked.surface);
        let routedInbound = 0;
        for (const msg of inboundItems) {
          const isRouted = await daemon.handleChannelInbound({
            channelId: `plugin:${invoked.pluginId}:${invoked.id}`,
            sender: msg.sender,
            content: msg.content,
            ...(msg.sessionId ? { sessionId: msg.sessionId } : {}),
          });
          if (isRouted) routedInbound += 1;
        }
        return withCors(
          Response.json(
            {
              ok: true,
              pluginId: invoked.pluginId,
              channelId: invoked.id,
              surface: invoked.surface,
              routedInbound,
              result: invoked.result,
            },
            { status: 200, headers: securityHeaders() },
          ),
        );
      } catch (err) {
        return withCors(
          Response.json(
            { ok: false, code: 'PLUGIN_CHANNEL_ERROR', message: err instanceof Error ? err.message : String(err) },
            { status: 500, headers: securityHeaders() },
          ),
        );
      }
    })();
  };

  return {
    handleGithubWebhook,
    handleModuleHttpRoute,
    handlePluginChannelWebhook,
  };
}
