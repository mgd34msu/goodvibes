import { DecisionRouterProvider } from './decision-router.js';
import { VirtualModelProvider, type VirtualModelDefinition } from './virtual-models.js';
import { buildFallbackModelDefinition } from './fallback-model.js';
import type { LLMProvider, ProviderRuntimeMetadataDeps, RegistrableProvider } from './interface.js';
import { logger } from '../utils/logger.js';
import { summarizeError } from '../utils/error-display.js';
import { recordProviderAdapterKind } from './adapter-kind.js';
import type { DiscoveredServer } from '../discovery/scanner.js';
import { createDiscoveredProvider } from './discovered-factory.js';
import { getDiscoveredTraits } from './discovered-traits.js';
import { getConfiguredApiKeys, resolveApiKeys } from '../config/index.js';
import type { RuntimeEventBus } from '../runtime/events/index.js';
import { emitProvidersChanged } from '../runtime/emitters/index.js';
import { builtinProviderNames } from './provider-names.js';
import { registerBuiltinProviders, CATALOG_PROVIDER_NAME_ALIASES, type ProviderRegistrar } from './builtin-registry.js';
import type { CacheHitTracker } from './cache-strategy.js';
import type { SubscriptionManager } from '../config/subscriptions.js';
import type { BenchmarkStore } from './model-benchmarks.js';
import type { CanonicalModel } from './synthetic.js';
import type { ProviderCapabilityRegistry } from './capabilities.js';
import { getGitHubCopilotTokenCachePath } from './github-copilot.js';
import { withRegistryKey } from './registry-helpers.js';
import { findModelDefinitionForProvider } from './registry-models.js';
import type { ModelDefinition, ProviderRegistryOptions, RuntimeProviderRegistration } from './registry-types.js';

/**
 * `status` names the provider a saved model reference resolves to from
 * builtinProviderNames() without building a registry (provider-names.ts); a
 * builtin added or renamed here without that list would make it answer wrong.
 */
function assertBuiltinProviderNames(registered: Iterable<string>): void {
  const expected = builtinProviderNames();
  const actual = new Set(registered);
  const missing = [...actual].filter((name) => !expected.has(name));
  const extra = [...expected].filter((name) => !actual.has(name));
  if (missing.length > 0 || extra.length > 0) {
    throw new Error(`provider-names.ts does not list the built-in providers: not listed ${missing.join(', ') || 'none'}; listed but not registered ${extra.join(', ') || 'none'}.`);
  }
}

/** A provider's own cleanup, logged and never thrown: a replaced or closing provider must not fail its caller. */
export async function disposeProvider(provider: LLMProvider): Promise<void> {
  try {
    await provider.dispose?.();
  } catch (error) {
    logger.warn('[registry] provider cleanup failed', { provider: provider.name, error: summarizeError(error) });
  }
}

/** A second registry receiving locally discovered servers from a host registry. */
export interface DiscoveredServerBorrower {
  registerDiscoveredProviders(servers: DiscoveredServer[]): void;
}

/** Route-state hooks accepted by `registerVirtualModel`. */
export interface VirtualModelRegistrationOptions {
  readonly readRouteState?: ((sessionId?: string) => Record<string, unknown>) | undefined;
  readonly writeRouteState?: ((virtualModelId: string, state: Record<string, unknown>, sessionId?: string) => void) | undefined;
}

