import type { AddressRateLimiter } from '@goodvibes/engine/daemon-api';
import type { GitHubReplyOperation } from '../../adapters/github/index.js';
import { handleGitHubAutomationWebhook } from '../../adapters/index.js';
import { emitCompanionPairRequested, emitCompanionPairVerified } from '../../runtime/emitters/security.js';
import {
  buildIdentityMarkerCookie,
  buildOperatorSessionCookie,
  extractOperatorAuthToken,
  readIdentityMarker,
} from '../../security/http-auth.js';
import type { AuthFailureAudit } from '../auth-failure-audit.js';
import { clientAddressOf, isLocalOrigin, resolveClientAddress } from '../client-address.js';
import type { JsonRecord } from '../helpers.js';
import type { RequestPrincipal } from '../http-policy.js';
import { daemonOperationLog } from '../operations-log.js';
import { handleOperatorLogin, handleOperatorLogout } from '../operator-login.js';
import { expectProgramNonce, PROGRAM_NONCE_PATH } from '../program-socket.js';
import { isSurfaceIngressEnabled } from '../surface-policy.js';
import { webAppLink } from '../web-app-link.js';
import { ownBrowserOrigins, refuseCookieWriteFromOtherOrigin } from './browser-origin.js';
import { handleBrowserNodeSession, handleBrowserSession } from './browser-session.js';
import { authenticationRequiredResponse, jsonErrorResponse } from './error-response.js';
import {
  handleRemotePairRequest,
  handleRemotePairVerify,
  handleRemotePeerHeartbeat,
  handleRemotePeerWorkComplete,
  handleRemotePeerWorkPull,
  matchPeerRoute,
} from './remote-routes.js';
import { authenticationRequired } from './request-router.js';
import type { DaemonHttpRouterContext } from './router-types.js';

/** Unauthenticated pair requests one client address may make in a minute; a person asks once and waits for approval. */
export const PAIR_REQUESTS_PER_MINUTE = 10;

/** The id (never the secret value) of the token a successful pair verification issued. */
async function pairedTokenId(response: Response): Promise<string> {
  try {
    const body: unknown = await response.clone().json();
    const token = typeof body === 'object' && body !== null ? (body as { token?: { id?: unknown } }).token : undefined;
    return typeof token?.id === 'string' ? token.id : 'unknown';
  } catch {
    return 'unknown';
  }
}

export interface RouterPreAuthDeps {
  readonly context: DaemonHttpRouterContext;
  readonly authFailures: AuthFailureAudit;
  readonly signInLimiter: AddressRateLimiter;
  readonly pairRequestLimiter: AddressRateLimiter;
  readonly principalOf: (req: Request) => RequestPrincipal | null;
  readonly parseJsonBody: (req: Request) => Promise<JsonRecord | Response>;
  readonly dispatchRequest: (req: Request) => Promise<Response | null>;
}

/** The address the listener resolved for this request; a request handed in without one is resolved from settings alone. */
export function clientIpOfRequest(context: DaemonHttpRouterContext, req: Request): string {
  return clientAddressOf(req) ?? resolveClientAddress(req, undefined, { trustProxy: Boolean(context.configManager.get('controlPlane.trustProxy')) });
}

function securityContext(req: Request, kind: string) {
  return { sessionId: 'system', traceId: `${kind}:${req.headers.get('x-request-id') ?? crypto.randomUUID()}`, source: 'control-plane-router' } as const;
}

/** Whether a delivery to this path is saved and held through a self-update's restart instead of refused. */
export function holdsInboundDelivery(context: DaemonHttpRouterContext, pathname: string, method: string): boolean {
  // The GitHub delivery is the route that serves it (POST /webhook/github), as the dispatcher matches it.
  return (pathname === '/webhook/github' && method === 'POST') || context.channelPlugins.getByPath(pathname) !== null;
}

