import type { ModelDefinition, ProviderRegistry } from './registry.js';
import type { ModelLimitsService } from './model-limits.js';
import type { MinimalModelDefinition, SyntheticModelInfo } from './model-catalog-synthetic.js';
import { logger } from '../utils/logger.js';
import { knownFallbackContextWindow } from './context-window-fallback.js';
import { type ModelsDevReasoningOption, parseReasoningOptions } from './reasoning-effort.js';
import type { ModelCapabilityFacts, ModelCapabilityFactsSource } from './capabilities.js';
import { documentedReasoningEffortSpec, resolveReasoningEffortSpec } from './reasoning-effort-families.js';
import { ModelIdentityResolver } from '../routing/model-identity.js';
import type { ModelTierStore } from '../routing/model-tiers.js';

export interface CatalogProvider {
  id: string;
  name: string;
  envVars: string[];
  baseUrl: string;
  requiresKey?: boolean | undefined;
}

/** Catalog rates, USD per 1M tokens. Cache rates present only when the feed carried them. */
export interface CatalogModelPricing {
  input: number;
  output: number;
  cacheRead?: number | undefined;
  cacheWrite?: number | undefined;
}

export interface CatalogModel {
  id: string;
  /** Published identity of the underlying model; prices and limits remain provider-specific. */
  canonicalModelId?: string | undefined;
  /** Published purpose. The upstream repository treats omitted type as chat. */
  modelType?: string | undefined;
  toolCalling?: boolean | undefined;
  outputModalities?: readonly string[] | undefined;
  name: string;
  family?: string | undefined;
  /** The catalog's published release date (YYYY-MM-DD, or YYYY-MM), absent when it gives none. */
  releaseDate?: string | undefined;
  provider: string;
  providerId: string;
  providerEnvVars: string[];
  /** Null when the catalog carried no cost for this model, honestly unpriced, never $0. */
  pricing: CatalogModelPricing | null;
  tier: 'free' | 'paid' | 'subscription';
  contextWindow?: number | undefined;
  maxOutputTokens?: number | undefined;
  reasoning?: boolean | undefined;
  /**
   * The feed's per-model `reasoning_options`, carried verbatim. Absent means
   * the catalog said nothing (fall through to the curated family table); an
   * empty array means the catalog said this model has no configurable levels.
   */
  reasoningOptions?: ModelsDevReasoningOption[] | undefined;
  /**
   * The feed's per-model `modalities.input` list, carried verbatim, e.g.
   * `['text', 'image', 'pdf']`. This is the catalog's own answer to "does this
   * model accept images", which is what `multimodal` should be read from.
   * Absent means the entry carried no modality block at all.
   */
  inputModalities?: readonly string[] | undefined;
  /**
   * Normalized benchmark rank score in [0, 1] computed programmatically from the
   * model's `models.dev` benchmark entries across the snapshot. Absent when the
   * catalog carries no comparable numeric benchmarks for this model.
   */
  benchmarkScore?: number | undefined;
}

export interface PricingCatalog {
  fetchedAt: number;
  models: CatalogModel[];
}

/** Identity indexes are rebuilt only when the catalog snapshot changes. */
const catalogIdentities = new WeakMap<readonly CatalogModel[], ModelIdentityResolver>();

function identityFor(models: readonly CatalogModel[]): ModelIdentityResolver {
  let resolver = catalogIdentities.get(models);
  if (!resolver) {
    const candidates = models.map((model) => ({ key: model.id, id: model.id, name: model.name, provider: model.providerId, canonicalModelId: model.canonicalModelId }));
    resolver = new ModelIdentityResolver({ candidates: () => candidates });
    catalogIdentities.set(models, resolver);
  }
  return resolver;
}

/**
 * Legacy string-keyed catalog price lookup. An id with no exact entry is
 * matched through published canonical identities; an unresolved identity remains unpriced. Returns null when the model is
 * absent from the catalog or its entry carries no cost, absent must never
 * look free; a metered provider's listed zero is unpriced too. Prefer ProviderRegistry.resolveModelPricing (model-pricing.ts),
 * which resolves per (provider, model) with manual/provider/catalog
 * precedence and an explicit source.
 */
export function getCostFromPricingCatalog(
  modelId: string,
  catalog: Pick<PricingCatalog, 'models'>,
  modelLimitsService?: Pick<ModelLimitsService, 'getPricingForModel'>,
  opts: { debug?: boolean } = {},
): CatalogModelPricing | null {
  const exact = catalog.models.find((model) => model.id === modelId);
  if (exact) {
    return exact.pricing ? { ...exact.pricing } : null;
  }
  const same = catalog.models.length > 0 ? identityFor(catalog.models).lookup({ id: modelId }, 'providers.model-catalog.cost-identity') : null;
  const match = same === null ? undefined : catalog.models.find((model) => model.id === same);
  if (match) {
    return match.pricing ? { ...match.pricing } : null;
  }
  if (catalog.models.length === 0) {
    const slashIdx = modelId.indexOf('/');
    const provider = slashIdx !== -1 ? modelId.slice(0, slashIdx) : '';
    const orPricing = modelLimitsService?.getPricingForModel(modelId, provider) ?? null;
    if (orPricing) {
      return { input: orPricing.prompt * 1_000_000, output: orPricing.completion * 1_000_000 };
    }
  }
  if (opts.debug) {
    logger.debug('[cost-tracker] model not in catalog', { modelId });
  }
  return null;
}

