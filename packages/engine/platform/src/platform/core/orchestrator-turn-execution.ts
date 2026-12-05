import type { AutonomousToolSource } from '../permissions/autonomous.js';
import { failNativeConversationTurn, type NativeConversationTurnAdmission } from './native-turn-admission.js';
import { phaseIsCompacting, phaseWithStreaming } from './turn-phase.js';
import {
  isNativeConversationTurn,
  markNativeConversationTurnEffectsPossible,
  nativeConversationTurnCanRetry,
} from './native-turn-scope.js';
import { TurnHookOwner, bindTurnHookDispatcher } from '../hooks/turn-ownership.js';
import { completedContractEvidence } from './response-completion-contracts.js';
import { resolveCompactionStrategy } from './conversation-compaction.js';
import type { ToolCall, ToolResult } from '../types/tools.js';
import { ProviderError } from '../types/errors.js';
import type { ModelDefinition, ProviderRegistry } from '../providers/registry.js';
import type { ContentPart } from '../providers/interface.js';
import { notifyCompletion } from '../utils/notify.js';
import { logger } from '../utils/logger.js';
import { summarizeError } from '../utils/error-display.js';
import { startTurnForOwnerInput } from '../security/turn-boundary.js';
import { estimateConversationTokens } from './context-compaction.js';
import type { SessionLineageTracker } from './session-lineage.js';
import type { OrchestratorFollowUpRuntime } from './orchestrator-follow-up-runtime.js';
import type { ToolCallAbortRegistry } from './orchestrator-live-turn.js';
import type { AgentManager } from '../tools/agent/index.js';
import type { ContractIntake, ContractRunner } from '../contract/index.js';
import { isWaitingForPlannerRoute } from '../contract/planner-route-wait.js';
import type { TurnSubmissionOwner } from './turn-submission.js';
import type { CacheHitTracker } from '../providers/cache-strategy.js';
import type { IdempotencyClaim, IdempotencyStore } from '../runtime/idempotency/index.js';
import { toolFormatTelemetry } from '../runtime/telemetry/tool-format-telemetry.js';
import type { ReconciliationReason } from './tool-reconciliation.js';
import type { FeatureFlagManager } from '../runtime/feature-flags/manager.js';
import type { CompactionManager } from '../runtime/compaction/index.js';
import type { HelperModel } from '../config/helper-model.js';
import { emitPreflightFail, emitTurnSubmitted } from '../runtime/emitters/index.js';
import {
  executeToolCalls,
  reconcileUnresolvedToolCalls,
  toolBudgetFromConfig,
} from './orchestrator-tool-runtime.js';
import { maxParallelToolCalls } from './tool-batch.js';
import {
  checkContextWindowPreflight,
  handlePostTurnContextMaintenance,
} from './orchestrator-context-runtime.js';
import {
  createEmitterContext,
  estimateFreshTurnInputTokens,
  getCacheHitTracker,
  getIdempotencyStore,
  getSessionLineageTracker,
  requireConfigManager,
  requireProviderRegistry,
} from './orchestrator-runtime.js';
import { prepareConversationForTurn } from './orchestrator-turn-helpers.js';
import { executeOrchestratorTurnLoop, type TurnFailoverMove } from './orchestrator-turn-loop.js';
import type { VerificationStore } from './verification/store.js';
import { recordTurnInjection } from '../agents/turn-knowledge-injection.js';
import type { OrchestratorUsageTotals } from './orchestrator-usage.js';
import type { NativeConversationTurnPermit } from '../workflow/work-ledger/native-intake-client.js';
import {
  TurnNotReadyError,
  type HookDispatcherLike,
  type OrchestratorUserInputOptions,
} from './orchestrator-types.js';
import {
  confirmModelPriceChange,
  handleOrchestratorTurnError,
  readinessRefusal,
  recordOrchestratorTurnChanges,
  watchOrchestratorTurnFailureFacts,
  type OrchestratorTurnErrorHost,
} from './orchestrator-turn-errors.js';

type OrchestratorConfigManager = ReturnType<typeof requireConfigManager>;