export function handleRouterLogin(deps: Pick<RouterPreAuthDeps, 'context' | 'signInLimiter'>, req: Request): Promise<Response> {
  return handleOperatorLogin(req, clientIpOfRequest(deps.context, req), {
    userAuth: deps.context.userAuth,
    limiter: deps.signInLimiter,
    runtimeBus: deps.context.runtimeBus,
    source: 'control-plane-router',
    trustProxy: Boolean(deps.context.configManager.get('controlPlane.trustProxy')),
  });
}

const MCP_SERVER_PATHS: ReadonlySet<string> = new Set([
  '/mcp',
  '/api/mcp',
  '/mcp/sse',
  '/api/mcp/sse',
  '/mcp/messages',
  '/api/mcp/messages',
]);

function isMcpServerPathname(req: Request): boolean {
  try {
    return MCP_SERVER_PATHS.has(new URL(req.url).pathname);
  } catch {
    return false;
  }
}

/** The 401 for a request without a valid credential; a refused credential the daemon knows is told why. */
export function refuseUnauthenticatedRequest(deps: Pick<RouterPreAuthDeps, 'context' | 'authFailures'>, req: Request): Response {
  const mcpAuthHeaders = isMcpServerPathname(req) ? { 'WWW-Authenticate': 'Bearer' } : undefined;
  // Only a presented credential that was refused is a failed sign-in; a
  // request with none is a probe (a starting host's identity challenge is one).
  const presented = deps.context.extractAuthToken(req);
  if (presented) deps.authFailures.record(clientIpOfRequest(deps.context, req), 'control-plane-router');
  // A device token the pairing store knows but refuses (over its rotation age,
  // or an offer that expired unused) is told why and what to do.
  const known = presented ? deps.context.describeCredentialRefusal?.(presented) ?? null : null;
  if (known) {
    return jsonErrorResponse(
      { error: known.reason, code: known.code, state: known.state, next: known.next },
      { status: 401, ...(mcpAuthHeaders ? { headers: mcpAuthHeaders } : {}) },
    );
  }
  return mcpAuthHeaders
    ? authenticationRequiredResponse(undefined, { headers: mcpAuthHeaders })
    : authenticationRequired();
}

/**
 * A sign-in session is extended while it is used, but the browser drops its cookie at the
 * end it was given at sign-in. When the session arrived as that cookie, the auth status read
 * gives the cookie the session's current end, so a session in use stays signed in.
 */
function renewSessionCookie(context: DaemonHttpRouterContext, req: Request, response: Response): Response {
  if (!response.ok || req.headers.get('authorization')?.trim()) return response;
  const token = extractOperatorAuthToken(req);
  const principal = token ? context.authenticateRequest(req)?.principal : undefined;
  if (!principal || principal.credentialKind !== 'user-session' || principal.expiresAt === undefined) return response;
  const cookie = { req, expiresAt: principal.expiresAt, trustProxy: Boolean(context.configManager.get('controlPlane.trustProxy')) };
  response.headers.append('Set-Cookie', buildOperatorSessionCookie(token, cookie));
  // The identity marker keeps its generation and moves its end with the credential's.
  const marker = readIdentityMarker(req);
  if (marker) response.headers.append('Set-Cookie', buildIdentityMarkerCookie(marker, cookie));
  return response;
}

async function handleGitHubWebhook(context: DaemonHttpRouterContext, req: Request): Promise<Response> {
  return handleGitHubAutomationWebhook(req, {
    serviceRegistry: context.serviceRegistry,
    githubWebhookSecret: context.githubWebhookSecret,
    trySpawnAgent: (input, logLabel, sessionId) => context.trySpawnAgent(input, logLabel, sessionId),
    // The integration posts the finished answer with its own token, so the
    // agent is not asked to post a comment it has no credential for.
    awaitAgent: async (agentId) => {
      await context.agentManager.join(agentId);
      return context.agentManager.getStatus(agentId);
    },
    // The owed answer is accepted in the daemon's operation log before GitHub is answered.
    operations: daemonOperationLog<GitHubReplyOperation>(context.configManager),
  });
}

/**
 * Dispatches routes that are exempt from the auth gate: login, remote-peer
 * handshake, webhooks, and the control-plane web UI.
 */
