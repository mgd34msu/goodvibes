import { hostname } from 'node:os';
import {
  CALL_CLIENT_HOST_HEADER,
  CALL_CLIENT_PID_HEADER,
  CALL_CLIENT_PROGRAM_HEADER,
  CALL_CLIENT_STARTED_AT_HEADER,
  readClientOriginHeaders,
  type RawClientOriginHeaders,
} from '@goodvibes/engine/daemon-api';
import { intersectScopes } from '@goodvibes/engine/daemon-api/route-helpers';
import { WebSocketOutbox } from './websocket-outbox.js';
import { WebSocketMessageAssembler } from '@goodvibes/engine/transport-core';
import { isPrincipalCurrent } from './request-context.js';
import type { RuntimeEventDomain } from '../runtime/events/index.js';
import { RUNTIME_EVENT_DOMAINS } from '../runtime/events/index.js';
import { readRequestedDomains } from '../control-plane/gateway-utils.js';
import { isLocalOrigin } from './client-address.js';
import { browserOriginAllowed, originNotAllowedResponse } from './http/browser-origin.js';
import { summarizeError } from '../utils/error-display.js';
import { logger } from '../utils/logger.js';
import { AUTHENTICATION_REQUIRED_GUIDANCE, authenticationRequiredResponse } from './http/error-response.js';
import { actorFromPrincipal } from './http-policy.js';
import type { ControlPlaneAuthHelper } from './control-plane-auth.js';
import {
  callerKey,
  refusalBody,
  type ControlPlaneWebSocketData,
  type ControlPlaneWsDispatcher,
  type DaemonControlPlaneContext,
  type UpgradeCapableServer,
} from './control-plane-types.js';

/**
 * The text frame of a delivered event, kept per payload object: the gateway
 * hands every socket the same payload object for one event, so the event is
 * serialised once, not once per connected client.
 */
const socketEventFrames = new WeakMap<object, { readonly event: string; readonly id: string | undefined; readonly frame: string }>();

/**
 * An event frame carries the record's id, the position a client presents as
 * `lastEventId` when it connects again, so the gateway replays what it missed.
 */
function socketEventFrame(event: string, payload: unknown, id?: string): string {
  const body = { type: 'event', event, ...(id ? { id } : {}), payload };
  if (payload === null || typeof payload !== 'object') return JSON.stringify(body);
  const kept = socketEventFrames.get(payload);
  if (kept && kept.event === event && kept.id === id) return kept.frame;
  const frame = JSON.stringify(body);
  socketEventFrames.set(payload, { event, id, frame });
  return frame;
}

/** What a socket closed for a revoked credential is told last. */
const SOCKET_REVOKED_FRAME = JSON.stringify({
  type: 'closed', reason: 'credential-revoked', next: 'Sign in again or pair this device again, then reconnect.',
});

/**
 * The `?domains=` list of an upgrade: the known domains, and the names that are
 * not domains (named back in the `ready` frame). A list naming no known domain
 * at all is refused, the same rule the SSE stream follows.
 */
function parseRuntimeDomains(rawDomains: string | null): { readonly domains: RuntimeEventDomain[]; readonly unrecognised: string[] } | Response {
  if (!rawDomains) return { domains: [], unrecognised: [] };
  const requested = readRequestedDomains(rawDomains.split(','));
  if (requested.unrecognised.length > 0 && requested.domains.length === 0) {
    return Response.json({
      error: `No runtime event domain is named ${requested.unrecognised.join(', ')}.`,
      code: 'UNKNOWN_EVENT_DOMAIN',
      invalid: requested.unrecognised,
      unrecognisedDomains: requested.unrecognised,
      next: [`Connect with domains from: ${RUNTIME_EVENT_DOMAINS.join(', ')}.`],
    }, { status: 400 });
  }
  return requested;
}

/**
 * A socket frame's `domains`, read by the same rule as the upgrade's
 * `?domains=` (a non-string entry is no domain name). Undefined when the frame
 * carries no list.
 */
function readFrameDomains(value: unknown): { readonly domains: RuntimeEventDomain[]; readonly unrecognised: string[] } | undefined {
  if (!Array.isArray(value)) return undefined;
  return readRequestedDomains(value.map((entry: unknown) => (typeof entry === 'string' ? entry : String(entry))));
}