export interface OrchestratorTurnExecutionHost extends Omit<OrchestratorTurnErrorHost, 'reconcileUnresolvedToolCalls'> {
  readonly getViewportHeight: () => number;
  readonly scrollToEnd: (vHeight: number) => void;
  readonly getSystemPrompt: (signal?: AbortSignal) => string | Promise<string>;
  readonly getDynamicSystemPrompt?: ((signal?: AbortSignal) => string | undefined | Promise<string | undefined>) | undefined;
  readonly hookDispatcher: HookDispatcherLike | null;
  readonly flagManager: FeatureFlagManager | null;
  readonly agentManager: Pick<AgentManager, 'list' | 'spawn'> & Partial<Pick<AgentManager, 'join'>>;
  readonly contractRunner: Pick<ContractRunner, 'list'>;
  readonly contractIntake: ContractIntake | undefined;
  readonly ownedSessionLineageTracker: SessionLineageTracker;
  readonly ownedIdempotencyStore: IdempotencyStore;
  readonly ownedCacheHitTracker: CacheHitTracker;
  readonly submissionOwner: TurnSubmissionOwner;
  readonly toolCallAborts: ToolCallAbortRegistry;
  readonly followUpRuntime: OrchestratorFollowUpRuntime;
  readonly usage: OrchestratorUsageTotals;
  readonly turnFailoverListeners: Set<(move: TurnFailoverMove) => void>;
  readonly passiveKnowledgeInjectionBudgetTokens: number | undefined;
  readonly passiveKnowledgeInjectionRelevanceFloor: number | undefined;
  readonly getHelperModel: () => HelperModel;
  readonly getCompactionManager: () => CompactionManager | null;
  readonly getMessageQueueLength: () => number;
  readonly takeTurnSteers: () => readonly string[];
  readonly getActiveNativeConversationPermit: () => NativeConversationTurnPermit | undefined;
  readonly getCurrentSubmissionKey: () => string | null;
  readonly setCurrentSubmissionKey: (key: string | null) => void;
  readonly getCompletionActivity: () => { readonly phase: 'checking' | 'waiting'; readonly startedAtMs: number } | null;
  readonly setCompletionActivity: (activity: { readonly phase: 'checking' | 'waiting'; readonly startedAtMs: number } | null) => void;
  readonly getLastInputTokens: () => number;
  readonly setLastInputTokens: (value: number) => void;
  readonly setLastEffectiveSystemPrompt?: ((value: string) => void) | undefined;
  readonly setLastRequestInputTokens: (value: number) => void;
  readonly setStreamingInputTokens: (value: number) => void;
  readonly addStreamingOutputTokens: (value: number) => void;
  readonly setCompacting: (value: boolean) => void;
  readonly startThinking: (estimatedInputTokens?: number, resume?: boolean) => void;
  readonly stopThinking: () => void;
  readonly abort: () => void;
  readonly isReconciliationEnabled: () => boolean;
  readonly isPassiveKnowledgeInjectionEnabled: () => boolean;
  readonly isPassiveCodeInjectionEnabled: () => boolean;
  readonly sessionVerificationStore: (
    workingDirectory: string | undefined,
    sessionId: string,
    onNotice: (notice: string) => void,
  ) => VerificationStore;
}

function toErrorHost(host: OrchestratorTurnExecutionHost): OrchestratorTurnErrorHost {
  return {
    ...host,
    reconcileUnresolvedToolCalls: (resolvedResults, reason) =>
      reconcileOrchestratorPendingToolCalls(host, resolvedResults, reason),
  };
}

/** Compaction never outlives the maintenance pass that started it, whatever that pass threw. */
function settleCompacting(host: Pick<OrchestratorTurnExecutionHost, 'getPhase' | 'setCompacting'>): void {
  if (phaseIsCompacting(host.getPhase())) host.setCompacting(false);
}

/**
 * The session state and compaction seams the preflight and post-turn context
 * maintenance share. `isCompacting`, `signal` and `modelContextWarning` are
 * values captured at the start of one pass; build these deps per pass, never
 * cache them across passes or turns.
 */
function buildContextMaintenanceDeps(
  host: OrchestratorTurnExecutionHost,
  configManager: OrchestratorConfigManager,
  providerRegistry: ProviderRegistry,
) {
  const coreServices = host.getCoreServices();
  return {
    conversation: host.conversation,
    agentManager: host.agentManager,
    contractRunner: host.contractRunner,
    planManager: isNativeConversationTurn() ? null : coreServices.planManager ?? null,
    sessionMemoryStore: coreServices.sessionMemoryStore ?? null,
    configManager,
    providerRegistry,
    sessionLineageTracker: getSessionLineageTracker(coreServices, host.ownedSessionLineageTracker),
    runtimeBus: host.runtimeBus,
    emitterContext: (id: string) => createEmitterContext(host.getSessionId(), id),
    hookDispatcher: bindTurnHookDispatcher(host.hookDispatcher, host.state.turnHookOwner),
    sessionId: host.getSessionId(),
    requestRender: host.requestRender,
    isCompacting: phaseIsCompacting(host.getPhase()),
    setIsCompacting: (value: boolean) => { host.setCompacting(value); },
    modelContextWarning: host.state.modelContextWarning,
    clearModelContextWarning: () => { host.state.modelContextWarning = null; },
    getSystemPrompt: host.getSystemPrompt,
    ...(host.getDynamicSystemPrompt ? { getDynamicSystemPrompt: host.getDynamicSystemPrompt } : {}),
    signal: host.getAbortSignal(),
    compactionManager: host.getCompactionManager(),
    helperModel: host.getHelperModel(),
    // Both compaction entry points (the pre-request check and the post-turn one) honour the strategy setting.
    getCompactionStrategy: () => resolveCompactionStrategy(
      configManager.get('behavior.compactionStrategy'),
      host.flagManager?.isEnabled('compaction-distiller-strategy') ?? false,
    ),
  };
}

