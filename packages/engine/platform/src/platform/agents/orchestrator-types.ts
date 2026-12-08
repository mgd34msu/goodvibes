import type { LocalhostFetchApproval } from '../runtime/permissions/localhost-fetch-approval.js';
import type { ToolRegistry } from '../tools/registry.js';
import type { ConfigManager } from '../config/manager.js';
import type { ConversationMessageSnapshot } from '../core/conversation.js';
import type { ProviderRegistry } from '../providers/registry.js';
import type { AgentMessageBus } from './message-bus.js';
import type { FileStateCache } from '../state/file-cache.js';
import type { ProjectIndex } from '../state/project-index.js';
import type { AgentRecord } from '../tools/agent/index.js';
import type { ToolLLM } from '../config/tool-llm.js';
import type { FeatureFlagManager } from '../runtime/feature-flags/manager.js';
import type { ProgressAudience } from './progress-audience.js';
import type { buildPerTurnKnowledgeInjection } from './turn-knowledge-injection.js';

/**
 * Conversation-snapshot bridge: where AgentOrchestrator forwards a running agent's
 * live conversation-snapshot accessor. In production this is AgentManager's
 * registerConversationSource/releaseConversationSource, wired post-
 * construction in runtime/services.ts (AgentOrchestrator is constructed
 * before AgentManager there, so this is a setter rather than a constructor
 * dependency, same pattern as setRuntimeBus).
 */
export interface AgentConversationSink {
  /** `source(last)` copies only the last `last` messages when given, the whole history otherwise. */
  readonly register: (agentId: string, source: (last?: number) => ConversationMessageSnapshot[]) => void;
  readonly release: (agentId: string) => void;
}

/**
 * Cooperative cancellation bridge: where AgentOrchestrator
 * looks up a per-agent AbortSignal registered by an orchestration engine's
 * work-item run. Same shape/wiring precedent as AgentConversationSink, a
 * setter rather than a constructor dependency, wired post-construction in
 * runtime/services.ts (production backing is
 * AgentManager.registerCancellationSignal/getCancellationSignal).
 */
export interface AgentCancellationSource {
  readonly get: (agentId: string) => AbortSignal | undefined;
}

export type AgentProviderRoutingPolicy = NonNullable<AgentRecord['routing']>;

export type ActiveModelRef = { id: string; provider: string; registryKey: string };

export type ResolvedAgentProviderRouting = {
  readonly requestedModelId: string;
  readonly providerSelection: NonNullable<AgentProviderRoutingPolicy['providerSelection']>;
  readonly providerFailurePolicy: NonNullable<AgentProviderRoutingPolicy['providerFailurePolicy']>;
  readonly providerId?: string | undefined;
  readonly providerOverride?: string | undefined;
  readonly fallbackModels: readonly string[];
};

