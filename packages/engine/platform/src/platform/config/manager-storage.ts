/**
 * manager-storage.ts — path bootstrap resolution, layered settings loading,
 * host-setting persistence/refresh, and bulk save with 3-way merge snapshots.
 */

import { existsSync, readFileSync } from 'fs';
import { dirname, join } from 'path';
import { isDeepStrictEqual } from 'node:util';
import { managedLockFolders } from '../runtime/settings/host-setting-policy-read.js';
import { requireSurfaceRoot, resolveSharedDirectory, resolveSurfaceDirectory, resolveSurfaceSharedFile } from '../runtime/surface-root.js';
import { ConfigError } from '../types/errors.js';
import { summarizeError } from '../utils/error-display.js';
import { logger } from '../utils/logger.js';
import { configKeyFacts } from './config-key-facts.js';
import { isDaemonOwnedConfigKey, listDaemonOwnedConfigPaths, type DaemonOwnedConfigPath } from './config-ownership.js';
import { daemonConfigPathForHome, overlayDaemonTierFrom, readDaemonTierFile } from './daemon-config-tier.js';
import { resolveOrCreateDaemonPath } from './daemon-tier-paths.js';
import { resolveGoodVibesDaemonHome } from './goodvibes-home.js';
import type { HostBooleanSettingHandle, HostManagedSettingLocks, HostSettings, HostSettingValue, HostSettingValues } from './host-settings.js';
import { cloneDefaultConfig, ensureSharedConfig, requireAbsoluteOwnedPath, sanitizeConfigShape } from './manager-bootstrap.js';
import {
  carryDaemonTierForward,
  carryDecisionModelsOffForward,
  carryForward,
  carryProjectSettings,
  dropCopiedConnectedHost,
  type CarryForwardHost,
} from './manager-carry-forward.js';
import {
  HostSettingsReadError,
  hostSettingsFileExists,
  readHostSettingValues,
  readHostSettingsFile,
  recoverHostSettingsWriteFailure,
} from './manager-host-settings.js';
import { ingestManagerSettings, toConfigLoadFailure, type IngestionNoticeSink, type SettingsIngestionNotice } from './manager-ingestion.js';
import type { ConfigRuntimeState } from './manager-runtime-state.js';
import {
  deepMerge,
  mergeBulkSettingsSave,
  resolveConfigPath,
  type ConfigChangeCallback,
  type ConfigOverrides,
  type ConfigRoots,
  type ConfigSetOptions,
  type ConfigUnsubscribe,
} from './manager-types.js';
import { collectLeaves, isProjectRestrictedKey, restrictProjectLayer } from './project-layer-restrictions.js';
import { projectSettingsFileOf } from './project-settings-file.js';
import type { ConfigKey, ConfigValue, GoodVibesConfig } from './schema.js';
import {
  DECISION_MODEL_NONE_KEY,
  DECISION_MODEL_SETTINGS_SET_ASIDE,
  RETIRED_NO_DECISION_MODEL_POLICIES,
  RETIRED_SETTING_KEYS,
} from './settings-carry-forward.js';
import { announceIngestionNotice, describeIngestionNotice } from './settings-ingestion.js';
import { deleteRawDotPath, writeRawDotPath } from './settings-io.js';
import { SETTINGS_FLOOR_MARKER_KEY } from './settings-reader-floor.js';
import { SHARED_CONFIG_KEYS, isSharedConfigKey, readDotPath, readSharedTierFile } from './shared-config-tier.js';

export interface ResolvedManagerPaths {
  readonly configDir: string;
  readonly providersDir: string;
  readonly configPath: string;
  readonly projectConfigPath: string | null;
  readonly workingDirectory: string | null;
  readonly homeDirectory: string | null;
  readonly sharedTierPath: string | null;
  readonly daemonTierPath: string | null;
  readonly daemonTierOwner: boolean;
  readonly lockFolders: readonly string[];
  readonly durablePolicyPaths: readonly string[];
}