/** The refusal of a domain list in which no name is a runtime event domain. */
function unknownDomainsRefusal(unrecognised: readonly string[]): Record<string, unknown> {
  return {
    error: `No runtime event domain is named ${unrecognised.join(', ')}.`,
    code: 'UNKNOWN_EVENT_DOMAIN',
    category: 'bad_request',
    unrecognisedDomains: unrecognised,
    next: [`Use domains from: ${RUNTIME_EVENT_DOMAINS.join(', ')}.`],
  };
}

export class ControlPlaneWebSocketHelper {
  /** Events dropped to stalled WS consumers (cumulative). */
  private wsEventsDropped = 0;
  private readonly socketLifetimes = new WeakMap<object, AbortController>();
  private readonly messageAssemblers = new WeakMap<object, WebSocketMessageAssembler>();
  private readonly outboxes = new WeakMap<object, WebSocketOutbox>();
  private readonly socketClientOrigins = new WeakMap<ControlPlaneWebSocketData, RawClientOriginHeaders>();

  constructor(
    private readonly context: DaemonControlPlaneContext,
    private readonly auth: ControlPlaneAuthHelper,
    private readonly dispatcher: ControlPlaneWsDispatcher,
  ) {}

  eventsDropped(): number {
    return this.wsEventsDropped;
  }

  private socketSignal(ws: object): AbortSignal {
    let lifetime = this.socketLifetimes.get(ws);
    if (!lifetime) { lifetime = new AbortController(); this.socketLifetimes.set(ws, lifetime); }
    return lifetime.signal;
  }

  private sendFrame(ws: { data: ControlPlaneWebSocketData; send(message: string): void; getBufferedAmount?(): number }, message: string): void {
    if (this.socketSignal(ws).aborted) return;
    let outbox = this.outboxes.get(ws);
    if (!outbox) { outbox = new WebSocketOutbox(ws, undefined, (count) => { this.wsEventsDropped += count; }); this.outboxes.set(ws, outbox); }
    outbox.send(message);
  }

