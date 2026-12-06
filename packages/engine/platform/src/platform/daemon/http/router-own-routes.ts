import { readCallContext, readProgramRegistration } from '@goodvibes/engine/daemon-api/control-routes';
import { CloudflareControlPlaneManager } from '../../cloudflare/manager.js';
import { dispatchCompanionChatRoutes, isCompanionChatPath } from '../../companion/companion-chat-routes.js';
import { CALLER_RULES_ABSENT, callerPathRefusal } from '../../control-plane/caller-paths.js';
import { projectIdentityOfFolder } from '../../knowledge/index.js';
import {
  CAPABILITY_MCP_INSTRUCTIONS,
  CAPABILITY_MCP_TOOL_SET,
  createUniversalHttpMcpHandler,
  createWorkspaceMcpPromptProvider,
  createWorkspaceMcpResourceProvider,
  OperatorMcpServer,
} from '../../mcp/server/index.js';
import { httpMethodLabel, mcpHttpRequestsTotal, platformTracer } from '../../runtime/metrics.js';
import { getActiveTraceContext, withActiveSpan } from '../../runtime/telemetry/trace-context.js';
import { SpanKind, SpanStatusCode } from '../../runtime/telemetry/types.js';
import type { JsonRecord } from '../helpers.js';
import { requestContextOf } from '../request-context.js';
import { dispatchBatchRoutes } from './batch-routes.js';
import { ownBrowserOrigins } from './browser-origin.js';
import { dispatchCloudflareRoutes } from './cloudflare-routes.js';
import { HomeGraphRoutes } from './home-graph-routes.js';
import { HomeAssistantConversationRoutes } from './homeassistant-routes.js';
import { dispatchMcpRoutes } from './mcp-routes.js';
import { dispatchModelRoutes } from './model-routes.js';
import { dispatchOpenAICompatibleRoutes } from './openai-compatible-routes.js';
import { ownerHimselfOf } from './owner-typed.js';
import { ProjectPlanningRoutes } from './project-planning-routes.js';
import type { DaemonRouteDispatcher } from './request-router.js';
import type { RouterAdmission } from './router-admission.js';
import type { DaemonHttpRouterContext, RouterApiClientKind } from './router-types.js';
import { openScopedSessionEventStream } from './session-event-stream.js';

export interface OwnRouteDispatcherDeps {
  readonly context: DaemonHttpRouterContext;
  readonly admission: RouterAdmission;
  readonly getConfigValue: (key: string) => unknown;
  readonly parseJsonBody: (req: Request) => Promise<JsonRecord | Response>;
  readonly parseOptionalJsonBody: (req: Request) => Promise<JsonRecord | null | Response>;
  readonly recordApiResponse: (req: Request, path: string, response: Response, clientKind?: RouterApiClientKind) => Response;
}

export interface DisposableOwnRouteDispatcher extends DaemonRouteDispatcher {
  readonly close: () => void;
  readonly dispose: () => void;
}

/**
 * The route families served by their own dispatchers, tried before the
 * handler table. Their contexts are built here, once, with the table; a
 * request only reads the settings that switch a family on or move its path.
 */
