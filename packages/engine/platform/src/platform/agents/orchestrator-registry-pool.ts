import type { CapturedRegistryContext } from '../tools/registry-tool/captured-source.js';
import type { CapturedExecDependencyInput } from '../tools/exec/captured-exec-dependencies.js';
import {
  contractInputAuthoritySourceRoot,
  isCapturedInputPath,
  type ContractInputAuthority,
} from '../contract/input-authority.js';
import { capturedInputTool, capturedInputReadFilter } from '../tools/shared/captured-input-tools.js';
import type { CapturedReplHistory } from '../tools/repl/captured.js';
import { ToolRegistry } from '../tools/registry.js';
import type { Tool } from '../types/tools.js';
import { composeTurnTools } from './turn-composition.js';
import { registerChannelAgentTools } from '../tools/channel/agent-tools.js';
import type { ChannelPluginRegistry } from '../channels/index.js';
import { logger } from '../utils/logger.js';
import { summarizeError } from '../utils/error-display.js';
import type { ProjectIndex } from '../state/project-index.js';
import type { RuntimeEventBus } from '../runtime/events/index.js';
import { currentSubagentConversation } from './orchestrator-runner.js';
import type {
  AgentOrchestratorToolDeps,
  AgentProjectFacilities,
  AgentWorkerSurface,
} from './orchestrator-types.js';

/** How many idle registries of other folders (projects, worktrees) are kept for their next run. */
const IDLE_REGISTRIES_KEPT = 8;

/** The cache key of a worker registry shared by runs: the working directory, and the surface when one applies. */
export function sharedRegistryKey(workingDirectory: string, surface: AgentWorkerSurface | undefined): string {
  // A path holds no NUL, so the two parts cannot run together.
  return surface ? `${workingDirectory}\u0000${surface.id}` : workingDirectory;
}

/**
 * True when `tool` is the profile capture tool, i.e. it can be re-bound to one
 * turn's write authority. Structural rather than a name match so a host that
 * registers its own capture tool under the same contract is bound too.
 */
function isCaptureBindableTool(
  tool: Tool,
): tool is Tool & { bindCapture: (decision: import('../personal-capture/index.js').CaptureAuthorityDecision) => Tool } {
  return typeof (tool as { bindCapture?: unknown }).bindCapture === 'function';
}

export interface FullRegistryRequest {
  readonly workingDirectory?: string | undefined;
  readonly authority?: ContractInputAuthority | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly runKey?: string | undefined;
  readonly delivered?: Set<string> | undefined;
  readonly capturedOwnerRead?: import('../tools/shared/read-access.js').ReadAccessFilter | undefined;
  readonly dependencyInputs?: readonly CapturedExecDependencyInput[] | undefined;
  readonly capturedRegistry?: CapturedRegistryContext | undefined;
  readonly capturedProcessManager?: import('../tools/shared/process-manager.js').ProcessManager | undefined;
  readonly nodeRuntimeAdmission?: import('../tools/exec/captured-exec.js').CapturedExecAuthority['nodeRuntimeAdmission'] | undefined;
  readonly bunRuntimeAdmission?: import('../tools/exec/captured-exec.js').CapturedExecAuthority['bunRuntimeAdmission'] | undefined;
  readonly capturedReplHistory?: CapturedReplHistory | undefined;
  readonly surface?: AgentWorkerSurface | undefined;
  readonly projectToolsInCopy?: boolean | undefined;
}

export interface OrchestratorRegistryPoolHost {
  readonly getToolDeps: () => AgentOrchestratorToolDeps | null;
  readonly getRuntimeBus: () => RuntimeEventBus | null;
  readonly channelRegistry: ChannelPluginRegistry | null;
}

/**
 * Owns cached per-working-directory ToolRegistry instances, owned ProjectIndexes,
 * session state disposers, captured step servers, idle eviction, and scoped tool subsets.
 */
