import { REGULAR_KNOWLEDGE_DB_FILE, prepareConfiguredProjectContext } from '@goodvibes/engine/platform/platform/knowledge';
import { declareUnmarkedWorkIsOwners } from '@goodvibes/engine/platform/platform/security';
import { initialTerminalRuntimeFields } from '@goodvibes/engine/terminal-shell/bootstrap-primitives';
import { agentVerificationRefusal, onProgramRegistrationRefused, setProgramCallContext } from '@goodvibes/engine/platform/platform/runtime/client';
import { resolveConnectedHost } from '@goodvibes/engine/terminal-shell/agent-turn/connected-host-client';
import { shortCheckpointId } from '@goodvibes/engine/terminal-shell/recovery-commands';
import { projectAgentToolDependencies } from '@goodvibes/engine/terminal-shell/bootstrap-command-context';
import {
  createTerminalFeatureFlags,
  disposeTerminalFeatureFlags,
  createTerminalEventState,
  initializeTerminalMemory,
  seedTerminalSession,
} from '@goodvibes/engine/terminal-shell/bootstrap-primitives';
import {
  initializeTerminalCatalog,
  seedTerminalControlPlane,
  attachTerminalRuntimeBindings,
} from '@goodvibes/engine/terminal-shell/bootstrap-runtime-bindings';
import { createTerminalRenderScheduler } from '@goodvibes/engine/terminal-shell/render-scheduler';
import { createBootstrapInboundInputPoller, type SessionInboundInputPoller } from '@goodvibes/engine/terminal-shell/session-inbound-inputs';
import { handOverLiveSession } from '@goodvibes/engine/terminal-shell/session-handover';
import type { OwnerInputRoute } from '@goodvibes/engine/terminal-shell/companion-input';
import { ConversationManager } from '../core/conversation';
import { publishToSharedFeed } from '../core/notices.ts';
import { getSharedNotificationFeed } from '../core/notifications-feed.ts';
import { registerSessionConversation, unregisterSessionConversation } from './conversation-rewind-port.ts';
import { noSandboxStartupLine, SelectionManager } from '@goodvibes/engine/terminal-shell';
import { logger } from '@goodvibes/engine/platform/platform/utils';
import { createCodemodeImageGenerator } from '@goodvibes/engine/platform/platform/tools';
import { repositoryTrustNotice } from '@goodvibes/engine/platform/platform/runtime/operations';
import { HooksFileAwaitingTrustError } from '@goodvibes/engine/platform/platform/hooks';
import { existingGoogleConnectionOwner } from '@goodvibes/engine/platform/platform/google';
import { installCloudflareAccessFetch } from '@goodvibes/engine/platform/platform/cloudflare';
import { getConfiguredSystemPrompt } from '../config/index.ts';
import type { DaemonWritePress } from '@goodvibes/engine/platform/platform/config';
import { buildAgentConfigRouting, installAgentDaemonConfigClient } from '../config/daemon-config-routing.ts';
import { installAgentDaemonCredentialsClient } from '../config/daemon-credential-routing.ts';
import { AGENT_PLATFORM_TOOL_ADMISSION } from '@goodvibes/engine/terminal-shell/agent-turn/read-modes';
import { getProviderIdFromModel } from '@goodvibes/engine/terminal-shell/agent-turn/provider-model';
import { resolveConnectedHostAddress } from '@goodvibes/engine/terminal-shell/agent-turn/connected-host-dial';
import { ToolRegistry } from '@goodvibes/engine/platform/platform/tools';
import { registerAllTools } from '@goodvibes/engine/platform/platform/tools';
import type { PermissionManager } from '@goodvibes/engine/platform/platform/permissions';
import { readDaemonOperatorToken } from './daemon-operator-token.ts';

import { Compositor } from '../renderer/compositor.ts';
import type { PermissionRequestHandler } from '@goodvibes/engine/platform/platform/permissions';
import type { SystemMessageRouter } from '../core/system-message-router.ts';
import type { ConversationFollowUpItem } from '@goodvibes/engine/platform/platform/core';
import type { MutableRuntimeState } from '@/runtime/index.ts';
import type { BootstrapOptions } from './context.ts';
import { RuntimeEventBus } from '@/runtime/index.ts';