export function hasKeyForProvider(provider: CatalogProvider): boolean {
  if (provider.requiresKey === false || provider.envVars.length === 0) return true;
  return provider.envVars.some((envVar) => {
    const value = process.env[envVar]!;
    return typeof value === 'string' && value.length > 0;
  });
}

export interface CatalogModelEntry {
  id: string;
  displayName: string;
  provider: string;
  context: number;
  tier: 'free' | 'paid' | 'subscription';
}

export interface CatalogModelChange {
  model: CatalogModel;
  changes: string[];
}

export interface CatalogDiff {
  added: CatalogModel[];
  removed: CatalogModel[];
  changed: CatalogModelChange[];
}

export interface ModelCatalog {
  getModel(modelId: string): CatalogModelEntry | null;
  findLargerContextModels(
    minContext: number,
    tier?: 'free' | 'paid' | 'subscription',
    limit?: number,
  ): CatalogModelEntry[];
}

type ModelCatalogRegistry = Pick<ProviderRegistry, 'listModels' | 'getContextWindowForModel'>;

export class RegistryBackedCatalog implements ModelCatalog {
  private entriesCache: CatalogModelEntry[] | null = null;
  private entriesCacheSource: readonly unknown[] | null = null;

  constructor(private readonly registry: ModelCatalogRegistry) {}

  private getEntries(): CatalogModelEntry[] {
    const models = this.registry.listModels();
    // The registry hands out a new array whenever its models, tiers or learned
    // limits change, so the array itself is the cache key (a count would miss a
    // refresh that swaps models one for one).
    if (this.entriesCache !== null && models === this.entriesCacheSource) {
      return this.entriesCache;
    }
    this.entriesCacheSource = models;
    this.entriesCache = models.map((model): CatalogModelEntry => ({
      id: model.id,
      displayName: model.displayName,
      provider: model.provider,
      context: this.registry.getContextWindowForModel(model),
      tier: (model.tier ?? 'paid') as 'free' | 'paid' | 'subscription',
    }));
    return this.entriesCache;
  }

  getModel(modelId: string): CatalogModelEntry | null {
    return this.getEntries().find((entry) => entry.id === modelId) ?? null;
  }

  findLargerContextModels(
    minContext: number,
    tier?: 'free' | 'paid' | 'subscription',
    limit = 3,
  ): CatalogModelEntry[] {
    return this.getEntries()
      .filter((entry) => entry.context > minContext && (tier === undefined || entry.tier === tier))
      .sort((a, b) => b.context - a.context)
      .slice(0, limit);
  }
}

export function createModelCatalog(registry: ModelCatalogRegistry): ModelCatalog {
  return new RegistryBackedCatalog(registry);
}

/**
 * The registry label for a metered model's capability: its routing.model-tier
 * reading (premium stays premium, standard and economy are labelled
 * standard). A model that has not been read carries no capability label; the
 * old input-price cut-off is gone.
 */
function paidTierLabel(tiers: Pick<ModelTierStore, 'lastReading'> | undefined, registryKey: string): 'premium' | 'standard' | undefined {
  const tier = tiers?.lastReading(registryKey)?.tier;
  if (tier === undefined) return undefined;
  return tier === 'premium' ? 'premium' : 'standard';
}

