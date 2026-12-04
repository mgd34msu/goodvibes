import type { ProviderRuntimeMetadataDeps, RegistrableProvider } from './interface.js';
import { logger } from '../utils/logger.js';
import { summarizeError } from '../utils/error-display.js';
import { revealOrNull } from '../security/secret.js';
import type { DiscoveredServer } from '../discovery/scanner.js';
import type { RuntimeEventBus } from '../runtime/events/index.js';
import { emitProvidersChanged, emitProviderWarning } from '../runtime/emitters/index.js';
import { loadCustomProviders, watchCustomProviders, type CustomProviderFileSkip } from './custom-loader.js';
import type { FeatureFlagManager } from '../runtime/feature-flags/index.js';
import type { LocalContextReadings } from './local-context-ingestion.js';
import type { ProviderCapabilityRegistry } from './capabilities.js';
import { diffCustomModels } from './registry-models.js';
import { getProviderModelsCachePath } from './live-model-discovery.js';
import type { ModelDefinition } from './registry-types.js';

/** What one custom-provider load reports: its warnings and the model names it added, removed or changed. */
export interface CustomProviderLoadResult {
  warnings: string[];
  added: string[];
  removed: string[];
  updated: string[];
}

/** Options accepted by `initCustomProviders`. */
export interface InitCustomProvidersOptions {
  /**
   * The local servers a scan saved, to register once the custom providers
   * have loaded (so a saved server cannot take a custom provider's name),
   * unless another registration of discovered servers came first. `ready()`
   * resolves after it, so every command that waits for the registry knows a
   * scanned model saved as the default.
   */
  readonly restoreDiscovered?: (() => readonly DiscoveredServer[]) | undefined;
}

/** Collaborators needed by custom provider loading, stored-key tracking, and file watching. */
export interface CustomProvidersControllerDeps {
  readonly secretsManager: ProviderRuntimeMetadataDeps['secretsManager'];
  readonly featureFlags: Pick<FeatureFlagManager, 'isEnabled'> | null;
  readonly localContextIngestion: LocalContextReadings;
  readonly capabilityRegistry: ProviderCapabilityRegistry;
  readonly runtimeBus: RuntimeEventBus | null;
  getCustomProvidersDir(): string;
  getPersistenceRoot(): string;
  listProviderNames(): Iterable<string>;
  getCatalogBuiltins(): ModelDefinition[];
  registerProvider(provider: RegistrableProvider): void;
  removeCustomProvider(name: string): void;
  setCustomProviderConfigs(configs: ReadonlyArray<{ readonly name: string; readonly baseURL: string }>): void;
  invalidateModelRegistry(): void;
  getDiscoveredRegistrations(): number;
  registerDiscoveredProviders(servers: DiscoveredServer[]): void;
}

/**
 * Owns custom provider file loading (serialized with a coalesced follow-up),
 * stored-key change detection, directory watching with terminal drain, and
 * startup readiness.
 */
export class CustomProvidersController {
  /**
   * Providers the custom-provider loader put in `providers`, by name. A reload
   * that no longer lists a name removes it.
   */
  private readonly customProviderNames = new Set<string>();
  /** Each custom provider's `displayName`, by provider name; a model reference may name a provider by it. */
  private customProviderDisplayNames = new Map<string, string>();
  private customModels: ModelDefinition[] = [];
  private lastCustomSkips: readonly CustomProviderFileSkip[] = [];
  /** The stored keys the last custom load read for files whose key variable was not set, by name. */
  private customStoredKeys = new Map<string, string | null>();
  private customLoadInFlight: Promise<CustomProviderLoadResult> | null = null;
  private customLoadQueued: Promise<CustomProviderLoadResult> | null = null;
  private _watcher: ReturnType<typeof watchCustomProviders> | undefined;
  private readonly _watcherDrains = new Set<Promise<void>>();
  private _watcherFailed = false;
  private _watcherGeneration = 0;
  private _watchingClosed: Promise<void> | undefined;
  private _readyPromise: Promise<void> | null = null;

  constructor(private readonly deps: CustomProvidersControllerDeps) {}

  getModels(): readonly ModelDefinition[] {
    return this.customModels;
  }

  getProviderNames(): ReadonlySet<string> {
    return this.customProviderNames;
  }

  getDisplayName(name: string): string | undefined {
    return this.customProviderDisplayNames.get(name);
  }

  getDisplayNames(): ReadonlyMap<string, string> {
    return this.customProviderDisplayNames;
  }

