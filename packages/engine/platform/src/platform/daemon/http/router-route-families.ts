import { hostname } from 'node:os';
import { readCallContext, readProgramRegistration } from '@goodvibes/engine/daemon-api/control-routes';
import {
  normalizeAtSchedule,
  normalizeCronSchedule,
  normalizeEverySchedule,
  type CreateAutomationJobInput,
  type UpdateAutomationJobInput,
} from '../../automation/index.js';
import { deriveControlPlaneBaseUrl, readControlPlaneBinding } from '../../config/control-plane-base-url.js';
import { createCredentialStatusProvider } from '../../config/credential-status.js';
import { coerceSchemaValue } from '../../config/manager-bootstrap.js';
import { CONFIG_SCHEMA, isValidConfigKey } from '../../config/schema.js';
import { isSecretBearingConfigKey } from '../../config/secret-bearing-config-keys.js';
import { CLIENT_COMPATIBILITY_FLOOR, CLIENT_COMPATIBILITY_FLOOR_HEADER } from '../../control-plane/client-compatibility.js';
import { buildOperatorContract } from '../../control-plane/operator-contract.js';
import { resolveClientOriginFromInvocation } from '../../control-plane/origin-liveness.js';
import type { ProcessOrigin } from '../../runtime/fleet/types.js';
import { callerKey } from '../../pairing/principal-ids.js';
import {
  getProviderRuntimeSnapshot,
  getProviderUsageSnapshot,
  listProviderRuntimeSnapshots,
} from '../../providers/runtime-snapshot.js';
import { buildAutomationEmptyState } from '../../runtime/feature-announcements.js';
import { inspectInboundTls, inspectOutboundTls } from '../../runtime/network/index.js';
import type { TelemetryApiService } from '../../runtime/telemetry/api.js';
import { OPERATOR_SESSION_COOKIE_NAME } from '../../security/http-auth.js';
import { memoryProjectOf } from '../../state/memory-project.js';
import { summarizeError } from '../../utils/error-display.js';
import { logger } from '../../utils/logger.js';
import { VERSION } from '../../version.js';
import type { JsonRecord } from '../helpers.js';
import { isTheUser } from '../method-owner-decision.js';
import { clusterGroupRouteExtension, type ClusterGroupVerbs } from './cluster-group-routes.js';
import { memoryAuthorOfRequest, requestMayNameSession } from './memory-route-author.js';
import { makesOwnerOnlyActOf, ownerHimselfOf, ownerTypedAtProgram } from './owner-typed.js';
import type { DaemonRouteDispatcher } from './request-router.js';
import type { DaemonRouteFamilies } from './route-table.js';
import type { RouterAdmission } from './router-admission.js';
import { buildRouterKnowledgeContext } from './router-knowledge-context.js';
import {
  buildChannelRouteContext,
  buildMediaRouteContext,
  buildSystemRouteContext,
  type DaemonStatusProviders,
} from './router-route-contexts.js';
import { buildRouterSessionBrokerAdapter } from './router-session-broker-adapter.js';
import type { DaemonHttpRouterContext, RouterApiClientKind } from './router-types.js';
import { openScopedSessionEventStream } from './session-event-stream.js';
import type { createServingSettingsPrecondition } from './settings-precondition.js';
import type { WebuiServingPosture } from './webui-serving.js';

const MAX_CLIENT_PROGRAM_LENGTH = 64;
const SAFE_CLIENT_PROGRAM_RE = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,63}$/;

function readSafeClientKindHeader(req: Request): string | undefined {
  const raw = req.headers.get('x-goodvibes-client');
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_CLIENT_PROGRAM_LENGTH * 3 || trimmed.includes('\0')) return undefined;
  let value = trimmed;
  if (trimmed.includes('%')) {
    try { value = decodeURIComponent(trimmed).trim(); } catch { return undefined; }
  }
  if (!value || value.length > MAX_CLIENT_PROGRAM_LENGTH || value.includes('\0')) return undefined;
  if (!SAFE_CLIENT_PROGRAM_RE.test(value)) return undefined;
  const lowered = value.toLowerCase();
  return lowered === 'web' ? 'webui' : lowered;
}

