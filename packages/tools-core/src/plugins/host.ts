import { AsyncLocalStorage } from 'node:async_hooks';
import { join } from 'node:path';
import { assertSafeWorkspaceDir } from '@goodvibes/sandbox';
import {
  BundleActivationLoader,
  textsNobodyReads,
  unusableConditions,
  type ActivatedHookPackBundle,
  type ActivatedPolicyPackBundle,
  type ActivatedSkillBundle,
  type PluginHookStage,
} from './bundle-activation.ts';
import {
  emitPluginEvent,
  endHooks,
  hasPluginHooks,
  invokePluginCommand,
  invokePluginPanelAction,
  renderPluginPanel,
  runPluginHooks,
  sendPluginChannelMessage,
} from './host-dispatch.ts';
import {
  endPlugin,
  forgetPlugin,
  performPluginReload,
  performUnloadPlugin,
  unregisterActiveSynchronously,
  type PluginHostLifecycleContext,
} from './host-lifecycle.ts';
import { finishSwaps } from './bundle-swap.ts';
import { listInstalledBundles, validateBundleManifest, type BundleKind, type InstalledBundleReceipt } from './bundles.ts';
import { resolveConfinedInstallDir } from './confinement.ts';
import { DevPluginHotReloadWatcher } from './dev-hot-reload.ts';
import { whyHookCommandsDoNotRun } from './hook-commands.ts';
import { isNamed, UNLOADED } from './not-running-reasons.ts';
import type {
  ActivePluginRecord,
  PluginCommandInvokeContext,
  PluginCommandInvokeResult,
  PluginEventEmitResult,
  PluginHookRunResult,
  PluginHostEventListener,
  PluginPanelActionResult,
  PluginPanelInvokeContext,
  PluginPanelRenderResult,
  PluginRuntimeChannelRegistration,
  PluginRuntimeCommandRegistration,
  PluginRuntimeGatewayMethodRegistration,
  PluginRuntimeHookRegistration,
  PluginRuntimeHostCallbacks,
  PluginRuntimeHostOptions,
  PluginRuntimePanelRegistration,
  PluginRuntimeProviderRegistration,
  PluginRuntimeState,
  PluginRuntimeStatus,
  PluginRuntimeToolRegistration,
  PluginRuntimeVirtualModelRegistration,
} from './schema-zod.ts';
import {
  buildInactivePluginStatus,
  isLiveActive,
  mapBundleStatusToPluginStatus,
  normalizeAllowedPluginsSet,
} from './status-mappers.ts';
import {
  MAX_MANIFEST_BYTES,
  PluginTrustStore,
  readRegularFileNoFollow,
  resolveCapabilityManifest,
  type PluginCapability,
  type PluginTrustTier,
} from './trust.ts';
import { ToldMap } from './observable-map.ts';
import { ValuesInMemory } from './memory-storage.ts';
import { getActivePluginWorkspaceRoot } from './workspace-context.ts';

const pluginIdOf = (key: string): string | undefined => (key.startsWith('plugin:') ? key.slice('plugin:'.length) : undefined);

export class PluginRuntimeHost {
  private readonly ecosystemDir: string;
  private readonly trustStorePath: string;
  private readonly workspaceRoot?: string | undefined;
  private readonly getWorkspaceRootFn?: (() => string) | undefined;
  private readonly resolveSessionWorkspaceRootFn?: ((sessionId: string) => string | undefined) | undefined;
  private readonly allowThirdPartyPlugins: boolean;
  private readonly allowUnverifiedTrusted: boolean;
  private readonly allowedPluginsSet: ReadonlySet<string> | undefined;
  private readonly requireOsContainmentOption?: boolean | (() => boolean) | undefined;
  private readonly timeoutMs?: number | undefined;
  private readonly memoryBytes?: number | undefined;
  private readonly useWorker?: boolean | undefined;
  private readonly devHotReloadDebounceMs?: number | undefined;
  private readonly runtimeVersion?: string | undefined;
  private readonly callbacks: PluginRuntimeHostCallbacks;
  private readonly bundleLoader: BundleActivationLoader;

