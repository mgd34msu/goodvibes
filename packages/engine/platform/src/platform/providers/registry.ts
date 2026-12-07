import { join } from 'node:path';
import type { VirtualModelDefinition } from './virtual-models.js';
import type { ModelPriceChanges } from './model-price-changes.js';
import type { LLMProvider, ProviderRuntimeMetadata, ProviderRuntimeMetadataDeps, RegistrableProvider } from './interface.js';
import { ProviderNotFoundError } from './provider-not-found-error.js';
import { snapshotRuntimeMetadataDeps } from './runtime-metadata.js';
import { resolveProviderConfiguredStatus, type ProviderConfiguredStatus } from './configured-status.js';
import { logger } from '../utils/logger.js';
import type { ProviderCapability, ProviderCapabilityRegistry, RequestProfile, RouteExplanation } from './capabilities.js';
import { recordProviderAdapterKind } from './adapter-kind.js';
import type { DiscoveredServer } from '../discovery/scanner.js';
import type { RuntimeEventBus } from '../runtime/events/index.js';
import type { CustomProviderFileSkip } from './custom-loader.js';
import { clearProviderHealth, readProviderHealth, type ProviderHealthEntry } from './provider-health.js';
import type { CatalogModel, CatalogModelPricing, MinimalModelDefinition } from './model-catalog.js';
import type { CacheRatio, ResolvedModelPricing } from './model-pricing.js';
import { GatewayPricingService } from './gateway-pricing.js';
import { CATALOG_PROVIDER_NAME_ALIASES, CLOUDFLARE_GATEWAY_SETTING_KEYS } from './builtin-registry.js';
import type { CacheHitTracker } from './cache-strategy.js';
import type { SubscriptionManager } from '../config/subscriptions.js';
import type { FeatureFlagManager } from '../runtime/feature-flags/index.js';
import type { FavoritesStore } from './favorites.js';
import type { BenchmarkStore } from './model-benchmarks.js';
import type { CanonicalModel } from './synthetic.js';
import { LocalContextIngestionService, type LocalContextReadings } from './local-context-ingestion.js';
import { getModelLimitsCachePath, ModelLimitsService } from './model-limits.js';
import { summarizeError } from '../utils/error-display.js';
import type { LearnedContextWindow } from './context-window-overrides.js';
import { computeConfiguredProviderIds } from './registry-configured-ids.js';
import { RegistryRoutingReadings } from './registry-routing.js';
import { chooseFailover, readFallbackOrder, type FailoverChoice } from './failover.js';
import type { ModelTierStore } from '../routing/model-tiers.js';
import { findModelDefinition } from './registry-models.js';
import { assertProviderCredentialAuthority } from './credential-authority-contract.js';
import type { LentModelListings, LiveModelDiscoveryResult } from './live-model-discovery.js';
import { onListChanged } from '../runtime/list-changes.js';
import { CatalogDiscoveryController, type ProviderModelListReading } from './registry-catalog-discovery.js';
import { CustomProvidersController } from './registry-custom-providers.js';
import { disposeProvider, RegistryRegistrationController } from './registry-registration.js';
import { ModelSelectionController } from './registry-selection.js';
import type {
  ModelDefinition,
  ProviderCatalogOptions,
  ProviderRegistryOptions,
  RuntimeProviderRegistration,
  TokenLimits,
} from './registry-types.js';

export type { ProviderModelListReading } from './registry-catalog-discovery.js';
export type {
  ContextWindowOrigin,
  ContextWindowProvenance,
  ModelDefinition,
  ModelTier,
  ProviderCatalogOptions,
  ProviderRegistryOptions,
  RuntimeProviderRegistration,
  TokenLimits,
} from './registry-types.js';

/**
 * ProviderRegistry, manages LLM provider instances and model selection.
 * Lazily instantiates providers on first use.
 */