/** Collaborators needed by builtin, credential, runtime, virtual, and discovered-server registration. */
export interface RegistryRegistrationDeps {
  readonly providers: Map<string, LLMProvider>;
  readonly configManager: ProviderRegistryOptions['configManager'];
  readonly subscriptionManager: Pick<SubscriptionManager, 'get' | 'getPending' | 'saveSubscription' | 'resolveAccessToken'>;
  readonly secretsManager: ProviderRuntimeMetadataDeps['secretsManager'];
  readonly cacheHitTracker: CacheHitTracker;
  readonly benchmarkStore: Pick<BenchmarkStore, 'getKnownBenchmarks'>;
  readonly capabilityRegistry: ProviderCapabilityRegistry;
  readonly runtimeBus: RuntimeEventBus | null;
  getPersistenceRoot(): string;
  register(provider: RegistrableProvider): void;
  admit(provider: LLMProvider, options: { readonly nativeModels: boolean }): void;
  requireProvider(providerName: string): LLMProvider;
  tryGetProvider(providerName: string): LLMProvider | undefined;
  listModels(): ModelDefinition[];
  getModelRegistry(): ModelDefinition[];
  getForModel(modelId: string, provider?: string): LLMProvider;
  getSyntheticCanonicalModels(): readonly CanonicalModel[];
  rebuildSyntheticCanonicalModels(): void;
  refreshModelsSoon(providerId: string): void;
  removeProviderNativeModels(providerName: string): void;
  invalidateModelRegistry(): void;
  customStoredKeysChanged(): Promise<boolean>;
  loadCustomProviders(): Promise<{ warnings: string[]; added: string[]; removed: string[]; updated: string[] }>;
  getCustomProviderNames(): ReadonlySet<string>;
}

/**
 * Owns builtin registration, live credential refresh, runtime/plugin providers,
 * programmable virtual models, fallback models, and locally discovered servers.
 */
export class RegistryRegistrationController {
  /**
   * The API key each builtin was last built with, by provider id (the same
   * names `apiKey(name)` is asked for). A credential refresh rebuilds only the
   * providers whose entry changed.
   */
  private builtinKeys: Readonly<Record<string, string>> = {};
  private credentialRefreshTail: Promise<void> = Promise.resolve();
  /** Settled once the first credential refresh has run (the boot one); resolved, never rejected. */
  private _credentialsResolved: Promise<void> | null = null;
  private readonly runtimeProviderNames = new Set<string>();
  private runtimeModels: ModelDefinition[] = [];
  private readonly runtimeCatalogSuppressedRegistryKeys = new Map<string, readonly string[]>();
  private readonly discoveredProviderNames = new Set<string>();
  /** The servers the last registerDiscoveredProviders call was given, verbatim. */
  private discoveredServers: readonly DiscoveredServer[] = [];
  private discoveredModels: ModelDefinition[] = [];
  /** How many times registerDiscoveredProviders ran; a restore from the scan cache yields to a newer registration. */
  private discoveredRegistrations = 0;
  /** Registries that hold this one's discovered servers (lendDiscoveredServers), given each new registration as it happens. */
  private readonly discoveryBorrowers = new Set<DiscoveredServerBorrower>();

  constructor(private readonly deps: RegistryRegistrationDeps) {}

  isRuntimeProvider(name: string): boolean {
    return this.runtimeProviderNames.has(name);
  }

  isDiscoveredProvider(name: string): boolean {
    return this.discoveredProviderNames.has(name);
  }

  getRuntimeModels(): readonly ModelDefinition[] {
    return this.runtimeModels;
  }

  getDiscoveredModels(): readonly ModelDefinition[] {
    return this.discoveredModels;
  }

  getDiscoveredRegistrations(): number {
    return this.discoveredRegistrations;
  }

  getSuppressedCatalogModelRegistryKeys(): Set<string> {
    return new Set([...this.runtimeCatalogSuppressedRegistryKeys.values()].flat());
  }