  /**
   * Returns a promise that resolves when the initial custom provider load
   * completes. Callers can await this before looking up a custom registryKey.
   */
  ready(): Promise<void> {
    return this._readyPromise ?? Promise.resolve();
  }

  /** The provider files the last custom load left out, each with what to change in it. */
  customProviderSkips(): readonly CustomProviderFileSkip[] {
    return this.lastCustomSkips;
  }

  /**
   * Load custom providers from the configured providers directory and merge them
   * into the live model registry. Returns any warnings collected during loading.
   * Call this after construction to populate custom providers.
   *
   * One load runs at a time. A call while one runs gets the single follow-up
   * load that starts, reading the files afresh, once the running one settles;
   * every call made meanwhile shares that follow-up. A slower load of older
   * file content can therefore never commit after a newer one.
   */
  loadCustomProviders(): Promise<CustomProviderLoadResult> {
    const running = this.customLoadInFlight;
    if (!running) return this.startCustomLoad();
    this.customLoadQueued ??= running.then(() => undefined, () => undefined).then(() => {
      this.customLoadQueued = null;
      return this.startCustomLoad();
    });
    return this.customLoadQueued;
  }

  private async readStoredKey(name: string): Promise<string | null> {
    try {
      return revealOrNull(await this.deps.secretsManager.get(name), 'dispatch');
    } catch {
      return null;
    }
  }

  /** True when a stored key a custom provider read at its last load now reads differently. */
  async customStoredKeysChanged(): Promise<boolean> {
    for (const [name, value] of this.customStoredKeys) {
      if (process.env[name]) continue;
      if (await this.readStoredKey(name) !== value) return true;
    }
    return false;
  }

  private startCustomLoad(): Promise<CustomProviderLoadResult> {
    const run = this.runCustomLoad();
    this.customLoadInFlight = run;
    const settle = (): void => {
      if (this.customLoadInFlight === run) this.customLoadInFlight = null;
    };
    run.then(settle, settle);
    return run;
  }

  private async runCustomLoad(): Promise<CustomProviderLoadResult> {
    // A file may not replace a built-in or runtime provider; names a previous
    // custom load registered stay reloadable.
    const reservedNames = new Set([...this.deps.listProviderNames()].filter((name) => !this.customProviderNames.has(name)));
    // Each stored key a file's key variable was read from, so a later store of it reloads the providers.
    const storedKeysRead = new Map<string, string | null>();
    const result = await loadCustomProviders({
      providersDir: this.deps.getCustomProvidersDir(),
      reservedNames,
      ingestContextWindows: this.deps.featureFlags?.isEnabled('local-provider-context-ingestion') ?? false,
      contextIngestion: this.deps.localContextIngestion,
      modelsCachePath: (name) => getProviderModelsCachePath(this.deps.getPersistenceRoot(), name),
      storedKey: async (name) => {
        const value = await this.readStoredKey(name);
        storedKeysRead.set(name, value);
        return value;
      },
    });
    this.customStoredKeys = storedKeysRead;
    const diff = diffCustomModels(this.customModels, result.models, this.deps.getCatalogBuiltins());
    const warnings = [...result.warnings, ...diff.collisionWarnings];
    this.lastCustomSkips = result.skipped;

    // A single misconfigured provider is skipped with a warning, not an abort of the rest.
    const loadedNames = new Set<string>();
    for (const { provider } of result.providers) {
      try {
        this.deps.registerProvider(provider);
        this.customProviderNames.add(provider.name);
        loadedNames.add(provider.name);
      } catch (err) {
        warnings.push(`[registry] Custom provider '${provider.name}' rejected at registration: ${summarizeError(err)}`);
      }
    }
    // A provider whose file was deleted or renamed is no longer offered. A
    // file can never hold a built-in's name (`reservedNames`), so nothing is
    // restored in its place.
    for (const name of [...this.customProviderNames]) {
      if (loadedNames.has(name)) continue;
      this.customProviderNames.delete(name);
      this.deps.removeCustomProvider(name);
    }

    this.customModels = result.models;
    this.customProviderDisplayNames = new Map(result.providers
      .filter(({ provider }) => loadedNames.has(provider.name))
      .map(({ provider, config }) => [provider.name, config.displayName]));
    this.deps.setCustomProviderConfigs(result.providers.map(({ config }) => config));
    this.deps.invalidateModelRegistry();

    return { warnings, added: diff.added, removed: diff.removed, updated: diff.updated };
  }