export function resolveManagerPaths(overrides: ConfigOverrides, readOnly: boolean): ResolvedManagerPaths {
  const roots = overrides as ConfigRoots;
  const configDir = requireAbsoluteOwnedPath(roots.configDir, 'configDir');
  const homeDirectory = requireAbsoluteOwnedPath(roots.homeDir, 'homeDir') ?? null;
  const workingDirectory = requireAbsoluteOwnedPath(overrides.workingDir, 'workingDir') ?? null;
  const sharedConfigPath = requireAbsoluteOwnedPath(roots.sharedConfigPath, 'sharedConfigPath');
  const surfaceRoot = roots.surfaceRoot ? requireSurfaceRoot(roots.surfaceRoot, 'ConfigManager surfaceRoot') : null;
  if ((!configDir || workingDirectory || homeDirectory) && !surfaceRoot) {
    throw new Error('ConfigManager surfaceRoot is required when deriving config paths from homeDir/workingDir.');
  }
  const base = configDir ?? resolveSurfaceDirectory(homeDirectory!, surfaceRoot!);
  const settingsSurfaceRoot = overrides.settingsSurfaceRoot
    ? requireSurfaceRoot(overrides.settingsSurfaceRoot, 'ConfigManager settingsSurfaceRoot') : surfaceRoot;
  const providersDir = requireAbsoluteOwnedPath(overrides.providersDir, 'providersDir') ?? join(base, 'providers');
  const configPath = !configDir && settingsSurfaceRoot && settingsSurfaceRoot !== surfaceRoot
    ? resolveSurfaceDirectory(homeDirectory!, settingsSurfaceRoot, 'settings.json')
    : join(base, 'settings.json');
  // The project's ONE settings file for every program and the daemon (project-settings-file.ts). A program started in
  // the home directory has no project: its project file is its own global file, as before.
  const projectConfigPath = workingDirectory
    ? (homeDirectory !== null && workingDirectory === homeDirectory
      ? resolveSurfaceDirectory(workingDirectory, settingsSurfaceRoot!, 'settings.json')
      : projectSettingsFileOf(workingDirectory))
    : null;

  const ownedSharedConfigPath = sharedConfigPath ?? (
    homeDirectory ? resolveSurfaceSharedFile(homeDirectory, surfaceRoot!) : null
  );
  if (ownedSharedConfigPath && !readOnly) {
    ensureSharedConfig(ownedSharedConfigPath);
  }

  // The surface-root-INDEPENDENT shared tier for cross-surface keys (tts.*):
  // an explicit override, else derived from homeDir as ~/.goodvibes/shared/
  // settings.json. A configDir-only construction (no homeDir) has no shared tier.
  const sharedTierPath = requireAbsoluteOwnedPath(roots.sharedTierPath, 'sharedTierPath') ?? (
    homeDirectory ? resolveSharedDirectory(homeDirectory, 'shared', 'settings.json') : null
  );

  // The daemon tier: every daemon-owned key's single home, shared by every
  // product on this machine. Surface-root-independent, exactly like the
  // shared tier, the daemon is a peer runtime, not a guest in the TUI's
  // storage root. Its default is the daemon home the daemon itself resolves
  // (GOODVIBES_DAEMON_HOME, else ~/.goodvibes/daemon), so every constructor
  // reads the file the running daemon reads. A configDir-only construction
  // (no homeDir) has none.
  const daemonTierPath = requireAbsoluteOwnedPath(roots.daemonTierPath, 'daemonTierPath') ?? (
    homeDirectory ? daemonConfigPathForHome(resolveGoodVibesDaemonHome(homeDirectory)) : null
  );
  // Set BEFORE load(): that load is where the daemon-tier migration asks.
  const daemonTierOwner = !readOnly && overrides.ownsDaemonTier === true;
  // A managed lock holds wherever it was recorded (host-setting-policy-read.ts readManagedLocks): this manager's own
  // folder first, then the daemon's own folder (beside its settings file), its client-scoped folder and every program's.
  const lockFolders = managedLockFolders({
    ownFolder: base,
    homeDirectory,
    daemonHomeDirectory: daemonTierPath ? dirname(daemonTierPath) : null,
  });

  const durablePolicyPaths = [
    configPath,
    projectConfigPath,
    sharedTierPath,
    daemonTierPath,
    join(base, 'settings-sync.json'),
  ].filter((path): path is string => path !== null);

  return {
    configDir: base,
    providersDir,
    configPath,
    projectConfigPath,
    workingDirectory,
    homeDirectory,
    sharedTierPath,
    daemonTierPath,
    daemonTierOwner,
    lockFolders,
    durablePolicyPaths,
  };
}

export interface StorageHost {
  readonly readOnly: boolean;
  readonly configPath: string;
  readonly projectConfigPath: string | null;
  readonly workingDirectory: string | null;
  readonly homeDirectory: string | null;
  readonly sharedTierPath: string | null;
  readonly daemonTierPath: string | null;
  readonly daemonTierOwner: boolean;
  readonly hostSettings: HostSettings;
  readonly fileBaselines: Map<string, Record<string, unknown>>;
  readonly carryForwardHost: CarryForwardHost;
  getConfig(): GoodVibesConfig;
  getRuntimeState(): ConfigRuntimeState;
  setHostDefaultOrigins(origins: Set<string>): void;
  daemonIsRemote(): boolean;
  remoteDaemonSettings(): Record<string, unknown> | null;
  getIngestionNotices(): readonly SettingsIngestionNotice[];
  clearIngestionNotices(): void;
  filterIngestionNotices(predicate: (notice: SettingsIngestionNotice) => boolean): void;
  recordIngestionNotice(notice: SettingsIngestionNotice): void;
  ingestionSink(): IngestionNoticeSink;
  migrationReceipt(id: string, text: string): void;
  requireWritable(): void;
  invalidateLifetimes(): void;
  advanceConfigurationIncarnation(): void;
  publishState(staged: ConfigRuntimeState, effective: GoodVibesConfig): void;
  observeDurablePolicyAfterLoad(): void;
  pollFileWatch(): void;
  updateSettingsFile(
    path: string,
    mutate: (raw: Record<string, unknown>) => boolean | void,
    read?: (path: string) => Record<string, unknown>,
  ): Record<string, unknown>;
  notifyListeners(key: ConfigKey, oldValue: unknown, newValue: unknown): void;
  emitConfigHook(key: ConfigKey, previousValue: unknown, newValue: unknown): void;
  refuseManaged(key: string): void;
  readHostManagedSettingLocks(): HostManagedSettingLocks;
  get<K extends ConfigKey>(key: K): ConfigValue<K>;
  setDynamic(key: ConfigKey, value: unknown, options?: ConfigSetOptions): void;
  setProjectValue<K extends ConfigKey>(key: K, value: ConfigValue<K>, options?: ConfigSetOptions): void;
  subscribe<K extends ConfigKey>(key: K, cb: ConfigChangeCallback<K>): ConfigUnsubscribe;
  reset(key?: ConfigKey, options?: ConfigSetOptions): void;
}

