import type { ConversationManager } from './conversation.js';
import type { ConfigManager } from '../config/manager.js';
import type { ModelDefinition, ProviderRegistry } from '../providers/registry.js';
import { logger } from '../utils/logger.js';
import { estimateConversationTokens, COMPACTION_BUFFER_TOKENS, SMALL_WINDOW_THRESHOLD, SMALL_WINDOW_KEEP_RECENT, compactSmallWindow, getAutoCompactDecision, readAutoCompactThreshold, recordSmallWindowCompaction } from './context-compaction.js';
import { recordCompactionSnapshot } from './compaction-snapshots.js';
import type { CompactionContext } from './context-compaction.js';
import type { SessionMemoryStore } from './session-memory.js';
import type { SessionLineageTracker } from './session-lineage.js';
import type { AgentManager } from '../tools/agent/index.js';
import type { ContractRunner } from '../contract/runner.js';
import type { ExecutionPlanManager } from './execution-plan.js';
import type { RuntimeEventBus } from '../runtime/events/index.js';
import { emitOpsContextWarning, emitCompactionReceipt } from '../runtime/emitters/index.js';
import type { HookEvent, HookResult } from '../hooks/types.js';
import type { CompactionReceipt, CompactionStrategyChoice } from './compaction-types.js';
import { CompactionQualityError, NothingToCompactError } from './compaction-types.js';
import { summarizeError } from '../utils/error-display.js';
import { lifecycleStrategyFor, lifecycleTriggerFor, routeConversationCompaction } from './compaction-lifecycle-route.js';
import type { CompactionLifecycleOwner } from './compaction-lifecycle-route.js';
import type { HelperModel } from '../config/helper-model.js';

type EmitterContextFactoryLike = { runtimeBus: RuntimeEventBus | null; emitterContext: EmitterContextFactory; sessionId: string };

/** Emit the mandatory post-compaction receipt so a compaction is never silent. */
function emitReceipt(deps: EmitterContextFactoryLike, turnId: string, receipt: CompactionReceipt): void {
  if (!deps.runtimeBus) return;
  emitCompactionReceipt(deps.runtimeBus, deps.emitterContext(turnId), { sessionId: deps.sessionId, ...receipt });
}

/** Build a `failed` receipt for a compaction that threw before producing a result. */
function failedReceipt(trigger: 'auto' | 'manual', strategy: string, detail: string): CompactionReceipt {
  return {
    trigger, strategy, tokensBefore: 0, tokensAfter: 0, messagesBefore: 0, messagesAfter: 0,
    qualityScore: 0, qualityGrade: 'F', lowQuality: true, instructionsReinjected: false,
    validationPassed: false, sectionsIncluded: [], outcome: 'failed', detail,
  };
}

/**
 * Says once that a compaction did not apply: the receipt (the guard's
 * kept-original one, or a failed one) with what happens now and what to do in
 * its detail. Without a runtime bus to carry the receipt, the same sentence is
 * the conversation's notice instead.
 */
function reportCompactionFailure(
  deps: EmitterContextFactoryLike & { readonly conversation: Pick<ConversationManager, 'addNotice'> },
  turnId: string, err: unknown, trigger: 'auto' | 'manual', strategy: string, next: string, level: 'warning' | 'error',
): void {
  const receipt = err instanceof CompactionQualityError ? err.receipt : failedReceipt(trigger, strategy, summarizeError(err));
  const detail = [receipt.detail?.trim(), next].filter((part): part is string => part !== undefined && part.length > 0).join('. ');
  if (deps.runtimeBus) emitReceipt(deps, turnId, { ...receipt, detail });
  else deps.conversation.addNotice(`Auto-compact did not apply: ${detail}`, { level });
}

type HookDispatcherLike = {
  fire(event: HookEvent): Promise<HookResult>;
};

type EmitterContextFactory = (turnId: string) => import('../runtime/emitters/index.js').EmitterContext;

type CatalogTier = 'free' | 'paid' | 'subscription';

function normalizeCatalogTier(tier: ModelDefinition['tier']): CatalogTier | undefined {
  if (tier === 'free') return 'free';
  if (tier === 'subscription') return 'subscription';
  if (tier === 'standard' || tier === 'premium') return 'paid';
  return undefined;
}

function findLargerContextModels(
  providerRegistry: Pick<ProviderRegistry, 'listModels' | 'getKnownContextWindowForModel'>,
  minContext: number,
  tier?: CatalogTier,
  limit = 3,
): Array<{ id: string; displayName: string; context: number }> {
  return providerRegistry
    .listModels()
      .filter((model) => model.selectable)
      .map((model) => ({
        id: model.id,
        displayName: model.displayName,
        context: providerRegistry.getKnownContextWindowForModel(model) ?? 0,
        tier: normalizeCatalogTier(model.tier),
      }))
    .filter((model) => model.context > minContext && (tier === undefined || model.tier === tier))
    .sort((a, b) => b.context - a.context)
    .slice(0, limit)
    .map(({ id, displayName, context }) => ({ id, displayName, context }));
}

function formatAutoCompactTrigger(decision: ReturnType<typeof getAutoCompactDecision>): string {
  if (decision.reason === 'safety-buffer') {
    return `leaving ${decision.remainingTokens.toLocaleString()} tokens, inside the ${decision.safetyBufferTokens.toLocaleString()} token safety buffer`;
  }
  return `crossing the ${decision.thresholdPercent}% auto-compact threshold`;
}