/** A project's own facilities for the runs in its folder (see `projectFacilities`). */
export interface AgentProjectFacilities {
  readonly toolCallHooks?: { fire(event: import('../hooks/types.js').HookEvent): Promise<import('../hooks/types.js').HookResult> } | undefined;
  readonly overflowHandler?: import('../tools/shared/overflow.js').OverflowHandler | undefined;
  /** The project's own tool servers (its MCP files and the owner's), started under that project's trust. */
  readonly mcpRegistry?: import('../mcp/index.js').McpRegistry | undefined;
  /** Starts `mcpRegistry`'s servers on the `mcp` tool's first call; absent, they were started with the registry. */
  readonly mcpConnect?: (() => Promise<void>) | undefined;
  /** The project's checklist (`work_plan`), the same plan a terminal program in that folder keeps. */
  readonly workPlan?: import('../tools/work-plan/index.js').WorkPlanToolStore | undefined;
  /** The files the turns in this project changed (the record `/review` and the changed-files view read). */
  readonly changeTracker?: import('../sessions/change-tracker.js').SessionChangeTracker | undefined;
  /** After a run or turn in this project: a checkpoint of the project when its files changed (a no-op otherwise). */
  readonly afterTurn?: ((turn: AgentProjectTurn) => void) | undefined;
  /** A conversation session works in this project: its TURN_COMPLETED events are checkpointed in the project's store. */
  readonly bindSession?: ((sessionId: string) => void) | undefined;
  /** The project's hook dispatcher itself (its hooks file), for a turn engine that fires turn hooks and manages hooks. */
  readonly hookDispatcher?: import('../hooks/dispatcher.js').HookDispatcher | undefined;
  /** Resolves once the project's hooks file is read and its checkpoint store holds its baseline (never rejects). */
  readonly ready?: (() => Promise<void>) | undefined;
  /** The host's settings as a turn in this project reads them: the project as its working folder (config/project-view.ts). */
  readonly configManager?: ConfigManager | undefined;
  /** The feature gates as a turn in this project reads them: a gate whose state is a setting follows the project's layer. */
  readonly featureFlags?: Pick<FeatureFlagManager, 'isEnabled'> | undefined;
  /** The secret stores as a turn in this project reads them: the host's and the owner's, then the project's own. */
  readonly secretsManager?: Pick<import('../config/secrets.js').SecretsManager, 'get' | 'set' | 'getGlobalHome'> | undefined;
  /** The services a turn in this project reaches (`fetch`'s service sign-in), their credentials read from the project's secrets first. */
  readonly serviceRegistry?: import('../config/service-registry.js').ServiceRegistry | undefined;
  /**
   * The project's code index (the one a terminal program in that folder keeps), opened on first use while the code
   * index is switched on: what a turn's passive code context is read from, kept current after its edits. Undefined
   * while it is off.
   */
  readonly codeIndex?: (() => AgentProjectCodeIndex | undefined) | undefined;
  /** The project's hooks file in its dispatcher (runtime/project-environment.ts), for a composition that lends it on. */
  readonly hookWorkbench?: import('../hooks/workbench.js').HookWorkbench | undefined;
  readonly hookActivityTracker?: import('../hooks/activity.js').HookActivityTracker | undefined;
  /**
   * The project's tool servers for a step of planned work that runs in a captured copy of the project: started inside
   * that copy by `connect` (on the step's first `mcp` call), under the project's trust, its calls decided for the
   * project. Released when the step's registry goes.
   */
  readonly capturedToolServers?: ((copyRoot: string) => {
    readonly mcpRegistry: import('../mcp/index.js').McpRegistry; connect(): Promise<void>; release(): Promise<void>;
  }) | undefined;
}

/** What a turn asks its environment for its knowledge with. */
export interface AgentTurnKnowledgeInput {
  /** The message this turn answers. */
  readonly task: string;
  readonly conversationTail: Parameters<typeof buildPerTurnKnowledgeInjection>[0]['conversationTail'];
  /** Records given on this conversation's earlier turns, not given again. */
  readonly alreadyInjectedIds: readonly string[];
  readonly turn: number;
  /** The model's context window in tokens (0: unknown); the block takes at most 3% of it. */
  readonly contextWindow: number;
}

/** The knowledge block of one turn and the records it gave. */
export interface AgentTurnKnowledge {
  readonly block: string;
  readonly injectedIds: readonly string[];
}

/** A project's code index as its turns read it and keep it current. */
export interface AgentProjectCodeIndex {
  readonly source: import('./turn-knowledge-injection.js').TurnCodeIndexSource;
  readonly reindex: Pick<import('../state/code-index-reindex.js').CodeIndexReindexScheduler, 'onToolExecuted'>
    & Partial<Pick<import('../state/code-index-reindex.js').CodeIndexReindexScheduler, 'schedule'>>;
}

/** One finished turn or run in a project, for its checkpoint. */
export interface AgentProjectTurn {
  readonly sessionId?: string | undefined;
  readonly turnId?: string | undefined;
  readonly agentId?: string | undefined;
}

/**
 * A turn's environment in one project (see AgentOrchestrator.acquireTurnEnvironment): the tool registry rooted in the
 * project, the project's hooks for its tool calls, and the after-turn step (checkpoint). Release it when the turn ends.
 */
