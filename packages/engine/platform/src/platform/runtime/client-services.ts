/**
 * client-services.ts, the composition shape for a surface that runs its own
 * interactive loop and reaches a daemon for everything else.
 *
 * ── The problem this solves ────────────────────────────────────────────────
 *
 * `RuntimeServices` (services.ts) is the DAEMON-GRADE graph: a hundred-odd
 * required fields, several of them concretely typed daemon furniture, the
 * persisting `SharedSessionBroker`, the `GatewayMethodCatalog` that SERVES
 * verbs, the watcher registry, channel delivery, automation, pairing tokens.
 * A product whose job is a terminal or a chat surface cannot type-check against
 * it without constructing all of that, which is how both surface products ended
 * up embedding a daemon they did not want.
 *
 * `ClientRuntimeServices` is the other shape: what a surface's turn genuinely
 * needs IN-PROCESS. Nothing here is removed from `RuntimeServices` and nothing
 * about it changes, this is purely additive, and the daemon-grade graph still
 * satisfies the shared part of this shape unchanged (see
 * {@link ClientRuntimeServicesFromHost} and the compile-pin in the tests).
 *
 * ── What is in, and why ────────────────────────────────────────────────────
 *
 * The rule applied to every field: it belongs here when the surface's own turn
 * cannot run correctly without it in-process. Everything a daemon can answer
 * over a verb is out.
 *
 * IN, the loop itself (agent graph, tool-facing state, workflow services,
 * sandbox session registry, the two settable holders an interactive session
 * binds its orchestrator into), the model stack (registry, optimizer, limits,
 * favourites, benchmarks, tool LLM), permissions AS A CLIENT (a manager, a
 * local rule store for approvals this surface remembers, and the raise seam
 * that carries an ask to whoever prompts), config + secrets + services, the
 * event bus/store/dispatch, hooks, plugins, MCP, the local file cache and
 * project index the file tools read, transcript persistence, and the two spine
 * CLIENTS through which session identity and memory reach the daemon.
 *
 * OUT, the session broker as a SERVER (only the dispatch seam remains, see
 * below), the gateway method catalog, watchers, channels and delivery routing,
 * automation, cluster, device posture, the knowledge/home-graph/code-index
 * stores and their schedulers, voice and media services, fleet aggregation,
 * remote runner supervision, retention and snapshot schedulers, the memory
 * governor. Each is either something the daemon serves over an existing verb
 * family or something only one process on a machine may own.
 *
 * This is a FLOOR, not a ceiling. A surface that wants more, the review/fix
 * workstream controller, a voice path, its own fleet view, builds it over the
 * pieces here; none of those need daemon furniture either, they are simply not
 * required for a turn to run.
 *
 * ── The two narrowings ─────────────────────────────────────────────────────
 *
 * `sessionBroker` and `userPermissionRuleStore` keep their `RuntimeServices`
 * names (that is what lets a daemon-grade graph satisfy this shape without a
 * single change to it) but are typed as INTERFACES rather than the concrete
 * classes:
 *
 * - `sessionBroker: SessionContinuationDispatch`, the inbound-dispatch seam
 *   only. A surface still runs the loop, so it must be able to bind "work
 *   arrived for a session I host" to its own runner; it must NOT have to own a
 *   persisting broker to do so. `SharedSessionBroker` satisfies this, and so
 *   does a wire-backed dispatch that polls `sessions.inputs.list` and calls the
 *   same runner.
 * - `userPermissionRuleStore: UserPermissionRuleAccess`, read the remembered
 *   rules, add one. Local remembering by a surface is legitimate (it is the
 *   surface that prompted); the canonical store and its `permissions.rules.*`
 *   verbs stay with the daemon. `PermissionManager` already took exactly this
 *   Pick, so this narrowing renames an idiom rather than inventing one.
 */

