import { AsyncLocalStorage } from 'node:async_hooks';
import { deviceRemovedAnswer, RPC_ANSWER_PART_HEADER, RPC_PARTS_PATH, type RiskClass } from '@goodvibes/contracts';
import type { EventSink, ModuleRegistry } from '@goodvibes/kernel';
import type {
  DaemonLocalResponse,
  RelayReachabilityController,
  RelaySocket,
  RemoteAccessService,
  StepUpMethodFacts,
} from '@goodvibes/mod-remote-access';
import { DEFAULT_MAX_TUNNEL_MESSAGE_BYTES, RELAY_IN_PIECES_HEADER, RELAY_VIA_HEADER } from './opt-in-ports.ts';
import type { ManagedPolicy } from '@goodvibes/policy';
import {
  authorizePrincipalSessionScope,
  createSessionScopeLookup,
  isAllowedWsOrigin,
  isPeerPrincipal,
  isSessionScopedPrincipal,
  relayStepUpVerifiedStorage,
  requestRelayedStorage,
  type DaemonAuthManager,
  type ResolvedRequestAuth,
  type SessionScopeLookup,
} from './auth-principals.ts';
import type { DaemonLiveServices } from './daemon-context.ts';
import { PREVIEW_HTTP_PATH } from './http/preview-proxy.ts';
import { MAX_HELD_BYTES, rpcParts } from './http/rpc-parts.ts';
import { authorizeModuleHttpRouteDeviceScopes } from './http/shared.ts';
import { needsPasskey, passkeyHolder } from './passkey-gate.ts';
import { readAllowedRemoteOrigins } from './remote-origins.ts';

/** A larger answer goes piece by piece, so that small ones come through in between and it may be of any size. */
const LARGEST_IN_ONE_PIECE_BYTES = 4 * 1024 * 1024;
/** What fits into one message of the relay in base64, with its headers. An app of 4.4.0 or older takes no other. */
const LARGEST_IN_ONE_MESSAGE_BYTES = Math.floor((DEFAULT_MAX_TUNNEL_MESSAGE_BYTES * 3) / 4) - 256 * 1024;

export interface RelayReachabilityDeps {
  readonly host: string;
  readonly sink: EventSink;
  readonly registry: ModuleRegistry;
  readonly managedPolicy: ManagedPolicy | null;
  readonly live: DaemonLiveServices;
  readonly auth: DaemonAuthManager;
  readonly relayAllowLoopback: boolean;
  readonly relayOpenSocket?: ((url: string, opts?: { readonly pinnedAddresses?: readonly string[] | undefined }) => Promise<RelaySocket>) | undefined;
  readonly getBoundPort: () => number;
  readonly secretValuesProvider: () => readonly string[];
  readonly getLocalHttpDispatch: () => ((req: Request) => Promise<Response>) | null;
  readonly onControllerChanged: (next: RelayReachabilityController | null) => void;
  readonly sessionScopeLookup?: SessionScopeLookup | undefined;
}

export interface DaemonRelayManager {
  readonly readConfiguredRelayUrl: () => string;
  readonly createRelayReachabilityForService: (svc: RemoteAccessService) => RelayReachabilityController;
  readonly setRelayReachabilityController: (next: RelayReachabilityController | null) => void;
  readonly reconcileRelayReachability: () => Promise<void>;
}