export interface AgentTurnEnvironment {
  readonly workingDirectory: string;
  readonly registry: ToolRegistry;
  readonly toolCallHooks?: AgentProjectFacilities['toolCallHooks'];
  /** The project's own hook dispatcher, for a turn engine that fires its turn's hooks itself (a core Orchestrator). */
  readonly hookDispatcher?: AgentProjectFacilities['hookDispatcher'];
  /** Resolves once the project's hooks file is read and its checkpoint baseline is taken: awaited before the turn's first tool call. */
  ready(): Promise<void>;
  /** The settings a turn engine there reads (the project as its working folder); absent, the host's own. */
  readonly configManager?: ConfigManager | undefined;
  /**
   * The knowledge a turn there is given before its first request, as a terminal conversation's turn is given it: the
   * owner's memory for this project and their own (never another project's), and the project's code context when the
   * code index is on. Null when passive knowledge is off or nothing cleared the relevance floor.
   */
  knowledge(input: AgentTurnKnowledgeInput): Promise<AgentTurnKnowledge | null>;
  /**
   * The project's own facilities (its tool servers, checklist, changed-files record, long-output folder, hooks), for a
   * turn that composes its own per-session registry (a hosted session) from them. Absent for the host's own folder.
   */
  readonly project?: AgentProjectFacilities | undefined;
  afterTurn(turn: AgentProjectTurn): void;
  release(): Promise<void>;
}