export class OrchestratorRegistryPool {
  /**
   * Keyed by working directory. A ToolRegistry is permanently bound to one
   * cwd at construction (every tool factory closes over it, see
   * tools/index.ts registerAllTools), so a distinct cwd genuinely needs its
   * own registry, not a mutable field. The default cwd
   * (`toolDeps.workingDirectory`) is cached under its own key exactly
   * like the single `fullRegistry` field this replaces, same lazy-build,
   * same channel-version invalidation, same object identity once built.
   */
  private fullRegistries = new Map<string, ToolRegistry>();
  /**
   * The ProjectIndex instances this orchestrator OWNS, keyed by the same cwd.
   *
   * A non-default cwd is given no index to share, so `registerAllTools` builds
   * one for it. Every reference to that index then lives inside the tool
   * closures of a registry we are about to drop, and it holds a debounced flush
   * timer, so nothing could flush or release it and it went out with the
   * garbage collector at best. The shared index for the DEFAULT cwd is never
   * in here: that one belongs to the composition root, and disposing a
   * borrowed object is how a live session loses its index.
   */
  private ownedProjectIndexes = new Map<string, ProjectIndex>();
  /**
   * Flushes and unregisters the session key-value store each registry owns,
   * keyed like `fullRegistries`. The store holds a debounced write and sits in a
   * process-wide set until disposed, so a registry that is dropped without it
   * leaks one store per registry for the process lifetime.
   */
  private registryDisposers = new Map<string, () => Promise<void>>();
  /**
   * The disposers of default-directory registries dropped for a rebuild. The host may still hold the
   * dropped registry, so its state stays open until the orchestrator is disposed or given new dependencies.
   */
  private retiredRegistryDisposers: Array<() => Promise<void>> = [];
  /** Registries built for one captured run; the run deletes its own, a channel change must not. */
  private runKeyedRegistries = new Set<string>();
  /** The tool servers a captured step's registry started in its copy, stopped when that registry is let go. */
  private readonly capturedStepServers = new Map<string, () => Promise<void>>();
  /**
   * Runs currently using a shared registry other than the default one (a
   * non-default working directory's, or one built for a surface), by registry
   * key; a channel change leaves a counted registry alone, and the last run
   * out of a non-default working directory releases its registry.
   */
  private cwdRunCounts = new Map<string, number>();
  /**
   * Registries of other folders no run uses now, most recently used last: the next run in the same project reuses
   * its registry (its tools, index and code intelligence) instead of building it again. The oldest beyond
   * IDLE_REGISTRIES_KEPT are released.
   */
  private idleRegistries: string[] = [];
  /** Tool sets cut from a full registry, by the names they keep (buildScopedRegistry); dropped with the registry. */
  private scopedRegistries = new WeakMap<ToolRegistry, Map<string, ToolRegistry>>();
  private fullRegistryChannelVersion = -2;

  constructor(private readonly host: OrchestratorRegistryPoolHost) {}

  resetOnDependenciesChange(): void {
    this.releaseOwnedProjectIndexes();
    this.fullRegistries = new Map();
    this.runKeyedRegistries.clear();
    this.fullRegistryChannelVersion = -2;
  }

  dispose(): void {
    this.releaseOwnedProjectIndexes();
    this.fullRegistries.clear();
    this.runKeyedRegistries.clear();
  }

  incrementRunCount(key: string): void {
    this.cwdRunCounts.set(key, (this.cwdRunCounts.get(key) ?? 0) + 1);
  }

  decrementRunCountOnError(key: string): void {
    const left = (this.cwdRunCounts.get(key) ?? 1) - 1;
    if (left > 0) this.cwdRunCounts.set(key, left);
    else this.cwdRunCounts.delete(key);
  }

  async releaseSharedRunCount(key: string, keepIdle: boolean): Promise<void> {
    const remaining = (this.cwdRunCounts.get(key) ?? 1) - 1;
    if (remaining > 0) {
      this.cwdRunCounts.set(key, remaining);
      return;
    }
    this.cwdRunCounts.delete(key);
    if (keepIdle) await this.keepIdleRegistry(key);
  }

  private async keepIdleRegistry(key: string): Promise<void> {
    this.idleRegistries = [...this.idleRegistries.filter((idle) => idle !== key), key];
    while (this.idleRegistries.length > IDLE_REGISTRIES_KEPT) {
      const oldest = this.idleRegistries.shift()!;
      if ((this.cwdRunCounts.get(oldest) ?? 0) === 0) await this.releaseRegistry(oldest);
    }
  }

  /**
   * Cancel each owned index's pending flush and write out what it holds.
   *
   * Fire-and-forget on purpose: the disposal scope is synchronous, and one
   * index whose final write fails must not strand the owners queued behind it.
   * The timer, the part that leaks, is cancelled synchronously inside
   * `ProjectIndex.dispose()` before the flush it awaits, so the leak is closed
   * whether or not the write lands.
   */
  private releaseOwnedProjectIndexes(): void {
    for (const key of new Set([...this.ownedProjectIndexes.keys(), ...this.registryDisposers.keys()])) {
      void this.releaseRegistry(key);
    }
    for (const dispose of this.retiredRegistryDisposers.splice(0)) {
      dispose().catch((error: unknown) => {
        logger.warn('AgentOrchestrator: session state teardown failed', { error: summarizeError(error) });
      });
    }
  }