export function createDaemonRelayManager(deps: RelayReachabilityDeps): DaemonRelayManager {
  const {
    host,
    sink,
    registry,
    managedPolicy,
    live,
    auth,
    relayAllowLoopback,
    relayOpenSocket,
    getBoundPort,
    secretValuesProvider,
    getLocalHttpDispatch,
    onControllerChanged,
    sessionScopeLookup,
  } = deps;
  const effectiveSessionScopeLookup: SessionScopeLookup = sessionScopeLookup ?? createSessionScopeLookup(sink);
  const relayRequestBodyStorage = new AsyncLocalStorage<Uint8Array | undefined>();

  /** What the relayed call was sent with. */
  const relayedParams = (): unknown => {
    const rawBody = relayRequestBodyStorage.getStore();
    if (!rawBody || rawBody.byteLength === 0) return undefined;
    try {
      const p = (JSON.parse(new TextDecoder().decode(rawBody)) as { params?: unknown } | null)?.params;
      if (p && typeof p === 'object' && !Array.isArray(p) && '_stepUpAssertion' in p) {
        const { _stepUpAssertion: _ignored, ...rest } = p;
        return rest;
      }
      return p;
    } catch {
      // Invalid JSON is refused later on
      return undefined;
    }
  };

  const readConfiguredRelayUrl = (): string => {
    const saved = sink.getSetting<unknown>('remote.relayUrl', null);
    if (typeof saved === 'string' && saved.trim()) return saved.trim();
    return process.env['GOODVIBES_RELAY_URL']?.trim() ?? '';
  };

  const RELAY_RESOLVED_AUTH_CTX_KEY = 'goodvibes.relay.resolvedAuth';

  const createRelayReachabilityForService = (svc: RemoteAccessService): RelayReachabilityController => {
    const resolveRelayedAuth = async (
      headers: Readonly<Record<string, string | undefined>>,
      canonicalHeaders?: Headers,
      requestContext?: Map<string, unknown>,
    ): Promise<ResolvedRequestAuth | null> => {
      if (requestContext?.has(RELAY_RESOLVED_AUTH_CTX_KEY)) {
        const cached = requestContext.get(RELAY_RESOLVED_AUTH_CTX_KEY) as ResolvedRequestAuth | null;
        if (!cached) return null;
        if (cached.cookieId && !auth.isCookieSessionAlive(cached.cookieId)) {
          requestContext.set(RELAY_RESOLVED_AUTH_CTX_KEY, null);
          return null;
        }
        const livePrincipal = auth.revalidateStoredPrincipal(cached);
        if (!livePrincipal) {
          requestContext.set(RELAY_RESOLVED_AUTH_CTX_KEY, null);
          return null;
        }
        const refreshed: ResolvedRequestAuth = { ...cached, principal: livePrincipal };
        requestContext.set(RELAY_RESOLVED_AUTH_CTX_KEY, refreshed);
        return refreshed;
      }
      const hdrs = canonicalHeaders ?? (() => {
        const built = new Headers();
        for (const [k, v] of Object.entries(headers)) {
          if (v !== undefined) built.set(k, v);
        }
        return built;
      })();
      const resolved = await auth.resolveAuthFromHeadersAsync(hdrs);
      requestContext?.set(RELAY_RESOLVED_AUTH_CTX_KEY, resolved);
      return resolved;
    };

    const rawLocalDispatch = async (req: {
      readonly method: string;
      readonly path: string;
      readonly headers: Record<string, string>;
      readonly canonicalHeaders?: Headers | undefined;
      readonly requestContext?: Map<string, unknown> | undefined;
      readonly body?: Uint8Array | undefined;
      readonly signal: AbortSignal;
    }): Promise<DaemonLocalResponse> => {
      const localHttpDispatch = getLocalHttpDispatch();
      if (live.daemonStopped || !localHttpDispatch) {
        return {
          status: 503,
          headers: { 'content-type': 'application/json' },
          body: new TextEncoder().encode(JSON.stringify({ ok: false, code: 'SERVICE_UNAVAILABLE', message: 'Daemon HTTP handler unavailable' })),
        };
      }
      if (req.signal.aborted) {
        return { status: 499, headers: {}, body: new Uint8Array(0) };
      }
      const boundPort = getBoundPort();
      const localHost = host === '0.0.0.0'
        ? '127.0.0.1'
        : host === '::' || host === '[::]'
          ? '[::1]'
          : host.includes(':') && !host.startsWith('[')
            ? `[${host}]`
            : host;
      const normalizedPath = req.path.startsWith('/') ? req.path : `/${req.path}`;
      const localHeaders = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        localHeaders.set(k, v);
      }
      localHeaders.set(RELAY_VIA_HEADER, '1');
      const upperMethod = req.method.toUpperCase();
      const canHaveBody = upperMethod !== 'GET' && upperMethod !== 'HEAD';
      let localReq: Request;
      try {
        localReq = new Request(`http://${localHost}:${boundPort}${normalizedPath}`, {
          method: upperMethod,
          headers: localHeaders,
          signal: req.signal,
          ...(canHaveBody && req.body !== undefined ? { body: new Uint8Array(req.body) } : {}),
        });
      } catch {
        return {
          status: 400,
          headers: { 'content-type': 'application/json' },
          body: new TextEncoder().encode(JSON.stringify({ ok: false, code: 'MALFORMED_PATH', message: 'Malformed tunnel request path' })),
        };
      }
      if (req.requestContext?.has(RELAY_RESOLVED_AUTH_CTX_KEY)) {
        const cachedAuth = req.requestContext.get(RELAY_RESOLVED_AUTH_CTX_KEY) as ResolvedRequestAuth | null;
        if (cachedAuth) {
          auth.bindResolvedAuthToHeaders(localReq.headers, cachedAuth);
        }
      }
      const pathnameOnly = normalizedPath.split('?')[0] ?? normalizedPath;
      const isStepUpExemptRoute =
        upperMethod === 'POST'
        && (
          pathnameOnly === '/api/logout'
          || pathnameOnly === '/api/stepup/challenge'
          || pathnameOnly === '/api/pair/redeem'
        );
      const isReadOnlyHttpMethod =
        upperMethod === 'GET' || upperMethod === 'HEAD' || upperMethod === 'OPTIONS';
      const stepUpVerifiedByRelay =
        sink.getSetting<boolean>('remote.requireStepUpForMutations', false) === true
        && !isStepUpExemptRoute
        && !isReadOnlyHttpMethod;
      const resp = await requestRelayedStorage.run(true, () =>
        relayStepUpVerifiedStorage.run(stepUpVerifiedByRelay, () => localHttpDispatch(localReq)),
      );
      if (req.signal.aborted) {
        void resp.body?.cancel().catch(() => {});
        return { status: 499, headers: {}, body: new Uint8Array(0) };
      }
      const outHeaders: Record<string, string> = {};
      resp.headers.forEach((v, k) => {
        outHeaders[k] = v;
      });
      const contentType = (resp.headers.get('content-type') ?? '').toLowerCase();
      const transferEncoding = (resp.headers.get('transfer-encoding') ?? '').toLowerCase();
      const isStreaming = Boolean(
        resp.body
        && (
          contentType.includes('text/event-stream')
          || contentType.includes('application/x-ndjson')
          || contentType.includes('application/octet-stream')
          || transferEncoding.includes('chunked')
          || pathnameOnly === PREVIEW_HTTP_PATH
        ),
      );
      /** The answer piece by piece: what of it has been read `already`, and then the rest. */
      const inPieces = (reader: ReadableStreamDefaultReader<Uint8Array>, already: Uint8Array[]): DaemonLocalResponse => {
        const signal = req.signal;
        const stream: AsyncIterable<Uint8Array> = {
          [Symbol.asyncIterator](): AsyncIterator<Uint8Array> {
            let closed = false;
            const closeReader = (): void => {
              if (closed) return;
              closed = true;
              signal.removeEventListener('abort', onAbort);
              void reader.cancel().catch(() => {}).finally(() => {
                try { reader.releaseLock(); } catch { /* ignore */ }
              });
            };
            const onAbort = (): void => {
              closeReader();
            };
            if (signal.aborted) {
              closeReader();
            } else {
              signal.addEventListener('abort', onAbort, { once: true });
            }
            return {
              async next(): Promise<IteratorResult<Uint8Array>> {
                if (closed || signal.aborted) {
                  closeReader();
                  return { done: true, value: undefined };
                }
                const before = already.shift();
                if (before) return { done: false, value: before };
                try {
                  const { done, value } = await reader.read();
                  if (done || closed || signal.aborted) {
                    closeReader();
                    return { done: true, value: undefined };
                  }
                  return { done: false, value };
                } catch (err) {
                  const wasEnded = closed || signal.aborted;
                  closeReader();
                  // Otherwise the client would take what it has got for all of it.
                  if (!wasEnded) throw err;
                  return { done: true, value: undefined };
                }
              },
              async return(): Promise<IteratorResult<Uint8Array>> {
                closeReader();
                return { done: true, value: undefined };
              },
            };
          },
        };
        return {
          status: resp.status,
          headers: outHeaders,
          stream,
        };
      };
      if (isStreaming && resp.body) return inPieces(resp.body.getReader(), []);
      if (!resp.body) {
        return {
          status: resp.status,
          headers: outHeaders,
          body: new Uint8Array(0),
        };
      }
      const takesPieces = req.headers[RELAY_IN_PIECES_HEADER] !== undefined;
      // The answer to a call is kept and fetched in parts, which go on where they were when the line breaks
      const mostWhole = req.headers[RPC_ANSWER_PART_HEADER] !== undefined
        ? MAX_HELD_BYTES
        : takesPieces ? LARGEST_IN_ONE_PIECE_BYTES : LARGEST_IN_ONE_MESSAGE_BYTES;
      const reader = resp.body.getReader();
      const chunks: Uint8Array[] = [];
      let totalBytes = 0;
      const onAbort = (): void => {
        void reader.cancel().catch(() => {});
      };
      if (req.signal.aborted) {
        void reader.cancel().catch(() => {});
        return { status: 499, headers: {}, body: new Uint8Array(0) };
      }
      req.signal.addEventListener('abort', onAbort, { once: true });
      let isRead = false;
      try {
        while (totalBytes <= mostWhole) {
          if (req.signal.aborted) {
            await reader.cancel().catch(() => {});
            return { status: 499, headers: {}, body: new Uint8Array(0) };
          }
          const { done, value } = await reader.read();
          isRead = done;
          if (done) break;
          if (!value || value.byteLength === 0) continue;
          totalBytes += value.byteLength;
          chunks.push(value);
        }
      } finally {
        req.signal.removeEventListener('abort', onAbort);
      }
      if (!isRead && takesPieces) return inPieces(reader, chunks);
      if (!isRead) {
        await reader.cancel().catch(() => {});
        return {
          status: 502,
          headers: { 'content-type': 'application/json' },
          body: new TextEncoder().encode(JSON.stringify({
            ok: false,
            code: 'RESPONSE_TOO_LARGE',
            message: 'This is too large to come over a relay to GoodVibes 4.4.0 or older. Load the app again, or update GoodVibes on this device.',
          })),
        };
      }
      reader.releaseLock();
      const respBody = new Uint8Array(totalBytes);
      let offset = 0;
      for (const chunk of chunks) {
        respBody.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return {
        status: resp.status,
        headers: outHeaders,
        body: respBody,
      };
    };

    const resolveTunnelOriginExpectations = (reqHeaders?: Readonly<Record<string, string | undefined>>) => {
      const boundPort = getBoundPort();
      const rawOrigin = reqHeaders
        ? Object.entries(reqHeaders).find(([k]) => k.toLowerCase() === 'origin')?.[1]?.trim() || null
        : null;
      const remoteOriginList = readAllowedRemoteOrigins(sink);
      const validatedOrigin = rawOrigin && isAllowedWsOrigin(rawOrigin, {
        boundPort,
        boundHost: host,
        allowedRemoteOrigins: remoteOriginList,
        requireOrigin: true,
      })
        ? rawOrigin
        : null;
      return auth.resolveStepUpWebAuthnExpectations(boundPort, validatedOrigin);
    };

    const remoteAccessRt = live.optInRuntimes.remoteAccess;
    if (!remoteAccessRt) {
      throw new Error('mod-remote-access runtime port is not loaded');
    }

    const controller: RelayReachabilityController = new remoteAccessRt.RelayReachabilityController({
      config: () => {
        const lbl = sink.getSetting<unknown>('remote.relayLabel', null);
        return {
          enabled:
            managedPolicy?.limits?.allowRemoteAccess !== false
            && sink.getSetting<boolean>('remote.relayEnabled', false) === true,
          url: readConfiguredRelayUrl(),
          ...(typeof lbl === 'string' && lbl.trim() ? { label: lbl.trim() } : {}),
        };
      },
      featureFlagEnabled: () =>
        !live.daemonStopped
        && managedPolicy?.limits?.allowRemoteAccess !== false
        && live.remoteAccessService === svc,
      identityStore: svc.relayIdentity,
      openSocket: relayOpenSocket
        ?? ((wsUrl, opts) => remoteAccessRt.connectRelayWebSocket(wsUrl, {
          allowLoopback: relayAllowLoopback,
          getExtraSecrets: () => secretValuesProvider(),
          ...(opts?.pinnedAddresses !== undefined ? { pinnedAddresses: opts.pinnedAddresses } : {}),
        })),
      allowLoopback: relayAllowLoopback,
      getExtraSecrets: () => secretValuesProvider(),
      verifyRelayCode: (code) => {
        svc.revokeExpiredPairingRelayCodes();
        return svc.relayCodes.verify(code).valid;
      },
      answerToRemovedDevice: (relayCode) => (svc.isOfRemovedDevice({ relayCode }) ? deviceRemovedAnswer(sink.serviceId) : undefined),
      dispatchLocalRequest: (() => {
        const stepUpDispatched = remoteAccessRt.wrapDispatchWithStepUp(
          rawLocalDispatch,
          {
            relayEnabled: () => controller.isEnabled(),
            requireStepUp: () => sink.getSetting<boolean>('remote.requireStepUpForMutations', false) === true,
            rendezvousId: () => controller.rendezvousId,
            relayCodeAdmits: (code) => Boolean(code && (svc.revokeExpiredPairingRelayCodes(), svc.relayCodes.isCodeActive(code))),
            expectedOrigin: (hdrs) => resolveTunnelOriginExpectations(hdrs).expectedOrigins,
            expectedRpId: (hdrs) => resolveTunnelOriginExpectations(hdrs).expectedRpId,
            requireUserVerification: () => true,
          },
          svc.stepUp,
          {
            isPairingRelayCode: (code) => {
              svc.revokeExpiredPairingRelayCodes();
              return Boolean(svc.relayCodes.isPairingCodeActive(code));
            },
            methodFacts: ({ path, principalId }) => {
              if (path === '/api/backup/export') {
                return { riskClass: 'admin' };
              }
              // Parts do nothing by themselves: the passkey is asked for with the call they belong to
              if (path === RPC_PARTS_PATH) {
                return { riskClass: 'read' };
              }
              if (path.startsWith('/api/rpc/')) {
                const methodName = path.slice('/api/rpc/'.length);
                const meta = registry.listMethods().find((m) => m.method === methodName);
                // One that is not there, as those of a module that is switched off, does nothing and is answered with that
                if (!meta) return { riskClass: 'read' };
                const call = { method: methodName, riskClass: meta.riskClass, params: relayedParams(), holder: principalId };
                return { riskClass: needsPasskey(call, live) ? meta.riskClass as StepUpMethodFacts['riskClass'] : 'read' };
              }
              return null;
            },
            principalId: async (headers, canonicalHeaders, requestContext) => {
              const resolved = await resolveRelayedAuth(headers, canonicalHeaders, requestContext);
              return resolved ? passkeyHolder(resolved.principal) : null;
            },
            authorize: async ({ method, path, headers, canonicalHeaders, requestContext }) => {
              const resolved = await resolveRelayedAuth(headers, canonicalHeaders, requestContext);
              if (!resolved) return null;
              const pathnameOnly = path.split('?')[0] ?? path;
              if (pathnameOnly.startsWith('/api/rpc/')) {
                const methodName = pathnameOnly.slice('/api/rpc/'.length);
                const sessionScopeDenied = authorizePrincipalSessionScope(
                  resolved.principal,
                  methodName,
                  relayedParams(),
                  effectiveSessionScopeLookup,
                );
                if (sessionScopeDenied) {
                  return sessionScopeDenied;
                }
                const meta = registry.listMethods().find((m) => m.method === methodName);
                if (meta) {
                  return auth.authorizeDaemonRpc(resolved.principal, methodName, meta.riskClass as RiskClass);
                }
                return null;
              }
              if (pathnameOnly === '/mcp/up' || pathnameOnly.startsWith('/mcp/up/')) {
                return 'Forbidden: upstream MCP gateway is strictly loopback-only and forbidden over relay';
              }
              if (resolved.principal.sessionId) {
                if (pathnameOnly === '/api/preview/http' || pathnameOnly === '/api/preview/tunnel') {
                  return `Forbidden: continuation token scoped to session "${resolved.principal.sessionId}" cannot access preview endpoints`;
                }
                const sessionPathMatch = /^\/api\/sessions\/([^/]+)/.exec(pathnameOnly);
                if (sessionPathMatch) {
                  try {
                    const requestedSid = decodeURIComponent(sessionPathMatch[1]!);
                    if (requestedSid !== resolved.principal.sessionId) {
                      return `Forbidden: continuation token is scoped to session "${resolved.principal.sessionId}" and cannot access session "${requestedSid}"`;
                    }
                  } catch {
                    return 'Forbidden: malformed session path';
                  }
                }
              }
              if (
                pathnameOnly === '/mcp'
                || pathnameOnly === '/mcp/sse'
                || pathnameOnly === '/mcp/messages'
                || pathnameOnly === '/api/mcp'
                || pathnameOnly === '/api/mcp/sse'
                || pathnameOnly === '/api/mcp/messages'
              ) {
                if (resolved.principal.kind !== 'owner') {
                  return 'Forbidden: MCP operator endpoint requires owner authentication';
                }
              }
              if (pathnameOnly === '/api/backup/import' || pathnameOnly.startsWith('/api/backup/import/')) {
                return 'Forbidden: backup import is strictly offline and cannot be invoked remotely';
              }
              if (pathnameOnly === '/api/backup/export') {
                if (
                  resolved.principal.kind !== 'owner'
                  || resolved.principal.sessionId !== undefined
                  || resolved.principal.authSource === 'continuation'
                ) {
                  return 'Forbidden: backup export requires owner authentication';
                }
              }
              const matchedModuleRoute = registry.matchHttpRoute(method, pathnameOnly);
              if (matchedModuleRoute && matchedModuleRoute.auth !== 'public') {
                if (matchedModuleRoute.auth === 'owner' && resolved.principal.kind !== 'owner') {
                  return `Forbidden: route ${matchedModuleRoute.method} ${matchedModuleRoute.path} requires owner authentication`;
                }
                if (isSessionScopedPrincipal(resolved.principal)) {
                  return `Forbidden: continuation token scoped to session "${resolved.principal.sessionId}" cannot access module HTTP route ${matchedModuleRoute.method} ${matchedModuleRoute.path}`;
                }
                if (isPeerPrincipal(resolved.principal)) {
                  return `Forbidden: peer link "${resolved.principal.kind === 'device' ? resolved.principal.deviceId : 'peer'}" cannot access module HTTP route ${matchedModuleRoute.method} ${matchedModuleRoute.path}`;
                }
                const scopeDenied = authorizeModuleHttpRouteDeviceScopes(resolved.principal, matchedModuleRoute);
                if (scopeDenied) {
                  return scopeDenied;
                }
              }
              return null;
            },
          },
        );
        return async (req) => {
          if (req.path !== '/api/rpc' || !req.body) {
            return relayRequestBodyStorage.run(req.body, () => stepUpDispatched(req));
          }
          // The checks have to see the whole call, so its parts are put together before them
          const call = rpcParts.read(req.body);
          if (!call.ok) {
            return {
              status: call.refusal.status,
              headers: { 'content-type': 'application/json' },
              body: new Uint8Array(await call.refusal.arrayBuffer()),
            };
          }
          const { body } = call;
          const answer = await relayRequestBodyStorage.run(body, () => stepUpDispatched({
            ...req,
            headers: { ...req.headers, 'content-length': String(body.byteLength) },
            body,
          }));
          // A relay closes a connection whose other end takes in a large answer more slowly than it comes
          const partBytes = Number(req.headers[RPC_ANSWER_PART_HEADER] ?? NaN);
          const parts = answer.body && Number.isSafeInteger(partBytes) && partBytes >= 1024
            ? rpcParts.hold(answer.body, partBytes)
            : null;
          return parts
            ? { status: answer.status, headers: { 'content-type': 'application/json' }, body: new TextEncoder().encode(JSON.stringify({ parts })) }
            : answer;
        };
      })(),
    });
    return controller;
  };

  const setRelayReachabilityController = (next: RelayReachabilityController | null): void => {
    live.relayReachabilityController = next;
    onControllerChanged(next);
  };

  const reconcileRelayReachability = async (): Promise<void> => {
    if (live.daemonStopped || !live.remoteAccessService || managedPolicy?.limits?.allowRemoteAccess === false) {
      if (live.relayReachabilityController) {
        try { live.relayReachabilityController.dispose(); } catch { /* ignore */ }
        setRelayReachabilityController(null);
      }
      return;
    }
    if (!live.relayReachabilityController) {
      setRelayReachabilityController(createRelayReachabilityForService(live.remoteAccessService));
    }
    await live.relayReachabilityController!.reconcile().catch(() => {
      // Failure state is captured on relayReachabilityController.lastRefusal / status='failed'
    });
  };

  return {
    readConfiguredRelayUrl,
    createRelayReachabilityForService,
    setRelayReachabilityController,
    reconcileRelayReachability,
  };
}