export class ProviderRegistry {
  private readonly providers: Map<string, LLMProvider> = new Map();
  private readonly hostModelListings: LentModelListings | null;
  private readonly configManager: ProviderRegistryOptions['configManager'];
  private readonly subscriptionManager: Pick<SubscriptionManager, 'get' | 'getPending' | 'saveSubscription' | 'resolveAccessToken'>;
  private readonly capabilityRegistry: ProviderCapabilityRegistry;
  private readonly cacheHitTracker: CacheHitTracker;
  private readonly featureFlags: Pick<FeatureFlagManager, 'isEnabled'> | null;
  private readonly favoritesStore: Pick<FavoritesStore, 'load'>;
  private readonly benchmarkStore: Pick<BenchmarkStore, 'getBenchmarks' | 'getKnownBenchmarks' | 'readBenchmarks' | 'getTopBenchmarkModelIds' | 'benchmarksSettled'>;
  private readonly modelLimitsService: ModelLimitsService;
  private readonly gatewayPricing: GatewayPricingService;
  private readonly runtimeMetadataDeps: ProviderRuntimeMetadataDeps;
  private readonly runtimeBus: RuntimeEventBus | null;
  private readonly localContextIngestionService: LocalContextReadings;
  /** What `localContextReadings` lends: its own service's lending view, or the host's view it was given. */
  private readonly lendableContextReadings: LocalContextReadings;
  private readonly routingReadings: RegistryRoutingReadings;
  private readonly catalogDiscovery: CatalogDiscoveryController;
  private readonly customProviders: CustomProvidersController;
  private readonly registration: RegistryRegistrationController;
  private readonly modelSelection: ModelSelectionController;
  /** The models whose price moved away from free since they were chosen (model-price-changes.ts). */
  readonly priceChanges: ModelPriceChanges;

