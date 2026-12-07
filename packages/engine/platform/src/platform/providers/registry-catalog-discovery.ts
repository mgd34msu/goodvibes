import { statSync } from 'node:fs';
import { resolveSharedDirectory } from '../runtime/surface-root.js';
import { logger } from '../utils/logger.js';
import { summarizeError } from '../utils/error-display.js';
import type { LLMProvider } from './interface.js';
import type { ModelCapabilityFactsSource, ProviderCapabilityRegistry } from './capabilities.js';
import type { RuntimeEventBus } from '../runtime/events/index.js';
import { emitProvidersChanged, emitProviderWarning } from '../runtime/emitters/index.js';
import { installCatalogModelFacts, modelsNoLongerFree, noLongerFreeNotice } from './model-catalog-facts.js';
import { ModelPriceChanges } from './model-price-changes.js';
import {
  buildSyntheticCanonicalModels,
  getCatalogCachePath,
  getCatalogModelDefinitionsFrom,
  getCatalogTmpPath,
  getCostFromPricingCatalog,
  getSyntheticBackendModelIds,
  getSyntheticModelDefinitions,
  getSyntheticModelInfo,
  loadCatalogCache,
  modelCapabilityFactsFromCatalog,
  type CatalogModel,
  type CatalogModelPricing,
  type MinimalModelDefinition,
  type PricingCatalog,
} from './model-catalog.js';
import {
  buildRegistryModelPricingDeps,
  cacheRatiosFromCatalog,
  resolveModelPricing as resolveModelPricingFromDeps,
  type CacheRatio,
  type ResolvedModelPricing,
} from './model-pricing.js';
import type { GatewayPricingService } from './gateway-pricing.js';
import { CATALOG_PROVIDER_NAME_ALIASES } from './builtin-registry.js';
import type { FavoritesStore } from './favorites.js';
import type { BenchmarkStore } from './model-benchmarks.js';
import type { CanonicalModel } from './synthetic.js';
import type { ModelLimitsService } from './model-limits.js';
import { initProviderCatalog, refreshProviderCatalog } from './registry-catalog-lifecycle.js';
import type { RegistryRoutingReadings } from './registry-routing.js';
import {
  LiveModelListings,
  type LentModelListings,
  type LiveModelDiscoveryResult,
  type LiveModelDiscoverySource,
} from './live-model-discovery.js';
import { TTL_24H_MS } from './json-ttl-cache.js';
import {
  applyProviderNativeModelBaseline,
  removeProviderNativeModels,
  StartupModelDiscovery,
  sweepLiveModelDiscovery,
} from './registry-live-model-discovery.js';
import type { ModelDefinition, ProviderCatalogOptions, ProviderRegistryOptions } from './registry-types.js';

/** One provider's model list as it stands (ProviderRegistry.modelListReading). */
export interface ProviderModelListReading {
  /** `live`: read from the provider; `cache`: its last stored list; `catalog`: the shared model catalog. */
  readonly source: LiveModelDiscoverySource;
  /** When the list was read (epoch ms); absent when it never was. */
  readonly listedAt?: number | undefined;
  /** Why the last reading from the provider failed, when it did. */
  readonly error?: string | undefined;
}

/** Catalog providers that are a sign-in of a registered provider, listed under that provider instead. */
const SIGN_IN_CATALOG_IDS: ReadonlySet<string> = new Set(['openai-codex']);

/** Model registry and catalog lookups by id, for pricing. */
interface PricingIndex {
  readonly registry: readonly ModelDefinition[];
  readonly catalog: readonly CatalogModel[];
  readonly definitions: ReadonlyMap<string, ModelDefinition>;
  readonly definitionsById: ReadonlyMap<string, ModelDefinition>;
  readonly catalogById: ReadonlyMap<string, readonly CatalogModel[]>;
  readonly catalogProviderIds: ReadonlySet<string>;
}