import { createProjectEnvironment } from './project-environment.js';
import { decideInProject, projectOfDecision } from '../permissions/call-project.js';
import { HostedHarnessManager } from '../harnesses/index.js';
import {
  canonicalizeHarnessGateTarget,
  createHostedHarnessPolicyDenyCheck,
  normalizeHarnessApprovalRequestArgs,
} from '../harnesses/approval-router.js';
import type { ConfigManager } from '../config/manager.js';
import type { SecretsManager } from '../config/secrets.js';
import { ServiceRegistry } from '../config/service-registry.js';
import { SubscriptionManager, sharedSubscriptionsPath } from '../config/subscriptions.js';
import type { ToolLLM } from '../config/tool-llm.js';
import type { HelperModel } from '../config/helper-model.js';
import { createRuntimeSecretsManager } from './secrets-composition.js';
import { resolveGoodVibesDaemonHome } from '../config/goodvibes-home.js';
import { composeJudgment, type JudgmentServices } from './judgment-services.js';
import { ArtifactStore } from '../artifacts/index.js';
import { SessionLiveTurnControlsHolder } from '../control-plane/index.js';
import type { SharedSessionContinuationRunner } from '../control-plane/session-intents.js';
import { ContextAccountingHolder } from '../tools/context-accounting/index.js';
import { cancelAllAgentRuns, type AgentManager } from '../tools/agent/index.js';
import type { AgentMessageBus } from '../agents/message-bus.js';
import type { AgentOrchestrator } from '../agents/orchestrator.js';
import type { ArchetypeLoader } from '../agents/archetypes.js';
import { ProcessManager } from '../tools/shared/process-manager.js';
import { OverflowHandler } from '../tools/shared/overflow.js';
import { ModeManager } from '../state/mode-manager.js';
import { memoryProjectOf } from '../state/memory-project.js';
import { FileUndoManager } from '../state/file-undo.js';
import { FileStateCache } from '../state/file-cache.js';
import { FileWatcher } from '../state/file-watcher.js';
import { ProjectIndex } from '../state/project-index.js';
import { HookActivityTracker } from '../hooks/activity.js';
import { HookDispatcher, type HookWorkbench } from '../hooks/index.js';
import { PluginManager } from '../plugins/manager.js';
import { DAEMON_STATE_SURFACE_ROOT } from '../daemon/lifecycle-marker.js';
import { SessionManager } from '../sessions/manager.js';
import { CrossSessionTaskRegistry } from '../sessions/orchestration/index.js';
import {
  WebSearchProviderRegistry,
  WebSearchService,
  readWebSearchCachePolicy,
  readWebSearchFallbackProviders,
} from '../web-search/index.js';
import { createConfiguredFetchDeps } from '../tools/fetch/index.js';
import { PermissionManager } from '../permissions/manager.js';
import { bindPermissionModeChangeEvent } from '../permissions/mode-change-emitter.js';
import type { ProviderCapabilityRegistry } from '../providers/capabilities.js';
import type { CacheHitTracker } from '../providers/cache-strategy.js';
import type { FavoritesStore } from '../providers/favorites.js';
import type { BenchmarkStore } from '../providers/model-benchmarks.js';
import type { ModelLimitsService } from '../providers/model-limits.js';
import type { ProviderOptimizer } from '../providers/optimizer.js';
import type { ProviderRegistry } from '../providers/registry.js';
import { createWorkflowServices, type WorkflowServices } from '../tools/workflow/index.js';
import { SandboxSessionRegistry } from './sandbox/session-registry.js';
import { createShellPathService, type ShellPathService } from './shell-paths.js';
import { claimSurfaceHome } from './home-single-writer.js';
import { requireSurfaceRoot } from './surface-root.js';
import { createAsyncDisposalScope } from './disposal.js';
import { createDomainDispatch, type DomainDispatch, type RuntimeStore } from './store/index.js';
import type { RuntimeEventBus } from './events/index.js';
import type { FeatureFlagManager } from './feature-flags/index.js';
import { disposeRuntimeFeatureFlags, resolveRuntimeFeatureFlags } from './feature-flag-composition.js';
import { attachComposedInstrumentation, releaseComposedTelemetry } from './telemetry/index.js';
import { createProviderStack } from './provider-stack.js';
import type { ProviderModelDiscoveryMode, ProviderRegistryFactory, ProviderStackHostFacts } from './provider-stack.js';
import { createAgentGraph } from './agent-graph.js';
import { composeContractRunner, nativeAgentFleetCapacity, resumeContracts } from './contract-composition.js';
import type { ContractRunner } from '../contract/runner.js';
import { attachConfigEmitBridge } from './config/index.js';
import { FeatureAnnouncementStore, featureAnnouncementsPath } from './feature-announcements.js';
import type { PolicyRuntimeState } from './permissions/policy-runtime.js';
import {
  createApprovalDerivedHandlers,
  createBrokeredPermissionManager,
  createPolicyRuntimeState,
  createUserPermissionRuleStore,
  type ApprovalRaiser,
  type UserPermissionRuleAccess,
} from './permissions/permission-composition.js';
import type { SessionSpineClient } from './session-spine/index.js';
import { MemorySpineClient, type MemoryAccess, type MemoryTransport } from './memory-spine/index.js';

export type { ApprovalRaiser, UserPermissionRuleAccess } from './permissions/permission-composition.js';
// The three floor options a product may need to preserve a posture the default
// would silently reverse, launch tolerance, discovery timing, and whether a
// hook can reach the agent manager. Re-exported here so a caller configures the
// floor through one import rather than reaching into provider-stack.
export type {
  ProviderModelDiscoveryMode,
  ProviderRegistryConstructionOptions,
  ProviderRegistryFactory,
  ProviderStackHostFacts,
} from './provider-stack.js';
// The manager itself, beside the two types this module already published. Every
// composition that brokers its asks, this one, the platform's daemon-grade graph,
// and the daemon product's, needs the same mapping from a background-agent
// attribution to the raise's routeId/metadata, and a composition that cannot
// import it writes that mapping out again.
export { createBrokeredPermissionManager } from './permissions/permission-composition.js';
export type { BrokeredPermissionManagerOptions } from './permissions/permission-composition.js';

/**
 * The inbound-dispatch seam: how a surface binds its loop to work that arrives
 * for a session it is hosting (a steer, a follow-up, a continuation).
 *
 * Deliberately one method. A surface needs to RECEIVE dispatch; it does not
 * need to own the register that decides who receives it. `SharedSessionBroker`
 * satisfies this structurally, so a daemon-grade composition needs no adapter;
 * a client-mode surface satisfies it with an inbound poller over
 * `sessions.inputs.list`/`sessions.inputs.deliver`.
 */
export interface SessionContinuationDispatch {
  setContinuationRunner(runner: SharedSessionContinuationRunner | null): void;
}

/**
 * A dispatch seam that holds the runner and nothing else, for a surface with
 * no inbound source yet, and for tests. `runner()` returns whatever was bound,
 * so a caller that later grows an inbound source can drive it.
 */
export function createHeldSessionDispatch(): SessionContinuationDispatch & {
  runner(): SharedSessionContinuationRunner | null;
} {
  let held: SharedSessionContinuationRunner | null = null;
  return {
    setContinuationRunner(runner) { held = runner; },
    runner() { return held; },
  };
}

/**
 * What a surface's interactive loop composes. See the module header for the
 * in/out rule and the two narrowings.
 */
export interface ClientRuntimeServices {
  readonly workspaceTrust?: Pick<import('./workspace-trust.js').WorkspaceTrustManager, 'prepareAutonomousConstraint'> | null | undefined;
  readonly workingDirectory: string;
  readonly homeDirectory: string;
  /** This product's storage root (`tui`, `agent`, …); every per-product path derives from it. */
  readonly surfaceRoot: string;
  readonly shellPaths: ShellPathService;
  readonly configManager: ConfigManager;
  readonly featureFlags: FeatureFlagManager;
  readonly runtimeBus: RuntimeEventBus;
  readonly runtimeStore: RuntimeStore;
  readonly runtimeDispatch: DomainDispatch;