  constructor(options: ProviderRegistryOptions) {
    this.configManager = options.configManager;
    this.subscriptionManager = options.subscriptionManager;
    this.capabilityRegistry = options.capabilityRegistry;
    this.cacheHitTracker = options.cacheHitTracker;
    this.favoritesStore = options.favoritesStore;
    this.benchmarkStore = options.benchmarkStore;
    if (options.localContextIngestion) {
      this.localContextIngestionService = options.localContextIngestion;
      this.lendableContextReadings = options.localContextIngestion;
    } else {
      const ownContextReadings = new LocalContextIngestionService();
      this.localContextIngestionService = ownContextReadings;
      this.lendableContextReadings = ownContextReadings.lend();
    }
    this.hostModelListings = options.liveModelListings ?? null;
    this.modelLimitsService = options.modelLimitsService
      ?? new ModelLimitsService({ cachePath: getModelLimitsCachePath(this.getPersistenceRoot()) });
    this.gatewayPricing = new GatewayPricingService({ cacheDir: this.getPersistenceRoot() });
    this.runtimeMetadataDeps = {
      secretsManager: options.secretsManager,
      serviceRegistry: options.serviceRegistry,
      subscriptionManager: options.subscriptionManager,
    };
    this.featureFlags = options.featureFlags ?? null;
    this.runtimeBus = options.runtimeBus ?? null;
    this.routingReadings = new RegistryRoutingReadings({ root: () => this.getPersistenceRoot() });

    this.catalogDiscovery = new CatalogDiscoveryController({
      providers: this.providers,
      configManager: this.configManager,
      favoritesStore: this.favoritesStore,
      benchmarkStore: this.benchmarkStore,
      capabilityRegistry: this.capabilityRegistry,
      modelLimitsService: this.modelLimitsService,
      gatewayPricing: this.gatewayPricing,
      routingReadings: this.routingReadings,
      runtimeBus: this.runtimeBus,
      hostModelListings: this.hostModelListings,
      getPersistenceRoot: () => this.getPersistenceRoot(),
      tryGetProvider: (name) => this.tryGet(name),
      getModelRegistry: () => this.modelSelection.getModelRegistry(),
      getModelRegistryRevision: () => this.modelSelection.getModelRegistryRevision(),
      getCurrentModel: () => this.getCurrentModel(),
      modelFactsSource: (catalog) => this.modelSelection.modelFactsSource(catalog),
      invalidateModelRegistry: () => this.modelSelection.invalidateModelRegistry(),
    });
    this.priceChanges = this.catalogDiscovery.priceChanges;

    this.customProviders = new CustomProvidersController({
      secretsManager: this.runtimeMetadataDeps.secretsManager,
      featureFlags: this.featureFlags,
      localContextIngestion: this.localContextIngestionService,
      capabilityRegistry: this.capabilityRegistry,
      runtimeBus: this.runtimeBus,
      getCustomProvidersDir: () => this.getCustomProvidersDir(),
      getPersistenceRoot: () => this.getPersistenceRoot(),
      listProviderNames: () => this.providers.keys(),
      getCatalogBuiltins: () => this.catalogDiscovery.getCatalogBuiltins(),
      registerProvider: (provider) => this.register(provider),
      removeCustomProvider: (name) => {
        if (this.registration.isRuntimeProvider(name)) return;
        this.catalogDiscovery.removeNativeModels(name);
        recordProviderAdapterKind({ name });
        this.providers.delete(name);
      },
      setCustomProviderConfigs: (configs) => this.modelSelection.setCustomProviders(configs),
      invalidateModelRegistry: () => this.modelSelection.invalidateModelRegistry(),
      getDiscoveredRegistrations: () => this.registration.getDiscoveredRegistrations(),
      registerDiscoveredProviders: (servers) => this.registerDiscoveredProviders(servers),
    });

    this.registration = new RegistryRegistrationController({
      providers: this.providers,
      configManager: this.configManager,
      subscriptionManager: this.subscriptionManager,
      secretsManager: this.runtimeMetadataDeps.secretsManager,
      cacheHitTracker: this.cacheHitTracker,
      benchmarkStore: this.benchmarkStore,
      capabilityRegistry: this.capabilityRegistry,
      runtimeBus: this.runtimeBus,
      getPersistenceRoot: () => this.getPersistenceRoot(),
      register: (provider) => this.register(provider),
      admit: (provider, admitOptions) => this.admit(provider, admitOptions),
      requireProvider: (providerName) => this.require(providerName),
      tryGetProvider: (providerName) => this.tryGet(providerName),
      listModels: () => this.listModels(),
      getModelRegistry: () => this.modelSelection.getModelRegistry(),
      getForModel: (modelId, provider) => this.getForModel(modelId, provider),
      getSyntheticCanonicalModels: () => this.catalogDiscovery.getSyntheticCanonicalModelsRef(),
      rebuildSyntheticCanonicalModels: () => this.catalogDiscovery.rebuildSyntheticCanonicalModels(),
      refreshModelsSoon: (providerId) => this.catalogDiscovery.refreshModelsSoon(providerId),
      removeProviderNativeModels: (providerName) => this.catalogDiscovery.removeNativeModels(providerName),
      invalidateModelRegistry: () => this.modelSelection.invalidateModelRegistry(),
      customStoredKeysChanged: () => this.customProviders.customStoredKeysChanged(),
      loadCustomProviders: () => this.loadCustomProviders(),
      getCustomProviderNames: () => this.customProviders.getProviderNames(),
    });

    this.modelSelection = new ModelSelectionController({
      providers: this.providers,
      configManager: this.configManager,
      capabilityRegistry: this.capabilityRegistry,
      modelLimitsService: this.modelLimitsService,
      runtimeBus: this.runtimeBus,
      contextWindowsFile: options.contextWindows,
      getPersistenceRoot: () => this.getPersistenceRoot(),
      tryGetProvider: (name) => this.tryGet(name),
      requireProvider: (id) => this.require(id),
      listProviders: () => this.listProviders(),
      listModels: () => this.listModels(),
      isDiscoveredProvider: (name) => this.registration.isDiscoveredProvider(name),
      getCatalogModels: () => this.catalogDiscovery.getCatalogModels(),
      getCustomModels: () => this.customProviders.getModels(),
      getRuntimeModels: () => this.registration.getRuntimeModels(),
      getProviderNativeModels: () => this.catalogDiscovery.getProviderNativeModels(),
      getSyntheticBuiltins: () => this.catalogDiscovery.getSyntheticBuiltins(),
      getCatalogBuiltins: () => this.catalogDiscovery.getCatalogBuiltins(),
      getDiscoveredModels: () => this.registration.getDiscoveredModels(),
      getSuppressedCatalogModelRegistryKeys: () => this.registration.getSuppressedCatalogModelRegistryKeys(),
      getCustomProviderDisplayName: (name) => this.customProviders.getDisplayName(name),
      getCustomProviderDisplayNames: () => this.customProviders.getDisplayNames(),
    });

    // A size set or cleared through the daemon, in this same process (a daemon's own registries): read it again now.
    const stopContextWindows = onListChanged((change) => { if (change.list === 'context-windows') this.contextWindowsChanged(); });
    try { options.registerDispose?.(stopContextWindows); }
    catch (error) { stopContextWindows(); throw error; }
    // The router reads a model's own definition first (modelFactsSource), before any catalog is read.
    this.capabilityRegistry.setModelFactsSource(this.modelSelection.modelFactsSource(undefined));
    this.registration.registerBuiltins(); // builtins register BEFORE the configured model is read: a bare id resolves against the real registry
    this.modelSelection.initializeConfiguredModel();
    const stopModelConfiguration = this.configManager.subscribe?.('provider.model', () => {
      this.modelSelection.noteModelConfigurationChanged();
    });
    if (stopModelConfiguration) {
      try { options.registerDispose?.(stopModelConfiguration); }
      catch (error) { stopModelConfiguration(); throw error; }
    }
    // The Cloudflare AI Gateway's URL is built from these settings; a change rebuilds that one provider at once.
    for (const key of CLOUDFLARE_GATEWAY_SETTING_KEYS) {
      const stop = this.configManager.subscribe?.(key, () => this.registration.rebuildBuiltins(new Set(['cloudflare-ai-gateway'])));
      if (!stop) continue;
      try { options.registerDispose?.(stop); }
      catch (error) { stop(); throw error; }
    }
    // A sent message checks the catalog when its last check is older than a day, without a timer.
    const stopTurnCheck = this.runtimeBus?.on('TURN_SUBMITTED', () => this.catalogDiscovery.refreshCatalogWhenDue());
    if (stopTurnCheck) {
      try { options.registerDispose?.(stopTurnCheck); }
      catch (error) { stopTurnCheck(); throw error; }
    }
  }