  tryUpgradeControlPlaneWebSocket(
    req: Request,
    server: UpgradeCapableServer,
  ): Response | 'upgraded' | null {
    const url = new URL(req.url);
    if (url.pathname !== '/api/control-plane/ws' || req.method !== 'GET') {
      return null;
    }
    const token = this.auth.extractAuthToken(req);
    const principal = this.auth.authenticateRequest(req)?.principal;
    if (!principal) {
      this.auth.recordRefusedCredential(req);
      return authenticationRequiredResponse('The WebSocket upgrade request itself must authenticate. Send an '
        + 'Authorization: Bearer token header on the upgrade (React Native and server runtimes support '
        + 'WebSocket constructor headers) or present an operator session cookie (same-origin browser '
        + 'session login). The in-band auth frame is only read after an authenticated upgrade.');
    }
    const origin = req.headers.get('origin');
    const bearer = /^Bearer\s+\S+/i.test(req.headers.get('authorization') ?? '');
    const originAllowed = origin === null
      ? bearer
      : browserOriginAllowed(origin, this.context.allowedBrowserOrigins?.() ?? []);
    if (!originAllowed) return originNotAllowedResponse(origin, 'connect');
    const rawDomains = url.searchParams.get('domains');
    const requested = parseRuntimeDomains(rawDomains);
    if (requested instanceof Response) return requested;
    const { domains, unrecognised } = requested;
    const lastEventId = url.searchParams.get('lastEventId')?.trim() || undefined;
    const requestedKind = url.searchParams.get('clientKind');
    const clientKind = requestedKind === 'tui'
      || requestedKind === 'web'
      || requestedKind === 'slack'
      || requestedKind === 'discord'
      || requestedKind === 'ntfy'
      || requestedKind === 'daemon'
      || requestedKind === 'webhook'
      ? requestedKind
      : 'web';
    const localOrigin = isLocalOrigin(req);
    const transport: NonNullable<ControlPlaneWebSocketData['transport']> = principal.transport
      ?? (localOrigin ? 'loopback' : (req.url.startsWith('https:') ? 'tls' : 'plain-network'));
    const principalWithTransport = principal.transport === transport
      ? principal
      : Object.freeze({ ...principal, transport });
    const rawClientOrigin = readClientOriginHeaders(req);
    const isNonLocal = !localOrigin || transport !== 'loopback';
    const localHost = isNonLocal ? hostname() : undefined;
    const clientOrigin: RawClientOriginHeaders | undefined = rawClientOrigin
      ? (isNonLocal
          ? (() => {
              const safeHost = rawClientOrigin.host !== undefined && rawClientOrigin.host !== localHost
                ? rawClientOrigin.host
                : undefined;
              const filtered: RawClientOriginHeaders = {
                ...(rawClientOrigin.program !== undefined ? { program: rawClientOrigin.program } : {}),
                ...(safeHost !== undefined ? { host: safeHost } : {}),
                ...(rawClientOrigin.startedAt !== undefined ? { startedAt: rawClientOrigin.startedAt } : {}),
              };
              return Object.keys(filtered).length > 0 ? filtered : undefined;
            })()
          : rawClientOrigin)
      : undefined;
    const wsData: ControlPlaneWebSocketData = {
      channel: 'control-plane',
      authToken: token,
      principalId: principalWithTransport.principalId,
      principalKind: principalWithTransport.principalKind,
      credentialKind: principalWithTransport.credentialKind,
      ...(principalWithTransport.ownerDevice === true ? { ownerDevice: true as const } : {}),
      actor: principalWithTransport.actor,
      principal: principalWithTransport,
      scopes: principalWithTransport.scopes,
      admin: principalWithTransport.admin,
      domains,
      ...(unrecognised.length > 0 ? { unrecognisedDomains: unrecognised } : {}),
      ...(lastEventId ? { lastEventId } : {}),
      clientKind,
      remoteAddress: this.auth.clientAddress(req),
      localOrigin,
      transport,
      authenticated: true,
      authRevision: principalWithTransport.authRevision,
      expiresAt: principalWithTransport.expiresAt,
    };
    if (clientOrigin) {
      this.socketClientOrigins.set(wsData, clientOrigin);
    }
    const upgraded = server.upgrade(req, { data: wsData });
    return upgraded ? 'upgraded' : Response.json({ error: 'WebSocket upgrade failed' }, { status: 400 });
  }

  handleControlPlaneWebSocketOpen(ws: {
    data: ControlPlaneWebSocketData;
    send(message: string): void;
    getBufferedAmount?(): number;
    close?(code?: number, reason?: string): void;
  }): void {
    this.socketSignal(ws);
    const connection = this.context.controlPlaneGateway.openWebSocketClient({
      clientKind: ws.data.clientKind,
      transport: 'ws',
      domains: ws.data.authenticated ? ws.data.domains : [],
      ...(ws.data.authenticated && ws.data.unrecognisedDomains ? { unrecognisedDomains: ws.data.unrecognisedDomains } : {}),
      ...(ws.data.authenticated && ws.data.lastEventId ? { lastEventId: ws.data.lastEventId } : {}),
      ...(ws.data.principalId ? { principalId: ws.data.principalId } : {}),
      ...(ws.data.principalKind ? { principalKind: ws.data.principalKind } : {}),
      scopes: ws.data.scopes,
      admin: ws.data.admin,
      remoteAddress: ws.data.remoteAddress,
      // Who follows: only events about records this caller may reach (control-plane/event-reach.ts).
      reachContext: {
        ...(ws.data.credentialKind ? { credentialKind: ws.data.credentialKind } : {}),
        ...(ws.data.principalId ? { principalId: ws.data.principalId } : {}),
        ...(ws.data.actor ? { actor: ws.data.actor } : {}),
      },
    }, (event, payload, id) => {
      // The gateway asked `current` (below) before filtering this frame with the grant in force now.
      if (!ws.data.authenticated || this.socketSignal(ws).aborted) return;
      this.sendFrame(ws, socketEventFrame(event, payload, id));
    }, () => this.closeRevokedSocket(ws), () => {
      // Nothing is delivered before the socket authenticates, and a revoked socket is served nothing.
      if (!ws.data.authenticated || this.socketSignal(ws).aborted) return false;
      // The authentication fence, checked at send time: a narrowed credential regrants the
      // socket here, before the gateway decides whether this frame is still covered.
      if (!this.socketPrincipalCurrent(ws)) {
        this.closeRevokedSocket(ws);
        return false;
      }
      return true;
    });
    ws.data.clientId = connection.clientId;
  }