  /** Drop one cached registry and release the index and key-value store built for it. */
  async releaseRegistry(key: string): Promise<void> {
    const runKeyed = this.runKeyedRegistries.has(key);
    this.fullRegistries.delete(key);
    this.runKeyedRegistries.delete(key);
    // The folder's project facilities go with its last registry, kept or counted (a surface's registry of the same
    // folder keeps them); a run's own registry is not a folder's.
    if (!runKeyed) {
      const folder = key.split('\u0000')[0]!;
      const held = [...this.fullRegistries.keys(), ...this.cwdRunCounts.keys()].some((other) => other.split('\u0000')[0] === folder);
      if (!held) this.host.getToolDeps()?.releaseProjectFacilities?.(folder);
    }
    const index = this.ownedProjectIndexes.get(key);
    const disposeState = this.registryDisposers.get(key);
    const stopServers = this.capturedStepServers.get(key);
    this.ownedProjectIndexes.delete(key);
    this.registryDisposers.delete(key);
    this.capturedStepServers.delete(key);
    const failed = (what: string) => (error: unknown): void => {
      logger.warn(`AgentOrchestrator: ${what} teardown failed`, { workingDirectory: key, error: summarizeError(error) });
    };
    await Promise.all([
      index?.dispose().catch(failed('project index')),
      disposeState?.().catch(failed('session state')),
      stopServers?.().catch(failed('captured tool servers')),
    ]);
  }