interface HostLoadState {
  values: HostSettingValues | null;
  sources: Map<string, Record<string, unknown>> | null;
}

/** A surface's own settings are read from the project file (repository content) only where declared for projects. */
export function hostLayerOf(host: Pick<StorageHost, 'projectConfigPath' | 'configPath'>, path: string): 'global' | 'project' {
  return path === host.projectConfigPath && path !== host.configPath ? 'project' : 'global';
}

/** The daemon's own settings file, for a program beside the daemon (its per-tool permissions are read from it); else null. */
export function daemonHostSettingsPath(
  host: Pick<StorageHost, 'daemonTierOwner' | 'daemonTierPath' | 'homeDirectory' | 'configPath'>,
): string | null {
  if (host.daemonTierOwner || host.daemonTierPath === null || host.homeDirectory === null) return null;
  const path = resolveSurfaceDirectory(host.homeDirectory, 'daemon-host', 'settings.json');
  return path === host.configPath ? null : path;
}

/**
 * True when the project settings file explicitly holds a key whose ordinary
 * write goes to the global file. The project tier outranks global at load, so
 * a global-only write would report success and then flip back. Daemon and
 * shared keys sit above the project tier, and the keys a project file may only
 * tighten (see project-layer-restrictions.ts) keep their stricter project value
 * by design. Read without side effects: a corrupt project file is not this
 * method's to quarantine.
 */
export function projectOverridesKey(
  host: Pick<StorageHost, 'projectConfigPath' | 'configPath' | 'daemonTierPath' | 'sharedTierPath'>,
  key: string,
  includeRestricted = false,
): boolean {
  if (!host.projectConfigPath || !existsSync(host.projectConfigPath)) return false;
  // One file serving as both layers (a product whose project settings are its own settings file) is the global
  // file: a write to it must not turn the same key into a project-layer value between prepare and commit.
  if (host.projectConfigPath === host.configPath) return false;
  if (host.daemonTierPath && isDaemonOwnedConfigKey(key)) return false;
  if (host.sharedTierPath && isSharedConfigKey(key)) return false;
  if (!includeRestricted && isProjectRestrictedKey(key)) return false;
  try { return readDotPath(JSON.parse(readFileSync(host.projectConfigPath, 'utf-8')), key).present; }
  catch { return false; }
}

/** Validate registration and return an immutable, manager-bound boolean handle. */
export function createHostBooleanSettingHandle(host: StorageHost, key: string): HostBooleanSettingHandle {
  const definition = host.hostSettings.definitions.find(entry => entry.key === key);
  if (definition?.type !== 'boolean') throw new ConfigError(`Host boolean setting ${key} is not registered on this manager.`);
  const registeredKey = key as ConfigKey;
  const handle: HostBooleanSettingHandle = {
    key,
    get: () => host.get(registeredKey) as boolean,
    getResolved: (locks) => {
      const value = host.get(registeredKey) as boolean;
      return Object.freeze({
        key,
        value,
        defaultValue: definition.default,
        source: value === definition.default ? 'default' : 'local',
        managedLock: locks ? locks.get(key) ?? null : host.readHostManagedSettingLocks().get(key) ?? null,
      });
    },
    set: (value, options) => host.setDynamic(registeredKey, value, options),
    setProjectValue: (value, options) => host.setProjectValue(registeredKey, value as never, options),
    subscribe: (callback) => host.subscribe(registeredKey, (next, previous) => callback(next as boolean, previous as boolean)),
    reset: () => host.reset(registeredKey),
  };
  return Object.freeze(handle);
}