  /**
   * One integer compare per event while the authentication revision has not
   * moved. When it moved, the socket's credential is authenticated once more:
   * the same principal keeps the socket (its scopes narrowed to what both the
   * socket and the credential now hold) under the new revision; anything else
   * ends it.
   */
  private socketPrincipalCurrent(ws: { data: ControlPlaneWebSocketData }): boolean {
    const data = ws.data;
    if (data.authRevision !== undefined && isPrincipalCurrent({ authRevision: data.authRevision, ...(data.expiresAt === undefined ? {} : { expiresAt: data.expiresAt }) }, this.auth.authRevision())) return true;
    const fresh = this.auth.describeRequestPrincipal(data.authToken, data.localOrigin === true);
    if (!fresh || fresh.principalId !== data.principalId || fresh.principalKind !== data.principalKind) return false;
    const transport = data.transport ?? data.principal?.transport ?? (data.localOrigin === true ? 'loopback' : 'plain-network');
    const freshWithTransport = Object.freeze({ ...fresh, ...(transport !== undefined ? { transport } : {}) });
    const prevScopes = data.scopes;
    const wasAdmin = data.admin;
    data.scopes = intersectScopes(prevScopes, freshWithTransport.scopes);
    data.admin = data.admin && freshWithTransport.admin;
    data.authRevision = freshWithTransport.authRevision;
    data.expiresAt = freshWithTransport.expiresAt;
    // The socket keeps the fresh principal, and its actor unless the socket's own rights are narrower.
    data.principal = freshWithTransport;
    const sameScopesAsFresh = data.scopes.length === freshWithTransport.scopes.length
      && data.scopes.every((scope, index) => scope === freshWithTransport.scopes[index]);
    data.actor = data.admin === freshWithTransport.admin && sameScopesAsFresh
      ? freshWithTransport.actor : actorFromPrincipal({ ...freshWithTransport, admin: data.admin, scopes: data.scopes }, this.auth.ownerIdentity());
    // Narrower rights narrow what the socket is sent from now on.
    const scopesChanged = data.scopes.length !== prevScopes.length
      || data.scopes.some((scope, index) => scope !== prevScopes[index]);
    if (data.clientId && (data.admin !== wasAdmin || scopesChanged)) {
      this.context.controlPlaneGateway.regrantClient(data.clientId, { admin: data.admin, scopes: data.scopes });
    }
    return true;
  }

  /**
   * Tell the client its credential was revoked and stop serving the socket:
   * its in-flight calls are aborted, no further frame is sent, it leaves the
   * event fan-out, and any frame it still sends is answered with the same
   * refusal. The client closes the socket (the shared realtime client does on
   * this frame). The daemon does not close it itself: Bun 1.3 keeps a socket
   * the server closed counted, after which `server.stop()` never settles.
   */
  private closeRevokedSocket(ws: { data: ControlPlaneWebSocketData; send(message: string): void; close?(code?: number, reason?: string): void }): void {
    const lifetime = this.socketLifetimes.get(ws);
    if (lifetime?.signal.aborted) return;
    this.sendFrame(ws, SOCKET_REVOKED_FRAME);
    lifetime?.abort();
    if (ws.data.clientId) this.context.controlPlaneGateway.closeWebSocketClient(ws.data.clientId, 'credential-revoked');
    // The socket ends after its `closed` frame, as an event stream does, instead of staying open serving nothing.
    try { ws.close?.(1008, 'credential-revoked'); } catch { /* the client already went */ }
  }

  /** A socket that has not authenticated and was refused cannot do anything else; close it with the reason so the client sees why instead of an idle open socket. */
  private closeRefusedAuth(ws: { data: ControlPlaneWebSocketData; close?(code?: number, reason?: string): void }, reason: string): void {
    if (ws.data.authenticated) return;
    ws.close?.(1008, reason);
  }

