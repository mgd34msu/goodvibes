import { randomUUID } from 'node:crypto';
import { getContractActionSource, getContractActionPort, getSourceAttachments } from '../tools/agent/contract-binding.js';
import {
  getContractInputAuthority,
  contractInputAuthoritySourceRoot,
  assertContractInputAuthority,
  isCapturedInputPath,
} from '../contract/input-authority.js';
import type { ToolRegistry } from '../tools/registry.js';
import { AgentMessageBus } from './message-bus.js';
import type { ChannelPluginRegistry } from '../channels/index.js';
import { logger } from '../utils/logger.js';
import { summarizeError } from '../utils/error-display.js';
import type { AgentRecord } from '../tools/agent/index.js';
import type { FeatureFlagManager } from '../runtime/feature-flags/manager.js';
import type { RuntimeEventBus } from '../runtime/events/index.js';
import type { ProgressAudience } from './progress-audience.js';
import {
  emitAgentCancelled,
  emitAgentCompleted,
  emitAgentFailed,
  emitAgentProgress,
  emitAgentRunning,
} from '../runtime/emitters/index.js';
import { runAgentTask, type AgentOrchestratorRunContext } from './orchestrator-runner.js';
import { resolveWorkerHarness, runHostedHarnessAgentTask } from './harness-agent-runner.js';
import { forgetProjectFramework } from './orchestrator-observations.js';
import { decideInProject } from '../permissions/call-project.js';
import { currentUntrustedContentScope, getProcessUntrustedContentLedger, withUntrustedContentScope } from '../security/untrusted-content.js';
import { OrchestratorRegistryPool, sharedRegistryKey } from './orchestrator-registry-pool.js';
import { buildAgentRunContext, buildTurnKnowledge } from './orchestrator-run-setup.js';
import type {
  AgentCancellationSource,
  AgentConversationSink,
  AgentOrchestratorToolDeps,
  AgentProjectCodeIndex,
  AgentProjectFacilities,
  AgentProjectTurn,
  AgentTurnEnvironment,
  AgentTurnKnowledge,
  AgentTurnKnowledgeInput,
  AgentWorkerSurface,
} from './orchestrator-types.js';

export { summarizeToolArgs } from './orchestrator-utils.js';
export type {
  AgentCancellationSource,
  AgentConversationSink,
  AgentProjectCodeIndex,
  AgentProjectFacilities,
  AgentProjectTurn,
  AgentTurnEnvironment,
  AgentTurnKnowledge,
  AgentTurnKnowledgeInput,
  AgentWorkerSurface,
};

/**
 * AgentOrchestrator, runs AgentRecord tasks in-process.
 *
 * Each agent gets its own scoped ToolRegistry containing only the tools
 * listed in record.tools. The execution loop itself now lives in
 * `orchestrator-runner.ts`; this class owns shared registry/state wiring.
 */
export class AgentOrchestrator {
  /** Runs working in each non-default directory; at none, its project-framework reading is forgotten. */
  private readonly frameworkDirectoryRuns = new Map<string, number>();
  private readonly registryPool: OrchestratorRegistryPool;
  private toolDeps: AgentOrchestratorToolDeps | null = null;
  private featureFlagManager: FeatureFlagManager | null = null;
  private runtimeBus: RuntimeEventBus | null = null;
  private conversationSink: AgentConversationSink | null = null;
  private cancellationSource: AgentCancellationSource | null = null;
  private readonly channelRegistry: ChannelPluginRegistry | null;
  private readonly messageBus: import('./message-bus.js').AgentMessageBus;
  private readonly capturedBunRuntimeExecutable: string | undefined;

