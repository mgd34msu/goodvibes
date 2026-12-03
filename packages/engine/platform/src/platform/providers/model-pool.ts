import type { AgentModelPoolEntry, AgentModelPoolSettings } from '../config/agent-model-pool-settings.js';
import type { ModelBenchmarks } from './model-benchmarks.js';
import type { ResolvedModelPricing } from './model-pricing.js';
import type { ModelDefinition } from './registry-types.js';

export interface ModelPoolSummaryDeps {
  readonly getBenchmarks?: ((modelId: string) => ModelBenchmarks | undefined) | undefined;
  readonly getCompositeScore?: ((modelId: string) => number | undefined) | undefined;
  readonly resolveModelPricing?: ((modelRef: string, providerId?: string) => ResolvedModelPricing) | undefined;
  readonly getContextWindow?: ((provider: string, model: string) => number | undefined) | undefined;
  readonly isProviderConfigured?: ((provider: string) => boolean) | undefined;
}

export interface ModelPoolCandidateSummary {
  readonly registryKey: string;
  readonly provider: string;
  readonly model: string;
  readonly configured: boolean;
  readonly allowedEfforts?: readonly string[] | undefined;
  readonly defaultEffort?: string | undefined;
  readonly role?: string | undefined;
  readonly benchmarks?: ModelBenchmarks | undefined;
  readonly compositeScore?: number | undefined;
  readonly pricing?: {
    readonly status: ResolvedModelPricing['status'];
    readonly inputPerMTok?: number | undefined;
    readonly outputPerMTok?: number | undefined;
  } | undefined;
  readonly contextWindow?: number | undefined;
}

export interface PoolSelectionValidation {
  readonly allowed: boolean;
  readonly provider?: string | undefined;
  readonly model?: string | undefined;
  readonly reasoningEffort?: string | undefined;
  readonly entry?: AgentModelPoolEntry | undefined;
  readonly reason?: string | undefined;
}

function normalizeModelId(provider: string, model: string): string {
  const trimmed = model.trim();
  const prefix = `${provider.trim()}:`;
  return trimmed.startsWith(prefix) ? trimmed.slice(prefix.length) : trimmed;
}

function entryMatches(entry: AgentModelPoolEntry, provider: string | undefined, model: string): boolean {
  const entryProvider = entry.provider.trim().toLowerCase();
  const entryModel = normalizeModelId(entry.provider, entry.model).toLowerCase();
  const reqModelTrimmed = model.trim();
  const colonIdx = reqModelTrimmed.indexOf(':');
  const reqProvider = (provider ?? (colonIdx > 0 ? reqModelTrimmed.slice(0, colonIdx) : '')).trim().toLowerCase();
  const reqModel = (colonIdx > 0 ? reqModelTrimmed.slice(colonIdx + 1) : reqModelTrimmed).trim().toLowerCase();

  if (reqProvider && reqProvider !== entryProvider) return false;
  return entryModel === reqModel || `${entryProvider}:${entryModel}` === reqModelTrimmed.toLowerCase();
}

/**
 * Enrich every entry in `agents.modelPool` with live ZeroEval benchmarks,
 * pricing, and context window facts so an orchestrator can pick intelligently.
 */
export function summarizeModelPool(
  pool: AgentModelPoolSettings,
  deps: ModelPoolSummaryDeps = {},
): readonly ModelPoolCandidateSummary[] {
  if (!pool.enabled || pool.entries.length === 0) return [];
  return pool.entries.map((entry) => {
    const modelId = normalizeModelId(entry.provider, entry.model);
    const registryKey = `${entry.provider}:${modelId}`;
    const benchmarks = deps.getBenchmarks?.(modelId) ?? deps.getBenchmarks?.(registryKey);
    const compositeScore = deps.getCompositeScore?.(modelId) ?? deps.getCompositeScore?.(registryKey);
    const resolvedPricing = deps.resolveModelPricing?.(registryKey, entry.provider);
    const pricing = resolvedPricing
      ? {
          status: resolvedPricing.status,
          ...(resolvedPricing.status === 'priced'
            ? {
                inputPerMTok: resolvedPricing.rates.inputPerMTok,
                outputPerMTok: resolvedPricing.rates.outputPerMTok,
              }
            : {}),
        }
      : undefined;
    const contextWindow = deps.getContextWindow?.(entry.provider, modelId);
    const configured = deps.isProviderConfigured ? deps.isProviderConfigured(entry.provider) : true;
    return {
      registryKey,
      provider: entry.provider,
      model: modelId,
      configured,
      ...(entry.allowedEfforts ? { allowedEfforts: entry.allowedEfforts } : {}),
      ...(entry.defaultEffort ? { defaultEffort: entry.defaultEffort } : {}),
      ...(entry.role ? { role: entry.role } : {}),
      ...(benchmarks ? { benchmarks } : {}),
      ...(compositeScore !== undefined ? { compositeScore } : {}),
      ...(pricing ? { pricing } : {}),
      ...(contextWindow !== undefined ? { contextWindow } : {}),
    };
  });
}

/**
 * Host-side validation of a subagent model + effort choice against the owner's
 * configured `agents.modelPool`. Never trusts model-supplied arbitrary targets
 * when the pool is enabled.
 */