/**
 * Set when the model/provider itself reported context exhaustion on a response
 * (see isContextOverflowSignal). Forces compaction at the next opportunity,
 * regardless of locally estimated usage and even when the percentage threshold
 * is disabled, the provider's own report is authoritative over estimates,
 * matching how the reactive strategy treats prompt-too-long errors.
 */
export type ModelContextWarning = {
  provider: string;
  model: string;
  providerStopReason?: string | undefined;
};

function describeModelContextWarning(warning: ModelContextWarning): string {
  const detail = warning.providerStopReason ? ` (${warning.providerStopReason})` : '';
  return `${warning.model} reported its context window is full${detail}`;
}

type AutoCompactionDeps = {
  sessionMemoryStore: Pick<SessionMemoryStore, 'list'> | null;
  sessionLineageTracker: Pick<SessionLineageTracker, 'getEntries' | 'getCompactionCount' | 'getOriginalTask'>;
  agentManager: Pick<AgentManager, 'list'>;
  contractRunner: Pick<ContractRunner, 'list'>;
  planManager: Pick<ExecutionPlanManager, 'getActive'> | null;
  sessionId: string;
  /** Returns the standing system instruction chain to re-inject at compaction. */
  getSystemPrompt?: ((signal?: AbortSignal) => string | Promise<string>) | undefined;
  signal?: AbortSignal | undefined;
  /** Returns the active skill's frontmatter to re-inject at compaction, if any. */
  getActiveSkillFrontmatter?: (() => string | null | undefined) | undefined;
  /**
   * Resolves the effective compaction strategy (config value gated by the
   * distiller gate). Absent → the structured default.
   */
  getCompactionStrategy?: (() => CompactionStrategyChoice) | undefined;
  /** The session's helper route, asked for the compaction summary when a dedicated helper is configured. */
  helperModel?: Pick<HelperModel, 'chat'> | undefined;
};

/**
 * AgentManager.list() hands out the live records, and a running agent keeps
 * advancing them (tool calls, output, status) while compaction is making its
 * extraction calls. Compaction compares a revision of its context to detect a
 * stale conversation, so it must read a frozen copy of the agents or that
 * comparison fails whenever an agent is busy.
 */
function snapshotAgents(agents: ReturnType<AgentManager['list']>): ReturnType<AgentManager['list']> {
  return JSON.parse(JSON.stringify(agents)) as ReturnType<AgentManager['list']>;
}

/** The conversation's work revision at which a pre-request compaction failed; it is not tried again until the work changes. */
const failedPreflightCompaction = new WeakMap<object, number>();

async function buildAutoCompactionContext(
  deps: AutoCompactionDeps,
  params: {
    messages: CompactionContext['messages'];
    contextWindow: number;
    extractionModelId: string;
    extractionProvider?: string;
  },
): Promise<CompactionContext> {
  deps.signal?.throwIfAborted();
  // The instruction chain is not copied into the compacted history: it is the system prompt, which every
  // request after compaction still sends unchanged, so the provider's cached copy of it is reused.
  const activeSkillFrontmatter = deps.getActiveSkillFrontmatter?.()?.trim() || undefined;
  const contracts = deps.contractRunner.list({ sessionId: deps.sessionId, includeTerminal: true });
  return {
    signal: deps.signal,
    sessionId: deps.sessionId,
    messages: params.messages,
    sessionMemories: deps.sessionMemoryStore?.list() ?? [],
    lineageEntries: deps.sessionLineageTracker.getEntries(),
    // Only the agents this session started (their own records say so, contract agents included): the agent
    // manager is shared by every session of a process, and a summary of its whole list would leak another session's work.
    agents: snapshotAgents(deps.agentManager.list({ sessionId: deps.sessionId })),
    contracts,
    activePlan: deps.planManager?.getActive(deps.sessionId) ?? null,
    compactionCount: deps.sessionLineageTracker.getCompactionCount(),
    originalTask: deps.sessionLineageTracker.getOriginalTask() ?? undefined,
    contextWindow: params.contextWindow,
    trigger: 'auto',
    extractionModelId: params.extractionModelId,
    extractionProvider: params.extractionProvider,
    helperModel: deps.helperModel,
    activeSkillFrontmatter,
    strategy: deps.getCompactionStrategy?.() ?? 'structured',
  };
}

export type PreflightDeps = {
  conversation: ConversationManager;
  requestRender: () => void;
  hookDispatcher: HookDispatcherLike | null;
  configManager: Pick<ConfigManager, 'get'>;
  providerRegistry: ProviderRegistry;
  sessionLineageTracker: Pick<SessionLineageTracker, 'getEntries' | 'getCompactionCount' | 'getOriginalTask'>;
  sessionId: string;
  agentManager: Pick<AgentManager, 'list'>;
  contractRunner: Pick<ContractRunner, 'list'>;
  planManager: Pick<ExecutionPlanManager, 'getActive'> | null;
  sessionMemoryStore: Pick<SessionMemoryStore, 'list'> | null;
  runtimeBus: RuntimeEventBus | null;
  emitterContext: EmitterContextFactory;
  isCompacting: boolean;
  setIsCompacting: (value: boolean) => void;
  modelContextWarning?: ModelContextWarning | null | undefined;
  clearModelContextWarning?: (() => void) | undefined;
  getSystemPrompt?: ((signal?: AbortSignal) => string | Promise<string>) | undefined;
  signal?: AbortSignal | undefined;
  getActiveSkillFrontmatter?: (() => string | null | undefined) | undefined;
  getCompactionStrategy?: (() => CompactionStrategyChoice) | undefined;
  /** The session's CompactionManager; each compaction's lifecycle runs through it. */
  compactionManager?: CompactionLifecycleOwner | null | undefined;
  /** The session's helper route for the compaction summary. */
  helperModel?: Pick<HelperModel, 'chat'> | undefined;
};

