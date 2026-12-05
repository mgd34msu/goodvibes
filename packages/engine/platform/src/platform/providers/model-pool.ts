import type { AgentModelPoolEntry, AgentModelPoolSettings } from '../config/agent-model-pool-settings.js';
import type { ModelBenchmarks } from './model-benchmarks.js';
import type { ResolvedModelPricing } from './model-pricing.js';
import type { ModelDefinition } from './registry-types.js';

export type ModelPoolPricingResolver = (modelRef: string, providerId?: string) => ResolvedModelPricing;

export interface ModelPoolCostDeps {
  readonly resolveModelPricing?: ModelPoolPricingResolver | undefined;
  readonly models?: readonly ModelDefinition[] | undefined;
}

export interface ModelPoolSummaryDeps {
  readonly getBenchmarks?: ((modelId: string) => ModelBenchmarks | undefined) | undefined;
  readonly getCompositeScore?: ((modelId: string) => number | undefined) | undefined;
  readonly resolveModelPricing?: ModelPoolPricingResolver | undefined;
  readonly models?: readonly ModelDefinition[] | undefined;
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
  readonly maxCostUsdPerMTok?: number | undefined;
  readonly maxOutputCostUsdPerMTok?: number | undefined;
  readonly exceedsCostCap?: boolean | undefined;
  readonly benchmarks?: ModelBenchmarks | undefined;
  readonly compositeScore?: number | undefined;
  readonly pricing?: {
    readonly status: ResolvedModelPricing['status'];
    readonly inputPerMTok?: number | undefined;
    readonly outputPerMTok?: number | undefined;
  } | undefined;
  readonly contextWindow?: number | undefined;
}

export interface ModelPoolCostCheck {
  readonly withinBudget: boolean;
  readonly maxCostUsdPerMTok?: number | undefined;
  readonly inputPerMTok?: number | undefined;
  readonly maxOutputCostUsdPerMTok?: number | undefined;
  readonly outputPerMTok?: number | undefined;
  readonly unknownPricing?: boolean | undefined;
  readonly unknownOutputPricing?: boolean | undefined;
  readonly reason?: string | undefined;
}

export interface ModelPoolCostExclusion {
  readonly registryKey: string;
  readonly inputPerMTok?: number | undefined;
  readonly maxCostUsdPerMTok?: number | undefined;
  readonly outputPerMTok?: number | undefined;
  readonly maxOutputCostUsdPerMTok?: number | undefined;
  readonly unknownPricing?: boolean | undefined;
  readonly unknownOutputPricing?: boolean | undefined;
}

export interface ModelPoolFilterResult {
  readonly models: ModelDefinition[];
  readonly excludedByCostCap: readonly ModelPoolCostExclusion[];
  readonly diagnostic?: string | undefined;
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
  return trimmed.toLowerCase().startsWith(prefix.toLowerCase()) ? trimmed.slice(prefix.length) : trimmed;
}

function entryMatches(entry: AgentModelPoolEntry, provider: string | undefined, model: string): boolean {
  const entryProvider = entry.provider.trim().toLowerCase();
  const entryModel = normalizeModelId(entry.provider, entry.model).toLowerCase();
  const explicitProvider = provider?.trim() ?? '';
  const reqModelLower = model.trim().toLowerCase();

  if (explicitProvider) {
    const reqProvider = explicitProvider.toLowerCase();
    if (reqProvider !== entryProvider) return false;
    const providerPrefix = `${reqProvider}:`;
    const reqModel = reqModelLower.startsWith(providerPrefix)
      ? reqModelLower.slice(providerPrefix.length).trim()
      : reqModelLower;
    return entryModel === reqModel || `${entryProvider}:${entryModel}` === reqModelLower;
  }

  // Provider omitted: accept exact `provider:model` qualification OR exact bare model ID
  // (including colon-bearing IDs like `llama3.2:latest` or `openai/gpt-4o:free`), while
  // rejecting requests explicitly qualified with a different provider (`anthropic:llama3.2:latest`).
  return `${entryProvider}:${entryModel}` === reqModelLower || entryModel === reqModelLower;
}