  constructor(
    config: {
      channelRegistry?: ChannelPluginRegistry | null | undefined;
      messageBus: import('./message-bus.js').AgentMessageBus;
      /** Absolute ordinary-Bun declaration from the host composition. */
      capturedBunRuntimeExecutable?: string | undefined;
    } = {
      messageBus: new AgentMessageBus(),
    },
  ) {
    this.capturedBunRuntimeExecutable = config.capturedBunRuntimeExecutable;
    this.channelRegistry = config.channelRegistry ?? null;
    this.messageBus = config.messageBus;
    this.registryPool = new OrchestratorRegistryPool({
      getToolDeps: () => this.toolDeps,
      getRuntimeBus: () => this.runtimeBus,
      channelRegistry: this.channelRegistry,
    });
  }

  setRuntimeBus(runtimeBus: RuntimeEventBus | null): void {
    this.runtimeBus = runtimeBus;
  }

  /** Set the FeatureFlagManager for context-window awareness gating. */
  setFeatureFlagManager(manager: FeatureFlagManager): void {
    this.featureFlagManager = manager;
  }

  /**
   * Wire the conversation-snapshot bridge through AgentConversationSink. Pass null to detach, createRunContext() then
   * omits the register/release callbacks entirely and orchestrator-runner's
   * `?.()` calls become no-ops.
   */
  setConversationSink(sink: AgentConversationSink | null): void {
    this.conversationSink = sink;
  }

  /**
   * Wire the cancellation bridge (see AgentCancellationSource). Pass
   * null to detach, createRunContext() then omits getCancellationSignal
   * entirely and orchestrator-runner's `?.()` call becomes a no-op, so every
   * tool call runs with `opts` undefined exactly as before this change.
   */
  setCancellationSource(source: AgentCancellationSource | null): void {
    this.cancellationSource = source;
  }

  private emitterContext(agentId: string): import('../runtime/emitters/index.js').EmitterContext {
    return {
      sessionId: 'agent-orchestrator',
      traceId: `agent-orchestrator:${agentId}`,
      source: 'agent-orchestrator',
    };
  }

  /**
   * `audience` is required rather than defaulted so a new caller has to answer
   * "who is this for" at the call site. See agents/progress-audience.ts: an
   * unanswered one used to mean "everyone", and the tool trace ended up on the
   * owner's phone.
   */
  private emitAgentProgress(recordId: string, progress: string, audience: ProgressAudience): void {
    if (!this.runtimeBus) return;
    emitAgentProgress(this.runtimeBus, this.emitterContext(recordId), {
      agentId: recordId,
      progress,
      audience,
    });
  }

  private emitAgentStarted(recordId: string): void {
    if (!this.runtimeBus) return;
    emitAgentRunning(this.runtimeBus, this.emitterContext(recordId), { agentId: recordId });
  }

  private emitAgentCancelledEvent(recordId: string, reason: string): void {
    if (!this.runtimeBus) return;
    emitAgentCancelled(this.runtimeBus, this.emitterContext(recordId), {
      agentId: recordId,
      reason,
    });
  }

  private emitAgentFailedEvent(recordId: string, error: string, durationMs: number): void {
    if (!this.runtimeBus) return;
    emitAgentFailed(this.runtimeBus, this.emitterContext(recordId), {
      agentId: recordId,
      error,
      durationMs,
    });
  }

  private emitAgentCompletedEvent(
    recordId: string,
    durationMs: number,
    output: string,
    toolCallsMade: number,
    usage: AgentRecord['usage'] | undefined,
  ): void {
    if (!this.runtimeBus) return;
    emitAgentCompleted(this.runtimeBus, this.emitterContext(recordId), {
      agentId: recordId,
      durationMs,
      output,
      toolCallsMade,
      usage,
    });
  }

  /**
   * Inject shared file-cache and project-index so agent tools share state with main session.
   * Call once during application startup, before any agents are spawned.
   */
  setDependencies(toolDeps: AgentOrchestratorToolDeps): void {
    this.toolDeps = toolDeps;
    this.registryPool.resetOnDependenciesChange();
  }

  /**
   * Release everything this orchestrator started that outlives a turn: today
   * that is the ProjectIndex it builds for each non-default working directory,
   * each holding a debounced 5s flush timer. Called by the runtime graph's
   * disposal scope. Idempotent.
   */
  dispose(): void {
    this.registryPool.dispose();
  }