import { type RuntimeStore } from '@goodvibes/engine/platform/platform/runtime/state';
import { ForensicsCollector, ForensicsRegistry } from '@/runtime/index.ts';
import { generateUserSessionId } from '@/runtime/index.ts';
import { loadBootstrapSystemPrompt, syncConfiguredServices } from '@/runtime/index.ts';
import { registerBootstrapHookBridge } from '@/runtime/index.ts';
import { createRuntimeServices, type RuntimeServices } from './services.ts';
import { createHostPowerSeam } from '@goodvibes/engine/platform/platform/power';
import { summarizeError } from '@goodvibes/engine/platform/platform/utils/native-error-summary';
import { createUiRuntimeServices, type UiRuntimeServices } from './ui-services.ts';
import { getTerminalSize } from '../shell/terminal-size.ts';
import { composeAgentToolRegistry, decorateAgentWorkerRegistry } from './agent-tool-registry.ts';
import { agentOwnerQuestions, wireOwnerQuestionSessions } from './client/owner-questions.ts';
import { GOODVIBES_AGENT_SURFACE_ROOT } from '../config/surface.ts';
import { registerAgentRuntimeEvents } from './agent-runtime-events.ts';
import { installAgentOrchestratorDependencies } from './agent-orchestrator-deps.ts';
import { moveLiveSession, type LiveSessionBindingDeps } from './live-session-binding.ts';
import { createStartupNotices, type StartupNotices } from './startup-notices.ts';

export interface BootstrapCoreState {
  readonly userSessionId: string;
  readonly runtimeBus: RuntimeEventBus;
  readonly store: RuntimeStore;
  readonly services: RuntimeServices;
  readonly uiServices: UiRuntimeServices;
  readonly conversation: ConversationManager;
  readonly compositor: Compositor;
  readonly selection: SelectionManager;
  readonly toolRegistry: ToolRegistry;
  readonly fileCache: ReturnType<typeof registerAllTools>['fileCache'];
  readonly projectIndex: ReturnType<typeof registerAllTools>['projectIndex'];
  readonly permissionManager: PermissionManager;
  readonly forensicsCollector: ForensicsCollector;
  readonly forensicsRegistry: ForensicsRegistry;
  readonly runtime: MutableRuntimeState;
  readonly bootstrapUnsubs: Array<() => void | Promise<void>>;
  readonly runtimeUnsubs: Array<() => void>;
  readonly permissionPromptRef: { requestPermission: PermissionRequestHandler };
  readonly systemMessageRouterRef: { value: SystemMessageRouter | null };
  readonly conversationFollowUpRef: { value: ((item: ConversationFollowUpItem) => void) | null };
  /**
   * Mutable ref patched by bootstrap.ts after the Orchestrator is constructed:
   * the path an input another surface queued for this session takes into the
   * conversation as a real turn.
   */
  readonly orchestratorHandleUserInputRef: { value: OwnerInputRoute | null };
  /** Inbound steer and follow-up delivery; dormant until bootstrap.ts activates it on adopting the connected host. */
  readonly sessionInboundInputs: SessionInboundInputPoller;
  /** Delivers boot-time faults held until the message router exists. */
  readonly startupNotices: StartupNotices;
  readonly requestRender: () => void;
  readonly setRenderRequest: (fn: () => void) => void;
  readonly runtimeSessionIdRef: { value: string };
}

import { attachRuntimeNotifications } from '@goodvibes/engine/platform/platform/integrations';
import { programNotices } from '@goodvibes/engine/terminal-shell/places';

/**
 * The runtime state object of an Agent process. Its `sessionId` is not a plain
 * field: everything keyed to the live session id (the ref the checkpoint,
 * task-ref and anchor seams read, the hosted-session set, the rewind registry
 * and host, and the daemon spine) follows an assignment.
 */
