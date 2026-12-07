import { isDeepStrictEqual } from 'node:util';
import { providerDisplayLabel } from './provider-labels.js';
import type { LLMProvider } from './interface.js';
import { logger } from '../utils/logger.js';
import type {
  ModelCapabilityFactsSource,
  ProviderCapability,
  ProviderCapabilityRegistry,
  RequestProfile,
  RouteExplanation,
} from './capabilities.js';
import { getConfiguredModelId } from '../config/index.js';
import type { RuntimeEventBus } from '../runtime/events/index.js';
import { emitModelChanged } from '../runtime/emitters/index.js';
import { nextProviderHealthChange } from './provider-health.js';
import type { CatalogModel } from './model-catalog.js';
import { CATALOG_PROVIDER_NAME_ALIASES } from './builtin-registry.js';
import type { ModelLimitsService } from './model-limits.js';
import { knownFallbackContextWindow } from './context-window-fallback.js';
import { findFamilyReasoningEffortSpec, resolveReasoningEffortSpec } from './reasoning-effort-families.js';
import { ContextWindowOverrideStore, getContextWindowOverridesPath, type LearnedContextWindow } from './context-window-overrides.js';
import { CatalogContextWindowResolver } from './context-window-catalog.js';
import { splitModelRegistryKey } from './registry-helpers.js';
import { buildModelRegistry, findModelDefinition, findModelDefinitionForProvider } from './registry-models.js';
import { resolveModelReference } from './model-id-resolution.js';
import { ConfiguredModelFollower } from './registry-configured-model.js';
import type { ModelDefinition, ProviderRegistryOptions } from './registry-types.js';

/** Collaborators needed by model registry caching, active selection, context-window resolution, and route capabilities. */
export interface ModelSelectionDeps {
  readonly providers: ReadonlyMap<string, LLMProvider>;
  readonly configManager: ProviderRegistryOptions['configManager'];
  readonly capabilityRegistry: ProviderCapabilityRegistry;
  readonly modelLimitsService: ModelLimitsService;
  readonly runtimeBus: RuntimeEventBus | null;
  readonly contextWindowsFile: ProviderRegistryOptions['contextWindows'];
  getPersistenceRoot(): string;
  tryGetProvider(name: string): LLMProvider | undefined;
  requireProvider(id: string): LLMProvider;
  listProviders(): readonly LLMProvider[];
  listModels(): ModelDefinition[];
  isDiscoveredProvider(name: string): boolean;
  getCatalogModels(): readonly CatalogModel[];
  getCustomModels(): readonly ModelDefinition[];
  getRuntimeModels(): readonly ModelDefinition[];
  getProviderNativeModels(): readonly ModelDefinition[];
  getSyntheticBuiltins(): ModelDefinition[];
  getCatalogBuiltins(): ModelDefinition[];
  getDiscoveredModels(): readonly ModelDefinition[];
  getSuppressedCatalogModelRegistryKeys(): Set<string>;
  getCustomProviderDisplayName(name: string): string | undefined;
  getCustomProviderDisplayNames(): ReadonlyMap<string, string>;
}

/**
 * Owns the cached merged model registry, revision/invalidation and routing
 * waiters, context-window resolution and user/learned overrides, active model
 * selection and fallback synthesis, and model capability/route explanation.
 */
export class ModelSelectionController {
  private currentModelRegistryKey = '';
  private configuredModel!: ConfiguredModelFollower; // live `provider.model` view, re-read at use time
  private _cachedModelRegistry: ModelDefinition[] | null = null;
  private _modelRegistryRevision = 0;
  /** Callers of routingChanged waiting on the next change of the model registry. */
  private readonly _registryChangeWaiters = new Set<() => void>();
  /** Persisted per-model context-window overrides; lazy-constructed (needs persistence root). */
  private _contextWindowOverrideStore: ContextWindowOverrideStore | null = null;
  private readonly catalogWindows: CatalogContextWindowResolver;

