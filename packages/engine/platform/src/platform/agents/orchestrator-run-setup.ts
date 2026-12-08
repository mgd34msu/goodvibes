import { join } from 'node:path';
import { createCapturedCodeContext } from './captured-code-context.js';
import { admitCapturedRegistryContext } from '../tools/registry-tool/captured-source.js';
import type { ContractActionPort } from '../tools/agent/contract-binding.js';
import { createCapturedExecNodeRuntimeAdmission } from '../tools/exec/captured-exec-runtime-input.js';
import { createCapturedExecBunRuntimeAdmission } from '../tools/exec/captured-bun-runtime-input.js';
import { admitCapturedExecDependency } from '../tools/exec/captured-exec-dependencies.js';
import {
  contractInputAuthoritySourceRoot,
  assertContractInputAuthority,
  assertContractInputReadAccess,
  type ContractInputAuthority,
} from '../contract/input-authority.js';
import { createCapturedReplHistory, disposeCapturedReplHistory } from '../tools/repl/captured.js';
import type { ConfigKey } from '../config/schema-types.js';
import { resolveAtRestPolicy } from '../runtime/at-rest-persistence.js';
import type { AgentMessageBus } from './message-bus.js';
import type { FeatureFlagManager } from '../runtime/feature-flags/manager.js';
import type { RuntimeEventBus } from '../runtime/events/index.js';
import type { AgentOrchestratorRunContext } from './orchestrator-runner.js';
import { decideInProject } from '../permissions/call-project.js';
import {
  buildPerTurnKnowledgeInjection,
  defaultTurnKnowledgeBudgetTokens,
  DEFAULT_TURN_KNOWLEDGE_RELEVANCE_FLOOR,
} from './turn-knowledge-injection.js';
import { memoryProjectOf } from '../state/memory-project.js';
import {
  isPassiveCodeInjectionEnabled,
  isPassiveKnowledgeInjectionEnabled,
  turnFlagSources,
} from '../core/orchestrator-turn-flags.js';
import { logger } from '../utils/logger.js';
import { summarizeError } from '../utils/error-display.js';
import type {
  AgentCancellationSource,
  AgentConversationSink,
  AgentOrchestratorEmitterCallbacks,
  AgentOrchestratorToolDeps,
  AgentProjectFacilities,
  AgentTurnKnowledge,
  AgentTurnKnowledgeInput,
  AgentWorkerSurface,
} from './orchestrator-types.js';
import type { OrchestratorRegistryPool } from './orchestrator-registry-pool.js';
import { resolveAgentFallbackOrder, resolveProviderForAgentRecord } from './orchestrator-provider-routing.js';

export interface BuildTurnKnowledgeOptions {
  readonly cwd: string;
  readonly project: AgentProjectFacilities | undefined;
  readonly input: AgentTurnKnowledgeInput;
  readonly toolDeps: AgentOrchestratorToolDeps | null;
  readonly featureFlagManager: FeatureFlagManager | null;
}

/**
 * One turn's knowledge in `cwd`, the same selection a terminal conversation's turn makes (core/orchestrator-turn-loop.ts):
 * the owner's memory for that project and their own, ranked against the turn's message and the conversation, within
 * the passive-injection budget and relevance floor; the project's code context when the code index and its flag are
 * on. Null when passive knowledge is off, there is no memory, or nothing cleared the floor.
 */