/**
 * Pre-flight context window check: estimate the pending request's tokens vs
 * the model's window; over-limit compacts first (when enabled), then errors
 * with specific counts. Returns 'ok' | 'compacted' | 'error'.
 */
async function checkOrchestratorContextWindowPreflight(
  host: OrchestratorTurnExecutionHost,
  turnId: string,
  model: ModelDefinition,
): Promise<'ok' | 'compacted' | 'error'> {
  let result: 'ok' | 'compacted' | 'error';
  try {
    const coreServices = host.getCoreServices();
    result = await checkContextWindowPreflight(
      buildContextMaintenanceDeps(host, requireConfigManager(coreServices), requireProviderRegistry(coreServices)),
      turnId,
      model,
    );
  } finally {
    settleCompacting(host);
  }
  // Compaction replaced the transcript, so the old turn-start position no
  // longer names this turn's boundary. A later cancel rolls back only what
  // this turn adds after the compacted history.
  if (result === 'compacted') host.state.turnStartMessageCount = host.conversation.getMessageCount();
  return result;
}

/**
 * Reconcile unresolved tool calls at turn end (non-empty pendingToolCalls
 * or malformed provider response): inject synthetic error results, add a
 * system message, emit TOOL_RECONCILED. Gate-off logs and no-ops.
 */
export function reconcileOrchestratorPendingToolCalls(
  host: Pick<
    OrchestratorTurnExecutionHost,
    | 'conversation'
    | 'runtimeBus'
    | 'state'
    | 'getSessionId'
    | 'isReconciliationEnabled'
    | 'getCurrentSubmissionKey'
    | 'getAbortSignal'
  >,
  resolvedResults: ToolResult[],
  reason: ReconciliationReason,
): void {
  reconcileUnresolvedToolCalls({
    conversation: host.conversation,
    runtimeBus: host.runtimeBus,
    emitterContext: (id) => createEmitterContext(host.getSessionId(), id),
    isReconciliationEnabled: () => host.isReconciliationEnabled(),
    currentSubmissionKey: host.getCurrentSubmissionKey(),
    pendingToolCalls: host.state.pendingToolCalls,
    setPendingToolCalls: (calls) => { host.state.pendingToolCalls = calls; },
    turnCancelled: host.getAbortSignal()?.aborted === true,
  }, resolvedResults, reason);
}

