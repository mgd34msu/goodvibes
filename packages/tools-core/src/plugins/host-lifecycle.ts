import { firstChars } from '@goodvibes/contracts';
import { doneOrAborted } from '@goodvibes/driver-core';
import { doInSteps } from '@goodvibes/sandbox';
import { isBundlePrivilegeDowngraded } from './bundle-activation.ts';
import {
  createBundleCapabilityGuard,
  listInstalledBundles,
  planBundleActivation,
  type BundleManifestV1,
  type InstalledBundleReceipt,
} from './bundles.ts';
import {
  defaultHostExec,
  defaultHostFetch,
  defaultHostFsExists,
  defaultHostFsListDir,
  defaultHostFsRead,
  defaultHostFsWrite,
  extractManifestAllowedDomains,
  filterPluginListDirEntries,
  normalizeAndValidatePluginExecRequest,
  normalizeAndValidatePluginFetchRequest,
  resolveConfinedInstallDir,
  resolvePluginWorkspacePath,
  type HostConfinementContext,
} from './confinement.ts';
import { chatOfPluginCall, EventsForPlugin, runForChat, type PluginHostCall } from './host-calls.ts';
import {
  emitPluginEvent,
  endHooks,
  reservePluginEventEmit,
  type PluginHostDispatchContext,
} from './host-dispatch.ts';
import {
  ALL_REFUSED_BY_POLICY,
  filesNotRead,
  FOLDER_ELSEWHERE,
  isSomethingElse,
  noneRuns,
  notTrusted,
  OLDER_SAVES,
  REFUSED_BY_POLICY,
  SAVES_FIRST,
  SAVING,
  STOPPED_STARTING,
  UNLOADED,
  WAITS_FOR_ANSWER,
} from './not-running-reasons.ts';
import { forgetRan, keptVersion, noteRuns } from './last-run-version.ts';
import {
  clampPluginToolRiskClass,
  isPluginEventSubscriptionAllowed,
  loadLimitedPluginInWorker,
  normalizePluginCommandName,
  PLUGIN_COMMAND_NAME_RE,
  PLUGIN_TOOL_NAME_RE,
  pluginIsEnding,
  validatePluginChannelWebhookPath,
  validatePluginProviderRegistration,
  validatePluginVirtualModelRegistration,
  type BridgedPluginChannel,
  type BridgedPluginCommand,
  type BridgedPluginGatewayMethod,
  type BridgedPluginHook,
  type BridgedPluginPanel,
  type BridgedPluginProvider,
  type BridgedPluginTool,
  type BridgedPluginVirtualModel,
  type LoadLimitedPluginOptions,
  type PluginHostFetchInit,
  type SandboxedPluginInstance,
} from './sandbox-worker.ts';
import {
  jsonSchemaToZod,
  RISK_CLASS_SET,
  type ActivePluginRecord,
  type PluginRuntimeChannelRegistration,
  type PluginRuntimeCommandRegistration,
  type PluginRuntimeEventSubscription,
  type PluginRuntimeGatewayMethodRegistration,
  type PluginRuntimeHookRegistration,
  type PluginRuntimePanelRegistration,
  type PluginRuntimeProviderRegistration,
  type PluginRuntimeStatus,
  type PluginRuntimeToolRegistration,
  type PluginRuntimeUiPromptRequest,
  type PluginRuntimeVirtualModelRegistration,
  type PluginStart,
  type PluginUnloadState,
} from './schema-zod.ts';
import {
  buildActivePluginStatus,
  buildInactivePluginStatus,
  isBundleAllowedByPolicy,
  isInvalidSelectorIdentifier,
  isLiveActive,
  MAX_PLUGIN_DESCRIPTION_CHARS,
  MAX_PLUGIN_EVENT_NAME_CHARS,
  MAX_PLUGIN_EVENT_SUBSCRIPTIONS,
  MAX_PLUGIN_PANEL_ID_CHARS,
  MAX_PLUGIN_PANEL_TITLE_CHARS,
  MAX_PLUGIN_REGISTRATIONS_PER_SURFACE,
  readBundleManifestFromSnapshot,
  resolvePluginEntryFileFromSnapshot,
} from './status-mappers.ts';
import { leftOutLines } from './style-sheets.ts';
import {
  checkMinRuntimeVersion,
  DEFAULT_PLUGIN_RUNTIME_VERSION,
  MAX_MANIFEST_BYTES,
  PluginTierRefusalError,
  PluginTrustStore,
  resolveEffectiveRuntimeTrustTier,
  snapshotInSteps,
  type CapturedPluginDirectorySnapshot,
  type PluginTrustTier,
} from './trust.ts';
import type { ValuesInMemory } from './memory-storage.ts';
import {
  normalizePluginWorkspaceRoot,
  runWithPluginWorkspaceRoot,
} from './workspace-context.ts';

interface BesideTheOthers {
  readonly fingerprint: string;
  readonly end: AbortController;
  /** Settles when it runs, has failed or was ended. */
  readonly over: Promise<void>;
  /** The same, or that it asks the user something. */
  readonly overOrAsks: Promise<void>;
}

/** What a version that ran is started with once more. */
export interface VersionThatRan {
  readonly start: PluginStart;
  readonly source: Pick<LoadLimitedPluginOptions, 'snapshot' | 'bundle'>;
  /** Not there when it ran before GoodVibes started. */
  readonly record?: ActivePluginRecord;
}

const asItRan = (record: ActivePluginRecord): VersionThatRan => {
  const { script, css, leftOut } = record.instance;
  return { start: record.start, source: { bundle: { script, css, leftOut } }, record };
};

export interface PluginHostLifecycleContext extends PluginHostDispatchContext, HostConfinementContext {
  readonly ecosystemDir: string;
  readonly trustStorePath: string;
  readonly allowThirdPartyPlugins: boolean;
  readonly allowUnverifiedTrusted: boolean;
  readonly allowedPluginsSet?: ReadonlySet<string> | undefined;
  readonly memoryBytes?: number | undefined;
  readonly useWorker?: boolean | undefined;
  readonly runtimeVersion?: string | undefined;
  readonly valuesInMemory: ValuesInMemory;
  readonly statuses: Map<string, PluginRuntimeStatus>;
  /** Unloaded by the owner, as `kind:id`; they are not loaded. */
  readonly unwanted: Set<string>;
  /** Ends the loading of a plugin that is being loaded now. */
  readonly beingLoaded: Map<string, AbortController>;
  /** Of these, the ones that others don't wait for: they ask the user something, or the version before them still saves. */
  readonly beside: Map<string, BesideTheOthers>;
  /** Those that are gone only until their new version has begun, or they themselves again, with their capabilities. */
  readonly replacing: Map<string, readonly string[]>;
  /** Those that end and still save what they want to keep. */
  readonly saving: Map<ActivePluginRecord, Promise<void>>;
  /**
   * Of the plugins that don't run, the version that ran last, when it ended only because other files took its place. It
   * runs again when a newer one doesn't start.
   */
  readonly ranLast: Map<string, VersionThatRan>;
  resolveRawWorkspaceRoot(): string;
  getStatus(): readonly PluginRuntimeStatus[];
  handlePluginQuarantined(pluginId: string, unloadState: { unloaded: boolean }, reason: string): void;
}

export function unregisterActiveSynchronously(
  ctx: PluginHostLifecycleContext,
  active: ActivePluginRecord,
  reason?: string,
): void {
  active.unloadState.unloaded = true;
  endHooks(ctx, `plugin:${active.id}`);
  try { ctx.callbacks.onPluginUnloaded?.(active.id, reason); } catch { /* best-effort */ }
  for (const tool of active.tools) {
    try { ctx.callbacks.unregisterTool?.(tool.name, active.id); } catch { /* best-effort */ }
  }
  for (const cmd of active.commands) {
    try { ctx.callbacks.unregisterCommand?.(cmd.name, active.id); } catch { /* best-effort */ }
  }
  for (const hook of active.hooks) {
    try { ctx.callbacks.unregisterHook?.(hook.pattern, active.id, hook); } catch { /* best-effort */ }
  }
  for (const provider of active.providers) {
    try { ctx.callbacks.unregisterProvider?.(provider.name, active.id); } catch { /* best-effort */ }
  }
  for (const model of active.virtualModels) {
    try { ctx.callbacks.unregisterVirtualModel?.(model.id, active.id); } catch { /* best-effort */ }
  }
  for (const gw of active.gatewayMethods) {
    try { ctx.callbacks.unregisterGatewayMethod?.(gw.id, active.id); } catch { /* best-effort */ }
  }
  for (const ch of active.channels) {
    try { ctx.callbacks.unregisterChannelPlugin?.(ch.id, active.id); } catch { /* best-effort */ }
  }
  for (const panel of active.panels) {
    try { ctx.callbacks.unregisterPanel?.(panel.id, active.id); } catch { /* best-effort */ }
  }
  for (const sub of [...active.eventSubscriptions]) {
    try { ctx.callbacks.offEvent?.(sub.eventName, active.id, sub); } catch { /* best-effort */ }
  }
  active.eventSubscriptions.length = 0;
}

/**
 * Ends a plugin. What it registered is gone at once. Then it saves what it wants to keep, which only its own computing time
 * limits, and `ctx.saving` has it until that is done. With `keepsFiles: false` it can use only its storage for that.
 */