export type AgentOrchestratorToolDeps = {
  readonly fileCache: FileStateCache;
  readonly projectIndex: ProjectIndex;
  readonly workingDirectory: string;
  readonly surfaceRoot: string;
  readonly fileUndoManager: import('../state/file-undo.js').FileUndoManager;
  readonly modeManager: import('../state/mode-manager.js').ModeManager;
  readonly processManager: import('../tools/shared/process-manager.js').ProcessManager;
  readonly agentMessageBus: AgentMessageBus;
  /** The agent manager the sub-agents' agent and workflow tools spawn through (registerAllTools requires it). */
  readonly agentManager: import('../tools/agent/manager.js').AgentManager;
  /** Optional hosted CLI harness manager (`claude-code`, `codex`, `antigravity`, `opencode`, `acp`) for fleet & contract worker execution. */
  readonly hostedHarnesses?: import('../harnesses/manager.js').HostedHarnessManager | undefined;
  readonly webSearchService?: import('../web-search/index.js').WebSearchService | undefined;
  readonly channelRegistry?: import('../channels/index.js').ChannelPluginRegistry | null | undefined;
  readonly remoteRunnerRegistry?: import('../runtime/remote/index.js').RemoteRunnerRegistry | undefined;
  readonly knowledgeService?: import('../knowledge/index.js').KnowledgeService | undefined;
  readonly memoryRegistry?: import('../state/index.js').MemoryRegistry | undefined;
  /** The memory store a worker's `state mode=memory` uses (the host's memory spine); preferred over `memoryRegistry` (registerAllTools). */
  readonly memoryAccess?: import('../tools/state/memory-mirror.js').StateMemoryStore | undefined;
  /** True while memory is served by a connected host; without `memoryAccess` a worker's `state mode=memory` then fails instead of using a store the host does not serve. */
  readonly memoryRoutedOverWire?: (() => boolean) | undefined;
  /** The project work plan a worker's `work_plan` tool keeps (registerAllTools); absent, workers have no `work_plan`. */
  readonly workPlan?: import('../tools/work-plan/index.js').WorkPlanToolStore | undefined;
  /** The trigger supervisor a worker's `trigger` tool uses (registerAllTools); absent, workers have no `trigger` tool. */
  readonly triggers?: import('../triggers/manager.js').TriggerManager | import('../triggers/operations.js').TriggerOperations | undefined;
  /** The daemon's capabilities for its own turns (`capability_find`, `capability_run`; registerAllTools); absent, none. */
  readonly capabilityTools?: import('../tools/capability/daemon-tools.js').DaemonCapabilityToolHost | undefined;
  /** Supplying it registers the `profile` capture tool. See registerAllTools. */
  readonly personalCapture?: import('../personal-capture/index.js').PersonalCaptureHolder | undefined;
  readonly codeIndex?: import('./turn-knowledge-injection.js').TurnCodeIndexSource | undefined;
  readonly memoryEmbeddingRegistry?: import('../state/memory-embeddings.js').MemoryEmbeddingProviderRegistry | undefined;
  readonly isCodeInjectionSettingEnabled?: (() => boolean) | undefined;
  readonly codeIndexReindexScheduler?:
    | (Pick<import('../state/code-index-reindex.js').CodeIndexReindexScheduler, 'onToolExecuted'>
      & Partial<Pick<import('../state/code-index-reindex.js').CodeIndexReindexScheduler, 'schedule'>>)
    | undefined;
  /**
   * Additional per-tool-execution tap (e.g. CI auto-watch minting); composed with the reindex scheduler, never blocking.
   * `turn.project` is the project folder the run works in (absent for a run in the host's own folder, which is no project).
   */
  readonly toolExecutionObserver?:
    | ((toolName: string, args: Record<string, unknown>, success: boolean, turn: { readonly project?: string | undefined }) => void)
    | undefined;
  readonly resolveConversation?: (() => import('../core/conversation.js').ConversationManager | undefined) | undefined;
  readonly generateImage?:
    | ((
        request: import('../media/index.js').MediaGenerationRequest,
        lifetime?: { readonly signal?: AbortSignal | undefined },
      ) => Promise<import('../media/index.js').MediaGenerationResult>)
    | undefined;
  /** The contract runner's agent-loop seams (`runner.hooks()`), passed into every run context; see AgentOrchestratorRunContext.contractHooks. Absent where no contracts run. */
  readonly contractHooks?: import('../contract/agent-hooks.js').ContractAgentHooks | undefined;
  /** The owner inbox a spawned agent's `query` tool leaves questions in (registerAllTools); absent, it has no `query`. */
  readonly ownerQuestions?: import('../tools/query/index.js').QuestionInbox | (() => import('../tools/query/index.js').QuestionInbox) | undefined;
  /** The conversation each call belongs to, for a registry every web chat and run of a project shares (registerAllTools). */
  readonly turnSessionId?: (() => string | undefined) | undefined;
  /** Starts the contracts the agent and workflow tools hand work to (registerAllTools). */
  readonly contractRunner?: Pick<import('../contract/runner.js').ContractRunner, 'start' | 'list' | 'get'> | null | undefined;
  /** The artifact store a native request's files are read from, for the agents that do its work. */
  readonly artifacts?: Pick<import('../companion/companion-chat-attachments.js').CompanionChatArtifactStore, 'readContent'> | undefined;
  readonly sessionOrchestration: import('../sessions/orchestration/index.js').CrossSessionTaskRegistry;
  readonly archetypeLoader?: import('./archetypes.js').ArchetypeLoader | undefined;
  readonly configManager?: ConfigManager | undefined;
  readonly providerRegistry?: ProviderRegistry | undefined;
  readonly providerOptimizer?: import('../providers/optimizer.js').ProviderOptimizer | undefined;
  readonly toolLLM?: ToolLLM | undefined;
  readonly serviceRegistry?: import('../config/service-registry.js').ServiceRegistry | undefined;
  readonly secretsManager?:
    | Pick<import('../config/secrets.js').SecretsManager, 'get' | 'set' | 'getGlobalHome'>
    | null
    | undefined;
  /** The daemon's own auth token reader; a worker's goodvibes_context Cloudflare status counts it as the Worker-to-daemon operator token, as the daemon's routes do. */
  readonly cloudflareAuthToken?: (() => string | null) | undefined;
  readonly featureFlags?: Pick<FeatureFlagManager, 'isEnabled'> | null | undefined;
  readonly overflowHandler?: import('../tools/shared/overflow.js').OverflowHandler | undefined;
  readonly sandboxSessionRegistry: import('../runtime/sandbox/session-registry.js').SandboxSessionRegistry;
  readonly workflowServices: ReturnType<typeof import('../tools/workflow/index.js').createWorkflowServices>;
  /**
   * Fires the tool hooks for background and contract-unit calls, as for the main session.
   * Kept apart from `hookDispatcher` so the workers' tools do not gain hook management.
   */
  readonly toolCallHooks?: { fire(event: import('../hooks/types.js').HookEvent): Promise<import('../hooks/types.js').HookResult> } | null | undefined;
  /**
   * What a run in another project folder than `workingDirectory` uses in place of the host's own: that project's
   * hooks (its hooks file, fired for the runs there) and where its long tool output is kept. The host builds each
   * project's once, on first use, and hands the same back after; absent, such a run fires no hooks of the host's folder.
   */
  readonly projectFacilities?: ((workingDirectory: string) => AgentProjectFacilities) | undefined;
  /**
   * No registry of this folder is kept any more (its last idle one let go, IDLE_REGISTRIES_KEPT): the host may let the
   * folder's project facilities go too (its tool servers stopped, its checkpoint store closed); they are built again on
   * the next run there.
   */
  readonly releaseProjectFacilities?: ((workingDirectory: string) => void) | undefined;
  /**
   * The host's own folder is a project (a project's Work graph, rooted in that project): its turns and runs there take
   * that project's facilities as any other project's do, instead of the host's own. Absent: the host's folder is its own.
   */
  readonly ownFolderIsProject?: boolean | undefined;
  /**
   * Where the host keeps the run records (agent journals, run state) of a run working in `workingDirectory`, when not in
   * its own folder: the daemon keeps them under its records root, one folder per project, so a daemon run never writes
   * them in the daemon's own folder. Absent: the host's own folder (a terminal program's is its project).
   */
  readonly runRecordsRootOf?: ((workingDirectory: string) => string) | undefined;
  /** The host has no terminal screen (the daemon): every run is told so in one line. */
  readonly screenless?: boolean | undefined;
  readonly permissionManager?:
    | Pick<
        import('../permissions/manager.js').PermissionManager,
        'checkDetailed' | 'check' | 'readAccess' | 'passesBoundary'
      > & Partial<Pick<import('../permissions/manager.js').PermissionManager, 'prepareAutonomousOwner' | 'admitAutonomous' | 'autonomousPreparation'>>
    | undefined;
  /**
   * Settable holder for the context_accounting tool's session source. Threaded
   * through so the tool is registered on the shared roster; the interactive
   * session binds its Orchestrator-backed source after construction.
   */
  readonly contextAccountingHolder?: import('../tools/context-accounting/index.js').ContextAccountingHolder | undefined;
  /**
   * Broker a per-command exec-sandbox host-access escalation through the
   * approval broker before the command runs. Threaded to registerAllTools so
   * the exec tool's sandbox raises named escalation asks. Omitted → escalations
   * are not asked (today's behavior).
   */
  readonly sandboxEscalationHandler?: import('../runtime/permissions/sandbox-escalation-wiring.js').ExecSandboxEscalationHandler | undefined;
  /**
   * Broker the one-tap "allow localhost fetches for this project" ask through
   * the approval broker. Threaded to registerAllTools so the fetch tool can
   * ask once and persist the per-project approval. Omitted → unapproved
   * localhost fetches are refused with an honest reason.
   */
  readonly localhostFetchApproval?: LocalhostFetchApproval | undefined;
  /** Reports each contained (sandboxed) command run for the announce-once containment receipt. */
  readonly onSandboxedRun?: (() => void) | undefined;
  /**
   * Whether a worker's exec REQUIRES the boundary. Reaches every worker
   * registry through registerAllTools; omitted → the host fallback, as a
   * terminal composes it. A daemon-hosted composition states it so a worker
   * spawned by a hosted turn is held to the same posture as the turn.
   */
  readonly execContainment?: import('../tools/exec/containment.js').ExecContainmentRequirement | undefined;
  /**
   * Where daemon-owned settings are read and written. Without it a worker's
   * settings tool writes such a key into the local file, reports success and
   * configures nothing. See registerAllTools.
   */
  readonly configRouting?: import('../tools/goodvibes-runtime/config-routing.js').ConfigRoutingOptions | undefined;
  /**
   * Lets a product install its own wrappers on each worker registry once its
   * tools are registered, so the restrictions it puts on its main conversation
   * are not bypassed by delegating. The wrappers must not need the owner's
   * last message: a worker has none. A throw fails the registry build.
   */
  readonly decorateRegistry?: ((registry: ToolRegistry) => void) | undefined;
  /**
   * The admission policies the main registry's read and settings tools are
   * built with. A product whose decorateRegistry installs the admitted-read or
   * admitted-settings wrapper must pass the same policy here: the wrapper
   * refuses every call that has no input projector, and only the matching
   * policy registers one.
   */
  readonly readAdmissionPolicy?: 'agent-main-conversation' | undefined;
  readonly settingsAdmissionPolicy?: 'agent-main-conversation' | undefined;
  /**
   * The surface the agent being started was spawned for, when it is not this
   * host's own: asked once per run, inside the spawning turn's execution
   * context (the agent manager runs every agent, a woken one included, under
   * the mode owner of the turn that spawned it). Undefined for a run, or
   * absent: the host's own worker registry, as before.
   */
  readonly workerSurface?: (() => AgentWorkerSurface | undefined) | undefined;
  /**
   * Broker an exec PTY terminal-prompt answer through the approval broker
   * while the command keeps running. Threaded to registerAllTools so the exec
   * tool can answer prompts (host-key confirmations, credential asks) instead
   * of hanging to timeout. Omitted → the PTY path is not engaged.
   */
  readonly execPromptAnswerHandler?:
    | ((
        ask: import('../tools/exec/interactive.js').ExecPromptAsk,
      ) => Promise<import('../tools/exec/interactive.js').ExecPromptAnswer>)
    | undefined;
};