  /**
   * Construction registers every builtin with the environment's keys. A
   * credential refresh passes the resolved keys and the provider ids whose key
   * changed: only those are rebuilt and replaced, so every other provider keeps
   * its live model list, its Gemini tool-loop signatures, its warm caches and
   * its exchanged sessions.
   */
  registerBuiltins(refresh?: { readonly keys: Readonly<Record<string, string>>; readonly changed: ReadonlySet<string> }): void {
    if (!refresh) this.builtinKeys = getConfiguredApiKeys();
    const keys = this.builtinKeys;
    const apiKey = (name: string): string => keys[name] ?? '';
    // A plugin's runtime provider under a builtin's name stays in place.
    const replaceChanged = (provider: RegistrableProvider): void => {
      if (refresh?.changed.has(provider.name) && !this.runtimeProviderNames.has(provider.name)) {
        this.deps.register(provider);
      }
    };
    const registerDirect = (provider: RegistrableProvider): void => {
      this.deps.register(provider);
    };
    const registrar: ProviderRegistrar = refresh
      ? { register(provider: RegistrableProvider): void { replaceChanged(provider); } }
      : { register(provider: RegistrableProvider): void { registerDirect(provider); } };
    // The compat loop builds a provider only when this says it is missing.
    const hasProvider = refresh
      ? (name: string) => !refresh.changed.has(name)
      : (name: string) => this.deps.providers.has(name);
    registerBuiltinProviders(registrar, hasProvider, apiKey, {
      cacheHitTracker: this.deps.cacheHitTracker,
      resolveProvider: (providerName) => this.deps.requireProvider(providerName),
      getCatalogModels: () => this.deps.getSyntheticCanonicalModels(),
      getBenchmarks: (modelId) => this.deps.benchmarkStore.getKnownBenchmarks(modelId),
      githubCopilotTokenCachePath: getGitHubCopilotTokenCachePath(this.deps.getPersistenceRoot()),
      subscriptionManager: this.deps.subscriptionManager,
      runtimeBus: this.deps.runtimeBus,
      persistenceRoot: this.deps.getPersistenceRoot(),
      cachePolicy: this.deps.configManager, // cache.enabled / cache.stableTtl, read per request like their hit-rate siblings
      settings: this.deps.configManager, // cloudflare.accountId and cloudflare.aiGatewayId for the Cloudflare AI Gateway base URL
      refreshModels: (providerId) => this.deps.refreshModelsSoon(providerId),
    });
    if (!this.deps.providers.has('decision-router')) this.deps.register(new DecisionRouterProvider({
      settings: () => this.deps.configManager.get('provider.decisionRouter'),
      resolveTarget: (target) => {
        const definition = findModelDefinitionForProvider(target.model, target.provider, this.deps.getModelRegistry(), CATALOG_PROVIDER_NAME_ALIASES);
        if (!definition) throw new Error(`No model '${target.model}' for Decision Router provider '${target.provider}'.`);
        const provider = this.deps.getForModel(definition.registryKey, target.provider);
        return { provider, model: { ...definition, provider: provider.name, registryKey: `${provider.name}:${definition.id}` } };
      },
    }));
    if (!refresh) assertBuiltinProviderNames(this.deps.providers.keys());
  }

  /**
   * Live credential refresh: re-resolves every builtin key (env -> secrets
   * store) and replaces only the builtins whose key changed, so a key written
   * to the secrets store is usable in the SAME process and an unrelated secret
   * change replaces nothing. Runs at boot and on secrets changes.
   */
  async refreshProviderCredentials(): Promise<void> {
    // One refresh at a time, in call order: each reads the stores after the
    // previous one applied, so the last change is the one read last.
    const run = (): Promise<void> => this.applyResolvedCredentials();
    const result = this.credentialRefreshTail.then(run, run);
    this.credentialRefreshTail = result.then(() => undefined, () => undefined);
    this._credentialsResolved ??= this.credentialRefreshTail;
    return result;
  }

  /**
   * Resolves once every builtin carries the key a request would send: the
   * environment and every secret store the turn reads, applied by the first
   * credential refresh. Waits for the boot refresh when one started; starts
   * one when none did. Never rejects: a failed refresh leaves the environment's keys.
   */
  credentialsResolved(): Promise<void> {
    return this._credentialsResolved ?? this.refreshProviderCredentials().then(() => undefined, () => undefined);
  }