export function endPlugin(
  ctx: PluginHostLifecycleContext,
  active: ActivePluginRecord,
  { keepsFiles = true }: { readonly keepsFiles?: boolean } = {},
): Promise<void> {
  const { id, instance } = active;
  ctx.activePlugins.delete(id);
  active.unloadState.hasNoFiles = !keepsFiles;
  unregisterActiveSynchronously(ctx, active);
  if (!ctx.isDisposed()) setStopped(ctx, active, instance.hasDeactivate ? SAVING : UNLOADED);
  const end = async (): Promise<void> => {
    try {
      await instance.deactivate();
    } catch (err) {
      ctx.callbacks.log?.(id, 'error', `deactivate() failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      try { instance.dispose(); } catch { /* ignore disposal errors */ }
    }
  };
  const saved = end().finally(() => ctx.saving.delete(active));
  ctx.saving.set(active, saved);
  return saved;
}

function setStarting(ctx: PluginHostLifecycleContext, { id, name, version }: BundleManifestV1, trustTier: PluginTrustTier, reason?: string): void {
  ctx.statuses.set(id, buildInactivePluginStatus({ id, displayName: name, version, trustTier, state: 'loading', reason }));
}

function setStopped(ctx: PluginHostLifecycleContext, { id, displayName, version, trustTier }: ActivePluginRecord, reason: string): void {
  ctx.statuses.set(id, buildInactivePluginStatus({ id, displayName, version, trustTier, state: 'disabled', reason }));
}

export async function performUnloadPlugin(
  ctx: PluginHostLifecycleContext,
  pluginId: string,
): Promise<boolean> {
  if (ctx.isDisposed()) return false;
  const colonIdx = pluginId.indexOf(':');
  const prefix = colonIdx > 0 ? pluginId.slice(0, colonIdx) : '';
  const rest = colonIdx > 0 ? pluginId.slice(colonIdx + 1) : '';
  const isQualifiedPlugin = prefix === 'plugin' && rest.length > 0;
  const isQualifiedNonPlugin =
    (prefix === 'skill' || prefix === 'hook-pack' || prefix === 'policy-pack') && rest.length > 0;

  if (isQualifiedNonPlugin) {
    return ctx.bundleLoader.unloadBundle(pluginId);
  }

  const pluginKey = isQualifiedPlugin ? rest : pluginId;
  let unloadedPlugin = false;
  const active = ctx.activePlugins.get(pluginKey);
  if (active) {
    await endPlugin(ctx, active);
    if (ctx.isDisposed()) return true;
    // Meanwhile it can have been loaded again.
    if (ctx.statuses.get(pluginKey)?.reason === SAVING) setStopped(ctx, active, UNLOADED);
    unloadedPlugin = true;
  }

  if (isQualifiedPlugin) {
    return unloadedPlugin;
  }

  // For bare IDs, also unload any active same-ID non-plugin bundles so unloading "acme"
  // never leaves same-ID skill/hook-pack/policy-pack bundles running.
  const unloadedBundle = await ctx.bundleLoader.unloadBundle(pluginId);
  return unloadedPlugin || unloadedBundle;
}

/** Ends the start of a plugin that goes on beside the others. */
async function endBeside(ctx: PluginHostLifecycleContext, pluginId: string): Promise<void> {
  const beside = ctx.beside.get(pluginId);
  beside?.end.abort();
  await beside?.over;
}

/**
 * For one that can't go on running. Unless its rights were taken away, it keeps its files for its end and stays the one that
 * ran last. It can still be saving afterwards (`ctx.saving`).
 */
async function stopPlugin(ctx: PluginHostLifecycleContext, pluginId: string, keepsRights = true): Promise<void> {
  await endBeside(ctx, pluginId);
  const active = ctx.activePlugins.get(pluginId);
  if (!keepsRights) forgetPlugin(ctx, pluginId);
  else if (active && isLiveActive(active)) ctx.ranLast.set(pluginId, asItRan(active));
  if (active) void endPlugin(ctx, active, { keepsFiles: keepsRights });
}

/** The version that ran last isn't to run again. */
export function forgetPlugin(ctx: PluginHostLifecycleContext, pluginId: string): void {
  ctx.ranLast.delete(pluginId);
  forgetRan(ctx, 'plugin', pluginId);
}

const isManifestFile = (relPosix: string): boolean => relPosix === 'goodvibes-bundle.json' || relPosix === 'manifest.json';

function startOf(
  snapshot: CapturedPluginDirectorySnapshot,
  { manifest, raw }: Extract<ReturnType<typeof readBundleManifestFromSnapshot>, { ok: true }>,
  { root, entryFile, tier, granted }: {
    /** Where it is installed. The files of one that was kept lie in another folder. */
    readonly root: string;
    readonly entryFile: string;
    readonly tier: PluginTrustTier;
    readonly granted: PluginStart['granted'];
  },
): PluginStart {
  return {
    manifest,
    allowedDomains: extractManifestAllowedDomains(raw),
    tier,
    granted,
    installDir: snapshot.rootRealpath,
    entryFile,
    fingerprint: JSON.stringify({ root, digest: snapshot.aggregateDigest, version: manifest.version, tier, caps: granted }),
  };
}

/** The version that ran before GoodVibes started, when another one was installed over it since then and hasn't started yet. */
async function ranBefore(ctx: PluginHostLifecycleContext, id: string, root: string): Promise<VersionThatRan | undefined> {
  const kept = await keptVersion(ctx, 'plugin', id, 'index.js', isManifestFile);
  if (!kept) return undefined;
  const { snapshot, tier } = kept;
  const read = readBundleManifestFromSnapshot(snapshot);
  if (!read.ok || !checkMinRuntimeVersion(ctx.runtimeVersion ?? DEFAULT_PLUGIN_RUNTIME_VERSION, read.manifest.minRuntimeVersion).ok) return undefined;
  const entry = resolvePluginEntryFileFromSnapshot(snapshot, read.raw);
  const { quarantine, activeCapabilities } = planBundleActivation(read.manifest, { trustTier: tier });
  if (!entry.ok || quarantine.required) return undefined;
  return { start: startOf(snapshot, read, { root, entryFile: entry.entry, tier, granted: activeCapabilities }), source: { snapshot } };
}

function findToolOwner(
  activePlugins: ReadonlyMap<string, ActivePluginRecord>,
  toolName: string,
  excludePluginId: string,
): string | undefined {
  for (const [id, active] of activePlugins.entries()) {
    if (id === excludePluginId || !isLiveActive(active)) continue;
    if (active.tools.some((t) => t.name === toolName)) return id;
  }
  return undefined;
}

function findCommandOwner(
  activePlugins: ReadonlyMap<string, ActivePluginRecord>,
  commandName: string,
  excludePluginId: string,
): string | undefined {
  const target = (normalizePluginCommandName(commandName) ?? commandName.trim().replace(/^\//, '')).toLowerCase();
  for (const [id, active] of activePlugins.entries()) {
    if (id === excludePluginId || !isLiveActive(active)) continue;
    if (
      active.commands.some(
        (c) => (normalizePluginCommandName(c.name) ?? c.name.trim().replace(/^\//, '')).toLowerCase() === target,
      )
    ) {
      return id;
    }
  }
  return undefined;
}

function findProviderOwner(
  activePlugins: ReadonlyMap<string, ActivePluginRecord>,
  providerName: string,
  excludePluginId: string,
): string | undefined {
  const normalizedName = providerName.toLowerCase();
  for (const [id, active] of activePlugins.entries()) {
    if (id === excludePluginId || !isLiveActive(active)) continue;
    if (active.providers.some((p) => p.name.toLowerCase() === normalizedName)) return id;
  }
  return undefined;
}

function findVirtualModelOwner(
  activePlugins: ReadonlyMap<string, ActivePluginRecord>,
  modelId: string,
  providerName: string | undefined,
  excludePluginId: string,
): string | undefined {
  const lowerModelId = modelId.toLowerCase();
  const qualified = providerName ? `${providerName}/${modelId}`.toLowerCase() : undefined;
  for (const [id, active] of activePlugins.entries()) {
    if (id === excludePluginId || !isLiveActive(active)) continue;
    if (
      active.virtualModels.some((m) => {
        const existingId = m.id.toLowerCase();
        const existingQualified = m.providerName ? `${m.providerName}/${m.id}`.toLowerCase() : undefined;
        return (
          existingId === lowerModelId
          || (qualified !== undefined && (existingId === qualified || existingQualified === qualified))
          || (existingQualified !== undefined && existingQualified === lowerModelId)
        );
      })
    ) {
      return id;
    }
  }
  return undefined;
}

function findGatewayMethodOwner(
  activePlugins: ReadonlyMap<string, ActivePluginRecord>,
  methodId: string,
  excludePluginId: string,
): string | undefined {
  for (const [id, active] of activePlugins.entries()) {
    if (id === excludePluginId || !isLiveActive(active)) continue;
    if (active.gatewayMethods.some((g) => g.id === methodId || g.method === methodId)) return id;
  }
  return undefined;
}

function findChannelOwner(
  activePlugins: ReadonlyMap<string, ActivePluginRecord>,
  channelId: string,
  webhookPath: string,
  excludePluginId: string,
): string | undefined {
  const lowerPath = webhookPath.toLowerCase();
  for (const [id, active] of activePlugins.entries()) {
    if (id === excludePluginId || !isLiveActive(active)) continue;
    if (active.channels.some((ch) => ch.id === channelId || ch.webhookPath.toLowerCase() === lowerPath)) return id;
  }
  return undefined;
}

/**
 * Both get `kind:id`. Of the installed ones, only those are loaded for which `isMeant`. A new version that did not start is
 * tried again only when it `isAskedFor`, as the one before has to end for that. What was unloaded and is in `again` is
 * loaded too, and is taken out of it then. Settles when the next ones can be loaded.
 * What it gives are those asked for that still go on beside them then: each settles when it is up, has failed or asks the user something.
 * With `stop` those that aren't up stay stopped, or their older version runs on, and the ones after them stay as they are.
 */
export async function performPluginReload(
  ctx: PluginHostLifecycleContext,
  { isMeant, isAskedFor, again, stop }: {
    readonly isMeant: (key: string) => boolean;
    readonly isAskedFor: (key: string) => boolean;
    readonly again: Set<string>;
    readonly stop: AbortSignal | undefined;
  },
): Promise<readonly Promise<void>[]> {
  if (ctx.isDisposed()) {
    throw new Error('PluginRuntimeHost has been disposed.');
  }
  const goingOn: Promise<void>[] = [];

  const all = listInstalledBundles(ctx.ecosystemDir);
  for (const key of ctx.unwanted) {
    if (!all.some(({ kind, id }) => key === `${kind}:${id}`)) ctx.unwanted.delete(key);
  }
  const installed = all.filter((receipt) => receipt.kind === 'plugin');
  const installedIds = new Set(installed.map((r) => r.id));

  // 1. Managed policy kill switch: quarantine all plugins & non-plugin bundles and load zero
  if (!ctx.allowThirdPartyPlugins) {
    for (const activeId of [...ctx.activePlugins.keys(), ...ctx.beside.keys()]) {
      await stopPlugin(ctx, activeId, false);
      if (ctx.isDisposed()) return goingOn;
    }
    if (ctx.isDisposed()) return goingOn;
    ctx.statuses.clear();
    for (const receipt of installed) {
      ctx.statuses.set(
        receipt.id,
        buildInactivePluginStatus({
          id: receipt.id,
          displayName: receipt.name,
          version: receipt.version,
          trustTier: 'untrusted',
          state: 'quarantined',
          reason: ALL_REFUSED_BY_POLICY,
        }),
      );
    }
    await ctx.bundleLoader.reload();
    return goingOn;
  }

  // 2. Unload any previously active or tracked plugins that were uninstalled
  for (const activeId of [...ctx.activePlugins.keys(), ...ctx.beside.keys()]) {
    if (!installedIds.has(activeId)) {
      await stopPlugin(ctx, activeId);
      if (ctx.isDisposed()) return goingOn;
    }
  }
  if (ctx.isDisposed()) return goingOn;
  for (const trackedId of [...ctx.statuses.keys()]) {
    if (!installedIds.has(trackedId)) {
      ctx.statuses.delete(trackedId);
      ctx.ranLast.delete(trackedId);
    }
  }

  const trustStore = new PluginTrustStore(ctx.trustStorePath);

  // 3. Evaluate each installed plugin bundle
  const setQuarantinedReceipt = (
    receipt: InstalledBundleReceipt,
    reason: string,
    override?: { readonly id?: string; readonly displayName?: string; readonly version?: string; readonly trustTier?: PluginTrustTier },
  ): void => {
    const id = override?.id ?? receipt.id;
    ctx.statuses.set(
      id,
      buildInactivePluginStatus({
        id,
        displayName: override?.displayName ?? receipt.name,
        version: override?.version ?? receipt.version,
        trustTier: override?.trustTier ?? 'untrusted',
        state: 'quarantined',
        reason,
      }),
    );
  };

  const oneAfterTheOther = function* (): Generator<InstalledBundleReceipt> {
    for (const receipt of installed) {
      const before = ctx.statuses.get(receipt.id)?.state;
      let isOver = false;
      try {
        yield receipt;
        isOver = true;
      } finally {
        // One that goes on beside the others tells it itself when it is up.
        if (!ctx.beside.has(receipt.id)) {
          const wasReplaced = ctx.replacing.delete(receipt.id);
          const hasComeUp = before !== 'active' && ctx.statuses.get(receipt.id)?.state === 'active';
          if (wasReplaced || (isOver && (before === 'loading' || hasComeUp))) ctx.callbacks.onPluginSettled?.(receipt.id);
        }
      }
    }
  };

  const isStopped = (receipt: InstalledBundleReceipt): boolean => {
    if (!ctx.unwanted.has(`plugin:${receipt.id}`)) return false;
    const known = ctx.statuses.get(receipt.id);
    // One that still runs or saves is ended by the unload itself.
    if (ctx.activePlugins.has(receipt.id) || known?.reason === SAVING) return true;
    ctx.statuses.set(
      receipt.id,
      buildInactivePluginStatus({
        id: receipt.id,
        displayName: known?.displayName ?? receipt.name,
        version: known?.version ?? receipt.version,
        trustTier: trustStore.getTrust(receipt.id, 'plugin')?.tier ?? 'untrusted',
        state: 'disabled',
        reason: UNLOADED,
      }),
    );
    return true;
  };

  for (const receipt of oneAfterTheOther()) {
    if (ctx.isDisposed() || stop?.aborted) break;
    const key = `plugin:${receipt.id}`;
    if (!isMeant(key)) continue;
    if (again.delete(key)) ctx.unwanted.delete(key);
    if (isStopped(receipt)) continue;

    if (!isBundleAllowedByPolicy(receipt.id, 'plugin', ctx.allowedPluginsSet)) {
      await stopPlugin(ctx, receipt.id, false);
      if (ctx.isDisposed()) break;
      setQuarantinedReceipt(receipt, REFUSED_BY_POLICY);
      continue;
    }

    const installDir = resolveConfinedInstallDir(ctx.ecosystemDir, receipt.installDir);
    if (!installDir) {
      await stopPlugin(ctx, receipt.id);
      if (ctx.isDisposed()) break;
      setQuarantinedReceipt(receipt, FOLDER_ELSEWHERE);
      continue;
    }

    // Single-pass O_NOFOLLOW directory snapshot (eliminates TOCTOU between manifest parsing,
    // content-bound trust verification, and QuickJS plugin source bundling).
    // All files are hashed into `aggregateDigest`, and only the manifests stay in memory. A script or sheet is
    // read when the plugin's own one reaches it, and must match its digest then.
    let snapshot: CapturedPluginDirectorySnapshot;
    try {
      snapshot = await doInSteps(snapshotInSteps(installDir, 'index.js', {
        maxFileBytes: MAX_MANIFEST_BYTES,
        shouldCapture: isManifestFile,
      }));
    } catch (err) {
      await stopPlugin(ctx, receipt.id);
      if (ctx.isDisposed()) break;
      setQuarantinedReceipt(receipt, filesNotRead(err));
      continue;
    }
    if (ctx.isDisposed() || stop?.aborted) break;
    if (isStopped(receipt)) continue;

    const manifestRead = readBundleManifestFromSnapshot(snapshot);
    if (!manifestRead.ok || manifestRead.manifest.id !== receipt.id) {
      await stopPlugin(ctx, receipt.id);
      if (ctx.isDisposed()) break;
      setQuarantinedReceipt(
        receipt,
        manifestRead.ok
          ? isSomethingElse(manifestRead.manifest)
          : manifestRead.reason,
      );
      continue;
    }
    const manifest = manifestRead.manifest;

    const runtimeCheck = checkMinRuntimeVersion(
      ctx.runtimeVersion ?? DEFAULT_PLUGIN_RUNTIME_VERSION,
      manifest.minRuntimeVersion,
    );
    if (!runtimeCheck.ok) {
      await stopPlugin(ctx, receipt.id);
      if (ctx.isDisposed()) break;
      setQuarantinedReceipt(receipt, runtimeCheck.reason, {
        id: manifest.id,
        displayName: manifest.name,
        version: manifest.version,
      });
      continue;
    }

    const entryRes = resolvePluginEntryFileFromSnapshot(snapshot, manifestRead.raw);
    if (!entryRes.ok) {
      await stopPlugin(ctx, receipt.id);
      if (ctx.isDisposed()) break;
      setQuarantinedReceipt(receipt, entryRes.reason, { id: manifest.id, displayName: manifest.name, version: manifest.version });
      continue;
    }
    const entryFile = entryRes.entry;

    // Check content-bound effective trust tier directly against the captured snapshot
    // (fails closed to 'untrusted' on any post-install tampering without re-reading disk)
    const resolvedTrust = trustStore.tierForSnapshot(manifest.id, snapshot, 'plugin');
    if (resolvedTrust.effectiveTier === 'untrusted') {
      // When only the files on the disk are others, the one that runs is still the one that was trusted.
      await stopPlugin(ctx, manifest.id, resolvedTrust.unappliedTier !== undefined);
      if (ctx.isDisposed()) break;
      setQuarantinedReceipt(receipt, notTrusted(resolvedTrust, manifest), { id: manifest.id, displayName: manifest.name, version: manifest.version });
      continue;
    }

    // Preserve verified 'trusted' tier when codeVerified === true, allowUnverifiedTrusted === true,
    // or explicitly operator-confirmed content-bound trust; downgrade unverified 'trusted' grants to 'limited'.
    const effectiveTier: PluginTrustTier = resolveEffectiveRuntimeTrustTier(
      resolvedTrust,
      ctx.allowUnverifiedTrusted,
    );

    // Plan activation using actual `effectiveTier` so Ed25519-verified 'trusted' plugins
    // with approved high-risk capabilities activate cleanly while 'limited' stays restricted.
    const plan = planBundleActivation(manifest, { trustTier: effectiveTier });
    if (!ctx.activePlugins.has(manifest.id) && !ctx.ranLast.has(manifest.id)) {
      const kept = await ranBefore(ctx, manifest.id, snapshot.rootRealpath);
      if (ctx.isDisposed()) break;
      if (kept) ctx.ranLast.set(manifest.id, kept);
    }
    const isAsTrusted = (ctx.activePlugins.get(manifest.id) ?? ctx.ranLast.get(manifest.id))?.start.tier === effectiveTier;
    if (plan.quarantine.required) {
      await stopPlugin(ctx, manifest.id, isAsTrusted);
      if (ctx.isDisposed()) break;
      ctx.statuses.set(
        manifest.id,
        buildInactivePluginStatus({
          id: manifest.id,
          displayName: manifest.name,
          version: manifest.version,
          trustTier: effectiveTier,
          state: 'quarantined',
          reason: plan.quarantine.reason,
        }),
      );
      continue;
    }

    const start = startOf(snapshot, manifestRead, { root: snapshot.rootRealpath, entryFile, tier: effectiveTier, granted: plan.activeCapabilities });
    const { fingerprint } = start;
    const noteThisRuns = (): void => noteRuns(ctx, 'plugin', manifest.id, effectiveTier, snapshot.aggregateDigest);

    const onItsWay = ctx.beside.get(manifest.id);
    if (onItsWay?.fingerprint === fingerprint && !onItsWay.end.signal.aborted) {
      if (isAskedFor(`plugin:${manifest.id}`)) goingOn.push(onItsWay.overOrAsks);
      continue;
    }
    // This one takes its place, so what waits for the plugin goes on waiting.
    ctx.beside.delete(manifest.id);
    onItsWay?.end.abort();
    await onItsWay?.over;
    if (ctx.isDisposed()) break;

    const prior = ctx.activePlugins.get(manifest.id);
    if (prior && isLiveActive(prior) && prior.start.fingerprint === fingerprint) {
      prior.newer = undefined;
      ctx.statuses.set(manifest.id, buildActivePluginStatus(prior));
      noteThisRuns();
      continue;
    }
    if (prior && !isLiveActive(prior)) {
      await stopPlugin(ctx, manifest.id);
      if (ctx.isDisposed()) break;
    }

    // If trust tier or granted capabilities were downgraded, tear down the prior
    // higher-privileged instance BEFORE staging so a failed reload can never leave
    // an old trusted VM or registrations live. For the same reason one that ran last doesn't come back then.
    const last = prior ?? ctx.ranLast.get(manifest.id);
    const downgraded = last !== undefined
      && isBundlePrivilegeDowngraded(
        last.start.tier,
        last.start.granted,
        effectiveTier,
        plan.activeCapabilities,
      );
    if (downgraded) {
      await stopPlugin(ctx, manifest.id, isAsTrusted);
      forgetPlugin(ctx, manifest.id);
      if (ctx.isDisposed()) break;
    }
    if (isStopped(receipt)) continue;
    // One that was stopped just now, or while it was being replaced, can still be saving.
    const stillSaving = [...ctx.saving].flatMap(([one, saved]) => (one.id === manifest.id ? [saved] : []));
    const current = ctx.activePlugins.get(manifest.id);
    if (current?.newer?.fingerprint === fingerprint && !isAskedFor(`plugin:${manifest.id}`)) {
      ctx.statuses.set(manifest.id, buildActivePluginStatus(current));
      continue;
    }
    const ranLast = ctx.ranLast.get(manifest.id);
    /** What goes on, or runs again, when this one doesn't start. */
    const older = current ? asItRan(current) : ranLast?.start.fingerprint === fingerprint ? undefined : ranLast;
    let hasMadeWay = older !== undefined && !current;
    /** What needs the plugin waits from now on until one of the two runs. */
    const holdForBoth = (): void => {
      ctx.replacing.set(manifest.id, [...(older?.start.granted.runtime ?? []), ...plan.activeCapabilities.runtime]);
    };
    const makeWay = current && (async (): Promise<void> => {
      if (ctx.activePlugins.get(manifest.id) !== current) return;
      hasMadeWay = true;
      ctx.ranLast.set(manifest.id, asItRan(current));
      holdForBoth();
      const saved = endPlugin(ctx, current);
      setStarting(ctx, manifest, effectiveTier, current.instance.hasDeactivate ? OLDER_SAVES : undefined);
      try { ctx.callbacks.onPluginEnded?.(manifest.id); } catch { /* best-effort */ }
      if (current.instance.hasDeactivate) goOnBeside();
      await saved;
    });
    const asks = Promise.withResolvers<void>();
    const letsOthersGo = Promise.withResolvers<void>();
    const end = new AbortController();
    /** Ends only this version, and the one before it runs again. */
    const endThis = stop ? AbortSignal.any([end.signal, stop]) : end.signal;
    /** From here on, the others are loaded beside it. */
    const goOnBeside = (): void => {
      if (ctx.beside.has(manifest.id)) return;
      const overOrAsks = Promise.race([started, asks.promise]).catch(() => { /* `over` tells it */ });
      ctx.beside.set(manifest.id, { fingerprint, end, over: started, overOrAsks });
      if (isAskedFor(`plugin:${manifest.id}`)) goingOn.push(overOrAsks);
      letsOthersGo.resolve();
    };
    const onQuestion = (): void => {
      goOnBeside();
      ctx.replacing.delete(manifest.id);
      asks.resolve();
    };
    const startOrGoBack = async (): Promise<void> => {
      if (stillSaving.length > 0) {
        setStarting(ctx, manifest, effectiveTier, OLDER_SAVES);
        await doneOrAborted(Promise.all(stillSaving), endThis);
        if (ctx.isDisposed()) return;
      }
      const why = (endThis.aborted ? undefined : await startPlugin(start, { snapshot }, { end: endThis, onQuestion, makeWay }))
        ?? (stop?.aborted && ctx.activePlugins.get(manifest.id)?.start !== start ? STOPPED_STARTING : undefined);
      if (ctx.activePlugins.get(manifest.id)?.start === start) noteThisRuns();
      if (why === undefined || ctx.isDisposed() || end.signal.aborted) return;
      let reason = why;
      if (older && hasMadeWay) {
        // A new version that was stopped didn't wait for this.
        await doneOrAborted(Promise.resolve(older.record && ctx.saving.get(older.record)), end.signal);
        const whyNotOlder = await startPlugin(older.start, older.source, { end: end.signal, onQuestion });
        if (ctx.isDisposed() || end.signal.aborted) return;
        if (whyNotOlder !== undefined) reason = noneRuns(why, whyNotOlder);
      }
      const running = ctx.activePlugins.get(manifest.id);
      if (running) {
        running.newer = { fingerprint, why };
        ctx.statuses.set(manifest.id, buildActivePluginStatus(running));
        return;
      }
      if (isStopped(receipt)) return;
      ctx.statuses.set(
        manifest.id,
        buildInactivePluginStatus({
          id: manifest.id,
          displayName: manifest.name,
          version: manifest.version,
          trustTier: effectiveTier,
          state: 'error',
          reason,
        }),
      );
    };
    /** What is left of it, like an older version that comes back, goes on beside what else is loaded then. */
    const onStop = (): void => {
      if (end.signal.aborted) return;
      goOnBeside();
      if (older && hasMadeWay) {
        setStarting(ctx, older.start.manifest, older.start.tier, older.record && ctx.saving.has(older.record) ? SAVES_FIRST : undefined);
      } else if (!older) {
        ctx.unwanted.add(key);
        isStopped(receipt);
        try { ctx.callbacks.onPluginUnloaded?.(manifest.id); } catch { /* best-effort */ }
      }
    };
    // Nothing waits from here until it can be ended.
    if (hasMadeWay) holdForBoth();
    ctx.beingLoaded.set(manifest.id, end);
    stop?.addEventListener('abort', onStop, { once: true });
    const started = startOrGoBack().finally(() => {
      stop?.removeEventListener('abort', onStop);
      ctx.beingLoaded.delete(manifest.id);
      if (!ctx.beside.delete(manifest.id)) return;
      ctx.replacing.delete(manifest.id);
      if (ctx.isDisposed()) return;
      try { ctx.callbacks.onPluginSettled?.(manifest.id); } catch { /* best-effort */ }
    });
    if (stillSaving.length > 0) goOnBeside();
    // The stop came while the one whose place this takes was ended.
    if (stop?.aborted) onStop();
    await Promise.race([started, letsOthersGo.promise]);
  }

  // 4. Reload non-plugin bundles (skill, hook-pack, policy-pack)
  if (ctx.isDisposed() || stop?.aborted) {
    return goingOn;
  }
  for (const key of again) if (isMeant(key)) ctx.unwanted.delete(key);
  await ctx.bundleLoader.reload(isMeant);

  return goingOn;

  /**
   * Starts a plugin, until `end` ends that. `makeWay` ends the one that runs in its place: it is called when the new one's
   * script is there and its sandbox can read it, and the new one begins when that is done. `onQuestion` is called when it
   * asks the user something before it is up. Gives why it did not start, and nothing when it runs or nobody wants it any more.
   */
  async function startPlugin(
    start: PluginStart,
    source: VersionThatRan['source'],
    { end, onQuestion, makeWay }: {
      readonly end: AbortSignal;
      readonly onQuestion: () => void;
      readonly makeWay?: (() => Promise<void>) | undefined;
    },
  ): Promise<string | undefined> {
    const { manifest, allowedDomains, tier: effectiveTier, granted, installDir, entryFile } = start;
    const guard = createBundleCapabilityGuard(manifest.id, granted);
    const unloadState: PluginUnloadState = { unloaded: false };
    const mayUseFiles = (): void => {
      if (unloadState.hasNoFiles) throw new Error(`Plugin "${manifest.id}" may not run any more. It can still use its storage, but no files.`);
    };
    const mayAskOthers = (): void => {
      if (unloadState.unloaded || end.aborted) throw pluginIsEnding(manifest.id);
    };
    const activeCommitState: { committed: boolean } = { committed: false };
    const stagedTools: PluginRuntimeToolRegistration[] = [];
    const stagedCommands: PluginRuntimeCommandRegistration[] = [];
    const stagedHooks: PluginRuntimeHookRegistration[] = [];
    const stagedProviders: PluginRuntimeProviderRegistration[] = [];
    const stagedVirtualModels: PluginRuntimeVirtualModelRegistration[] = [];
    const stagedGatewayMethods: PluginRuntimeGatewayMethodRegistration[] = [];
    const stagedChannels: PluginRuntimeChannelRegistration[] = [];
    const stagedPanels: PluginRuntimePanelRegistration[] = [];
    const stagedEventSubscriptions: PluginRuntimeEventSubscription[] = [];

    const seenToolNames = new Set<string>();
    const seenCommandNames = new Set<string>();
    const seenProviderNames = new Set<string>();
    const seenVirtualModelIds = new Set<string>();
    const seenGatewayIds = new Set<string>();
    const seenGatewayMethods = new Set<string>();
    const seenChannelIds = new Set<string>();
    const seenChannelWebhookPaths = new Set<string>();
    const seenPanelIds = new Set<string>();

    if (!ctx.activePlugins.has(manifest.id)) setStarting(ctx, manifest, effectiveTier);
    let newInstance: SandboxedPluginInstance | undefined;
    let endedBecause: string | undefined;
    const endedMeanwhile = (): Error => new Error(endedBecause ?? 'It ended while it was starting.');
    let hasShown = false as boolean;
    let openQuestions = 0;
    const askUser = async (question: Omit<PluginRuntimeUiPromptRequest, 'pluginId'>, { signal }: PluginHostCall): Promise<string | boolean | undefined> => {
      mayAskOthers();
      if (!ctx.callbacks.uiPrompt) return undefined;
      /** Its row says so while the plugin is not up, and what comes after it doesn't wait for it. */
      const tellWaits = (reason?: string): void => {
        if (activeCommitState.committed || unloadState.unloaded || ctx.isDisposed() || end.aborted) return;
        setStarting(ctx, manifest, effectiveTier, reason);
        if (reason !== undefined) onQuestion();
        try { ctx.callbacks.onPluginWaits?.(manifest.id); } catch { /* best-effort */ }
      };
      openQuestions += 1;
      if (openQuestions === 1) tellWaits(WAITS_FOR_ANSWER);
      try {
        const sessionId = chatOfPluginCall();
        return await ctx.callbacks.uiPrompt(
          { pluginId: manifest.id, ...question, ...(sessionId !== undefined ? { sessionId } : {}) },
          AbortSignal.any([signal, end]),
        );
      } finally {
        openQuestions -= 1;
        if (openQuestions === 0) tellWaits();
      }
    };
    try {
      const bridgedToolMap = new WeakMap<BridgedPluginTool, PluginRuntimeToolRegistration>();
      const bridgedCommandMap = new WeakMap<BridgedPluginCommand, PluginRuntimeCommandRegistration>();
      const bridgedProviderMap = new WeakMap<BridgedPluginProvider, PluginRuntimeProviderRegistration>();
      const bridgedGatewayMap = new WeakMap<BridgedPluginGatewayMethod, PluginRuntimeGatewayMethodRegistration>();
      const bridgedChannelMap = new WeakMap<BridgedPluginChannel, PluginRuntimeChannelRegistration>();
      const bridgedHookMap = new WeakMap<BridgedPluginHook, PluginRuntimeHookRegistration>();
      const bridgedVirtualModelMap = new WeakMap<BridgedPluginVirtualModel, PluginRuntimeVirtualModelRegistration>();
      const bridgedPanelMap = new WeakMap<BridgedPluginPanel, PluginRuntimePanelRegistration>();
      const activeCapSet = new Set<string>(granted.runtime);
      const refreshCommittedStatus = (): void => {
        if (!activeCommitState.committed || unloadState.unloaded) return;
        const live = ctx.activePlugins.get(manifest.id);
        if (live) {
          ctx.statuses.set(manifest.id, buildActivePluginStatus(live));
        }
      };

      newInstance = await loadLimitedPluginInWorker({
        pluginId: manifest.id,
        pluginDir: installDir,
        entry: entryFile,
        ...source,
        ...(makeWay
          ? {
              beforeStart: async () => {
                await makeWay();
                if (!ctx.isDisposed() && !end.aborted) setStarting(ctx, manifest, effectiveTier);
              },
            }
          : {}),
        trustTier: effectiveTier,
        declaredCapabilities: granted.runtime,
        getWorkspaceRoot: () => ctx.resolveRawWorkspaceRoot(),
        ...(allowedDomains !== undefined ? { allowedDomains } : {}),
        ...(ctx.timeoutMs !== undefined ? { timeoutMs: ctx.timeoutMs } : {}),
        ...(ctx.memoryBytes !== undefined ? { memoryBytes: ctx.memoryBytes } : {}),
        ...(ctx.useWorker !== undefined ? { useWorker: ctx.useWorker } : {}),
        signal: end,
        host: {
          log: (level, msg, leftOut) => ctx.callbacks.log?.(manifest.id, level, msg, leftOut),
          getConfig: (key) => {
            const domain = key.split('.')[0] ?? key;
            if (!guard.allows('configDomains', key) && !guard.allows('configDomains', domain)) {
              return undefined;
            }
            return ctx.callbacks.getConfig?.(manifest.id, key);
          },
          hostFsRead: async (pluginId, relPath, call) => {
            mayUseFiles();
            guard.enforce('runtime', 'filesystem.read');
            if (ctx.callbacks.hostFsRead) {
              resolvePluginWorkspacePath(ctx.getEffectiveWorkspaceRoot(), relPath, false);
              return ctx.callbacks.hostFsRead(pluginId, relPath, call);
            }
            return defaultHostFsRead(ctx, relPath, call);
          },
          hostFsWrite: async (pluginId, relPath, content, call) => {
            mayUseFiles();
            if (effectiveTier !== 'trusted') {
              throw new PluginTierRefusalError(
                `Plugin "${manifest.id}" requires "trusted" tier for "filesystem.write".`,
                'filesystem.write',
                'trusted',
              );
            }
            guard.enforce('runtime', 'filesystem.write');
            if (ctx.callbacks.hostFsWrite) {
              resolvePluginWorkspacePath(ctx.getEffectiveWorkspaceRoot(), relPath, false, { rejectSymlinks: true });
              await ctx.callbacks.hostFsWrite(pluginId, relPath, content, call);
              return;
            }
            await defaultHostFsWrite(ctx, relPath, content, call);
          },
          hostFsListDir: async (pluginId, relPath) => {
            mayUseFiles();
            guard.enforce('runtime', 'filesystem.read');
            if (ctx.callbacks.hostFsListDir) {
              const root = ctx.getEffectiveWorkspaceRoot();
              const safeDir = resolvePluginWorkspacePath(root, relPath ?? '.', true);
              return filterPluginListDirEntries(root, safeDir, await ctx.callbacks.hostFsListDir(pluginId, relPath));
            }
            return defaultHostFsListDir(ctx, relPath);
          },
          hostFsExists: async (pluginId, relPath) => {
            mayUseFiles();
            guard.enforce('runtime', 'filesystem.read');
            if (ctx.callbacks.hostFsExists) {
              resolvePluginWorkspacePath(ctx.getEffectiveWorkspaceRoot(), relPath, false);
              return ctx.callbacks.hostFsExists(pluginId, relPath);
            }
            return defaultHostFsExists(ctx, relPath);
          },
          hostFetch: async (pluginId, url, init, call) => {
            mayAskOthers();
            if (effectiveTier !== 'trusted') {
              throw new PluginTierRefusalError(
                `Plugin "${manifest.id}" requires "trusted" tier for "network.outbound".`,
                'network.outbound',
                'trusted',
              );
            }
            guard.enforce('runtime', 'network.outbound');
            const effectiveInit: PluginHostFetchInit | undefined =
              allowedDomains !== undefined
                ? { ...(init ?? {}), allowedDomains }
                : init;
            if (ctx.callbacks.hostFetch) {
              const norm = normalizeAndValidatePluginFetchRequest(pluginId, url, effectiveInit);
              const normalizedInit: PluginHostFetchInit = {
                method: norm.method,
                headers: norm.headers,
                ...(norm.timeoutMs !== undefined ? { timeoutMs: norm.timeoutMs } : {}),
                ...(norm.body !== undefined ? { body: norm.body } : {}),
                ...(norm.allowedDomains !== undefined ? { allowedDomains: norm.allowedDomains } : {}),
              };
              return ctx.callbacks.hostFetch(pluginId, norm.url, normalizedInit, call);
            }
            return defaultHostFetch(pluginId, url, effectiveInit, call);
          },
          hostExec: async (pluginId, command, args, opts, call) => {
            mayAskOthers();
            if (effectiveTier !== 'trusted') {
              throw new PluginTierRefusalError(
                `Plugin "${manifest.id}" requires "trusted" tier for "shell.exec".`,
                'shell.exec',
                'trusted',
              );
            }
            guard.enforce('runtime', 'shell.exec');
            if (ctx.callbacks.hostExec) {
              const { normalizedOpts } = await normalizeAndValidatePluginExecRequest(ctx, pluginId, guard, command, args, opts, call.signal);
              return ctx.callbacks.hostExec(pluginId, command, args, normalizedOpts, call);
            }
            return defaultHostExec(ctx, pluginId, guard, command, args, opts, call);
          },
          hostStorageGet: (_pluginId, key, takeRoom) =>
            (ctx.callbacks.hostStorageGet ?? ctx.valuesInMemory.hostStorageGet)(manifest.id, key, takeRoom),
          hostStorageSet: (_pluginId, key, value) =>
            (ctx.callbacks.hostStorageSet ?? ctx.valuesInMemory.hostStorageSet)(manifest.id, key, value),
          hostStorageDelete: (_pluginId, key) =>
            (ctx.callbacks.hostStorageDelete ?? ctx.valuesInMemory.hostStorageDelete)(manifest.id, key),
          hostStorageList: (_pluginId, prefix, takeRoom) =>
            (ctx.callbacks.hostStorageList ?? ctx.valuesInMemory.hostStorageList)(manifest.id, prefix, takeRoom),
          onToolRegistered: (tool) => {
            if (unloadState.unloaded) {
              throw new Error(`Plugin "${manifest.id}" is unloaded.`);
            }
            guard.enforce('runtime', 'register.tool');
            guard.enforce('tools', tool.name);
            if (stagedTools.length >= MAX_PLUGIN_REGISTRATIONS_PER_SURFACE) {
              throw new Error(`Plugin "${manifest.id}" exceeded maximum tool registrations (${MAX_PLUGIN_REGISTRATIONS_PER_SURFACE}).`);
            }
            if (!PLUGIN_TOOL_NAME_RE.test(tool.name)) {
              throw new Error(`Plugin "${manifest.id}" tool name "${tool.name}" must match ${PLUGIN_TOOL_NAME_RE.source}.`);
            }
            if (seenToolNames.has(tool.name)) {
              throw new Error(`Plugin "${manifest.id}" registered duplicate tool "${tool.name}".`);
            }
            if (!RISK_CLASS_SET.has(tool.riskClass)) {
              throw new Error(`Plugin "${manifest.id}" tool "${tool.name}" declared invalid riskClass "${String(tool.riskClass)}".`);
            }
            const toolOwner = findToolOwner(ctx.activePlugins, tool.name, manifest.id);
            if (toolOwner) {
              throw new Error(`Tool "${tool.name}" is already registered by plugin "${toolOwner}".`);
            }
            seenToolNames.add(tool.name);
            const zodSchema = jsonSchemaToZod(tool.inputSchema);
            const boundedDesc = firstChars(tool.description || `Plugin tool "${tool.name}" from ${manifest.id}`, MAX_PLUGIN_DESCRIPTION_CHARS);
            const effectiveRiskClass = clampPluginToolRiskClass(tool.riskClass, activeCapSet);
            const reg: PluginRuntimeToolRegistration = {
              pluginId: manifest.id,
              name: tool.name,
              description: boundedDesc,
              riskClass: effectiveRiskClass,
              grantedCapabilities: [...activeCapSet],
              schema: tool.schema,
              inputSchema: tool.inputSchema,
              zodSchema,
              execute: async (args, toolCtx) => {
                if (unloadState.unloaded) {
                  throw new Error(`Plugin "${manifest.id}" is unloaded.`);
                }
                guard.enforce('runtime', 'register.tool');
                guard.enforce('tools', tool.name);
                const scopedRoot =
                  normalizePluginWorkspaceRoot(toolCtx?.cwd ?? toolCtx?.workspaceRoot)
                  ?? (toolCtx?.sessionId
                    ? normalizePluginWorkspaceRoot(ctx.resolveSessionWorkspaceRootFn?.(toolCtx.sessionId))
                    : undefined);
                return runForChat(toolCtx?.sessionId, () => runWithPluginWorkspaceRoot(scopedRoot, () => tool.execute(args)));
              },
            };
            bridgedToolMap.set(tool, reg);
            stagedTools.push(reg);
            if (activeCommitState.committed && !unloadState.unloaded) {
              try {
                ctx.callbacks.registerTool?.(reg);
              } catch (err) {
                bridgedToolMap.delete(tool);
                seenToolNames.delete(reg.name);
                const idx = stagedTools.indexOf(reg);
                if (idx >= 0) stagedTools.splice(idx, 1);
                throw err;
              }
              refreshCommittedStatus();
            }
          },
          onToolUnregistered: (tool) => {
            const reg = bridgedToolMap.get(tool);
            if (!reg) return;
            bridgedToolMap.delete(tool);
            seenToolNames.delete(reg.name);
            const idx = stagedTools.indexOf(reg);
            if (idx >= 0) {
              stagedTools.splice(idx, 1);
              if (activeCommitState.committed && !unloadState.unloaded) {
                ctx.callbacks.unregisterTool?.(reg.name, manifest.id);
                refreshCommittedStatus();
              }
            }
          },
          onCommandRegistered: (cmd) => {
            if (unloadState.unloaded) {
              throw new Error(`Plugin "${manifest.id}" is unloaded.`);
            }
            guard.enforce('runtime', 'register.command');
            if (stagedCommands.length >= MAX_PLUGIN_REGISTRATIONS_PER_SURFACE) {
              throw new Error(`Plugin "${manifest.id}" exceeded maximum command registrations (${MAX_PLUGIN_REGISTRATIONS_PER_SURFACE}).`);
            }
            const normalizedCmdName = normalizePluginCommandName(cmd.name);
            if (!normalizedCmdName) {
              throw new Error(
                `Plugin "${manifest.id}" command name "${cmd.name}" is invalid: must match optional "/" followed by ${PLUGIN_COMMAND_NAME_RE.source}.`,
              );
            }
            const normalizedCmdKey = normalizedCmdName.toLowerCase();
            if (seenCommandNames.has(normalizedCmdKey)) {
              throw new Error(`Plugin "${manifest.id}" registered duplicate command "${normalizedCmdName}".`);
            }
            const cmdOwner = findCommandOwner(ctx.activePlugins, normalizedCmdName, manifest.id);
            if (cmdOwner) {
              throw new Error(`Command "${normalizedCmdName}" is already registered by plugin "${cmdOwner}".`);
            }
            seenCommandNames.add(normalizedCmdKey);
            const reg: PluginRuntimeCommandRegistration = {
              pluginId: manifest.id,
              name: normalizedCmdName,
              description: firstChars(cmd.description, MAX_PLUGIN_DESCRIPTION_CHARS),
              execute: async (args, print, cmdCtx) => {
                if (unloadState.unloaded) {
                  throw new Error(`Plugin "${manifest.id}" is unloaded.`);
                }
                guard.enforce('runtime', 'register.command');
                const rawRoot =
                  cmdCtx && typeof cmdCtx['workspaceRoot'] === 'string'
                    ? normalizePluginWorkspaceRoot(cmdCtx['workspaceRoot'])
                    : cmdCtx && typeof cmdCtx['cwd'] === 'string'
                      ? normalizePluginWorkspaceRoot(cmdCtx['cwd'])
                      : cmdCtx && typeof cmdCtx['sessionId'] === 'string'
                        ? normalizePluginWorkspaceRoot(ctx.resolveSessionWorkspaceRootFn?.(cmdCtx['sessionId']))
                        : undefined;
                return runForChat(cmdCtx?.['sessionId'], () => runWithPluginWorkspaceRoot(rawRoot, () => cmd.execute(args, print, cmdCtx)));
              },
            };
            bridgedCommandMap.set(cmd, reg);
            stagedCommands.push(reg);
            if (activeCommitState.committed && !unloadState.unloaded) {
              try {
                ctx.callbacks.registerCommand?.(reg);
              } catch (err) {
                bridgedCommandMap.delete(cmd);
                seenCommandNames.delete(normalizedCmdKey);
                const idx = stagedCommands.indexOf(reg);
                if (idx >= 0) stagedCommands.splice(idx, 1);
                throw err;
              }
              refreshCommittedStatus();
            }
          },
          onCommandUnregistered: (cmd) => {
            const reg = bridgedCommandMap.get(cmd);
            if (!reg) return;
            bridgedCommandMap.delete(cmd);
            seenCommandNames.delete(reg.name.toLowerCase());
            const idx = stagedCommands.indexOf(reg);
            if (idx >= 0) {
              stagedCommands.splice(idx, 1);
              if (activeCommitState.committed && !unloadState.unloaded) {
                ctx.callbacks.unregisterCommand?.(reg.name, manifest.id);
                refreshCommittedStatus();
              }
            }
          },
          onHookRegistered: (hook) => {
            if (unloadState.unloaded) {
              throw new Error(`Plugin "${manifest.id}" is unloaded.`);
            }
            guard.enforce('runtime', 'register.hook');
            guard.enforce('hooks', hook.pattern);
            if (stagedHooks.length >= MAX_PLUGIN_REGISTRATIONS_PER_SURFACE) {
              throw new Error(`Plugin "${manifest.id}" exceeded maximum hook registrations (${MAX_PLUGIN_REGISTRATIONS_PER_SURFACE}).`);
            }
            if (hook.type !== 'callback' && effectiveTier !== 'trusted') {
              const safeHookType = String(hook.type).slice(0, 64);
              throw new PluginTierRefusalError(
                `Hook type "${safeHookType}" from plugin "${manifest.id}" requires "trusted" tier.`,
                `register.hook:${safeHookType}`,
                'trusted',
              );
            }
            if (hook.type === 'command') {
              guard.enforce('runtime', 'shell.exec');
            }
            const reg: PluginRuntimeHookRegistration = {
              pluginId: manifest.id,
              pattern: hook.pattern,
              type: hook.type,
              ...(hook.command !== undefined ? { command: hook.command } : {}),
              ...(hook.prompt !== undefined ? { prompt: hook.prompt } : {}),
              ...(hook.match !== undefined ? { match: hook.match } : {}),
              ...(hook.timeoutMs !== undefined ? { timeoutMs: hook.timeoutMs } : {}),
              ...(hook.action !== undefined ? { action: hook.action } : {}),
              ...(hook.message !== undefined ? { message: hook.message } : {}),
              invoke: async (payload) => {
                if (unloadState.unloaded) {
                  throw new Error(`Plugin "${manifest.id}" is unloaded.`);
                }
                guard.enforce('runtime', 'register.hook');
                guard.enforce('hooks', hook.pattern);
                if (hook.type === 'command') {
                  guard.enforce('runtime', 'shell.exec');
                }
                const payloadRec =
                  payload && typeof payload === 'object' && !Array.isArray(payload)
                    ? (payload as Record<string, unknown>)
                    : undefined;
                const scopedRoot =
                  normalizePluginWorkspaceRoot(
                    typeof payloadRec?.['cwd'] === 'string'
                      ? payloadRec['cwd']
                      : typeof payloadRec?.['workspaceRoot'] === 'string'
                        ? payloadRec['workspaceRoot']
                        : undefined,
                  )
                  ?? (typeof payloadRec?.['sessionId'] === 'string'
                    ? normalizePluginWorkspaceRoot(ctx.resolveSessionWorkspaceRootFn?.(payloadRec['sessionId']))
                    : undefined);
                return runForChat(payloadRec?.['sessionId'], () => runWithPluginWorkspaceRoot(scopedRoot, () => hook.invoke(payload)));
              },
            };
            bridgedHookMap.set(hook, reg);
            stagedHooks.push(reg);
            if (activeCommitState.committed && !unloadState.unloaded) {
              try {
                ctx.callbacks.registerHook?.(reg);
              } catch (err) {
                bridgedHookMap.delete(hook);
                const idx = stagedHooks.indexOf(reg);
                if (idx >= 0) stagedHooks.splice(idx, 1);
                throw err;
              }
              refreshCommittedStatus();
            }
          },
          onHookUnregistered: (hook) => {
            const reg = bridgedHookMap.get(hook);
            if (!reg) return;
            bridgedHookMap.delete(hook);
            const idx = stagedHooks.indexOf(reg);
            if (idx >= 0) {
              stagedHooks.splice(idx, 1);
              if (activeCommitState.committed && !unloadState.unloaded) {
                ctx.callbacks.unregisterHook?.(reg.pattern, manifest.id, reg);
                refreshCommittedStatus();
              }
            }
          },
          onProviderRegistered: (name, config, bridgedProvider) => {
            if (unloadState.unloaded) {
              throw new Error(`Plugin "${manifest.id}" is unloaded.`);
            }
            guard.enforce('runtime', 'register.provider');
            if (stagedProviders.length >= MAX_PLUGIN_REGISTRATIONS_PER_SURFACE) {
              throw new Error(`Plugin "${manifest.id}" exceeded maximum provider registrations (${MAX_PLUGIN_REGISTRATIONS_PER_SURFACE}).`);
            }
            const providerErr = validatePluginProviderRegistration(manifest.id, effectiveTier, name, config);
            if (providerErr) {
              throw new Error(providerErr);
            }
            const normalizedProviderName = name.toLowerCase();
            if (seenProviderNames.has(normalizedProviderName)) {
              throw new Error(`Plugin "${manifest.id}" registered duplicate provider "${name}".`);
            }
            const providerOwner = findProviderOwner(ctx.activePlugins, name, manifest.id);
            if (providerOwner) {
              throw new Error(`Provider "${name}" is already registered by plugin "${providerOwner}".`);
            }
            seenProviderNames.add(normalizedProviderName);
            const reg: PluginRuntimeProviderRegistration = {
              pluginId: manifest.id,
              trustTier: effectiveTier,
              name,
              baseURL: typeof config['baseURL'] === 'string' ? config['baseURL'] : '',
              models: Array.isArray(config['models']) ? [...(config['models'] as unknown[])] : [],
              config,
            };
            if (bridgedProvider) bridgedProviderMap.set(bridgedProvider, reg);
            stagedProviders.push(reg);
            if (activeCommitState.committed && !unloadState.unloaded) {
              try {
                ctx.callbacks.registerProvider?.(reg);
              } catch (err) {
                if (bridgedProvider) bridgedProviderMap.delete(bridgedProvider);
                seenProviderNames.delete(normalizedProviderName);
                const idx = stagedProviders.indexOf(reg);
                if (idx >= 0) stagedProviders.splice(idx, 1);
                throw err;
              }
              refreshCommittedStatus();
            }
          },
          onProviderUnregistered: (bridgedProvider) => {
            const lowerName = bridgedProvider.name.toLowerCase();
            const reg = bridgedProviderMap.get(bridgedProvider)
              ?? stagedProviders.find((p) => p.name.toLowerCase() === lowerName);
            if (!reg) return;
            bridgedProviderMap.delete(bridgedProvider);
            seenProviderNames.delete(reg.name.toLowerCase());
            const idx = stagedProviders.indexOf(reg);
            if (idx >= 0) {
              stagedProviders.splice(idx, 1);
              if (activeCommitState.committed && !unloadState.unloaded) {
                ctx.callbacks.unregisterProvider?.(reg.name, manifest.id);
                refreshCommittedStatus();
              }
            }
          },
          onVirtualModelRegistered: (model) => {
            if (unloadState.unloaded) {
              throw new Error(`Plugin "${manifest.id}" is unloaded.`);
            }
            guard.enforce('runtime', 'register.provider');
            if (stagedVirtualModels.length >= MAX_PLUGIN_REGISTRATIONS_PER_SURFACE) {
              throw new Error(`Plugin "${manifest.id}" exceeded maximum virtual model registrations (${MAX_PLUGIN_REGISTRATIONS_PER_SURFACE}).`);
            }
            const vmErr = validatePluginVirtualModelRegistration(model.id, model.providerName, effectiveTier);
            if (vmErr) {
              throw new Error(vmErr);
            }
            const lowerModelKey = model.id.toLowerCase();
            const qualifiedModelKey = model.providerName ? `${model.providerName}/${model.id}`.toLowerCase() : undefined;
            if (
              seenVirtualModelIds.has(lowerModelKey)
              || (qualifiedModelKey !== undefined && seenVirtualModelIds.has(qualifiedModelKey))
            ) {
              throw new Error(`Plugin "${manifest.id}" registered duplicate virtual model "${model.id}".`);
            }
            const vmOwner = findVirtualModelOwner(ctx.activePlugins, model.id, model.providerName, manifest.id);
            if (vmOwner) {
              throw new Error(`Virtual model "${model.id}" is already registered by plugin "${vmOwner}".`);
            }
            seenVirtualModelIds.add(lowerModelKey);
            if (qualifiedModelKey !== undefined) {
              seenVirtualModelIds.add(qualifiedModelKey);
            }
            const reg: PluginRuntimeVirtualModelRegistration = {
              pluginId: manifest.id,
              trustTier: effectiveTier,
              id: model.id,
              ...(model.displayName !== undefined ? { displayName: model.displayName } : {}),
              ...(model.description !== undefined ? { description: model.description } : {}),
              ...(model.providerName !== undefined ? { providerName: model.providerName } : {}),
              route: async (routeCtx) => {
                if (unloadState.unloaded) {
                  throw new Error(`Plugin "${manifest.id}" is unloaded.`);
                }
                guard.enforce('runtime', 'register.provider');
                return model.route(routeCtx);
              },
            };
            bridgedVirtualModelMap.set(model, reg);
            stagedVirtualModels.push(reg);
            if (activeCommitState.committed && !unloadState.unloaded) {
              try {
                ctx.callbacks.registerVirtualModel?.(reg);
              } catch (err) {
                bridgedVirtualModelMap.delete(model);
                seenVirtualModelIds.delete(lowerModelKey);
                if (qualifiedModelKey !== undefined) {
                  seenVirtualModelIds.delete(qualifiedModelKey);
                }
                const idx = stagedVirtualModels.indexOf(reg);
                if (idx >= 0) stagedVirtualModels.splice(idx, 1);
                throw err;
              }
              refreshCommittedStatus();
            }
          },
          onVirtualModelUnregistered: (model) => {
            const reg = bridgedVirtualModelMap.get(model);
            if (!reg) return;
            bridgedVirtualModelMap.delete(model);
            seenVirtualModelIds.delete(reg.id.toLowerCase());
            if (reg.providerName) {
              seenVirtualModelIds.delete(`${reg.providerName}/${reg.id}`.toLowerCase());
            }
            const idx = stagedVirtualModels.indexOf(reg);
            if (idx >= 0) {
              stagedVirtualModels.splice(idx, 1);
              if (activeCommitState.committed && !unloadState.unloaded) {
                ctx.callbacks.unregisterVirtualModel?.(reg.id, manifest.id);
                refreshCommittedStatus();
              }
            }
          },
          onGatewayMethodRegistered: (descriptor, handler, bridgedGw) => {
            if (unloadState.unloaded) {
              throw new Error(`Plugin "${manifest.id}" is unloaded.`);
            }
            guard.enforce('runtime', 'register.gateway');
            if (stagedGatewayMethods.length >= MAX_PLUGIN_REGISTRATIONS_PER_SURFACE) {
              throw new Error(`Plugin "${manifest.id}" exceeded maximum gateway method registrations (${MAX_PLUGIN_REGISTRATIONS_PER_SURFACE}).`);
            }
            const id = typeof descriptor['id'] === 'string' ? descriptor['id'] : String(descriptor['method'] ?? '');
            const method = typeof descriptor['method'] === 'string' ? descriptor['method'] : id;
            if (isInvalidSelectorIdentifier(id) || isInvalidSelectorIdentifier(method)) {
              throw new Error(`Plugin "${manifest.id}" gateway method "${id}" / "${method}" contains invalid selector characters.`);
            }
            if (
              seenGatewayIds.has(id)
              || seenGatewayMethods.has(id)
              || seenGatewayIds.has(method)
              || seenGatewayMethods.has(method)
            ) {
              throw new Error(`Plugin "${manifest.id}" registered duplicate gateway method "${id}" (method "${method}").`);
            }
            const gwOwner = findGatewayMethodOwner(ctx.activePlugins, id, manifest.id) ?? findGatewayMethodOwner(ctx.activePlugins, method, manifest.id);
            if (gwOwner) {
              throw new Error(`Gateway method "${id}" (method "${method}") is already registered by plugin "${gwOwner}".`);
            }
            seenGatewayIds.add(id);
            seenGatewayMethods.add(method);
            const access = (descriptor['access'] as 'public' | 'authenticated' | 'operator' | 'internal') ?? 'authenticated';
            const transport = Array.isArray(descriptor['transport'])
              ? (descriptor['transport'] as ('internal' | 'http' | 'ws' | 'ipc')[])
              : (['internal'] as const);
            const reg: PluginRuntimeGatewayMethodRegistration = {
              pluginId: manifest.id,
              id,
              method,
              access,
              transport,
              descriptor,
              invoke: async (args) => {
                if (unloadState.unloaded) {
                  throw new Error(`Plugin "${manifest.id}" is unloaded.`);
                }
                guard.enforce('runtime', 'register.gateway');
                return handler(args);
              },
            };
            if (bridgedGw) bridgedGatewayMap.set(bridgedGw, reg);
            stagedGatewayMethods.push(reg);
            if (activeCommitState.committed && !unloadState.unloaded) {
              try {
                ctx.callbacks.registerGatewayMethod?.(reg);
              } catch (err) {
                if (bridgedGw) bridgedGatewayMap.delete(bridgedGw);
                seenGatewayIds.delete(reg.id);
                seenGatewayMethods.delete(reg.method);
                const idx = stagedGatewayMethods.indexOf(reg);
                if (idx >= 0) stagedGatewayMethods.splice(idx, 1);
                throw err;
              }
              refreshCommittedStatus();
            }
          },
          onGatewayMethodUnregistered: (bridgedGw) => {
            const reg = bridgedGatewayMap.get(bridgedGw)
              ?? stagedGatewayMethods.find((g) => g.id === bridgedGw.id);
            if (!reg) return;
            bridgedGatewayMap.delete(bridgedGw);
            seenGatewayIds.delete(reg.id);
            seenGatewayMethods.delete(reg.method);
            const idx = stagedGatewayMethods.indexOf(reg);
            if (idx >= 0) {
              stagedGatewayMethods.splice(idx, 1);
              if (activeCommitState.committed && !unloadState.unloaded) {
                ctx.callbacks.unregisterGatewayMethod?.(reg.id, manifest.id);
                refreshCommittedStatus();
              }
            }
          },
          onChannelPluginRegistered: (channel) => {
            if (unloadState.unloaded) {
              throw new Error(`Plugin "${manifest.id}" is unloaded.`);
            }
            guard.enforce('runtime', 'register.channel');
            if (stagedChannels.length >= MAX_PLUGIN_REGISTRATIONS_PER_SURFACE) {
              throw new Error(`Plugin "${manifest.id}" exceeded maximum channel registrations (${MAX_PLUGIN_REGISTRATIONS_PER_SURFACE}).`);
            }
            if (isInvalidSelectorIdentifier(channel.id) || isInvalidSelectorIdentifier(channel.surface)) {
              throw new Error(`Plugin "${manifest.id}" channel "${channel.id}" / surface "${channel.surface}" contains invalid selector characters.`);
            }
            guard.enforce('channels', channel.id);
            guard.enforce('channels', channel.surface);
            const pathErr = validatePluginChannelWebhookPath(channel.webhookPath);
            if (pathErr) {
              throw new Error(pathErr);
            }
            const normalizedWebhookPath = channel.webhookPath.toLowerCase();
            if (seenChannelIds.has(channel.id)) {
              throw new Error(`Plugin "${manifest.id}" registered duplicate channel "${channel.id}".`);
            }
            if (seenChannelWebhookPaths.has(normalizedWebhookPath)) {
              throw new Error(`Plugin "${manifest.id}" registered duplicate channel webhookPath "${channel.webhookPath}".`);
            }
            const channelOwner = findChannelOwner(ctx.activePlugins, channel.id, channel.webhookPath, manifest.id);
            if (channelOwner) {
              throw new Error(`Channel "${channel.id}" (path "${channel.webhookPath}") is already registered by plugin "${channelOwner}".`);
            }
            seenChannelIds.add(channel.id);
            seenChannelWebhookPaths.add(normalizedWebhookPath);
            const reg: PluginRuntimeChannelRegistration = {
              pluginId: manifest.id,
              id: channel.id,
              surface: channel.surface,
              webhookPath: channel.webhookPath,
              handleWebhook: async (body, headers) => {
                if (unloadState.unloaded) {
                  throw new Error(`Plugin "${manifest.id}" is unloaded.`);
                }
                guard.enforce('runtime', 'register.channel');
                guard.enforce('channels', channel.id);
                guard.enforce('channels', channel.surface);
                return channel.handleWebhook(body, headers);
              },
              ...(channel.send
                ? {
                    send: async (message: unknown) => {
                      if (unloadState.unloaded) {
                        throw new Error(`Plugin "${manifest.id}" is unloaded.`);
                      }
                      guard.enforce('runtime', 'register.channel');
                      guard.enforce('channels', channel.id);
                      guard.enforce('channels', channel.surface);
                      return channel.send!(message);
                    },
                  }
                : {}),
            };
            bridgedChannelMap.set(channel, reg);
            stagedChannels.push(reg);
            if (activeCommitState.committed && !unloadState.unloaded) {
              try {
                ctx.callbacks.registerChannelPlugin?.(reg);
              } catch (err) {
                bridgedChannelMap.delete(channel);
                seenChannelIds.delete(reg.id);
                seenChannelWebhookPaths.delete(normalizedWebhookPath);
                const idx = stagedChannels.indexOf(reg);
                if (idx >= 0) stagedChannels.splice(idx, 1);
                throw err;
              }
              refreshCommittedStatus();
            }
          },
          onChannelPluginUnregistered: (channel) => {
            const reg = bridgedChannelMap.get(channel)
              ?? stagedChannels.find((c) => c.id === channel.id);
            if (!reg) return;
            bridgedChannelMap.delete(channel);
            seenChannelIds.delete(reg.id);
            seenChannelWebhookPaths.delete(reg.webhookPath.toLowerCase());
            const idx = stagedChannels.indexOf(reg);
            if (idx >= 0) {
              stagedChannels.splice(idx, 1);
              if (activeCommitState.committed && !unloadState.unloaded) {
                ctx.callbacks.unregisterChannelPlugin?.(reg.id, manifest.id);
                refreshCommittedStatus();
              }
            }
          },
          onPanelRegistered: (panel) => {
            if (unloadState.unloaded) {
              throw new Error(`Plugin "${manifest.id}" is unloaded.`);
            }
            guard.enforce('runtime', 'register.panel');
            if (stagedPanels.length >= MAX_PLUGIN_REGISTRATIONS_PER_SURFACE) {
              throw new Error(`Plugin "${manifest.id}" exceeded maximum panel registrations (${MAX_PLUGIN_REGISTRATIONS_PER_SURFACE}).`);
            }
            if (panel.id.length > MAX_PLUGIN_PANEL_ID_CHARS || isInvalidSelectorIdentifier(panel.id)) {
              throw new Error(`Plugin "${manifest.id}" panel id "${panel.id}" is invalid or exceeds maximum length (${MAX_PLUGIN_PANEL_ID_CHARS} chars).`);
            }
            const lowerPanelKey = panel.id.toLowerCase();
            if (seenPanelIds.has(lowerPanelKey)) {
              throw new Error(`Plugin "${manifest.id}" registered duplicate panel "${panel.id}".`);
            }
            seenPanelIds.add(lowerPanelKey);
            const reg: PluginRuntimePanelRegistration = {
              pluginId: manifest.id,
              id: panel.id,
              title: firstChars(panel.title, MAX_PLUGIN_PANEL_TITLE_CHARS),
              ...(panel.slot !== undefined ? { slot: panel.slot } : {}),
              ...(panel.description !== undefined ? { description: panel.description } : {}),
              hasActions: panel.hasActions,
              render: async (width, height) => {
                if (unloadState.unloaded) {
                  throw new Error(`Plugin "${manifest.id}" is unloaded.`);
                }
                guard.enforce('runtime', 'register.panel');
                return panel.render(width, height);
              },
              renderStructured: async (width, height) => {
                if (unloadState.unloaded) {
                  throw new Error(`Plugin "${manifest.id}" is unloaded.`);
                }
                guard.enforce('runtime', 'register.panel');
                const rendered = await panel.renderStructured(width, height);
                const css = newInstance?.css;
                return css !== undefined && rendered.structured?.uiHtml?.trim() ? { ...rendered, styleSheet: css } : rendered;
              },
              ...(panel.onAction
                ? {
                    onAction: async (actionId: string, payload?: unknown) => {
                      if (unloadState.unloaded) {
                        throw new Error(`Plugin "${manifest.id}" is unloaded.`);
                      }
                      guard.enforce('runtime', 'register.panel');
                      return panel.onAction!(actionId, payload);
                    },
                  }
                : {}),
            };
            bridgedPanelMap.set(panel, reg);
            stagedPanels.push(reg);
            if (activeCommitState.committed && !unloadState.unloaded) {
              try {
                ctx.callbacks.registerPanel?.(reg);
              } catch (err) {
                bridgedPanelMap.delete(panel);
                seenPanelIds.delete(lowerPanelKey);
                const idx = stagedPanels.indexOf(reg);
                if (idx >= 0) stagedPanels.splice(idx, 1);
                throw err;
              }
              refreshCommittedStatus();
            }
          },
          onPanelUnregistered: (panel) => {
            const reg = bridgedPanelMap.get(panel);
            if (!reg) return;
            bridgedPanelMap.delete(panel);
            seenPanelIds.delete(reg.id.toLowerCase());
            const idx = stagedPanels.indexOf(reg);
            if (idx >= 0) {
              stagedPanels.splice(idx, 1);
              if (activeCommitState.committed && !unloadState.unloaded) {
                ctx.callbacks.unregisterPanel?.(reg.id, manifest.id);
                refreshCommittedStatus();
              }
            }
          },
          onEventSubscribed: (eventName) => {
            if (unloadState.unloaded) {
              throw new Error(`Plugin "${manifest.id}" is unloaded.`);
            }
            if (eventName.length > MAX_PLUGIN_EVENT_NAME_CHARS) {
              throw new Error(`Event name exceeds maximum length (${MAX_PLUGIN_EVENT_NAME_CHARS} chars).`);
            }
            const subCheck = isPluginEventSubscriptionAllowed(eventName, effectiveTier, activeCapSet);
            if (!subCheck.allowed) {
              throw new Error(subCheck.reason ?? `Plugin "${manifest.id}" is not permitted to subscribe to "${eventName}".`);
            }
            const sub: PluginRuntimeEventSubscription = { pluginId: manifest.id, eventName };
            if (!stagedEventSubscriptions.some((s) => s.eventName === eventName)) {
              if (stagedEventSubscriptions.length >= MAX_PLUGIN_EVENT_SUBSCRIPTIONS) {
                throw new Error(`Plugin "${manifest.id}" exceeded maximum event subscriptions (${MAX_PLUGIN_EVENT_SUBSCRIPTIONS}).`);
              }
              stagedEventSubscriptions.push(sub);
              if (activeCommitState.committed && !unloadState.unloaded) {
                try {
                  ctx.callbacks.onEvent?.(sub);
                } catch (err) {
                  const idx = stagedEventSubscriptions.indexOf(sub);
                  if (idx >= 0) stagedEventSubscriptions.splice(idx, 1);
                  throw err;
                }
                refreshCommittedStatus();
              }
            }
          },
          onEventUnsubscribed: (eventName) => {
            const idx = stagedEventSubscriptions.findIndex((s) => s.eventName === eventName);
            if (idx >= 0) {
              const [removed] = stagedEventSubscriptions.splice(idx, 1);
              if (removed && activeCommitState.committed && !unloadState.unloaded) {
                ctx.callbacks.offEvent?.(eventName, manifest.id, removed);
                refreshCommittedStatus();
              }
            }
          },
          reserveEventEmit: (eventName) => reservePluginEventEmit(ctx, manifest.id, eventName, effectiveTier),
          onEventEmitted: async (eventName, payload, meta) => {
            if (unloadState.unloaded) return;
            const emitRes = await emitPluginEvent(ctx, eventName, payload, manifest.id, {
              ...(meta ?? {}),
              sourceTrustTier: effectiveTier,
              isSystemSource: false,
            });
            if (emitRes.dropped) {
              throw new Error(emitRes.reason ?? `Event "${eventName}" was dropped by event bus.`);
            }
          },
          ui: {
            notify: (message, level) => {
              if (unloadState.unloaded) return;
              ctx.callbacks.uiNotify?.({
                pluginId: manifest.id,
                kind: 'notify',
                message,
                ...(level !== undefined ? { level } : {}),
              });
            },
            setStatus: (key, text) => {
              if (unloadState.unloaded) return;
              hasShown = true;
              ctx.callbacks.uiNotify?.({
                pluginId: manifest.id,
                kind: 'status',
                key,
                message: text,
              });
            },
            setWidget: (id, content) => {
              if (unloadState.unloaded) return;
              hasShown = true;
              ctx.callbacks.uiNotify?.({
                pluginId: manifest.id,
                kind: 'widget',
                key: id,
                message: content,
              });
            },
            select: async (prompt, choices, call) => {
              const answer = await askUser({ kind: 'select', prompt, choices }, call);
              return typeof answer === 'string' ? answer : undefined;
            },
            confirm: async (prompt, call) => {
              const answer = await askUser({ kind: 'confirm', prompt }, call);
              return typeof answer === 'boolean' ? answer : undefined;
            },
            input: async (prompt, call) => {
              const answer = await askUser({ kind: 'input', prompt }, call);
              return typeof answer === 'string' ? answer : undefined;
            },
          },
          onQuarantined: (reason) => {
            endedBecause = reason;
            ctx.handlePluginQuarantined(manifest.id, unloadState, reason);
          },
        },
      });

      if (ctx.isDisposed() || newInstance.disposed || unloadState.unloaded || end.aborted) {
        unloadState.unloaded = true;
        throw endedMeanwhile();
      }
      for (const line of leftOutLines(newInstance.leftOut)) ctx.callbacks.log?.(manifest.id, 'warn', line);

      // Nothing waits between here and where the plugin is entered.
      for (const tool of stagedTools) {
        const owner = findToolOwner(ctx.activePlugins, tool.name, manifest.id);
        if (owner) throw new Error(`Tool "${tool.name}" is already registered by plugin "${owner}".`);
      }
      for (const cmd of stagedCommands) {
        const owner = findCommandOwner(ctx.activePlugins, cmd.name, manifest.id);
        if (owner) throw new Error(`Command "${cmd.name}" is already registered by plugin "${owner}".`);
      }
      for (const provider of stagedProviders) {
        const owner = findProviderOwner(ctx.activePlugins, provider.name, manifest.id);
        if (owner) throw new Error(`Provider "${provider.name}" is already registered by plugin "${owner}".`);
      }
      for (const model of stagedVirtualModels) {
        const owner = findVirtualModelOwner(ctx.activePlugins, model.id, model.providerName, manifest.id);
        if (owner) throw new Error(`Virtual model "${model.id}" is already registered by plugin "${owner}".`);
      }
      for (const gw of stagedGatewayMethods) {
        const owner = findGatewayMethodOwner(ctx.activePlugins, gw.id, manifest.id) ?? findGatewayMethodOwner(ctx.activePlugins, gw.method, manifest.id);
        if (owner) throw new Error(`Gateway method "${gw.id}" (method "${gw.method}") is already registered by plugin "${owner}".`);
      }
      for (const ch of stagedChannels) {
        const owner = findChannelOwner(ctx.activePlugins, ch.id, ch.webhookPath, manifest.id);
        if (owner) throw new Error(`Channel "${ch.id}" (path "${ch.webhookPath}") is already registered by plugin "${owner}".`);
      }

      // The row, with a trust that may be another one now, is there before the callbacks, as they may read it.
      const activeRecord: ActivePluginRecord = {
        id: manifest.id,
        displayName: manifest.name,
        version: manifest.version,
        trustTier: effectiveTier,
        start,
        guard,
        instance: newInstance,
        unloadState,
        events: new EventsForPlugin(),
        tools: stagedTools,
        commands: stagedCommands,
        hooks: stagedHooks,
        providers: stagedProviders,
        virtualModels: stagedVirtualModels,
        gatewayMethods: stagedGatewayMethods,
        channels: stagedChannels,
        panels: stagedPanels,
        eventSubscriptions: stagedEventSubscriptions,
      };
      ctx.statuses.set(manifest.id, buildActivePluginStatus(activeRecord));

      const committedTools: PluginRuntimeToolRegistration[] = [];
      const committedCommands: PluginRuntimeCommandRegistration[] = [];
      const committedHooks: PluginRuntimeHookRegistration[] = [];
      const committedProviders: PluginRuntimeProviderRegistration[] = [];
      const committedVirtualModels: PluginRuntimeVirtualModelRegistration[] = [];
      const committedGatewayMethods: PluginRuntimeGatewayMethodRegistration[] = [];
      const committedChannels: PluginRuntimeChannelRegistration[] = [];
      const committedPanels: PluginRuntimePanelRegistration[] = [];
      const committedEvents: PluginRuntimeEventSubscription[] = [];
      try {
        for (const tool of stagedTools) {
          ctx.callbacks.registerTool?.(tool);
          committedTools.push(tool);
        }
        for (const cmd of stagedCommands) {
          ctx.callbacks.registerCommand?.(cmd);
          committedCommands.push(cmd);
        }
        for (const hook of stagedHooks) {
          ctx.callbacks.registerHook?.(hook);
          committedHooks.push(hook);
        }
        for (const provider of stagedProviders) {
          ctx.callbacks.registerProvider?.(provider);
          committedProviders.push(provider);
        }
        for (const model of stagedVirtualModels) {
          ctx.callbacks.registerVirtualModel?.(model);
          committedVirtualModels.push(model);
        }
        for (const gw of stagedGatewayMethods) {
          ctx.callbacks.registerGatewayMethod?.(gw);
          committedGatewayMethods.push(gw);
        }
        for (const ch of stagedChannels) {
          ctx.callbacks.registerChannelPlugin?.(ch);
          committedChannels.push(ch);
        }
        for (const panel of stagedPanels) {
          ctx.callbacks.registerPanel?.(panel);
          committedPanels.push(panel);
        }
        for (const sub of stagedEventSubscriptions) {
          ctx.callbacks.onEvent?.(sub);
          committedEvents.push(sub);
        }
        activeCommitState.committed = true;
      } catch (commitErr) {
        unloadState.unloaded = true;
        for (const t of committedTools) {
          try { ctx.callbacks.unregisterTool?.(t.name, manifest.id); } catch { /* ignore */ }
        }
        for (const c of committedCommands) {
          try { ctx.callbacks.unregisterCommand?.(c.name, manifest.id); } catch { /* ignore */ }
        }
        for (const h of committedHooks) {
          try { ctx.callbacks.unregisterHook?.(h.pattern, manifest.id, h); } catch { /* ignore */ }
        }
        for (const p of committedProviders) {
          try { ctx.callbacks.unregisterProvider?.(p.name, manifest.id); } catch { /* ignore */ }
        }
        for (const m of committedVirtualModels) {
          try { ctx.callbacks.unregisterVirtualModel?.(m.id, manifest.id); } catch { /* ignore */ }
        }
        for (const g of committedGatewayMethods) {
          try { ctx.callbacks.unregisterGatewayMethod?.(g.id, manifest.id); } catch { /* ignore */ }
        }
        for (const ch of committedChannels) {
          try { ctx.callbacks.unregisterChannelPlugin?.(ch.id, manifest.id); } catch { /* ignore */ }
        }
        for (const panel of committedPanels) {
          try { ctx.callbacks.unregisterPanel?.(panel.id, manifest.id); } catch { /* ignore */ }
        }
        for (const sub of committedEvents) {
          try { ctx.callbacks.offEvent?.(sub.eventName, manifest.id, sub); } catch { /* ignore */ }
        }
        throw commitErr;
      }

      ctx.activePlugins.set(manifest.id, activeRecord);
      ctx.ranLast.delete(manifest.id);
      ctx.statuses.set(manifest.id, buildActivePluginStatus(activeRecord));
      return undefined;
    } catch (err) {
      unloadState.unloaded = true;
      if (newInstance) {
        try { newInstance.dispose(); } catch { /* ignore */ }
      }
      const why = err instanceof Error ? err.message : String(err);
      if (hasShown) {
        try { ctx.callbacks.onPluginUnloaded?.(manifest.id, why); } catch { /* best-effort */ }
      }
      return ctx.isDisposed() || end.aborted || ctx.unwanted.has(`plugin:${manifest.id}`) ? undefined : why;
    }
  }
}