/** Find the first enabled pool entry matching a provider + model reference (case-insensitive, colon-safe). */
export function findMatchingPoolEntry(
  pool: AgentModelPoolSettings | undefined,
  provider: string | undefined,
  model: string,
): AgentModelPoolEntry | undefined {
  if (!pool?.enabled || pool.entries.length === 0) return undefined;
  const reqLower = model.trim().toLowerCase();
  if (!provider?.trim()) {
    const exactQualified = pool.entries.find(
      (entry) => `${entry.provider.trim().toLowerCase()}:${normalizeModelId(entry.provider, entry.model).toLowerCase()}` === reqLower,
    );
    if (exactQualified) return exactQualified;
  }
  return pool.entries.find((entry) => entryMatches(entry, provider, model));
}

/** Resolve the effective per-1M-input-token cost cap for a pool entry (tighter of pool-level and entry-level caps). */
export function resolveEffectiveMaxCostUsdPerMTok(
  pool: AgentModelPoolSettings,
  entry: AgentModelPoolEntry,
): number | undefined {
  const poolCap = pool.maxCostUsdPerMTok;
  const entryCap = entry.maxCostUsdPerMTok;
  if (poolCap !== undefined && entryCap !== undefined) return Math.min(poolCap, entryCap);
  return entryCap ?? poolCap;
}

/** Resolve the effective per-1M-output-token cost cap for a pool entry (tighter of pool-level and entry-level caps). */
export function resolveEffectiveMaxOutputCostUsdPerMTok(
  pool: AgentModelPoolSettings,
  entry: AgentModelPoolEntry,
): number | undefined {
  const poolCap = pool.maxOutputCostUsdPerMTok;
  const entryCap = entry.maxOutputCostUsdPerMTok;
  if (poolCap !== undefined && entryCap !== undefined) return Math.min(poolCap, entryCap);
  return entryCap ?? poolCap;
}

interface ResolvedCandidateCost {
  readonly inputPerMTok?: number | undefined;
  readonly outputPerMTok?: number | undefined;
  readonly unknownPricing: boolean;
  readonly unknownOutputPricing: boolean;
}

function resolveCandidateCost(
  resolvedPricing: ResolvedModelPricing | undefined,
  modelDef: ModelDefinition | undefined,
): ResolvedCandidateCost {
  if (resolvedPricing?.status === 'priced') {
    const inputPerMTok = Number.isFinite(resolvedPricing.rates.inputPerMTok)
      ? resolvedPricing.rates.inputPerMTok
      : undefined;
    const outputPerMTok = Number.isFinite(resolvedPricing.rates.outputPerMTok)
      ? resolvedPricing.rates.outputPerMTok
      : undefined;
    return {
      ...(inputPerMTok !== undefined ? { inputPerMTok } : {}),
      ...(outputPerMTok !== undefined ? { outputPerMTok } : {}),
      unknownPricing: inputPerMTok === undefined,
      unknownOutputPricing: outputPerMTok === undefined,
    };
  }
  if (resolvedPricing?.status === 'subscription') {
    return { inputPerMTok: 0, outputPerMTok: 0, unknownPricing: false, unknownOutputPricing: false };
  }
  if (modelDef?.local === true || modelDef?.tier === 'free' || modelDef?.tier === 'subscription') {
    return { inputPerMTok: 0, outputPerMTok: 0, unknownPricing: false, unknownOutputPricing: false };
  }
  if (modelDef?.pricing && Number.isFinite(modelDef.pricing.input)) {
    const outputPerMTok = Number.isFinite(modelDef.pricing.output)
      ? modelDef.pricing.output
      : undefined;
    return {
      inputPerMTok: modelDef.pricing.input,
      ...(outputPerMTok !== undefined ? { outputPerMTok } : {}),
      unknownPricing: false,
      unknownOutputPricing: outputPerMTok === undefined,
    };
  }
  return { unknownPricing: true, unknownOutputPricing: true };
}