export function validateModelPoolSelection(
  pool: AgentModelPoolSettings,
  requested: {
    readonly provider?: string | undefined;
    readonly model?: string | undefined;
    readonly reasoningEffort?: string | undefined;
  },
): PoolSelectionValidation {
  if (!pool.enabled || pool.entries.length === 0) {
    return {
      allowed: true,
      ...(requested.provider ? { provider: requested.provider } : {}),
      ...(requested.model ? { model: requested.model } : {}),
      ...(requested.reasoningEffort ? { reasoningEffort: requested.reasoningEffort } : {}),
    };
  }

  if (!requested.model) {
    // Default to the first configured pool entry when none was specified.
    const fallback = pool.entries[0]!;
    const effort = requested.reasoningEffort ?? fallback.defaultEffort;
    if (effort && fallback.allowedEfforts && fallback.allowedEfforts.length > 0 && !fallback.allowedEfforts.includes(effort)) {
      return {
        allowed: false,
        reason: `Reasoning effort "${effort}" is not permitted for pool model "${fallback.provider}:${fallback.model}" (allowed: ${fallback.allowedEfforts.join(', ')}).`,
      };
    }
    return {
      allowed: true,
      provider: fallback.provider,
      model: normalizeModelId(fallback.provider, fallback.model),
      ...(effort ? { reasoningEffort: effort } : {}),
      entry: fallback,
    };
  }

  const matched = pool.entries.find((entry) => entryMatches(entry, requested.provider, requested.model!));
  if (!matched) {
    const allowedList = pool.entries.map((e) => `${e.provider}:${normalizeModelId(e.provider, e.model)}`).join(', ');
    return {
      allowed: false,
      reason: `Model "${requested.provider ? `${requested.provider}:` : ''}${requested.model}" is not in the owner's configured agents.modelPool. Permitted pool models: ${allowedList}.`,
    };
  }

  const effort = requested.reasoningEffort ?? matched.defaultEffort;
  if (effort && matched.allowedEfforts && matched.allowedEfforts.length > 0 && !matched.allowedEfforts.includes(effort)) {
    return {
      allowed: false,
      reason: `Reasoning effort "${effort}" is not permitted for pool model "${matched.provider}:${matched.model}" (allowed: ${matched.allowedEfforts.join(', ')}).`,
    };
  }

  return {
    allowed: true,
    provider: matched.provider,
    model: normalizeModelId(matched.provider, matched.model),
    ...(effort ? { reasoningEffort: effort } : {}),
    entry: matched,
  };
}

/**
 * Filter a catalog model list down to models authorized by `agents.modelPool`.
 */
export function filterModelsByPool(
  models: readonly ModelDefinition[],
  pool: AgentModelPoolSettings,
): ModelDefinition[] {
  if (!pool.enabled || pool.entries.length === 0) return [...models];
  return models.filter((model) =>
    pool.entries.some((entry) => entryMatches(entry, model.provider, model.id)),
  );
}

/**
 * Format a compact benchmark + pricing + effort summary table for the orchestrator
 * so it can select appropriate subagent models and efforts by task complexity.
 */
export function formatModelPoolPromptBlock(summaries: readonly ModelPoolCandidateSummary[]): string {
  if (summaries.length === 0) return '';
  const lines = [
    'Subagent Model Pool (owner-configured): choose model + reasoningEffort to match task complexity and cost:',
  ];
  for (const s of summaries) {
    if (!s.configured) continue;
    const parts: string[] = [`- ${s.registryKey}`];
    if (s.role) parts.push(`[${s.role}]`);
    if (s.benchmarks) {
      const scores: string[] = [];
      if (s.benchmarks.swe !== undefined) scores.push(`SWE=${Math.round(s.benchmarks.swe * 100)}%`);
      if (s.benchmarks.terminal !== undefined) scores.push(`Term=${Math.round(s.benchmarks.terminal * 100)}%`);
      if (s.benchmarks.gpqa !== undefined) scores.push(`GPQA=${Math.round(s.benchmarks.gpqa * 100)}%`);
      if (s.benchmarks.aime !== undefined) scores.push(`AIME=${Math.round(s.benchmarks.aime * 100)}%`);
      if (s.benchmarks.tool !== undefined) scores.push(`Tool=${Math.round(s.benchmarks.tool * 100)}%`);
      if (s.benchmarks.mcp !== undefined) scores.push(`MCP=${Math.round(s.benchmarks.mcp * 100)}%`);
      if (scores.length > 0) parts.push(`ZeroEval(${scores.join(', ')})`);
    }
    if (s.pricing?.status === 'priced' && s.pricing.inputPerMTok !== undefined && s.pricing.outputPerMTok !== undefined) {
      parts.push(`$${s.pricing.inputPerMTok.toFixed(2)}/$${s.pricing.outputPerMTok.toFixed(2)} per 1M tok`);
    } else if (s.pricing?.status === 'subscription') {
      parts.push('subscription');
    }
    if (s.allowedEfforts?.length) {
      parts.push(`efforts: ${s.allowedEfforts.join('|')}`);
    } else if (s.defaultEffort) {
      parts.push(`defaultEffort: ${s.defaultEffort}`);
    }
    lines.push(parts.join(' · '));
  }
  return lines.length > 1 ? lines.join('\n') : '';
}
