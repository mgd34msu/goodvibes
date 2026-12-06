import { decideDelegation } from '../agents/delegation-authority.js';
import { readDelegationRequest } from './delegation-request-context.js';
import { isNativeConversationTurn, NATIVE_TURN_EXECUTION_REFUSAL } from './native-turn-scope.js';
import { resolveSystemPrompt } from './orchestrator-system-prompt.js';
import { isClassicOperation } from '../runtime/decision-policy.js';
import type { ConversationManager } from './conversation.js';
import type { ToolRegistry } from '../tools/registry.js';
import {
  PromptCacheWarmer,
  normalizePromptCacheWarmingSettings,
  type PromptCacheWarmPingResult,
} from '../providers/prompt-cache-warming.js';
import { getCacheCapability, type ProviderCacheCapability } from '../providers/cache-capability.js';
import { providerAdapterKind, speaksAnthropicMessages, type ProviderAdapterKind } from '../providers/adapter-kind.js';
import { cacheRateMultipliers, computeUsageCostUsdCents } from '../providers/model-pricing.js';
import { estimateConversationTokens } from './context-compaction.js';
import {
  composeStaticTurnSystemPrompt,
  resolveModelPoolPromptBlock,
  resolveTurnReasoning,
} from './orchestrator-turn-loop-types.js';
import type { PermissionManager } from '../permissions/manager.js';
import { appendPlanModeInstruction } from '../permissions/plan-mode-instructions.js';
import type { AcpManager } from '../acp/manager.js';
import type { SubagentTask } from '../acp/protocol.js';
import type { ConversationFollowUpItem } from './conversation-follow-ups.js';
import { OrchestratorFollowUpRuntime } from './orchestrator-follow-up-runtime.js';
import { requireConfigManager, type OrchestratorCoreServices } from './orchestrator-runtime.js';
import { openVerificationStore } from './orchestrator-turn-loop.js';
import type { VerificationStore } from './verification/store.js';
import { permissionModeLine } from '../agents/orchestrator-prompts.js';
import type { OrchestratorUsageTotals } from './orchestrator-usage.js';
import type { HeldVerificationStore, LowPrioritySystemMessageSink } from './orchestrator-types.js';

export interface OrchestratorFollowUpWiringDeps {
  readonly conversation: ConversationManager;
  readonly getThinkingState: () => { readonly isThinking: boolean; readonly isCompacting: boolean };
  readonly getQueuedUserMessageCount: () => number;
  readonly getSystemMessageRouter: () => LowPrioritySystemMessageSink | null;
  readonly resumeWork: (items: readonly ConversationFollowUpItem[], signal: AbortSignal) => Promise<void>;
}

export interface OrchestratorPromptCacheWarmerDeps {
  readonly conversation: ConversationManager;
  readonly toolRegistry: ToolRegistry;
  readonly getUsage: () => OrchestratorUsageTotals;
  readonly getLastInputTokens?: (() => number) | undefined;
  readonly getLastEffectiveSystemPrompt?: (() => string | undefined) | undefined;
  readonly getSessionId?: (() => string) | undefined;
  readonly getCoreServices: () => OrchestratorCoreServices;
  readonly getSystemPrompt: (signal?: AbortSignal) => string | Promise<string>;
}

export interface OrchestratorDelegateToolDeps {
  readonly owner: object;
  readonly toolRegistry: ToolRegistry;
  readonly getAcpManager: () => AcpManager | null;
  readonly setAcpManager: (manager: AcpManager) => void;
  readonly isDisposed: () => boolean;
  readonly getSessionId: () => string;
  readonly getCoreServices: () => OrchestratorCoreServices;
}

/**
 * Wrap the base system-prompt getter so the plan-mode standing instruction and
 * permission-mode line ride on every turn and survive compaction.
 */
export function buildOrchestratorSystemPromptResolver(
  permissionManager: PermissionManager,
  getSystemPrompt: (signal?: AbortSignal) => string | Promise<string>,
): (signal?: AbortSignal) => Promise<string> {
  // Plan-mode standing instruction rides on the system prompt (told every turn + re-injected through compaction).
  // Every mode is announced in one line, as a sub-agent's prompt does, so the model knows what will prompt or be refused.
  return async (signal) => {
    const mode = permissionManager.getMode?.();
    const prompt = appendPlanModeInstruction(await resolveSystemPrompt(getSystemPrompt, signal), mode);
    return mode === undefined ? prompt : `${prompt.trimEnd()}\n\n${permissionModeLine(mode)}`;
  };
}