/** Check whether a pool entry's priced input and output costs satisfy its effective cost caps. */
export function checkModelPoolCostCap(
  pool: AgentModelPoolSettings,
  entry: AgentModelPoolEntry,
  resolvedPricing?: ResolvedModelPricing | undefined,
  modelDef?: ModelDefinition | undefined,
): ModelPoolCostCheck {
  const inputCap = resolveEffectiveMaxCostUsdPerMTok(pool, entry);
  const outputCap = resolveEffectiveMaxOutputCostUsdPerMTok(pool, entry);
  if (inputCap === undefined && outputCap === undefined) return { withinBudget: true };
  const modelId = normalizeModelId(entry.provider, entry.model);
  const registryKey = `${entry.provider}:${modelId}`;
  const { inputPerMTok, outputPerMTok, unknownPricing, unknownOutputPricing } = resolveCandidateCost(resolvedPricing, modelDef);

  if (inputCap !== undefined) {
    if (unknownPricing || inputPerMTok === undefined) {
      return {
        withinBudget: false,
        maxCostUsdPerMTok: inputCap,
        ...(outputCap !== undefined ? { maxOutputCostUsdPerMTok: outputCap } : {}),
        unknownPricing: true,
        reason: `Model "${registryKey}" has unknown pricing and cannot be verified against agents.modelPool maxCostUsdPerMTok cap of $${inputCap.toFixed(2)}/1M tokens. Configure pricing in pricing.modelPrices or raise/remove maxCostUsdPerMTok.`,
      };
    }
    if (inputPerMTok > inputCap) {
      return {
        withinBudget: false,
        maxCostUsdPerMTok: inputCap,
        inputPerMTok,
        ...(outputCap !== undefined ? { maxOutputCostUsdPerMTok: outputCap } : {}),
        ...(outputPerMTok !== undefined ? { outputPerMTok } : {}),
        reason: `Model "${registryKey}" costs $${inputPerMTok.toFixed(2)}/1M input tokens, exceeding agents.modelPool maxCostUsdPerMTok cap of $${inputCap.toFixed(2)}/1M tokens.`,
      };
    }
  }

  if (outputCap !== undefined) {
    if (unknownOutputPricing || outputPerMTok === undefined) {
      return {
        withinBudget: false,
        ...(inputCap !== undefined ? { maxCostUsdPerMTok: inputCap } : {}),
        ...(inputPerMTok !== undefined ? { inputPerMTok } : {}),
        maxOutputCostUsdPerMTok: outputCap,
        ...(unknownPricing ? { unknownPricing: true } : {}),
        unknownOutputPricing: true,
        reason: `Model "${registryKey}" has unknown output pricing and cannot be verified against agents.modelPool maxOutputCostUsdPerMTok cap of $${outputCap.toFixed(2)}/1M tokens. Configure pricing in pricing.modelPrices or raise/remove maxOutputCostUsdPerMTok.`,
      };
    }
    if (outputPerMTok > outputCap) {
      return {
        withinBudget: false,
        ...(inputCap !== undefined ? { maxCostUsdPerMTok: inputCap } : {}),
        ...(inputPerMTok !== undefined ? { inputPerMTok } : {}),
        maxOutputCostUsdPerMTok: outputCap,
        outputPerMTok,
        reason: `Model "${registryKey}" costs $${outputPerMTok.toFixed(2)}/1M output tokens, exceeding agents.modelPool maxOutputCostUsdPerMTok cap of $${outputCap.toFixed(2)}/1M tokens.`,
      };
    }
  }

  return {
    withinBudget: true,
    ...(inputCap !== undefined ? { maxCostUsdPerMTok: inputCap } : {}),
    ...(inputPerMTok !== undefined ? { inputPerMTok } : {}),
    ...(outputCap !== undefined ? { maxOutputCostUsdPerMTok: outputCap } : {}),
    ...(outputPerMTok !== undefined ? { outputPerMTok } : {}),
  };
}

function findMatchingModelDef(
  entry: AgentModelPoolEntry,
  models: readonly ModelDefinition[] | undefined,
): ModelDefinition | undefined {
  if (!models) return undefined;
  return models.find((m) => entryMatches(entry, m.provider, m.id));
}

function isInputExclusion(item: ModelPoolCostExclusion): boolean {
  return item.maxCostUsdPerMTok !== undefined
    && (item.inputPerMTok === undefined || item.inputPerMTok > item.maxCostUsdPerMTok);
}

function isOutputExclusion(item: ModelPoolCostExclusion): boolean {
  return item.maxOutputCostUsdPerMTok !== undefined
    && (item.unknownOutputPricing || item.outputPerMTok === undefined || item.outputPerMTok > item.maxOutputCostUsdPerMTok);
}