  private readonly activePlugins = new Map<string, ActivePluginRecord>();
  private readonly statuses = new ToldMap<PluginRuntimeStatus>(() => this.tellStatuses());
  /** What was told of each of them last. */
  private told: ReadonlyMap<string, string> = new Map();
  private isTelling = false;
  /** Of the plugins that a start loads. */
  private readonly capabilitiesToCome = new Map<string, readonly PluginCapability[]>();
  /** Unloaded by the owner, as `kind:id`. They stay so until they are loaded again. */
  private readonly unwanted = new Set<string>();
  /** What the reloads that wait or go on still have to bring back of these. */
  private readonly comingBack = new Set<Set<string>>();
  private readonly beingLoaded = new Map<string, AbortController>();
  private readonly beside: PluginHostLifecycleContext['beside'] = new Map();
  private readonly replacing = new Map<string, readonly string[]>();
  private readonly saving = new Map<ActivePluginRecord, Promise<void>>();
  private readonly ranLast: PluginHostLifecycleContext['ranLast'] = new Map();
  private readonly valuesInMemory = new ValuesInMemory();
  private readonly hostEventListeners = new Map<string, Set<PluginHostEventListener>>();
  private readonly eventDepthStore = new AsyncLocalStorage<number>();
  private hotReloadWatcher: DevPluginHotReloadWatcher | null = null;
  private disposed = false;
  private pendingOp: Promise<void> = Promise.resolve();

  private readonly internalCtx: PluginHostLifecycleContext;

  constructor(options: PluginRuntimeHostOptions) {
    this.ecosystemDir = options.ecosystemDir;
    this.trustStorePath = options.trustStorePath;
    this.workspaceRoot = options.workspaceRoot;
    this.getWorkspaceRootFn = options.getWorkspaceRoot;
    this.resolveSessionWorkspaceRootFn = options.resolveSessionWorkspaceRoot;
    this.allowThirdPartyPlugins = options.allowThirdPartyPlugins !== false;
    this.allowUnverifiedTrusted = options.allowUnverifiedTrusted === true;
    this.allowedPluginsSet = normalizeAllowedPluginsSet(options.allowedPlugins);
    this.requireOsContainmentOption = options.requireOsContainment;
    this.timeoutMs = options.timeoutMs;
    this.memoryBytes = options.memoryBytes;
    this.useWorker = options.useWorker;
    this.devHotReloadDebounceMs = options.devHotReloadDebounceMs;
    this.runtimeVersion = options.runtimeVersion;
    this.callbacks = options.callbacks;
    this.bundleLoader = new BundleActivationLoader({
      ecosystemDir: options.ecosystemDir,
      trustStorePath: options.trustStorePath,
      allowThirdPartyPlugins: this.allowThirdPartyPlugins,
      allowUnverifiedTrusted: this.allowUnverifiedTrusted,
      unwanted: this.unwanted,
      onStatusChange: () => this.tellStatuses(),
      ...(options.allowedPlugins !== undefined ? { allowedPlugins: options.allowedPlugins } : {}),
      ...(this.runtimeVersion !== undefined ? { runtimeVersion: this.runtimeVersion } : {}),
      callbacks: {
        ...options.callbacks,
        onDeactivateHookPackBundle: (id) => {
          endHooks(this.internalCtx, `hook-pack:${id}`);
          return options.callbacks.onDeactivateHookPackBundle?.(id);
        },
      },
    });

    this.internalCtx = {
      ecosystemDir: this.ecosystemDir,
      trustStorePath: this.trustStorePath,
      allowThirdPartyPlugins: this.allowThirdPartyPlugins,
      allowUnverifiedTrusted: this.allowUnverifiedTrusted,
      ...(this.allowedPluginsSet !== undefined ? { allowedPluginsSet: this.allowedPluginsSet } : {}),
      ...(this.workspaceRoot !== undefined ? { workspaceRoot: this.workspaceRoot } : {}),
      ...(this.getWorkspaceRootFn !== undefined ? { getWorkspaceRootFn: this.getWorkspaceRootFn } : {}),
      ...(this.resolveSessionWorkspaceRootFn !== undefined
        ? { resolveSessionWorkspaceRootFn: this.resolveSessionWorkspaceRootFn }
        : {}),
      ...(this.timeoutMs !== undefined ? { timeoutMs: this.timeoutMs } : {}),
      ...(this.memoryBytes !== undefined ? { memoryBytes: this.memoryBytes } : {}),
      ...(this.useWorker !== undefined ? { useWorker: this.useWorker } : {}),
      ...(this.runtimeVersion !== undefined ? { runtimeVersion: this.runtimeVersion } : {}),
      valuesInMemory: this.valuesInMemory,
      callbacks: this.callbacks,
      bundleLoader: this.bundleLoader,
      activePlugins: this.activePlugins,
      statuses: this.statuses,
      unwanted: this.unwanted,
      beingLoaded: this.beingLoaded,
      beside: this.beside,
      replacing: this.replacing,
      saving: this.saving,
      ranLast: this.ranLast,
      hostEventListeners: this.hostEventListeners,
      hookRuns: new Map(),
      eventDepthStore: this.eventDepthStore,
      isDisposed: () => this.disposed,
      isOsContainmentRequired: () => this.isOsContainmentRequired(),
      resolveRawWorkspaceRoot: () => this.resolveRawWorkspaceRoot(),
      getEffectiveWorkspaceRoot: () => this.getEffectiveWorkspaceRoot(),
      getStatus: () => this.getStatus(),
      handlePluginQuarantined: (pluginId, unloadState, reason) =>
        this.handlePluginQuarantined(pluginId, unloadState, reason),
    };

    if (options.watchDevPlugins === true) {
      this.setDevHotReload(true);
    }
  }