export async function checkContextWindowPreflight(
  deps: PreflightDeps,
  turnId: string,
  model: ModelDefinition,
): Promise<'ok' | 'compacted' | 'error'> {
  deps.signal?.throwIfAborted();
  // Guesses and accepted floors are not ceilings. Only a provider's actual
  // context warning may force compaction without a known window.
  const knownWindow = deps.providerRegistry.getKnownContextWindowForModel(model);
  const modelWarning = deps.modelContextWarning ?? null;
  const forcedByModelWarning = modelWarning !== null && !deps.isCompacting;
  if (knownWindow === null && !forcedByModelWarning) return 'ok';
  const contextWindow = knownWindow ?? 0;
  const tier = normalizeCatalogTier(model.tier);

  if (knownWindow !== null && contextWindow <= 0) return 'ok';

  const messages = deps.conversation.getMessagesForLLM();
  const estimatedTokens = estimateConversationTokens(messages);
  const threshold = readAutoCompactThreshold(deps.configManager);
  const autoCompactEnabled = threshold > 0;
  const preflightDecision = getAutoCompactDecision({
    currentTokens: estimatedTokens,
    contextWindow,
    isCompacting: deps.isCompacting,
    thresholdPercent: threshold,
  });
  // With auto-compact off the safety buffer is only a trigger for compaction,
  // never a reason to refuse a request that still fits the window.
  const compactionWanted = autoCompactEnabled && preflightDecision.shouldCompact;
  if (!forcedByModelWarning && !compactionWanted && estimatedTokens <= contextWindow) return 'ok';
  const fits = knownWindow === null || estimatedTokens <= contextWindow;
  // The same compaction of the same conversation fails the same way; it is paid for again only after the work changes.
  if (failedPreflightCompaction.get(deps.conversation) === deps.conversation.workRevision && fits) return 'ok';

  if (failedPreflightCompaction.get(deps.conversation) !== deps.conversation.workRevision
    && (forcedByModelWarning || (autoCompactEnabled && !deps.isCompacting && preflightDecision.shouldCompact))) {
    deps.setIsCompacting(true);

    let preflightHookOverrides: Partial<Pick<import('./compaction-types.js').CompactionContext, 'customInstructions' | 'budgetOverrides' | 'summaryOverride'>> = {};
    if (deps.hookDispatcher) {
      const preResult = await deps.hookDispatcher.fire({
        path: 'Pre:compact:preflight',
        phase: 'Pre',
        category: 'compact',
        specific: 'preflight',
        sessionId: deps.sessionId,
        timestamp: Date.now(),
        payload: {
          trigger: 'preflight',
          estimatedTokens,
          contextWindow,
          usagePct: Math.round(preflightDecision.usagePct),
          thresholdPercent: preflightDecision.thresholdPercent,
          thresholdTokens: preflightDecision.thresholdTokens,
          remainingTokens: preflightDecision.remainingTokens,
          safetyBufferTokens: preflightDecision.safetyBufferTokens,
          reason: forcedByModelWarning ? 'model-warning' : preflightDecision.reason,
        },
      }).catch((err: unknown): HookResult => {
        logger.warn('Pre:compact:preflight hook error', { error: summarizeError(err) });
        return { ok: true };
      });
      if (preResult.decision === 'deny') {
        deps.setIsCompacting(false);
        logger.info('Orchestrator: Pre:compact:preflight denied by hook - skipping preflight compact', { reason: preResult.reason });
        // The provider's context-full report stays set so the next turn tries again.
        deps.conversation.addNotice(
          `Auto-compaction was skipped because a Pre:compact:preflight hook denied it${preResult.reason ? ` (${preResult.reason})` : ''}. The request is sent without compacting${estimatedTokens > contextWindow && knownWindow !== null ? ' and may exceed the context window' : ''}.`,
          { level: 'warning' }
        );
        deps.requestRender();
        return 'ok';
      }
      if (preResult.updatedInput && typeof preResult.updatedInput === 'object') {
        preflightHookOverrides = {
          ...(typeof preResult.updatedInput['customInstructions'] === 'string' ? { customInstructions: preResult.updatedInput['customInstructions'] } : {}),
          ...(typeof preResult.updatedInput['summary'] === 'string' ? { summaryOverride: preResult.updatedInput['summary'] } : {}),
          ...(preResult.updatedInput['budgetOverrides'] && typeof preResult.updatedInput['budgetOverrides'] === 'object'
            ? { budgetOverrides: preResult.updatedInput['budgetOverrides'] as Partial<import('./compaction-types.js').CompactionConfig> }
            : {}),
        };
      }
    }

    // Only a compaction that will really run consumes the provider's warning
    // and announces itself.
    deps.clearModelContextWarning?.();
    logger.info('Orchestrator: context window pre-flight - auto-compacting before chat call', {
      modelId: model.id,
      estimatedTokens,
      contextWindow,
      usagePct: Math.round(preflightDecision.usagePct),
      thresholdPercent: preflightDecision.thresholdPercent,
      thresholdTokens: preflightDecision.thresholdTokens,
      remainingTokens: preflightDecision.remainingTokens,
      safetyBufferTokens: preflightDecision.safetyBufferTokens,
      reason: forcedByModelWarning ? 'model-warning' : preflightDecision.reason,
      ...(modelWarning?.providerStopReason ? { providerStopReason: modelWarning.providerStopReason } : {}),
    });
    // Compaction in progress is shown by the turn's activity; its outcome by the receipt (COMPACTION_RECEIPT), not by notices.
    logger.info(forcedByModelWarning && modelWarning
      ? `${describeModelContextWarning(modelWarning)}. Auto-compacting before the next request, regardless of ${knownWindow === null ? 'the unknown context window' : `the ~${Math.round(preflightDecision.usagePct)}% estimated usage`}`
      : `Context pre-check: request is at ${Math.round(preflightDecision.usagePct)}% (${estimatedTokens}/${contextWindow} tokens), ${formatAutoCompactTrigger(preflightDecision)}; auto-compacting`);
    deps.requestRender();

    try {
      const preflightCtx = await buildAutoCompactionContext(deps, {
        messages,
        contextWindow,
        extractionModelId: model.registryKey,
        extractionProvider: model.provider,
      });
      const preflightReceipt = await routeConversationCompaction(
        deps.compactionManager,
        {
          trigger: lifecycleTriggerFor(forcedByModelWarning),
          strategy: lifecycleStrategyFor(forcedByModelWarning, false),
          messages,
          tokenCount: estimatedTokens,
          contextWindow,
          threshold: preflightDecision.thresholdTokens,
          signal: deps.signal,
        },
        deps.conversation,
        (lifetime) => {
          lifetime.assertCurrent();
          return deps.conversation.compact(deps.providerRegistry, model.registryKey, 'auto', model.provider, { ...preflightCtx, ...preflightHookOverrides, ...lifetime });
        },
      );
      // An applied compaction is always announced, even when the turn was cancelled meanwhile.
      if (preflightReceipt) emitReceipt(deps, turnId, preflightReceipt);
      deps.signal?.throwIfAborted();
      if (deps.hookDispatcher) {
        deps.hookDispatcher.fire({
          path: 'Post:compact:preflight',
          phase: 'Post',
          category: 'compact',
          specific: 'preflight',
          sessionId: deps.sessionId,
          timestamp: Date.now(),
          payload: {
            trigger: 'preflight',
            estimatedTokens,
            contextWindow,
            usagePct: Math.round(preflightDecision.usagePct),
            thresholdPercent: preflightDecision.thresholdPercent,
            thresholdTokens: preflightDecision.thresholdTokens,
            remainingTokens: preflightDecision.remainingTokens,
            safetyBufferTokens: preflightDecision.safetyBufferTokens,
            reason: forcedByModelWarning ? 'model-warning' : preflightDecision.reason,
          },
        }).catch((err: unknown) => { logger.warn('Post:compact:preflight hook error', { error: summarizeError(err) }); });
      }
    } catch (compactErr) {
      deps.signal?.throwIfAborted();
      // Nothing to gain by compacting is not a failure: the request goes as it is, quietly.
      if (compactErr instanceof NothingToCompactError && fits) {
        logger.info('Pre-flight compaction had nothing to gain; request sent as it is', { reason: compactErr.message });
        failedPreflightCompaction.set(deps.conversation, deps.conversation.workRevision);
        return 'ok';
      }
      const msg = compactErr instanceof Error ? compactErr.message : String(compactErr);
      logger.error('Orchestrator: pre-flight compact failed', { error: msg });
      failedPreflightCompaction.set(deps.conversation, deps.conversation.workRevision);
      // A failed compaction ends the turn only when the request cannot be sent as it is.
      reportCompactionFailure(deps, turnId, compactErr, 'auto', 'structured', fits
        ? 'The request is sent as it is, since it still fits the model\'s context window; compaction is not tried again until the conversation changes. To free room, run /compact, start a fresh conversation with /clear, or set "Compaction strategy" (behavior.compactionStrategy) to off in /settings open behavior.compactionStrategy to turn auto-compact off.'
        : 'The request does not fit the model\'s context window, so it was not sent. Run /compact, start a fresh conversation with /clear, or switch to a model with a larger window with /model.',
      fits ? 'warning' : 'error');
      if (deps.hookDispatcher) {
        deps.hookDispatcher.fire({
          path: 'Fail:compact:preflight',
          phase: 'Fail',
          category: 'compact',
          specific: 'preflight',
          sessionId: deps.sessionId,
          timestamp: Date.now(),
          payload: {
            trigger: 'preflight',
            estimatedTokens,
            contextWindow,
            usagePct: Math.round(preflightDecision.usagePct),
            thresholdPercent: preflightDecision.thresholdPercent,
            thresholdTokens: preflightDecision.thresholdTokens,
            remainingTokens: preflightDecision.remainingTokens,
            safetyBufferTokens: preflightDecision.safetyBufferTokens,
            reason: forcedByModelWarning ? 'model-warning' : preflightDecision.reason,
            error: msg,
          },
        }).catch((err: unknown) => { logger.warn('Fail:compact:preflight hook error', { error: summarizeError(err) }); });
      }
      return fits ? 'ok' : 'error';
    } finally {
      deps.setIsCompacting(false);
    }

    const tokensAfter = estimateConversationTokens(deps.conversation.getMessagesForLLM());
    if (knownWindow === null || tokensAfter <= contextWindow) {
      return 'compacted';
    }

    emitContextOverflowError(
      deps.conversation,
      deps.requestRender,
      turnId,
      estimatedTokens,
      contextWindow,
      model.displayName,
      deps.providerRegistry,
      tier,
    );
    return 'error';
  }

  emitContextOverflowError(
    deps.conversation,
    deps.requestRender,
    turnId,
    estimatedTokens,
    contextWindow,
    model.displayName,
    deps.providerRegistry,
    tier,
  );
  return 'error';
}