  /**
   * Returns the fully-populated ToolRegistry for this orchestrator's DEFAULT
   * working directory. Used by companion chat to execute tool calls emitted
   * by the LLM, companion chat has no per-call cwd override, so this always
   * resolves to `this.toolDeps.workingDirectory`. Delegates to the
   * lazy-initialized internal registry cache.
   */
  getToolRegistry(): ToolRegistry {
    return this.registryPool.getFullRegistry();
  }

  /**
   * The ONE way a turn this host runs gets its environment in a project (a web chat's turn, a hosted or handed-off
   * turn; a run of this orchestrator's own agents is built the same way in runAgent): the registry rooted in that
   * folder with the project's tool servers, checklist, changed-files record and long-output folder, the project's
   * hooks for its tool calls, and the step after the turn (a checkpoint of the project when its files changed).
   * Made once per project and reused by every later turn there; the turn releases it when it ends. No folder (or the
   * host's own): the host's own registry and hooks, as before.
   */
  acquireTurnEnvironment(workingDirectory?: string): AgentTurnEnvironment {
    const defaultCwd = this.toolDeps?.workingDirectory ?? '';
    const cwd = workingDirectory ?? defaultCwd;
    if (cwd === defaultCwd && this.toolDeps?.ownFolderIsProject !== true) {
      const hooks = this.toolDeps?.toolCallHooks ?? undefined;
      return {
        workingDirectory: cwd,
        registry: this.registryPool.getFullRegistry(),
        ...(hooks ? { toolCallHooks: hooks } : {}),
        ready: () => Promise.resolve(),
        knowledge: (input) => buildTurnKnowledge({ cwd, project: undefined, input, toolDeps: this.toolDeps, featureFlagManager: this.featureFlagManager }),
        afterTurn: () => {},
        release: async () => {},
      };
    }
    // The host's own folder when it is a project (a project's Work graph): its registry is the host's shared one, kept.
    const own = cwd === defaultCwd;
    const key = sharedRegistryKey(cwd, undefined);
    if (!own) this.registryPool.incrementRunCount(key);
    let registry: ToolRegistry;
    let project: AgentProjectFacilities | undefined;
    try {
      registry = own ? this.registryPool.getFullRegistry() : this.registryPool.getFullRegistry({ workingDirectory: cwd });
      project = this.toolDeps?.projectFacilities?.(cwd);
    } catch (error) {
      if (!own) this.registryPool.decrementRunCountOnError(key);
      throw error;
    }
    let released = own;
    return {
      workingDirectory: cwd,
      registry,
      ...(project?.toolCallHooks ? { toolCallHooks: project.toolCallHooks } : {}),
      ...(project?.hookDispatcher ? { hookDispatcher: project.hookDispatcher } : {}),
      ...(project?.configManager ? { configManager: project.configManager } : {}),
      ...(project ? { project } : {}),
      ready: () => project?.ready?.() ?? Promise.resolve(),
      knowledge: (input) => buildTurnKnowledge({ cwd, project, input, toolDeps: this.toolDeps, featureFlagManager: this.featureFlagManager }),
      afterTurn: (turn) => {
        try { project?.afterTurn?.(turn); }
        catch (error) { logger.warn('AgentOrchestrator: the project\'s after-turn step failed', { workingDirectory: cwd, error: summarizeError(error) }); }
      },
      release: async () => {
        if (released) return;
        released = true;
        await this.registryPool.releaseSharedRunCount(key, true);
      },
    };
  }