export async function buildTurnKnowledge(options: BuildTurnKnowledgeOptions): Promise<AgentTurnKnowledge | null> {
  const { cwd, project, input, toolDeps, featureFlagManager } = options;
  const memoryRegistry = toolDeps?.memoryRegistry;
  const config = toolDeps?.configManager;
  if (!memoryRegistry || !config) return null;
  const permissionManager = toolDeps?.permissionManager;
  // A project's turn reads its project's gates (a gate whose state is a setting follows the project's one settings
  // file), and its code index is the project's own, there only while that index is kept.
  const code = project?.codeIndex?.();
  const flags = project
    ? turnFlagSources(project.featureFlags ?? featureFlagManager, { isCodeInjectionSettingEnabled: () => code !== undefined })
    : turnFlagSources(featureFlagManager, { isCodeInjectionSettingEnabled: toolDeps?.isCodeInjectionSettingEnabled });
  if (!isPassiveKnowledgeInjectionEnabled(flags)) return null;
  try {
    const injection = await buildPerTurnKnowledgeInjection({
      memoryRegistry,
      project: memoryProjectOf(cwd),
      task: input.task,
      conversationTail: input.conversationTail,
      budgetTokens: defaultTurnKnowledgeBudgetTokens(input.contextWindow, config.get('agents.passiveInjection.budgetTokens')),
      relevanceFloor: config.get('agents.passiveInjection.relevanceFloor') ?? DEFAULT_TURN_KNOWLEDGE_RELEVANCE_FLOOR,
      alreadyInjectedIds: input.alreadyInjectedIds,
      turn: input.turn,
      ...(code ? { codeIndex: code.source, codeInjectionEnabled: isPassiveCodeInjectionEnabled(flags), codeLimit: config.get('agents.passiveInjection.codeLimit') } : {}),
      // A code chunk is read back from its file under the owner's read decision for this project, as the read tool would.
      ...(code && permissionManager ? { codeAuthority: { readAccessFilter: async (path: string) =>
        (await decideInProject(cwd, () => permissionManager.readAccess(path))) === 'allow' } } : {}),
    });
    if (!injection.block) return null;
    // The code chunks are checked once more as they are handed to the turn: a file changed since it was read is not
    // sent, and the memory records go alone.
    if (injection.assertCodeCurrent) {
      try { await injection.assertCodeCurrent(); }
      catch { return injection.memoryBlock ? { block: injection.memoryBlock, injectedIds: injection.record.injectedIds.filter((_, index) => injection.record.injectedSources[index] === 'memory') } : null; }
    }
    return { block: injection.block, injectedIds: injection.record.injectedIds };
  } catch (error) {
    // Optional context: its failure never stops the turn.
    logger.warn('AgentOrchestrator: a turn\'s knowledge was not read; it goes on without it', { workingDirectory: cwd, error: summarizeError(error) });
    return null;
  }
}

export interface BuildAgentRunContextOptions {
  readonly toolDeps: AgentOrchestratorToolDeps | null;
  readonly runtimeBus: RuntimeEventBus | null;
  readonly featureFlagManager: FeatureFlagManager | null;
  readonly conversationSink: AgentConversationSink | null;
  readonly cancellationSource: AgentCancellationSource | null;
  readonly messageBus: AgentMessageBus;
  readonly capturedBunRuntimeExecutable: string | undefined;
  readonly emitters: AgentOrchestratorEmitterCallbacks;
  readonly registryPool: OrchestratorRegistryPool;
  readonly workingDirectory?: string | undefined;
  readonly authority?: ContractInputAuthority | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly runKey?: string | undefined;
  readonly needsCapturedExec?: boolean | undefined;
  readonly needsCapturedRegistry?: boolean | undefined;
  readonly autonomousSource?: (() => import('../permissions/autonomous.js').AutonomousToolSource) | undefined;
  readonly autonomousPort?: ContractActionPort | undefined;
  readonly surface?: AgentWorkerSurface | undefined;
  readonly needsProjectTools?: boolean | undefined;
}

/**
 * Builds the per-invocation `AgentOrchestratorRunContext` including captured-input
 * runtime admissions, settlement cleanup, code index, hooks, and provider/registry seams.
 */