/** Collaborators needed by catalog lifecycle, live model discovery, and pricing resolution. */
export interface CatalogDiscoveryDeps {
  readonly providers: ReadonlyMap<string, LLMProvider>;
  readonly configManager: ProviderRegistryOptions['configManager'];
  readonly favoritesStore: Pick<FavoritesStore, 'load'>;
  readonly benchmarkStore: Pick<BenchmarkStore, 'getBenchmarks' | 'getKnownBenchmarks' | 'readBenchmarks' | 'getTopBenchmarkModelIds' | 'benchmarksSettled'>;
  readonly capabilityRegistry: ProviderCapabilityRegistry;
  readonly modelLimitsService: ModelLimitsService;
  readonly gatewayPricing: GatewayPricingService;
  readonly routingReadings: RegistryRoutingReadings;
  readonly runtimeBus: RuntimeEventBus | null;
  readonly hostModelListings: LentModelListings | null;
  getPersistenceRoot(): string;
  tryGetProvider(name: string): LLMProvider | undefined;
  getModelRegistry(): ModelDefinition[];
  getModelRegistryRevision(): number;
  getCurrentModel(): { provider: string; id: string; registryKey: string };
  modelFactsSource(catalog: ModelCapabilityFactsSource | undefined): ModelCapabilityFactsSource;
  invalidateModelRegistry(): void;
}

/**
 * Owns the shared model catalog state, synthetic canonical models, live model
 * discovery sweeps, pricing resolution, and no-longer-free notices.
 */
export class CatalogDiscoveryController {
  /** Provider-sourced models, see registry-live-model-discovery.ts. */
  private providerNativeModels: ModelDefinition[] = [];
  private liveModelDiscoveryTail: Promise<void> = Promise.resolve();
  /** Each provider's last model-list reading (live, its stored list, or none yet), by provider name. */
  private readonly modelListReadings = new Map<string, ProviderModelListReading>();
  /** When the shared model catalog was last checked (read from its source or found unchanged); 0 before initCatalog. */
  private catalogCheckedAt = 0;
  /** Last observed mtimeMs of the on-disk catalog cache file so another process's refresh is adopted without restart. */
  private catalogCacheMtimeMs = 0;
  /** Set by initCatalog: only a host that loads the catalog checks it again when it is due. */
  private catalogManaged = false;
  private readonly startupDiscovery = new StartupModelDiscovery();
  /** Every listing this registry's refreshes take, for a second registry to borrow (LiveModelListings). */
  private readonly ownModelListings = new LiveModelListings();
  private readonly liveDiscoveryParticipants = new Set<() => void>();
  /** When each provider's list was last read again because an endpoint refused a model as unknown. */
  private readonly unknownModelRefreshes = new Map<string, number>();
  private catalogModels: CatalogModel[] = [];
  private pricingCatalog: PricingCatalog | null = null;
  private syntheticCanonicalModels: CanonicalModel[] = [];
  private _cacheRatios: { readonly catalog: readonly CatalogModel[]; readonly ratios: (provider: string) => Partial<CacheRatio> | undefined } | null = null;
  /**
   * Lookups by id over the model registry and the catalog, built once per
   * registry or catalog change, so pricing a listing of models is one map read
   * per model instead of a pass over the whole catalog.
   */
  private _pricingIndex: PricingIndex | null = null;
  /** The models whose price moved away from free since they were chosen (model-price-changes.ts). */
  readonly priceChanges: ModelPriceChanges;

  constructor(private readonly deps: CatalogDiscoveryDeps) {
    this.priceChanges = new ModelPriceChanges(() => {
      // One record for the machine, in the shared tier; a registry with no home (a test harness) keeps it beside its other state.
      const home = this.deps.configManager.getHomeDirectory?.();
      return home ? resolveSharedDirectory(home, 'shared') : this.deps.getPersistenceRoot();
    });
  }

  /** A catalog provider can be called when a provider answers for it and says it is configured (environment or stored key). */
  private readonly catalogProviderUsable = (providerId: string): boolean => {
    const provider = this.deps.tryGetProvider(providerId);
    return provider !== undefined && (provider.isConfigured?.() ?? true);
  };

  getProviderNativeModels(): readonly ModelDefinition[] {
    return this.providerNativeModels;
  }

  applyNativeModelBaseline(provider: LLMProvider): void {
    this.providerNativeModels = applyProviderNativeModelBaseline(this.providerNativeModels, provider);
  }

  removeNativeModels(providerName: string): void {
    this.providerNativeModels = removeProviderNativeModels(this.providerNativeModels, providerName);
  }

  getCatalogModels(): readonly CatalogModel[] {
    return this.catalogModels;
  }

