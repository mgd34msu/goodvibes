/**
 * Tool LLM, internal LLM access for tool operations.
 *
 * Provides a lightweight interface for tool-internal LLM calls:
 * semantic diff, auto-heal, commit messages, prompt hooks, etc.
 *
 * Resolution order:
 *   1. tools.llmProvider + tools.llmModel from config
 *   2. Currently selected provider/model from providerRegistry
 *
 * Design constraints:
 *   - Disabled tool LLM resolves to null.
 *   - Configured routes are provider-qualified through the model registry.
 *   - ToolLLM.chat() throws request and configuration failures.
 */

import { randomUUID } from 'node:crypto';
import type { ConfigManager } from './manager.js';
import type { LLMProvider } from '../providers/interface.js';
import type { ProviderRegistry } from '../providers/registry.js';
import { callWithFailover, type FailoverTarget } from '../providers/failover.js';
import type { RuntimeEventBus } from '../runtime/events/index.js';
import { emitLlmResponseReceived } from '../runtime/emitters/turn.js';
import { computeUsageCostUsdCents, usageCostSource } from '../providers/model-pricing.js';
import { resolveModelReference } from '../providers/model-id-resolution.js';
import { splitModelRegistryKey } from '../providers/registry-helpers.js';
import { logger } from '../utils/logger.js';
import { summarizeError } from '../utils/error-display.js';

/** Resolved provider + model pair for tool-internal LLM calls. */
export interface ResolvedToolLLM {
  provider: LLMProvider;
  modelId: string;
  /** `provider:model`, the key a failover reads the model by. */
  registryKey: string;
}

export interface ToolLLMDeps {
  readonly configManager: Pick<ConfigManager, 'get'>;
  readonly providerRegistry: Pick<ProviderRegistry, 'getCurrentModel' | 'getForModel' | 'resolveModelPricing' | 'cacheRatios'
    | 'listModels' | 'tryGet' | 'resolveProviderReference' | 'fallbackOrder'>;
  /**
   * Runtime bus for usage events. When present, every tool-internal LLM call
   * emits LLM_RESPONSE_RECEIVED with its token actuals so the shared
   * cost-attribution pipeline records the spend under whatever tool/hook/MCP
   * origin scope the call ran inside. Without it, spend from tool-internal
   * calls never reaches attribution.
   */
  readonly runtimeBus?: RuntimeEventBus | null | undefined;
  /** Optional session identity stamped on emitted usage events. */
  readonly sessionId?: (() => string | undefined) | undefined;
}

export class ToolLLMUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ToolLLMUnavailableError';
  }
}

function readOptionalString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function resolveConfiguredToolRoute(deps: ToolLLMDeps, providerId: string, modelId: string): ResolvedToolLLM {
  const registryKey = modelId.includes(':') ? modelId : `${providerId}:${modelId}`;
  const parsed = splitModelRegistryKey(registryKey);
  if (parsed.providerId !== providerId) {
    throw new Error(`Tool LLM model '${modelId}' conflicts with provider '${providerId}'.`);
  }
  return {
    provider: deps.providerRegistry.getForModel(registryKey, providerId),
    modelId: parsed.resolvedModelId,
    registryKey,
  };
}

/**
 * Resolve the LLM provider and model to use for tool-internal operations.
 *
 * Resolution order:
 *   1. If tools.llmProvider + tools.llmModel are set in config, use that route.
 *   2. Otherwise use the currently selected provider/model.
 *
 * Returns null only when tools.llmEnabled is false.
 */
export function resolveToolLLM(deps: ToolLLMDeps): ResolvedToolLLM | null {
  try {
    const enabled = deps.configManager.get('tools.llmEnabled');
    if (!enabled) return null;

    const cfgProvider = readOptionalString(deps.configManager.get('tools.llmProvider'));
    const cfgModel = readOptionalString(deps.configManager.get('tools.llmModel'));

    if (cfgProvider || cfgModel) {
      if (!cfgProvider || !cfgModel) {
        throw new Error('Tool LLM routing requires both tools.llmProvider and tools.llmModel.');
      }
      return resolveConfiguredToolRoute(deps, cfgProvider, cfgModel);
    }

    // Main route: use the unambiguous current registry key, then send the
    // provider-local model id to the provider implementation.
    const currentDef = deps.providerRegistry.getCurrentModel();
    const provider = deps.providerRegistry.getForModel(currentDef.registryKey, currentDef.provider);
    return { provider, modelId: currentDef.id, registryKey: currentDef.registryKey };
  } catch (err) {
    logger.error('resolveToolLLM: failed to resolve provider/model', { error: summarizeError(err) });
    throw err;
  }
}