/** Execute one batch of model-requested tool calls and record telemetry + turn file changes. */
async function executeOrchestratorToolCalls(
  host: OrchestratorTurnExecutionHost,
  turnId: string,
  calls: ToolCall[],
  sourceOf: () => AutonomousToolSource,
): Promise<ToolResult[]> {
  if (calls.length > 0) markNativeConversationTurnEffectsPossible();
  const settled: ToolResult[] = [];
  const conversation = host.conversation;
  const pendingAtStart = host.state.pendingToolCalls;
  const servicesAtStart = host.getCoreServices();
  let results: ToolResult[];
  try {
    results = await executeToolCalls({
      autonomousSource: sourceOf,
      turnSignal: host.getAbortSignal(),
      hookOwner: host.state.turnHookOwner ?? undefined,
      toolRegistry: host.toolRegistry,
      permissionManager: host.permissionManager,
      hookDispatcher: bindTurnHookDispatcher(host.hookDispatcher, host.state.turnHookOwner),
      runtimeBus: host.runtimeBus,
      sessionId: host.getSessionId(),
      emitterContext: (id) => createEmitterContext(host.getSessionId(), id),
      onToolExecuted: servicesAtStart.codeIndexReindexScheduler
        ? (toolName, args, success) => host.getCoreServices().codeIndexReindexScheduler!.onToolExecuted(toolName, args, success)
        : undefined,
      toolCallSignals: host.toolCallAborts,
      toolBudget: () => toolBudgetFromConfig(host.getCoreServices().configManager),
      maxParallel: () => maxParallelToolCalls(host.getCoreServices().configManager),
      workingDirectory: servicesAtStart.configManager?.getWorkingDirectory() ?? undefined,
      onToolSettled: (result) => { settled.push(result); },
    }, turnId, calls);
  } catch (error) {
    if (settled.length) {
      // The batch did not return, but these effects already have real receipts.
      // Retain them before cancellation reconciliation synthesizes missing ones.
      conversation.addToolResults(settled);
      if (host.state.pendingToolCalls === pendingAtStart) {
        const resolved = new Set(settled.map((result) => result.callId));
        host.state.pendingToolCalls = pendingAtStart.filter((call) => !resolved.has(call.id));
      }
    }
    throw error;
  }
  // Per-model edit-failure + exec-expectation-miss telemetry (measurement only;
  // must never disturb the tool-execution path, so model resolution is defensive).
  let model = 'unknown';
  try {
    model = host.getCoreServices().providerRegistry?.getCurrentModel()?.registryKey ?? 'unknown';
  } catch {
    // No configured provider (e.g. a bare test harness), record under 'unknown'.
  }
  toolFormatTelemetry.observeToolResults(model, calls, results);
  recordOrchestratorTurnChanges(host, calls, results);
  return results;
}

/**
 * Phase 1: Idempotency fence, event emission, adaptive planner, plan injection, thinking start.
 * Returns null when the turn is a duplicate in-flight submission that should not execute.
 */
function runOrchestratorTurnPreflight(
  host: OrchestratorTurnExecutionHost,
  text: string,
  content: ContentPart[] | undefined,
  options: OrchestratorUserInputOptions | undefined,
  resume: boolean,
  turnId: string,
): { submissionKey: string; submissionClaim: IdempotencyClaim | undefined; turnId: string } | null {
  const idempotencyStore = getIdempotencyStore(host.getCoreServices(), host.ownedIdempotencyStore);
  const submissionKey = host.submissionOwner.keyFor({
    sessionId: host.getSessionId(),
    position: host.conversation.getMessageCount(),
    text,
    content,
  }, !!options?.nativeConversationTurnPermit);
  const submissionCheck = idempotencyStore.checkAndRecord(submissionKey);
  // A retried prompt can have the same transcript position. Execution IDs
  // must never alias an old cancellation target, even before admission:
  // `turnId` is the fresh id the turn's own scope was opened with.

  if (submissionCheck.status === 'in-flight') {
    const reason = 'Duplicate turn submission rejected because an equivalent turn is already in flight.';
    logger.warn('Orchestrator: duplicate turn submission detected (in-flight), rejecting', {
      sessionId: host.getSessionId(),
      submissionKey,
    });
    if (host.runtimeBus) {
      const ctx = createEmitterContext(host.getSessionId(), turnId);
      emitTurnSubmitted(host.runtimeBus, ctx, {
        turnId,
        prompt: text,
        ...(options?.origin ? { origin: options.origin } : {}),
      });
      emitPreflightFail(host.runtimeBus, ctx, {
        turnId,
        reason,
        stopReason: 'preflight_failed',
      });
    }
    return null;
  }
  host.setCurrentSubmissionKey(submissionKey);
  // This turn's hold on its submission record: only the record it created is settled by it.
  const submissionClaim = submissionCheck.status === 'new' ? submissionCheck.claim : undefined;

  // Reserve and bind before publishing TURN_SUBMITTED, so any observer of it
  // (the bus delivers on a microtask) already sees this turn as the owner.
  try {
    host.setPhase('thinking');
    host.startThinking(undefined, resume);
    host.state.turnHookOwner = new TurnHookOwner(host.getSessionId(), turnId, host.getAbortSignal()!);
    host.turnCancellation.begin(turnId, () => host.abort());

    if (host.runtimeBus) {
      emitTurnSubmitted(host.runtimeBus, createEmitterContext(host.getSessionId(), turnId), {
        turnId,
        prompt: text,
        ...(options?.origin ? { origin: options.origin } : {}),
      });
    }
  } catch (error) {
    // The turn's own clean-up has not been reached yet, so a throw here (a product's
    // render callback, say) must release what was reserved: otherwise the orchestrator
    // stays occupied and the same text is refused as an in-flight duplicate.
    host.turnCancellation.end(turnId);
    try {
      submissionClaim?.fail();
    } finally {
      host.submissionOwner.release(submissionKey);
      if (host.getCurrentSubmissionKey() === submissionKey) host.setCurrentSubmissionKey(null);
      try {
        host.stopThinking();
      } finally {
        host.setPhase(host.getActiveNativeConversationPermit() === undefined ? 'idle' : 'settling');
      }
    }
    throw error;
  }

  return { submissionKey, submissionClaim, turnId };
}