  /**
   * Lazily build and cache the full ToolRegistry for `workingDirectory`
   * (default: `toolDeps.workingDirectory`, unchanged from before this
   * cache became keyed). A non-default cwd, a spawned agent's dedicated
   * worktree (AgentRecord.workingDirectory, see AgentInput.workingDirectory)
   *, gets its OWN fresh fileCache/projectIndex rather than reusing the
   * shared session's: those are scoped to the default cwd and would
   * otherwise silently index/search the wrong directory.
   */
  getFullRegistry(request: FullRegistryRequest = {}): ToolRegistry {
    const {
      workingDirectory,
      authority,
      signal,
      runKey,
      delivered = new Set<string>(),
      capturedOwnerRead,
      dependencyInputs = [],
      capturedRegistry,
      capturedProcessManager,
      nodeRuntimeAdmission,
      bunRuntimeAdmission,
      capturedReplHistory,
      surface,
      projectToolsInCopy = false,
    } = request;
    const toolDeps = this.host.getToolDeps();
    const runtimeBus = this.host.getRuntimeBus();
    const channelVersion = this.host.channelRegistry?.getVersion() ?? -1;
    if (this.fullRegistryChannelVersion !== channelVersion) {
      // Dropping the registries drops the only references to the indexes built
      // for them, so release those first, a channel plugin being installed or
      // removed must not be a way to accumulate orphaned flush timers. A registry a
      // run is still using stays (its tools already hold its index) and is released
      // when that run ends. The default directory's registry may be held by the host's
      // own callers, so it is dropped for a rebuild without closing what it holds.
      const defaultKey = toolDeps?.workingDirectory ?? '';
      for (const key of [...this.fullRegistries.keys()]) {
        if (this.runKeyedRegistries.has(key) || (this.cwdRunCounts.get(key) ?? 0) > 0) continue;
        if (key === defaultKey) {
          const retired = this.registryDisposers.get(key);
          if (retired) this.retiredRegistryDisposers.push(retired);
          this.fullRegistries.delete(key);
          this.registryDisposers.delete(key);
          continue;
        }
        void this.releaseRegistry(key);
      }
      this.fullRegistryChannelVersion = channelVersion;
    }
    const defaultCwd = toolDeps?.workingDirectory ?? '';
    const cwd = workingDirectory ?? defaultCwd;
    if (!authority && isCapturedInputPath(cwd))
      throw new Error('captured view has no construction-owned input authority');
    const key = runKey ?? sharedRegistryKey(cwd, surface);
    let registry = this.fullRegistries.get(key);
    if (!registry) {
      if (!toolDeps?.configManager || !toolDeps?.providerRegistry || !toolDeps?.toolLLM) {
        throw new Error(
          'AgentOrchestrator requires configManager, providerRegistry, and toolLLM dependencies before tool registration',
        );
      }
      registry = new ToolRegistry();
      const isDefaultCwd = cwd === defaultCwd;
      // Read-side deny enforcement for search/list/map tools: give them the same
      // per-file read decision the read tool gets, so a file the read tool would
      // hold behind an ask (a read Jev reads as touching secrets) never leaks its content
      // through grep/glob/repo_map. Reads live config each call, so mode changes
      // apply immediately. Absent a permission manager, tools default to allow-all.
      const permissionManager = toolDeps.permissionManager;
      const ownerReadAccess = authority
        ? capturedOwnerRead
        : permissionManager
          ? async (absolutePath: string): Promise<boolean> =>
              (await permissionManager.readAccess(absolutePath)) === 'allow'
          : undefined;
      const readAccessFilter = authority
        ? capturedInputReadFilter(authority, cwd, ownerReadAccess, signal, delivered)
        : ownerReadAccess;
      // A run in another project (or this host's own folder when it is a project's Work graph) works for that project:
      // its environment comes from the project (agents/turn-composition.ts, the one composition every turn has).
      const projectHere = !((isDefaultCwd && toolDeps.ownFolderIsProject !== true) || authority);
      // A step of planned work runs in a captured copy of its project: it is given the project's checklist and the
      // project's tool servers started inside that copy (agents/orchestrator.ts AgentProjectFacilities.capturedToolServers),
      // nothing else of the project's (its hooks, long output and settings stay the host's, as for every captured step).
      const capturedProject = authority && runKey && projectToolsInCopy
        ? this.capturedStepProject(contractInputAuthoritySourceRoot(authority), cwd, runKey)
        : undefined;
      const project = projectHere ? toolDeps.projectFacilities?.(cwd) : capturedProject;
      const registered = composeTurnTools(registry, { program: {
        // A worker spawned for another surface gets that surface's state root, settings routing and admission.
        surfaceRoot: surface?.surfaceRoot ?? toolDeps.surfaceRoot,
        ...(surface?.configRouting !== undefined ? { configRouting: surface.configRouting } : {}),
        ...(surface?.readAdmissionPolicy !== undefined ? { readAdmissionPolicy: surface.readAdmissionPolicy } : {}),
        ...(surface?.settingsAdmissionPolicy !== undefined ? { settingsAdmissionPolicy: surface.settingsAdmissionPolicy } : {}),
      }, ...(project ? { project } : {}), host: {
        ...toolDeps,
        resolveConversation: () => currentSubagentConversation() ?? this.host.getToolDeps()?.resolveConversation?.(),
        ...(authority && capturedProcessManager ? { processManager: capturedProcessManager } : {}),
        contractRunner: toolDeps.contractRunner,
        // A run in another project works for that project, never the host's folder: its agent and workflow
        // tools start contracts there, its capability calls name it, and the host's own work plan and the host's
        // long-output folder are not its own (those are the project's, above).
        projectRoot: isDefaultCwd || authority ? defaultCwd : cwd,
        // The agent tool reads a finished agent's journal where this folder's runs keep it (runRecordsRootOf).
        ...(!authority && toolDeps.runRecordsRootOf ? { agentJournalRoot: toolDeps.runRecordsRootOf(cwd) } : {}),
        ...(projectHere && toolDeps.capabilityTools ? { capabilityTools: { ...toolDeps.capabilityTools, workingDirectory: () => cwd } } : {}),
        workingDirectory: cwd,
        ...(runtimeBus ? { runtimeBus } : {}),
        fileCache: isDefaultCwd && !authority ? toolDeps.fileCache : undefined,
        projectIndex: isDefaultCwd && !authority ? toolDeps.projectIndex : undefined,
        readAccessFilter,
        ...(authority
          ? {
              capturedReadAccess: readAccessFilter,
              capturedExec: {
                authority,
                root: cwd,
                readAccessFilter: ownerReadAccess,
                signal,
                dependencyInputs,
                nodeRuntimeAdmission,
                bunRuntimeAdmission,
              },
              capturedRegistry,
              capturedReplHistory,
              diagnosticsProvider: null,
            }
          : {}),
      } });
      // Keep the index registerAllTools built for us. Only for a non-default
      // cwd: for the default one it hands back the very object the composition
      // root passed in, which this class borrows and must not dispose.
      if (!isDefaultCwd || authority) this.ownedProjectIndexes.set(key, registered.projectIndex);
      this.registryDisposers.set(key, registered.dispose);
      if (runKey) this.runKeyedRegistries.add(key);
      registerChannelAgentTools(registry, toolDeps.channelRegistry ?? this.host.channelRegistry);
      toolDeps.decorateRegistry?.(registry);
      surface?.decorateRegistry?.(registry);
      if (authority) {
        const guarded = new ToolRegistry();
        for (const tool of registry.list())
          guarded.register(
            capturedInputTool(tool, authority, cwd, ownerReadAccess, signal),
            registry.registrationOptionsFor(tool.definition.name),
          );
        registry = guarded;
      }
      this.fullRegistries.set(key, registry);
    }
    return registry;
  }