  /** Enable or disable opt-in file-watch hot reload for locally installed dev plugins. */
  setDevHotReload(enabled: boolean): void {
    if (this.disposed) return;
    if (!enabled) {
      if (this.hotReloadWatcher) {
        this.hotReloadWatcher.close();
        this.hotReloadWatcher = null;
      }
      return;
    }
    if (!this.hotReloadWatcher) {
      this.hotReloadWatcher = new DevPluginHotReloadWatcher({
        ecosystemDir: this.ecosystemDir,
        trustStorePath: this.trustStorePath,
        ...(this.devHotReloadDebounceMs !== undefined ? { debounceMs: this.devHotReloadDebounceMs } : {}),
        onTriggerReload: async (changedPluginIds) => {
          if (this.disposed) return;
          // What you stopped stays so, whatever changes in its files.
          const statuses = await this.reload([], undefined, changedPluginIds);
          if (this.disposed) return;
          try {
            this.callbacks.onHotReloaded?.(changedPluginIds, statuses);
          } catch {
            // Never let hot-reload observer break the watcher loop
          }
        },
        onLog: (pluginId, level, message) => {
          this.callbacks.log?.(pluginId, level, message);
        },
      });
    }
    this.hotReloadWatcher.syncWatches();
  }

  /** Whether opt-in dev plugin hot reload is currently active. */
  get devHotReloadEnabled(): boolean {
    return this.hotReloadWatcher !== null && !this.disposed;
  }

  private isOsContainmentRequired(): boolean {
    if (typeof this.requireOsContainmentOption === 'function') {
      return Boolean(this.requireOsContainmentOption());
    }
    return this.requireOsContainmentOption === true;
  }

  private resolveRawWorkspaceRoot(): string {
    const scoped = getActivePluginWorkspaceRoot();
    if (scoped !== undefined) {
      return scoped;
    }
    const live = this.getWorkspaceRootFn?.();
    if (typeof live === 'string' && live.trim().length > 0) {
      return live.trim();
    }
    return this.workspaceRoot ?? process.cwd();
  }

  private getEffectiveWorkspaceRoot(): string {
    return assertSafeWorkspaceDir(this.resolveRawWorkspaceRoot(), 'plugin workspace root');
  }