export function createOwnRouteDispatcher(deps: OwnRouteDispatcherDeps): DisposableOwnRouteDispatcher {
  const { context, admission, getConfigValue, parseJsonBody, parseOptionalJsonBody, recordApiResponse } = deps;
  const requireAdmin = (request: Request) => context.requireAdmin(request);

  let homeAssistantRoutes: HomeAssistantConversationRoutes | null = null;
  let homeGraphRoutes: HomeGraphRoutes | null = null;
  let projectPlanningRoutes: ProjectPlanningRoutes | null = null;

  const getHomeAssistantRoutes = (): HomeAssistantConversationRoutes => {
    if (!homeAssistantRoutes) {
      const chatManager = context.companionChatManager;
      if (!chatManager) {
        throw new Error('Home Assistant remote chat manager is unavailable.');
      }
      homeAssistantRoutes = new HomeAssistantConversationRoutes({
        configManager: context.configManager,
        routeBindings: context.routeBindings,
        chatManager,
        parseJsonBody,
        requireScope: (request, scope) => admission.requireCallerScope(request, scope),
        requireAdmin,
        resolveDefaultProviderModel: context.resolveDefaultProviderModel,
        homeGraph: context.homeGraphService,
        // Home Assistant's owner: whether a message is the owner's own (daemon/owner-channel-conversation.ts).
        channelPolicy: () => context.channelPolicy.getPolicy('homeassistant'),
      });
    }
    return homeAssistantRoutes;
  };

  const getHomeGraphRoutes = (): HomeGraphRoutes => {
    if (!homeGraphRoutes) {
      homeGraphRoutes = new HomeGraphRoutes({
        artifactStore: context.artifactStore,
        homeGraphService: context.homeGraphService,
        parseJsonBody,
        parseOptionalJsonBody,
        requireAdmin,
        callerId: (request) => admission.principalOf(request)?.principalId,
      });
    }
    return homeGraphRoutes;
  };

  const getProjectPlanningRoutes = (): ProjectPlanningRoutes => {
    if (!projectPlanningRoutes) {
      projectPlanningRoutes = new ProjectPlanningRoutes({
        projectPlanningService: context.projectPlanningService,
        parseJsonBody,
        parseOptionalJsonBody,
        requireAdmin,
        // The one folder check for the project a planning call names, as every call's folders are (caller-paths.ts).
        refuseProject: (request, folder) => {
          const principal = admission.principalOf(request);
          const checkedCall = admission.checkedCallOf(request);
          return callerPathRefusal({ id: 'projectPlanning', workFolders: ['workingDirectory'] }, { workingDirectory: folder }, undefined, {
            ...(principal?.credentialKind ? { credentialKind: principal.credentialKind } : {}),
            ...(principal ? { principalId: principal.principalId } : {}),
            ...(principal?.actor ? { actor: principal.actor } : {}),
            ...(checkedCall ? { call: checkedCall } : {}),
          }, context.gatewayMethods.pathRules?.() ?? CALLER_RULES_ABSENT);
        },
        projectIdOf: (folder) => projectIdentityOfFolder(context.configManager, folder),
      });
    }
    return projectPlanningRoutes;
  };

  const openAICompatible: Parameters<typeof dispatchOpenAICompatibleRoutes>[1] = {
    providerRegistry: context.providerRegistry,
    parseJsonBody,
    recordApiResponse: (request, path, routeResponse) => recordApiResponse(request, path, routeResponse),
    // Chat completions spend provider money; only listing models stays open.
    requireAdmin,
    // A non-streaming completion is batch-capable: batch.mode decides whether it is queued.
    ...(context.batchManager ? { batch: context.batchManager } : {}),
    // Who queues a completion, and who reads it back: the job is the caller's own (control-plane/caller-reach.ts).
    callerPrincipal: (request: Request) => admission.principalOf(request)?.principalId,
  };
  const batch: Parameters<typeof dispatchBatchRoutes>[1] | null = context.batchManager
    ? { batchManager: context.batchManager, parseJsonBody, parseOptionalJsonBody, callerPrincipal: (request: Request) => admission.principalOf(request)?.principalId }
    : null;
  // One manager for the router's life: its write chain serializes token
  // creation, provision and disable across requests.
  const cloudflare: Parameters<typeof dispatchCloudflareRoutes>[1] = {
    manager: new CloudflareControlPlaneManager({
      configManager: context.configManager,
      secretsManager: context.secretsManager,
      authToken: context.authToken,
      ...(context.cloudflareTunnel ? { tunnelConnector: context.cloudflareTunnel } : {}),
    }),
    parseJsonBody,
    parseOptionalJsonBody,
  };
  const mcp: Parameters<typeof dispatchMcpRoutes>[1] = {
    mcpRegistry: context.mcpRegistry,
    roots: context.mcpConfigRoots,
    parseJsonBody,
    parseOptionalJsonBody,
    requireAdmin,
  };
  const models: Parameters<typeof dispatchModelRoutes>[1] = {
    providerRegistry: context.providerRegistry,
    configManager: context.configManager,
    runtimeBus: context.runtimeBus,
    parseJsonBody,
  };
  const gateway = context.controlPlaneGateway;
  const chatManager = context.companionChatManager;
  const companionChat: Parameters<typeof dispatchCompanionChatRoutes>[1] | null = chatManager ? {
    chatManager,
    parseJsonBody,
    parseOptionalJsonBody,
    resolveDefaultProviderModel: context.resolveDefaultProviderModel,
    requireAdmin,
    requireScope: (request, scope) => admission.requireCallerScope(request, scope),
    // Whose input a message is (security/turn-input-party.ts): the owner in person (their sign-in, a device they paired, their
    // own registered terminal program: owner-typed.ts), or someone else's; the operator token alone is a script.
    isOwnerCaller: (request) => ownerHimselfOf(admission.principalOf(request), readProgramRegistration(request)),
    ...(context.callerProject ? { checkProject: (request: Request, raw: string) => context.callerProject!(raw, admission.projectNamerOfRequest(request)) } : {}),
    // Who made a chat: with its project, who it belongs to (control-plane/caller-reach.ts).
    callerPrincipal: (request: Request) => admission.principalOf(request)?.principalId,
    // And what it is: the chat's model acts for that maker (security/turn-session.ts).
    callerActor: (request: Request) => admission.principalOf(request)?.actor,
    openSessionEventStream: (request: Request, sessionId: string) => {
      // Turn events are published to the registered client, so it must be this connection's own id.
      return openScopedSessionEventStream(gateway, request, {
        clientPrefix: 'companion-chat',
        sessionId,
        onClientId: (clientId) => chatManager.registerSubscriber(sessionId, clientId),
        ...admission.streamAuthority(request),
      });
    },
  } : null;

  const universalMcp = createUniversalHttpMcpHandler(
    (req) => {
      const authToken = context.extractAuthToken(req);
      const principal = admission.principalOf(req);
      const callContext = readCallContext(req);
      const { workingDirectory, homeDirectory } = context.mcpConfigRoots;
      return new OperatorMcpServer({
        toolSet: CAPABILITY_MCP_TOOL_SET,
        instructions: CAPABILITY_MCP_INSTRUCTIONS,
        prompts: createWorkspaceMcpPromptProvider({ workingDirectory, homeDirectory }),
        resources: createWorkspaceMcpResourceProvider({ workingDirectory, homeDirectory }),
        invoke: async (methodId, input, callOpts) => {
          const requestSignal = requestContextOf(req)?.signal ?? req.signal;
          const combinedSignal = callOpts?.signal
            ? AbortSignal.any([requestSignal, callOpts.signal])
            : requestSignal;
          const res = await context.invokeGatewayMethodCall({
            authToken,
            methodId,
            body: input,
            signal: combinedSignal,
            ...(principal ? { principal } : {}),
            ...(principal || callContext ? {
              context: {
                ...(principal ? {
                  principalId: principal.principalId,
                  principalKind: principal.principalKind,
                  admin: principal.admin,
                  scopes: principal.scopes,
                } : {}),
                clientKind: 'mcp-http',
                ...(callContext ? { call: callContext } : {}),
              },
            } : {}),
          });
          if (!res.ok) {
            const detail = typeof res.body === 'object' && res.body !== null && 'error' in res.body
              ? String((res.body as { error?: unknown }).error ?? `HTTP ${res.status}`)
              : `HTTP ${res.status}`;
            throw new Error(detail);
          }
          return res.body;
        },
      });
    },
    {
      allowedOrigins: () => new Set(ownBrowserOrigins(context.configManager, context.listenerBinding)),
      resolveOwnerKey: (req) => admission.principalOf(req)?.principalId,
      resolveRequestSignal: (req) => requestContextOf(req)?.signal ?? req.signal,
    },
  );

  const dispatch: DaemonRouteDispatcher = async (req) => {
    const url = new URL(req.url);
    if (getConfigValue('controlPlane.openaiCompatible.enabled') !== false) {
      const pathPrefix = getConfigValue('controlPlane.openaiCompatible.pathPrefix');
      const response = await dispatchOpenAICompatibleRoutes(req, openAICompatible, typeof pathPrefix === 'string' && pathPrefix.trim() ? pathPrefix : '/v1');
      if (response) return response;
    }

    // Creating, ticking or cancelling a batch spends provider money: those
    // methods are admin-only in the catalog, which gateGatewayBinding enforced
    // before this point. Listing stays open to any authenticated caller.
    if (url.pathname.startsWith('/api/batch')) {
      if (!batch) {
        return Response.json({ error: 'Batch manager is not available', code: 'BATCH_MANAGER_UNAVAILABLE' }, { status: 503 });
      }
      const batchResponse = await dispatchBatchRoutes(req, batch);
      if (batchResponse) return batchResponse;
    }

    if (url.pathname.startsWith('/api/cloudflare')) {
      const adminError = context.requireAdmin(req);
      if (adminError) return adminError;
      const cloudflareResponse = await dispatchCloudflareRoutes(req, cloudflare);
      if (cloudflareResponse) return cloudflareResponse;
    }

    const isMcpUniversalServerRoute =
      url.pathname === '/mcp'
      || url.pathname === '/api/mcp'
      || url.pathname === '/mcp/sse'
      || url.pathname === '/api/mcp/sse'
      || url.pathname === '/mcp/messages'
      || url.pathname === '/api/mcp/messages';

    if (isMcpUniversalServerRoute) {
      const activeTrace = getActiveTraceContext();
      const mcpSpan = platformTracer().enabled && activeTrace?.sampled !== false
        ? platformTracer().startSpan('mcp.http.server', {
            kind: SpanKind.SERVER,
            attributes: { 'http.method': httpMethodLabel(req.method) },
          })
        : null;
      try {
        const runMcp = () => universalMcp.handle(req);
        const mcpResponse = await (mcpSpan ? withActiveSpan(mcpSpan, runMcp) : runMcp());
        const statusClass = `${Math.floor(mcpResponse.status / 100)}xx`;
        mcpHttpRequestsTotal.add(1, { mcp_method: httpMethodLabel(req.method), status_class: statusClass });
        mcpSpan?.setAttribute('http.status_code', mcpResponse.status);
        mcpSpan?.setStatus({ code: mcpResponse.status >= 500 ? SpanStatusCode.ERROR : SpanStatusCode.OK });
        return mcpResponse;
      } catch (err: unknown) {
        mcpHttpRequestsTotal.add(1, { mcp_method: httpMethodLabel(req.method), status_class: '5xx' });
        if (mcpSpan) {
          if (err instanceof Error) mcpSpan.recordException(err);
          else mcpSpan.setStatus({ code: SpanStatusCode.ERROR, message: String(err) });
        }
        throw err;
      } finally {
        mcpSpan?.end();
      }
    }

    if (url.pathname.startsWith('/api/mcp')) {
      const mcpResponse = await dispatchMcpRoutes(req, mcp);
      if (mcpResponse) return mcpResponse;
    }

    if (url.pathname.startsWith('/api/homeassistant')) {
      const homeGraphResponse = await getHomeGraphRoutes().handle(req);
      if (homeGraphResponse) return homeGraphResponse;
      const homeAssistantResponse = await getHomeAssistantRoutes().handle(req);
      if (homeAssistantResponse) return homeAssistantResponse;
    }

    if (url.pathname.startsWith('/api/projects/planning')) {
      const projectPlanningResponse = await getProjectPlanningRoutes().handle(req);
      if (projectPlanningResponse) return projectPlanningResponse;
    }

    // Model catalog + model-switching routes. Provider runtime metadata is owned
    // by the operator contract under /api/providers.
    // Switching the model rewrites the daemon-wide setting: the catalog method
    // needs write:providers, which only an admin holds, and gateGatewayBinding
    // enforced it before this point.
    if (url.pathname === '/api/models' || url.pathname.startsWith('/api/models/')) {
      const providerResponse = await dispatchModelRoutes(req, models);
      if (providerResponse) return providerResponse;
    }

    // Companion chat routes, scoped to /api/companion/chat/..., session-isolated.
    // Handled before the handler table so they never touch the global control-plane feed.
    if (companionChat && isCompanionChatPath(url)) {
      const companionResponse = await dispatchCompanionChatRoutes(req, companionChat);
      if (companionResponse) return companionResponse;
    }

    return null;
  };

  const close = (): void => {
    universalMcp.close();
  };

  return Object.assign(dispatch, {
    close,
    dispose: close,
  });
}