  /**
   * Start watching the configured providers directory for file changes.
   * On change, reloads custom providers and emits typed provider runtime events.
   * Safe to call multiple times, stops the previous watcher first.
   */
  startWatching(runtimeBus: RuntimeEventBus | null = null): void {
    if (this._watchingClosed) throw new Error('Provider watcher ownership is closed.');
    const generation = ++this._watcherGeneration;
    this.stopWatcher();
    const providersDir = this.deps.getCustomProvidersDir();
    if (this._watchingClosed) throw new Error('Provider watcher ownership is closed.');
    if (generation !== this._watcherGeneration) return;
    this._watcher = watchCustomProviders(runtimeBus, async () => {
      const result = await this.loadCustomProviders();
      for (const msg of result.warnings) {
        if (runtimeBus) {
          emitProviderWarning(runtimeBus, {
            sessionId: 'system',
            traceId: `providers:warning:${Date.now()}`,
            source: 'provider-registry',
          }, { message: msg });
        }
      }
      if (runtimeBus) {
        emitProvidersChanged(runtimeBus, {
          sessionId: 'system',
          traceId: `providers:changed:${Date.now()}`,
          source: 'provider-registry',
        }, {
          added: result.added,
          removed: result.removed,
          updated: result.updated,
        });
      }
    }, providersDir);
  }

  /** Stop admission without waiting for reloads. A later startWatching() may restart. */
  stopWatching(): void {
    ++this._watcherGeneration;
    this.stopWatcher();
  }

  private stopWatcher(): void {
    const watcher = this._watcher;
    this._watcher = undefined;
    if (!watcher) return;
    let settled!: () => void;
    const drain = new Promise<void>((resolve) => { settled = resolve; });
    // Publish the old generation before native close can reenter the registry.
    this._watcherDrains.add(drain);
    void watcher.closeAndDrain().then(settled, () => {
      this._watcherFailed = true;
      settled();
    });
    void drain.then(() => { this._watcherDrains.delete(drain); });
  }

  /**
   * Terminal watcher shutdown: fence restart and await all admitted reloads,
   * including generations previously stopped by stopWatching(). Failures reject
   * after settlement; repeated calls return the same promise. Does not close
   * other registry services or own direct loadCustomProviders() calls.
   * A reload callback may request shutdown, but must not await its own drain.
   */
  closeWatching(): Promise<void> {
    if (this._watchingClosed) return this._watchingClosed;
    let resolve!: () => void;
    let reject!: (error: unknown) => void;
    this._watchingClosed = new Promise<void>((ok, no) => { resolve = ok; reject = no; });
    this.stopWatching();
    void Promise.all([...this._watcherDrains]).then(() => {
      if (this._watcherFailed) {
        reject(new Error('Provider registry watcher drain failed.'));
      } else resolve();
    }, reject);
    return this._watchingClosed;
  }

  /** Kick off async custom provider loading. Called once from bootstrap-owned construction. */
  initCustomProviders(options: InitCustomProvidersOptions = {}): void {
    const generation = this.deps.getDiscoveredRegistrations();
    const restoreDiscovered = (): void => {
      if (!options.restoreDiscovered || this.deps.getDiscoveredRegistrations() !== generation) return;
      try {
        const servers = options.restoreDiscovered();
        if (servers.length > 0) this.deps.registerDiscoveredProviders([...servers]);
      } catch (error) {
        logger.warn('[registry] Saved local servers could not be registered', { error: summarizeError(error) });
      }
    };
    this._readyPromise = this.loadCustomProviders()
      .then((result) => {
        // To the log, not console.warn (it corrupts the TUI); a file left out is
        // also announced once to the owner (runtime-graph.ts, customProviderSkips).
        for (const warning of result.warnings) logger.warn(warning);
        // Invalidate the capability cache so custom providers' self-declared
        // capabilities are reflected in subsequent getCapabilityForModel calls.
        this.deps.capabilityRegistry.invalidate();
        restoreDiscovered();
        this._readyPromise = null;
      })
      .catch((err) => {
        // Not console.warn: it corrupts the TUI. The logger and the provider
        // warning event reach the operator without it.
        restoreDiscovered();
        this._readyPromise = null;
        const message = `[registry] Custom providers could not be loaded: ${summarizeError(err)}. Their keys will report as not in the registry until a reload succeeds.`;
        logger.warn(message);
        if (this.deps.runtimeBus) {
          emitProviderWarning(this.deps.runtimeBus, { sessionId: 'system', traceId: `providers:warning:${Date.now()}`, source: 'provider-registry' }, { message });
        }
      });
  }
}
