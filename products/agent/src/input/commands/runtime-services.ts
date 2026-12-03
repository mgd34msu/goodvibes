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




import { firePreCompactManualHook, type HookDispatcherFire } from '@goodvibes/engine/platform/platform/hooks';
import { estimateConversationTokens } from '@goodvibes/engine/platform/platform/core';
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
  const messagesNow = conversation.getMessagesForLLM();
  const contextWindow = context.provider.providerRegistry.getKnownContextWindowForModel(context.provider.providerRegistry.getCurrentModel()) ?? 0;
  const hookDispatcher = (context as { readonly toolCallHooks?: HookDispatcherFire | undefined }).toolCallHooks;
  const hookGate = await firePreCompactManualHook(hookDispatcher, context.session.runtime.sessionId, {
    messageCount: messagesNow.length,
    estimatedTokens: estimateConversationTokens(messagesNow),
    contextWindow,
    ...(userInstructions ? { userInstructions } : {}),
  });
  if (!hookGate.allowed) {
    return { denied: true as const, reason: hookGate.reason ?? 'a Pre:compact:manual hook denied compaction' };
  }
  const helperModel = context.clients?.providerApi?.helperModel;
  const hasCtx = Boolean(
    helperModel
    || hookGate.customInstructions !== undefined
    || hookGate.budgetOverrides !== undefined
    || hookGate.summaryOverride !== undefined,
  );
  return await conversation.compact(
    context.provider.providerRegistry,
    context.session.runtime.model,
    'manual',
    context.session.runtime.provider,
    hasCtx ? {
      messages: messagesNow,
      trigger: 'manual',
      extractionModelId: context.session.runtime.model,
      extractionProvider: context.session.runtime.provider,
      ...(helperModel ? { helperModel } : {}),
      sessionMemories: [],
      agents: [],
      contracts: [],
      activePlan: null,
      lineageEntries: [],
      compactionCount: 0,
      contextWindow,
      ...(hookGate.customInstructions !== undefined ? { customInstructions: hookGate.customInstructions } : {}),
      ...(hookGate.budgetOverrides !== undefined ? { budgetOverrides: hookGate.budgetOverrides } : {}),
      ...(hookGate.summaryOverride !== undefined ? { summaryOverride: hookGate.summaryOverride } : {}),
    } : undefined,
  );
}

export function requireAgentKnowledgeApi(context: CommandContext): KnowledgeApi {
  return requireContextValue(context.clients?.agentKnowledgeApi, 'clients.agentKnowledgeApi');
}

export function requireKnowledgeApi(context: CommandContext): KnowledgeApi {
  return requireAgentKnowledgeApi(context);
}