  // Credentials this surface reads as a client of its own config tree.
  readonly secretsManager: SecretsManager;
  readonly serviceRegistry: ServiceRegistry;
  readonly subscriptionManager: SubscriptionManager;

  // The model stack.
  readonly providerRegistry: ProviderRegistry;
  readonly providerCapabilityRegistry: ProviderCapabilityRegistry;
  readonly providerOptimizer: ProviderOptimizer;
  readonly cacheHitTracker: CacheHitTracker;
  readonly favoritesStore: FavoritesStore;
  readonly benchmarkStore: BenchmarkStore;
  readonly modelLimitsService: ModelLimitsService;
  readonly toolLLM: ToolLLM;
  /** The one helper route for supporting work; the orchestrator, resume summaries and titles share it. */
  readonly helperModel: HelperModel;

  // The loop.
  readonly archetypeLoader: ArchetypeLoader;
  readonly agentManager: AgentManager;
  readonly agentMessageBus: AgentMessageBus;
  readonly agentOrchestrator: AgentOrchestrator;
  /** The contract runner every spawn that is not outside a contract, and every turn routed to work, goes to (contract-composition.ts). */
  readonly contractRunner: ContractRunner;
  readonly sessionManager: SessionManager;
  readonly sessionOrchestration: CrossSessionTaskRegistry;
  readonly workflow: WorkflowServices;
  readonly sandboxSessionRegistry: SandboxSessionRegistry;
  readonly processManager: ProcessManager;
  readonly modeManager: ModeManager;
  readonly fileUndoManager: FileUndoManager;
  readonly overflowHandler: OverflowHandler;
  /** Settable holder for the context_accounting tool's session source. */
  readonly contextAccountingHolder: ContextAccountingHolder;
  /** Settable holder an interactive consumer binds its Orchestrator into (turn cancel, queued-message edits). */
  readonly sessionLiveTurnControls: SessionLiveTurnControlsHolder;

  // Tools that execute in this process (its tool servers are its project's, from its host: project-environment.ts).
  readonly artifactStore: ArtifactStore;
  readonly webSearchProviders: WebSearchProviderRegistry;
  readonly webSearchService: WebSearchService;

  // Hooks, policy, permissions.
  readonly hookDispatcher: HookDispatcher;
  readonly hookActivityTracker: HookActivityTracker;
  readonly hookWorkbench: HookWorkbench;
  readonly pluginManager: PluginManager;
  readonly policyRuntimeState: PolicyRuntimeState;
  /** Durable rules this surface remembered for its OWN asks, the interface, not the daemon's store. */
  readonly userPermissionRuleStore: UserPermissionRuleAccess;
  /** The foreground permission gate for this surface's turns. */
  readonly permissionManager: PermissionManager;
  /** Raise an ask. In-process for an embedded surface; `approvals.raise` + a local prompt for a client. */
  readonly requestApproval: ApprovalRaiser;

  /**
   * The inbound-dispatch seam. Named `sessionBroker` because that is the field
   * a daemon-grade `RuntimeServices` already carries, the NAME is shared so
   * the graphs stay interchangeable; the TYPE is narrowed to what a surface
   * needs (see {@link SessionContinuationDispatch}).
   */
  readonly sessionBroker: SessionContinuationDispatch;

  // The two spine clients. Null means "this surface mirrors nowhere", an
  // honest offline posture, not a missing dependency.
  readonly sessionSpine: SessionSpineClient | null;
  readonly memoryAccess: MemorySpineClient | null;

  // Local file-tool state (surface-local by design: the editor, the file cache
  // and the project index read this machine's tree).
  readonly fileCache: FileStateCache;
  readonly projectIndex: ProjectIndex;
  /** The installed judgment port and the state root's decision log. */
  readonly judgment: JudgmentServices;

  /** Stop every poller and bridge this composition started. Idempotent. */
  dispose(): void;
  close(): Promise<void>;
}

/**
 * The members of {@link ClientRuntimeServices} that a pure client adds on top
 * of what a daemon-grade graph already provides.
 *
 * Each is something the daemon composition IS rather than HAS: it does not
 * carry a foreground permission manager (it prompts nobody), it does not carry
 * spine clients (it is the spine), it does not carry the file-tool caches at
 * the top level, and its `surfaceRoot` is a construction option rather than a
 * field.
 */
export type ClientOnlyServiceMember =
  | 'surfaceRoot'
  | 'permissionManager'
  | 'requestApproval'
  | 'sessionSpine'
  | 'memoryAccess'
  | 'fileCache'
  | 'projectIndex';

/**
 * The part of the client shape a daemon-grade `RuntimeServices` already
 * satisfies, field for field, with no change to it whatsoever.
 *
 * This is the type platform code should take when it wants "a composition that can
 * run a turn" and should not care which product built it. The compile-pin in
 * client-services.test.ts asserts `RuntimeServices` is assignable here; if a
 * future field is added to the client shape that the daemon graph does not
 * carry, that pin fails and the field has to be named in
 * {@link ClientOnlyServiceMember} deliberately rather than by accident.
 */
export type ClientRuntimeServicesFromHost = Omit<ClientRuntimeServices, ClientOnlyServiceMember | 'contractRunner'> & {
  readonly contractRunner: ContractRunner | null;
};