  private handlePluginQuarantined(pluginId: string, unloadState: { unloaded: boolean }, reason: string): void {
    if (this.disposed) return;
    const active = this.activePlugins.get(pluginId);
    if (!active || active.unloadState !== unloadState) {
      // One that is not up yet, or ends already. What it was begun by sees to the rest.
      unloadState.unloaded = true;
      return;
    }
    this.activePlugins.delete(pluginId);
    forgetPlugin(this.internalCtx, pluginId);
    unregisterActiveSynchronously(this.internalCtx, active, reason);
    this.statuses.set(
      pluginId,
      buildInactivePluginStatus({
        id: active.id,
        displayName: active.displayName,
        version: active.version,
        trustTier: active.trustTier,
        state: 'quarantined',
        reason,
      }),
    );
    this.tellEnded([pluginId]);
  }

  /** Tells of each whose status is another one now, once for all that changes at the same time. */
  private tellStatuses(): void {
    const { onPluginStatus } = this.callbacks;
    if (!onPluginStatus || this.isTelling) return;
    this.isTelling = true;
    queueMicrotask(() => {
      this.isTelling = false;
      if (this.disposed) return;
      const before = this.told;
      const statuses = this.getStatus().map((status) => ({ status, key: `${status.kind}:${status.id}`, text: JSON.stringify(status) }));
      this.told = new Map(statuses.map(({ key, text }) => [key, text]));
      for (const { status, key, text } of statuses) {
        if (before.get(key) === text) continue;
        try { onPluginStatus(status); } catch { /* best-effort */ }
      }
    });
  }

  /** Tells which of these plugins, which ran, don't run any more. */
  private tellEnded(pluginIds: readonly string[]): void {
    for (const id of pluginIds) {
      if (this.disposed || this.activePlugins.has(id)) continue;
      try { this.callbacks.onPluginEnded?.(id); } catch { /* best-effort */ }
    }
  }

  /** Number of currently live QuickJS WASM plugin VMs. */
  get activeVmCount(): number {
    let count = 0;
    for (const active of this.activePlugins.values()) {
      if (isLiveActive(active)) count += 1;
    }
    return count;
  }

  /** Return the granted runtime capability set for an active plugin (empty if inactive). */
  getPluginGrantedCapabilities(pluginId: string): readonly string[] {
    const active = this.activePlugins.get(pluginId);
    return active ? [...active.guard.granted.runtime] : [];
  }

  /**
   * Activates the skill, hook and policy packs, which run no code of their own, and lists the plugins as being
   * loaded, which `loadAll` does.
   */
  async loadPacks(): Promise<void> {
    finishSwaps(this.ecosystemDir);
    await this.bundleLoader.reload();
    const trust = new PluginTrustStore(this.trustStorePath);
    for (const receipt of listInstalledBundles(this.ecosystemDir)) {
      if (receipt.kind !== 'plugin' || this.statuses.has(receipt.id) || this.unwanted.has(`plugin:${receipt.id}`)) continue;
      const trustTier = trust.getTrust(receipt.id, 'plugin')?.tier ?? 'untrusted';
      this.capabilitiesToCome.set(receipt.id, this.capabilitiesOf(receipt, trustTier));
      this.statuses.set(
        receipt.id,
        buildInactivePluginStatus({
          id: receipt.id,
          displayName: receipt.name,
          version: receipt.version,
          trustTier,
          state: 'loading',
        }),
      );
    }
  }

  /** What its manifest asks for and its tier allows. Nothing if that can't be read: such a plugin is turned away. */
  private capabilitiesOf({ installDir }: InstalledBundleReceipt, tier: PluginTrustTier): readonly PluginCapability[] {
    try {
      const dir = resolveConfinedInstallDir(this.ecosystemDir, installDir);
      if (!dir) return [];
      const file = readRegularFileNoFollow(join(dir, 'goodvibes-bundle.json'), MAX_MANIFEST_BYTES);
      const read = validateBundleManifest(JSON.parse(file.toString('utf8')));
      return read.ok ? resolveCapabilityManifest(read.manifest.capabilities.runtime, tier).granted : [];
    } catch {
      return [];
    }
  }