/** Derive host provenance from the same accepted raw layers that produced its values. */
export function updateHostSources(
  host: Pick<StorageHost, 'configPath' | 'projectConfigPath' | 'hostSettings'>,
  staged: ConfigRuntimeState,
  stores: ReadonlyMap<string, Record<string, unknown>>,
): Set<string> {
  const defaultOrigins = new Set<string>();
  for (const key of host.hostSettings.keys()) staged.mark(key);
  for (const [path, tier] of [[host.configPath, 'global'], [host.projectConfigPath, 'project']] as const) {
    const raw = path ? stores.get(path) : undefined;
    if (!path || !raw) continue;
    const layer = hostLayerOf(host, path);
    for (const key of host.hostSettings.overlay(host.hostSettings.defaults(), raw, layer)) defaultOrigins.add(key);
    for (const key of host.hostSettings.keys()) {
      if (layer === 'project' && !host.hostSettings.projectSettable(key)) continue;
      const found = readDotPath(raw, key);
      if (!found.present) continue;
      staged.mark(key, tier);
      if (host.hostSettings.accepts(key, found.value)) defaultOrigins.delete(key);
    }
  }
  return defaultOrigins;
}

export function applyHostValues(
  host: StorageHost,
  values: HostSettingValues,
  previous: HostSettingValues,
  emitHooks = false,
  defaultOrigins: ReadonlySet<string> = new Set(),
): void {
  host.setHostDefaultOrigins(new Set(defaultOrigins));
  host.hostSettings.apply(host.getConfig(), values);
  host.hostSettings.apply(host.getRuntimeState().nonRuntime, values);
  for (const [key, value] of values) {
    if (previous.get(key) === value) continue;
    host.notifyListeners(key as ConfigKey, previous.get(key), value);
    if (emitHooks) host.emitConfigHook(key as ConfigKey, previous.get(key), value);
  }
}

export function refreshHostSettings(host: StorageHost, previous: HostSettingValues, emitHooks = false): void {
  host.filterIngestionNotices((notice) => notice.file !== host.configPath && notice.file !== host.projectConfigPath);
  try {
    const stores = new Map<string, Record<string, unknown>>();
    const values = readHostSettingValues(host.hostSettings, host.configPath, host.projectConfigPath,
      (raw, path) => { const captured = structuredClone(raw); ingestLayer(host, raw, path, null); stores.set(path, captured); });
    const staged = host.getRuntimeState().fork();
    host.hostSettings.apply(staged.nonRuntime, values);
    const hostDefaultOrigins = updateHostSources(host, staged, stores);
    host.publishState(staged, staged.compose());
    applyHostValues(host, values, previous, emitHooks, hostDefaultOrigins);
  } catch (error) {
    applyHostValues(host, host.hostSettings.defaults(), previous, true, new Set(host.hostSettings.keys()));
    throw error instanceof HostSettingsReadError ? loadFailure(host, 'Host', error.file, error) : error;
  }
}

export function preserveHostSettingsForBulkSave(host: StorageHost, snapshot: Record<string, unknown>, path: string): void {
  if (!host.hostSettings.active) return;
  try {
    host.hostSettings.preserveDestination(snapshot, readHostSettingsFile(path));
  } catch (error) {
    applyHostValues(host, host.hostSettings.defaults(), host.hostSettings.snapshot(host.getConfig()), true, new Set(host.hostSettings.keys()));
    throw error;
  }
}

/**
 * Whether a write of host setting `key` belongs in the project file: only
 * when the setting is declared project-settable (the load side reads the
 * project file for nothing else) and that file names it. Otherwise the
 * owner's value goes to their own file, where it takes effect, and never
 * into repository content.
 */
export function hostSettingHasProjectValue(host: StorageHost, key: string): boolean {
  if (!host.hostSettings.projectSettable(key)) return false;
  try { return host.projectConfigPath !== null && readDotPath(readHostSettingsFile(host.projectConfigPath), key).present; }
  catch (error) {
    recoverHostSettingsWriteFailure(error, () => refreshHostSettings(host, host.hostSettings.snapshot(host.getConfig()), true));
  }
}

export function resetHostSetting(host: StorageHost, key: ConfigKey, value: HostSettingValue): void {
  if (hostSettingHasProjectValue(host, key)) host.setProjectValue(key, value as never);
  host.refuseManaged(key);
  const previous = host.hostSettings.snapshot(host.getConfig());
  // Reset must revoke the global copy too even when ordinary host set() edits
  // an existing higher-priority project leaf. This is the same owned scalar
  // persistence used by set(), with its read-only and managed-lock guards.
  try { host.updateSettingsFile(host.configPath, raw => { writeRawDotPath(raw, key, value); }); }
  catch (error) { recoverHostSettingsWriteFailure(error, () => refreshHostSettings(host, previous, true)); }
  refreshHostSettings(host, previous, true);
}