/** Wire the follow-up runtime to the orchestrator's live state and recovery handler. */
export function createOrchestratorFollowUpRuntime(
  deps: OrchestratorFollowUpWiringDeps,
): OrchestratorFollowUpRuntime {
  return new OrchestratorFollowUpRuntime({
    // Compaction is reported separately: the follow-up runtime waits on it as its own condition.
    getThinkingState: () => deps.getThinkingState(),
    getQueuedUserMessageCount: () => deps.getQueuedUserMessageCount(),
    routeLowPriorityMessage: (message) => {
      const router = deps.getSystemMessageRouter();
      if (router) router.low(message);
      else deps.conversation.addNotice(message, { level: 'info', priority: 'low' });
    },
    resumeWork: (items, signal) => deps.resumeWork(items, signal),
  });
}

/** Construct the opt-in, budget-capped idle prompt-cache warmer for an orchestrator. */
export function createOrchestratorPromptCacheWarmer(
  deps: OrchestratorPromptCacheWarmerDeps,
): PromptCacheWarmer {
  const estimateContextTokens = (): number => {
    const liveTokens = deps.getLastInputTokens?.() ?? 0;
    return liveTokens > 0
      ? liveTokens
      : estimateConversationTokens(deps.conversation.getMessagesForLLM()) + 500;
  };

  return new PromptCacheWarmer({
    getSettings: () => {
      const cfg = deps.getCoreServices().configManager;
      const maxIdle = cfg?.get('provider.promptCacheWarming.maxIdleWindowMinutes');
      const interval = cfg?.get('provider.promptCacheWarming.intervalMinutes');
      return normalizePromptCacheWarmingSettings({
        enabled: cfg?.get('provider.promptCacheWarming.enabled') === true,
        ...(typeof maxIdle === 'number' ? { maxIdleWindowMinutes: maxIdle } : {}),
        ...(typeof interval === 'number' ? { intervalMinutes: interval } : {}),
      });
    },
    getSessionSpendUsd: () => {
      const usage = deps.getUsage();
      if (typeof usage.costUsd === 'number' && Number.isFinite(usage.costUsd) && usage.costUsd > 0) {
        return usage.costUsd;
      }
      const registry = deps.getCoreServices().providerRegistry;
      if (!registry) return 0;
      try {
        const current = registry.getCurrentModel();
        const pricing = registry.resolveModelPricing(current.id, current.provider);
        if (pricing.status !== 'priced') return 0;
        const mult = cacheRateMultipliers(registry.cacheRatios(current.provider));
        const { inputPerMTok, outputPerMTok, cacheReadPerMTok, cacheWritePerMTok } = pricing.rates;
        return (
          (usage.input * inputPerMTok)
          + (usage.output * outputPerMTok)
          + (usage.cacheRead * (cacheReadPerMTok ?? inputPerMTok * mult.read))
          + (usage.cacheWrite * (cacheWritePerMTok ?? inputPerMTok * mult.write))
        ) / 1_000_000;
      } catch {
        return 0;
      }
    },
    getBudgetAlertUsd: () => {
      const val = deps.getCoreServices().configManager?.get('behavior.budgetAlertUsd');
      return typeof val === 'number' && Number.isFinite(val) ? val : 0;
    },
    shouldWarm: () => {
      const services = deps.getCoreServices();
      if (services.configManager?.get('cache.enabled') === false) {
        return { ok: false, reason: 'disabled' };
      }
      const registry = services.providerRegistry;
      if (!registry) return { ok: false, reason: 'skipped' };
      try {
        const current = registry.getCurrentModel();
        const provider = registry.getForModel(current.registryKey, current.provider) as
          | { readonly cacheCapability?: ProviderCacheCapability | undefined }
          | undefined;
        const cap = provider?.cacheCapability ?? getCacheCapability(current.provider);
        const pricing = registry.resolveModelPricing(current.id, current.provider);
        const hasExplicitCacheDiscount =
          pricing.status === 'priced'
          && pricing.rates.cacheReadPerMTok !== undefined
          && pricing.rates.cacheReadPerMTok < pricing.rates.inputPerMTok;
        if (cap.type === 'none' && !hasExplicitCacheDiscount) {
          return { ok: false, reason: 'negative-ev' };
        }
        const contextTokens = estimateContextTokens();
        if (cap.type === 'explicit' && contextTokens < cap.minCacheableTokens) {
          return { ok: false, reason: 'negative-ev' };
        }
        if (cap.type === 'automatic' && contextTokens < 1024) {
          return { ok: false, reason: 'negative-ev' };
        }
        return { ok: true };
      } catch {
        return { ok: false, reason: 'skipped' };
      }
    },
    estimatePingCostUsd: () => {
      const registry = deps.getCoreServices().providerRegistry;
      if (!registry) return 0.005;
      try {
        const current = registry.getCurrentModel();
        const pricing = registry.resolveModelPricing(current.id, current.provider);
        if (pricing.status === 'subscription') return 0;
        if (pricing.status !== 'priced') return 0.005;
        const contextTokens = estimateContextTokens();
        const mult = cacheRateMultipliers(registry.cacheRatios(current.provider));
        const cacheReadPerMTok = pricing.rates.cacheReadPerMTok ?? (pricing.rates.inputPerMTok * mult.read);
        return (Math.max(1, contextTokens) * cacheReadPerMTok + pricing.rates.outputPerMTok) / 1_000_000;
      } catch {
        return 0.005;
      }
    },
    estimateCacheWriteSavingsUsd: () => {
      const registry = deps.getCoreServices().providerRegistry;
      if (!registry) return undefined;
      try {
        const current = registry.getCurrentModel();
        const pricing = registry.resolveModelPricing(current.id, current.provider);
        if (pricing.status === 'subscription') return 0;
        if (pricing.status !== 'priced') {
          const provider = registry.getForModel(current.registryKey, current.provider) as
            | { readonly cacheCapability?: ProviderCacheCapability | undefined }
            | undefined;
          const cap = provider?.cacheCapability ?? getCacheCapability(current.provider);
          if (cap.type === 'explicit' && cap.readDiscount > 0 && cap.readDiscount < 1) {
            const writeMult = Math.max(1, cap.ttlOptions[0]?.writeCostMultiplier ?? 1);
            const avoidedRatio = (writeMult - cap.readDiscount) / cap.readDiscount;
            if (Number.isFinite(avoidedRatio) && avoidedRatio > 0) {
              return 0.005 * avoidedRatio;
            }
          }
          return undefined;
        }
        const contextTokens = estimateContextTokens();
        const mult = cacheRateMultipliers(registry.cacheRatios(current.provider));
        const cacheReadPerMTok = pricing.rates.cacheReadPerMTok ?? (pricing.rates.inputPerMTok * mult.read);
        const cacheWritePerMTok = pricing.rates.cacheWritePerMTok ?? (pricing.rates.inputPerMTok * mult.write);
        const avoidedPerMTok = Math.max(pricing.rates.inputPerMTok, cacheWritePerMTok) - cacheReadPerMTok;
        if (!Number.isFinite(avoidedPerMTok) || avoidedPerMTok <= 0) return 0;
        return (Math.max(1, contextTokens) * avoidedPerMTok) / 1_000_000;
      } catch {
        return undefined;
      }
    },
    sendWarmPing: async (signal): Promise<PromptCacheWarmPingResult> => {
      const services = deps.getCoreServices();
      const registry = services.providerRegistry;
      if (!registry) return false;
      const historyMessages = deps.conversation.getMessagesForLLM();
      if (historyMessages.length === 0) return false;
      // Never warm-ping right after an assistant tool_calls turn whose tool results have not been recorded.
      const lastHistory = historyMessages[historyMessages.length - 1];
      if (lastHistory?.role === 'assistant' && lastHistory.toolCalls && lastHistory.toolCalls.length > 0) return false;
      const current = registry.getCurrentModel();
      const provider = registry.getForModel(current.registryKey, current.provider);
      if (!provider) return false;

      // Guard Anthropic / Anthropic-compat models with active budget_tokens thinking:
      // a `maxTokens: 1` warm ping cannot replay `thinking.budget_tokens` (minimum 1024),
      // so sending it without thinking warms a mismatched cache bucket or fails HTTP 400.
      const adapterKind =
        (provider as { readonly adapterKind?: ProviderAdapterKind | undefined }).adapterKind
        ?? providerAdapterKind(current.provider);
      const providerId = current.provider.toLowerCase();
      const isCopilotAnthropicWire =
        (providerId === 'github-copilot' || providerId === 'copilot')
        && /^(?:anthropic\/)?claude-/i.test(current.id.trim());
      const isAnthropicWire =
        speaksAnthropicMessages(adapterKind)
        || providerId === 'anthropic'
        || isCopilotAnthropicWire;
      if (isAnthropicWire) {
        const configuredEffort = services.configManager?.get('provider.reasoningEffort');
        const reasoning = resolveTurnReasoning(
          current,
          typeof configuredEffort === 'string' ? configuredEffort : undefined,
        );
        const spec = reasoning.reasoningEffortSpec;
        const hasActiveBudgetThinking =
          spec?.kind === 'budget_tokens'
          && (
            (reasoning.reasoningEffort !== undefined && reasoning.reasoningEffort !== 'none')
            || (reasoning.reasoningEffort === undefined && spec.canDisableReasoning === false)
          );
        if (hasActiveBudgetThinking) {
          return { sent: false, reason: 'unreplayable-thinking' };
        }
      }

      const cachedTurnSystemPrompt = deps.getLastEffectiveSystemPrompt?.();
      let sysPrompt: string;
      if (cachedTurnSystemPrompt !== undefined) {
        sysPrompt = cachedTurnSystemPrompt;
      } else {
        const resolvedSystemPrompt = await resolveSystemPrompt(deps.getSystemPrompt, signal);
        if (signal.aborted) return false;
        const modelPoolBlock = services.configManager && typeof registry.listModels === 'function'
          ? resolveModelPoolPromptBlock({
              conversation: deps.conversation,
              sessionId: deps.getSessionId?.() ?? '',
              configManager: services.configManager,
              providerRegistry: registry,
            })
          : '';
        sysPrompt = composeStaticTurnSystemPrompt(resolvedSystemPrompt, modelPoolBlock);
      }
      if (signal.aborted) return false;
      const codemodeEnabled = services.configManager?.get('tools.codemode.enabled') !== false;
      if (typeof deps.toolRegistry.setCodemodeEnabled === 'function') {
        deps.toolRegistry.setCodemodeEnabled(codemodeEnabled);
      }
      const configuredProfile = services.configManager?.get('tools.profile') === 'codemode-first' && codemodeEnabled
        ? 'codemode-first'
        : 'full';
      const tools = deps.toolRegistry.getModelToolDefinitions(configuredProfile);
      const requestMessages = deps.conversation.getMessagesForRequest();
      if (requestMessages.length === 0) return false;
      // Anthropic and Gemini reject trailing `role: 'assistant'` turns; treat both `'user'`
      // and `'tool'` (serialized as user-role `tool_result` blocks on Anthropic) as valid
      // terminal roles to avoid consecutive `role: 'user'` turns.
      const lastRequestMsg = requestMessages[requestMessages.length - 1];
      const warmMessages = lastRequestMsg?.role === 'user' || lastRequestMsg?.role === 'tool'
        ? requestMessages
        : [...requestMessages, { role: 'user' as const, content: '[cache-keepalive]' }];
      const response = await provider.chat({
        model: current.id,
        messages: warmMessages,
        ...(sysPrompt ? { systemPrompt: sysPrompt } : {}),
        ...(tools.length > 0 ? { tools } : {}),
        maxTokens: 1,
        maxRetries: 0,
        signal,
      });
      if (signal.aborted) return false;
      const cacheHit = (response?.usage?.cacheReadTokens ?? 0) > 0;
      if (response?.usage) {
        const usage = deps.getUsage();
        usage.input += response.usage.inputTokens;
        usage.output += response.usage.outputTokens;
        usage.cacheRead += response.usage.cacheReadTokens ?? 0;
        usage.cacheWrite += response.usage.cacheWriteTokens ?? 0;
        const pricing = registry.resolveModelPricing(current.id, current.provider, response.signInRoute?.route ?? null);
        const costUsdCents = computeUsageCostUsdCents(pricing, response.usage, current.provider, registry.cacheRatios(current.provider));
        if (costUsdCents !== null) {
          usage.costUsd = (usage.costUsd ?? 0) + costUsdCents / 100;
        }
      }
      return { sent: true, cacheHit };
    },
  });
}