export async function buildAgentRunContext(options: BuildAgentRunContextOptions): Promise<AgentOrchestratorRunContext> {
  const {
    toolDeps,
    runtimeBus,
    featureFlagManager,
    conversationSink,
    cancellationSource,
    messageBus,
    capturedBunRuntimeExecutable,
    emitters,
    registryPool,
    workingDirectory,
    authority,
    signal,
    runKey,
    needsCapturedExec = false,
    needsCapturedRegistry = false,
    autonomousSource,
    autonomousPort,
    surface,
    needsProjectTools = false,
  } = options;
  const cwd = workingDirectory ?? toolDeps?.workingDirectory ?? '';
  const delivered = new Set<string>();
  const originalPermissionManager = toolDeps?.permissionManager;
  if (autonomousSource && (!originalPermissionManager?.admitAutonomous || !originalPermissionManager.autonomousPreparation))
    throw new Error('Native contract member requires the shared autonomous permission owner');
  if (authority && !originalPermissionManager)
    throw new Error('captured agent requires original-owner read authorization');
  // Wake/steer can reuse one captured authority for another actual run.
  // Only registry rebuilds inside this invocation retain the same journal.
  // Created after the guards above: a refused run has no settlement to close it.
  const capturedReplHistory = authority ? createCapturedReplHistory(authority, signal) : undefined;
  const processManager = toolDeps?.processManager;
  const inputResources = new Set<() => void>();
  let inputsRetired = false;
  const retainInputResource = (dispose: () => void): void => {
    if (inputsRetired) { dispose(); throw new Error('Captured runtime input owner ended'); }
    inputResources.add(dispose);
  };
  const disposeInputs = () => {
    if (inputsRetired) return;
    inputsRetired = true;
    const errors: unknown[] = [];
    for (const dispose of inputResources) {
      try { dispose(); } catch (error) { errors.push(error); }
    }
    inputResources.clear();
    if (errors.length) throw new AggregateError(errors, 'Captured runtime input cleanup failed');
  };
  let runSettlement: Promise<void> | undefined;
  const beforeRunSettlement = authority && capturedReplHistory ? () => {
    if (runSettlement) return runSettlement;
    const retained = Promise.withResolvers<void>();
    runSettlement = retained.promise;
    try {
      disposeCapturedReplHistory(capturedReplHistory);
      retained.resolve(Promise.resolve(processManager?.stopOwnedBoundaries(authority)).finally(disposeInputs));
    } catch (failure) {
      try { disposeInputs(); } catch (cleanup) { retained.reject(new AggregateError([failure, cleanup], 'Captured run cleanup failed')); return runSettlement; }
      retained.reject(failure);
    }
    return runSettlement;
  } : undefined;
  const contractHooks = toolDeps?.contractHooks;
  const ownerReadAccess = originalPermissionManager
    ? async (path: string): Promise<boolean> => (await originalPermissionManager.readAccess(path)) === 'allow'
    : undefined;
  const configManager = toolDeps?.configManager;
  const homeDirectory = configManager?.getHomeDirectory() ?? undefined;
  try {
    const dependency =
      authority && needsCapturedExec
        ? await admitCapturedExecDependency(
            { authority, root: cwd, readAccessFilter: ownerReadAccess, signal, retainInputResource },
            {
              sourceRoot: join(contractInputAuthoritySourceRoot(authority), 'node_modules'),
              targetRelativePath: 'node_modules',
            },
          )
        : undefined;
    const dependencyInputs = Object.freeze(dependency ? [dependency] : []);
    const nodeRuntimeAdmission = authority && needsCapturedExec
      ? createCapturedExecNodeRuntimeAdmission({
          authority, root: cwd, readAccessFilter: ownerReadAccess, signal, retainInputResource,
        })
      : undefined;
    const bunRuntimeAdmission = authority && needsCapturedExec
      ? createCapturedExecBunRuntimeAdmission({ authority, root: cwd, readAccessFilter: ownerReadAccess, signal, retainInputResource },
          capturedBunRuntimeExecutable === undefined ? undefined : { bunExecutable: capturedBunRuntimeExecutable })
      : undefined;
    if (authority) await assertContractInputAuthority(authority, cwd, signal);
    const capturedRegistry =
      authority && needsCapturedRegistry
        ? await admitCapturedRegistryContext(
            { authority, root: cwd, readAccessFilter: ownerReadAccess, signal },
            { homeDirectory, surfaceRoot: toolDeps?.surfaceRoot },
          )
        : undefined;
    if (authority) await assertContractInputAuthority(authority, cwd, signal);
    // Defensive getter: a config snapshot predating the atRest section must fall
    // back to the honest default, never throw out of an agent run.
    const atRestGet = configManager
      ? (key: string): unknown => {
          try {
            return configManager.get(key as ConfigKey);
          } catch {
            return undefined;
          }
        }
      : undefined;
    // A run in another project than the host's folder uses that project's own (its hooks), never the host's;
    // the host's code index describes the host's folder, so such a run is given none rather than the wrong one.
    const ownFolder = cwd === (toolDeps?.workingDirectory ?? '');
    const projectHere = !authority && (!ownFolder || toolDeps?.ownFolderIsProject === true);
    const project = projectHere ? toolDeps?.projectFacilities?.(cwd) : undefined;
    const turnHooks = !projectHere ? toolDeps?.toolCallHooks : project?.toolCallHooks;
    // A run in a project reads that project's code index (when it is on), never the host's.
    const projectCode = projectHere ? project?.codeIndex?.() : undefined;
    return {
      workingDirectory: cwd,
      // The run's journal is the host's record, kept with the host's records (never written into the project): the
      // daemon's records of the run's project, else the host's own folder.
      journalRoot: authority ? contractInputAuthoritySourceRoot(authority) : toolDeps?.runRecordsRootOf?.(cwd) ?? toolDeps?.workingDirectory ?? cwd,
      agentManager: toolDeps?.agentManager,
      contextAccountingHolder: toolDeps?.contextAccountingHolder,
      ...(autonomousSource ? { autonomousSource } : {}),
      ...(autonomousPort ? { autonomousPort } : {}),
      ...(authority || autonomousSource
        ? {
            beforeProviderRequest: async () => {
              autonomousSource?.();
              if (authority) {
                // Once per provider request: the view is the captured one (the batch,
                // before and after) and every path read so far still passes the owner's
                // policy (the paths delivered to the model are among them).
                await assertContractInputReadAccess(authority, ownerReadAccess, signal);
              }
              autonomousSource?.();
            },
          }
        : {}),
      surfaceRoot: toolDeps?.surfaceRoot ?? '',
      ...(toolDeps?.screenless ? { screenless: true } : {}),
      atRestPolicy: resolveAtRestPolicy(atRestGet),
      ...(configManager ? { configManager } : {}),
      runtimeBus,
      featureFlagManager,
      emitterContext: emitters.emitterContext,
      emitAgentProgress: emitters.emitAgentProgress,
      emitAgentStarted: emitters.emitAgentStarted,
      emitAgentCancelledEvent: emitters.emitAgentCancelledEvent,
      emitAgentFailedEvent: emitters.emitAgentFailedEvent,
      emitAgentCompletedEvent: emitters.emitAgentCompletedEvent,
      registerConversationSource: conversationSink
        ? (agentId, source) => conversationSink.register(agentId, source)
        : undefined,
      releaseConversationSource: conversationSink
        ? (agentId) => conversationSink.release(agentId)
        : undefined,
      getCancellationSignal: cancellationSource ? (agentId) => cancellationSource.get(agentId) : undefined,
      processManager,
      messageBus,
      knowledgeService: toolDeps?.knowledgeService,
      memoryRegistry: toolDeps?.memoryRegistry,
      codeReadAccessFilter: ownerReadAccess,
      codeIndex: authority ? createCapturedCodeContext({ authority, root: cwd, readAccessFilter: ownerReadAccess, registry: toolDeps?.memoryEmbeddingRegistry, signal })
        : projectHere ? projectCode?.source : ownFolder ? toolDeps?.codeIndex : undefined,
      isCodeInjectionSettingEnabled: toolDeps?.isCodeInjectionSettingEnabled,
      // A captured tree is not the shared index; only the shared one is reindexed, and only from its own folder.
      onCodeSourcesChanged: projectCode?.reindex.schedule
        ? (paths) => { for (const path of paths) projectCode.reindex.schedule?.(path); }
        : !authority && ownFolder && !projectHere && toolDeps?.codeIndexReindexScheduler?.schedule
          ? (paths) => { for (const path of paths) toolDeps?.codeIndexReindexScheduler?.schedule?.(path); }
          : undefined,
      onToolExecuted:
        toolDeps?.codeIndexReindexScheduler || toolDeps?.toolExecutionObserver || projectCode
          ? (toolName, args, success) => {
              if (projectCode) projectCode.reindex.onToolExecuted(toolName, args, success);
              else if (!authority && ownFolder) toolDeps?.codeIndexReindexScheduler?.onToolExecuted(toolName, args, success);
              // The run's project: its folder when it works in one, the captured input's project for a contract run.
              const turnProject = projectHere ? cwd : authority ? contractInputAuthoritySourceRoot(authority) : undefined;
              toolDeps?.toolExecutionObserver?.(toolName, args, success, { ...(turnProject ? { project: turnProject } : {}) });
            }
          : undefined,
      contractHooks: authority && contractHooks && processManager
        ? {
            onTurnEnd: (record, turn) => {
              void processManager.waitOwnedBoundaries(authority, signal).then(() => {
                signal?.throwIfAborted();
                contractHooks.onTurnEnd(record, turn);
              }).catch((error: unknown) => {
                logger.debug('Captured turn check stopped before execution settlement', { error: String(error) });
              });
            },
            holdCompletion: async (record, candidateOutput) => {
              await processManager.waitOwnedBoundaries(authority, signal);
              signal?.throwIfAborted();
              return contractHooks.holdCompletion(record, candidateOutput);
            },
          }
        : contractHooks,
      ...(beforeRunSettlement ? { beforeRunSettlement } : {}),
      archetypeLoader: toolDeps?.archetypeLoader,
      providerOptimizer: toolDeps?.providerOptimizer,
      providerRegistry: toolDeps!.providerRegistry!,
      ...(toolDeps?.permissionManager ? { permissionManager: toolDeps.permissionManager } : {}),
      ...(toolDeps?.hostedHarnesses ? { hostedHarnesses: toolDeps.hostedHarnesses } : {}),
      ...(turnHooks ? { hookDispatcher: turnHooks } : {}),
      getFullRegistry: () =>
        registryPool.getFullRegistry({
          workingDirectory: cwd,
          authority,
          signal,
          runKey,
          delivered,
          capturedOwnerRead: ownerReadAccess,
          dependencyInputs,
          capturedRegistry,
          capturedProcessManager: processManager,
          nodeRuntimeAdmission,
          bunRuntimeAdmission,
          capturedReplHistory,
          surface,
          projectToolsInCopy: needsProjectTools,
        }),
      buildScopedRegistry: (allowedNames, fullRegistry, captureAuthority) =>
        registryPool.buildScopedRegistry(allowedNames, fullRegistry, captureAuthority),
      resolveProviderForRecord: (providerRegistry, record, currentModel) =>
        resolveProviderForAgentRecord(providerRegistry, record, currentModel, toolDeps?.providerOptimizer, toolDeps?.configManager),
      resolveFallbackOrder: (providerRegistry, record, currentModel) =>
        resolveAgentFallbackOrder(providerRegistry, record, currentModel, toolDeps?.configManager),
    };
  } catch (error) {
    try { if (beforeRunSettlement) await beforeRunSettlement(); else disposeInputs(); }
    catch (cleanup) { throw new AggregateError([error, cleanup], 'Captured run construction and cleanup failed'); }
    throw error;
  }
}