export function emitContextOverflowError(
  conversation: Pick<ConversationManager, 'addNotice'>,
  requestRender: () => void,
  _turnId: string,
  estimatedTokens: number,
  contextWindow: number,
  modelDisplayName: string,
  providerRegistry: Pick<ProviderRegistry, 'listModels' | 'getKnownContextWindowForModel'>,
  tier?: CatalogTier,
): void {
  const requestK = Math.round(estimatedTokens / 1000);
  const contextK = Math.round(contextWindow / 1000);
  const alternatives = findLargerContextModels(providerRegistry, contextWindow, tier, 3);

  let msg =
    `Request (~${requestK}K tokens) exceeds ${modelDisplayName} context window (${contextK}K). ` +
    `Use /compact to reduce context or switch to a larger model.`;

  if (alternatives.length > 0) {
    const altNames = alternatives.map(a => `${a.displayName} (${Math.round(a.context / 1000)}K)`).join(', ');
    msg += ` Larger-context alternatives: ${altNames}.`;
  }

  logger.warn('Orchestrator: context window overflow', {
    estimatedTokens,
    contextWindow,
    modelDisplayName,
    alternatives: alternatives.map(a => a.id),
  });

  conversation.addNotice(msg, { level: 'error' });
  requestRender();
}

export type PostTurnContextDeps = {
  conversation: ConversationManager;
  agentManager: Pick<AgentManager, 'list'>;
  contractRunner: Pick<ContractRunner, 'list'>;
  planManager: Pick<ExecutionPlanManager, 'getActive'> | null;
  sessionMemoryStore: Pick<SessionMemoryStore, 'list'> | null;
  runtimeBus: RuntimeEventBus | null;
  emitterContext: EmitterContextFactory;
  hookDispatcher: HookDispatcherLike | null;
  configManager: Pick<ConfigManager, 'get'>;
  providerRegistry: ProviderRegistry;
  sessionLineageTracker: Pick<SessionLineageTracker, 'getEntries' | 'getCompactionCount' | 'getOriginalTask'>;
  sessionId: string;
  requestRender: () => void;
  isCompacting: boolean;
  setIsCompacting: (value: boolean) => void;
  lastWarningBracket: number;
  setLastWarningBracket: (value: number) => void;
  modelContextWarning?: ModelContextWarning | null | undefined;
  clearModelContextWarning?: (() => void) | undefined;
  getSystemPrompt?: ((signal?: AbortSignal) => string | Promise<string>) | undefined;
  signal?: AbortSignal | undefined;
  getActiveSkillFrontmatter?: (() => string | null | undefined) | undefined;
  /** The `behavior.compactionStrategy` setting, read the same way as the pre-request check reads it. */
  getCompactionStrategy?: (() => CompactionStrategyChoice) | undefined;
  /** The session's CompactionManager; each compaction's lifecycle runs through it. */
  compactionManager?: CompactionLifecycleOwner | null | undefined;
  /** The session's helper route for the compaction summary. */
  helperModel?: Pick<HelperModel, 'chat'> | undefined;
};