export function getCatalogModelDefinitionsFrom(models: readonly CatalogModel[], tiers?: Pick<ModelTierStore, 'lastReading'>): MinimalModelDefinition[] {
  return models.filter(model => model.modelType === undefined || model.modelType === 'chat').map((model): MinimalModelDefinition => {
    const isFree = model.tier === 'free';
    // Same principle as `reasoning` below, applied to image input: the
    // catalog's own per-model answer decides. This used to read
    // `isGoogle || isOpenAI`, which called every Anthropic model text-only
    // and every OpenAI embedding model multimodal, vendors ship both kinds.
    // `modalities.input` is populated for every entry in the live feed, so
    // the undefined branch is a malformed-entry fallback rather than a
    // routine path; a fallback that guessed by vendor would reintroduce the
    // bug, so an entry that says nothing is reported as saying nothing.
    const inputModalities = model.inputModalities;
    const isMultimodal = inputModalities !== undefined
      ? inputModalities.some((modality) => modality === 'image' || modality.startsWith('image/'))
      : false;
    // The catalog's own per-model answer decides, rather than the vendor the
    // model happens to come from: OpenAI, Anthropic and Google all ship models
    // with `reasoning: false`, and offering those an effort picker was a lie.
    // A populated `reasoning_options` array also counts as proof, for entries
    // that carry the options but not the boolean.
    const catalogSpec = parseReasoningOptions(model.reasoningOptions);
    // Exact documented controls can precede a stale third-party catalog row.
    // This producer contains catalog facts, never an owner's endpoint override.
    const hasReasoning = documentedReasoningEffortSpec(model.id) !== undefined || model.reasoning === true
      || (catalogSpec !== undefined && catalogSpec.kind !== 'unavailable');
    const reasoningEffort = hasReasoning
      ? resolveReasoningEffortSpec({
        provider: model.providerId, modelId: model.id,
        ...(catalogSpec ? { spec: catalogSpec } : {}),
      })
      : undefined;
    const hasCatalogContextWindow = model.contextWindow != null && model.contextWindow > 0;
    return {
      id: model.id,
      provider: model.providerId,
      registryKey: `${model.providerId}:${model.id}`,
      displayName: model.name,
      description: `${model.name}, sourced from model catalog.`,
      capabilities: {
        toolCalling: model.toolCalling ?? true,
        codeEditing: model.toolCalling ?? true,
        reasoning: hasReasoning,
        multimodal: isMultimodal,
      },
      contextWindow: hasCatalogContextWindow
        ? model.contextWindow!
        : knownFallbackContextWindow(model.provider, model.id),
      ...(!hasCatalogContextWindow ? { contextWindowProvenance: 'fallback' as const } : {}),
      selectable: true,
      tier: model.tier === 'subscription' ? 'subscription' : isFree ? 'free' : paidTierLabel(tiers, `${model.providerId}:${model.id}`),
      ...(reasoningEffort ? { reasoningEffort } : {}),
    };
  });
}

/**
 * Build a `ModelCapabilityFactsSource` over the catalog, so the capability
 * registry reads each model's real context window, output cap and reasoning
 * support instead of a hand-maintained per-model table.
 *
 * Lookup prefers the `providerId:modelId` pair, because the same model id is
 * served by several providers at different limits (an OpenRouter mirror and
 * the first-party endpoint do not always agree). A bare-id match is the
 * fallback for callers that only have the id.
 *
 * A field the catalog does not carry is left undefined rather than defaulted,
 * so the registry falls through to its static tables instead of recording a
 * zero as though the provider had reported one.
 */
export function modelCapabilityFactsFromCatalog(
  models: readonly CatalogModel[],
): ModelCapabilityFactsSource {
  const byPair = new Map<string, ModelCapabilityFacts>();
  const byId = new Map<string, ModelCapabilityFacts>();

  for (const model of models) {
    const catalogSpec = parseReasoningOptions(model.reasoningOptions);
    const documented = documentedReasoningEffortSpec(model.id);
    const hasReasoning = documented !== undefined || model.reasoning === true
      || (catalogSpec !== undefined && catalogSpec.kind !== 'unavailable');
    const facts: ModelCapabilityFacts = {
      ...(model.contextWindow != null && model.contextWindow > 0
        ? { maxContextTokens: model.contextWindow }
        : {}),
      ...(model.maxOutputTokens != null && model.maxOutputTokens > 0
        ? { maxOutputTokens: model.maxOutputTokens }
        : {}),
      // Only a positive statement is made. `reasoning: false` in the feed is
      // an answer, so it is carried; an entry that says nothing at all leaves
      // the field undefined and the static tables decide.
      ...(documented !== undefined || model.reasoning !== undefined || catalogSpec !== undefined
        ? { reasoningControls: hasReasoning }
        : {}),
    };
    byPair.set(`${model.providerId}:${model.id}`, facts);
    // First provider to publish an id wins the bare-id slot; the pair lookup
    // above is the one that is actually correct when providers disagree.
    if (!byId.has(model.id)) byId.set(model.id, facts);
  }

  return (providerId: string, modelId: string): ModelCapabilityFacts | undefined =>
    byPair.get(`${providerId}:${modelId}`) ?? byId.get(modelId);
}

export type { MinimalModelDefinition, SyntheticModelInfo } from './model-catalog-synthetic.js';
export {
  fetchCatalog,
  getCatalogCachePath,
  getCatalogTmpPath,
  isCatalogCacheStale,
  loadCatalogCache,
  saveCatalogCache,
} from './model-catalog-cache.js';
export {
  buildSyntheticCanonicalModels,
  getSyntheticBackendModelIds,
  getSyntheticModelDefinitions,
  getSyntheticModelInfo,
  nameToSlug,
} from './model-catalog-synthetic.js';
export {
  diffCatalogs,
  filterRelevantChanges,
  formatChangeNotifications,
  notifyCatalogChanges,
} from './model-catalog-notifications.js';