  private async applyResolvedCredentials(): Promise<void> {
    const resolved = await resolveApiKeys(this.deps.secretsManager);
    const previous = this.builtinKeys;
    const changed = new Set<string>();
    for (const name of new Set([...Object.keys(previous), ...Object.keys(resolved)])) {
      if ((previous[name] ?? '') !== (resolved[name] ?? '')) changed.add(name);
    }
    if (changed.size > 0) {
      this.builtinKeys = { ...resolved };
      this.rebuildBuiltins(changed);
    }
    // A provider from a providers file takes the key stored under its file's key variable: a key
    // stored (or changed) after its load reloads the files, so it is sent from now on.
    if (await this.deps.customStoredKeysChanged()) {
      const result = await this.deps.loadCustomProviders();
      if (this.deps.runtimeBus) {
        emitProvidersChanged(this.deps.runtimeBus, { sessionId: 'system', traceId: `providers:credentials:${Date.now()}`, source: 'provider-registry' }, {
          added: result.added, removed: result.removed, updated: [...new Set([...result.updated, ...this.deps.getCustomProviderNames()])],
        });
      }
    }
  }

  /** Replace the named builtins with ones built from the current keys and settings, and announce the change. */
  rebuildBuiltins(changed: ReadonlySet<string>): void {
    this.registerBuiltins({ keys: this.builtinKeys, changed });
    // Which failover groups have a callable backend follows the keys.
    this.deps.rebuildSyntheticCanonicalModels();
    this.deps.invalidateModelRegistry();
    const updated = [...changed].filter((name) => this.deps.providers.has(name));
    if (this.deps.runtimeBus && updated.length > 0) {
      emitProvidersChanged(this.deps.runtimeBus, { sessionId: 'system', traceId: `providers:credentials:${Date.now()}`, source: 'provider-registry' }, { added: [], removed: [], updated });
    }
  }

  /** Release what providers hold outside this process (Gemini's server-side cache resources). Call once at shutdown. */
  async disposeProviders(): Promise<void> {
    await Promise.all([...this.deps.providers.values()].map((provider) => disposeProvider(provider)));
  }

  /**
   * List a model of an already registered provider before any listing names it
   * (fallback-model.ts). Only the model is added: the provider keeps its owner,
   * so a builtin stays on the credential chain and a key from the secret store
   * still reaches it. A no-op for an unregistered provider or a listed model.
   */
  addFallbackModel(model: ModelDefinition): void {
    const provider = this.deps.tryGetProvider(model.provider);
    if (!provider) return;
    const registryKey = model.registryKey || `${model.provider}:${model.id}`;
    if (this.runtimeModels.some((entry) => entry.registryKey === registryKey)) return;
    this.runtimeModels = [...this.runtimeModels, withRegistryKey({ ...model, provider: provider.name, registryKey })];
    this.deps.capabilityRegistry.invalidate();
    this.deps.invalidateModelRegistry();
  }