export async function handlePostTurnContextMaintenance(
  deps: PostTurnContextDeps,
  turnId: string,
  totalTokens: number,
): Promise<void> {
  deps.signal?.throwIfAborted();
  const currentModel = deps.providerRegistry.getCurrentModel();
  const knownWindow = deps.providerRegistry.getKnownContextWindowForModel(currentModel);
  const maxTokens = knownWindow ?? 0;
  if (knownWindow !== null && maxTokens <= 0) return;

  const configuredThreshold = readAutoCompactThreshold(deps.configManager);
  const warningsEnabled = deps.configManager.get('behavior.staleContextWarnings') as boolean;
  const autoCompactEnabled = configuredThreshold > 0;
  const autoDecision = getAutoCompactDecision({
    currentTokens: totalTokens,
    contextWindow: maxTokens,
    isCompacting: deps.isCompacting,
    thresholdPercent: configuredThreshold,
  });
  const usagePct = Math.round(autoDecision.usagePct);
  const bracket = Math.floor(usagePct / 10) * 10;
  const modelWarning = deps.modelContextWarning ?? null;
  const forcedByModelWarning = modelWarning !== null && !deps.isCompacting;
  if (knownWindow === null && !forcedByModelWarning) return;

  // Keep-last-N cannot shrink a conversation already within N; do not emit
  // a no-op compaction every turn for system-prompt/tool-schema overhead.
  // A provider warning requests real recovery even with a short history:
  // use structured compaction rather than the keep-last-N no-op path.
  const useSmallWindow = !forcedByModelWarning && knownWindow !== null && maxTokens < SMALL_WINDOW_THRESHOLD;
  if (useSmallWindow && deps.conversation.getMessagesForLLM().length <= SMALL_WINDOW_KEEP_RECENT) return;

  if (
    forcedByModelWarning ||
    (autoCompactEnabled &&
    autoDecision.shouldCompact)
  ) {
    deps.setIsCompacting(true);
    if (deps.runtimeBus) {
      emitOpsContextWarning(deps.runtimeBus, deps.emitterContext(turnId), {
        usage: usagePct,
        threshold: autoDecision.thresholdPercent,
        currentTokens: totalTokens,
        contextWindow: maxTokens,
        thresholdTokens: autoDecision.thresholdTokens,
        remainingTokens: autoDecision.remainingTokens,
        safetyBufferTokens: autoDecision.safetyBufferTokens,
        reason: forcedByModelWarning ? 'model-warning' : (autoDecision.reason ?? 'threshold'),
      });
    }

    let skipAutoCompact = false;
    let autoHookOverrides: Partial<Pick<import('./compaction-types.js').CompactionContext, 'customInstructions' | 'budgetOverrides' | 'summaryOverride'>> = {};
    if (deps.hookDispatcher) {
      const preAutoResult = await deps.hookDispatcher.fire({
        path: 'Pre:compact:auto',
        phase: 'Pre',
        category: 'compact',
        specific: 'auto',
        sessionId: deps.sessionId,
        timestamp: Date.now(),
        payload: {
          trigger: 'auto',
          usagePct,
          totalTokens,
          maxTokens,
          thresholdPercent: autoDecision.thresholdPercent,
          thresholdTokens: autoDecision.thresholdTokens,
          remainingTokens: autoDecision.remainingTokens,
          safetyBufferTokens: autoDecision.safetyBufferTokens,
          reason: forcedByModelWarning ? 'model-warning' : autoDecision.reason,
        },
      }).catch((err: unknown): HookResult => {
        logger.warn('Pre:compact:auto hook error', { error: summarizeError(err) });
        return { ok: true };
      });
      if (preAutoResult.decision === 'deny') {
        deps.setIsCompacting(false);
        skipAutoCompact = true;
        logger.info('Orchestrator: Pre:compact:auto denied by hook - skipping auto-compact', { reason: preAutoResult.reason });
        // The provider's context-full report stays set so the next turn tries again.
        deps.conversation.addNotice(
          `Auto-compaction was skipped because a Pre:compact:auto hook denied it${preAutoResult.reason ? ` (${preAutoResult.reason})` : ''}.`,
          { level: 'warning' }
        );
        deps.requestRender();
      } else if (preAutoResult.updatedInput && typeof preAutoResult.updatedInput === 'object') {
        autoHookOverrides = {
          ...(typeof preAutoResult.updatedInput['customInstructions'] === 'string' ? { customInstructions: preAutoResult.updatedInput['customInstructions'] } : {}),
          ...(typeof preAutoResult.updatedInput['summary'] === 'string' ? { summaryOverride: preAutoResult.updatedInput['summary'] } : {}),
          ...(preAutoResult.updatedInput['budgetOverrides'] && typeof preAutoResult.updatedInput['budgetOverrides'] === 'object'
            ? { budgetOverrides: preAutoResult.updatedInput['budgetOverrides'] as Partial<import('./compaction-types.js').CompactionConfig> }
            : {}),
        };
      }
    }
    if (!skipAutoCompact) {
      // Only a compaction that will really run consumes the provider's warning
      // and announces itself.
      deps.clearModelContextWarning?.();
      // In progress: the activity log; the outcome is the receipt (COMPACTION_RECEIPT).
      logger.info(forcedByModelWarning && modelWarning
        ? `${describeModelContextWarning(modelWarning)}. Auto-compacting now, regardless of ${knownWindow === null ? `the unknown context window (${totalTokens} tokens in use)` : `the ~${usagePct}% estimated usage (${totalTokens}/${maxTokens} tokens)`}`
        : `Context usage at ${usagePct}% (${totalTokens}/${maxTokens} tokens), ${formatAutoCompactTrigger(autoDecision)}; auto-compacting the conversation`);
      deps.requestRender();
    }

    try {
      deps.signal?.throwIfAborted();
      const currentMsgs = deps.conversation.getMessagesForLLM();
      const lifecycleRun = {
        trigger: lifecycleTriggerFor(forcedByModelWarning),
        strategy: lifecycleStrategyFor(forcedByModelWarning, useSmallWindow),
        messages: currentMsgs,
        tokenCount: totalTokens,
        contextWindow: maxTokens,
        threshold: autoDecision.thresholdTokens,
        signal: deps.signal,
      };

      if (!skipAutoCompact && useSmallWindow) {
        try {
          // Small-window keep-last-N is deterministic (not quality-scored); the
          // receipt still fires so this path is never silent either.
          const smallWindowReceipt = await routeConversationCompaction(
            deps.compactionManager,
            lifecycleRun,
            deps.conversation,
            async (lifetime): Promise<CompactionReceipt> => {
              lifetime.assertCurrent();
              const compactedMsgs = compactSmallWindow(currentMsgs, SMALL_WINDOW_KEEP_RECENT, autoHookOverrides);
              lifetime.assertCurrent();
              const tokensBefore = estimateConversationTokens(currentMsgs);
              const tokensAfter = estimateConversationTokens(compactedMsgs);
              const beforeJson = deps.conversation.toJSON() as Record<string, unknown>;
              const preLineage = deps.sessionLineageTracker
                ? { originalTask: deps.sessionLineageTracker.getOriginalTask(), entries: deps.sessionLineageTracker.getEntries() }
                : undefined;
              deps.conversation.replaceMessagesForLLM(compactedMsgs);
              const snap = recordCompactionSnapshot({
                sessionId: deps.sessionId,
                timestamp: Date.now(),
                trigger: 'auto',
                strategy: 'small-window',
                messagesBefore: currentMsgs.length,
                messagesAfter: compactedMsgs.length,
                tokensBeforeEstimate: tokensBefore,
                tokensAfterEstimate: tokensAfter,
                before: beforeJson,
                ...(preLineage ? { lineage: preLineage } : {}),
              });
              recordSmallWindowCompaction(currentMsgs, compactedMsgs, {
                modelId: currentModel.registryKey,
                trigger: 'auto',
                sessionId: deps.sessionId,
                snapshotId: snap.snapshotId,
              });
              return {
                trigger: 'auto', strategy: 'small-window',
                tokensBefore,
                tokensAfter,
                messagesBefore: currentMsgs.length, messagesAfter: compactedMsgs.length,
                qualityScore: 1, qualityGrade: 'A', lowQuality: false,
                instructionsReinjected: false, validationPassed: true,
                sectionsIncluded: [], outcome: 'applied',
                snapshotId: snap.snapshotId,
                detail: `small window: kept last ${SMALL_WINDOW_KEEP_RECENT} messages`,
              };
            },
          );
          deps.setIsCompacting(false);
          deps.setLastWarningBracket(0);
          if (smallWindowReceipt) emitReceipt(deps, turnId, smallWindowReceipt);
          deps.requestRender();
          if (deps.hookDispatcher && smallWindowReceipt) {
            deps.hookDispatcher.fire({
              path: 'Post:compact:auto',
              phase: 'Post',
              category: 'compact',
              specific: 'auto',
              sessionId: deps.sessionId,
              timestamp: Date.now(),
              payload: {
                trigger: 'auto',
                strategy: 'small-window',
                usagePct,
                totalTokens,
                maxTokens,
                thresholdPercent: autoDecision.thresholdPercent,
                thresholdTokens: autoDecision.thresholdTokens,
                remainingTokens: autoDecision.remainingTokens,
                safetyBufferTokens: autoDecision.safetyBufferTokens,
                reason: forcedByModelWarning ? 'model-warning' : autoDecision.reason,
              },
            }).catch((err: unknown) => { logger.warn('Post:compact:auto hook error', { error: summarizeError(err) }); });
          }
        } catch (err: unknown) {
          deps.setIsCompacting(false);
          deps.signal?.throwIfAborted();
          const msg = summarizeError(err);
          logger.error('Orchestrator: small-window auto-compact failed', { error: msg });
          reportCompactionFailure(deps, turnId, err, 'auto', 'small-window', 'Use /compact to retry manually', 'error');
          deps.requestRender();
          if (deps.hookDispatcher) {
            deps.hookDispatcher.fire({
              path: 'Fail:compact:auto',
              phase: 'Fail',
              category: 'compact',
              specific: 'auto',
              sessionId: deps.sessionId,
              timestamp: Date.now(),
              payload: {
                trigger: 'auto',
                strategy: 'small-window',
                usagePct,
                totalTokens,
                maxTokens,
                thresholdPercent: autoDecision.thresholdPercent,
                thresholdTokens: autoDecision.thresholdTokens,
                remainingTokens: autoDecision.remainingTokens,
                safetyBufferTokens: autoDecision.safetyBufferTokens,
                reason: forcedByModelWarning ? 'model-warning' : autoDecision.reason,
                error: msg,
              },
            }).catch((hookErr: unknown) => { logger.warn('Fail:compact:auto hook error', { error: summarizeError(hookErr) }); });
          }
        }
      } else if (!skipAutoCompact) {
        const compactionCtx = await buildAutoCompactionContext(deps, {
          messages: currentMsgs,
          contextWindow: maxTokens,
          extractionModelId: currentModel.registryKey,
          extractionProvider: currentModel.provider,
        });
        await routeConversationCompaction(
          deps.compactionManager,
          lifecycleRun,
          deps.conversation,
          (lifetime) => {
            lifetime.assertCurrent();
            return deps.conversation.compact(
              deps.providerRegistry,
              currentModel.registryKey,
              'auto',
              currentModel.provider,
              { ...compactionCtx, ...autoHookOverrides, ...lifetime },
            );
          },
        ).then((receipt) => {
          // An applied compaction is always announced, even when the turn was cancelled meanwhile.
          if (receipt) emitReceipt(deps, turnId, receipt);
          deps.signal?.throwIfAborted();
          deps.setIsCompacting(false);
          deps.setLastWarningBracket(0);
          deps.requestRender();
          logger.info('Orchestrator: auto-compact complete', {
            modelId: currentModel.registryKey,
            usagePct,
            totalTokens,
            maxTokens,
            thresholdPercent: autoDecision.thresholdPercent,
            thresholdTokens: autoDecision.thresholdTokens,
            remainingTokens: autoDecision.remainingTokens,
            safetyBufferTokens: autoDecision.safetyBufferTokens,
            reason: forcedByModelWarning ? 'model-warning' : autoDecision.reason,
          });
          if (deps.hookDispatcher) {
            deps.hookDispatcher.fire({
              path: 'Post:compact:auto',
              phase: 'Post',
              category: 'compact',
              specific: 'auto',
              sessionId: deps.sessionId,
              timestamp: Date.now(),
              payload: {
                trigger: 'auto',
                usagePct,
                totalTokens,
                maxTokens,
                thresholdPercent: autoDecision.thresholdPercent,
                thresholdTokens: autoDecision.thresholdTokens,
                remainingTokens: autoDecision.remainingTokens,
                safetyBufferTokens: autoDecision.safetyBufferTokens,
                reason: forcedByModelWarning ? 'model-warning' : autoDecision.reason,
              },
            }).catch((err: unknown) => { logger.warn('Post:compact:auto hook error', { error: summarizeError(err) }); });
          }
        }).catch((err: unknown) => {
          deps.signal?.throwIfAborted();
          deps.setIsCompacting(false);
          // Nothing to gain by compacting is not a failure: an automatic compaction says nothing.
          if (err instanceof NothingToCompactError) { logger.info('Auto-compaction had nothing to gain', { reason: err.message }); deps.requestRender(); return; }
          const msg = summarizeError(err);
          logger.error('Orchestrator: auto-compact failed', { error: msg });
          reportCompactionFailure(deps, turnId, err, 'auto', 'structured', 'Use /compact to retry manually', 'error');
          deps.requestRender();
          if (deps.hookDispatcher) {
            deps.hookDispatcher.fire({
              path: 'Fail:compact:auto',
              phase: 'Fail',
              category: 'compact',
              specific: 'auto',
              sessionId: deps.sessionId,
              timestamp: Date.now(),
              payload: {
                trigger: 'auto',
                usagePct,
                totalTokens,
                maxTokens,
                thresholdPercent: autoDecision.thresholdPercent,
                thresholdTokens: autoDecision.thresholdTokens,
                remainingTokens: autoDecision.remainingTokens,
                safetyBufferTokens: autoDecision.safetyBufferTokens,
                reason: forcedByModelWarning ? 'model-warning' : autoDecision.reason,
                error: msg,
              },
            }).catch((err: unknown) => { logger.warn('Fail:compact:auto hook error', { error: summarizeError(err) }); });
          }
        });
      }
    } catch (compactErr: unknown) {
      deps.setIsCompacting(false);
      if (deps.signal?.aborted) {
        // The turn was cancelled; the compaction stopped with it, and nothing of the conversation changed.
        logger.info('Auto-compaction cancelled with its turn');
        deps.requestRender();
        deps.signal.throwIfAborted();
      }
      // Nothing to gain by compacting is not a failure: an automatic compaction says nothing.
      if (compactErr instanceof NothingToCompactError) { logger.info('Auto-compaction had nothing to gain', { reason: compactErr.message }); deps.requestRender(); return; }
      const compactErrMsg = summarizeError(compactErr);
      logger.error('Auto-compact failed', { error: compactErrMsg });
      reportCompactionFailure(deps, turnId, compactErr, 'auto', 'structured', 'Use /compact to retry manually', 'error');
      deps.requestRender();
      if (deps.hookDispatcher) {
        deps.hookDispatcher.fire({
          path: 'Fail:compact:auto',
          phase: 'Fail',
          category: 'compact',
          specific: 'auto',
          sessionId: deps.sessionId,
          timestamp: Date.now(),
          payload: {
            trigger: 'auto',
            usagePct,
            totalTokens,
            maxTokens,
            thresholdPercent: autoDecision.thresholdPercent,
            thresholdTokens: autoDecision.thresholdTokens,
            remainingTokens: autoDecision.remainingTokens,
            safetyBufferTokens: autoDecision.safetyBufferTokens,
            reason: forcedByModelWarning ? 'model-warning' : autoDecision.reason,
            error: compactErrMsg,
          },
        }).catch((hookErr: unknown) => { logger.warn('Fail:compact:auto hook error', { error: summarizeError(hookErr) }); });
      }
    }
  } else if (
    warningsEnabled &&
    autoCompactEnabled &&
    usagePct >= Math.max(0, configuredThreshold - 10) &&
    bracket > deps.lastWarningBracket
  ) {
    deps.setLastWarningBracket(bracket);
    // The status bar shows how full the context is; nothing here needs the person, so it is not a notice.
    logger.info(`Context usage at ${usagePct}% (${totalTokens}/${maxTokens} tokens); auto-compact will trigger at ${configuredThreshold}% or when the ${COMPACTION_BUFFER_TOKENS.toLocaleString()} token safety buffer is reached`);
    if (deps.runtimeBus) {
      emitOpsContextWarning(deps.runtimeBus, deps.emitterContext(turnId), {
        usage: usagePct,
        threshold: configuredThreshold,
        currentTokens: totalTokens,
        contextWindow: maxTokens,
        thresholdTokens: autoDecision.thresholdTokens,
        remainingTokens: autoDecision.remainingTokens,
        safetyBufferTokens: autoDecision.safetyBufferTokens,
        reason: 'threshold',
      });
    }
    deps.requestRender();
  }
}