  constructor(private readonly deps: ModelSelectionDeps) {
    this.catalogWindows = new CatalogContextWindowResolver(
      () => this.deps.getCatalogModels(),
      (name) => this.deps.isDiscoveredProvider(name),
      (name) => this.deps.providers.get(name),
      CATALOG_PROVIDER_NAME_ALIASES,
      (providerId, modelId) => {
        // One completed reading changes one window, not the entire registry.
        // Rebuilding every model here made the next keystroke repeat catalog work.
        if (this._cachedModelRegistry === null) return;
        let changed = false;
        const updated = this._cachedModelRegistry.map((model) => {
          if (model.provider !== providerId || model.id !== modelId) return model;
          const resolved = this.contextWindowOverrideStore().apply(this.catalogWindows.apply(model));
          // A completed identity lookup may leave the same fallback window.
          // Keep the catalog incarnation when no published model fact changed.
          if (isDeepStrictEqual(model, resolved)) return model;
          changed = true;
          return resolved;
        });
        if (changed) {
          this._cachedModelRegistry = updated;
          this._modelRegistryRevision++;
        }
      },
    );
  }

  /**
   * Read `provider.model` once builtins are registered so a bare model id
   * resolves against the real registry.
   */
  initializeConfiguredModel(): void {
    this.configuredModel = new ConfiguredModelFollower({
      readConfiguredModel: () => getConfiguredModelId(this.deps.configManager),
      listModelCandidates: () => this.deps.listModels().map((m) => ({ id: m.id, provider: m.provider, registryKey: m.registryKey })),
      runtimeBus: this.deps.runtimeBus,
    });
    this.currentModelRegistryKey = this.configuredModel.initialRegistryKey();
  }

  noteModelConfigurationChanged(): void {
    this.configuredModel.configurationChanged();
    this._modelRegistryRevision += 1;
  }

  setCustomProviders(configs: ReadonlyArray<{ readonly name: string; readonly baseURL: string }>): void {
    this.catalogWindows.setCustomProviders(configs);
  }

  /**
   * What the router knows of a model (its context, output cap, reasoning) read first from the model's own
   * definition, the one the Models list and the picker show (a provider file of your own, a discovered server, the
   * catalog's row as a definition), then from the catalog for a field the definition does not carry. So "why
   * requests go there" and the Models tab state the same context and reasoning for a model.
   */
  modelFactsSource(catalog: ModelCapabilityFactsSource | undefined): ModelCapabilityFactsSource {
    return (providerId, modelId) => {
      const fromCatalog = catalog?.(providerId, modelId);
      let definition: ModelDefinition | undefined;
      try { definition = findModelDefinition(`${providerId}:${modelId}`, this.getModelRegistry()); } catch { definition = undefined; }
      if (!definition) return fromCatalog;
      const output = definition.tokenLimits?.maxOutputTokens;
      return {
        ...fromCatalog,
        ...(definition.contextWindow > 0 ? { maxContextTokens: definition.contextWindow } : {}),
        ...(output !== undefined && output > 0 ? { maxOutputTokens: output } : {}),
        reasoningControls: definition.capabilities.reasoning,
      };
    };
  }

  /** Value-free registration/catalog incarnation for owned asynchronous proposal work. */
  getModelRegistryRevision(): number {
    return this._modelRegistryRevision;
  }

  invalidateModelRegistry(): void {
    this._cachedModelRegistry = null;
    this._modelRegistryRevision++;
    // A model's definition changed: what the router knows of it is read again (modelFactsSource).
    this.deps.capabilityRegistry.invalidate();
    for (const wake of [...this._registryChangeWaiters]) wake();
  }