export interface RouterRouteFamiliesDeps {
  readonly context: DaemonHttpRouterContext;
  readonly admission: RouterAdmission;
  readonly telemetryApi: TelemetryApiService | null;
  readonly settingsPrecondition: ReturnType<typeof createServingSettingsPrecondition> | undefined;
  readonly getStatusProviders: () => DaemonStatusProviders;
  readonly getClusterGroupVerbs: () => ClusterGroupVerbs | null;
  readonly getServingPosture: () => WebuiServingPosture;
  readonly getConfigValue: (key: string) => unknown;
  readonly parseJsonBody: (req: Request) => Promise<JsonRecord | Response>;
  readonly parseOptionalJsonBody: (req: Request) => Promise<JsonRecord | null | Response>;
  readonly parseJsonText: (rawBody: string) => JsonRecord | Response;
  readonly recordApiResponse: (req: Request, path: string, response: Response, clientKind?: RouterApiClientKind) => Response;
  readonly handleLogin: (req: Request) => Promise<Response>;
  readonly ownDispatcher: DaemonRouteDispatcher;
}

/**
 * What each route family reads, taken from the daemon's owners. Called once,
 * when the route table is built; every value a family is handed is either an
 * owner that lives as long as the router or a function that reaches the
 * current one when a request runs.
 */