  /**
   * What a step of planned work in a captured copy (`copyRoot`) of `projectRoot` has of its project: the project's
   * checklist and its tool servers started inside the copy, kept until the step's own registry (`runKey`) is let go.
   * The host's long-output folder stays the step's, as before. Undefined when the host builds no project facilities.
   */
  private capturedStepProject(projectRoot: string, copyRoot: string, runKey: string): AgentProjectFacilities | undefined {
    const toolDeps = this.host.getToolDeps();
    let project: AgentProjectFacilities | undefined;
    try { project = toolDeps?.projectFacilities?.(projectRoot); }
    catch (error) {
      logger.warn('AgentOrchestrator: a step\'s project facilities were not built; it runs without its tool servers and checklist', { projectRoot, error: summarizeError(error) });
      return undefined;
    }
    if (!project) return undefined;
    let servers: ReturnType<NonNullable<AgentProjectFacilities['capturedToolServers']>> | undefined;
    try { servers = project.capturedToolServers?.(copyRoot); }
    catch (error) { logger.warn('AgentOrchestrator: a step\'s tool servers were not started in its copy', { copyRoot, error: summarizeError(error) }); }
    if (servers) this.capturedStepServers.set(runKey, servers.release);
    return {
      ...(toolDeps?.overflowHandler ? { overflowHandler: toolDeps.overflowHandler } : {}),
      ...(project.workPlan ? { workPlan: project.workPlan } : {}),
      // Started on the step's first `mcp` call, not when the step starts: a step that uses no tool server starts none.
      ...(servers ? { mcpRegistry: servers.mcpRegistry, mcpConnect: servers.connect } : {}),
    };
  }

  /**
   * Build a ToolRegistry containing only the tools whose names appear in
   * the allowedNames list. Filters the provided full registry into a fresh
   * scoped registry.
   */
  buildScopedRegistry(
    allowedNames: string[],
    fullRegistry: ToolRegistry,
    captureAuthority?: import('../personal-capture/index.js').CaptureAuthorityDecision | undefined,
  ): ToolRegistry {
    // `agent` stays when the run's list names it (a schedule's or trigger's run is offered a conversation's tools, agent
    // included): what it starts is held to the fleet's ceiling and depth at the spawn (AgentManager admission).
    const allowed = new Set(allowedNames);
    // The same tool set over the same registry is built once and reused by every later run that asks for it (a
    // schedule's or trigger's run is offered a conversation's tools each time): registering every tool again screens
    // every definition again on each run. Not when this run's authority is bound onto a tool: that instance is its own.
    const cacheKey = captureAuthority ? undefined : [...allowed].sort().join('\u0000');
    const cached = cacheKey === undefined ? undefined : this.scopedRegistries.get(fullRegistry)?.get(cacheKey);
    if (cached) {
      cached.setCodemodeEnabled(fullRegistry.isCodemodeEnabled());
      return cached;
    }

    const scopedRegistry = new ToolRegistry();
    scopedRegistry.setCodemodeEnabled(fullRegistry.isCodemodeEnabled());
    for (const tool of fullRegistry.list()) {
      if (!allowed.has(tool.definition.name)) continue;
      // The profile tool writes under an authority the MODEL must not be able to
      // assert, a sentence inside a forwarded email claiming to be the owner
      // would otherwise walk straight through the write gate. So the authority
      // the composition root resolved for this turn is bound onto the instance
      // this run sees, and never appears in the tool's arguments.
      if (captureAuthority && isCaptureBindableTool(tool)) {
        scopedRegistry.register(tool.bindCapture(captureAuthority), fullRegistry.registrationOptionsFor(tool.definition.name));
        continue;
      }
      scopedRegistry.register(tool, fullRegistry.registrationOptionsFor(tool.definition.name));
    }

    if (cacheKey !== undefined) {
      const byNames = this.scopedRegistries.get(fullRegistry) ?? new Map<string, ToolRegistry>();
      // A few tool sets per registry at most (a job's own list, a conversation's); the oldest goes past eight.
      if (byNames.size >= 8) byNames.delete(byNames.keys().next().value!);
      byNames.set(cacheKey, scopedRegistry);
      this.scopedRegistries.set(fullRegistry, byNames);
    }
    return scopedRegistry;
  }
}