/** Phase 2: Execute the LLM streaming loop and tool dispatch. */
async function runOrchestratorTurnStream(
  host: OrchestratorTurnExecutionHost,
  text: string,
  content: ContentPart[] | undefined,
  turnId: string,
  configManager: OrchestratorConfigManager,
  providerRegistry: ProviderRegistry,
  onTurnTerminal?: (publish: () => void) => void,
  onAnswerCommitted?: () => void,
  continuationEvidence?: string,
): Promise<void> {
  const sessionId = host.getSessionId();
  const coreServices = host.getCoreServices();
  await executeOrchestratorTurnLoop({
    onTurnTerminal,
    onAnswerCommitted,
    conversation: host.conversation,
    toolRegistry: host.toolRegistry,
    getSystemPrompt: host.getSystemPrompt,
    ...(host.getDynamicSystemPrompt ? { getDynamicSystemPrompt: host.getDynamicSystemPrompt } : {}),
    getAbortSignal: () => host.getAbortSignal(),
    hookDispatcher: bindTurnHookDispatcher(host.hookDispatcher, host.state.turnHookOwner),
    requestRender: host.requestRender,
    setCompletionActivity: (phase) => {
      host.setCompletionActivity(phase ? { phase, startedAtMs: host.getCompletionActivity()?.startedAtMs ?? Date.now() } : null);
      host.requestRender();
    },
    runtimeBus: host.runtimeBus,
    agentManager: host.agentManager,
    configManager,
    providerRegistry,
    favoritesStore: coreServices.favoritesStore,
    cacheHitTracker: getCacheHitTracker(coreServices, host.ownedCacheHitTracker),
    helperModel: host.getHelperModel(),
    sessionId: host.getSessionId(),
    sessionOrchestration: coreServices.sessionOrchestration,
    planManager: isNativeConversationTurn() ? null : coreServices.planManager ?? null,
    text,
    content,
    turnId,
    emitterContext: (id) => createEmitterContext(host.getSessionId(), id),
    executeToolCalls: (id, calls, sourceOf) =>
      executeOrchestratorToolCalls(host, id, calls, sourceOf ?? (() => ({ goal: text, criteria: [] }))),
    checkContextWindowPreflight: (id, model) => checkOrchestratorContextWindowPreflight(host, id, model),
    estimateFreshTurnInputTokens: (currentEstimatedTokens, nextText, nextContent) =>
      estimateFreshTurnInputTokens(host.getLastInputTokens(), currentEstimatedTokens, nextText, nextContent),
    getMessageQueueLength: () => host.getMessageQueueLength(),
    takeSteers: () => host.takeTurnSteers(),
    isReconciliationEnabled: () => host.isReconciliationEnabled(),
    setPendingToolCalls: (calls) => { host.state.pendingToolCalls = calls; },
    setStreamingActive: (value) => { host.setPhase(phaseWithStreaming(host.getPhase(), value)); },
    setStreamingInputTokens: (value) => { host.setStreamingInputTokens(value); },
    addStreamingOutputTokens: (value) => { host.addStreamingOutputTokens(value); },
    setLastRequestInputTokens: (value) => { host.setLastRequestInputTokens(value); },
    setLastInputTokens: (value) => { host.setLastInputTokens(value); },
    ...(host.setLastEffectiveSystemPrompt
      ? { setLastEffectiveSystemPrompt: (value: string) => { host.setLastEffectiveSystemPrompt?.(value); } }
      : {}),
    markTurnFailed: () => { host.state.turnFailed = true; },
    onFailover: (move) => {
      // The selection the turn started on stays the configured one across a second move.
      host.state.turnFailover = {
        configuredRegistryKey: host.state.turnFailover?.configuredRegistryKey ?? move.fromRegistryKey,
        servingRegistryKey: move.toRegistryKey,
      };
      for (const listener of [...host.turnFailoverListeners]) {
        try {
          listener(move);
        } catch (error) {
          logger.warn('Orchestrator: a failover listener failed', { error: summarizeError(error) });
        }
      }
    },
    onFailoverStop: (line) => {
      if (host.state.turnFailureFacts) host.state.turnFailureFacts.fallbackNote = line.replace(/^\[Failover\]\s*/, '');
    },
    noteModelContextWindowWarning: (details) => {
      host.state.modelContextWarning = details;
      logger.warn('Orchestrator: model reported context window exhaustion - forcing compaction at next opportunity', details);
    },
    usage: host.usage,
    memoryRegistry: coreServices.memoryRegistry,
    isPassiveKnowledgeInjectionEnabled: () => host.isPassiveKnowledgeInjectionEnabled(),
    passiveKnowledgeInjectionBudgetTokens: host.passiveKnowledgeInjectionBudgetTokens,
    passiveKnowledgeInjectionRelevanceFloor: host.passiveKnowledgeInjectionRelevanceFloor,
    codeIndex: coreServices.codeIndex,
    codeReadAccessFilter: async (path) => (await host.permissionManager.readAccess(path, host.getSessionId())) === 'allow',
    isPassiveCodeInjectionEnabled: () => host.isPassiveCodeInjectionEnabled(),
    onCodeSourcesChanged: (paths) => {
      for (const path of paths) host.getCoreServices().codeIndexReindexScheduler?.schedule?.(path);
    },
    verificationStoreFor: (workingDirectory, sid, onNotice) => host.sessionVerificationStore(workingDirectory, sid, onNotice),
    getAlreadyInjectedKnowledgeIds: () => [...host.state.turnKnowledgeIdsAlreadySurfaced],
    addInjectedKnowledgeIds: (ids) => {
      for (const id of ids) host.state.turnKnowledgeIdsAlreadySurfaced.add(id);
    },
    recordTurnKnowledgeInjection: (record) => {
      host.state.turnInjectionRing = recordTurnInjection(host.state.turnInjectionRing, record);
    },
    nextTurnKnowledgeSequence: () => ++host.state.turnKnowledgeSequence,
    contractHooks: coreServices.contractHooks,
    contractIntake: host.contractIntake,
    answersContractQuestion: host.state.contractAnswer,
    continuationEvidence,
    // Asked when a delegate ends, a contract stops for its owner or waits for a route, not on a timer.
    canWaitForDelegate: (id) => {
      const record = host.agentManager.list().find((agent) => agent.id === id);
      return !record?.contractId || !host.contractRunner.list({ sessionId }).some(
        (contract) => contract.id === record.contractId
          && (contract.status === 'awaiting-owner' || isWaitingForPlannerRoute(contract)),
      );
    },
    getCompletedWork: () => completedContractEvidence(host.contractRunner, host.getSessionId(), configManager.getWorkingDirectory() ?? undefined),
    getCompletionRequirements: () => {
      const services = host.getCoreServices();
      const lineage = getSessionLineageTracker(services, host.ownedSessionLineageTracker);
      // Only the work under way: an open work-plan item nobody started is not this answer's obligation.
      const plan = isNativeConversationTurn() ? null : services.planManager?.getInProgress(host.getSessionId());
      return {
        originalTask: lineage.getOriginalTask(),
        lineage: lineage.getEntries(),
        activePlan: plan ? services.planManager!.toMarkdown(plan) : null,
        contracts: host.contractRunner.list().filter((contract) => contract.sessionId === host.getSessionId()).map((contract) => ({
          id: contract.id,
          goal: contract.originalSource?.goal ?? contract.goal,
          status: contract.status,
          criteria: contract.originalSource?.criteria ?? contract.criteria.map((criterion) => criterion.text),
          units: contract.units.map((unit) => ({ id: unit.id, goal: unit.goal, status: unit.status, answer: unit.answer ?? null })),
        })),
      };
    },
  });
}