function formatExclusionItem(item: ModelPoolCostExclusion): string {
  const inputExceeded = isInputExclusion(item);
  const outputExceeded = isOutputExclusion(item);

  if (inputExceeded && item.maxCostUsdPerMTok !== undefined) {
    return item.inputPerMTok === undefined
      ? `${item.registryKey} (unknown pricing; configure pricing.modelPrices or remove/raise maxCostUsdPerMTok cap of $${item.maxCostUsdPerMTok.toFixed(2)}/1M tok)`
      : `${item.registryKey} ($${item.inputPerMTok.toFixed(2)} > $${item.maxCostUsdPerMTok.toFixed(2)}/1M tok)`;
  }
  if (outputExceeded && item.maxOutputCostUsdPerMTok !== undefined) {
    return item.unknownOutputPricing || item.outputPerMTok === undefined
      ? `${item.registryKey} (unknown output pricing; configure pricing.modelPrices or remove/raise maxOutputCostUsdPerMTok cap of $${item.maxOutputCostUsdPerMTok.toFixed(2)}/1M tok)`
      : `${item.registryKey} (output $${item.outputPerMTok.toFixed(2)} > $${item.maxOutputCostUsdPerMTok.toFixed(2)}/1M tok)`;
  }
  return `${item.registryKey} (exceeds cost cap)`;
}

function formatAllExceededDiagnostic(excluded: readonly ModelPoolCostExclusion[]): string {
  const details = excluded.map(formatExclusionItem).join(', ');
  const hasInput = excluded.some(isInputExclusion);
  const hasOutput = excluded.some(isOutputExclusion);
  const capLabel = hasInput && hasOutput
    ? 'maxCostUsdPerMTok / maxOutputCostUsdPerMTok'
    : hasOutput && !hasInput
      ? 'maxOutputCostUsdPerMTok'
      : 'maxCostUsdPerMTok';
  return `All ${excluded.length} candidate model(s) in agents.modelPool exceed ${capLabel}: ${details}.`;
}

/**
 * Enrich every entry in `agents.modelPool` with live ZeroEval benchmarks,
 * pricing, cost-cap status, and context window facts so an orchestrator can pick intelligently.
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
    const modelDef = findMatchingModelDef(entry, deps.models);
    const pricing: ModelPoolCandidateSummary['pricing'] =
      resolvedPricing && resolvedPricing.status !== 'unknown'
        ? {
            status: resolvedPricing.status,
            ...(resolvedPricing.status === 'priced'
              ? {
                  ...(Number.isFinite(resolvedPricing.rates.inputPerMTok)
                    ? { inputPerMTok: resolvedPricing.rates.inputPerMTok }
                    : {}),
                  ...(Number.isFinite(resolvedPricing.rates.outputPerMTok)
                    ? { outputPerMTok: resolvedPricing.rates.outputPerMTok }
                    : {}),
                }
              : {}),
          }
        : modelDef?.pricing && Number.isFinite(modelDef.pricing.input)
          ? {
              status: 'priced',
              inputPerMTok: modelDef.pricing.input,
              ...(Number.isFinite(modelDef.pricing.output) ? { outputPerMTok: modelDef.pricing.output } : {}),
            }
          : modelDef?.tier === 'subscription'
            ? { status: 'subscription' }
            : resolvedPricing
              ? { status: resolvedPricing.status }
              : undefined;
    const costCheck = checkModelPoolCostCap(pool, entry, resolvedPricing, modelDef);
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
      ...(costCheck.maxCostUsdPerMTok !== undefined ? { maxCostUsdPerMTok: costCheck.maxCostUsdPerMTok } : {}),
      ...(costCheck.maxOutputCostUsdPerMTok !== undefined ? { maxOutputCostUsdPerMTok: costCheck.maxOutputCostUsdPerMTok } : {}),
      ...(!costCheck.withinBudget ? { exceedsCostCap: true } : {}),
      ...(benchmarks ? { benchmarks } : {}),
      ...(compositeScore !== undefined ? { compositeScore } : {}),
      ...(pricing ? { pricing } : {}),
      ...(contextWindow !== undefined ? { contextWindow } : {}),
    };
  });
}

/**
 * Host-side validation of a subagent model + effort choice against the owner's
 * configured `agents.modelPool`, including `maxCostUsdPerMTok` budget caps.
 * Never trusts model-supplied arbitrary targets when the pool is enabled.
 */