/**
 * Attach ACP lifecycle ownership; expose legacy delegation only without the agent tool.
 */
export function registerOrchestratorDelegateTool(
  deps: OrchestratorDelegateToolDeps,
  manager: AcpManager,
): void {
  deps.setAcpManager(manager);
  if (deps.toolRegistry.has('agent')) {
    deps.toolRegistry.unregister('delegate');
    return;
  }

  deps.toolRegistry.register({
    definition: {
      name: 'delegate',
      description:
        'Delegate a task to a subagent child process via ACP. ' +
        'The subagent runs autonomously and reports results when complete. ' +
        'Returns the subagent ID immediately; results are delivered via subagent events.',
      parameters: {
        type: 'object',
        required: ['description', 'context', 'tools'],
        properties: {
          description: {
            type: 'string',
            description: 'Clear description of the task for the subagent to complete.',
          },
          context: {
            type: 'string',
            description: 'Additional context, constraints, or background information.',
          },
          tools: {
            type: 'array',
            items: { type: 'string' },
            description: 'Tool names the subagent is allowed to use.',
          },
          model: {
            type: 'string',
            description: 'Optional model override (e.g. "claude-sonnet-4-5").',
          },
          provider: {
            type: 'string',
            description: 'Optional provider override (e.g. "anthropic").',
          },
        },
      },
    },
    execute: async (args, options): Promise<{ success: boolean; output: string }> => {
      if (isNativeConversationTurn() && !isClassicOperation()) return { success: false, output: NATIVE_TURN_EXECUTION_REFUSAL };
      if (deps.toolRegistry.has('agent')) return { success: false, output: 'Not run: this host has the agent tool; start agents with it (mode=spawn or batch-spawn).' };
      const currentAcp = deps.getAcpManager();
      if (!currentAcp) {
        return { success: false, output: 'ACP manager not initialized' };
      }
      const configManager = requireConfigManager(deps.getCoreServices());
      const workingDirectory = configManager.getWorkingDirectory();
      if (!workingDirectory) {
        return { success: false, output: 'ACP manager requires an explicit working directory.' };
      }

      const source = readDelegationRequest();
      if (!source?.request.trim()) return { success: false, output: 'ACP delegation requires the original request captured by the active turn. A model-supplied task is insufficient.' };
      const acp = currentAcp;
      const session = deps.getSessionId();
      const assertCurrent = () => {
        options?.signal?.throwIfAborted();
        source.signal?.throwIfAborted();
        source.assertCurrent?.();
        if (
          deps.isDisposed()
          || deps.getAcpManager() !== acp
          || deps.getSessionId() !== session
          || deps.toolRegistry.has('agent')
          || readDelegationRequest() !== source
          || requireConfigManager(deps.getCoreServices()) !== configManager
          || configManager.getWorkingDirectory() !== workingDirectory
        ) {
          throw new Error('ACP delegation source changed');
        }
      };

      const task: SubagentTask = {
        description: String(args.description ?? ''),
        context: String(args.context ?? ''),
        tools: Array.isArray(args.tools) ? args.tools.map(String) : [],
        workingDirectory,
        model: args.model ? String(args.model) : undefined,
        provider: args.provider ? String(args.provider) : undefined,
        // The subagent's progress events carry the session that delegated it.
        sessionId: session,
      };

      assertCurrent();
      // The same rule as the agent tool: what the owner said in this conversation decides.
      const verdict = await decideDelegation(
        deps.owner,
        { sessionId: session, ownerMessages: source.ownerMessages, tasks: [task.description] },
        { signal: options?.signal ?? source.signal, assertCurrent },
      );
      assertCurrent();
      if (!verdict.start) return { success: false, output: verdict.refusal.reason };
      const id = await acp.spawn(task);
      return {
        success: true,
        output: `Subagent spawned with ID: ${id}. Task: "${task.description}". The subagent is running in the background.`,
      };
    },
  });
}

/**
 * Return the cached verification store for this session and workspace, reopening
 * it if the session or workspace changed or another process updated the journal on disk.
 */
export function resolveSessionVerificationStore(
  held: HeldVerificationStore | undefined,
  setHeld: (next: HeldVerificationStore) => void,
  workingDirectory: string | undefined,
  sessionId: string,
  onNotice: (notice: string) => void,
): VerificationStore {
  // One stat: another process that wrote this session's journal since means it is read again.
  if (held && held.workingDirectory === workingDirectory && held.sessionId === sessionId && held.store.isCurrentOnDisk()) {
    return held.store;
  }
  const store = openVerificationStore(workingDirectory, sessionId, onNotice);
  setHeld({ workingDirectory, sessionId, store });
  return store;
}