  async handleControlPlaneWebSocketMessage(
    ws: {
      data: ControlPlaneWebSocketData;
      send(message: string): void;
      close?(code?: number, reason?: string): void;
    },
    message: string | Buffer | ArrayBuffer | Uint8Array,
  ): Promise<void> {
    const clientId = ws.data.clientId;
    if (!clientId) return;
    // A socket whose credential was revoked is served nothing more; every frame gets the same answer.
    if (this.socketSignal(ws).aborted) {
      try { ws.send(SOCKET_REVOKED_FRAME); } catch { /* the client already went */ }
      return;
    }
    const text = typeof message === 'string'
      ? message
      : message instanceof Uint8Array
        ? new TextDecoder().decode(message)
        : message instanceof ArrayBuffer
          ? new TextDecoder().decode(new Uint8Array(message))
          : Buffer.from(message).toString('utf8');
    let frame: Record<string, unknown>;
    try {
      const parsed = JSON.parse(text) as Record<string, unknown>;
      if (parsed?.type === 'chunk' && !ws.data.authenticated) throw new Error('Authenticate before sending chunks');
      let assembler = this.messageAssemblers.get(ws);
      if (!assembler) { assembler = new WebSocketMessageAssembler(); this.messageAssemblers.set(ws, assembler); }
      const decoded = assembler.accept(parsed);
      if (decoded === undefined) return;
      if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) throw new Error('Invalid frame');
      frame = decoded as Record<string, unknown>;
    } catch {
      this.sendFrame(ws, JSON.stringify({ type: 'error', error: 'Invalid JSON frame' }));
      return;
    }

    this.context.controlPlaneGateway.touchWebSocketClient(clientId, {
      lastFrameType: typeof frame.type === 'string' ? frame.type : 'unknown',
    });

    if (frame.type === 'ping') {
      this.sendFrame(ws, JSON.stringify({ type: 'pong', ts: Date.now() }));
      return;
    }

    if (frame.type === 'auth') {
      const token = typeof frame.token === 'string' ? frame.token : ws.data.authToken;
      const described = this.auth.describeRequestPrincipal(token, ws.data.localOrigin === true);
      if (!described) {
        this.auth.recordAuthFailure(ws.data.remoteAddress ?? 'unknown');
        // The same refusal an HTTP route gives, as a frame.
        this.sendFrame(ws, JSON.stringify({
          type: 'auth', ok: false, error: 'Authentication required', code: 'AUTH_REQUIRED', category: 'authentication',
          guidance: AUTHENTICATION_REQUIRED_GUIDANCE,
        }));
        this.closeRefusedAuth(ws, 'Authentication required');
        return;
      }
      const transport = ws.data.transport ?? ws.data.principal?.transport ?? (ws.data.localOrigin === true ? 'loopback' : 'plain-network');
      const principal = Object.freeze({ ...described, ...(transport !== undefined ? { transport } : {}) });
      // The upgrade already subscribed its `?domains=`; names here are added. Known names are
      // subscribed and the others named back; only a list with no known name is refused.
      const asked = readFrameDomains(frame.domains);
      if (asked && asked.domains.length === 0 && asked.unrecognised.length > 0) {
        this.sendFrame(ws, JSON.stringify({ type: 'auth', ok: false, ...unknownDomainsRefusal(asked.unrecognised) }));
        this.closeRefusedAuth(ws, 'Unknown runtime event domain');
        return;
      }
      ws.data.authToken = token;
      ws.data.principalId = principal.principalId;
      ws.data.principalKind = principal.principalKind;
      ws.data.credentialKind = principal.credentialKind;
      ws.data.ownerDevice = principal.ownerDevice;
      ws.data.actor = principal.actor;
      ws.data.principal = principal;
      ws.data.scopes = principal.scopes;
      ws.data.admin = principal.admin;
      ws.data.authRevision = principal.authRevision;
      ws.data.expiresAt = principal.expiresAt;
      ws.data.authenticated = true;
      this.context.controlPlaneGateway.authenticateClient(clientId, {
        principalId: principal.principalId,
        principalKind: principal.principalKind,
        scopes: principal.scopes,
        admin: principal.admin,
        // The socket now follows as this principal: only events about records it may reach (control-plane/event-reach.ts).
        reachContext: { credentialKind: principal.credentialKind, principalId: principal.principalId, actor: principal.actor },
        ...(typeof frame.label === 'string' ? { label: frame.label } : {}),
        ...(Array.isArray(frame.capabilities) ? { capabilities: frame.capabilities.filter((value): value is string => typeof value === 'string') } : {}),
      });
      const added = asked && asked.domains.length > 0
        ? this.context.controlPlaneGateway.subscribeWebSocketClient(clientId, asked.domains)
        : undefined;
      this.sendFrame(ws, JSON.stringify({
        type: 'auth', ok: true, clientId, principalId: principal.principalId,
        ...(added && added.withheld.length > 0 ? { withheldDomains: added.withheld } : {}),
        ...(asked && asked.unrecognised.length > 0 ? { unrecognisedDomains: asked.unrecognised } : {}),
      }));
      return;
    }