export function validateModelPoolSelection(
  pool: AgentModelPoolSettings,
  requested: {
    readonly provider?: string | undefined;
    readonly model?: string | undefined;
    readonly reasoningEffort?: string | undefined;
  },
  deps: ModelPoolCostDeps = {},
): PoolSelectionValidation {
  if (!pool.enabled || pool.entries.length === 0) {
    return {
      allowed: true,
      ...(requested.provider ? { provider: requested.provider } : {}),
      ...(requested.model ? { model: requested.model } : {}),
      ...(requested.reasoningEffort ? { reasoningEffort: requested.reasoningEffort } : {}),
    };
  }

  const checkEntryCost = (entry: AgentModelPoolEntry): ModelPoolCostCheck => {
    const modelId = normalizeModelId(entry.provider, entry.model);
    const registryKey = `${entry.provider}:${modelId}`;
    const resolvedPricing = deps.resolveModelPricing?.(registryKey, entry.provider);
    const modelDef = findMatchingModelDef(entry, deps.models);
    return checkModelPoolCostCap(pool, entry, resolvedPricing, modelDef);
  };

  if (!requested.model) {
    // Default to the first configured pool entry that satisfies maxCostUsdPerMTok.
    const excluded: ModelPoolCostExclusion[] = [];
    let fallback: AgentModelPoolEntry | undefined;
    for (const entry of pool.entries) {
      const costCheck = checkEntryCost(entry);
      if (!costCheck.withinBudget) {
        const modelId = normalizeModelId(entry.provider, entry.model);
        excluded.push({
          registryKey: `${entry.provider}:${modelId}`,
          ...(costCheck.inputPerMTok !== undefined ? { inputPerMTok: costCheck.inputPerMTok } : {}),
          ...(costCheck.maxCostUsdPerMTok !== undefined ? { maxCostUsdPerMTok: costCheck.maxCostUsdPerMTok } : {}),
          ...(costCheck.outputPerMTok !== undefined ? { outputPerMTok: costCheck.outputPerMTok } : {}),
          ...(costCheck.maxOutputCostUsdPerMTok !== undefined ? { maxOutputCostUsdPerMTok: costCheck.maxOutputCostUsdPerMTok } : {}),
          ...(costCheck.unknownPricing ? { unknownPricing: true } : {}),
          ...(costCheck.unknownOutputPricing ? { unknownOutputPricing: true } : {}),
        });
        continue;
      }
      fallback = entry;
      break;
    }
    if (!fallback) {
      return {
        allowed: false,
        reason: formatAllExceededDiagnostic(excluded),
      };
    }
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

  const matched = findMatchingPoolEntry(pool, requested.provider, requested.model);
  if (!matched) {
    const allowedList = pool.entries.map((e) => `${e.provider}:${normalizeModelId(e.provider, e.model)}`).join(', ');
    return {
      allowed: false,
      reason: `Model "${requested.provider ? `${requested.provider}:` : ''}${requested.model}" is not in the owner's configured agents.modelPool. Permitted pool models: ${allowedList}.`,
    };
  }

  const costCheck = checkEntryCost(matched);
  if (!costCheck.withinBudget) {
    return {
      allowed: false,
      reason: costCheck.reason,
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
 * Filter a catalog model list down to models authorized by `agents.modelPool`
 * and within `maxCostUsdPerMTok`, returning diagnostics when candidates are excluded by budget.
 */
export function filterModelsByPoolWithDiagnostics(
  models: readonly ModelDefinition[],
  pool: AgentModelPoolSettings,
  deps: Pick<ModelPoolCostDeps, 'resolveModelPricing'> = {},
): ModelPoolFilterResult {
  if (!pool.enabled || pool.entries.length === 0) {
    return { models: [...models], excludedByCostCap: [] };
  }
  const kept: ModelDefinition[] = [];
  const excludedByCostCap: ModelPoolCostExclusion[] = [];
  for (const model of models) {
    const entry = pool.entries.find((candidate) => entryMatches(candidate, model.provider, model.id));
    if (!entry) continue;
    const resolvedPricing = deps.resolveModelPricing?.(model.registryKey, model.provider);
    const costCheck = checkModelPoolCostCap(pool, entry, resolvedPricing, model);
    if (!costCheck.withinBudget) {
      excludedByCostCap.push({
        registryKey: model.registryKey,
        ...(costCheck.inputPerMTok !== undefined ? { inputPerMTok: costCheck.inputPerMTok } : {}),
        ...(costCheck.maxCostUsdPerMTok !== undefined ? { maxCostUsdPerMTok: costCheck.maxCostUsdPerMTok } : {}),
        ...(costCheck.outputPerMTok !== undefined ? { outputPerMTok: costCheck.outputPerMTok } : {}),
        ...(costCheck.maxOutputCostUsdPerMTok !== undefined ? { maxOutputCostUsdPerMTok: costCheck.maxOutputCostUsdPerMTok } : {}),
        ...(costCheck.unknownPricing ? { unknownPricing: true } : {}),
        ...(costCheck.unknownOutputPricing ? { unknownOutputPricing: true } : {}),
      });
      continue;
    }
    kept.push(model);
  }
  const diagnostic = kept.length === 0 && excludedByCostCap.length > 0
    ? formatAllExceededDiagnostic(excludedByCostCap)
    : undefined;
  return {
    models: kept,
    excludedByCostCap,
    ...(diagnostic ? { diagnostic } : {}),
  };
}

/**
 * Filter a catalog model list down to models authorized by `agents.modelPool`
 * (including `maxCostUsdPerMTok` budget caps).
 */
export function filterModelsByPool(
  models: readonly ModelDefinition[],
  pool: AgentModelPoolSettings,
  deps: Pick<ModelPoolCostDeps, 'resolveModelPricing'> = {},
): ModelDefinition[] {
  return filterModelsByPoolWithDiagnostics(models, pool, deps).models;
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
  const configuredExcludedByCost: ModelPoolCandidateSummary[] = [];
  for (const s of summaries) {
    if (!s.configured) continue;
    if (s.exceedsCostCap) {
      configuredExcludedByCost.push(s);
      continue;
    }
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
    if (s.maxCostUsdPerMTok !== undefined) {
      parts.push(`cap <= $${s.maxCostUsdPerMTok.toFixed(2)}/1M tok`);
    }
    if (s.maxOutputCostUsdPerMTok !== undefined) {
      parts.push(`output cap <= $${s.maxOutputCostUsdPerMTok.toFixed(2)}/1M tok`);
    }
    if (s.allowedEfforts?.length) {
      parts.push(`efforts: ${s.allowedEfforts.join('|')}`);
    } else if (s.defaultEffort) {
      parts.push(`defaultEffort: ${s.defaultEffort}`);
    }
    lines.push(parts.join(' · '));
  }
  if (lines.length === 1 && configuredExcludedByCost.length > 0) {
    const inputExceededFor = (s: ModelPoolCandidateSummary): boolean =>
      s.maxCostUsdPerMTok !== undefined
      && s.pricing?.status !== 'subscription'
      && (!Number.isFinite(s.pricing?.inputPerMTok) || (s.pricing?.inputPerMTok ?? Number.POSITIVE_INFINITY) > s.maxCostUsdPerMTok);
    const outputExceededFor = (s: ModelPoolCandidateSummary): boolean =>
      s.maxOutputCostUsdPerMTok !== undefined
      && s.pricing?.status !== 'subscription'
      && (!Number.isFinite(s.pricing?.outputPerMTok) || (s.pricing?.outputPerMTok ?? Number.POSITIVE_INFINITY) > s.maxOutputCostUsdPerMTok);
    const hasInput = configuredExcludedByCost.some(inputExceededFor);
    const hasOutput = configuredExcludedByCost.some(outputExceededFor);
    const capLabel = hasInput && hasOutput
      ? 'maxCostUsdPerMTok / maxOutputCostUsdPerMTok'
      : hasOutput && !hasInput
        ? 'maxOutputCostUsdPerMTok'
        : 'maxCostUsdPerMTok';
    const details = configuredExcludedByCost
      .map((s) => {
        const inputRate = s.pricing?.inputPerMTok;
        const outputRate = s.pricing?.outputPerMTok;
        if (inputExceededFor(s) && s.maxCostUsdPerMTok !== undefined) {
          return inputRate !== undefined && Number.isFinite(inputRate)
            ? `${s.registryKey} ($${inputRate.toFixed(2)} > $${s.maxCostUsdPerMTok.toFixed(2)}/1M tok)`
            : `${s.registryKey} (unknown pricing; cap $${s.maxCostUsdPerMTok.toFixed(2)}/1M tok)`;
        }
        if (outputExceededFor(s) && s.maxOutputCostUsdPerMTok !== undefined) {
          return outputRate !== undefined && Number.isFinite(outputRate)
            ? `${s.registryKey} (output $${outputRate.toFixed(2)} > $${s.maxOutputCostUsdPerMTok.toFixed(2)}/1M tok)`
            : `${s.registryKey} (unknown output pricing; cap $${s.maxOutputCostUsdPerMTok.toFixed(2)}/1M tok)`;
        }
        return `${s.registryKey} (exceeds cost cap)`;
      })
      .join(', ');
    return `Subagent Model Pool (owner-configured): all ${configuredExcludedByCost.length} configured candidate model(s) exceed ${capLabel}: ${details}.`;
  }
  return lines.length > 1 ? lines.join('\n') : '';
}