  /**
   * Register a programmable virtual model (`virtual:<id>` or `<providerName>:<id>`)
   * that resolves each turn to a configured concrete provider, model, and effort,
   * optionally reading/persisting branch-scoped route state. Returns an unregister callback.
   */
  registerVirtualModel(
    def: VirtualModelDefinition,
    options?: VirtualModelRegistrationOptions,
  ): () => void {
    const providerName = def.providerName?.trim() || 'virtual';
    const existing = this.deps.providers.get(providerName);
    let virtualProvider: VirtualModelProvider;
    let ownedNewProvider = false;
    if (!existing) {
      virtualProvider = new VirtualModelProvider(providerName, {
        resolveTarget: ({ provider: targetProviderName, model: targetModelId }) => {
          const targetProvider = this.deps.tryGetProvider(targetProviderName);
          if (!targetProvider) {
            throw new Error(`Virtual model target provider "${targetProviderName}" is not registered.`);
          }
          const targetModel =
            this.deps.listModels().find((m) => m.provider === targetProviderName && m.id === targetModelId)
            ?? this.deps.listModels().find((m) => m.registryKey === `${targetProviderName}:${targetModelId}`)
            ?? buildFallbackModelDefinition(targetProviderName, targetModelId);
          return { provider: targetProvider, model: targetModel };
        },
        listModels: () => this.deps.listModels(),
      });
      ownedNewProvider = true;
    } else if (existing instanceof VirtualModelProvider) {
      virtualProvider = existing;
    } else {
      throw new Error(`Provider '${providerName}' is already registered as a non-virtual provider.`);
    }

    const removeDef = virtualProvider.addDefinition(
      def,
      options && (options.readRouteState || options.writeRouteState)
        ? {
            ...(options.readRouteState ? { readRouteState: options.readRouteState } : {}),
            ...(options.writeRouteState ? { writeRouteState: options.writeRouteState } : {}),
          }
        : undefined,
    );
    const modelDef: ModelDefinition = withRegistryKey({
      id: def.id.trim(),
      provider: providerName,
      registryKey: `${providerName}:${def.id.trim()}`,
      displayName: def.displayName?.trim() || def.id.trim(),
      description: def.description?.trim() || `Programmatic virtual model (${def.id.trim()})`,
      tier: 'standard',
      selectable: true,
      contextWindow: 128_000,
      capabilities: {
        toolCalling: true,
        codeEditing: true,
        multimodal: true,
        reasoning: true,
      },
    });
    const unregisterProvider = ownedNewProvider
      ? this.registerRuntimeProvider({ provider: virtualProvider, models: [modelDef], replace: true })
      : this.registerRuntimeProvider({ provider: virtualProvider, models: [modelDef], replace: true, appendModels: true });

    return () => {
      const removed = removeDef();
      if (!removed) return;
      if (virtualProvider.models.length === 0) {
        unregisterProvider();
      } else {
        if (this.deps.providers.get(providerName) !== virtualProvider || !this.runtimeProviderNames.has(providerName)) {
          return;
        }
        this.runtimeModels = this.runtimeModels.filter((m) => m.registryKey !== modelDef.registryKey);
        this.deps.removeProviderNativeModels(providerName);
        this.deps.admit(virtualProvider, { nativeModels: true });
        this.deps.capabilityRegistry.invalidate();
        this.deps.invalidateModelRegistry();
      }
    };
  }

  /** Register a runtime/plugin-owned provider + optional models; returns an unregister callback. */
  registerRuntimeProvider(registration: RuntimeProviderRegistration): () => void {
    const { provider, models = [], suppressCatalogModelRegistryKeys = [], replace = false, appendModels = false } = registration;
    if (this.deps.providers.has(provider.name) && !this.runtimeProviderNames.has(provider.name) && !replace) {
      throw new Error(`Provider '${provider.name}' is already registered.`);
    }
    // A plugin's models are the explicit `models` list below (this.runtimeModels);
    // the provider's own list is seeded too when it declares a model source.
    this.deps.admit(provider, { nativeModels: true });
    this.runtimeProviderNames.add(provider.name);
    if (this.discoveredProviderNames.delete(provider.name)) {
      this.discoveredModels = this.discoveredModels.filter((model) => model.provider !== provider.name);
    }
    const incoming = models.map((model) => withRegistryKey({
      ...model,
      provider: provider.name,
      registryKey: model.registryKey || `${provider.name}:${model.id}`,
    }));
    const incomingKeys = new Set(incoming.map((model) => model.registryKey));
    this.runtimeModels = [
      ...this.runtimeModels.filter((model) => appendModels
        ? !incomingKeys.has(model.registryKey)
        : model.provider !== provider.name),
      ...incoming,
    ];
    const keptSuppressions = appendModels ? this.runtimeCatalogSuppressedRegistryKeys.get(provider.name) ?? [] : [];
    this.runtimeCatalogSuppressedRegistryKeys.set(provider.name, [...new Set([...keptSuppressions, ...suppressCatalogModelRegistryKeys])]);
    this.deps.capabilityRegistry.invalidate();
    this.deps.invalidateModelRegistry();
    return () => {
      // Only the registration that is still live may remove it: a later
      // registration under the same name (a replace) belongs to its own owner.
      if (this.deps.providers.get(provider.name) !== provider || !this.runtimeProviderNames.has(provider.name)) return;
      this.deps.providers.delete(provider.name);
      this.runtimeProviderNames.delete(provider.name);
      this.runtimeModels = this.runtimeModels.filter((model) => model.provider !== provider.name);
      this.deps.removeProviderNativeModels(provider.name);
      recordProviderAdapterKind({ name: provider.name });
      this.runtimeCatalogSuppressedRegistryKeys.delete(provider.name);
      this.deps.capabilityRegistry.invalidate();
      this.deps.invalidateModelRegistry();
    };
  }