  getSyntheticCanonicalModelsRef(): readonly CanonicalModel[] {
    return this.syntheticCanonicalModels;
  }

  rebuildSyntheticCanonicalModels(): void {
    this.syntheticCanonicalModels = buildSyntheticCanonicalModels(this.catalogModels, this.catalogProviderUsable);
  }

  private getCatalogCachePaths(): { cachePath: string; tmpPath: string } {
    const root = this.deps.getPersistenceRoot();
    return { cachePath: getCatalogCachePath(root), tmpPath: getCatalogTmpPath(root) };
  }

  /**
   * The catalog's rows as model definitions. A catalog provider that is one
   * sign-in of a registered provider (`openai-codex`, OpenAI on a ChatGPT
   * plan) lists the same models as that provider: its rows are folded into
   * the provider's own, so each model is listed once per maker.
   */
  getCatalogBuiltins(): ModelDefinition[] {
    return (getCatalogModelDefinitionsFrom(this.catalogModels, this.deps.routingReadings.tiers) as ModelDefinition[])
      .filter((model) => !SIGN_IN_CATALOG_IDS.has(model.provider));
  }

  getSyntheticBuiltins(): ModelDefinition[] {
    return getSyntheticModelDefinitions(this.catalogModels, this.syntheticCanonicalModels) as ModelDefinition[];
  }

  private updateCatalogState(models: readonly CatalogModel[], fetchedAt = Date.now()): void {
    // Sign-in catalog aliases (`openai-codex`) describe the same models as
    // their maker's primary provider (`openai`). Exclude them at ingestion so
    // pricing, facts, and configured-provider checks never split them.
    this.catalogModels = models.filter((model) => !SIGN_IN_CATALOG_IDS.has(model.providerId));
    installCatalogModelFacts(this.catalogModels);
    this.pricingCatalog = { fetchedAt, models: this.catalogModels };
    this.catalogCheckedAt = Math.max(this.catalogCheckedAt, fetchedAt);
    try {
      this.catalogCacheMtimeMs = Math.max(this.catalogCacheMtimeMs, statSync(this.getCatalogCachePaths().cachePath).mtimeMs);
    } catch { /* cache file may not exist in in-memory or first-run registries */ }
    this.syntheticCanonicalModels = buildSyntheticCanonicalModels(this.catalogModels, this.catalogProviderUsable);
    this.deps.capabilityRegistry.setModelFactsSource(
      this.deps.modelFactsSource(modelCapabilityFactsFromCatalog(this.catalogModels)),
    );
    this.deps.invalidateModelRegistry();
  }

  /**
   * Read one provider's model list again, in the background, after its
   * endpoint refused a model as unknown: at most once a minute per provider,
   * so a run of refusals costs one listing, and never on the request's path.
   */
  refreshModelsSoon(providerId: string): void {
    const now = Date.now();
    if (now - (this.unknownModelRefreshes.get(providerId) ?? 0) < 60_000) return;
    this.unknownModelRefreshes.set(providerId, now);
    void this.refreshLiveModelDiscovery(providerId, { force: true }).catch((error: unknown) => {
      logger.warn('[providers] model list refresh after an unknown-model refusal failed', { providerId, error: summarizeError(error) });
    });
  }

  /**
   * A subscription sign-in of `provider` started, changed or ended in this
   * process: what reads it (configured state, the sign-in order, prices) is
   * recomputed, and the provider's model list is read again in the background
   * (a new account's list is fetched; the stored one belonged to another).
   */
  noteSignInChanged(provider: string): void {
    this.syntheticCanonicalModels = buildSyntheticCanonicalModels(this.catalogModels, this.catalogProviderUsable);
    this.deps.invalidateModelRegistry();
    if (!this.deps.providers.has(provider)) return;
    void this.refreshLiveModelDiscovery(provider).catch((error: unknown) => {
      logger.warn('[providers] model list refresh after a sign-in change failed', { provider, error: summarizeError(error) });
    });
    if (this.deps.runtimeBus) {
      emitProvidersChanged(this.deps.runtimeBus, { sessionId: 'system', traceId: `providers:sign-in:${Date.now()}`, source: 'provider-registry' }, { added: [], removed: [], updated: [provider] });
    }
  }