/**
 * How a worker is built for a session of another product than the host's
 * (a session the daemon hosts for the GoodVibes Agent): the registry options
 * and decoration that product's own process builds its workers with, so a
 * worker such a session spawns is held to the same policy, tool set and
 * admission as one that product spawns itself. Each field applies on top of
 * the host's worker options; an absent field leaves the host's.
 */
export interface AgentWorkerSurface {
  /** Names the surface. Worker registries are kept per working directory and surface. */
  readonly id: string;
  /** The surface's own state root (`.goodvibes/<surface>/`) for the worker's tools. */
  readonly surfaceRoot?: string | undefined;
  /** Where the worker's settings tools read and write (a client-owned key goes to the surface's own file). */
  readonly configRouting?: import('../tools/goodvibes-runtime/config-routing.js').ConfigRoutingOptions | undefined;
  /** The admission the surface builds its workers' `read` and `goodvibes_settings` with. */
  readonly readAdmissionPolicy?: 'agent-main-conversation' | undefined;
  readonly settingsAdmissionPolicy?: 'agent-main-conversation' | undefined;
  /** The surface's own worker decoration, installed after the host's `decorateRegistry`. A throw fails the registry build. */
  readonly decorateRegistry?: ((registry: ToolRegistry) => void) | undefined;
}

export interface AgentOrchestratorEmitterCallbacks {
  readonly emitterContext: (agentId: string) => import('../runtime/emitters/index.js').EmitterContext;
  readonly emitAgentProgress: (recordId: string, progress: string, audience: ProgressAudience) => void;
  readonly emitAgentStarted: (recordId: string) => void;
  readonly emitAgentCancelledEvent: (recordId: string, reason: string) => void;
  readonly emitAgentFailedEvent: (recordId: string, error: string, durationMs: number) => void;
  readonly emitAgentCompletedEvent: (
    recordId: string,
    durationMs: number,
    output: string,
    toolCallsMade: number,
    usage: AgentRecord['usage'] | undefined,
  ) => void;
}