    if (frame.type === 'subscribe') {
      if (!ws.data.authenticated) {
        this.sendFrame(ws, JSON.stringify({ type: 'error', error: 'Authenticate before subscribing' }));
        return;
      }
      const asked = readFrameDomains(frame.domains) ?? { domains: [], unrecognised: [] };
      if (asked.domains.length === 0 && asked.unrecognised.length > 0) {
        this.sendFrame(ws, JSON.stringify({ type: 'error', ...unknownDomainsRefusal(asked.unrecognised) }));
        return;
      }
      // Answered with what is actually delivered now: a domain the credential may not read is named as withheld.
      const result = this.context.controlPlaneGateway.subscribeWebSocketClient(clientId, asked.domains);
      this.sendFrame(ws, JSON.stringify({
        type: 'subscribed', clientId, domains: result?.subscribed ?? [],
        ...(result && result.withheld.length > 0 ? { withheldDomains: result.withheld } : {}),
        ...(asked.unrecognised.length > 0 ? { unrecognisedDomains: asked.unrecognised } : {}),
      }));
      return;
    }

    if (frame.type === 'unsubscribe') {
      const asked = readFrameDomains(frame.domains);
      // A list naming no known domain is refused: an empty selection here would end every domain.
      if (asked && asked.domains.length === 0 && asked.unrecognised.length > 0) {
        this.sendFrame(ws, JSON.stringify({ type: 'error', ...unknownDomainsRefusal(asked.unrecognised) }));
        return;
      }
      this.context.controlPlaneGateway.unsubscribeWebSocketClient(clientId, asked?.domains);
      this.sendFrame(ws, JSON.stringify({
        type: 'unsubscribed', clientId, domains: asked?.domains ?? [],
        ...(asked && asked.unrecognised.length > 0 ? { unrecognisedDomains: asked.unrecognised } : {}),
      }));
      return;
    }

