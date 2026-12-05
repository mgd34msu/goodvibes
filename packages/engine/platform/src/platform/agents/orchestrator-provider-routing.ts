import type { ConfigManager } from '../config/manager.js';
import type { ProviderRegistry } from '../providers/registry.js';
import type { LLMProvider } from '../providers/interface.js';
import type { ModelDefinition } from '../providers/registry-types.js';
import type { RequestProfile } from '../providers/capabilities.js';
import type { ProviderOptimizer } from '../providers/optimizer.js';
import type { AgentRecord } from '../tools/agent/index.js';
import type { ActiveModelRef, ResolvedAgentProviderRouting } from './orchestrator-types.js';
import { findModelDefinition, findModelDefinitionForProvider } from '../providers/registry-models.js';
import { CATALOG_PROVIDER_NAME_ALIASES, sameProviderCatalog } from '../providers/provider-aliases.js';
import { resolveModelReference } from '../providers/model-id-resolution.js';
import { readFallbackOrder } from '../providers/failover.js';
import { logger } from '../utils/logger.js';
import { summarizeError } from '../utils/error-display.js';

function normalizeRequestedModelId(requestedModelId: string): string {
  return requestedModelId.trim();
}

function buildOptimizerRequestProfile(record: AgentRecord): RequestProfile {
  return {
    requiresToolCalling: record.tools.length > 0,
    requiresReasoningControls: record.reasoningEffort !== undefined,
  };
}

function resolveChatModelId(
  providerRegistry: Pick<ProviderRegistry, 'listModels'>,
  requestedModelId: string,
  providerOverride?: string,
): string {
  const registry = providerRegistry.listModels();
  const def = providerOverride
    ? findModelDefinitionForProvider(requestedModelId, providerOverride, registry, CATALOG_PROVIDER_NAME_ALIASES)
    : findModelDefinition(requestedModelId, registry);
  if (def) return def.id;
  throw new Error(`Model '${requestedModelId}' is not in registry.`);
}

function resolveOptimizedProviderRoute(
  providerRegistry: Pick<ProviderRegistry, 'getForModel' | 'listModels'>,
  record: AgentRecord,
  optimizer: ProviderOptimizer | undefined,
): { provider: LLMProvider; modelId: string; requestedModelId: string } | null {
  if (!optimizer?.enabled || optimizer.mode === 'manual') return null;
  if (record.model || record.provider) return null;
  if (record.routing?.providerSelection === 'concrete' || record.routing?.providerSelection === 'synthetic') {
    return null;
  }

  const decision = optimizer.selectRoute(buildOptimizerRequestProfile(record));
  if (!decision?.explanation.accepted) return null;

  try {
    return {
      provider: providerRegistry.getForModel(decision.modelId, decision.providerId),
      modelId: resolveChatModelId(providerRegistry, decision.modelId, decision.providerId),
      requestedModelId: `${decision.providerId}:${decision.modelId}`,
    };
  } catch (error) {
    logger.warn('[AgentOrchestrator] provider optimizer selected an unresolved route; using default model routing', {
      agentId: record.id,
      providerId: decision.providerId,
      modelId: decision.modelId,
      error: summarizeError(error),
    });
    return null;
  }
}

