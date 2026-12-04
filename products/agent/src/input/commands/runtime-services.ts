import {
  createCommandServiceAccessors,
  createCommandPathAccessors,
  requireContextValue,
} from '@goodvibes/engine/terminal-shell/command-service-access';
import { requireShellPaths } from '@goodvibes/engine/terminal-shell/command-service-access';
export { requireShellPaths, requirePluginPathOptions } from '@goodvibes/engine/terminal-shell/command-service-access';
export const {
  requireSession,
  requireProvider,
  requireWorkspace,
  requirePlatform,
  requireOps,
  requireExtensions,
  requireReadModels,
  requireKeybindingsManager,
  requireProfileManager,
  requireBookmarkManager,
  requireSessionManager,
  requireSecretsManager,
  requireSubscriptionManager,
  requireServiceRegistry,
  requireLocalUserAuthManager,
  requireTokenAuditor,
  requireReplayEngine,
  requireWebhookNotifier,
  requireSessionMemoryStore,
  requireSessionLineageTracker,
  requireSessionChangeTracker,
  requirePlanManager,
  requireSessionOrchestration,
  requireForensicsRegistry,
  requirePluginManager,
  requirePolicyRuntimeState,
  requireMcpRegistry,
  requireToolRegistry,
  requireHookWorkbench,
  requireIntegrationHelpers,
  requireProviderOptimizer,
  requireFavoritesStore,
  requireBenchmarkStore,
  requireOperatorClient,
  requirePeerClient,
  requireProviderApi,
  requireHookApi,
  requireMcpApi,
  requireDirectTransport,
  requireAgentManager,
  requireModeManager,
  requireAutomationManager,
} = createCommandServiceAccessors<CommandContext>();
export const { requireEcosystemCatalogPaths } = createCommandPathAccessors(GOODVIBES_AGENT_SURFACE_ROOT);
import type { CommandContext } from '../command-registry.ts';





import type { KnowledgeApi } from '@goodvibes/engine/platform/platform/knowledge';




import { firePreCompactManualHook } from '@goodvibes/engine/platform/platform/hooks';
import {
  compactSmallWindow,
  estimateConversationTokens,
  NothingToCompactError,
  recordCompactionSnapshot,
  recordSmallWindowCompaction,
  SMALL_WINDOW_KEEP_RECENT,
  SMALL_WINDOW_THRESHOLD,
  type CompactionContext,
} from '@goodvibes/engine/platform/platform/core';
import { logger, summarizeError } from '@goodvibes/engine/platform/platform/utils';
import { GOODVIBES_AGENT_SURFACE_ROOT } from '../../config/surface.ts';

/** Manual /compact refused because it would rewrite the transcript under a running turn. */
export class CompactBusyError extends Error {
  constructor() {
    super('A turn is still running. Stop it with Esc or let it finish, then /compact.');
    this.name = 'CompactBusyError';
  }
}



export function requireVoiceSetup(context: CommandContext) {
  return requireContextValue(context.platform.voiceSetup, 'platform.voiceSetup');
}

export function requireMemoryGovernor(context: CommandContext) {
  return requireContextValue(context.platform.memoryGovernor, 'platform.memoryGovernor');
}