  /** Whether one of the plugins that are still being loaded can have one of these capabilities. Nothing waits for one that goes on beside the others. */
  isLoadingAnyWith(capabilities: readonly PluginCapability[]): boolean {
    return [...this.capabilitiesToCome].some(([id, own]) =>
      this.statuses.get(id)?.state === 'loading' && !this.beside.has(id) && own.some((capability) => capabilities.includes(capability)));
  }

  /** The plugins that are still being loaded, or gone only until their new version has begun. */
  stillLoading(): readonly string[] {
    return [...new Set([...this.replacing.keys(), ...[...this.statuses].flatMap(([id, { state }]) => (state === 'loading' ? [id] : []))])];
  }

  /** Whether a plugin with one of these capabilities, or any, is gone only until its new version has begun. */
  isReplacingAnyWith(capabilities?: readonly PluginCapability[]): boolean {
    return [...this.replacing.values()].some((own) => !capabilities || capabilities.some((capability) => own.includes(capability)));
  }

  /**
   * Load all eligible installed plugin and non-plugin bundles.
   */
  async loadAll(): Promise<readonly PluginRuntimeStatus[]> {
    return this.reload([]);
  }

  /** What was unloaded of all of them, or of these, for a reload that brings it back. What is unloaded until then stays so. */
  want(wanted: 'all' | readonly string[]): Set<string> {
    const again = new Set([...this.unwanted].filter((key) => wanted === 'all' || wanted.some((id) => isNamed(key, id))));
    this.comingBack.add(again);
    return again;
  }

  /** One of them, or all, is to run no more: its loading ends, also before it has begun. Gives which ones, as `kind:id`. */
  private unwant(id?: string): readonly string[] {
    if (this.disposed) return [];
    const states = new Map<string, { readonly kind: BundleKind; readonly own: string; readonly state?: PluginRuntimeState }>();
    for (const { kind, id: own } of listInstalledBundles(this.ecosystemDir)) states.set(`${kind}:${own}`, { kind, own });
    for (const { kind = 'plugin', id: own, state } of this.getStatus()) states.set(`${kind}:${own}`, { kind, own, state });
    const ended: string[] = [];
    for (const [key, { kind, own, state }] of states) {
      if (id !== undefined && !isNamed(key, id)) continue;
      for (const again of this.comingBack) again.delete(key);
      const pluginId = pluginIdOf(key);
      if (pluginId !== undefined) forgetPlugin(this.internalCtx, pluginId);
      else this.bundleLoader.forget(kind, own);
      // One that is blocked doesn't run, and says why.
      if (state === 'quarantined' || state === 'disabled') continue;
      this.unwanted.add(key);
      ended.push(key);
      if (pluginId === undefined) continue;
      this.beingLoaded.get(pluginId)?.abort();
      const status = this.statuses.get(pluginId);
      if (!status || this.activePlugins.has(pluginId)) continue;
      this.statuses.set(pluginId, { ...status, state: 'disabled', reason: UNLOADED });
      this.callbacks.onPluginUnloaded?.(pluginId);
    }
    return ended;
  }

  /**
   * Atomically reload installed plugin bundles and non-plugin bundles (`skill`, `hook-pack`, `policy-pack`):
   * - Unloads removed, revoked, or tampered bundles immediately.
   * - Loads new or changed trusted/limited plugins in fresh QuickJS sandboxes.
   * - Ends the version that runs once the new one's script has been read, and lets the new one begin when the other has saved
   *   what it wants to keep. If the new one fails then, the one that ran last starts again.
   * Of those that were unloaded, all come back or the `wanted` ones. With `only` nothing else is looked at. A new version that
   * did not start before is tried again when it is `askedFor`.
   */
  async reload(
    wanted: 'all' | readonly string[] = 'all',
    only?: string,
    askedFor: 'all' | readonly string[] = wanted,
  ): Promise<readonly PluginRuntimeStatus[]> {
    const { statuses } = await this.beginReload(this.want(wanted), only, askedFor);
    return statuses;
  }