    if (frame.type === 'call') {
      if (!ws.data.authenticated || !ws.data.principalId || !ws.data.principalKind) {
        this.sendFrame(ws, JSON.stringify({ type: 'error', error: 'Authenticate before invoking methods' }));
        return;
      }
      const id = typeof frame.id === 'string' ? frame.id : `call-${Date.now()}`;
      // The socket's principal stands while the authentication revision has
      // not moved: one integer compare, no second authentication per call.
      // A credential that no longer authenticates gets the call refused.
      if (!this.socketPrincipalCurrent(ws)) {
        this.sendFrame(ws, JSON.stringify({ type: 'response', id, ok: false, status: 401,
          body: refusalBody('Operator authentication is no longer valid', 'AUTH_REQUIRED', 401) }));
        return;
      }
      const methodId = typeof frame.methodId === 'string' ? frame.methodId : undefined;
      const clientOrigin = this.socketClientOrigins.get(ws.data);
      const clientOriginHeaders = clientOrigin
        ? {
            ...(clientOrigin.program !== undefined ? { [CALL_CLIENT_PROGRAM_HEADER]: clientOrigin.program } : {}),
            ...(clientOrigin.pid !== undefined ? { [CALL_CLIENT_PID_HEADER]: String(clientOrigin.pid) } : {}),
            ...(clientOrigin.host !== undefined ? { [CALL_CLIENT_HOST_HEADER]: clientOrigin.host } : {}),
            ...(clientOrigin.startedAt !== undefined ? { [CALL_CLIENT_STARTED_AT_HEADER]: String(clientOrigin.startedAt) } : {}),
          }
        : undefined;
      const wsCallHeaders = clientOriginHeaders || frame.explicitUserRequest === true
        ? {
            ...(clientOriginHeaders ?? {}),
            ...(frame.explicitUserRequest === true ? { 'x-goodvibes-explicit-user-request': 'true' } : {}),
          }
        : undefined;
      let response: { readonly status: number; readonly ok: boolean; readonly body: unknown };
      // Every call frame is answered by its id: a call that throws gets a 500
      // answer rather than leaving the client waiting.
      try {
        response = methodId
          ? await this.dispatcher.invokeGatewayMethodCall({
              authToken: ws.data.authToken,
              ...(ws.data.principal ? { principal: ws.data.principal } : {}),
              signal: this.socketSignal(ws),
              methodId,
              ...(typeof frame.idempotencyKey === 'string' ? { idempotencyKey: frame.idempotencyKey } : {}),
              query: typeof frame.query === 'object' && frame.query !== null ? frame.query as Record<string, unknown> : undefined,
              body: frame.body,
              context: {
                principalId: ws.data.principalId,
                principalKind: ws.data.principalKind,
                admin: ws.data.admin,
                scopes: ws.data.scopes,
                clientKind: ws.data.clientKind,
                ...(ws.data.clientId === undefined ? {} : { connectionId: ws.data.clientId }),
                ...(clientOrigin !== undefined ? { call: { clientOrigin } } : {}),
                // The client says whether a person asked for this right now. Only
                // a literal `true` counts: an absent or malformed field means
                // "cannot claim it", which is the honest default for scheduled
                // work, triggers and channel-driven calls.
                ...(frame.explicitUserRequest === true ? { explicitUserRequest: true } : {}),
              },
            })
          : await this.dispatcher.invokeWebSocketControlPlaneCall({
              authToken: ws.data.authToken,
              signal: this.socketSignal(ws),
              method: typeof frame.method === 'string' ? frame.method.toUpperCase() : 'GET',
              path: typeof frame.path === 'string' ? frame.path : '/api/control-plane',
              query: typeof frame.query === 'object' && frame.query !== null ? frame.query as Record<string, unknown> : undefined,
              body: frame.body,
              context: {
                principalKind: ws.data.principalKind,
                admin: ws.data.admin,
                scopes: ws.data.scopes,
                actor: ws.data.actor,
              },
              ...(ws.data.principal ? { principal: ws.data.principal } : {}),
              ...(wsCallHeaders ? { headers: wsCallHeaders } : {}),
              caller: callerKey(ws.data.clientId, ws.data.principalId ?? undefined),
            });
      } catch (error: unknown) {
        logger.error('[control-plane] websocket call failed', { id, ...(methodId ? { methodId } : { path: typeof frame.path === 'string' ? frame.path : undefined }), error: summarizeError(error) });
        response = {
          status: 500,
          ok: false,
          body: refusalBody('The daemon could not complete this call. The failure is in the daemon log; retrying the same call is unlikely to help.', 'INTERNAL_ERROR', 500),
        };
      }
      this.sendFrame(ws, JSON.stringify({
        type: 'response',
        id,
        ok: response.ok,
        status: response.status,
        body: response.body,
      }));
      return;
    }

    this.sendFrame(ws, JSON.stringify({ type: 'error', error: 'Unsupported frame type' }));
  }

  handleControlPlaneWebSocketClose(ws: {
    data: ControlPlaneWebSocketData;
  }): void {
    this.socketLifetimes.get(ws)?.abort();
    this.outboxes.get(ws)?.close();
    this.messageAssemblers.get(ws)?.reset();
    this.outboxes.delete(ws);
    if (!ws.data.clientId) return;
    this.context.controlPlaneGateway.closeWebSocketClient(ws.data.clientId, 'socket-closed');
  }
}