export function buildRouterRouteFamilies(deps: RouterRouteFamiliesDeps): DaemonRouteFamilies {
  const {
    context,
    admission,
    telemetryApi,
    settingsPrecondition,
    getStatusProviders,
    getClusterGroupVerbs,
    getServingPosture,
    getConfigValue,
    parseJsonBody,
    parseOptionalJsonBody,
    parseJsonText,
    recordApiResponse,
    handleLogin,
    ownDispatcher,
  } = deps;

  const knowledgeRouteContext = (
    knowledgeService: Parameters<typeof buildRouterKnowledgeContext>[2],
    knowledgeGraphqlService: Parameters<typeof buildRouterKnowledgeContext>[3],
  ): ReturnType<typeof buildRouterKnowledgeContext> => {
    return buildRouterKnowledgeContext(context, {
      parseJsonBody,
      parseOptionalJsonBody,
      parseJsonText,
    }, knowledgeService, knowledgeGraphqlService);
  };

  const runtimeFamily: DaemonRouteFamilies['runtime'] & {
    readonly requestOrigin: (
      req: Request,
      extra?: { readonly projectRoot?: string | undefined; readonly sessionId?: string | undefined },
    ) => ProcessOrigin | undefined;
  } = {
    parseJsonBody,
    parseOptionalJsonBody,
    recordApiResponse,
    requireAdmin: (request) => context.requireAdmin(request),
    // Whose request it is, as the work it starts carries it: the owner's own press is theirs (method-owner-decision.ts).
    requestParty: (request) => {
      const principal = admission.principalOf(request);
      const actor = principal?.actor;
      // The user, from any credential: what they start is theirs, on every device (a guest or a peer never reaches here).
      if (isTheUser(actor)) return { party: 'owner' as const };
      return {
        party: 'other' as const,
        who: `a caller that is not the user (${actor ? `${actor.class} ${actor.id}` : 'unknown'})`,
        ...(principal?.principalId ? { madeFor: principal.principalId } : {}),
      };
    },
    sessionBroker: buildRouterSessionBrokerAdapter(context.sessionBroker),
    mayReadSession: (request, session) => admission.mayReadSession(request, session),
    // Kept with its kind (a sign-in user named `shared-token` is never this machine's token).
    requestPrincipalId: (request) => { const principal = admission.principalOf(request); return principal ? callerKey(principal) : undefined; },
    requestOrigin: (request, extra) => {
      const principal = admission.principalOf(request);
      const call = readCallContext(request);
      // Fail closed when principal transport is absent so remote callers never appear loopback.
      const transport = principal?.transport ?? 'plain-network';
      const clientKind = readSafeClientKindHeader(request);
      const extraSessionId = extra?.sessionId?.trim() || undefined;
      const extraProjectRoot = extra?.projectRoot?.trim() || undefined;
      const resolved = resolveClientOriginFromInvocation({
        context: {
          ...(principal ? { principalId: callerKey(principal) } : {}),
          ...(principal?.credentialKind ? { credentialKind: principal.credentialKind } : {}),
          ...(principal?.actor ? { actor: principal.actor } : {}),
          transport,
          ...(clientKind !== undefined ? { clientKind } : {}),
          ...(call || extraSessionId ? {
            call: {
              ...call,
              ...(extraSessionId !== undefined ? { sessionId: extraSessionId } : {}),
            },
          } : {}),
        },
      }, extraProjectRoot !== undefined ? { projectRoot: extraProjectRoot } : undefined);
      const localHost = hostname();
      const cleaned: ProcessOrigin = resolved.host !== undefined && resolved.host !== localHost
        ? (() => {
            const { pid: _pid, processIdentity: _processIdentity, ...rest } = resolved;
            return rest;
          })()
        : resolved;
      return Object.keys(cleaned).length > 0 ? cleaned : undefined;
    },
    agentManager: { getStatus: (agentId) => context.agentManager.getStatus(agentId), cancel: (agentId) => context.agentManager.cancel(agentId) },
    // platform-owned empty-state copy, served while automation is enabled with zero routines (see feature-announcements).
    automationEmptyState: () => buildAutomationEmptyState({ enabled: getConfigValue('automation.enabled') === true, routineCount: context.automationManager.listJobs().length }),
    automationManager: {
      listJobs: () => context.automationManager.listJobs(),
      listRuns: () => context.automationManager.listRuns(),
      getRun: (runId) => context.automationManager.getRun(runId) ?? null,
      triggerHeartbeat: (input) => context.automationManager.triggerHeartbeat(input),
      listHeartbeatWakes: () => context.automationManager.listHeartbeatWakes(),
      cancelRun: (runId, reason) => context.automationManager.cancelRun(runId, reason),
      retryRun: (runId) => context.automationManager.retryRun(runId),
      createJob: (input: CreateAutomationJobInput) => context.automationManager.createJob(input),
      updateJob: (jobId, input: UpdateAutomationJobInput) => context.automationManager.updateJob(jobId, input),
      removeJob: async (jobId) => {
        await context.automationManager.removeJob(jobId);
      },
      setEnabled: (jobId, enabled) => context.automationManager.setEnabled(jobId, enabled),
      runNow: (jobId) => context.automationManager.runNow(jobId) as never,
      getSchedulerCapacity: () => context.automationManager.getSchedulerCapacity(),
      defaultTimezone: () => context.automationManager.defaultTimezone(),
    },
    normalizeAtSchedule,
    normalizeEverySchedule,
    normalizeCronSchedule: (expression, timezone, staggerMs) => normalizeCronSchedule(expression, timezone, staggerMs, context.automationManager.defaultTimezone()),
    routeBindings: {
      start: () => context.routeBindings.start(),
      getBinding: (id) => context.routeBindings.getBinding(id),
    },
    trySpawnAgent: (input, logLabel, sessionId) => {
      const { tools, ...spawnInput } = input;
      return context.trySpawnAgent({
        ...spawnInput,
        ...(tools ? { tools: [...tools] } : {}),
      }, logLabel, sessionId);
    },
    queueSurfaceReplyFromBinding: (binding, input) => context.queueSurfaceReplyFromBinding(
      binding as Parameters<typeof context.queueSurfaceReplyFromBinding>[0],
      input,
    ),
    completeSurfaceReplyFromSurface: (input) => context.completeSurfaceReplyFromSurface(input),
    surfaceDeliveryEnabled: (surface) => context.surfaceDeliveryEnabled(surface),
    syncSpawnedAgentTask: (record, sessionId) => context.syncSpawnedAgentTask(
      record as Parameters<typeof context.syncSpawnedAgentTask>[0],
      sessionId,
    ),
    syncFinishedAgentTask: (record) => context.syncFinishedAgentTask(
      record as Parameters<typeof context.syncFinishedAgentTask>[0],
    ),
    configManager: context.configManager,
    runtimeStore: context.runtimeStore,
    runtimeDispatch: context.runtimeDispatch,
    // `GET /api/sessions/:id/events`, see http/session-event-stream.ts.
    openSessionEventStream: (req, sessionId) => openScopedSessionEventStream(
      context.controlPlaneGateway,
      req,
      { clientPrefix: 'shared-session', sessionId, ...admission.streamAuthority(req) },
    ),
    // The owner typed this into their own program: the owner, with a person's credential, a terminal app or the
    // Agent by its label, and a person's claim (runtime-session-routes.ts OWNER_TYPED_METADATA_KEY).
    ownerTypedAtProgram: (req) => ownerTypedAtProgram(admission.principalOf(req), req.headers, readProgramRegistration(req)),
    // The owner in person sent it (runtime-session-routes.ts OWNER_HIMSELF_METADATA_KEY): in a hosted session the owner made, their turn.
    ownerHimself: (req) => ownerHimselfOf(admission.principalOf(req), readProgramRegistration(req)),
  };

  return {
    control: {
      // The daemon hands these over after the router exists, so each is read when /status runs.
      get authToken() { return context.authToken(); },
      get buildVersion() { return getStatusProviders().buildVersion; },
      get peekReceipts() { return getStatusProviders().peekReceipts; },
      get acknowledgeReceipts() { return getStatusProviders().acknowledgeReceipts; },
      get collectClusterStatus() { return getStatusProviders().collectClusterStatus; },
      version: VERSION,
      // Read by every client on the probe it already makes: below this
      // build it stops taking shared-session work and asks to be restarted.
      clientCompatibilityFloor: CLIENT_COMPATIBILITY_FLOOR,
      clientCompatibilityFloorHeader: CLIENT_COMPATIBILITY_FLOOR_HEADER,
      sessionCookieName: OPERATOR_SESSION_COOKIE_NAME,
      controlPlaneGateway: context.controlPlaneGateway,
      extractAuthToken: context.extractAuthToken,
      resolveAuthenticatedPrincipal: (request) => admission.principalOf(request),
      // `control.auth.current` says whether the caller is the owner in person, so the web offers the owner's own acts.
      ownerHimself: (request: Request) => ownerHimselfOf(admission.principalOf(request), readProgramRegistration(request)),
      gatewayMethods: context.gatewayMethods,
      getOperatorContract: () => buildOperatorContract(context.gatewayMethods),
      invokeGatewayMethodCall: context.invokeGatewayMethodCall,
      parseOptionalJsonBody,
      requireAdmin: context.requireAdmin,
      requireAuthenticatedSession: context.requireAuthenticatedSession,
      login: handleLogin,
    },
    integration: {
      channelPlugins: context.channelPlugins,
      integrationHelpers: context.integrationHelpers,
      ...(context.servingListener ? { servingListener: context.servingListener } : {}),
      memoryEmbeddingRegistry: context.memoryEmbeddingRegistry,
      memoryRegistry: context.memoryRegistry,
      // A memory read is the project its call names (memory-project.ts), the same identity a record is kept under.
      memoryProjectOf,
      // The one project check for the caller that sent the read (a device or a member names only a project given to it).
      ...(context.callerProject ? {
        callerProjectRefusal: (request: Request, folder: string) => {
          const verdict = context.callerProject!(folder, admission.projectNamerOfRequest(request));
          return verdict.ok ? undefined : verdict.reason;
        },
      } : {}),
      // Only the owner in person reads every project's memory at once (their place's "Every project" choice).
      ownerHimself: (request: Request) => ownerHimselfOf(admission.principalOf(request), readProgramRegistration(request)),
      // Only an act the owner makes changes the owner's own password: in person, or the owner's own command line (`do`).
      makesOwnerOnlyAct: (request: Request) => makesOwnerOnlyActOf(admission.principalOf(request), readProgramRegistration(request)),
      memoryConsolidation: context.memoryConsolidation ?? null,
      parseJsonBody,
      providerRuntime: {
        listSnapshots: () => {
          // The same TTL-respecting re-check GET /api/models runs, without waiting for it:
          // a list read is when a provider or local model server that appeared since is wanted.
          void context.providerRegistry.refreshLiveModelDiscovery().catch((error: unknown) => {
            logger.warn('[providers] live-discovery refresh on list failed', { error: summarizeError(error) });
          });
          return listProviderRuntimeSnapshots(context.providerRegistry);
        },
        getSnapshot: (providerId) => getProviderRuntimeSnapshot(context.providerRegistry, providerId),
        getUsageSnapshot: (providerId) => getProviderUsageSnapshot(context.providerRegistry, providerId),
      },
      requireAdmin: (request) => context.requireAdmin(request),
      resolveAuthenticatedPrincipal: (request) => admission.principalOf(request),
      mayReadSession: (request, session) => admission.mayReadSession(request, session),
      userAuth: context.userAuth,
      // Who writes a memory record over these routes, from the credential (memory-route-author.ts), and whether a
      // session it names as the record's origin is its own.
      memoryAuthorOf: (request) => memoryAuthorOfRequest(request, admission.principalOf(request), context.configManager.getHomeDirectory()),
      mayNameSession: (request, sessionId) => requestMayNameSession(request, admission.principalOf(request), (id) => context.sessionBroker.registrantOf(id), sessionId),
    },
    telemetry: {
      telemetryApi,
      resolveAuthenticatedPrincipal: (request) => admission.principalOf(request),
      ingestSink: telemetryApi,
    },
    channel: {
      ...buildChannelRouteContext({
        channelPlugins: context.channelPlugins,
        channelPolicy: context.channelPolicy,
        homeDirectory: context.configManager.getHomeDirectory(),
        parseJsonBody,
        parseOptionalJsonBody,
        requireAdmin: (request) => context.requireAdmin(request),
        surfaceRegistry: context.surfaceRegistry,
        // The call that was missing. `inboundMailHealth()` had no callers
        // repo-wide, so a watched mailbox reported its state to nothing.
        ...(context.inboundMailHealth === undefined
          ? {}
          : { inboundMailHealth: context.inboundMailHealth }),
      }),
    },
    system: {
      ...buildSystemRouteContext({
        settingsPrecondition,
        approvalBroker: context.approvalBroker,
        configManager: context.configManager,
        credentialStatus: context.secretsManager
          ? createCredentialStatusProvider(context.secretsManager)
          : null,
        integrationHelpers: context.integrationHelpers,
        inspectInboundTls: (surface) => inspectInboundTls(context.configManager, surface),
        inspectOutboundTls: () => inspectOutboundTls(context.configManager),
        isValidConfigKey,
        isSecretBearingConfigKey,
        coerceConfigValue: (key, value) => coerceSchemaValue(key, CONFIG_SCHEMA.find((setting) => setting.key === key), value),
        parseJsonBody,
        parseOptionalJsonBody,
        platformServiceManager: context.platformServiceManager,
        recordApiResponse,
        requireAdmin: (request) => context.requireAdmin(request),
        requireAuthenticatedSession: (request) => context.requireAuthenticatedSession(request),
        resolveAuthenticatedPrincipal: (request) => admission.principalOf(request),
        routeBindings: context.routeBindings,
        watcherRegistry: context.watcherRegistry,
      }),
    },
    runtime: runtimeFamily,
    remote: {
      resolveAuthenticatedPrincipal: (request) => admission.principalOf(request),
      parseJsonBody,
      requireAdmin: (request) => context.requireAdmin(request),
      requireRemotePeer: (request, scope) => context.requireRemotePeer(request, scope),
      requireAuthenticatedSession: (request) => context.requireAuthenticatedSession(request),
      distributedRuntime: context.distributedRuntime,
      remoteBackends: context.remoteBackends,
    },
    knowledge: knowledgeRouteContext(context.knowledgeService, context.knowledgeGraphqlService),
    // ONE knowledge store: the Agent's routes (its knowledge tool, its CLI, its workspace) serve the daemon's own
    // knowledge, into which the Agent's earlier store was carried once (knowledge/agent-knowledge-carry.ts).
    agentKnowledge: knowledgeRouteContext(context.knowledgeService, context.knowledgeGraphqlService),
    media: {
      ...buildMediaRouteContext({
        artifactStore: context.artifactStore,
        configManager: context.configManager,
        mediaProviders: context.mediaProviders,
        multimodalService: context.multimodalService,
        parseJsonBody,
        requireAdmin: (request) => context.requireAdmin(request),
        voiceService: context.voiceService,
        webSearchService: context.webSearchService,
      }),
      // Who stores a file is who it belongs to (control-plane/caller-reach.ts).
      callerPrincipal: (request: Request) => admission.principalOf(request)?.principalId,
    },
    browserJudgment: {
      authenticate: (request) => admission.principalOf(request),
      sameOrigins: () => {
        const configured = readControlPlaneBinding((key) => getConfigValue(key));
        const listener = context.listenerBinding?.();
        if (listener && (!Number.isSafeInteger(listener.port) || listener.port <= 0 || listener.port > 65535)) return [];
        const binding = listener ? {
          ...configured,
          hostMode: 'custom',
          host: listener.host,
          port: listener.port,
          tlsMode: listener.scheme === 'https' ? 'self-signed' : 'off',
        } : configured;
        return (['loopback', 'external'] as const).flatMap((audience) => {
          try { return [new URL(deriveControlPlaneBaseUrl(binding, audience)).origin]; }
          catch { return []; }
        });
      },
      cors: () => getServingPosture().cors,
      service: context.browserJudgment,
    },
    ownDispatchers: [ownDispatcher],
    extensions: [
      clusterGroupRouteExtension(getClusterGroupVerbs, {
        requireAdmin: (candidate) => context.requireAdmin(candidate),
        parseJsonBody,
      }),
    ],
  };
}