  /**
   * Run `participant`, without waiting for it, at each live re-check: the
   * moment a picker opens or a model list is read. A host adds its scan for
   * model servers on its own computer here, so one started after the host is
   * listed without a restart. Returns its removal.
   */
  addLiveDiscoveryParticipant(participant: () => void): () => void {
    this.liveDiscoveryParticipants.add(participant);
    return () => { this.liveDiscoveryParticipants.delete(participant); };
  }

  /** The picker-open re-check hook (see registry-live-model-discovery.ts): force bypasses each provider's TTL cache. */
  async refreshLiveModelDiscovery(
    providerId?: string,
    options: { force?: boolean } = {},
  ): Promise<Array<{ providerId: string } & LiveModelDiscoveryResult>> {
    for (const participant of [...this.liveDiscoveryParticipants]) {
      try { participant(); } catch (error) {
        logger.warn('ProviderRegistry: a live discovery participant failed', { error: error instanceof Error ? error.message : String(error) });
      }
    }
    // Sweeps run one after another so two overlapping calls cannot finish out of
    // order and leave the older answer in place.
    const run = async () => {
      const { providerNativeModels, reports } = await sweepLiveModelDiscovery(
        this.deps.providers.values(),
        () => this.providerNativeModels,
        providerId,
        {
          ...options,
          isRegistered: (name) => this.deps.providers.has(name),
          // A borrower takes the host's listings and records none: the host's store holds only what the host read.
          ...(this.deps.hostModelListings ? { borrowFrom: this.deps.hostModelListings.listings } : { recordTo: this.ownModelListings }),
        },
      );
      const idsOf = (models: readonly ModelDefinition[], provider: string): string => models.filter((model) => model.provider === provider).map((model) => model.id).sort().join('\n');
      const before = this.providerNativeModels;
      this.providerNativeModels = providerNativeModels;
      for (const report of reports) {
        this.modelListReadings.set(report.providerId, {
          source: report.source,
          ...(report.listedAt !== undefined ? { listedAt: report.listedAt } : {}),
          ...(report.error !== undefined ? { error: report.error } : {}),
        });
      }
      if (reports.length > 0) { this.deps.invalidateModelRegistry(); }
      // A list that changed (read from the provider, or from a list another program on this machine stored) is announced, so every client reads the one list again.
      const changed = reports.map((report) => report.providerId)
        .filter((provider) => idsOf(before, provider) !== idsOf(providerNativeModels, provider));
      if (this.deps.runtimeBus && changed.length > 0) {
        emitProvidersChanged(this.deps.runtimeBus, { sessionId: 'system', traceId: `providers:models:${Date.now()}`, source: 'provider-registry' }, { added: [], removed: [], updated: changed });
      }
      return reports;
    };
    // The shared catalog (the list of a provider with no listing of its own) is
    // checked at the same moments when its last check is older than its lifetime.
    if (!options.force) this.refreshCatalogWhenDue();
    const result = this.liveModelDiscoveryTail.then(run, run);
    this.liveModelDiscoveryTail = result.then(() => undefined, () => undefined);
    const reports = await result;
    return reports;
  }

  /** Adopt a newer on-disk model-catalog.json written by another process (e.g. TUI while daemon is running). */
  adoptNewerCatalogCache(): boolean {
    if (!this.catalogManaged) return false;
    const { cachePath } = this.getCatalogCachePaths();
    let mtimeMs: number;
    try {
      mtimeMs = statSync(cachePath).mtimeMs;
    } catch {
      return false;
    }
    if (mtimeMs <= this.catalogCacheMtimeMs) return false;
    this.catalogCacheMtimeMs = mtimeMs;
    const cached = loadCatalogCache(cachePath);
    if (!cached || cached.fetchedAt <= this.catalogCheckedAt) return false;
    this.updateCatalogState(cached.models, cached.fetchedAt);
    if (this.deps.runtimeBus) {
      emitProvidersChanged(this.deps.runtimeBus, { sessionId: 'system', traceId: `providers:catalog:${Date.now()}`, source: 'provider-registry' }, { added: [], removed: [], updated: [] });
    }
    return true;
  }

  /** Check the shared model catalog in the background when its last check is older than its lifetime (24 hours). */
  refreshCatalogWhenDue(): void {
    if (!this.catalogManaged) return;
    this.adoptNewerCatalogCache();
    if (Date.now() - this.catalogCheckedAt <= TTL_24H_MS) return;
    void this.refreshCatalog().catch((error: unknown) => {
      logger.warn('[model-catalog] Background refresh failed', { error: summarizeError(error) });
    });
  }