  private getPersistenceRoot(): string {
    return this.configManager.getControlPlaneConfigDir();
  }

  private getCustomProvidersDir(): string {
    return this.configManager.getCustomProvidersDir?.() ?? join(this.getPersistenceRoot(), 'providers');
  }

  /** Live credential refresh: re-resolves every builtin key (env -> secrets store) and rebuilds changed builtins. */
  async refreshProviderCredentials(): Promise<void> { return this.registration.refreshProviderCredentials(); }

  /** Resolves once every builtin carries the key a request would send; never rejects. */
  credentialsResolved(): Promise<void> { return this.registration.credentialsResolved(); }

  /** Recomputes configured state and refreshes the provider's model list after a subscription sign-in change. */
  noteSignInChanged(provider: string): void { this.catalogDiscovery.noteSignInChanged(provider); }

  /** Release what providers hold outside this process (e.g. Gemini server-side cache resources). Call once at shutdown. */
  async disposeProviders(): Promise<void> { return this.registration.disposeProviders(); }

  /** Value-free registration/catalog incarnation for owned asynchronous proposal work. */
  getModelRegistryRevision(): number { return this.modelSelection.getModelRegistryRevision(); }

  /** Resolves the next time registered models/providers or recorded provider health changes, or rejects on abort. */
  routingChanged(signal?: AbortSignal): Promise<void> { return this.modelSelection.routingChanged(signal); }

  /** Reloads per-model context-window overrides after a daemon `context-windows` notice. */
  contextWindowsChanged(): void { this.modelSelection.contextWindowsChanged(); }

  /** Register a provider, overwriting any existing entry with the same name after credential-authority validation. */
  register(provider: RegistrableProvider): void {
    this.admit(provider, { nativeModels: true });
    this.modelSelection.invalidateModelRegistry();
  }

  /**
   * The one way into `providers`, shared by builtin, custom, runtime and
   * discovered registration: checks credential authority, records adapter kind,
   * seeds native models when requested, and disposes any replaced provider.
   */
  private admit(provider: LLMProvider, options: { readonly nativeModels: boolean }): void {
    assertProviderCredentialAuthority(provider);
    const replaced = this.providers.get(provider.name);
    this.providers.set(provider.name, provider);
    // A new registration (credentials, endpoint) is not judged by the old one's failures.
    if (replaced !== provider) clearProviderHealth(provider.name);
    recordProviderAdapterKind(provider);
    if (options.nativeModels) this.catalogDiscovery.applyNativeModelBaseline(provider);
    else this.catalogDiscovery.removeNativeModels(provider.name);
    if (replaced && replaced !== provider) void disposeProvider(replaced);
  }

  /** Register a fire-and-forget participant run at each live discovery re-check; returns its removal. */
  addLiveDiscoveryParticipant(participant: () => void): () => void { return this.catalogDiscovery.addLiveDiscoveryParticipant(participant); }

  /** The picker-open re-check hook (see registry-live-model-discovery.ts): force bypasses each provider's TTL cache. */
  async refreshLiveModelDiscovery(
    providerId?: string,
    options: { force?: boolean } = {},
  ): Promise<Array<{ providerId: string } & LiveModelDiscoveryResult>> {
    return this.catalogDiscovery.refreshLiveModelDiscovery(providerId, options);
  }

  /** One provider's model list as it stands: source (`live` | `cache` | `catalog`), timestamp, and last error. */
  modelListReading(providerId: string): ProviderModelListReading { return this.catalogDiscovery.modelListReading(providerId); }