  /**
   * The tools of the person's own things this host gives every turn it runs (remote runners, the owner profile, and its
   * own registry decoration: mail and calendar, the paired phone), for a turn whose registry is composed elsewhere in
   * this host (a hosted session's), so every door's turn has the same.
   */
  hostTurnTools(): {
    readonly remoteRunnerRegistry?: import('../runtime/remote/index.js').RemoteRunnerRegistry | undefined;
    readonly personalCapture?: import('../personal-capture/index.js').PersonalCaptureHolder | undefined;
    readonly decorateRegistry?: ((registry: ToolRegistry) => void) | undefined;
    readonly memoryRegistry?: import('../state/index.js').MemoryRegistry | undefined;
  } {
    const deps = this.toolDeps;
    return {
      ...(deps?.memoryRegistry ? { memoryRegistry: deps.memoryRegistry } : {}),
      ...(deps?.remoteRunnerRegistry ? { remoteRunnerRegistry: deps.remoteRunnerRegistry } : {}),
      ...(deps?.personalCapture ? { personalCapture: deps.personalCapture } : {}),
      ...(deps?.decorateRegistry ? { decorateRegistry: (registry: ToolRegistry) => this.toolDeps?.decorateRegistry?.(registry) } : {}),
    };
  }

  /**
   * Run an agent task described by the given record. Honors
   * `record.workingDirectory` when set (see AgentInput.workingDirectory),
   * every tool this run's registry exposes is bound to that cwd instead of
   * the orchestrator's default.
   */
  async runAgent(record: AgentRecord): Promise<void> {
    const authority = getContractInputAuthority(record);
    const autonomousSource = getContractActionSource(record);
    if (record.contractId && this.toolDeps?.contractRunner?.get(record.contractId)?.nativeSource !== undefined && !autonomousSource)
      throw new Error('Native member has no construction-owned action source');
    const cwd = record.workingDirectory ?? this.toolDeps?.workingDirectory ?? '';
    if (!authority && isCapturedInputPath(cwd))
      throw new Error('captured view has no construction-owned input authority');
    const signal = this.cancellationSource?.get(record.id);
    const runKey = authority ? `${cwd}:captured-run:${randomUUID()}` : undefined;
    if (authority) await assertContractInputAuthority(authority, cwd, signal);
    // Asked here, under the spawning turn's execution context: the surface this worker is built for.
    const surface = this.toolDeps?.workerSurface?.();
    const defaultCwd = this.toolDeps?.workingDirectory ?? '';
    // A registry for a dedicated worktree lives only while a run uses it; the default one is shared and stays,
    // and so does the default directory's registry for a surface, which every worker that surface spawns there reuses.
    const sharedKey = runKey === undefined ? sharedRegistryKey(cwd, surface) : undefined;
    const countedKey = sharedKey !== defaultCwd ? sharedKey : undefined;
    if (countedKey !== undefined) this.registryPool.incrementRunCount(countedKey);
    // Runs per non-default directory, whatever registry they use: the project-framework reading of a
    // directory (a worktree) is forgotten once no run works there.
    const frameworkDirectory = cwd !== defaultCwd ? cwd : undefined;
    if (frameworkDirectory !== undefined) this.frameworkDirectoryRuns.set(frameworkDirectory, (this.frameworkDirectoryRuns.get(frameworkDirectory) ?? 0) + 1);
    let context: AgentOrchestratorRunContext | undefined;
    try {
      context = await buildAgentRunContext({
        toolDeps: this.toolDeps,
        runtimeBus: this.runtimeBus,
        featureFlagManager: this.featureFlagManager,
        conversationSink: this.conversationSink,
        cancellationSource: this.cancellationSource,
        messageBus: this.messageBus,
        capturedBunRuntimeExecutable: this.capturedBunRuntimeExecutable,
        registryPool: this.registryPool,
        emitters: {
          emitterContext: (agentId) => this.emitterContext(agentId),
          emitAgentProgress: (recordId, progress, audience) => this.emitAgentProgress(recordId, progress, audience),
          emitAgentStarted: (recordId) => this.emitAgentStarted(recordId),
          emitAgentCancelledEvent: (recordId, reason) => this.emitAgentCancelledEvent(recordId, reason),
          emitAgentFailedEvent: (recordId, error, durationMs) => this.emitAgentFailedEvent(recordId, error, durationMs),
          emitAgentCompletedEvent: (recordId, durationMs, output, toolCallsMade, usage) =>
            this.emitAgentCompletedEvent(recordId, durationMs, output, toolCallsMade, usage),
        },
        workingDirectory: cwd,
        authority,
        signal,
        runKey,
        needsCapturedExec: record.tools.some((name) => ['exec', 'write', 'edit', 'repl'].includes(name)),
        needsCapturedRegistry: record.tools.includes('registry'),
        autonomousSource,
        autonomousPort: getContractActionPort(record),
        surface,
        // A step of planned work that names its project's tool servers or checklist is given them in its copy.
        needsProjectTools: record.tools.some((name) => name === 'mcp' || name === 'work_plan'),
      });
      // A native request's files reach the agents that do its work, read through the chat attachment path.
      // Kept with the contract's source getter (whichever runner owns the contract), else read from this runner's contract.
      const attachments = getSourceAttachments(autonomousSource)
        ?? (record.contractId ? this.toolDeps?.contractRunner?.get(record.contractId)?.nativeSource?.attachments : undefined);
      if (attachments && attachments.length > 0) context = { ...context, taskAttachments: { attachments, artifacts: this.toolDeps?.artifacts ?? null } };
      // Every permission decision of this run is made for its own project (a captured view's: the project it was
      // captured from): that project's rules, folder trust and session answers, never the folder this daemon started in.
      const runContext = context;
      const workerHarness = authority === undefined && autonomousSource === undefined
        ? resolveWorkerHarness(record, runContext.configManager)
        : 'native';
      const useHostedHarness = workerHarness !== 'native';
      const run = () => decideInProject(
        authority ? contractInputAuthoritySourceRoot(authority) : cwd,
        () => {
          if (!useHostedHarness) {
            return runAgentTask(runContext, record);
          }
          if (!runContext.hostedHarnesses) {
            throw new Error(
              `Worker harness "${workerHarness}" is configured, but this host has no HostedHarnessManager wired. Check your daemon/runtime composition or switch agents.harness to "native".`,
            );
          }
          return runHostedHarnessAgentTask(runContext, record, workerHarness, runContext.hostedHarnesses);
        },
      );
      // What a run of its own (a schedule, a trigger, a channel's agent) reads from outside is its own: judged against its
      // own outward actions, never counted in another project's or conversation's turn. A run started inside a
      // conversation's or a piece of work's window stays in that window (stricter, never looser).
      if (currentUntrustedContentScope() !== undefined) await run();
      else {
        await withUntrustedContentScope(`agent:${record.id}`, () => {
          getProcessUntrustedContentLedger().startTurn();
          return run();
        });
      }
    } finally {
      // A run in another project ends as a turn there does: a checkpoint of that project when its files changed.
      if (!authority && (cwd !== defaultCwd || this.toolDeps?.ownFolderIsProject === true)) {
        try { this.toolDeps?.projectFacilities?.(cwd).afterTurn?.({ agentId: record.id, ...(record.sessionId ? { sessionId: record.sessionId } : {}) }); }
        catch (error) { logger.warn('AgentOrchestrator: the project\'s after-run step failed', { workingDirectory: cwd, error: summarizeError(error) }); }
      }
      try {
        // The captured code source belongs to this run; the shared one is not ours to close.
        if (authority) context?.codeIndex?.dispose?.();
        await context?.beforeRunSettlement?.();
      }
      finally {
        if (frameworkDirectory !== undefined) {
          const left = (this.frameworkDirectoryRuns.get(frameworkDirectory) ?? 1) - 1;
          if (left > 0) this.frameworkDirectoryRuns.set(frameworkDirectory, left);
          else {
            this.frameworkDirectoryRuns.delete(frameworkDirectory);
            forgetProjectFramework(frameworkDirectory);
          }
        }
        if (runKey) await this.registryPool.releaseRegistry(runKey);
        else if (countedKey !== undefined) {
          await this.registryPool.releaseSharedRunCount(countedKey, cwd !== defaultCwd);
        }
      }
    }
  }
}