function resolveToolLLMOverride(deps: ToolLLMDeps, base: ResolvedToolLLM, modelOverride: string): ResolvedToolLLM {
  const trimmed = modelOverride.trim();
  if (!trimmed) return base;
  const models = deps.providerRegistry.listModels();
  if (models.length === 0) {
    if (trimmed.includes(':')) {
      const parsed = splitModelRegistryKey(trimmed);
      return {
        provider: deps.providerRegistry.getForModel(trimmed, parsed.providerId),
        modelId: parsed.resolvedModelId,
        registryKey: trimmed,
      };
    }
    return {
      provider: base.provider,
      modelId: trimmed,
      registryKey: `${base.provider.name}:${trimmed}`,
    };
  }
  const registryKey = resolveModelReference(trimmed, models, { contextProviderId: base.provider.name });
  const parsed = splitModelRegistryKey(registryKey);
  return {
    provider: deps.providerRegistry.getForModel(registryKey, parsed.providerId),
    modelId: parsed.resolvedModelId,
    registryKey,
  };
}

/** Chat options for tool-internal LLM calls. */
export interface ToolLLMChatOptions {
  /** Revalidate construction-owned inputs before each provider dispatch/retry. */
  beforeAttempt?: (() => void | Promise<void>) | undefined;
  maxTokens?: number | undefined;
  systemPrompt?: string | undefined;
  signal?: AbortSignal | undefined;
  /** Optional model override (`provider:model` registry key or bare model ID). */
  model?: string | undefined;
}

/**
 * ToolLLM, lightweight LLM interface for internal tool operations.
 *
 * Usage:
 *   const result = await toolLLM.chat('Generate a commit message for: ...');
 *
 * Returns provider text. Throws when disabled, unresolved, or when the provider
 * request fails.
 */
export class ToolLLM {
  constructor(private readonly deps: ToolLLMDeps) {}

  /**
   * Send a single-turn prompt to the tool LLM.
   *
   * @param prompt   The user prompt to send.
   * @param options  Optional maxTokens, systemPrompt and cancellation signal.
   * @returns        The assistant's text response.
   */
  async chat(prompt: string, options: ToolLLMChatOptions = {}): Promise<string> {
    try {
      options.signal?.throwIfAborted();
      const baseResolved = resolveToolLLM(this.deps);
      if (!baseResolved) {
        throw new ToolLLMUnavailableError('Tool LLM is disabled.');
      }
      const resolved = typeof options.model === 'string' && options.model.trim().length > 0
        ? resolveToolLLMOverride(this.deps, baseResolved, options.model)
        : baseResolved;

      // A provider failure fails over like a turn: the model's other sign-ins
      // (inside the provider's request), then provider.fallbackModels; the
      // first request is the only one when it answers.
      const first: FailoverTarget = {
        model: { registryKey: resolved.registryKey, provider: resolved.provider.name, displayName: resolved.modelId },
        modelId: resolved.modelId,
        provider: resolved.provider,
      };
      const { response, provider, modelId } = await callWithFailover(
        { registry: this.deps.providerRegistry, first, purpose: 'Tool LLM', signal: options.signal },
        async (target) => ({
          response: await target.provider.chat({
            model: target.modelId,
            messages: [{ role: 'user', content: prompt }],
            ...(options.maxTokens === undefined ? {} : { maxTokens: options.maxTokens }),
            systemPrompt: options.systemPrompt,
            ...(options.signal === undefined ? {} : { signal: options.signal }),
            ...(options.beforeAttempt === undefined ? {} : { beforeAttempt: options.beforeAttempt }),
          }),
          provider: target.provider,
          modelId: target.modelId,
        }),
      );

      if (this.deps.runtimeBus) {
        // Token actuals for tool-internal spend. The emitter merges the
        // ambient cost-origin scope (tool / hook / MCP server), so the
        // attribution pipeline records this spend under its real cause.
        // Cost is usage x resolved price; unknown pricing stays honestly
        // unpriced (costSource 'unknown', no costUsdCents).
        const usage = {
          inputTokens: response.usage?.inputTokens ?? 0,
          outputTokens: response.usage?.outputTokens ?? 0,
          cacheReadTokens: response.usage?.cacheReadTokens ?? 0,
          cacheWriteTokens: response.usage?.cacheWriteTokens ?? 0,
        };
        const resolvedPricing = this.deps.providerRegistry.resolveModelPricing(modelId, provider.name);
        const costUsdCents = computeUsageCostUsdCents(resolvedPricing, usage, provider.name,
          this.deps.providerRegistry.cacheRatios(provider.name));
        emitLlmResponseReceived(this.deps.runtimeBus, {
          sessionId: this.deps.sessionId?.() ?? '',
          source: 'tool-llm',
          traceId: randomUUID(),
        }, {
          turnId: '',
          provider: provider.name,
          model: modelId,
          contentSummary: '',
          toolCallCount: 0,
          ...usage,
          ...(costUsdCents === null ? {} : { costUsdCents }),
          costSource: usageCostSource(resolvedPricing),
        });
      }

      if (typeof response.content !== 'string') {
        throw new Error('Tool LLM response did not include string content.');
      }
      return response.content;
    } catch (err) {
      logger.error('ToolLLM.chat: request failed', { error: summarizeError(err) });
      throw err;
    }
  }
}