  /**
   * One provider's model list as it stands: where it came from, when it was
   * read, and why the last reading failed. A provider with no listing of its
   * own is listed from the shared catalog, read when the catalog was.
   */
  modelListReading(providerId: string): ProviderModelListReading {
    const reading = this.modelListReadings.get(providerId);
    if (reading && reading.source !== 'catalog') return reading;
    const catalogRead = this.catalogCheckedAt > 0 ? { listedAt: this.catalogCheckedAt } : {};
    return { source: 'catalog', ...catalogRead, ...(reading?.error !== undefined ? { error: reading.error } : {}) };
  }

  /**
   * The models the person pinned and the ten used most recently (registry
   * keys, newest first), as the terminal's picker orders them: pinned first,
   * then recent, then the rest.
   */
  async favoriteModels(): Promise<{ readonly pinned: string[]; readonly recent: string[] }> {
    const data = await this.deps.favoritesStore.load();
    return {
      pinned: data.pinned.map((entry) => entry.registryKey),
      recent: [...data.history].sort((a, b) => b.lastUsed.localeCompare(a.lastUsed)).slice(0, 10).map((entry) => entry.registryKey),
    };
  }

  /**
   * Read every provider's model list (or one provider's) from the provider now,
   * past each stored list, and the shared catalog with them; the person asked.
   * Resolves with one report per provider that has a listing of its own.
   */
  async refreshModelLists(providerId?: string): Promise<Array<{ providerId: string } & LiveModelDiscoveryResult>> {
    const catalog = this.catalogManaged
      ? this.refreshCatalog().then(() => undefined, (error: unknown) => summarizeError(error))
      : Promise.resolve(undefined);
    const reports = await this.refreshLiveModelDiscovery(providerId, { force: true });
    const catalogError = await catalog;
    if (catalogError !== undefined) logger.warn('[model-catalog] Refresh asked for failed', { error: catalogError });
    return reports;
  }

  /** Legacy string-keyed catalog lookup, null when unpriced. Prefer resolveModelPricing. */
  getCostFromCatalog(modelId: string): CatalogModelPricing | null {
    return getCostFromPricingCatalog(modelId, this.pricingCatalog ?? { fetchedAt: Date.now(), models: this.catalogModels }, this.deps.modelLimitsService);
  }

  /**
   * ONE pricing resolution per (provider, model): manual config price ('user')
   * -> registration price ('user') -> provider-served ('provider', dated) ->
   * catalog ('catalog', dated) -> subscription -> honest unknown (never $0).
   * Manual prices are read live on every call, no restart.
   */
  resolveModelPricing(modelRef: string, providerId?: string, signInRoute?: string | null): ResolvedModelPricing {
    // A provider with more than one sign-in (OpenAI) prices by the one serving the model: a plan has no per-token price.
    const signedIn = signInRoute !== undefined ? signInRoute : this.signInRouteFor(modelRef, providerId);
    if (signedIn === 'subscription') return { status: 'subscription' };
    const index = this.pricingIndex();
    return resolveModelPricingFromDeps(buildRegistryModelPricingDeps({
      getManualPrices: () => this.deps.configManager.get('pricing.modelPrices'),
      findModelPricing: (provider, modelId) =>
        (provider ? index.definitions.get(`${provider}\u0000${modelId}`) : index.definitionsById.get(modelId))?.pricing ?? null,
      openRouterPricing: (modelId) => {
        const served = this.deps.modelLimitsService.getPricingForModel(modelId, 'openrouter');
        return served ? { ...served, fetchedAt: this.deps.modelLimitsService.getPricingFetchedAt() ?? undefined } : null;
      },
      gatewayPricing: (provider, modelId) => this.deps.gatewayPricing.getPricing(provider, modelId),
      getCatalog: () => this.pricingCatalog ?? { fetchedAt: 0, models: this.catalogModels },
      catalogEntriesById: (modelId) => index.catalogById.get(modelId) ?? [],
      providerAliases: CATALOG_PROVIDER_NAME_ALIASES,
      isKnownProviderId: (id) => this.deps.providers.has(id) || index.catalogProviderIds.has(id),
    }), modelRef, providerId);
  }