/** Phase 3: Post-turn context maintenance (compaction, memory, plan updates). */
async function runOrchestratorTurnReconcile(
  host: OrchestratorTurnExecutionHost,
  turnId: string,
  configManager: OrchestratorConfigManager,
  providerRegistry: ProviderRegistry,
): Promise<void> {
  try {
    await handlePostTurnContextMaintenance({
      ...buildContextMaintenanceDeps(host, configManager, providerRegistry),
      lastWarningBracket: host.state.lastWarningBracket,
      setLastWarningBracket: (value) => { host.state.lastWarningBracket = value; },
    }, turnId, host.getLastInputTokens());
  } finally {
    settleCompacting(host);
  }
}

/** Finally handler: tool-call reconciliation, submission key finalization, notifications, follow-up flush. */
function finalizeOrchestratorTurn(
  host: OrchestratorTurnExecutionHost,
  turnStartTime: number,
  submissionKey: string,
  submissionClaim: IdempotencyClaim | undefined,
  turnId: string,
  configManager: OrchestratorConfigManager,
): void {
  // Terminal-state tool-call reconciliation: if the turn threw between
  // addAssistantMessage (which sets pendingToolCalls) and addToolResults
  // (which clears it), reconcile unresolved tool-call blocks on exit.
  if (host.state.pendingToolCalls.length > 0) {
    reconcileOrchestratorPendingToolCalls(host, [], 'exception-before-results');
  }

  // Cancelled turns set the same flag; read it before the reset below, and
  // the abort state before stopThinking() releases the controller.
  const outcome = !host.state.turnFailed ? 'complete' : host.getAbortSignal()?.aborted ? 'cancelled' : 'failed';

  // Submission key: settle this turn's own record complete or failed.
  // Success caches the result for duplicate callers; failure allows retry on the next submission.
  // The claim settles only the record this turn created, never one that replaced it.
  try {
    if (host.state.turnFailed) submissionClaim?.fail();
    else submissionClaim?.complete();
  } finally {
    host.submissionOwner.release(submissionKey);
    if (host.getCurrentSubmissionKey() === submissionKey) host.setCurrentSubmissionKey(null);
    host.state.turnFailed = false;
  }
  host.turnCancellation.end(turnId);
  // A failover lasts for its turn only; the next turn starts on the selected model.
  host.state.turnFailover = null;
  // stopThinking() calls product render callbacks; a throw there must not
  // leave this orchestrator occupied by a turn that has ended.
  // The turn's whole phase ends here, whatever a stream or compaction left open. A native
  // turn's permit still holds execution until its owner settles it.
  // Queued follow-ups flush at the turn's end even when stopThinking(), the
  // render or the notification throws.
  try {
    try {
      host.stopThinking();
    } finally {
      host.setPhase(host.getActiveNativeConversationPermit() === undefined ? 'idle' : 'settling');
    }
    // stopThinking() painted while the phase still held the turn, and its frame timer is gone:
    // paint the ended turn now, or the screen keeps showing it as working until the next key.
    host.requestRender();
    const durationMs = Date.now() - turnStartTime;
    const notifyEnabled = configManager.get('behavior.notifyOnComplete') as boolean | undefined;
    if (outcome !== 'cancelled' && notifyEnabled !== false) {
      notifyCompletion(
        'GoodVibes',
        `Response ${outcome === 'complete' ? 'complete' : 'failed'} (${Math.round(durationMs / 1000)}s)`,
        durationMs,
      );
    }
  } finally {
    host.followUpRuntime.scheduleFlush();
  }
}