export async function dispatchPreAuthRoutes(deps: RouterPreAuthDeps, req: Request): Promise<Response | null> {
  const { context } = deps;
  const url = new URL(req.url);

  if (url.pathname === '/login' && req.method === 'POST') {
    return handleRouterLogin(deps, req);
  }
  // A program of this machine names a secret of its own here, just before it connects to the program socket, so the
  // daemon can prove over the socket that it is the daemon behind this listener (program-socket.ts `expected`). From
  // this machine only (as the listener established it), with the operator token of this machine (the token the
  // program sends over the socket next), and never from a browser page: any page in a browser on this machine can post
  // to a loopback address (a plain POST needs no preflight, and the listener reads it as local), and its request
  // carries an Origin header. Anyone else could otherwise fill the table and keep the owner's programs from registering.
  if (url.pathname === PROGRAM_NONCE_PATH && req.method === 'POST') {
    if (!isLocalOrigin(req) || req.headers.has('origin') || deps.principalOf(req)?.credentialKind !== 'local') {
      return jsonErrorResponse({ error: 'Only a program on the daemon\'s own machine, holding its operator token, names its secret here.', code: 'FORBIDDEN' }, { status: 403 });
    }
    const body = await deps.parseJsonBody(req);
    if (body instanceof Response) return body;
    return expectProgramNonce(body.nonce) ? new Response(null, { status: 204 }) : jsonErrorResponse({ error: 'nonce must be 64 hex characters', code: 'INVALID_ARGUMENT' }, { status: 400 });
  }
  // A session may end itself even when it no longer passes the gate's other checks.
  if (url.pathname === '/logout' && req.method === 'POST') {
    return handleOperatorLogout(req, {
      userAuth: context.userAuth,
      source: 'control-plane-router',
      trustProxy: Boolean(context.configManager.get('controlPlane.trustProxy')),
      allowedBrowserOrigins: () => ownBrowserOrigins(context.configManager, context.listenerBinding),
    });
  }
  // The web UI's direct-route sign-in: the credential goes into an HttpOnly cookie, never back to the page.
  if (url.pathname === '/api/browser-session' && req.method === 'POST') {
    return handleBrowserSession(req, {
      authenticate: (request) => context.authenticateRequest(request),
      passwordSignIn: (signIn, original) => handleOperatorLogin(signIn, clientIpOfRequest(context, original), {
        userAuth: context.userAuth,
        limiter: deps.signInLimiter,
        runtimeBus: context.runtimeBus,
        source: 'control-plane-router',
        trustProxy: Boolean(context.configManager.get('controlPlane.trustProxy')),
      }),
      describeCredentialRefusal: context.describeCredentialRefusal,
      recordRefused: (request) => deps.authFailures.record(clientIpOfRequest(context, request), 'control-plane-router'),
      allowedBrowserOrigins: () => ownBrowserOrigins(context.configManager, context.listenerBinding),
      trustProxy: Boolean(context.configManager.get('controlPlane.trustProxy')),
    });
  }

  // The web UI's phone node: its peer token goes into an HttpOnly cookie of its own, scoped to the peer routes.
  if ((url.pathname === '/api/browser-session/node' || url.pathname === '/api/browser-session/node/end') && req.method === 'POST') {
    return handleBrowserNodeSession(req, {
      requireRemotePeer: (request) => context.requireRemotePeer(request),
      allowedBrowserOrigins: () => ownBrowserOrigins(context.configManager, context.listenerBinding),
      trustProxy: Boolean(context.configManager.get('controlPlane.trustProxy')),
    });
  }
  // The peer endpoints, matched by the method and path the published peer contract states.
  const peerRoute = matchPeerRoute(req.method, url.pathname);
  if (peerRoute?.id === 'pair.request') {
    const clientIp = clientIpOfRequest(context, req);
    if (!deps.pairRequestLimiter.allow(clientIp)) {
      const refused = jsonErrorResponse({
        error: 'Too many requests', code: 'RATE_LIMITED', state: 'this address used its pair requests for the minute',
        next: ['Wait a minute, then ask to pair again'],
      }, { status: 429 });
      refused.headers.set('Retry-After', '60');
      return refused;
    }
    const response = await handleRemotePairRequest({
      parseJsonBody: (request) => deps.parseJsonBody(request),
      distributedRuntime: context.distributedRuntime,
      // Kept with the request: Waiting to pair says where it was asked from.
      remoteAddress: clientIp,
    }, req);
    if (response.ok) emitCompanionPairRequested(context.runtimeBus, securityContext(req, 'pair-request'), { clientIp });
    return response;
  }
  if (peerRoute?.id === 'pair.verify') {
    const response = await handleRemotePairVerify({
      parseJsonBody: (request) => deps.parseJsonBody(request),
      distributedRuntime: context.distributedRuntime,
    }, req);
    if (response.ok) {
      const tokenId = await pairedTokenId(response);
      emitCompanionPairVerified(context.runtimeBus, securityContext(req, 'pair-verify'), { tokenId, clientIp: clientIpOfRequest(context, req) });
    }
    return response;
  }
  if (peerRoute?.id === 'peer.heartbeat') {
    return handleRemotePeerHeartbeat({
      parseJsonBody: (request) => deps.parseJsonBody(request),
      requireRemotePeer: (request, scope) => context.requireRemotePeer(request, scope),
      distributedRuntime: context.distributedRuntime,
    }, req);
  }
  if (peerRoute?.id === 'work.pull') {
    return handleRemotePeerWorkPull({
      parseJsonBody: (request) => deps.parseJsonBody(request),
      requireRemotePeer: (request, scope) => context.requireRemotePeer(request, scope),
      distributedRuntime: context.distributedRuntime,
    }, req);
  }
  if (peerRoute?.id === 'work.complete' && peerRoute.params.workId) {
    return handleRemotePeerWorkComplete({
      parseJsonBody: (request) => deps.parseJsonBody(request),
      requireRemotePeer: (request, scope) => context.requireRemotePeer(request, scope),
      distributedRuntime: context.distributedRuntime,
    }, peerRoute.params.workId, req);
  }

  if (url.pathname === '/webhook/github' && req.method === 'POST') {
    return handleGitHubWebhook(context, req);
  }
  if (url.pathname.startsWith('/webhook/')) {
    const inboundPlugin = context.channelPlugins.getByPath(url.pathname);
    if (inboundPlugin && !isSurfaceIngressEnabled(context.configManager, inboundPlugin.surface)) {
      // Refused before any adapter reads the body or authorizes the sender.
      return Response.json({
        error: `The ${inboundPlugin.surface} surface is turned off`,
        code: 'SURFACE_DISABLED',
        guidance: `Set surfaces.${inboundPlugin.surface}.enabled to true to accept messages from it again.`,
      }, { status: 503 });
    }
    const pluginResponse = await context.channelPlugins.handleInbound(url.pathname, req);
    if (pluginResponse) return pluginResponse;
  }

  if (url.pathname === '/api/control-plane/web' && req.method === 'GET') {
    // Links sent before approvals opened the web app still land there, on the approval or session they name.
    const target = webAppLink(context.configManager, {
      approvalId: url.searchParams.get('approval') ?? undefined,
      sessionId: url.searchParams.get('session') ?? undefined,
    }, { reachableOffHost: false });
    if (target) return new Response(null, { status: 302, headers: { Location: target } });
    // No web app is served anywhere this daemon knows of: the control plane's
    // built-in page is the operator page this daemon has.
    return context.controlPlaneGateway.renderWebUi();
  }
  if (url.pathname === '/api/control-plane/auth' && req.method === 'GET') {
    const hasBearer = /^Bearer\s+\S+/i.test(req.headers.get('authorization') ?? '');
    if (!hasBearer && extractOperatorAuthToken(req)) {
      const refused = refuseCookieWriteFromOtherOrigin(req, () => ownBrowserOrigins(context.configManager, context.listenerBinding));
      if (refused) return refused;
    }
    const apiResponse = await deps.dispatchRequest(req);
    if (apiResponse) return renewSessionCookie(context, req, apiResponse);
  }

  return null;
}