function ingestLayer(
  host: StorageHost,
  parsed: Record<string, unknown>,
  file: string,
  hostLoad: HostLoadState | null,
): Record<string, unknown> {
  // Existing ingestion/migration may remove malformed categories in place.
  // Capture the host's restrictive projection first, but commit it only
  // AFTER that same persisted-setting validation gate accepts the layer.
  const nextHost = hostLoad?.values && (file === host.configPath || file === host.projectConfigPath)
    ? new Map(hostLoad.values) : null;
  const hostSource = nextHost ? structuredClone(parsed) : null;
  const malformedHostKeys = nextHost ? host.hostSettings.overlay(nextHost, parsed, hostLayerOf(host, file)) : [];
  // Beside a daemon's file, a daemon key in this app's or project's file is not in effect: left out, with a notice.
  const besideDaemon = host.daemonTierPath !== null && !host.daemonTierOwner && file !== host.daemonTierPath
    && (file === host.configPath || file === host.projectConfigPath);
  const ingested = ingestManagerSettings(
    parsed,
    file,
    host.ingestionSink(),
    new Set(host.hostSettings.keys()),
    besideDaemon ? isDaemonOwnedConfigKey : undefined,
    file === host.projectConfigPath && file !== host.configPath,
  );
  if (nextHost && hostLoad) {
    hostLoad.values = nextHost;
    if (hostSource) hostLoad.sources?.set(file, hostSource);
    for (const key of malformedHostKeys) {
      const notice: SettingsIngestionNotice = {
        file, key, action: 'skipped', reason: 'Host setting value is not of its declared type and range, or its section is not an object',
        remedy: 'Fix the stored value; until then this host setting uses its declared restrictive default',
      };
      announceIngestionNotice(notice);
      host.recordIngestionNotice(notice);
      host.migrationReceipt(`host-setting:${file}:${key}`, describeIngestionNotice(notice));
    }
  }
  return ingested;
}

function loadFailure(host: StorageHost, label: string, file: string, err: unknown): ConfigError {
  return toConfigLoadFailure(label, file, err, host.ingestionSink());
}

/** Reconstruct accepted non-runtime layers from fresh defaults, then compose active runtime inputs. */
export function loadConfig(host: StorageHost): void {
  host.invalidateLifetimes();
  const previousHost = host.hostSettings.snapshot(host.getConfig());
  const staged = host.getRuntimeState().fork();
  staged.nonRuntime = cloneDefaultConfig();
  staged.sources.clear();
  staged.globalLayer = {};
  const hostLoad: HostLoadState = {
    values: host.hostSettings.active ? host.hostSettings.defaults() : null,
    sources: host.hostSettings.active ? new Map() : null,
  };
  // The project file's admitted layer, kept to be laid again over the shared and daemon values where it is stricter.
  let projectLayer: Record<string, unknown> | undefined;
  try {
    host.clearIngestionNotices();
    carryDecisionModelsOffForward(host.carryForwardHost);
    carryProjectSettings(host.carryForwardHost);
    host.fileBaselines.delete(host.configPath);
    if (host.projectConfigPath) host.fileBaselines.delete(host.projectConfigPath);
    if (host.hostSettings.active ? hostSettingsFileExists(host.configPath) : existsSync(host.configPath)) {
      try {
        const document = JSON.parse(readFileSync(host.configPath, 'utf-8')) as Record<string, unknown>;
        carryForward(host.carryForwardHost, document);
        dropCopiedConnectedHost(host.carryForwardHost, document);
        host.fileBaselines.set(host.configPath, structuredClone(document));
        const migrated = ingestLayer(host, document, host.configPath, hostLoad);
        staged.nonRuntime = sanitizeConfigShape(deepMerge(staged.nonRuntime, migrated) as GoodVibesConfig);
        staged.recordLayer(migrated, 'global');
      } catch (error) { throw loadFailure(host, 'Global', host.configPath, error); }
    }
    // One file serving as both layers (a program started in the home directory) is the global file, loaded above:
    // read again as a project file, the owner's own settings would be refused as repository content.
    if (host.projectConfigPath && host.projectConfigPath !== host.configPath
      && (host.hostSettings.active ? hostSettingsFileExists(host.projectConfigPath) : existsSync(host.projectConfigPath))) {
      try {
        const document = JSON.parse(readFileSync(host.projectConfigPath, 'utf-8')) as Record<string, unknown>;
        host.fileBaselines.set(host.projectConfigPath, structuredClone(document));
        const ingested = ingestLayer(host, document, host.projectConfigPath, hostLoad);
        const restricted = restrictProjectLayer(ingested, staged.nonRuntime, host.projectConfigPath, host.hostSettings);
        for (const notice of restricted.notices) {
          // The project's own worktree setup commands are said where they concern: the worktree setup's answer and
          // the trust card name them (project-setup-settings.ts, folder-trust.ts), never also as a load notice or banner.
          if (notice.key === 'worktree.setup.commands') continue;
          announceIngestionNotice(notice);
          host.recordIngestionNotice(notice);
          host.migrationReceipt(`project-restriction:${notice.file}:${notice.key}:${notice.reason}`, describeIngestionNotice(notice));
        }
        const migrated = restricted.layer;
        projectLayer = migrated;
        staged.nonRuntime = sanitizeConfigShape(deepMerge(staged.nonRuntime, migrated) as GoodVibesConfig);
        staged.recordLayer(migrated, 'project');
      } catch (error) { throw loadFailure(host, 'Project', host.projectConfigPath, error); }
    }
    loadSharedTier(host, staged, hostLoad);
    carryDaemonTierForward(host.carryForwardHost);
    loadDaemonTier(host, staged, hostLoad);
    if (projectLayer) keepProjectStricter(staged, projectLayer);
    if (hostLoad.values) host.hostSettings.apply(staged.nonRuntime, hostLoad.values);
    const hostDefaultOrigins = hostLoad.sources ? updateHostSources(host, staged, hostLoad.sources) : new Set<string>();
    const effective = staged.compose();
    host.publishState(staged, effective);
    host.observeDurablePolicyAfterLoad();
    if (hostLoad.values) applyHostValues(host, hostLoad.values, previousHost, true, hostDefaultOrigins);
  } catch (error) {
    // Candidate values, invocation maps, and accepted origins were never
    // published. Keep diagnostic/incarnation changes; host permission leaves
    // alone project restrictive defaults into both live and non-runtime state.
    applyHostValues(host, host.hostSettings.defaults(), previousHost, true, new Set(host.hostSettings.keys()));
    throw error instanceof HostSettingsReadError ? loadFailure(host, 'Host', error.file, error) : error;
  }
}