/** The compaction receipt, or undefined when nothing was compacted. */
export async function compactConversation(context: CommandContext, userInstructions?: string) {
  // Check busy state before firing Pre:compact:manual so a busy attempt never invokes hooks.
  if (context.isGenerating?.()) throw new CompactBusyError();
  const conversation = context.session.conversationManager;
  const sessionId = context.session.runtime.sessionId;
  const messagesNow = conversation.getMessagesForLLM();
  const contextWindow = context.provider.providerRegistry.getKnownContextWindowForModel(context.provider.providerRegistry.getCurrentModel()) ?? 0;
  const hookDispatcher = context.hookDispatcher ?? context.extensions.hookDispatcher;
  const fireCompactManualOutcome = (phase: 'Post' | 'Fail', payload: Record<string, unknown>): void => {
    if (!hookDispatcher) return;
    void hookDispatcher.fire({
      path: `${phase}:compact:manual`,
      phase,
      category: 'compact',
      specific: 'manual',
      sessionId,
      timestamp: Date.now(),
      payload: {
        trigger: 'manual',
        contextWindow,
        ...payload,
      },
    }).catch((err: unknown) => {
      logger.warn(`${phase}:compact:manual hook error`, { error: summarizeError(err) });
    });
  };
  const hookGate = await firePreCompactManualHook(hookDispatcher, sessionId, {
    messageCount: messagesNow.length,
    estimatedTokens: estimateConversationTokens(messagesNow),
    contextWindow,
    ...(userInstructions ? { userInstructions } : {}),
  });
  if (!hookGate.allowed) {
    return { denied: true as const, reason: hookGate.reason ?? 'a Pre:compact:manual hook denied compaction' };
  }
  // Re-check after awaiting Pre:compact:manual in case a turn started meanwhile,
  // guarding both the small-window and standard compaction paths.
  if (context.isGenerating?.()) throw new CompactBusyError();

  // Small-window models lack room for the multi-LLM structured extraction pipeline;
  // mirror TUI and auto-compaction by running small-window compaction with hook overrides.
  if (contextWindow > 0 && contextWindow < SMALL_WINDOW_THRESHOLD) {
    const before = conversation.getMessagesForLLM();
    const hasSummaryOverride = Boolean(hookGate.summaryOverride && hookGate.summaryOverride.trim().length > 0);
    const hasHookSmallWindowOverride = hasSummaryOverride || hookGate.budgetOverrides !== undefined;
    if (before.length <= SMALL_WINDOW_KEEP_RECENT && !hasHookSmallWindowOverride) {
      return {
        unchanged: true as const,
        reason: `the conversation has ${before.length} message(s), and this model's small window keeps the last ${SMALL_WINDOW_KEEP_RECENT} as they are`,
      };
    }
    const tokensBefore = estimateConversationTokens(before);
    const smallWindowOptions = {
      ...(hookGate.summaryOverride !== undefined ? { summaryOverride: hookGate.summaryOverride } : {}),
      ...(hookGate.budgetOverrides !== undefined ? { budgetOverrides: hookGate.budgetOverrides } : {}),
      ...(hookGate.customInstructions !== undefined ? { customInstructions: hookGate.customInstructions } : {}),
    };
    try {
      const compacted = compactSmallWindow(before, SMALL_WINDOW_KEEP_RECENT, smallWindowOptions);
      if (compacted === before) {
        return {
          unchanged: true as const,
          reason: `the conversation has ${before.length} message(s), and this model's small window keeps the last ${SMALL_WINDOW_KEEP_RECENT} as they are`,
        };
      }
      const beforeJson = conversation.toJSON() as Record<string, unknown>;
      const lineageTracker = context.session.sessionLineageTracker;
      const preLineage = lineageTracker
        ? { originalTask: lineageTracker.getOriginalTask(), entries: lineageTracker.getEntries() }
        : undefined;
      conversation.replaceMessagesForLLM(compacted);
      const tokensAfter = estimateConversationTokens(compacted);
      const snap = recordCompactionSnapshot({
        sessionId,
        timestamp: Date.now(),
        trigger: 'manual',
        strategy: 'small-window',
        messagesBefore: before.length,
        messagesAfter: compacted.length,
        tokensBeforeEstimate: tokensBefore,
        tokensAfterEstimate: tokensAfter,
        before: beforeJson,
        ...(preLineage ? { lineage: preLineage } : {}),
      });
      recordSmallWindowCompaction(before, compacted, {
        modelId: context.session.runtime.model,
        trigger: 'manual',
        sessionId,
        snapshotId: snap.snapshotId,
      });
      const syntheticPrefix = hasSummaryOverride
        ? compacted.length
        : compacted.length >= 2
            && compacted[1]?.role === 'assistant'
            && typeof compacted[1].content === 'string'
            && compacted[1].content.includes('earlier messages omitted')
          ? 2
          : 1;
      const kept = hasSummaryOverride ? compacted.length : Math.max(0, compacted.length - syntheticPrefix);
      const dropped = hasSummaryOverride ? before.length : Math.max(0, before.length - kept);
      lineageTracker?.addCompactionEntry(
        hasSummaryOverride
          ? `small window: applied hook summary override (${before.length} -> ${compacted.length} message(s))`
          : `small window: dropped ${dropped} earlier message(s) without a summary`,
      );
      fireCompactManualOutcome('Post', {
        strategy: 'small-window',
        messagesBefore: before.length,
        messagesAfter: compacted.length,
        tokensBefore,
        tokensAfter,
      });
      return {
        strategy: 'small-window' as const,
        trigger: 'manual' as const,
        messagesBefore: before.length,
        messagesAfter: compacted.length,
        tokensBefore,
        tokensAfter,
        dropped,
        kept,
        snapshotId: snap.snapshotId,
      };
    } catch (err: unknown) {
      fireCompactManualOutcome('Fail', {
        strategy: 'small-window',
        messagesBefore: before.length,
        tokensBefore,
        error: summarizeError(err),
      });
      throw err;
    }
  }

  const helperModel = context.clients?.providerApi?.helperModel;
  const sessionMemories = context.session.sessionMemoryStore?.list() ?? [];
  const lineageTracker = context.session.sessionLineageTracker;
  const agentManager = context.ops.agentManager;
  const planManager = context.ops.planManager;
  const configuredStrategy = context.platform?.configManager?.get?.('behavior.compactionStrategy');
  const activeStrategy: 'distiller' | 'structured' =
    configuredStrategy === 'distiller' ? 'distiller' : 'structured';
  const messagesBefore = conversation.getMessagesForLLM();
  const compactionCtx: CompactionContext = {
    messages: messagesBefore,
    sessionId,
    sessionMemories,
    agents: agentManager?.exportState() ?? [],
    contracts: context.session.contractOperator?.list({ sessionId, includeTerminal: true }) ?? [],
    activePlan: planManager?.getActive(sessionId) ?? null,
    lineageEntries: lineageTracker?.getEntries() ?? [],
    compactionCount: lineageTracker?.getCompactionCount() ?? 0,
    originalTask: lineageTracker?.getOriginalTask() ?? undefined,
    contextWindow,
    trigger: 'manual',
    strategy: activeStrategy,
    extractionModelId: context.session.runtime.model,
    extractionProvider: context.session.runtime.provider,
    ...(helperModel ? { helperModel } : {}),
    ...(hookGate.customInstructions !== undefined ? { customInstructions: hookGate.customInstructions } : {}),
    ...(hookGate.budgetOverrides !== undefined ? { budgetOverrides: hookGate.budgetOverrides } : {}),
    ...(hookGate.summaryOverride !== undefined ? { summaryOverride: hookGate.summaryOverride } : {}),
  };
  let receipt: Awaited<ReturnType<typeof conversation.compact>>;
  try {
    receipt = await conversation.compact(
      context.provider.providerRegistry,
      context.session.runtime.model,
      'manual',
      context.session.runtime.provider,
      compactionCtx,
    );
  } catch (err: unknown) {
    if (!(err instanceof NothingToCompactError)) {
      fireCompactManualOutcome('Fail', {
        strategy: activeStrategy,
        messagesBefore: messagesBefore.length,
        tokensBefore: estimateConversationTokens(messagesBefore),
        error: summarizeError(err),
      });
    }
    throw err;
  }
  if (receipt) {
    fireCompactManualOutcome('Post', {
      strategy: receipt.strategy,
      messagesBefore: receipt.messagesBefore,
      messagesAfter: receipt.messagesAfter,
      tokensBefore: receipt.tokensBefore,
      tokensAfter: receipt.tokensAfter,
    });
  }
  return receipt;
}

export function requireAgentKnowledgeApi(context: CommandContext): KnowledgeApi {
  return requireContextValue(context.clients?.agentKnowledgeApi, 'clients.agentKnowledgeApi');
}

export function requireKnowledgeApi(context: CommandContext): KnowledgeApi {
  return requireAgentKnowledgeApi(context);
}
