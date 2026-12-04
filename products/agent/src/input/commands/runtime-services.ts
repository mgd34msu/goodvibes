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
import { estimateConversationTokens, NothingToCompactError, type CompactionContext } from '@goodvibes/engine/platform/platform/core';
import { logger, summarizeError } from '@goodvibes/engine/platform/platform/utils';
import { GOODVIBES_AGENT_SURFACE_ROOT } from '../../config/surface.ts';



export function requireVoiceSetup(context: CommandContext) {
  return requireContextValue(context.platform.voiceSetup, 'platform.voiceSetup');
}

export function requireMemoryGovernor(context: CommandContext) {
  return requireContextValue(context.platform.memoryGovernor, 'platform.memoryGovernor');
}

/** The compaction receipt, or undefined when nothing was compacted. */
export async function compactConversation(context: CommandContext, userInstructions?: string) {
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
  const helperModel = context.clients?.providerApi?.helperModel;
  const sessionMemories = context.session.sessionMemoryStore?.list() ?? [];
  const lineageTracker = context.session.sessionLineageTracker;
  const agentManager = context.ops.agentManager;
  const planManager = context.ops.planManager;
  const compactionCtx: CompactionContext = {
    messages: messagesNow,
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
        strategy: 'structured',
        messagesBefore: messagesNow.length,
        tokensBefore: estimateConversationTokens(messagesNow),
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