  /** Pinned models and the ten most recently used registry keys (newest first). */
  async favoriteModels(): Promise<{ readonly pinned: string[]; readonly recent: string[] }> { return this.catalogDiscovery.favoriteModels(); }

  /** Force-refresh every provider's model list (or one provider's) and the shared catalog. */
  async refreshModelLists(providerId?: string): Promise<Array<{ providerId: string } & LiveModelDiscoveryResult>> {
    return this.catalogDiscovery.refreshModelLists(providerId);
  }

  /** List a fallback model of an already registered provider before any listing names it. */
  addFallbackModel(model: ModelDefinition): void { this.registration.addFallbackModel(model); }

  /** Register a programmable virtual model (`virtual:<id>` or `<providerName>:<id>`); returns an unregister callback. */
  registerVirtualModel(
    def: VirtualModelDefinition,
    options?: {
      readonly readRouteState?: ((sessionId?: string) => Record<string, unknown>) | undefined;
      readonly writeRouteState?: ((virtualModelId: string, state: Record<string, unknown>, sessionId?: string) => void) | undefined;
    },
  ): () => void {
    return this.registration.registerVirtualModel(def, options);
  }

  /** Register a runtime/plugin-owned provider + optional models; returns an unregister callback. */
  registerRuntimeProvider(registration: RuntimeProviderRegistration): () => void {
    return this.registration.registerRuntimeProvider(registration);
  }

  /** Privileged in-process getter for locally discovered servers (includes raw routing URLs). */
  listDiscoveredServers(): readonly DiscoveredServer[] { return this.registration.listDiscoveredServers(); }

  /** Keep `borrower`'s discovered servers in sync with this registry; returns the stop-lending callback. */
  lendDiscoveredServers(borrower: ProviderRegistry): () => void {
    if (borrower === this) throw new Error('A provider registry cannot borrow its own discoveries');
    return this.registration.lendDiscoveredServers(borrower);
  }