/** Run the complete three-phase turn body (preflight, streaming loop, reconciliation, error & finalization). */
export async function runOrchestratorTurnBody(
  host: OrchestratorTurnExecutionHost,
  text: string,
  content: ContentPart[] | undefined,
  options: OrchestratorUserInputOptions | undefined,
  nativeTurn: NativeConversationTurnAdmission | undefined,
  resume: string | undefined,
  scopedTurnId: string,
): Promise<void> {
  // Where "this turn" acquires a beginning: an owner-started turn ends the
  // previous untrusted-content window, a channel- or schedule-started one
  // deliberately does not. Here rather than in handleUserInput so a message
  // queued mid-thinking gets its own turn, and ahead of the config and
  // provider lookups because a turn the owner started is the owner's whether or not
  // this runtime can resolve a model for it, a boundary that depends on
  // unrelated resolution succeeding silently stops moving when it fails.
  // Reasoning and classification: security/turn-boundary.ts.
  if (nativeTurn && !resume) startTurnForOwnerInput(options?.origin);

  const turnStartTime = Date.now();
  const userTurnSeq = resume ? undefined : ++host.state.userTurnSeq;
  const rollbackCount = host.conversation.getMessageCount();
  const coreServices = host.getCoreServices();
  const configManager = requireConfigManager(coreServices);
  const providerRegistry = requireProviderRegistry(coreServices);

  // Phase 1: Preflight, idempotency, event emission, plan injection
  const preflight = runOrchestratorTurnPreflight(host, text, content, options, !!resume, scopedTurnId);
  if (!preflight) return; // duplicate in-flight turn was rejected and reported
  const { submissionKey, submissionClaim, turnId } = preflight;
  const hookOwner = host.state.turnHookOwner!;
  watchOrchestratorTurnFailureFacts(host, turnId);
  // `answered`: the checked final answer is in the transcript and its
  // completion is registered. From then on the turn's outcome is that
  // answer; an abort stops only the maintenance that follows it.
  const terminal: { publish?: () => void; answered?: boolean } = {};
  // The request and the replies this turn appends name the request it was submitted as.
  const correlationId = options?.origin?.metadata?.['correlationId'];
  host.conversation.setTurnCorrelation(typeof correlationId === 'string' && correlationId ? correlationId : undefined);

  // Transcript preparation shares the same cancellation and cleanup as streaming.
  try {
    const signal = host.getAbortSignal();
    // Hooks may run external commands. A later provider error cannot prove
    // replay safe once that extensibility boundary has been entered.
    if (nativeTurn && host.hookDispatcher) markNativeConversationTurnEffectsPossible();
    if (!resume) {
      await prepareConversationForTurn(
        host.conversation,
        providerRegistry,
        text,
        content,
        host.getSessionId(),
        host.getCoreServices().planManager ?? null,
        {
          ...(signal ? { signal } : {}),
          onMessageAdded: () => { host.state.turnStartMessageCount = host.conversation.getMessageCount(); },
        },
      );
    }
    signal?.throwIfAborted();
    host.state.turnStartMessageCount = host.conversation.getMessageCount();
    // A model that cannot be asked refuses the turn before any request (the prompt stays as sent).
    const refusal = readinessRefusal(providerRegistry);
    if (refusal) throw new TurnNotReadyError(refusal);
    // A model whose price moved away from free since it was chosen is put to the owner before the first send to it.
    await confirmModelPriceChange(host, providerRegistry, signal);
    signal?.throwIfAborted();
    host.scrollToEnd(host.getViewportHeight());
    host.setStreamingInputTokens(estimateFreshTurnInputTokens(
      host.getLastInputTokens(),
      estimateConversationTokens(host.conversation.getMessagesForLLM()),
      text,
      content,
    ));
    host.state.contractAnswer = options?.answersContractQuestion;
    await runOrchestratorTurnStream(
      host,
      text,
      content,
      turnId,
      configManager,
      providerRegistry,
      (publish) => { terminal.publish = publish; },
      () => { terminal.answered = true; },
      resume,
    );

    if (!terminal.answered) signal?.throwIfAborted();
    // What the stream left is settled output, an answer or a failure note. A
    // cancel during maintenance must not roll it back, nor roll back by a
    // position that maintenance compaction may have reordered.
    host.state.turnStartMessageCount = host.conversation.getMessageCount();
    // Phase 3: Post-turn reconciliation
    if (nativeTurn && host.state.turnFailed) failNativeConversationTurn(nativeTurn, false);
    markNativeConversationTurnEffectsPossible();
    try {
      await runOrchestratorTurnReconcile(host, turnId, configManager, providerRegistry);
    } catch (error) {
      if (!terminal.answered || !signal?.aborted) throw error;
    }
    await hookOwner.closeAndDrain();
    if (!terminal.answered) signal?.throwIfAborted();
    host.turnCancellation.end(turnId);
    terminal.publish?.();
  } catch (err: unknown) {
    host.state.turnFailed = true;
    // Recorded before TURN_ERROR is published, so a retry offered on that event
    // sends this turn's own input, never a prompt queued behind it.
    if (userTurnSeq !== undefined) {
      host.state.lastFailedUserTurn = Object.freeze({
        turnId,
        text,
        rollbackCount,
        seq: userTurnSeq,
        clearsAfterSeq: userTurnSeq + host.getMessageQueueLength(),
        ...(content ? { content } : {}),
        ...(options ? { options } : {}),
      });
    }
    await hookOwner.closeAndDrain();
    // Set before TURN_ERROR so a failover observer of that event reads this fence.
    if (nativeTurn) {
      failNativeConversationTurn(
        nativeTurn,
        err instanceof ProviderError && !host.getAbortSignal()?.aborted && nativeConversationTurnCanRetry(),
      );
    }
    await handleOrchestratorTurnError(toErrorHost(host), err, turnId, providerRegistry);
  } finally {
    host.conversation.setTurnCorrelation(undefined);
    host.state.turnHookOwner = null;
    host.state.turnFailureFacts?.stop();
    host.state.turnFailureFacts = null;
    // A user turn sent after the failure completed: the failed prompt is no longer offered again.
    const failed = host.state.lastFailedUserTurn;
    if (failed && userTurnSeq !== undefined && !host.state.turnFailed && userTurnSeq > failed.clearsAfterSeq) {
      host.state.lastFailedUserTurn = null;
    }
    finalizeOrchestratorTurn(host, turnStartTime, submissionKey, submissionClaim, turnId, configManager);
  }
}
