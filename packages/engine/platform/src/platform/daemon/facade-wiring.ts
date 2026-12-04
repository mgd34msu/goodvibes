import { requestedEffortOverride } from '../providers/reasoning-effort-surface.js';
import { completeGatewayScopePolicyBootstrap } from '../control-plane/scope-policy-bootstrap.js';
import { registerUpdateGatewayMethods } from '../control-plane/routes/update.js';
import { registerRelayGatewayMethods } from '../control-plane/routes/relay.js';
import { registerSecureAddressGatewayMethods } from '../control-plane/routes/secure-address.js';
import type { ChannelHealthWatcher } from '../channels/index.js';
import type { ResolvedInboundTlsContext } from '../runtime/network/index.js';
import { AgentTaskAdapter } from '../runtime/tasks/adapters/agent-adapter.js';
import { ProcessTaskAdapter } from '../runtime/tasks/adapters/process-adapter.js';
import { inFlightWorkIds } from '../runtime/fleet/registry.js';
import type { RelayReachability } from '../relay/reachability.js';
import { activeTailscaleServeOrigin } from '../remote-access/tailscale.js';
import { daemonMethodCallOf, registerDaemonCapabilities } from './capability-wiring.js';
import { bindClientAddress, bindInProcessRequest, bindLocalOrigin } from './client-address.js';
import { buildDaemonChannelHealthWatcher } from './facade-channel-health.js';
import { buildDaemonClusterCoordinator, withRestartForPendingGroupAction, type ClusterCoordinator } from './facade-cluster.js';
import { configureDaemonSessionContinuation, createDaemonFacadeCollaborators } from './facade-composition.js';
import { DaemonLifecycleRuntime, createDaemonOwnerAlerter } from './facade-lifecycle.js';
import {
  IN_PROCESS_CLIENT_ADDRESS,
  type DaemonFacadeRuntimeOps,
  type DaemonServerConfig,
} from './facade-runtime-ops.js';
import type { DaemonFacadeCollaborators, ResolvedDaemonFacadeRuntime } from './facade-types.js';
import type { LanHttpsListener } from './lan-https/listener.js';
import type { PendingSurfaceReply } from './types.js';

export interface WireDaemonServerRuntimeInput {
  readonly config: DaemonServerConfig;
  readonly runtime: ResolvedDaemonFacadeRuntime;
  readonly pendingSurfaceReplies: Map<string, PendingSurfaceReply>;
  readonly ops: DaemonFacadeRuntimeOps;
  readonly lanHttps: LanHttpsListener;
  readonly attachSecureAddressGroup: (group: NonNullable<DaemonServerConfig['secureAddressGroup']>) => void;
  readonly onCollaboratorsCreated: (collaborators: DaemonFacadeCollaborators) => void;
  readonly onLifecycleCreated: (lifecycle: DaemonLifecycleRuntime) => void;
  readonly transportBinding: () => Pick<ResolvedDaemonFacadeRuntime, 'host' | 'port'>;
  readonly servingListener: () => { readonly host: string; readonly port: number; readonly scheme: 'http' | 'https' } | null;
  readonly getAuthToken: () => string | null;
  readonly getSettingsLifetime: () => object | null;
  readonly trustProxyEnabled: () => boolean;
  readonly tlsState: () => ResolvedInboundTlsContext | null;
  readonly stopForHandover: () => Promise<void>;
  readonly handleInProcessRequest: (req: Request) => Promise<Response>;
  readonly getRelayReachability: () => RelayReachability | null;
  readonly peekDaemonReceipts: (owner: boolean) => readonly { id: string; text: string; at: number }[];
  readonly acknowledgeDaemonReceipts: (ids: readonly string[], owner: boolean) => void;
}