  /**
   * The locally discovered servers this registry currently holds.
   * This privileged in-process getter includes raw routing URLs, which may
   * contain private data. It is not a redacted catalog or wire projection.
   */
  listDiscoveredServers(): readonly DiscoveredServer[] {
    return this.discoveredServers;
  }

  /**
   * Keep `borrower`'s discovered servers the same as this registry's: now, and
   * at every later registration. Returns the call that stops lending.
   */
  lendDiscoveredServers(borrower: DiscoveredServerBorrower): () => void {
    this.discoveryBorrowers.add(borrower);
    if (this.discoveredServers.length > 0) borrower.registerDiscoveredProviders([...this.discoveredServers]);
    return () => { this.discoveryBorrowers.delete(borrower); };
  }

  /**
   * Register providers discovered by the local LLM scanner.
   * Clears previously discovered providers before re-registering.
   * Does not overwrite built-in or custom-loaded providers/models.
   */
  registerDiscoveredProviders(servers: DiscoveredServer[]): void {
    this.discoveredRegistrations += 1;
    this.discoveredServers = [...servers];
    for (const borrower of this.discoveryBorrowers) borrower.registerDiscoveredProviders([...servers]);
    // Unregister previously discovered providers (never clobbering a runtime provider that replaced one)
    for (const name of this.discoveredProviderNames) {
      if (this.runtimeProviderNames.has(name)) continue;
      this.deps.providers.delete(name);
      recordProviderAdapterKind({ name });
    }
    this.discoveredProviderNames.clear();
    this.discoveredModels = [];
    for (const server of servers) {
      // Skip if a non-discovered provider already holds this name
      if (this.deps.providers.has(server.name)) continue;
      // Skip servers with no models, defaultModel would be undefined
      if (server.models.length === 0) continue;

      const traits = getDiscoveredTraits(server.serverType);
      // The scanner's answer carries each model's window and output limit, so
      // its definitions below are the model list, not the provider's own.
      this.deps.admit(createDiscoveredProvider(server), { nativeModels: false });
      this.discoveredProviderNames.add(server.name);

      for (const modelId of server.models) {
        this.discoveredModels.push({
          id: modelId,
          provider: server.name,
          registryKey: `${server.name}:${modelId}`,
          displayName: modelId,
          description: `Discovered ${server.serverType} model`,
          capabilities: traits.modelCapabilities,
          ...(traits.reasoningEffort ? { reasoningEffort: traits.reasoningEffort } : {}),
          contextWindow: server.modelContextWindows?.[modelId] ?? 8192,
          ...(server.modelContextWindows?.[modelId] != null
            ? { contextWindowProvenance: 'provider_api' as const }
            : { contextWindowProvenance: 'fallback' as const }),
          ...(server.modelOutputLimits?.[modelId] != null
            ? { tokenLimits: { maxOutputTokens: server.modelOutputLimits[modelId] } }
            : {}),
          selectable: true,
          tier: 'standard',
        });
      }
    }
    this.deps.invalidateModelRegistry();
  }
}