export interface ClientRuntimeServicesOptions {
  /** Same-project nested runtime borrows the composing host's actual graph
   * owner. Its source binding must match; only the host disposes that owner. */
  readonly sessionOrchestration?: CrossSessionTaskRegistry | undefined;
  readonly nativeDataWriter?: import('./native-reader-compatibility.js').NativeDataWriteOwner | undefined;
  /** A nested workspace borrows its host's recorded owner for the host lifetime.
   * Closing this workspace must neither replace that port nor close its log. */
  readonly judgment?: JudgmentServices | undefined;
  readonly workspaceTrust?: Pick<import('./workspace-trust.js').WorkspaceTrustManager, 'prepareAutonomousConstraint'> | null | undefined;
  /** Explicit absolute ordinary-Bun runtime for contained captured evaluation. */
  readonly capturedBunRuntimeExecutable?: string | undefined;
  readonly runtimeBus: RuntimeEventBus;
  readonly runtimeStore: RuntimeStore;
  readonly configManager: ConfigManager;
  /** This product's storage root (`tui`, `agent`, …). */
  readonly surfaceRoot: string;
  readonly workingDir: string;
  readonly homeDirectory: string;
  readonly featureFlags?: FeatureFlagManager | undefined;
  /** Optional shared hosted-harness provider service (live quota/models/profiles) owned by the daemon host. */
  readonly hostedHarnessProviderService?: import('../harnesses/provider-service.js').HostedHarnessProviderService | undefined;
  /**
   * How an ask reaches whoever answers it. A surface with an adopted daemon
   * posts `approvals.raise` and prompts locally; an embedded surface passes its
   * own broker's `requestApproval`.
   */
  readonly requestApproval: ApprovalRaiser;
  /**
   * Whether a person can answer on this surface now, read when a model's run
   * meets a command's terminal prompt or a localhost fetch. Absent: no one is
   * attached, so the prompt is declined and the hop is admitted on its own.
   */
  readonly attended?: (() => boolean) | undefined;
  /** Inbound dispatch for sessions this surface hosts. Default: a held dispatch (nothing inbound yet). */
  readonly sessionDispatch?: SessionContinuationDispatch | undefined;
  /** Session-identity mirror to the adopted daemon. Absent ⇒ this surface mirrors nowhere. */
  readonly sessionSpine?: SessionSpineClient | undefined;
  /**
   * Memory for this surface's turns: the offline local access always, plus the
   * wire transport once a compatible daemon is adopted. Absent ⇒ no memory
   * (turns run; recall is empty).
   */
  readonly memory?: {
    readonly local: MemoryAccess;
    readonly transport?: MemoryTransport | undefined;
  } | undefined;
  /**
   * Whether a session id still has an owner, for the cross-session task
   * reaper. Default: always true, an unknown session is treated as still
   * owned, so ignorance never reaps.
   */
  readonly isSessionLive?: ((sessionId: string) => boolean) | undefined;
  /**
   * The stored messages of an owner conversation this host holds, by session
   * id (read in place); undefined for a session it does not hold. Contracts
   * read the owner's reads from here before any saved session file.
   */
  readonly ownerConversationMessages?: ((sessionId: string) => readonly object[] | undefined) | undefined;
  /** The daemon's state root when this host was told one; threaded into the secrets manager. */
  readonly daemonHome?: string | undefined;
  /**
   * How the provider registry is constructed. Default: `new ProviderRegistry`.
   *
   * A product that must boot with broken or absent provider credentials passes
   * `createLaunchTolerantProviderRegistry`. Without this, adopting the floor
   * would silently trade launch tolerance for a crash before the first frame.
   */
  readonly providerRegistryFactory?: ProviderRegistryFactory | undefined;
  /**
   * Whether provider model discovery runs at construction. Default: `run`.
   *
   * `skip` is for a composition that will not outlive discovery's unawaited
   * write, a suite against a temp workspace, a one-shot subcommand.
   */
  readonly modelDiscovery?: ProviderModelDiscoveryMode | undefined;
  /**
   * The benchmark leaderboard, local servers' context-window readings and live
   * model listings of a host's own provider stack, lent to this composition so
   * building it fetches, probes and re-reads none of them (a daemon's
   * hosted-session workspace floor). Default: this composition loads its own.
   */
  readonly providerHostFacts?: ProviderStackHostFacts | undefined;
  /**
   * Whether the hook dispatcher is handed the agent manager. Default: `attach`.
   *
   * `withhold` is a deliberate capability boundary, not an oversight: a hook
   * that cannot reach the agent manager cannot spawn an agent, and at least one
   * product pins that refusal as a feature. It is spelled out as an option
   * precisely so the absence stays legible, an omitted dependency reads as a
   * wiring bug to the next person, a named `withhold` reads as the decision it is.
   */
  readonly hookAgentManager?: 'attach' | 'withhold' | undefined;
  /**
   * Whether this composition claims its surface home as the single live writer.
   * Default: `off`.
   *
   * `claim` refuses to compose when another LIVE process already owns
   * `<homeDirectory>/.goodvibes/<surfaceRoot>/`, throwing
   * `SurfaceHomeInUseError`, whose message names the holding pid
   * (runtime/home-single-writer.ts). It is the boot-time answer to a second
   * copy of a singleton product being started onto a home that is already in
   * use: two writers over one session store is what leaves torn files and
   * ghost "active" sessions behind.
   *
   * It is OFF by default because it is not true of every surface. A terminal is
   * legitimately run twice over one project, refusing the second window would
   * break a shape people use every day. A product that IS a singleton (the
   * agent: one per machine, holding one home) passes `claim`.
   *
   * Several graphs in ONE process over one home are always fine: the claim is
   * per-pid and counted, so a daemon building a floor per hosted workspace
   * never refuses itself.
   */
  readonly homeSingleWriter?: 'claim' | 'off' | undefined;
  /**
   * The durable permission-rule store of the host process that owns the rule
   * file. Default: this composition builds and initialises its own store.
   * A borrowed store is neither initialised nor closed here: its owner does both.
   */
  readonly userPermissionRuleStore?: UserPermissionRuleAccess | undefined;
  /**
   * The project this graph's permission decisions are for when its settings
   * are another's: a session the daemon hosts in a project reads the daemon's
   * settings and keeps, matches and lists its rules, and resolves its paths,
   * for its own project (`workingDir`). Default: the settings owner's folder.
   */
  readonly permissionProject?: string | undefined;
  /**
   * The exec posture every worker this graph spawns runs under. A hosted
   * composition passes the same posture it gives its session's own exec tool,
   * otherwise a delegated worker would run on the host while its parent could
   * not. Default: not stated, the terminal behaviour.
   */
  readonly execContainment?: import('../tools/exec/containment.js').ExecContainmentRequirement | undefined;
  /**
   * `host`: the settings manager is lent by a host that keeps its own dispatcher in its one hook slot (a daemon's
   * hosted floor), so this composition leaves the slot alone. Default: this composition takes the slot.
   */
  readonly configHookSlot?: 'host' | undefined;
  /**
   * The owner inbox the `query` tool of every agent this composition runs asks
   * in, as spawned agents elsewhere do. Absent: its agents have no `query`.
   */
  readonly ownerQuestions?: import('../tools/query/index.js').QuestionInbox | (() => import('../tools/query/index.js').QuestionInbox) | undefined;
  /**
   * The surface each agent this composition runs was spawned for, asked once
   * per run under the spawning turn's context: a hosted composition passes
   * `hostedWorkerSurface`, so a worker a hosted session spawns is built as its
   * surface's own process builds workers. Absent: every worker is this
   * composition's own.
   */
  readonly workerSurface?: (() => import('../agents/orchestrator.js').AgentWorkerSurface | undefined) | undefined;
  /**
   * The project's environment, lent by a host that built it with the ONE builder (project-environment.ts): a daemon's
   * hosted floor takes the project's from the daemon (its hook dispatcher with the project's hooks file, its long-output
   * folder), so its permission decisions, file watch and workers fire the project's hooks, not a second copy. Absent:
   * this composition builds its own project's hooks and long-output folder with the same builder. Either way it
   * builds no tool servers of its own: a turn's servers are its project's, from its host.
   */
  readonly projectEnvironment?: {
    readonly hookDispatcher: HookDispatcher;
    readonly hookActivityTracker: HookActivityTracker;
    readonly hookWorkbench: HookWorkbench;
    readonly overflowHandler: OverflowHandler;
  } | undefined;
  /**
   * Optional wrapper applied to the freshly constructed HookDispatcher when no
   * `projectEnvironment` is lent (for example, mirroring daemon-wide plugin hooks
   * into a hosted workspace floor before wiring permissionManager, fileWatcher,
   * and agentOrchestrator so every subsystem shares the same mirrored proxy).
   */
  readonly wrapHookDispatcher?: ((dispatcher: HookDispatcher) => HookDispatcher) | undefined;
}