  listProviders(): readonly LLMProvider[] {
    return [...this.providers.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  /** Register providers discovered by the local LLM scanner without overwriting builtin or custom providers. */
  registerDiscoveredProviders(servers: DiscoveredServer[]): void { this.registration.registerDiscoveredProviders(servers); }

  /** Returns `true` if a provider with the given name (or its catalog alias) is registered. */
  has(id: string): boolean {
    if (this.providers.has(id)) return true;
    const aliased = CATALOG_PROVIDER_NAME_ALIASES[id];
    return aliased !== undefined && this.providers.has(aliased);
  }

  /** Retrieve a provider by name (or its catalog alias), throwing {@link ProviderNotFoundError} when absent. */
  require(id: string): LLMProvider {
    const provider = this.tryGet(id);
    if (provider) return provider;
    const available = [...this.providers.keys()].sort();
    throw new ProviderNotFoundError(id, available);
  }

  /** Retrieve the provider registered under a name (or its catalog alias), or `undefined` when absent. */
  tryGet(name: string): LLMProvider | undefined {
    const p = this.providers.get(name);
    if (p) return p;
    // Check alias map. The catalog may use a different name than the registered provider
    const aliased = CATALOG_PROVIDER_NAME_ALIASES[name];
    if (aliased) {
      const pa = this.providers.get(aliased);
      if (pa) return pa;
    }
    return undefined;
  }

  get(name: string): LLMProvider | undefined { return this.tryGet(name); }

  /** Retrieve the directly-registered provider (or its catalog alias), throwing when absent. */
  getRegistered(name: string): LLMProvider {
    const p = this.providers.get(name);
    if (p) return p;
    // Check alias map. The catalog may use a different name than the registered provider
    const aliased = CATALOG_PROVIDER_NAME_ALIASES[name];
    if (aliased) {
      const pa = this.providers.get(aliased);
      if (pa) return pa;
    }
    throw new ProviderNotFoundError(name, [...this.providers.keys()].sort());
  }

  /** A provider's runtime metadata; pass a shared `runtimeMetadataSnapshot()` across a listing. */
  async describeRuntime(name: string, deps: ProviderRuntimeMetadataDeps = this.runtimeMetadataDeps): Promise<ProviderRuntimeMetadata | null> {
    const provider = this.getRegistered(name);
    if (!provider.describeRuntime) return null;
    return await provider.describeRuntime(deps);
  }

  /** One reading of the secret, service and subscription stores, shared by every provider of one listing. */
  runtimeMetadataSnapshot(): ProviderRuntimeMetadataDeps { return snapshotRuntimeMetadataDeps(this.runtimeMetadataDeps); }

  /** Whether each provider is set up and by what means; reads the stores once for the whole list. */
  async describeConfiguredProviders(providerIds: readonly string[]): Promise<ReadonlyMap<string, ProviderConfiguredStatus>> {
    const snapshot = this.runtimeMetadataSnapshot();
    const configuredIds = new Set(this.getConfiguredProviderIds());
    const storedKeys = new Set((await snapshot.secretsManager.listDetailed())
      .filter((record) => record.source !== 'env').map((record) => record.key));
    const entries = await Promise.all([...new Set(providerIds)].map(async (providerId) => {
      let runtime: ProviderRuntimeMetadata | null | undefined;
      try {
        runtime = await this.describeRuntime(providerId, snapshot);
      } catch (error) {
        // Not registered (a catalog-only provider) or its metadata failed: judged by the environment and the stores.
        if (!(error instanceof ProviderNotFoundError)) {
          logger.warn('[providers] Failed to read provider runtime metadata', { providerId, error: summarizeError(error) });
        }
        runtime = undefined;
      }
      return [providerId, resolveProviderConfiguredStatus({
        providerId, runtime, storedKeys, selfConfigured: configuredIds.has(providerId),
      })] as const;
    }));
    return new Map(entries);
  }

  /** Return the provider responsible for a model, a registryKey, or a bare id resolved via the shared resolver. */
  getForModel(modelId: string, provider?: string): LLMProvider { return this.modelSelection.getForModel(modelId, provider); }

  /** All registered model definitions. */
  listModels(): ModelDefinition[] { return this.modelSelection.getModelRegistry(); }

  /** Host-owned complete ID inventory for browser catalog alignment; no provider/model values leave this boundary. */
  captureProviderCatalogIds(): {
    readonly providerIds: readonly string[];
    readonly catalogProviderIds: readonly string[];
    readonly assertCurrent: () => void;
  } {
    return this.modelSelection.captureProviderCatalogIds();
  }

  /** Legacy string-keyed catalog lookup, null when unpriced. Prefer resolveModelPricing. */
  getCostFromCatalog(modelId: string): CatalogModelPricing | null { return this.catalogDiscovery.getCostFromCatalog(modelId); }

  /** Resolve pricing per (provider, model): manual -> registration -> provider -> catalog -> subscription -> unknown. */
  resolveModelPricing(modelRef: string, providerId?: string, signInRoute?: string | null): ResolvedModelPricing {
    return this.catalogDiscovery.resolveModelPricing(modelRef, providerId, signInRoute);
  }

  /** A provider's published cache-read and cache-write rate multiples from this registry's catalog. */
  cacheRatios(provider: string): Partial<CacheRatio> | undefined { return this.catalogDiscovery.cacheRatios(provider); }

  /** Which sign-in serves a model on a multi-sign-in provider (`subscription` or `api-key`), or null. */
  signInRouteFor(modelRef: string, providerId?: string): string | null { return this.catalogDiscovery.signInRouteFor(modelRef, providerId); }

  getContextWindowForModel(modelDef: ModelDefinition): number { return this.modelLimitsService.getContextWindowForModel(modelDef); }

  /** The window a source states, or null when unknown: what meters and compaction use. */
  getKnownContextWindowForModel(modelDef: ModelDefinition): number | null { return this.modelLimitsService.getKnownContextWindowForModel(modelDef); }

  getTokenLimitsForModel(modelDef: ModelDefinition): Required<TokenLimits> { return this.modelLimitsService.getTokenLimitsForModel(modelDef); }

  getPricingForModel(modelId: string, provider: string): { prompt: number; completion: number } | null {
    return this.modelLimitsService.getPricingForModel(modelId, provider);
  }

  getToolResultMaxCharsForModel(model: ModelDefinition | null | undefined): number {
    return this.modelLimitsService.getToolResultMaxCharsForModel(model);
  }

  initModelLimits(): void { this.modelLimitsService.init(); }

  refreshModelLimits(): Promise<number> { return this.modelLimitsService.refresh(); }

  getRawCatalogModels(): readonly CatalogModel[] { return this.catalogDiscovery.getRawCatalogModels(); }

  getCatalogModelDefinitions(): readonly MinimalModelDefinition[] { return this.catalogDiscovery.getCatalogModelDefinitions(); }

  getSyntheticModelDefinitions(): readonly MinimalModelDefinition[] { return this.catalogDiscovery.getSyntheticModelDefinitions(); }

  getSyntheticCanonicalModels(): readonly CanonicalModel[] { return this.catalogDiscovery.getSyntheticCanonicalModels(); }

  getSyntheticBackendModelIds(): Set<string> { return this.catalogDiscovery.getSyntheticBackendModelIds(); }

  getSyntheticModelInfoFromCatalog(modelId: string) { return this.catalogDiscovery.getSyntheticModelInfoFromCatalog(modelId); }

  getConfiguredProviderIds(): string[] {
    return computeConfiguredProviderIds(
      this.catalogDiscovery.getCatalogModels(),
      this.providers,
      () => this.getSyntheticBackendModelIds(),
    );
  }

  /** Only the models the user can switch to. */
  getSelectableModels(): ModelDefinition[] { return this.modelSelection.getSelectableModels(); }

  /** Currently active model definition. Follows a `provider.model` write made after startup. */
  getCurrentModel(): ModelDefinition { return this.modelSelection.getCurrentModel(); }

  /** Whether `getCurrentModel()` names a model of a provider that is not registered. */
  isUnregisteredModel(model: Pick<ModelDefinition, 'provider'>): boolean { return this.modelSelection.isUnregisteredModel(model); }

  /** The name a provider is shown by: a custom provider's own `displayName`, else the built-in label. */
  providerDisplayName(name: string): string { return this.modelSelection.providerDisplayName(name); }

  /** The registered provider a model reference's provider half names (exact, alias, case-blind id or custom display name). */
  resolveProviderReference(reference: string): string | undefined { return this.modelSelection.resolveProviderReference(reference); }

  /** `registryKey` with its provider half replaced by the registered provider it names, or null when it names none. */
  canonicalModelKey(registryKey: string): string | null { return this.modelSelection.canonicalModelKey(registryKey); }

  /** Human-readable guidance explaining why a model reference's provider is unregistered and listing registered ones. */
  unregisteredModelMessage(registryKey: string): string { return this.modelSelection.unregisteredModelMessage(registryKey); }

  /** Set a persisted user-configured context window (tokens) for a model. */
  setModelContextCap(registryKey: string, cap: number, onNotSaved?: (reason: string) => void): void {
    this.modelSelection.setModelContextCap(registryKey, cap, onNotSaved);
  }

  /** Clear the user-configured context window and any learned provider limit for a model. */
  clearModelContextCap(registryKey: string): boolean { return this.modelSelection.clearModelContextCap(registryKey); }

  /** The user-configured context window for a model, or null when automatic. */
  getModelContextCap(registryKey: string): number | null { return this.modelSelection.getModelContextCap(registryKey); }

  /** The learned provider context ceiling for a model, or null when none observed. */
  getObservedContextWindow(registryKey: string): number | null { return this.modelSelection.getObservedContextWindow(registryKey); }

  /** Learn an observed context ceiling after a provider rejects a request as too long. */
  recordContextWindowRejection(registryKey: string, rejectedAtTokens: number): void {
    this.modelSelection.recordContextWindowRejection(registryKey, rejectedAtTokens);
  }

  /** Raise the observed context floor when a provider accepts input larger than the stated window. */
  recordContextWindowAccepted(registryKey: string, acceptedInputTokens: number): boolean {
    return this.modelSelection.recordContextWindowAccepted(registryKey, acceptedInputTokens);
  }

  /** Subscribe to context-window limits/floors learned by turns in this process; returns the unsubscribe. */
  onContextWindowLearned(listener: (learned: LearnedContextWindow) => void): () => void {
    return this.modelSelection.onContextWindowLearned(listener);
  }

  /** Reconcile observed context window bounds after a request with real billed input succeeds. */
  reconcileObservedContextWindow(registryKey: string, successfulInputTokens: number): void {
    this.modelSelection.reconcileObservedContextWindow(registryKey, successfulInputTokens);
  }

  /** Switch to a different model. Accepts a registryKey or a bare model id (resolved via the shared resolver). */
  setCurrentModel(modelReference: string): void { this.modelSelection.setCurrentModel(modelReference); }

  /** Load custom providers from the configured providers directory and merge them into the live registry. */
  loadCustomProviders(): Promise<{ warnings: string[]; added: string[]; removed: string[]; updated: string[] }> {
    return this.customProviders.loadCustomProviders();
  }

  /** Start watching the configured providers directory for file changes, reloading and emitting runtime events. */
  startWatching(runtimeBus: RuntimeEventBus | null = null): void { this.customProviders.startWatching(runtimeBus); }

  /** Stop admission without waiting for reloads. A later startWatching() may restart. */
  stopWatching(): void { this.customProviders.stopWatching(); }

  /** Terminal watcher shutdown: fence restart and await all admitted reloads across generations. */
  closeWatching(): Promise<void> { return this.customProviders.closeWatching(); }

  /** Resolves when the initial custom provider load completes. */
  ready(): Promise<void> { return this.customProviders.ready(); }

  /** The provider files the last custom load left out, each with what to change in it. */
  customProviderSkips(): readonly CustomProviderFileSkip[] { return this.customProviders.customProviderSkips(); }

  /** Next model in the user's fallback order not in `visited`, or a stop with its reason and next step. */
  chooseFailover(registryKey: string, visited: Iterable<string> = []): FailoverChoice {
    const definition = findModelDefinition(registryKey, this.modelSelection.getModelRegistry());
    const separator = registryKey.indexOf(':');
    const current = definition ?? {
      registryKey,
      provider: separator > 0 ? registryKey.slice(0, separator) : registryKey,
      displayName: separator > 0 ? registryKey.slice(separator + 1) : registryKey,
    };
    return chooseFailover({ registry: this, current, visited, fallbackOrder: this.fallbackOrder() });
  }

  /** The person's fallback order (`provider.fallbackModels`), read now. */
  fallbackOrder(): readonly string[] { return readFallbackOrder(this.configManager.get('provider.fallbackModels')); }

  /** Model tier readings (routing.model-tier), for the route planner. */
  get modelTiers(): ModelTierStore { return this.routingReadings.tiers; }

  /** Context-window readings of local and custom servers, lendable to a second registry over the same providers. */
  get localContextReadings(): LocalContextReadings { return this.lendableContextReadings; }

  /** Live model listings, lendable to a second registry over the same providers and persistence root. */
  get liveModelListings(): LentModelListings { return this.catalogDiscovery.liveModelListings; }

  /** The benchmark leaderboard, for the route planner's ordering of each tier's candidates. */
  get benchmarks(): Pick<BenchmarkStore, 'getKnownBenchmarks' | 'readBenchmarks' | 'benchmarksSettled'> { return this.benchmarkStore; }

  /** Resolve the full immutable `ProviderCapability` record for a model reference. */
  getCapabilityForModel(modelReference: string): ProviderCapability { return this.modelSelection.getCapabilityForModel(modelReference); }

  /** Check whether a model can handle a request described by `profile`, returning a `RouteExplanation`. */
  explainRoute(modelReference: string, profile: RequestProfile): RouteExplanation { return this.modelSelection.explainRoute(modelReference, profile); }

  /** Kick off async custom provider loading. Called once from bootstrap-owned construction. */
  initCustomProviders(options: {
    readonly restoreDiscovered?: (() => readonly DiscoveredServer[]) | undefined;
  } = {}): void {
    this.customProviders.initCustomProviders(options);
  }

  initCatalog(options: ProviderCatalogOptions = {}): void { this.catalogDiscovery.initCatalog(options); }

  /** Background live model discovery at start (never blocks or throws). */
  initProviderModelDiscovery(): void { this.catalogDiscovery.initProviderModelDiscovery(); }

  /** When the startup sweep settled (StartupModelDiscovery); at once when none was started. */
  modelDiscoverySettled(): Promise<void> { return this.catalogDiscovery.modelDiscoverySettled(); }

  /** Providers whose model listing failed in the startup sweep, with the failure. */
  unreachableAtStartup(): ReadonlyMap<string, string> { return this.catalogDiscovery.unreachableAtStartup(); }

  /** Every registered provider that cannot serve, or is limited, now (provider-health.ts). */
  health(): ReadonlyMap<string, ProviderHealthEntry> {
    const health = new Map<string, ProviderHealthEntry>();
    for (const [providerId, entry] of readProviderHealth()) {
      if (this.providers.has(providerId)) health.set(providerId, entry);
    }
    return health;
  }

  async refreshCatalog(options: ProviderCatalogOptions = {}): Promise<void> { return this.catalogDiscovery.refreshCatalog(options); }

  /** Adopt a newer on-disk model-catalog.json written by another process and refresh in the background if due. */
  refreshCatalogWhenDue(): void { this.catalogDiscovery.refreshCatalogWhenDue(); }
}