/**
 * Overlay only daemon-owned keys into the local candidate: from this
 * machine's daemon file, or, with a daemon on another machine attached, from
 * what that daemon last answered (nothing until it has).
 */
function loadDaemonTier(host: StorageHost, staged: ConfigRuntimeState, hostLoad: HostLoadState): void {
  if (!host.daemonTierPath) return;
  if (host.daemonIsRemote()) {
    const remote = host.remoteDaemonSettings();
    if (remote === null) return;
    const applied = overlayDaemonTierFrom(remote, (key, value) => {
      const { parent, field } = resolveOrCreateDaemonPath(staged.nonRuntime as unknown as Record<string, unknown>, key);
      parent[field] = structuredClone(value);
    });
    for (const key of applied) staged.sources.set(key, 'daemon');
    layDaemonToolPermissions(host, staged, remote);
    return;
  }
  try {
    // A key this release no longer has is the daemon's to carry out of its file (carryDaemonTierForward):
    // another program reading the file before the daemon has done so leaves it out without a notice.
    const raw = readDaemonTierFile(host.daemonTierPath);
    for (const key of RETIRED_SETTING_KEYS) if (readDotPath(raw, key).present) deleteRawDotPath(raw, key);
    // Decision models switched off (No Decision Model) not yet carried forward by the daemon: no decision model is set
    // here either, so nothing is sent to one before the daemon has moved its settings aside (carryDecisionModelsOffForward).
    const policy = readDotPath(raw, 'judgment.policy').value;
    if (typeof policy === 'string' && RETIRED_NO_DECISION_MODEL_POLICIES.includes(policy)) {
      for (const key of DECISION_MODEL_SETTINGS_SET_ASIDE) if (readDotPath(raw, key).present) deleteRawDotPath(raw, key);
      writeRawDotPath(raw, DECISION_MODEL_NONE_KEY, true);
    }
    const stored = ingestLayer(host, raw, host.daemonTierPath, hostLoad);
    const applied = overlayDaemonTierFrom(stored, (key, value) => {
      const { parent, field } = resolveOrCreateDaemonPath(staged.nonRuntime as unknown as Record<string, unknown>, key);
      parent[field] = value;
    });
    for (const key of applied) staged.sources.set(key, 'daemon');
    layDaemonToolPermissions(host, staged, stored);
  } catch (error) { throw loadFailure(host, 'Daemon', host.daemonTierPath, error); }
  // The daemon keeps the owner's per-tool permissions in its own settings file (a key no tier routes to the daemon's):
  // read here as the owner's shared default too. Unreadable or absent: nothing laid from it.
  const hostFile = daemonHostSettingsPath(host);
  if (hostFile !== null && existsSync(hostFile)) {
    try {
      const parsed = JSON.parse(readFileSync(hostFile, 'utf-8')) as unknown;
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) layDaemonToolPermissions(host, staged, parsed as Record<string, unknown>);
    } catch (error) {
      logger.warn('The daemon\'s own settings file could not be read for its per-tool permissions; none are laid from it', { file: hostFile, error: summarizeError(error) });
    }
  }
}

/**
 * The per-tool permissions the owner sets in the daemon (`permissions.tools.*`) are their one shared default, as their
 * permission mode is: in a program beside the daemon, a tool the daemon holds stricter (deny, or ask where the program
 * allows) is held so in the program's own turns too. The program's own stricter value stays (nothing loosens), and a
 * project's stricter value is laid after this (keepProjectStricter): the stricter of the three wins, read by every
 * decision through the one reader (project-view.ts `projectSettingsInForce`). The daemon itself reads its own file.
 */