export function composeAgentRuntimeState(
  configManager: BootstrapOptions['configManager'],
  binding: LiveSessionBindingDeps<ConversationManager>,
  onSessionIdChanged?: ((sessionId: string) => void) | undefined,
): MutableRuntimeState {
  return {
    ...initialTerminalRuntimeFields(
      configManager,
      getProviderIdFromModel,
      () => loadBootstrapSystemPrompt(configManager) || getConfiguredSystemPrompt(configManager) || '',
    ),
    get sessionId() {
      return binding.ref.value;
    },
    set sessionId(value: string) {
      const previous = binding.ref.value;
      moveLiveSession(binding, value);
      if (value !== previous) onSessionIdChanged?.(value);
    },
  };
}

export async function initializeBootstrapCore(
  stdout: NodeJS.WriteStream,
  options: BootstrapOptions,
): Promise<BootstrapCoreState> {
  const workingDir = options.workingDir;
  const homeDirectory = options.homeDirectory;
  const configManager = options.configManager;
  // This program is the person at their own keyboard: work in it that no turn or mark names is theirs (unknown is someone
  // else's everywhere else, the daemon included: security/turn-input-party.ts).
  declareUnmarkedWorkIsOwners();
  // The daemon's one knowledge store, in the daemon's state folder (runtime/services.ts `knowledge: 'daemon'`).
  await prepareConfiguredProjectContext(configManager, workingDir, REGULAR_KNOWLEDGE_DB_FILE, { activate: true, inDaemonStateFolder: true });

  // Gate states derive from domain settings keys (behavior.*, sandbox.*, ...);
  // the featureFlags config category no longer exists. The live bridge keeps
  // config.set changes on those keys flowing into the manager afterwards.
  const featureFlags = createTerminalFeatureFlags(configManager);

  const userSessionId = `user-${generateUserSessionId()}`;
  // Declared here, before createRuntimeServices, so the checkpoint manager can be
  // handed a live session-id resolver at construction time. Its value starts as
  // the bootstrap user session id and is advanced to the real runtime session id
  // below (see runtimeSessionIdRef.value = runtime.sessionId). Because the
  // resolver is consulted at the moment each automatic snapshot fires, not at
  // subscription time, reading .value through this closure keeps same-launch
  // checkpoints stamped with whatever session id is current when the turn ends,
  // which is exactly the id the restore/rewind lookup filters on.
  const runtimeSessionIdRef = { value: userSessionId };
  // Point the bus listener cap at runtime.eventBus.maxListeners before the
  // first bus exists, so every bus this process builds later uses it.
  const { runtimeBus, store, domainDispatch } = createTerminalEventState(configManager);
  let getConversationTitle = (): string | undefined => undefined;
  let ownerConversationMessages = (_sessionId: string): readonly object[] | undefined => undefined;
  const services = createRuntimeServices({
    configManager,
    featureFlags,
    runtimeBus,
    runtimeStore: store,
    getConversationTitle: () => getConversationTitle(),
    // A contract this session starts mid-turn sees the reads already in the
    // conversation, not only the ones the session file has caught up with.
    ownerConversationMessages: (sessionId) => ownerConversationMessages(sessionId),
    resolveSessionId: () => runtimeSessionIdRef.value || undefined,
    workingDir,
    homeDirectory,
    // The embedded interactive runtime IS the long-lived composition that owns
    // the sleep edge, it holds a LOCAL OS inhibitor for keep-awake /
    // idle-inhibit while the process lives. Opt into the real host power seam
    // here (createRuntimeServices otherwise defaults to the non-spawning
    // unavailable seam). Pinned by power-keep-awake-composition.test.ts.
    powerSeam: createHostPowerSeam(),
  });
  // Daemon-owned settings and credentials leave this process from here on. The
  // routing is installed at the INTERACTIVE boot rather than inside
  // createRuntimeServices, because that factory also runs for CLI subcommands,
  // readiness probes and unit tests, none of which should change how an
  // unrelated later write behaves. Cleared by services.dispose().
  installAgentDaemonCredentialsClient(services.daemonCredentialsClient);
  installAgentDaemonConfigClient(services.daemonConfigClient);
  // While the connected host is reachable it is the one writer of its own
  // settings: a daemon-owned key set anywhere in this process goes to it.
  const daemonConfigClient = services.daemonConfigClient;
  // A host on another machine keeps its own settings: they are read from it on
  // attach, and a write it cannot take is refused, never saved in this machine's file.
  configManager.attachDaemonRoute({
    reachable: () => daemonConfigClient.reachable(),
    thisMachine: () => daemonConfigClient.thisMachine(),
    describe: () => `the connected host at ${resolveConnectedHostAddress(configManager).baseUrl}`,
    snapshot: () => daemonConfigClient.snapshot(),
    // Who decided each write (the person's press, the gate's decision) goes with it, from the call site.
    write: (key, value, press) => daemonConfigClient.set(key, value, press),
    writeMany: (changes, press) => daemonConfigClient.setMany(changes, press),
    ...(daemonConfigClient.reset ? { reset: (key: string, press?: DaemonWritePress) => daemonConfigClient.reset!(key, press) } : {}),
    refused: (key, error) => logger.warn('The connected host refused a setting written from the Agent; the previous value is back', { key, error: summarizeError(error) }),
  });
  const providerRegistry = services.providerRegistry;
  let keybindingNotices: readonly string[] = [];
  initializeTerminalCatalog(providerRegistry, services.benchmarkStore, () => { keybindingNotices = services.keybindingsManager.loadFromDisk(); });
  seedTerminalControlPlane(domainDispatch, configManager);

  const {
    approvalBroker,
    hookDispatcher,
    hookWorkbench,
    memoryStore,
    // The register automation runs on. It is NOT the dispatch path any more,
    // inbound continuations reach the loop over services.sessionBroker, the wire
    // dispatch, but this process still creates its own session record in it so
    // an automation job targeting "the live session" finds one.
    automationSessionRegister: sharedSessionBroker,
  } = services;

  const stopRuntimeBindings = attachTerminalRuntimeBindings(services, runtimeBus, store, configManager);

  const forensicsRegistry = new ForensicsRegistry();
  const forensicsCollector = new ForensicsCollector(runtimeBus, forensicsRegistry);
  const policyRuntimeState = services.policyRuntimeState;
  const uiServices = createUiRuntimeServices(services, {
    forensicsRegistry,
  });

  const conversation = new ConversationManager(() => getTerminalSize(stdout).width);
  conversation.setConfigManager(configManager);
  // Every system notice is a /notifications entry in full (core/notices.ts); the transcript draws none and
  // nothing is drawn over the conversation: the status bar counts the unread ones (ctrl+n).
  conversation.setNoticeSink(publishToSharedFeed);
  getConversationTitle = () => conversation.title;
  ownerConversationMessages = (sessionId) => sessionId === runtimeSessionIdRef.value ? conversation.readMessagesInPlace() : undefined;

  const compositor = new Compositor(stdout);
  const selection = new SelectionManager();

  // The main conversation's tool registry: the platform tools, the Agent's own
  // tools, then its policy, in
  // that order (agent-tool-registry.ts). One function, so the exec
  // refusal-and-kill test drives exactly the chain a live turn uses.
  const { toolRegistry, fileCache, projectIndex, dispose: disposeToolRegistry } = composeAgentToolRegistry({
    services,
    configManager,
    homeDirectory,
    // Task refs are owned by the REAL runtime session, read fresh on every call.
    resolveSessionId: () => runtimeSessionIdRef.value,
    resolveConversation: () => conversation,
    researchReportSourceOwner: services.researchReportSourceOwner,
    // First-party local reads need no hosted screening: a code-only local owner, always bound.
    researchSourceOwner: services.localReadSourceOwner,
  });
  // The execution history records a tool that declares its effects by code, with no reading.
  services.bindToolDefinitions((name) => toolRegistry.definitionOf(name));
  // The permission gate is the graph's. services.permissionManager rides the
  // client raiser: the ask is posted to the daemon AND prompted here, and the
  // first real answer wins. The background-agent attribution that feeds the
  // fleet plane's `state: 'awaiting-approval'` is carried by the shared free
  // function the manager is built through, not by a local copy of that
  // mapping. Built before the orchestrator is handed its dependencies: the
  // platform's backgroundToolCallOwner() approves every call when the context has
  // no manager, so a spawned agent must never exist without one.
  const permissionManager = services.permissionManager;
  installAgentOrchestratorDependencies(
    services.agentOrchestrator,
    {
      ...projectAgentToolDependencies({ services, fileCache, projectIndex, configManager }),
      generateImage: createCodemodeImageGenerator(services.mediaProviders),
      // The Agent runs no contracts (its work runs on the daemon): its agents have no contract hooks.
      ...(services.contractRunner ? { contractHooks: services.contractRunner.hooks() } : {}),
      secretsManager: services.secretsManager,
      cloudflareAuthToken: () => readDaemonOperatorToken(homeDirectory),
      surfaceRoot: GOODVIBES_AGENT_SURFACE_ROOT,
      knowledgeService: services.agentKnowledgeService,
      // A spawned agent asks the owner in the same inbox; the answer comes back to this conversation.
      ownerQuestions: () => agentOwnerQuestions(services, { configManager, homeDirectory }, () => runtimeSessionIdRef.value),
      // The same daemon routing and restrictions the main registry has: a worker
      // must not write a daemon-owned key into the local file, or fetch, mutate
      // channels or MCP, and so on past what the main conversation may.
      configRouting: buildAgentConfigRouting({ homeDir: homeDirectory }),
      decorateRegistry: decorateAgentWorkerRegistry,
      // The worker registry gets the admitted read and settings wrappers from
      // decorateAgentWorkerRegistry; they refuse any call whose tool was built
      // without the matching admission policy's input projector.
      ...AGENT_PLATFORM_TOOL_ADMISSION,
    },
    permissionManager,
  );

  const bootstrapUnsubs: Array<() => void | Promise<void>> = [];
  // A saved session is handed the owner's answers that waited for it when it is opened; deleting it settles its questions.
  bootstrapUnsubs.push(wireOwnerQuestionSessions(services, { configManager, homeDirectory }, conversation, () => runtimeSessionIdRef.value));
  // A change of this session that another session's restore took back is said here, at this session's next turn:
  // a line in the conversation, and the model is told with that turn's first request.
  bootstrapUnsubs.push(services.workspaceCheckpointManager.followTakenBack(() => runtimeSessionIdRef.value,
    (line, forModel) => {
      conversation.addWorkspaceNotice(line);
      conversation.hostInstructions.set('workspace', forModel, { once: true, append: true });
    }, shortCheckpointId));
  bootstrapUnsubs.push(stopRuntimeBindings);
  bootstrapUnsubs.push(disposeToolRegistry);
  bootstrapUnsubs.push(() => disposeTerminalFeatureFlags(featureFlags));
  // D5 fix: stop the heartbeat watcher on shutdown so the setInterval is cleared.
  // Registered here (after declaration) rather than inside the watcher block above.

  await initializeTerminalMemory(memoryStore, bootstrapUnsubs);

  const {
    renderRequestRef,
    requestRender,
    dispose: disposeRenderScheduler,
  } = createTerminalRenderScheduler({
    onError: (error, delayed) =>
      logger.error((delayed ? 'Throttled' : 'Immediate') + ' render threw; next requestRender will reschedule', { error: String(error) }),
  });
  bootstrapUnsubs.push(disposeRenderScheduler);
  // The graph owns the prompt holder now: the ask seam reads through it, and
  // the seam is part of the composition. The renderer still patches
  // `requestPermission` onto this same object, so nothing about how a prompt is
  // installed changed, only where the object is declared.
  const permissionPromptRef = services.permissionPromptRef as { requestPermission: PermissionRequestHandler };
  const systemMessageRouterRef: { value: SystemMessageRouter | null } = { value: null };
  const startupNotices = createStartupNotices(() => systemMessageRouterRef.value);
  // A keybindings file that was skipped or overridden would otherwise leave a shortcut silently doing nothing.
  for (const notice of keybindingNotices) startupNotices.report(`[Startup] ${notice}`);
  // A decision log that had to start empty after damage is said on screen, not only in the log file.
  if (services.judgment.decisionLogNotice) startupNotices.report(`[Startup] ${services.judgment.decisionLogNotice}`);
  // Where this computer cannot prove the program to the daemon: said once, in one sentence. For the Agent it says its
  // own work is refused here and the way through (pair this computer as the owner's device), until it holds a key of
  // its own from that pairing.
  const unverifiedNotice = resolveConnectedHost({ configManager, homeDirectory }).source === 'pairing' ? undefined : agentVerificationRefusal();
  if (unverifiedNotice) startupNotices.report(`[Security] ${unverifiedNotice}`);
  // Where the daemon could not verify this program (something loaded into it): said on screen, with what to do.
  onProgramRegistrationRefused((why) => startupNotices.report(`[Security] ${why}`));
  // With no working sandbox, said once at start: what a model's command can then reach, and the control that turns
  // the sandbox on (no-sandbox-notice.ts).
  startupNotices.guard('Whether commands run in a sandbox could not be read', async () => {
    const line = await noSandboxStartupLine(configManager.get('sandbox.enabled'));
    if (line) startupNotices.report(line);
  });
  // A rejected load must be seen: later approval operations rethrow the same
  // error with no hint of the cause, and a discarded promise reaches only the log.
  startupNotices.guard(
    `Saved approvals could not be loaded from ${services.shellPaths.resolveProjectPath(GOODVIBES_AGENT_SURFACE_ROOT, 'control-plane', 'approvals.jsonl')}; approval requests will fail until the file is repaired or removed`,
    () => approvalBroker.start(),
  );
  // No Google connection is made in this process: connecting, a fresh consent and its repair are the daemon's work
  // (the Google tab of Mail, calendar and channels; capabilities google.connect, google.reauthorize). A request here that
  // meets no connection or a missing scope says which control does it.
  // The session's one Google connection (made when the google tool was
  // registered) refreshes once now, so a revoked grant is said at start rather
  // than by the first call that fails. Not connected says nothing.
  const googleConnection = existingGoogleConnectionOwner(services.secretsManager);
  if (googleConnection !== undefined) {
    startupNotices.guard('The Google account could not be checked', async () => {
      const check = await googleConnection.checkAtBoot();
      // The fact and the control that renews it: the consent is the daemon's work.
      if (check.needsReauthorization) startupNotices.report(`[Startup] ${check.detail} "Ask for consent again" on the Google tab of Mail, calendar and channels renews it.`);
    });
  }
  startupNotices.guard(
    `Saved sessions could not be loaded from ${services.shellPaths.resolveProjectPath(GOODVIBES_AGENT_SURFACE_ROOT, 'control-plane', 'sessions.json')}`,
    () => sharedSessionBroker.start(),
  );
  const conversationFollowUpRef: { value: ((item: ConversationFollowUpItem) => void) | null } = { value: null };
  const { unsubs: runtimeUnsubs } = registerAgentRuntimeEvents({
    runtimeBus,
    domainDispatch,
    getSystemMessageRouter: () => systemMessageRouterRef.value,
    queueConversationFollowUp: (item) => conversationFollowUpRef.value?.(item),
    requestRender,
    configManager,
    agentManager: services.agentManager,
    // The Agent runs no contracts: none are read, so no contract event is announced here.
    contractRunner: services.contractRunner ?? { get: () => null, list: () => [] },
    toolRegistry,
  });

  // bootstrap.ts patches orchestratorHandleUserInputRef.value after the Orchestrator
  // is constructed. Inputs another surface queued for this session on the
  // connected host (a steer from the web app, a companion or ntfy message, sent
  // as follow-ups) are collected by the inbound poller and run through it as real
  // turns; bootstrap.ts activates the poller when the host is adopted.
  const orchestratorHandleUserInputRef: {
    value: OwnerInputRoute | null;
  } = { value: null };
  const inboundInputs = createBootstrapInboundInputPoller({
    runtimeSessionIdRef,
    narrate: (text) => systemMessageRouterRef.value?.low(text),
    orchestratorHandleUserInputRef,
    runtimeBus,
    ownSurfaceId: 'surface:goodvibes-agent',
    // Another terminal ran `/session resume <id> --force` for this session: save it, let go, say so.
    onHandover: (sessionId) => {
      handOverLiveSession({
        sessionId,
        liveSessionId: () => runtime.sessionId,
        conversation,
        sessionManager: services.sessionManager,
        runtime,
        surface: services.surface,
        notify: (text) => systemMessageRouterRef.value?.high(text),
      });
    },
  });
  const sessionInboundInputs = inboundInputs.poller;
  runtimeUnsubs.push(inboundInputs.dispose);

  providerRegistry.startWatching(runtimeBus);

  // A workstream's start and ask come from its own record, so one started
  // before a restart is still announced by its request and real duration.
  const runtimeNotifications = {
    lookupContract: (contractId: string) => {
      const contract = services.contractRunner?.get(contractId);
      return contract ? { startedAt: contract.createdAt, name: contract.ask } : undefined;
    },
  };
  // This program's agents and work that end are announced through the daemon: its one webhook list and its Slack and
  // Discord notifier; a notice that fails lands in the daemon's failed list (program-notices.ts). This program keeps
  // no notifier and no failed list of its own.
  runtimeUnsubs.push(attachRuntimeNotifications(runtimeBus, (delivery, event) => programNotices.sendNotification(delivery, event), runtimeNotifications));

  // Requests to the daemon's Access-protected Cloudflare hostname present the
  // stored Access service token, so turning Access on does not lock this app out.
  runtimeUnsubs.push(installCloudflareAccessFetch(configManager, services.secretsManager));

  await syncConfiguredServices(domainDispatch.syncIntegration, services.serviceRegistry);

  // A bad hooks file must not stop the product from starting; it runs without file hooks until fixed.
  // One in a workspace the owner has not trusted waits for that trust, and the owner is told once.
  try {
    await hookWorkbench.loadAndApplyManagedHooks();
  } catch (err) {
    if (!(err instanceof HooksFileAwaitingTrustError)) logger.warn('agent hooks file not loaded; continuing without file hooks (non-fatal)', { error: summarizeError(err) });
  }
  const repositoryTrust = services.repositoryTrust;
  if (repositoryTrust) {
    void repositoryTrustNotice({
      trust: repositoryTrust,
      hooksFileWaiting: hookWorkbench.getAwaitingTrust(),
      heldMcpServers: () => services.mcpRegistry.heldForWorkspaceTrust(services.shellPaths),
    }).then((notice) => { if (notice) startupNotices.report(notice); },
      (error: unknown) => { logger.warn('folder trust notice not shown', { error: summarizeError(error) }); });
  }

  // The automation session register's record for a session: created for the
  // boot id here and for every id a resume or fork moves to (moveLiveSession).
  // A record that already exists is kept as it is.
  const openSessionRecord = (sessionId: string): void => {
    void sharedSessionBroker
      .createSession({
        id: sessionId,
        // The record's IDENTITY axis, and it has to be said out loud here.
        //
        // This call named neither `kind` nor `project`, so the broker fell back to
        // its documented defaults for an ungrounded create: `classifySessionOriginKind`
        // (session-broker-sessions.ts) maps a non-channel surface, this one is
        // 'service', to 'tui', and project defaults to 'unknown'. The local mirror
        // at ~/.goodvibes/agent/control-plane/sessions.json therefore filed every
        // agent session as kind:"tui" project:"unknown", while the spine
        // registration twenty lines below correctly filed the SAME session as
        // kind:'agent' with its real project. Two stores describing one session and
        // disagreeing about what it is: a fleet listing filtered on kind:"agent"
        // missed this process's own sessions, and one filtered on kind:"tui" claimed
        // terminal sessions that were never opened.
        //
        // The default was never wrong for what it knew, it is a fallback for a
        // caller that says nothing. Saying it is this call site's job.
        kind: 'agent',
        project: workingDir,
        title: 'GoodVibes Agent session',
        // Declares the session permission mode at creation time in the shared
        // metadata bag (ask-me, jev-decides, just-vibes, yolo, or the read-only plan posture).
        // Read-only declaration, the execution owner
        // itself always reads permissions.mode live off configManager, so this
        // does not change enforcement; it lets cross-session tooling see which
        // mode a session started under without re-deriving it.
        metadata: { source: 'goodvibes-agent', permissionMode: configManager.get('permissions.mode') },
        participant: {
          surfaceKind: 'service',
          surfaceId: 'surface:goodvibes-agent',
          displayName: 'GoodVibes Agent',
          lastSeenAt: Date.now(),
        },
      })
      .catch((err) => {
        logger.debug('session broker create session failed at bootstrap', { err });
      });
  };

  // A resume or fork assigns `runtime.sessionId` (terminal-shell session-resume
  // and session-workflow-commands); see composeAgentRuntimeState.
  const runtime = composeAgentRuntimeState(configManager, {
    ref: runtimeSessionIdRef,
    hostedSessions: services.hostedSessions,
    conversation,
    registerConversation: registerSessionConversation,
    unregisterConversation: unregisterSessionConversation,
    rewindHost: services.conversationRewindHost,
    spine: services.sessionSpineClient,
    project: workingDir,
    openSessionRecord: (sessionId) => openSessionRecord(sessionId),
  }, (sessionId) => { domainDispatch.syncSessionState({ conversationSessionId: sessionId }, 'runtime.session-id'); });
  runtimeSessionIdRef.value = userSessionId;
  // Register this process's live conversation so the composed daemon's
  // rewind.plan/apply verbs can serve conversation scope for this session
  // (see conversation-rewind-port.ts and services.ts's conversationRewindPort
  // wiring). Ported from goodvibes-tui's identical bootstrap-time call.
  registerSessionConversation(runtime.sessionId, conversation);
  // This process is now HOSTING that session. Four seams read this and nothing
  // else: inbound continuation dispatch polls it, the conversation-rewind host
  // answers "am I holding this?" from it, the trigger family's liveness check
  // reads it, and both "is anything busy" consumers count turns against it.
  services.hostedSessions.adopt(runtime.sessionId);
  // Offer this session's conversation to the daemon, and answer the questions it
  // asks about it. Without this a rewind touching a session hosted here got the
  // daemon's own empty registry answering "0 messages to drop", a confident
  // answer to a question it could not reach. Released at shutdown; a lapsed
  // lease reaches the same end state if this process dies first.
  services.conversationRewindHost.start(runtime.sessionId);
  openSessionRecord(runtime.sessionId);
  // The Agent's call context, carried on every call it makes to the daemon: its project folder and the conversation it
  // holds now (call-context.ts). The daemon never takes its own folder for a call that names none.
  // The registration each daemon it reaches issues it (call-context.ts `programCallHeadersFor`, kept in memory only) tells
  // it apart from the terminal app, a command line and a script that hold the same operator token: a remembered answer
  // and a conversation it registered are its own.
  setProgramCallContext({ program: 'agent', project: () => services.shellPaths.workingDirectory, sessionId: () => runtimeSessionIdRef.value });

  // Mirror the create into the daemon spine (fire-and-forget; the local
  // broker above stays the source of truth). kind:'agent' is the canonical record
  // identity; participant.surfaceKind stays 'service' (the TRANSPORT axis).
  services.sessionSpineClient.register({
    sessionId: runtime.sessionId,
    project: workingDir,
    title: 'GoodVibes Agent session',
  });
  // Debounced heartbeat off turn activity, coalesced to one wire call per window,
  // no title, reopen:false. Uses the ref so a resumed session id is followed.
  runtimeUnsubs.push(
    uiServices.events.turns.on('TURN_SUBMITTED', () => services.sessionSpineClient.heartbeat(runtimeSessionIdRef.value)),
    uiServices.events.turns.on('TURN_COMPLETED', () => services.sessionSpineClient.heartbeat(runtimeSessionIdRef.value)),
  );

  // The public client runtime already publishes PRESET_CHANGED for live settings.

  seedTerminalSession(domainDispatch, userSessionId, workingDir);

  runtimeUnsubs.push(
    ...registerBootstrapHookBridge({
      runtimeBus,
      hookDispatcher,
      runtime,
    }),
  );

  return {
    userSessionId,
    runtimeBus,
    store,
    services,
    uiServices,
    conversation,
    compositor,
    selection,
    toolRegistry,
    fileCache,
    projectIndex,
    permissionManager,
    forensicsCollector,
    forensicsRegistry,
    runtime,
    bootstrapUnsubs,
    runtimeUnsubs,
    permissionPromptRef,
    systemMessageRouterRef,
    startupNotices,
    conversationFollowUpRef,
    orchestratorHandleUserInputRef,
    sessionInboundInputs,
    requestRender,
    setRenderRequest: (fn) => {
      renderRequestRef.value = fn;
    },
    runtimeSessionIdRef,
  };
}