  /**
   * Resolves the next time something a route is chosen from changes: the
   * models or providers registered (a key, a sign-in, a provider file, a model
   * list read again) or a provider's recorded health (a call that failed or
   * succeeded, a hold that ended). Rejects with the signal's reason when it
   * aborts first. What waits for a route that did not exist reads again then.
   */
  routingChanged(signal?: AbortSignal): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      if (signal?.aborted) { reject(signal.reason); return; }
      const stopHealth = new AbortController();
      const finish = (): void => {
        this._registryChangeWaiters.delete(wake);
        signal?.removeEventListener('abort', aborted);
        stopHealth.abort();
      };
      const wake = (): void => { finish(); resolve(); };
      const aborted = (): void => { finish(); reject(signal?.reason); };
      this._registryChangeWaiters.add(wake);
      signal?.addEventListener('abort', aborted, { once: true });
      nextProviderHealthChange(stopHealth.signal).then(wake, () => { /* stopped: this wait already ended */ });
    });
  }

  getModelRegistry(): ModelDefinition[] {
    if (this._cachedModelRegistry !== null) return this._cachedModelRegistry;
    // One read of the overrides file for the whole list, not one stat per model.
    const applyOverrides = this.contextWindowOverrideStore().snapshot();
    this._cachedModelRegistry = buildModelRegistry({
      customModels: this.deps.getCustomModels(),
      runtimeModels: this.deps.getRuntimeModels(),
      providerNativeModels: this.deps.getProviderNativeModels(),
      syntheticModels: this.deps.getSyntheticBuiltins(),
      catalogModels: this.deps.getCatalogBuiltins(),
      discoveredModels: this.deps.getDiscoveredModels(),
      suppressedCatalogRegistryKeys: this.deps.getSuppressedCatalogModelRegistryKeys(),
    }).map((model) => {
      const resolved = applyOverrides(this.catalogWindows.apply(model));
      // A model a server on this computer or your own network serves is marked local (modelPriceTier: never "paid").
      return this.catalogWindows.isLocalProvider(resolved.provider) ? { ...resolved, local: true } : resolved;
    });
    return this._cachedModelRegistry;
  }

  private contextWindowOverrideStore(): ContextWindowOverrideStore {
    this._contextWindowOverrideStore ??= new ContextWindowOverrideStore(
      this.deps.contextWindowsFile?.path ?? getContextWindowOverridesPath(this.deps.getPersistenceRoot()),
      { writes: this.deps.contextWindowsFile?.writes ?? true },
    );
    return this._contextWindowOverrideStore;
  }

  /**
   * The daemon changed a model's context window size (its `context-windows` notice): the file is read again and every
   * model's window worked out again, so the next turn uses the new size (terminal-shell context-windows-follow.ts).
   */
  contextWindowsChanged(): void {
    this._contextWindowOverrideStore?.reload();
    this.invalidateModelRegistry();
  }

  /** Return the provider responsible for a model, a registryKey, or a bare id resolved via the shared resolver. */
  getForModel(modelId: string, provider?: string): LLMProvider {
    const registry = this.getModelRegistry();
    // findModelDefinitionForProvider already resolves bare ids when a provider is given.
    const resolvedModelId = !provider ? resolveModelReference(modelId, registry) : modelId;
    const def = provider
      ? findModelDefinitionForProvider(resolvedModelId, provider, registry, CATALOG_PROVIDER_NAME_ALIASES)
      : findModelDefinition(resolvedModelId, registry);
    if (!def) {
      // A model of a provider that is not registered: say so, and how to choose another.
      const named = provider ?? (modelId.includes(':') ? modelId.slice(0, modelId.indexOf(':')) : undefined);
      if (named !== undefined && this.resolveProviderReference(named) === undefined) {
        throw new Error(this.unregisteredModelMessage(provider && !modelId.startsWith(`${provider}:`) ? `${provider}:${modelId}` : modelId));
      }
      if (provider) throw new Error(`No model '${modelId}' for provider '${provider}' in registry.`);
      throw new Error(`No model '${modelId}' in registry.`);
    }
    return this.deps.requireProvider(provider ?? def.provider);
  }

  /** Host-owned complete ID inventory for browser catalog alignment; no provider/model values leave this boundary. */
  captureProviderCatalogIds(): {
    readonly providerIds: readonly string[];
    readonly catalogProviderIds: readonly string[];
    readonly assertCurrent: () => void;
  } {
    const models = this.deps.listModels();
    const revision = this._modelRegistryRevision;
    const providers = [...this.deps.providers.entries()];
    const readProviderId = (model: ModelDefinition): string => {
      const descriptor = Object.getOwnPropertyDescriptor(model, 'provider');
      if (!descriptor || !('value' in descriptor) || typeof descriptor.value !== 'string') {
        throw new Error('Provider catalog source unavailable.');
      }
      return descriptor.value;
    };
    const modelOwners = [...models];
    const modelProviderIds = modelOwners.map(readProviderId);
    const catalogProviderIds = Object.freeze([...new Set(modelProviderIds)]);
    const providerIds = Object.freeze([...new Set([...providers.map(([id]) => id), ...catalogProviderIds])]);
    return {
      providerIds,
      catalogProviderIds,
      assertCurrent: () => {
        if (this._modelRegistryRevision !== revision || this.deps.listModels() !== models || this.deps.providers.size !== providers.length
          || providers.some(([id, owner]) => this.deps.providers.get(id) !== owner)
          || models.length !== modelProviderIds.length || models.some((model, index) => model !== modelOwners[index] || readProviderId(model) !== modelProviderIds[index])) {
          throw new Error('Provider catalog source changed.');
        }
      },
    };
  }

  /** Only the models the user can switch to. */
  getSelectableModels(): ModelDefinition[] {
    return this.getModelRegistry().filter((m) => m.selectable);
  }

  /** Currently active model definition. Follows a `provider.model` write made after startup. */
  getCurrentModel(): ModelDefinition {
    const previous = this.currentModelRegistryKey;
    this.currentModelRegistryKey = this.configuredModel.adopt(previous);
    if (previous !== this.currentModelRegistryKey) this._modelRegistryRevision += 1;
    const registry = this.getModelRegistry();
    const def = findModelDefinition(this.currentModelRegistryKey, registry);
    if (def) return def;
    // `Ollama:x` and `ollama:x` name the same provider: the provider half is
    // resolved by id or display name without regard to case.
    const canonical = this.canonicalModelKey(this.currentModelRegistryKey);
    if (canonical !== null && canonical !== this.currentModelRegistryKey) {
      this.currentModelRegistryKey = canonical;
      this._modelRegistryRevision += 1;
      const resolved = findModelDefinition(canonical, registry);
      if (resolved) return resolved;
    }
    const fallback = this.buildConfiguredModelFallback(this.currentModelRegistryKey);
    if (fallback) return fallback;
    // The selection names no registered provider (a scanned server that is gone, a typo). Reading
    // it must not stop the program: the definition says so, and a request to it fails with
    // unregisteredModelMessage (getForModel), which says how to choose another.
    return this.unregisteredModelDefinition(this.currentModelRegistryKey);
  }

  /** Whether `getCurrentModel()` names a model of a provider that is not registered. */
  isUnregisteredModel(model: Pick<ModelDefinition, 'provider'>): boolean {
    return !this.deps.providers.has(model.provider);
  }

  /** The name a provider is shown by: a custom provider's own `displayName`, else the built-in label. */
  providerDisplayName(name: string): string {
    return this.deps.getCustomProviderDisplayName(name)?.trim() || providerDisplayLabel(name);
  }

  private unregisteredModelDefinition(registryKey: string): ModelDefinition {
    const separator = registryKey.indexOf(':');
    const providerId = separator > 0 ? registryKey.slice(0, separator) : registryKey;
    const modelId = separator > 0 ? registryKey.slice(separator + 1) : registryKey;
    return {
      id: modelId,
      provider: providerId,
      registryKey,
      displayName: modelId,
      description: this.unregisteredModelMessage(registryKey),
      capabilities: { toolCalling: false, codeEditing: false, reasoning: false, multimodal: false },
      contextWindow: knownFallbackContextWindow(providerId, modelId),
      contextWindowProvenance: 'fallback', contextWindowOrigin: { kind: 'family_default' },
      selectable: false,
      tier: 'standard',
    };
  }

  /**
   * The registered provider a model reference's provider half names: its id
   * exactly, a catalog alias, or, without regard to case, a provider id or a
   * custom provider's display name (a scanned server's name is its display
   * name, such as `Ollama` or `LM Studio`). Undefined when it names none, or
   * when the case-blind match is ambiguous.
   */
  resolveProviderReference(reference: string): string | undefined {
    const wanted = reference.trim();
    if (!wanted) return undefined;
    if (this.deps.providers.has(wanted)) return wanted;
    const aliased = CATALOG_PROVIDER_NAME_ALIASES[wanted];
    if (aliased !== undefined && this.deps.providers.has(aliased)) return aliased;
    const lowered = wanted.toLowerCase();
    const byId = [...this.deps.providers.keys()].filter((name) => name.toLowerCase() === lowered);
    if (byId.length === 1) return byId[0];
    if (byId.length > 1) return undefined;
    const byDisplayName = [...this.deps.getCustomProviderDisplayNames()]
      .filter(([name, displayName]) => this.deps.providers.has(name) && displayName.trim().toLowerCase() === lowered)
      .map(([name]) => name);
    return byDisplayName.length === 1 ? byDisplayName[0] : undefined;
  }

  /** `registryKey` with its provider half replaced by the registered provider it names, or null when it names none. */
  canonicalModelKey(registryKey: string): string | null {
    const separator = registryKey.indexOf(':');
    if (separator <= 0) return null;
    const provider = this.resolveProviderReference(registryKey.slice(0, separator));
    return provider === undefined ? null : `${provider}:${registryKey.slice(separator + 1)}`;
  }

  /**
   * Why a model reference cannot be used and how to choose another: its
   * provider half names no registered provider. Lists the registered ones.
   */
  unregisteredModelMessage(registryKey: string): string {
    const separator = registryKey.indexOf(':');
    const provider = separator > 0 ? registryKey.slice(0, separator) : registryKey;
    const registered = this.deps.listProviders().map((candidate) => candidate.name).filter((name) => name !== 'decision-router');
    return [
      `The model '${registryKey}' cannot be used: no registered provider is named '${provider}'.`,
      `Registered providers: ${registered.join(', ') || 'none'}.`,
      'Choose another model with /model, or on the command line with `models use <provider>:<model>` (`models` lists them).',
      'A model server found on this computer is registered from the saved scan; if it is not running or has moved, start it and find it again ("Find model servers on this computer" in Models and providers).',
    ].join(' ');
  }

  /**
   * Synthesize a minimal model definition for the configured registryKey when
   * the catalog-backed registry hasn't materialized it yet. Resolves when
   * `providerId` is a registered provider; otherwise returns null.
   */
  private buildConfiguredModelFallback(registryKey: string): ModelDefinition | null {
    let providerId: string;
    let resolvedModelId: string;
    try {
      ({ providerId, resolvedModelId } = splitModelRegistryKey(registryKey));
    } catch {
      return null;
    }
    const provider = this.deps.tryGetProvider(providerId);
    if (!provider) return null;
    const familySpec = findFamilyReasoningEffortSpec(resolvedModelId);
    const hasReasoning = familySpec !== undefined && familySpec.kind !== 'unavailable';
    const reasoningEffort = hasReasoning ? resolveReasoningEffortSpec({ provider: providerId, modelId: resolvedModelId, spec: familySpec }) : undefined;
    return this.contextWindowOverrideStore().apply({
      id: resolvedModelId,
      provider: providerId,
      registryKey: `${providerId}:${resolvedModelId}`,
      displayName: resolvedModelId,
      description: `${resolvedModelId}, the configured model; no model list names it yet.`,
      capabilities: { toolCalling: true, codeEditing: true, reasoning: hasReasoning, multimodal: false },
      contextWindow: knownFallbackContextWindow(providerId, resolvedModelId),
      contextWindowProvenance: 'fallback', contextWindowOrigin: { kind: 'family_default' },
      selectable: true,
      tier: 'standard',
      ...(reasoningEffort ? { reasoningEffort } : {}),
    });
  }

  setModelContextCap(registryKey: string, cap: number, onNotSaved?: (reason: string) => void): void {
    if (!this.contextWindowOverrideStore().set(registryKey, cap, onNotSaved)) {
      logger.warn('[registry] setModelContextCap: rejecting invalid cap', { registryKey, cap });
      onNotSaved?.('not a whole number of tokens within the supported range');
      return;
    }
    this.invalidateModelRegistry();
  }

  clearModelContextCap(registryKey: string): boolean {
    const existed = this.contextWindowOverrideStore().clear(registryKey);
    if (existed) this.invalidateModelRegistry();
    return existed;
  }

  getModelContextCap(registryKey: string): number | null {
    return this.contextWindowOverrideStore().get(registryKey);
  }

  getObservedContextWindow(registryKey: string): number | null {
    return this.contextWindowOverrideStore().getObserved(registryKey);
  }

  recordContextWindowRejection(registryKey: string, rejectedAtTokens: number): void {
    this.contextWindowOverrideStore().recordRejection(registryKey, rejectedAtTokens);
    this.invalidateModelRegistry();
  }

  recordContextWindowAccepted(registryKey: string, acceptedInputTokens: number): boolean {
    const changed = this.contextWindowOverrideStore().recordAccepted(registryKey, acceptedInputTokens);
    if (changed) this.invalidateModelRegistry();
    return changed;
  }

  onContextWindowLearned(listener: (learned: LearnedContextWindow) => void): () => void {
    return this.contextWindowOverrideStore().onLearned(listener);
  }

  reconcileObservedContextWindow(registryKey: string, successfulInputTokens: number): void {
    const model = (): ModelDefinition | undefined => {
      const definition = findModelDefinition(registryKey, this.getModelRegistry());
      // A resolved OpenRouter ceiling can be smaller than a raw registry
      // estimate; success must be compared with the number callers use.
      return definition ? { ...definition, contextWindow: this.deps.modelLimitsService.getContextWindowForModel(definition) } : undefined;
    };
    if (this.contextWindowOverrideStore().reconcileSuccessfulInput(registryKey, successfulInputTokens, model)) {
      this.invalidateModelRegistry();
    }
  }

  /** Switch to a different model. Accepts a registryKey or a bare model id (resolved via the shared resolver). */
  setCurrentModel(modelReference: string): void {
    // Intent invalidates retained proposal readers, including failed/no-op and ABA switches.
    this._modelRegistryRevision += 1;
    const registryKey = resolveModelReference(modelReference, this.getModelRegistry());
    const def = findModelDefinition(registryKey, this.getModelRegistry());
    if (!def) throw new Error(`Model '${registryKey}' not found.`);
    if (!def.selectable) throw new Error(`Model '${registryKey}' is not selectable.`);
    const previousRegistryKey = this.currentModelRegistryKey;
    const previousProvider = splitModelRegistryKey(previousRegistryKey).providerId;
    this.configuredModel.noteExplicitSelection();
    // Store the registryKey for unambiguous future lookups
    this.currentModelRegistryKey = def.registryKey;
    if (this.deps.runtimeBus) {
      const traceId = `model:changed:${Date.now()}`;
      emitModelChanged(this.deps.runtimeBus, { sessionId: 'system', source: 'provider-registry', traceId }, {
        registryKey: this.currentModelRegistryKey,
        provider: def.provider ?? '',
        ...(previousRegistryKey !== this.currentModelRegistryKey
          ? { previous: { registryKey: previousRegistryKey, provider: previousProvider ?? '' } }
          : {}),
      });
    }
  }

  getCapabilityForModel(modelReference: string): ProviderCapability {
    const { providerId, resolvedModelId, provider } = this.resolveModelContext(modelReference);
    return this.deps.capabilityRegistry.getCapability(providerId, resolvedModelId, provider);
  }

  explainRoute(modelReference: string, profile: RequestProfile): RouteExplanation {
    const { providerId, resolvedModelId, provider } = this.resolveModelContext(modelReference);
    return this.deps.capabilityRegistry.getRouteExplanation(providerId, resolvedModelId, profile, provider);
  }

  /**
   * Resolve the provider identity and instance for a registryKey.
   * Shared by `getCapabilityForModel` and `explainRoute` to avoid duplication.
   */
  private resolveModelContext(modelReference: string): {
    providerId: string;
    resolvedModelId: string;
    provider: LLMProvider | undefined;
  } {
    const registry = this.getModelRegistry();
    const registryKey = resolveModelReference(modelReference, registry);
    const def = findModelDefinition(registryKey, registry);
    if (def) {
      return { providerId: def.provider, resolvedModelId: def.id, provider: this.deps.tryGetProvider(def.provider) };
    }
    throw new Error(`Model '${registryKey}' is not in registry.`);
  }
}