function layDaemonToolPermissions(host: StorageHost, staged: ConfigRuntimeState, stored: Record<string, unknown>): void {
  if (host.daemonTierOwner) return;
  const leaves: Array<{ path: string; value: unknown }> = [];
  collectLeaves(stored, '', leaves);
  for (const leaf of leaves) {
    const key = leaf.path;
    if (!key.startsWith('permissions.tools.') || typeof leaf.value !== 'string') continue;
    const own = readDotPath(staged.nonRuntime, key).value;
    // Only where the program's own value is looser than the daemon's (TOOL_PERMISSION, config-key-facts.ts).
    if (isDeepStrictEqual(own, leaf.value) || configKeyFacts(key).loosens?.(leaf.value, own) !== true) continue;
    const { parent, field } = resolveConfigPath(staged.nonRuntime, key as DaemonOwnedConfigPath);
    parent[field] = leaf.value;
    staged.sources.set(key, 'daemon');
  }
}

/**
 * Overlay shared-tier values for the shared keys onto the resolved config; a
 * shared key absent from the file is left at its surface-local value. Records
 * which keys were sourced from the shared tier so describeConfigKeySource is
 * honest.
 */
function loadSharedTier(host: StorageHost, staged: ConfigRuntimeState, hostLoad: HostLoadState): void {
  if (!host.sharedTierPath) return;
  let shared: Record<string, unknown>;
  try { shared = ingestLayer(host, readSharedTierFile(host.sharedTierPath), host.sharedTierPath, hostLoad); }
  catch (error) { throw loadFailure(host, 'Shared', host.sharedTierPath, error); }
  for (const key of SHARED_CONFIG_KEYS) {
    const found = readDotPath(shared, key);
    if (!found.present) continue;
    const { parent, field } = resolveConfigPath(staged.nonRuntime, key);
    parent[field] = found.value;
    staged.sources.set(key, 'shared');
  }
}

/**
 * A project's settings file may make a protection stricter (Ask me where the daemon's default is YOLO). The shared
 * and daemon values are laid over the program's own files afterwards (a daemon-owned key such as `permissions.mode`
 * is read from the daemon's settings), which wiped the project's stricter value in every program working there: a
 * key the project file set, whose value has a loosening direction and is not looser than the value laid over it, is
 * the project's again. A looser one was never admitted (restrictProjectLayer) and stays as laid.
 */
function keepProjectStricter(staged: ConfigRuntimeState, layer: Record<string, unknown>): void {
  const leaves: Array<{ path: string; value: unknown }> = [];
  collectLeaves(layer, '', leaves);
  for (const leaf of leaves) {
    const key = leaf.path;
    const source = staged.sources.get(key);
    if (!key || (source !== 'daemon' && source !== 'shared')) continue;
    const loosens = configKeyFacts(key).loosens;
    if (!loosens) continue;
    const laid = readDotPath(staged.nonRuntime, key).value;
    if (isDeepStrictEqual(laid, leaf.value) || loosens(laid, leaf.value)) continue;
    // A key the shared or daemon tier laid is a known setting path (the tiers write only those).
    const { parent, field } = resolveConfigPath(staged.nonRuntime, key as DaemonOwnedConfigPath);
    parent[field] = structuredClone(leaf.value);
    staged.sources.set(key, 'project');
  }
}

/** Replace a settings file's whole content (a bulk save or a full reset), under its lock. */
export function replaceSettingsFile(host: Pick<StorageHost, 'updateSettingsFile'>, path: string, content: () => Record<string, unknown>): void {
  host.updateSettingsFile(path, raw => {
    const next = content();
    for (const key of Object.keys(raw)) delete raw[key];
    Object.assign(raw, next);
  });
}

/**
 * Persist the non-runtime working view, excluding invocation inputs and
 * frontend defaults. Preserve explicit values that suppress a registered
 * frontend default; runtime authority is neither persisted nor retired.
 */
export function saveConfig(host: StorageHost): void {
  host.requireWritable();
  // A bulk save writes the working view: load any outside edit first, so it is kept, not erased.
  host.pollFileWatch();
  host.advanceConfigurationIncarnation();
  const minimal = destinationSnapshot(host, 'global', host.configPath);
  preserveHostSettingsForBulkSave(host, minimal, host.configPath);
  const staged = host.getRuntimeState().fork();
  staged.acceptBulkSnapshot(withoutDaemonOwned(host, minimal), 'global', host.hostSettings.keys());
  const effective = staged.compose();
  saveBulkSnapshot(host, host.configPath, minimal);
  host.publishState(staged, effective);
}

/** Persist the non-runtime working view to project settings. Runtime maps survive. */
export function saveProjectConfig(host: StorageHost): void {
  host.requireWritable();
  host.pollFileWatch();
  host.advanceConfigurationIncarnation();
  if (!host.projectConfigPath) {
    throw new Error('ConfigManager.saveProject requires an explicit workingDir.');
  }
  const minimal = destinationSnapshot(host, 'project', host.projectConfigPath);
  preserveHostSettingsForBulkSave(host, minimal, host.projectConfigPath);
  const staged = host.getRuntimeState().fork();
  staged.acceptBulkSnapshot(withoutDaemonOwned(host, minimal), 'project', host.hostSettings.keys());
  const effective = staged.compose();
  saveBulkSnapshot(host, host.projectConfigPath, minimal);
  host.publishState(staged, effective);
}