export interface WiredDaemonServerRuntime {
  readonly collaborators: DaemonFacadeCollaborators;
  readonly channelHealth: ChannelHealthWatcher;
  readonly clusterCoordinator: ClusterCoordinator;
  readonly lifecycle: DaemonLifecycleRuntime;
  readonly agentTaskAdapter: AgentTaskAdapter;
  readonly agentTaskAdapterUnsub: () => void;
  readonly processTaskAdapterUnsub: () => void;
}

/**
 * Assemble and wire the daemon facade's collaborators, lifecycle sidecar,
 * hosted-session in-process request path, gateway method registrations, task
 * adapters, session continuation runner, distributed runtime bridge, and
 * scope-policy bootstrap.
 */
export function wireDaemonServerRuntime(input: WireDaemonServerRuntimeInput): WiredDaemonServerRuntime {
  const {
    config,
    runtime,
    pendingSurfaceReplies,
    ops,
    lanHttps,
    attachSecureAddressGroup,
    onCollaboratorsCreated,
    onLifecycleCreated,
    transportBinding,
    servingListener,
    getAuthToken,
    getSettingsLifetime,
    trustProxyEnabled,
    tlsState,
    stopForHandover,
    handleInProcessRequest,
    getRelayReachability,
    peekDaemonReceipts,
    acknowledgeDaemonReceipts,
  } = input;

  let collaborators!: DaemonFacadeCollaborators;
  collaborators = createDaemonFacadeCollaborators({
    paymentReplies: config.paymentReplies,
    runtime,
    transportBinding,
    servingListener,
    pendingSurfaceReplies,
    authToken: getAuthToken,
    settingsLifetime: getSettingsLifetime,
    trustProxyEnabled,
    dispatchApiRoutes: (req) => collaborators.httpRouter.dispatchApiRoutes(req),
    parseJsonBody: (req) => collaborators.httpRouter.parseJsonBody(req),
    requireAuthenticatedSession: (req) => collaborators.controlPlaneHelper.requireAuthenticatedSession(req),
    trySpawnAgent: (spawnInput, logLabel, sessionId) => ops.trySpawnAgent(spawnInput, logLabel, sessionId),
    extractAuthToken: (req) => collaborators.controlPlaneHelper.extractAuthToken(req),
    requireAdmin: (req) => collaborators.controlPlaneHelper.requireAdmin(req),
    requireRemotePeer: (req, scope) => collaborators.controlPlaneHelper.requireRemotePeer(req, scope),
    invokeGatewayMethodCall: (callInput) => collaborators.controlPlaneHelper.invokeGatewayMethodCall(callInput),
    syncSpawnedAgentTask: (record, sessionId) => ops.syncSpawnedAgentTask(record, sessionId),
    syncFinishedAgentTask: (record) => ops.syncFinishedAgentTask(record),
    surfaceDeliveryEnabled: (surface) => ops.surfaceDeliveryEnabled(surface),
    signWebhookPayload: (body, secret) => collaborators.surfaceDeliveryHelper.signWebhookPayload(body, secret),
    handleApprovalAction: (approvalId, action, req, interaction?: { readonly surface: string; readonly userId: string }) =>
      ops.handleApprovalAction(approvalId, action, req, interaction),
    tlsState,
    // Resolve companion-chat defaults from the live ProviderRegistry (current route, not a startup snapshot).
    resolveDefaultProviderModel: () => {
      try {
        const current = runtime.runtimeServices.providerRegistry.getCurrentModel();
        if (!current.provider || !current.id) return null;
        return {
          provider: current.provider,
          model: current.id,
          reasoningEffort: requestedEffortOverride(runtime.runtimeServices.configManager),
        };
      } catch {
        return null;
      }
    },
  });
  onCollaboratorsCreated(collaborators);

  const channelHealth = buildDaemonChannelHealthWatcher(runtime, {
    delivery: collaborators.surfaceDeliveryHelper,
    ingressAlarm: collaborators.ingressAlarm,
  });
  const clusterCoordinator = buildDaemonClusterCoordinator(config, runtime, collaborators);

  // Lifecycle sidecar: clean-shutdown marker, update/crash receipts, and
  // the hourly auto-updater gated on the real busy signal.
  const lifecycle = new DaemonLifecycleRuntime({
    configManager: runtime.configManager,
    platformServiceManager: runtime.platformServiceManager,
    // The fleet is the one owner of "work in flight": agents, contracts,
    // automation runs, watchers, background processes and hosted agents.
    isIdle: () => inFlightWorkIds(runtime.runtimeServices.processRegistry).length === 0,
    describeActiveWork: () => inFlightWorkIds(runtime.runtimeServices.processRegistry),
    workAdmission: collaborators.workAdmission,
    updateArtifact: config.updateArtifact, // absent = host-managed updates (see DaemonUpdateArtifact)
    // Forwarded so a daemon on an overridden home cannot seize the machine's
    // service unit. Absent = the machine default, which is the only case that
    // may promote.
    ...(config.hasOverriddenHome === undefined ? {} : { hasOverriddenHome: config.hasOverriddenHome }),
    stopGracefully: stopForHandover, // update/rollback restarts take the normal stop path, so shutdown hooks fire
    // The composing host that owns the process ends it after a handover
    // that could not complete once this runtime had stopped.
    ...(config.onIncompleteHandover ? { onIncompleteHandover: config.onIncompleteHandover } : {}),
    ...(config.serviceCommandRunner ? { serviceCommandRunner: config.serviceCommandRunner } : {}),
    alertOwner: createDaemonOwnerAlerter(runtime.routeBindings, collaborators.surfaceDeliveryHelper),
  });
  onLifecycleCreated(lifecycle);

  // A hosted session may be running with nobody attached, so an undeliverable
  // message to one has no screen to appear on. Same alerter, same reason.
  runtime.hostedSessions?.setOwnerAlerter(createDaemonOwnerAlerter(runtime.routeBindings, collaborators.surfaceDeliveryHelper));
  // A hosted Agent turn's operator tools call this daemon's own routes in
  // process: the same authentication, gate and handlers as over the wire.
  // Such a request comes from this machine, so it is served as one, and the
  // operator credential on it is the `local` credential, as the Agent's is
  // when it runs here.
  runtime.hostedSessions?.setRequestPath({
    serve: (req) => {
      bindClientAddress(req, IN_PROCESS_CLIENT_ADDRESS);
      bindLocalOrigin(req);
      bindInProcessRequest(req);
      return handleInProcessRequest(req);
    },
    operatorToken: getAuthToken,
  });

  // Whether this daemon is keeping itself current, asked over the wire
  // rather than read out of a log on the host, see routes/update.ts.
  registerUpdateGatewayMethods(runtime.runtimeServices.gatewayMethods, lifecycle);
  // The Secure address screen (secureAddress.get / .set) over the https listener and its certificate owner.
  registerSecureAddressGatewayMethods(runtime.runtimeServices.gatewayMethods, {
    listener: lanHttps,
    config: runtime.configManager,
    tailscaleOrigin: () => activeTailscaleServeOrigin(),
    ...(config.serveToNetwork ? { serveToNetwork: config.serveToNetwork } : {}),
  });

  // A join that turned sharing on finishes after a restart: the daemon restarts itself through its service.
  // The same verbs serve the `/api/cluster/*` routes and the machine-group capabilities.
  const groupVerbs = config.clusterGroupVerbs
    ? withRestartForPendingGroupAction(config.clusterGroupVerbs, () => lifecycle.restartThroughService())
    : null;
  // capabilities.find and capabilities.run: every capability by need and by id, through this daemon's own dispatch and gate.
  // A nested call is described as the outer one was: the operator token from this machine stays the `local` credential.
  registerDaemonCapabilities(
    runtime.runtimeServices,
    daemonMethodCallOf(() => collaborators.controlPlaneHelper, getAuthToken),
    { clusterVerbs: () => groupVerbs, ...(config.places ? { places: config.places } : {}), users: runtime.userAuth },
  );
  // A group's machines share the secure address of the one that set it up (lan-https/group-share.ts).
  if (config.secureAddressGroup) {
    attachSecureAddressGroup(config.secureAddressGroup);
  }
  if (groupVerbs) collaborators.httpRouter.setClusterGroupVerbs(groupVerbs);

  // Relay reachability read through the SAME controller getRelayReachability()
  // returns, so an in-process surface and a client over the wire cannot
  // disagree about whether this daemon is reachable, see routes/relay.ts.
  registerRelayGatewayMethods(runtime.runtimeServices.gatewayMethods, getRelayReachability, ops.relayCodes, (url) => {
    // relay.enabled also backs the relay-connect capability; the settings subscriptions below start the registration.
    const current = String(runtime.configManager.get('relay.url') ?? '').trim();
    if (url === undefined && current.length === 0) return false;
    if (url !== undefined && url !== current) runtime.configManager.set('relay.url', url);
    if (runtime.configManager.get('relay.enabled') !== true) runtime.configManager.set('relay.enabled', true);
    return true;
  });

  collaborators.httpRouter.setDaemonStatusProviders({
    // Update/crash receipts, and which node currently reads the inbox.
    peekReceipts: peekDaemonReceipts,
    acknowledgeReceipts: acknowledgeDaemonReceipts,
    collectClusterStatus: () => clusterCoordinator.status(),
    // The artifact's own release version, when this host ships one. Reported
    // beside the platform build rather than instead of it.
    buildVersion: () => config.updateArtifact?.version ?? null,
  });

  // Wire AgentTaskAdapter to the RuntimeEventBus so task records reach terminal states on agent finish.
  const agentTaskAdapter = new AgentTaskAdapter(runtime.runtimeStore);
  const agentTaskAdapterUnsub = agentTaskAdapter.attachRuntimeBus(runtime.runtimeBus);
  agentTaskAdapter.reconcileOnRestart(); // marks tasks running at startup as aborted after daemon restart
  ops.attachAgentTaskAdapter(agentTaskAdapter);
  // Background processes the daemon's turns start are task rows from start to exit.
  const processTaskAdapterUnsub = new ProcessTaskAdapter(runtime.runtimeStore, runtime.runtimeServices.processManager)
    .attach({ sessionId: 'daemon' });

  configureDaemonSessionContinuation({
    sessionBroker: runtime.sessionBroker,
    trySpawnAgent: (spawnInput, logLabel, sessionId) => ops.trySpawnAgent(spawnInput, logLabel, sessionId),
    queueSurfaceReplyFromBinding: (binding, replyInput) => collaborators.surfaceDeliveryHelper.queueSurfaceReplyFromBinding(binding, replyInput),
    modelCandidates: () => runtime.runtimeServices.providerRegistry.listModels(),
    // The continuation reaches the same gate the inbound message did.
    surfaceActionHelper: collaborators.surfaceActionHelper,
    configReader: runtime.configManager,
    // While the daemon takes no new work a message is not read either: it is read once, after the restart.
    hasFreeAgentSlot: () => collaborators.workAdmission.open && runtime.agentManager.hasFleetCapacity(),
  });

  runtime.distributedRuntime.attachRuntime({
    sessionBridge: runtime.sessionBroker,
    approvalBridge: runtime.approvalBroker,
    automationBridge: runtime.automationManager,
    eventPublisher: (event, payload) => {
      runtime.controlPlaneGateway.publishEvent(event, payload);
    },
  });
  completeGatewayScopePolicyBootstrap(runtime.gatewayMethods);

  return {
    collaborators,
    channelHealth,
    clusterCoordinator,
    lifecycle,
    agentTaskAdapter,
    agentTaskAdapterUnsub,
    processTaskAdapterUnsub,
  };
}