  /**
   * A provider's published cache-read and cache-write rates as multiples of
   * its input rate, from this registry's own catalog (the table is built once
   * per catalog); undefined when the provider publishes none.
   */
  cacheRatios(provider: string): Partial<CacheRatio> | undefined {
    const catalog = this.catalogModels;
    let entry = this._cacheRatios;
    if (!entry || entry.catalog !== catalog) {
      entry = { catalog, ratios: cacheRatiosFromCatalog(catalog) };
      this._cacheRatios = entry;
    }
    return entry.ratios(provider);
  }

  /**
   * Which sign-in serves a model on a provider that has more than one (OpenAI:
   * `subscription` or `api-key`), or null for a provider with one way in.
   */
  signInRouteFor(modelRef: string, providerId?: string): string | null {
    const separator = modelRef.indexOf(':');
    const providerName = providerId ?? (separator > 0 ? modelRef.slice(0, separator) : undefined);
    if (!providerName) return null;
    const provider = this.deps.tryGetProvider(providerName) as (LLMProvider & { activeSignInRoute?: (modelId?: string) => string | null }) | undefined;
    if (typeof provider?.activeSignInRoute !== 'function') return null;
    const modelId = separator > 0 && modelRef.slice(0, separator) === providerName ? modelRef.slice(separator + 1) : modelRef;
    return provider.activeSignInRoute(modelId);
  }

  private pricingIndex(): PricingIndex {
    const registry = this.deps.getModelRegistry();
    const catalog = this.catalogModels;
    const current = this._pricingIndex;
    if (current && current.registry === registry && current.catalog === catalog) return current;
    const definitions = new Map<string, ModelDefinition>();
    const definitionsById = new Map<string, ModelDefinition>();
    // First definition wins, as the linear find it replaces did.
    for (const def of registry) {
      const key = `${def.provider}\u0000${def.id}`;
      if (!definitions.has(key)) definitions.set(key, def);
      if (!definitionsById.has(def.id)) definitionsById.set(def.id, def);
    }
    const catalogById = new Map<string, CatalogModel[]>();
    const catalogProviderIds = new Set<string>();
    for (const model of catalog) {
      const list = catalogById.get(model.id);
      if (list) list.push(model); else catalogById.set(model.id, [model]);
      catalogProviderIds.add(model.providerId);
    }
    this._pricingIndex = { registry, catalog, definitions, definitionsById, catalogById, catalogProviderIds };
    return this._pricingIndex;
  }

  getRawCatalogModels(): readonly CatalogModel[] {
    return [...this.catalogModels];
  }

  getCatalogModelDefinitions(): readonly MinimalModelDefinition[] {
    return getCatalogModelDefinitionsFrom(this.catalogModels);
  }

  getSyntheticModelDefinitions(): readonly MinimalModelDefinition[] {
    return getSyntheticModelDefinitions(this.catalogModels, this.syntheticCanonicalModels);
  }

  getSyntheticCanonicalModels(): readonly CanonicalModel[] {
    return [...this.syntheticCanonicalModels];
  }

  getSyntheticBackendModelIds(): Set<string> {
    return getSyntheticBackendModelIds(this.syntheticCanonicalModels);
  }

  getSyntheticModelInfoFromCatalog(modelId: string): ReturnType<typeof getSyntheticModelInfo> {
    return getSyntheticModelInfo(
      modelId,
      this.syntheticCanonicalModels,
      (candidateId) => this.deps.benchmarkStore.getKnownBenchmarks(candidateId),
    );
  }

  /** This registry's live model listings, as lent to a second registry over the same providers and persistence root (LiveModelListings). */
  get liveModelListings(): LentModelListings {
    return this.deps.hostModelListings ?? { listings: this.ownModelListings, settled: () => this.modelDiscoverySettled() };
  }

  initCatalog(options: ProviderCatalogOptions = {}): void {
    this.catalogManaged = true;
    initProviderCatalog(this.catalogLifecycleCtx(options.contextWindowEnrichment ?? 'background'), this.refreshListsAtStart());
  }

  /** provider.refreshListsAtStart: whether a start reads every list and the catalog again, whatever their age. */
  private refreshListsAtStart(): boolean {
    try { return this.deps.configManager.get('provider.refreshListsAtStart') !== false; } catch { return true; }
  }