  /**
   * The same, with what `want` gave. Settles when the next ones can be loaded, which don't wait until a plugin has saved what it
   * wants to keep. After a `stop` it fails: what is up stays, and the plugin that was starting doesn't.
   */
  async beginReload(
    again: Set<string>,
    only: string | undefined,
    askedFor: 'all' | readonly string[],
    stop?: AbortSignal,
  ): Promise<{ readonly statuses: Promise<readonly PluginRuntimeStatus[]> }> {
    const isMeant = (key: string): boolean => only === undefined || isNamed(key, only);
    const isAskedFor = (key: string): boolean => askedFor === 'all' || askedFor.some((id) => isNamed(key, id));
    const run = this.pendingOp.then(async () => {
      stop?.throwIfAborted();
      const ran = [...this.activePlugins.keys()];
      const goingOn = await performPluginReload(this.internalCtx, { isMeant, isAskedFor, again, stop });
      this.tellEnded(ran);
      this.hotReloadWatcher?.syncWatches();
      stop?.throwIfAborted();
      return { statuses: Promise.all(goingOn).then(() => this.getStatus()) };
    }).finally(() => this.comingBack.delete(again));
    this.pendingOp = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /**
   * Unload a plugin (or non-plugin bundle): unregisters all 10 callback surfaces owned by the plugin at once, removes it
   * from active maps and marks its status `'disabled'`. Settles when the plugin has saved what it wants to keep and its
   * QuickJS WASM VM is freed.
   */
  async unloadPlugin(pluginId: string): Promise<boolean> {
    return (await this.unload(pluginId)).length > 0;
  }

  /** The same for all of them. */
  async unloadAll(): Promise<readonly string[]> {
    return (await this.unload()).map((key) => pluginIdOf(key) ?? key);
  }

  /** Unloads one, or all. What was still to be loaded isn't loaded any more. Gives what this ended, as `kind:id`. */
  async unload(id?: string): Promise<readonly string[]> {
    const ended = this.unwant(id);
    const running = ended.filter((key) => {
      const pluginId = pluginIdOf(key);
      return pluginId === undefined || this.activePlugins.has(pluginId);
    });
    // One whose files have changed is being loaded anew beside itself: that has to be over first.
    const isBeingReplaced = running.some((key) => this.beingLoaded.has(pluginIdOf(key) ?? ''));
    const run = (isBeingReplaced ? this.pendingOp : Promise.resolve()).then(async () => {
      const plugins = running.map(pluginIdOf).filter((pluginId) => pluginId !== undefined);
      // All at the same time, as each may take a while to save what it wants to keep. What it had is gone before that.
      const ending = Promise.all(plugins.map(async (pluginId) => {
        await performUnloadPlugin(this.internalCtx, `plugin:${pluginId}`);
        this.tellEnded([pluginId]);
      }));
      this.tellEnded(plugins);
      for (const key of running) if (pluginIdOf(key) === undefined) await performUnloadPlugin(this.internalCtx, key);
      return { ending };
    });
    // What is loaded after this waits for it, but not until they have saved.
    this.pendingOp = Promise.allSettled([this.pendingOp, run]).then(() => undefined);
    await (await run).ending;
    // It may have been stopped before and still save.
    await Promise.all([...this.saving].map(([active, saved]) => (id === undefined || isNamed(`plugin:${active.id}`, id) ? saved : undefined)));
    return ended;
  }

  /**
   * Structured per-bundle runtime status sorted deterministically by name.
   */
  getStatus(): readonly PluginRuntimeStatus[] {
    const troubles = this.troublesWithHooks();
    const combined: PluginRuntimeStatus[] = [
      ...this.statuses.values(),
      ...this.bundleLoader.getStatuses().map(mapBundleStatusToPluginStatus),
    ].map((status) => {
      const hookTrouble = status.state === 'active' ? troubles.get(`${status.kind}:${status.id}`) : undefined;
      if (hookTrouble === undefined) return status;
      return { ...status, reason: [status.reason, hookTrouble].filter((why) => why !== undefined).join(' '), hookTrouble };
    });
    return combined.sort((a, b) => a.name.localeCompare(b.name));
  }

  /** What of the hooks of those that run doesn't work, each by its kind and name. */
  private troublesWithHooks(): ReadonlyMap<string, string> {
    const withHooks = [
      ...[...this.activePlugins.values()].map(({ id, hooks }) => ({ key: `plugin:${id}`, hooks, hasCommand: hooks.some(({ type }) => type === 'command') })),
      ...this.bundleLoader.listHookPackBundles().map(({ id, hooks }) => ({ key: `hook-pack:${id}`, hooks, hasCommand: hooks.some(({ type }) => type === 'command') })),
    ];
    const why = this.callbacks.runHookCommand || !withHooks.some(({ hasCommand }) => hasCommand) ? undefined : whyHookCommandsDoNotRun();
    const troubles = new Map<string, string>();
    for (const { key, hooks, hasCommand } of withHooks) {
      const said = [...(why !== undefined && hasCommand ? [why] : []), ...unusableConditions(hooks), ...textsNobodyReads(hooks)];
      if (said.length > 0) troubles.set(key, said.join(' '));
    }
    return troubles;
  }

  listTools(): readonly PluginRuntimeToolRegistration[] {
    const out: PluginRuntimeToolRegistration[] = [];
    for (const active of this.activePlugins.values()) {
      if (isLiveActive(active)) out.push(...active.tools);
    }
    return out;
  }

  listCommands(): readonly PluginRuntimeCommandRegistration[] {
    const out: PluginRuntimeCommandRegistration[] = [];
    for (const active of this.activePlugins.values()) {
      if (isLiveActive(active)) out.push(...active.commands);
    }
    return out;
  }

  listHooks(): readonly PluginRuntimeHookRegistration[] {
    const out: PluginRuntimeHookRegistration[] = [];
    for (const active of this.activePlugins.values()) {
      if (isLiveActive(active)) out.push(...active.hooks);
    }
    return out;
  }

  listProviders(): readonly PluginRuntimeProviderRegistration[] {
    const out: PluginRuntimeProviderRegistration[] = [];
    for (const active of this.activePlugins.values()) {
      if (isLiveActive(active)) out.push(...active.providers);
    }
    return out;
  }

  listVirtualModels(): readonly PluginRuntimeVirtualModelRegistration[] {
    const out: PluginRuntimeVirtualModelRegistration[] = [];
    for (const active of this.activePlugins.values()) {
      if (isLiveActive(active)) out.push(...active.virtualModels);
    }
    return out;
  }

  listGatewayMethods(): readonly PluginRuntimeGatewayMethodRegistration[] {
    const out: PluginRuntimeGatewayMethodRegistration[] = [];
    for (const active of this.activePlugins.values()) {
      if (isLiveActive(active)) out.push(...active.gatewayMethods);
    }
    return out;
  }

  listChannelPlugins(): readonly PluginRuntimeChannelRegistration[] {
    const out: PluginRuntimeChannelRegistration[] = [];
    for (const active of this.activePlugins.values()) {
      if (isLiveActive(active)) out.push(...active.channels);
    }
    return out;
  }

  listPanels(): readonly PluginRuntimePanelRegistration[] {
    const out: PluginRuntimePanelRegistration[] = [];
    for (const active of this.activePlugins.values()) {
      if (isLiveActive(active)) out.push(...active.panels);
    }
    return out;
  }

  /**
   * Render a registered plugin panel (returning both backward-compatible plain text `content`
   * and optional `structured` sections/actions).
   */
  async renderPanel(
    panelId: string,
    width = 80,
    height = 24,
    invokeCtx?: PluginPanelInvokeContext,
  ): Promise<PluginPanelRenderResult> {
    return renderPluginPanel(this.internalCtx, panelId, width, height, invokeCtx);
  }

  /**
   * Dispatch an interactive panel action to the panel's bridged QuickJS `onAction(actionId, payload)`
   * handler with the panel named as `panelNamed` says.
   */
  async invokePanelAction(
    panelId: string,
    actionId: string,
    payload?: unknown,
    invokeCtx?: PluginPanelInvokeContext,
  ): Promise<PluginPanelActionResult> {
    return invokePluginPanelAction(this.internalCtx, panelId, actionId, payload, invokeCtx);
  }

  listSkillBundles(): readonly ActivatedSkillBundle[] {
    return this.bundleLoader.listSkillBundles();
  }

  listHookPackBundles(): readonly ActivatedHookPackBundle[] {
    return this.bundleLoader.listHookPackBundles();
  }

  listPolicyPackBundles(): readonly ActivatedPolicyPackBundle[] {
    return this.bundleLoader.listPolicyPackBundles();
  }

  /**
   * Invoke a registered plugin slash command directly through `PluginRuntimeHost`.
   */
  async invokeCommand(
    name: string,
    args = '',
    ctx?: PluginCommandInvokeContext,
  ): Promise<PluginCommandInvokeResult> {
    return invokePluginCommand(this.internalCtx, name, args, ctx);
  }

  /**
   * Send an outbound message through a registered plugin channel's bridged QuickJS `send(message)` handler.
   */
  async sendChannelMessage(
    channelId: string,
    message: unknown,
  ): Promise<{ readonly pluginId: string; readonly channelId: string; readonly result: unknown }> {
    return sendPluginChannelMessage(this.internalCtx, channelId, message);
  }

  /**
   * Execute matching plugin callback hooks AND active `hook-pack` declarative rules across
   * ALL 9 lifecycle stages directly on `PluginRuntimeHost` without requiring `mod-hooks`.
   */
  async runHooks(
    stage: PluginHookStage,
    payload: Readonly<Record<string, unknown>> = {},
    signal?: AbortSignal,
    takesNoChange?: string,
  ): Promise<PluginHookRunResult> {
    return runPluginHooks(this.internalCtx, stage, payload, signal, takesNoChange);
  }

  /** Whether a plugin has something to say at this stage. */
  hasHooks(stage: PluginHookStage, target: string): boolean {
    return hasPluginHooks(this.internalCtx, stage, target);
  }

  /**
   * Subscribe a host-side listener to plugin runtime events.
   */
  onEvent(eventName: string, listener: PluginHostEventListener): () => void {
    const trimmed = eventName.trim();
    if (!trimmed) {
      throw new Error('Event name must be non-empty.');
    }
    let set = this.hostEventListeners.get(trimmed);
    if (!set) {
      set = new Set();
      this.hostEventListeners.set(trimmed, set);
    }
    set.add(listener);
    return () => {
      set?.delete(listener);
      if (set && set.size === 0) {
        this.hostEventListeners.delete(trimmed);
      }
    };
  }

  /**
   * Emit an event across the bounded plugin event bus (host callback, host listeners,
   * and all subscribed active QuickJS plugins at the same time) with a bound on the recursion depth.
   */
  async emitEvent(
    eventName: string,
    payload?: unknown,
    sourcePluginId = 'host',
    internalOpts?: {
      readonly inheritedDepth?: number | undefined;
      readonly sourceTrustTier?: PluginTrustTier | undefined;
      readonly isSystemSource?: boolean | undefined;
    },
  ): Promise<PluginEventEmitResult> {
    return emitPluginEvent(this.internalCtx, eventName, payload, sourcePluginId, internalOpts);
  }

  /** The names of those that end and still save what they want to keep. */
  get stillSaving(): readonly string[] {
    return [...this.saving.keys()].map(({ displayName }) => displayName);
  }

  /**
   * Unload all active sandboxed plugins and non-plugin bundles and unregister all surfaces at once. Settles when each
   * plugin has saved what it wants to keep.
   */
  async dispose(): Promise<void> {
    if (!this.disposed) this.end();
    await Promise.all(this.saving.values());
  }

  private end(): void {
    this.disposed = true;
    if (this.hotReloadWatcher) {
      this.hotReloadWatcher.close();
      this.hotReloadWatcher = null;
    }
    for (const load of this.beingLoaded.values()) load.abort();
    for (const active of [...this.activePlugins.values()]) void endPlugin(this.internalCtx, active);
    this.statuses.clear();
    this.hostEventListeners.clear();
    this.bundleLoader.dispose();
  }
}
