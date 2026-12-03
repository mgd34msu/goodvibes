import { buildAgentConfigRouting } from '../config/daemon-config-routing.ts';
import { randomUUID } from 'node:crypto';
import { createCodemodeImageGenerator, ToolRegistry, type registerAllTools } from '@goodvibes/engine/platform/platform/tools';
import type { ConversationManager } from '@goodvibes/engine/platform/platform/core';
import { composeTurnTools, programProjectFacilities } from '@goodvibes/engine/platform/platform/agents';
import { controlSurfacesFor } from './control-surfaces.ts';
import { installAgentToolPolicyGuard } from '../tools/agent-tool-policy-guard.ts';
import { agentBrowserProfileRoot, agentBrowserScreenshotRoot, agentBrowserToolBackend } from './agent-browser.ts';
import { connectedHostGoogleCalendar } from '@goodvibes/engine/terminal-shell/agent-turn/google-tool';
import { getOutwardApprovalStore, OUTWARD_APPROVAL_GESTURE } from '@goodvibes/engine/terminal-shell/agent-turn/outward-approvals';
import { registerAgentTurnTools } from '@goodvibes/engine/terminal-shell/agent-turn/hosted-turn';
import { AGENT_PLATFORM_TOOL_ADMISSION, decorateAgentWorkerRegistry as decorateAgentTurnWorkerRegistry } from '@goodvibes/engine/terminal-shell/agent-turn/read-modes';
import { type GoogleToolWiringDeps } from '@goodvibes/engine/terminal-shell/agent-turn/google-wiring';
import { wrapAgentContextToolForAgentPolicy } from '../tools/agent-context-policy.ts';
import { createDaemonExpectationClient } from '@goodvibes/engine/terminal-shell/agent-turn/session-expectations';
import { connectedHostFamilyRemote } from '@goodvibes/engine/terminal-shell/agent-turn/family-remote';
import { compactRegisteredToolDefinitions } from '../tools/tool-definition-compaction.ts';
import { GOODVIBES_AGENT_SURFACE_ROOT } from '../config/surface.ts';
import type { ConfigManager } from '@goodvibes/engine/platform/platform/config';
import type { RuntimeServices } from './services.ts';
import { readDaemonOperatorToken } from './daemon-operator-token.ts';
import { agentOwnerQuestions } from './client/owner-questions.ts';
import { createAgentDaemonVerbCaller } from './client/daemon-verbs.ts';
import { remoteTriggerOperations } from '@goodvibes/engine/platform/platform/triggers';
import type { ProtectedSourceOwner } from '@goodvibes/engine/platform/platform/security';
import { programNotices } from '@goodvibes/engine/terminal-shell/places';

/**
 * The main conversation's tool registry, composed exactly once, in one place:
 * the platform tools (with the daemon config
 * routing), the Agent's own tools, then the Agent's wrappers in order: the tool
 * policy guard, the execution-safety wrapper, and definition compaction. bootstrap-core.ts calls it for the live shell; the
 * exec refusal-and-kill test calls it too, so a reorder here is what that test
 * runs.
 */
export interface AgentToolRegistryDeps {
  /** The code-only owner for first-party local reads (the shipped Agent binds `services.localReadSourceOwner`). Search results are public URLs and need no owner. */
  readonly researchSourceOwner?: ProtectedSourceOwner;
  /** Native report-only opt-in, isolated from the general private-source owner. */
  readonly researchReportSourceOwner?: ProtectedSourceOwner;
  readonly services: RuntimeServices;
  readonly configManager: ConfigManager;
  readonly homeDirectory: string;
  /** The runtime session id, read fresh on every call. */
  readonly resolveSessionId: () => string;
  /** The active conversation manager for branch-scoped codemode store/load. */
  readonly resolveConversation?: (() => ConversationManager | undefined) | undefined;
}

export interface AgentToolRegistry {
  readonly toolRegistry: ToolRegistry;
  readonly fileCache: ReturnType<typeof registerAllTools>['fileCache'];
  readonly projectIndex: ReturnType<typeof registerAllTools>['projectIndex'];
  /** Flushes and stops the session key-value store; the host calls it at shutdown. */
  readonly dispose: ReturnType<typeof registerAllTools>['dispose'];
}

/**
 * The policy a spawned or background worker's registry gets, so a worker's
 * calls are decided by the same read modes and admission readers as the main
 * conversation's: agent-turn's one worker decoration, which a session the
 * daemon hosts for the Agent gives its workers too, with this process's view
 * of goodvibes_context. Definition compaction only shapes what the main model
 * sees, so it is left out.
 */
export function decorateAgentWorkerRegistry(registry: ToolRegistry): void {
  decorateAgentTurnWorkerRegistry(registry, wrapAgentContextToolForAgentPolicy);
}