  /** Background live model discovery at start (never blocks/throws). */
  initProviderModelDiscovery(): void {
    const host = this.deps.hostModelListings;
    const force = this.refreshListsAtStart();
    // A borrower waits for the host's own startup sweep, already running, rather than repeating it.
    this.startupDiscovery.start(host
      ? async () => { await host.settled(); return this.refreshLiveModelDiscovery(); }
      : () => this.refreshLiveModelDiscovery(undefined, force ? { force: true } : undefined));
  }

  /** When the startup sweep settled (StartupModelDiscovery); at once when none was started. */
  modelDiscoverySettled(): Promise<void> {
    return this.startupDiscovery.settled();
  }

  /** Providers whose model listing failed in the startup sweep, with the failure (StartupModelDiscovery). */
  unreachableAtStartup(): ReadonlyMap<string, string> {
    return this.startupDiscovery.unreachable();
  }

  async refreshCatalog(options: ProviderCatalogOptions = {}): Promise<void> {
    const revision = this.deps.getModelRegistryRevision();
    const before = this.catalogModels;
    await refreshProviderCatalog(this.catalogLifecycleCtx(options.contextWindowEnrichment ?? 'background'));
    // Checked now, whether the catalog changed or was found the same.
    this.catalogCheckedAt = Date.now();
    if (this.deps.runtimeBus && this.deps.getModelRegistryRevision() !== revision) {
      emitProvidersChanged(this.deps.runtimeBus, { sessionId: 'system', traceId: `providers:catalog:${Date.now()}`, source: 'provider-registry' }, { added: [], removed: [], updated: [] });
    }
    if (this.catalogModels !== before) await this.announceNoLongerFree(before);
  }

  /**
   * A model the person uses (the current one, a pinned or recent one) that the
   * catalog listed as free and no longer does is said at once, as a provider
   * warning every surface shows: charges would otherwise start without a word.
   */
  private async announceNoLongerFree(before: readonly CatalogModel[]): Promise<void> {
    const bus = this.deps.runtimeBus;
    if (!bus) return;
    const changed = modelsNoLongerFree(before, this.catalogModels);
    if (changed.length === 0) return;
    let current: { provider: string; id: string; registryKey: string } | undefined;
    try { current = this.deps.getCurrentModel(); } catch { current = undefined; }
    const favorites = await this.deps.favoritesStore.load().catch(() => ({ pinned: [], history: [] }));
    const used = new Set([...favorites.pinned, ...favorites.history].map((entry) => entry.registryKey));
    for (const model of changed) {
      const matches = (provider: string, id: string): boolean => id === model.modelId
        && (provider === model.providerId || CATALOG_PROVIDER_NAME_ALIASES[provider] === model.providerId);
      const inUse = current !== undefined && matches(current.provider, current.id);
      const keys = [...used].filter((key) => { const [provider, ...rest] = key.split(':'); return matches(provider ?? '', rest.join(':')); });
      if (inUse && current !== undefined) keys.push(current.registryKey);
      if (keys.length === 0) continue;
      // Asked before the first send to it (core/orchestrator.ts confirmPriceChange), once per change.
      for (const key of new Set(keys)) {
        this.priceChanges.record(key, {
          name: model.name,
          providerId: model.providerId,
          tier: model.tier,
          detectedAt: Date.now(),
          ...(model.pricing ? { pricing: model.pricing } : {}),
        });
      }
      emitProviderWarning(bus, { sessionId: 'system', traceId: `providers:no-longer-free:${Date.now()}`, source: 'provider-registry' },
        { message: noLongerFreeNotice(model, inUse) });
    }
  }

  private catalogLifecycleCtx(contextWindowEnrichment: 'background' | 'none' = 'background') {
    return {
      getCatalogCachePaths: () => this.getCatalogCachePaths(),
      updateCatalogState: (models: readonly CatalogModel[], fetchedAt?: number) =>
        this.updateCatalogState(models, fetchedAt),
      getCatalogModels: () => this.catalogModels as readonly CatalogModel[],
      favoritesStore: this.deps.favoritesStore,
      benchmarkStore: this.deps.benchmarkStore,
      refreshCatalog: () => this.refreshCatalog({ contextWindowEnrichment }),
      afterCatalogApplied: () => {},
    };
  }
}