/**
 * Write a bulk save's snapshot under the file's lock, compared with what the
 * file held when this process last loaded or wrote it (`fileBaselines`).
 * Unchanged since: the snapshot replaces it. Changed by another writer in
 * between: per key, a key this save did not change keeps the other writer's
 * value, a key only this save changed takes this save's, and a key both
 * changed differently refuses the whole save, naming it, with nothing
 * written; the other writer's change is then loaded. Costs no read beyond
 * the one the lock already does.
 */
function saveBulkSnapshot(host: StorageHost, path: string, ours: Record<string, unknown>): void {
  const baseline = host.fileBaselines.get(path) ?? {};
  let conflicts: string[] = [];
  try {
    host.updateSettingsFile(path, raw => {
      let next = ours;
      if (!isDeepStrictEqual(raw, baseline)) {
        const merged = mergeBulkSettingsSave(baseline, ours, raw);
        if (merged.conflicts.length > 0) { conflicts = merged.conflicts; throw new Error('bulk save conflict'); }
        next = merged.result;
      }
      for (const key of Object.keys(raw)) delete raw[key];
      Object.assign(raw, next);
    });
  } catch (error) {
    if (conflicts.length === 0) throw error;
    host.pollFileWatch();
    throw new Error(`Settings were not saved: another process changed ${conflicts.join(', ')} in ${path} after this one loaded it, and this save changes ${conflicts.length === 1 ? 'it' : 'them'} too. `
      + 'Nothing was written and the other change is loaded now; set the value again to keep yours.');
  }
}

/**
 * The working view as one destination file should hold it. The view merges
 * every tier, so a value another tier owns is replaced here by what the
 * destination file already holds (or dropped), never copied across: a project
 * approval must not become a global setting, and shared or daemon values keep
 * their one file.
 * The reader-floor marker and values the loader could not read are kept as
 * they are on disk, so a bulk save never erases what it did not understand.
 */
function destinationSnapshot(host: StorageHost, tier: 'global' | 'project', path: string): Record<string, unknown> {
  // Read without quarantining: an unreadable file contributes nothing here, and
  // the write below replaces it exactly as a bulk save always has.
  let disk: Record<string, unknown> = {};
  try {
    const parsed: unknown = existsSync(path) ? JSON.parse(readFileSync(path, 'utf-8')) : {};
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) disk = parsed as Record<string, unknown>;
  } catch { /* unreadable: nothing to preserve */ }
  const runtimeState = host.getRuntimeState();
  const snapshot = runtimeState.bulkSnapshot();
  // A project save is the explicit "write the effective config here" snapshot,
  // so global values may come along; values owned by the shared and daemon
  // tiers never do, and a global save never takes a project value.
  const foreign = (source: string | undefined): boolean => source === 'shared' || source === 'daemon'
    || (tier === 'global' && source === 'project');
  const leaves: string[] = [];
  const walk = (value: unknown, prefix: string): void => {
    if (value !== null && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length > 0) {
      for (const [field, child] of Object.entries(value)) walk(child, prefix ? `${prefix}.${field}` : field);
    } else if (prefix) leaves.push(prefix);
  };
  walk(snapshot, '');
  for (const leaf of leaves) {
    if (!foreign(runtimeState.sources.get(leaf))) continue;
    const held = readDotPath(disk, leaf);
    if (held.present) writeRawDotPath(snapshot, leaf, structuredClone(held.value));
    else deleteRawDotPath(snapshot, leaf);
  }
  for (const notice of host.getIngestionNotices()) {
    if (notice.file !== path || notice.key === path) continue;
    const held = readDotPath(disk, notice.key);
    if (held.present && !readDotPath(snapshot, notice.key).present) writeRawDotPath(snapshot, notice.key, structuredClone(held.value));
  }
  if (SETTINGS_FLOOR_MARKER_KEY in disk) snapshot[SETTINGS_FLOOR_MARKER_KEY] = structuredClone(disk[SETTINGS_FLOOR_MARKER_KEY]);
  return snapshot;
}

/**
 * Drop every daemon-owned key from a whole-config dump. A surface file must
 * never carry a daemon-owned value again, one writer per key means a
 * whole-config save cannot quietly re-seed the duplication the daemon config
 * migration just removed.
 */
function withoutDaemonOwned(host: Pick<StorageHost, 'daemonTierPath'>, raw: Record<string, unknown>): Record<string, unknown> {
  if (!host.daemonTierPath) return raw;
  for (const key of listDaemonOwnedConfigPaths()) deleteRawDotPath(raw, key);
  return raw;
}