export function composeAgentToolRegistry(deps: AgentToolRegistryDeps): AgentToolRegistry {
  const { services, configManager, homeDirectory, resolveSessionId } = deps;
  const toolRegistry = new ToolRegistry(services.permissionManager);
  // The one composition every turn has (agents/turn-composition.ts), in this process: this program's host facts, the
  // project's environment (this program's own, built once for the folder it runs in), and where the Agent differs
  // on purpose, stated: its storage root, its read and settings admission, its settings routing through the daemon,
  // and its own plan tool (registered with its turn tools below) in place of `work_plan`.
  const { fileCache, projectIndex, dispose } = composeTurnTools(toolRegistry, {
    project: programProjectFacilities(services, configManager),
    program: {
      surfaceRoot: GOODVIBES_AGENT_SURFACE_ROOT,
      // The read and settings admission every Agent registry is built with, a hosted Agent session's included.
      ...AGENT_PLATFORM_TOOL_ADMISSION,
      // Daemon-owned settings (surfaces.*, the control-plane binding, watchers,
      // pairing, retention) must be read and written through the daemon that owns
      // them, not through this process's own store. Without this the settings
      // tools silently fall back to the local file: a value written here would
      // configure nothing, and reading it back afterwards would report it unset.
      //
      // The daemon home is derived from THIS process's home rather than the
      // machine's, so a run rooted at a scratch home cannot reach a real daemon.
      // Only an explicit GOODVIBES_DAEMON_HOME overrides that.
      configRouting: buildAgentConfigRouting({ homeDir: homeDirectory }),
      ownPlanTool: true,
    },
    host: {
    hookDispatcher: services.hookDispatcher,
    // A model changing a hook is always put to the owner, whatever the mode or earlier answers.
    hookChangeGate: (request, { signal }) => services.permissionManager.checkHookChange(request, { signal }),
    // A delegation nothing the owner said settles, and the decision model could not read, is put to the owner in the ordinary approval prompt.
    delegationAsk: (question, { signal }) => services.permissionManager.askDelegation(question, { signal }),
    // find, repo_map and the agent tool apply the same per-file read decision the read tool gets.
    readAccessFilter: async (absolutePath) => (await services.permissionManager.readAccess(absolutePath, resolveSessionId())) === 'allow',
    // goodvibes_context reads Cloudflare tokens held in the secret store (the project's, above).
    // The query tool's questions go to the connected host's owner inbox; answers come back into this conversation.
    ownerQuestions: () => agentOwnerQuestions(services, { configManager, homeDirectory }, resolveSessionId),
    // The trigger tool works on the connected host's supervisor: the Agent leaves triggers to the daemon.
    triggers: remoteTriggerOperations(createAgentDaemonVerbCaller({ configManager, homeDirectory })),
    // and counts the daemon's own token as the Worker operator token, as the daemon's status route does.
    cloudflareAuthToken: () => readDaemonOperatorToken(homeDirectory),
    execPromptAnswerHandler: services.execPromptAnswerHandler,
    localhostFetchApproval: services.localhostFetchApproval,
    sandboxEscalationHandler: services.sandboxEscalationHandler,
    // None in the Agent (its work runs on the daemon): the agent tool hands a task over as work.
    ...(services.contractRunner ? { contractRunner: services.contractRunner } : {}),
    projectRoot: services.workingDirectory,
    // Task refs are owned by the REAL runtime session, read fresh on every call:
    // accepting a recovery snapshot reassigns runtime.sessionId in place, and a
    // value captured here would keep writing refs under the session the user
    // just left. Without this the task graph falls back to the shared legacy
    // namespace and nothing is keyed to a session that can be reaped.
    resolveSessionId,
    ...(deps.resolveConversation ? { resolveConversation: deps.resolveConversation } : {}),
    generateImage: createCodemodeImageGenerator(services.mediaProviders),
    // A keyed state file is reclaimed only once no saved conversation carries its session id.
    isSessionResumable: (sessionToken) => services.sessionManager.has(sessionToken),
    controlSurfaces: controlSurfacesFor(services),
    // ONE file cache and ONE project index for the process. registerAllTools
    // builds its own pair when none is passed, and then the file tools would read
    // an index the graph neither owns nor closes. Passing the graph's pair makes
    // the instance the tools read the instance the graph owns.
    fileCache: services.fileCache,
    projectIndex: services.projectIndex,
    fileUndoManager: services.fileUndoManager,
    modeManager: services.modeManager,
    processManager: services.processManager,
    agentManager: services.agentManager,
    agentMessageBus: services.agentMessageBus,
    archetypeLoader: services.archetypeLoader,
    webSearchService: services.webSearchService,
    channelRegistry: services.channelPlugins,
    remoteRunnerRegistry: services.remoteRunnerRegistry,
    workflowServices: services.workflow,
    sessionOrchestration: services.sessionOrchestration,
    sandboxSessionRegistry: services.sandboxSessionRegistry,
    workingDirectory: services.workingDirectory,
    configManager,
    runtimeBus: services.runtimeBus,
    providerRegistry: services.providerRegistry,
    toolLLM: services.toolLLM,
    serviceRegistry: services.serviceRegistry,
    // state mode=memory reads and writes the one memory store, through the connected host while it serves memory.
    memoryAccess: services.memorySpineClient,
    // Same holder instance `services.contextAccountingHolder` exposes, the
    // context_accounting tool registered here and the bind call bootstrap.ts
    // makes after constructing the Orchestrator (bindSessionContextAccounting)
    // must share ONE holder, otherwise the tool
    // would read an unbound holder of its own while the real source sits on a
    // different instance nothing reads.
    contextAccountingHolder: services.contextAccountingHolder,
    },
  });
  // The Agent tools a turn has wherever it runs, the same list a turn the daemon
  // hosts for the Agent registers (agent-turn's registerAgentTurnTools).
  registerAgentTurnTools(toolRegistry, {
    gatewayMethods: services.gatewayMethods,
    // The live conversation: a record the model adds through capability_run names it.
    sessionId: resolveSessionId,
    // The Agent's own calls: a write it makes for the owner presents its delegated credential.
    remote: connectedHostFamilyRemote({ configManager, homeDirectory: services.shellPaths.homeDirectory, actor: 'agent' }),
    shellPaths: services.shellPaths,
    artifactStore: services.artifactStore,
    notificationConfig: configManager,
    // The model's notify tool sends through the daemon's one webhook list (program-notices.ts), as the Agent's own notices do.
    webhookNotifier: programNotices,
    mediaProviders: services.mediaProviders,
    channelDeliveryRouter: services.channelDeliveryRouter,
    workPlan: services.workPlan,
    // The connected host the operator tools call, and the owner's mail address for signup aliases.
    settings: configManager,
    // The connected daemon's verification-mail book: it watches the mailbox, so a
    // signup alias opens its watch there and google mail.verification waits on it.
    // With no daemon reachable the accounts tool falls back to the session book.
    accountExpectations: createDaemonExpectationClient(services.daemonVerbs),
    // This process's own browser, built on the first call that needs one.
    browser: {
      browser: agentBrowserToolBackend({
        screenshotDirectory: agentBrowserScreenshotRoot(services.shellPaths.homeDirectory),
        profileRoot: agentBrowserProfileRoot(services.shellPaths.homeDirectory),
        homeDirectory: services.shellPaths.homeDirectory,
        destinationConfig: configManager,
      }),
      // A file: page is a local read, held to the same decision the read tool gets.
      readAccess: async (absolutePath) => (await services.permissionManager.readAccess(absolutePath, resolveSessionId())) === 'allow',
    },
    // The native Gmail/Calendar route (agent-turn's google-wiring.ts): this
    // process's stores, the adopted daemon's calendar when one is reachable, and
    // the owner's "approve" on a refused send (Waiting for you, Sends).
    google: {
      configManager: configManager as GoogleToolWiringDeps['configManager'],
      secretsManager: services.secretsManager,
      homeDirectory: services.shellPaths.homeDirectory,
      artifactStore: services.artifactStore,
      calendarHost: connectedHostGoogleCalendar({ configManager, homeDirectory: services.shellPaths.homeDirectory }),
      approvals: { store: getOutwardApprovalStore(), gesture: OUTWARD_APPROVAL_GESTURE },
    },
    memoryRegistry: services.memoryRegistry,
    memoryAccess: services.memorySpineClient,
    researchReportSourceOwner: deps.researchReportSourceOwner,
    researchSourceOwner: deps.researchSourceOwner,
    modelCompare: {
      modelCatalog: services.providerRegistry,
      providerRegistry: services.providerRegistry,
      applyModelRoute: async (registryKey, parentOptions, ownership) => {
        const previousModel = String(configManager.get('provider.model') ?? '').trim();
        const applied = await toolRegistry.executeNested(`model-route-${randomUUID()}`, 'settings',
          { action: 'set', key: 'provider.model', value: registryKey }, parentOptions, ownership);
        let verified = false;
        try { verified = applied.success && JSON.parse(applied.output ?? '{}').verifiedInOwningStore === true; } catch { /* Value-free refusal below. */ }
        if (!verified || configManager.get('provider.model') !== registryKey) throw new Error('Model route transition did not verify in its owning store.');
        return {
          ...(previousModel ? { previousModel } : {}),
          selectedModel: registryKey,
        };
      },
    },
  });
  installAgentToolPolicyGuard(toolRegistry);
  compactRegisteredToolDefinitions(toolRegistry);
  return { toolRegistry, fileCache, projectIndex, dispose };
}