export function resolveAgentProviderRouting(
  record: AgentRecord,
  currentModel: ActiveModelRef,
  modelRegistry: readonly ModelDefinition[],
): ResolvedAgentProviderRouting {
  // A bare model override resolves via the shared resolver, the
  // record's own `provider` field (when present) is passed as context so
  // "model X on provider Y" qualifies immediately instead of demanding the
  // user already know the provider:model registryKey format.
  const resolvedModelOverride = record.model
    ? resolveModelReference(record.model, modelRegistry, { contextProviderId: record.provider })
    : undefined;
  const requestedModelId = normalizeRequestedModelId(resolvedModelOverride ?? currentModel.registryKey);
  const providerFromRegistryKey = resolvedModelOverride?.slice(0, resolvedModelOverride.indexOf(':'));
  if (record.provider && !record.model) {
    throw new Error('Agent provider routing requires a provider-qualified model when provider is supplied.');
  }
  if (record.provider && providerFromRegistryKey && !sameProviderCatalog(providerFromRegistryKey, record.provider)) {
    throw new Error(`Agent model override '${record.model}' conflicts with provider '${record.provider}'.`);
  }
  const fallbackModels = (record.routing?.fallbackModels ?? record.fallbackModels ?? [])
    .filter((model): model is string => typeof model === 'string' && model.trim().length > 0)
    .map((model) => resolveModelReference(model.trim(), modelRegistry));
  const providerSelection =
    record.routing?.providerSelection ??
    (record.provider === 'synthetic' ? 'synthetic' : record.provider ? 'concrete' : 'inherit-current');
  const providerId = record.provider;
  // A catalog-qualified model in the current provider keeps its selected
  // connection (e.g. OpenAI subscription). An explicit connection alias stays explicit.
  const modelProvider = providerFromRegistryKey && !CATALOG_PROVIDER_NAME_ALIASES[providerFromRegistryKey]
    && sameProviderCatalog(providerFromRegistryKey, currentModel.provider)
    ? currentModel.provider : providerFromRegistryKey;
  const effectiveProviderId =
    providerSelection === 'synthetic'
      ? undefined
      : providerSelection === 'concrete'
        ? (providerId ?? modelProvider ?? currentModel.provider)
        : (modelProvider ?? currentModel.provider);
  const providerOverride = effectiveProviderId !== 'synthetic' ? effectiveProviderId : undefined;
  const providerFailurePolicy =
    record.routing?.providerFailurePolicy ?? (fallbackModels.length > 0 ? 'ordered-fallbacks' : 'fail');
  if (providerFailurePolicy === 'ordered-fallbacks' && fallbackModels.length === 0) {
    throw new Error('Agent ordered fallback routing requires at least one provider-qualified fallback model.');
  }
  if (providerFailurePolicy === 'fail' && fallbackModels.length > 0) {
    throw new Error(
      'Agent fail routing cannot include fallback models; use ordered-fallbacks to enable model failover.',
    );
  }
  return {
    requestedModelId,
    providerSelection,
    providerFailurePolicy,
    providerId,
    providerOverride,
    fallbackModels,
  };
}

export function resolveProviderForAgentRecord(
  providerRegistry: Pick<ProviderRegistry, 'getCurrentModel' | 'getForModel' | 'listModels'>,
  record: AgentRecord,
  currentModel: ActiveModelRef,
  providerOptimizer: ProviderOptimizer | undefined,
): { provider: LLMProvider; modelId: string; requestedModelId: string } {
  const optimizedRoute = resolveOptimizedProviderRoute(providerRegistry, record, providerOptimizer);
  if (optimizedRoute) return optimizedRoute;

  const routing = resolveAgentProviderRouting(record, currentModel, providerRegistry.listModels());
  const scopedModelId = normalizeRequestedModelId(routing.requestedModelId);

  try {
    return {
      provider: providerRegistry.getForModel(scopedModelId, routing.providerOverride),
      modelId: resolveChatModelId(providerRegistry, scopedModelId, routing.providerOverride),
      requestedModelId: scopedModelId,
    };
  } catch (err) {
    throw new Error(`Cannot resolve provider for model '${scopedModelId}': ${summarizeError(err)}`);
  }
}

export function resolveAgentFallbackOrder(
  providerRegistry: Pick<ProviderRegistry, 'listModels'>,
  record: AgentRecord,
  currentModel: ActiveModelRef,
  configManager: ConfigManager | undefined,
): readonly string[] {
  const routing = resolveAgentProviderRouting(record, currentModel, providerRegistry.listModels());
  if (routing.providerFailurePolicy === 'ordered-fallbacks') return routing.fallbackModels;
  // `fail` set on purpose stops at the first provider failure; left unset, the person's order applies.
  if (record.routing?.providerFailurePolicy === 'fail') return [];
  return readFallbackOrder(configManager?.get('provider.fallbackModels'));
}