/**
 * Compose the interactive-loop essentials for a surface product.
 *
 * Not a fork of `createRuntimeServices`: every piece both compositions build
 * the same way comes from the same free function (feature-flag-composition.ts,
 * provider-stack.ts, agent-graph.ts, permissions/permission-composition.ts,
 * secrets-composition.ts), so there is one implementation of each and no way
 * for the two graphs to drift on it.
 */
export function createClientRuntimeServices(options: ClientRuntimeServicesOptions): ClientRuntimeServices {
  const disposalScope = createAsyncDisposalScope('ClientRuntimeServices');
  try {
    return composeClientRuntimeServices(options, disposalScope);
  } catch (error) {
    // A composition that throws part-way never hands back a `dispose`, so what
    // it already took (the home claim, the judgment log, file watchers) is
    // released here instead of staying held for the life of a long-running host.
    try { disposalScope.dispose(); } catch { /* the composition's own error is the one to report */ }
    throw error;
  }
}

function composeClientRuntimeServices(
  options: ClientRuntimeServicesOptions,
  disposalScope: ReturnType<typeof createAsyncDisposalScope>,
): ClientRuntimeServices {
  // An embedding without a workspace policy has no separate trust constraint.
  const workspaceTrust = options.workspaceTrust ?? null;
  const workingDirectory = options.workingDir;
  const homeDirectory = options.homeDirectory;
  const surfaceRoot = requireSurfaceRoot(options.surfaceRoot, 'ClientRuntimeServicesOptions surfaceRoot');
  const configManager = options.configManager;
  const shellPaths = createShellPathService({ workingDirectory, homeDirectory });
  const taskGraphPath = shellPaths.resolveProjectPath(surfaceRoot, 'sessions', 'task-graph.json');
  const borrowedSessionOrchestration = options.sessionOrchestration;
  if (borrowedSessionOrchestration && borrowedSessionOrchestration.borrowForGraphPath(taskGraphPath) !== borrowedSessionOrchestration) {
    throw new Error('Borrowed cross-session task graph belongs to another workspace');
  }

  // Single-writer claim before anything mutates a file under the home: a
  // refusal has to happen before this process has started writing, not after.
  // Throws SurfaceHomeInUseError, whose message names the holding pid.
  if (options.homeSingleWriter === 'claim') {
    const claim = claimSurfaceHome({ homeDirectory, surfaceRoot });
    disposalScope.registry.add('surface home claim', () => claim.release());
  }

  const featureFlags = resolveRuntimeFeatureFlags({ configManager, featureFlags: options.featureFlags });
  disposalScope.registry.add('feature flag settings bridge', () => disposeRuntimeFeatureFlags(featureFlags));
  // Registered first so it closes last: the tracer sends the spans its exporters still hold after every other teardown has ended its own.
  disposalScope.registry.add('telemetry tracer', () => releaseComposedTelemetry());
  disposalScope.registry.add('telemetry instrumentation', attachComposedInstrumentation(options.runtimeBus));
  const runtimeDispatch = createDomainDispatch(options.runtimeStore);

  const secretsManager = createRuntimeSecretsManager({
    projectRoot: workingDirectory,
    globalHome: homeDirectory,
    surfaceRoot,
    configManager,
    daemonHome: options.daemonHome ?? resolveGoodVibesDaemonHome(homeDirectory),
  });
  // Its store watches hold it; they end with this composition (registered first, so closed after its consumers).
  disposalScope.registry.add('secret store watches', () => secretsManager.close());
  // Provider subscriptions (OAuth sign-ins such as OpenAI's ChatGPT subscription)
  // live in the platform's SHARED tier, not this surface's own root: the
  // daemon hosts every conversational turn, and a login completed on another
  // surface (the TUI, the agent) must be visible to it.
  const judgment = options.judgment ?? composeJudgment({ config: configManager, secrets: secretsManager, env: process.env, stateRoot: shellPaths.resolveProjectPath(surfaceRoot), disposal: disposalScope.registry });
  const subscriptionManager = new SubscriptionManager(sharedSubscriptionsPath(shellPaths), { secrets: secretsManager });
  const serviceRegistry = new ServiceRegistry({ user: shellPaths.resolveUserPath(surfaceRoot, 'services.json'), project: shellPaths.resolveProjectPath(surfaceRoot, 'services.json') }, {
    secretsManager,
    subscriptionManager,
  });

  const providers = createProviderStack({
    configManager,
    registerDispose: release => { disposalScope.registry.add('provider model configuration', release); },
    subscriptionManager,
    secretsManager,
    serviceRegistry,
    featureFlags,
    runtimeBus: options.runtimeBus,
    shellPaths,
    surfaceRoot,
    ...(options.providerRegistryFactory === undefined ? {} : { providerRegistryFactory: options.providerRegistryFactory }),
    ...(options.modelDiscovery === undefined ? {} : { modelDiscovery: options.modelDiscovery }),
    ...(options.providerHostFacts === undefined ? {} : { hostFacts: options.providerHostFacts }),
  });

  const agents = createAgentGraph({
    capturedBunRuntimeExecutable: options.capturedBunRuntimeExecutable,
    runtimeBus: options.runtimeBus,
    configManager,
    providerRegistry: providers.providerRegistry,
    workingDirectory,
  });

  // The project's environment: lent by the host that built it (a daemon's hosted floor takes the project's), else built
  // here with the ONE builder (project-environment.ts): the hooks file of this composition's own project (at the
  // project's root, also for a program opened in a subfolder of it) and its long-output folder. No tool servers: a turn's
  // are its project's, from its host.
  const lent = options.projectEnvironment;
  const hookActivityTracker = lent?.hookActivityTracker ?? new HookActivityTracker();
  const baseHookDispatcher = lent?.hookDispatcher ?? new HookDispatcher(
    {
      // Withheld only when the caller says so by name, see `hookAgentManager`.
      ...((options.hookAgentManager ?? 'attach') === 'attach' ? { agentManager: agents.agentManager } : {}),
      toolLLM: providers.toolLLM,
      projectRoot: workingDirectory,
    },
    hookActivityTracker,
  );
  const hookDispatcher = !lent && options.wrapHookDispatcher
    ? options.wrapHookDispatcher(baseHookDispatcher)
    : baseHookDispatcher;
  // A settings manager lent by a host (a daemon's hosted floor) keeps the host's own dispatcher in its one hook slot:
  // a floor taking it would take the host's settings-change hooks, and leave none when it closes.
  if (options.configHookSlot !== 'host') disposalScope.registry.add('config hook attachment', configManager.attachHookDispatcher(hookDispatcher));
  const ownEnvironment = lent ? undefined : createProjectEnvironment({
    folder: workingDirectory, homeDirectory, trust: null, hookDispatcher,
    hooksFile: () => String(configManager.get('tools.hooksFile')),
    overflow: { featureFlags, spillBackend: configManager.get('tools.overflowSpillBackend') },
  });
  const hookWorkbench = lent?.hookWorkbench ?? ownEnvironment!.hooks.workbench;
  if (ownEnvironment) disposalScope.registry.add('project environment', () => ownEnvironment.release());

  const workflow = createWorkflowServices({ workingDirectory: shellPaths.workingDirectory });
  // A lent dispatcher runs its host's hook actions already.
  if (!lent) disposalScope.registry.add('hook action dispatch', hookDispatcher.setHookActions(workflow.hookActions, featureFlags));
  // A scheduled command still running when this runtime closes is stopped with it, not left to its own time limit.
  disposalScope.registry.add('workflow schedules', () => workflow.scheduleManager.destroy());

  const policyRuntimeState = createPolicyRuntimeState(configManager, featureFlags);
  // A host that already owns the rule file lends its store, so one instance is
  // the only writer of that file; a floor with a store of its own would persist
  // its own snapshot over the host's and bring back a rule the operator deleted.
  const userPermissionRuleStore = options.userPermissionRuleStore ?? (() => {
    // A store made here is this composition's: its directory watch ends with it. A lent one stays its host's.
    const own = createUserPermissionRuleStore(configManager);
    disposalScope.registry.add('user permission rule watch', () => own.close());
    return own;
  })();
  const permissionManager = createBrokeredPermissionManager({
    workspaceTrust,
    ...(options.permissionProject !== undefined ? { project: options.permissionProject } : {}),
    requestApproval: options.requestApproval,
    configManager,
    policyRuntimeState,
    hookDispatcher,
    featureFlags,
    userRuleStore: userPermissionRuleStore,
    secretsManager,
  });
  const externalPermissionLifetime = new AbortController();
  disposalScope.registry.add('external protocol permission lifetime', () => externalPermissionLifetime.abort());
  const externalPermissionHost = { port: judgment.port, permissionManager, config: configManager, signal: externalPermissionLifetime.signal, workspaceTrust, workspaceRoot: workingDirectory };
  const announcementStore = new FeatureAnnouncementStore(featureAnnouncementsPath(configManager));
  const approvalHandlers = createApprovalDerivedHandlers({
    autonomousHost: externalPermissionHost,
    requestApproval: options.requestApproval,
    configManager,
    featureFlags,
    announcementStore,
    attended: options.attended,
    permissionMode: () => permissionManager.getMode(),
  });

  const artifactStore = new ArtifactStore({ configManager });
  const webSearchProviders = new WebSearchProviderRegistry({ env: process.env, serviceRegistry }, {
    defaultProvider: () => configManager.get('webSearch.defaultProvider'),
  });
  const webSearchService = new WebSearchService(
    webSearchProviders,
    createConfiguredFetchDeps({
      serviceRegistry, featureFlags, configManager, localhostFetchApproval: approvalHandlers.localhostFetchApproval,
    }),
    {
      cachePolicy: () => readWebSearchCachePolicy((key) => configManager.get(key as never)),
      fallbackProviders: () => readWebSearchFallbackProviders((key) => configManager.get(key as never)),
    },
  );

  // The sandboxes this composition's own commands are confined to. Its tool servers are its project's, from its host.
  const sandboxSessionRegistry = new SandboxSessionRegistry(workingDirectory);

  const pluginManager = new PluginManager({
    pathOptions: { cwd: shellPaths.workingDirectory, homeDir: shellPaths.homeDirectory },
    // One plugin state for every program: the daemon's (`~/.goodvibes/tui/plugins.json`), which it manages; an Agent's
    // own earlier file is carried into it once by the daemon (plugins/state-carry-forward.ts) and left as it was.
    stateFilePath: shellPaths.resolveUserPath(DAEMON_STATE_SURFACE_ROOT, 'plugins.json'),
    // One trust decision per plugin for every app on this machine.
    trustFilePath: shellPaths.resolveUserPath('plugin-trust.json'),
    runtimeBus: options.runtimeBus,
    featureFlags,
  });

  const sessionManager = new SessionManager(workingDirectory, { surfaceRoot });
  const isSessionLive = options.isSessionLive ?? ((): boolean => true);
  const sessionOrchestration = borrowedSessionOrchestration ?? new CrossSessionTaskRegistry(
    taskGraphPath,
    { sessionExists: (sessionId: string) => isSessionLive(sessionId) },
  );

  const processManager = new ProcessManager();
  // Background processes started through this composition end with it (each owner's bounded stop, drained).
  disposalScope.registry.add('background processes', () => processManager.close());
  const modeManager = new ModeManager({ featureFlags });
  const fileUndoManager = new FileUndoManager({ onFileChanged: (path) => fileCache.invalidate(path) });
  const overflowHandler = lent?.overflowHandler ?? ownEnvironment!.overflowHandler;
  const fileCache = new FileStateCache();
  // The project's one index (kept at the project root), relative paths the working folder's.
  const projectIndex = new ProjectIndex(workingDirectory, shellPaths.recordsRoot);
  // Its debounced flush is written and its timer stopped when the composition closes (after the file watcher stops feeding it).
  disposalScope.registry.add('project index', () => projectIndex.dispose());
  // Project files changed outside the write and edit tools: the project index
  // forgets deleted ones and Change:file:external hooks fire.
  const fileWatcher = new FileWatcher(projectIndex, { projectRoot: shellPaths.recordsRoot }, hookDispatcher);
  void fileWatcher.start();
  disposalScope.registry.add('file watcher', () => fileWatcher.stop());
  const contextAccountingHolder = new ContextAccountingHolder();
  const sessionLiveTurnControls = new SessionLiveTurnControlsHolder();

  const contracts = composeContractRunner({
    nativeDataWriter: options.nativeDataWriter ?? options.configManager.getNativeDataWriter(),
    judgmentLog: judgment.decisionLog,
    surfaceRoot,
    ownerConversationMessages: options.ownerConversationMessages,
    readAccessFilter: async (path) => (await permissionManager.readAccess(path)) === 'allow',
    admitSetupCommand: async (command, cwd) => {
      const decision = await decideInProject(
        cwd,
        () => permissionManager.checkDetailed('exec', { commands: [{ cmd: command }], working_dir: cwd }),
      );
      return decision.approved ? { allowed: true } : { allowed: false, reason: `the permission check refused it (${decision.reasonCode})` };
    },
    runtimeBus: options.runtimeBus,
    agentManager: agents.agentManager,
    agentMessageBus: agents.agentMessageBus,
    configManager,
    providerRegistry: providers.providerRegistry,
    projectRoot: workingDirectory,
    fleetCapacity: nativeAgentFleetCapacity(configManager, agents.agentManager),
  });
  const hostedHarnesses = new HostedHarnessManager({
    ...(options.hostedHarnessProviderService !== undefined
      ? { providerService: options.hostedHarnessProviderService }
      : {}),
    defaultApprovalRouter: {
      getPermissionMode: () => permissionManager.getMode(),
      checkPolicyDeny: createHostedHarnessPolicyDenyCheck({
        userRuleStore: userPermissionRuleStore,
        workspaceRoot: workingDirectory,
        sandboxEnabled: () => configManager.get('sandbox.enabled'),
      }),
      evaluateAutonomous: async (request, signal) => {
        const { toolName, definition } = canonicalizeHarnessGateTarget(request);
        const projectDir = projectOfDecision() ?? (typeof request.cwd === 'string' && request.cwd.trim().length > 0
          ? request.cwd.trim()
          : undefined);
        const result = await decideInProject(projectDir, () => permissionManager.checkDetailed(
          toolName,
          normalizeHarnessApprovalRequestArgs(request),
          undefined,
          {
            signal,
            ...((definition.sideEffects?.length ?? 0) > 0 ? { definition } : {}),
          },
        ));
        const detail = result.detail ?? result.userReason ?? result.analysis.summary;
        return result.approved
          ? { action: 'allow', ...(detail !== undefined ? { reason: detail } : {}) }
          : { action: 'deny', reason: detail ?? 'Refused by GoodVibes permission policy.' };
      },
    },
  });
  agents.agentOrchestrator.setDependencies({
    contractRunner: contracts.runner,
    // A native request's files, read for the agents that do its work (the store artifacts.create writes).
    artifacts: artifactStore,
    contractHooks: contracts.runner.hooks(),
    hostedHarnesses,
    sandboxEscalationHandler: approvalHandlers.sandboxEscalationHandler,
    execPromptAnswerHandler: approvalHandlers.execPromptAnswerHandler,
    localhostFetchApproval: approvalHandlers.localhostFetchApproval,
    onSandboxedRun: approvalHandlers.onSandboxedRun,
    execContainment: options.execContainment,
    permissionManager,
    toolCallHooks: hookDispatcher,
    contextAccountingHolder,
    fileCache,
    projectIndex,
    workingDirectory,
    surfaceRoot,
    fileUndoManager,
    modeManager,
    processManager,
    agentMessageBus: agents.agentMessageBus,
    agentManager: agents.agentManager,
    webSearchService,
    archetypeLoader: agents.archetypeLoader,
    configManager,
    providerRegistry: providers.providerRegistry,
    providerOptimizer: providers.providerOptimizer,
    toolLLM: providers.toolLLM,
    serviceRegistry,
    secretsManager,
    sessionOrchestration,
    featureFlags,
    overflowHandler,
    sandboxSessionRegistry,
    workflowServices: workflow,
    ...(options.ownerQuestions !== undefined ? { ownerQuestions: options.ownerQuestions } : {}),
    ...(options.workerSurface !== undefined ? { workerSurface: options.workerSurface } : {}),
  });

  // Poll-free runtime event for permission-mode changes so surfaces can render a live mode pill.
  disposalScope.registry.add('permission mode change event', bindPermissionModeChangeEvent(configManager, options.runtimeBus, 'runtime'));
  // External config edits apply LIVE through the same subscribe() pipeline an
  // in-process set() uses. The underlying file watchers are unref'd.
  const stopConfigWatch = configManager.watchConfigFiles();
  disposalScope.registry.add('config file watch', stopConfigWatch);
  // Key-level config changes on the runtime bus `config` domain.
  disposalScope.registry.add('config event bridge', attachConfigEmitBridge({
    config: { subscribe: (key, cb) => configManager.subscribe(key as never, cb as never) },
    bus: options.runtimeBus,
  }));
  if (!borrowedSessionOrchestration) disposalScope.registry.add('cross-session task registry', () => sessionOrchestration.dispose());
  disposalScope.registry.add('hosted harness sessions', () => hostedHarnesses.stopAll());
  disposalScope.registry.add('agent orchestrator', () => agents.agentOrchestrator.dispose());
  // The runner is told first: agents ending with the program neither stop nor fail the work they run.
  disposalScope.registry.add('hosted agent runs', () => { contracts.runner.prepareToClose?.(); cancelAllAgentRuns(agents.agentManager); });
  disposalScope.registry.add('contract runner', () => contracts.dispose());
  void resumeContracts(contracts.runner, workingDirectory);

  const memoryAccess = options.memory
    ? new MemorySpineClient({
        local: options.memory.local,
        ...(options.memory.transport === undefined ? {} : { transport: options.memory.transport }),
        // A "this project" record this program (or hosted floor) adds is for its own project.
        project: memoryProjectOf(workingDirectory),
      })
    : null;

  return {
    workspaceTrust,
    workingDirectory,
    homeDirectory,
    surfaceRoot,
    shellPaths,
    configManager,
    featureFlags,
    runtimeBus: options.runtimeBus,
    runtimeStore: options.runtimeStore,
    runtimeDispatch,
    secretsManager,
    serviceRegistry,
    subscriptionManager,
    providerRegistry: providers.providerRegistry,
    providerCapabilityRegistry: providers.providerCapabilityRegistry,
    providerOptimizer: providers.providerOptimizer,
    cacheHitTracker: providers.cacheHitTracker,
    favoritesStore: providers.favoritesStore,
    benchmarkStore: providers.benchmarkStore,
    modelLimitsService: providers.modelLimitsService,
    toolLLM: providers.toolLLM,
    helperModel: providers.helperModel,
    archetypeLoader: agents.archetypeLoader,
    agentManager: agents.agentManager,
    agentMessageBus: agents.agentMessageBus,
    agentOrchestrator: agents.agentOrchestrator,
    contractRunner: contracts.runner,
    sessionManager,
    sessionOrchestration,
    workflow,
    sandboxSessionRegistry,
    processManager,
    modeManager,
    fileUndoManager,
    overflowHandler,
    contextAccountingHolder,
    sessionLiveTurnControls,
    artifactStore,
    webSearchProviders,
    webSearchService,
    hookDispatcher,
    hookActivityTracker,
    hookWorkbench,
    pluginManager,
    policyRuntimeState,
    userPermissionRuleStore,
    permissionManager,
    requestApproval: options.requestApproval,
    sessionBroker: options.sessionDispatch ?? createHeldSessionDispatch(),
    sessionSpine: options.sessionSpine ?? null,
    memoryAccess,
    fileCache,
    projectIndex,
    judgment,
    dispose: (): void => disposalScope.dispose(),
    close: (): Promise<void> => disposalScope.close(),
  };
}

/**
 * Read the shared part of the client shape off any composition that carries it
 *, a daemon-grade `RuntimeServices` included. A convenience for call sites
 * that hold one graph and want to hand a turn-runner the narrow view.
 */
export function asClientRuntimeView<T extends ClientRuntimeServicesFromHost>(services: T): ClientRuntimeServicesFromHost {
  return services;
}
