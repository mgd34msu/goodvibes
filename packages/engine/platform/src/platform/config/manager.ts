import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { assertSynchronousJudgmentGuard } from '@goodvibes/judgment/decisions';
import { RefusalError, refusal as buildRefusal, type Refusal } from '@goodvibes/engine/errors';
import type { SettingAct } from '@goodvibes/engine/daemon-api/control-routes';
import { localOwnerActor, type Actor } from '@goodvibes/engine/daemon-api/http-policy';
import type { HookDispatcher } from '../hooks/index.js';
import { decisionOrClassic, isClassicOperation, withDecisionModelPolicy } from '../runtime/decision-policy.js';
import type { NativeDataWriteOwner } from '../runtime/native-reader-compatibility.js';
import { managedLockRefusalText, readManagedLock, readManagedLocks, type ManagedLockHeld } from '../runtime/settings/host-setting-policy-read.js';
import { ConfigError } from '../types/errors.js';
import type { ToolDecision } from '../types/tools.js';
import { writeJsonFileAtomic } from '../utils/atomic-json-store.js';
import { revisionSource, type RevisionSource } from '../utils/revision.js';
import { VERSION } from '../version.js';
import { isDaemonOwnedConfigKey, type DaemonOwnedConfigPath } from './config-ownership.js';
import { readDaemonTierFile } from './daemon-config-tier.js';
import { DurablePolicyEpochOwner } from './durable-policy-epoch.js';
import { HostSettings, type HostBooleanSettingHandle, type HostManagedSettingLocks, type HostSetting, type HostSettingValues } from './host-settings.js';
import { DEFAULT_CONFIG_SNAPSHOT, cloneDefaultConfig } from './manager-bootstrap.js';
import type { CarryForwardHost } from './manager-carry-forward.js';
import { ManagerDaemonRouting } from './manager-daemon-routing.js';
import type { SettingsIngestionNotice } from './manager-ingestion.js';
import { describeKeySource, type ConfigKeySource, type ConfigKeyTier } from './manager-key-source.js';
import {
  describeLooseningForHost,
  loosenRefusalForHost,
  mergeCategorySettings,
  refuseUnboundDestination,
  removeCategoryKeySetting,
  resetRefusalForHost,
  resetSettings,
  setDaemonValuesForHost,
  setManySettings,
  setProjectSetting,
  setSetting,
  validateDynamicSetting,
  type MutationsHost,
} from './manager-mutations.js';
import { ManagerPreparedMutations } from './manager-prepared-mutations.js';
import { ConfigRuntimeState, captureRuntimeValue } from './manager-runtime-state.js';
import {
  applyHostValues,
  createHostBooleanSettingHandle,
  daemonHostSettingsPath,
  hostLayerOf,
  hostSettingHasProjectValue,
  loadConfig,
  projectOverridesKey,
  refreshHostSettings,
  replaceSettingsFile,
  resetHostSetting,
  resolveManagerPaths,
  saveConfig,
  saveProjectConfig,
  updateHostSources,
  type StorageHost,
} from './manager-storage.js';
import {
  detachedConfigValue, resolveConfigPath, shippedDefaultsDigest, visibleConfigSchema,
  type ConfigChange, type ConfigChangeCallback, type ConfigOverrides, type ConfigSetOptions,
  type ConfigUnsubscribe, type ConfiguredWorkspaceReference, type DaemonConfigPatch,
  type DaemonWriteRefusal, type DaemonWriteRoute, type DeepReadonly,
  type PermissionConfigurationOwner, type SetResult, type SettingWriteAdmission,
} from './manager-types.js';
import { ManagerNotifications } from './manager-watchers.js';
import {
  POSTAL_PARTS, PostalAddressHeldError, type PostalKind, type PostalParts,
  type PostalReadOptions, type PreparedPostalAddress, type ProfilePostalReader,
} from './postal-address.js';
import {
  PreparedMutationRefusal, type PreparedConfigMutation, type PreparedConfigMutationFacts,
  type PreparedConfigMutationReceipt, type PreparedConfigMutationRequest,
  type PreparedConfigMutationTransition, type PreparedConfigMutationTransitionFacts,
} from './prepared-mutation.js';
import { resolveWithProfileFallback, type ConfigProfileFallbackReader } from './profile-fallback.js';
import type { ConfigKey, ConfigSetting, ConfigValue, GoodVibesConfig } from './schema.js';
import { isSecretBearingConfigKey } from './secret-bearing-config-keys.js';
import { readRawSettingsFile } from './settings-io.js';
import { isSharedConfigKey, readDotPath, readSharedTierFile, withSettingsFileLock } from './shared-config-tier.js';

export type {
  PreparedConfigMutation, PreparedConfigMutationTransition, PreparedConfigMutationRequest,
  PreparedConfigMutationFacts, PreparedConfigMutationDestination,
  PreparedConfigMutationTransitionFacts, PreparedConfigMutationReceipt,
} from './prepared-mutation.js';
export type { ConfigKeyTier, ConfigKeySource } from './manager-key-source.js';
export type {
  ConfigScalarSelection, ConfigSelectedScalarGuard, PermissionConfigurationOwner,
  DaemonConfigPatch, ConfiguredWorkspaceReference, DeepReadonly, ConfigOverrides,
  ConfigSetOptions, DaemonWritePress, DaemonWriteRoute, DaemonWriteRefusal,
  DaemonWritePending, SettingWriteAdmission, ConfigChange, SetResult,
  PreparedSettingWrite, PreparedConfigMutationCommit, ConfigChangeCallback, ConfigUnsubscribe,
} from './manager-types.js';
export { captureConfigSelectedScalars, preparedReceiptWrites } from './manager-types.js';

let permissionConfigurationOwner: (receiver: unknown, snapshotAccessor: unknown) => PermissionConfigurationOwner | undefined;

/** Available only for the real manager and its original permission snapshot accessor. */
export function retainPermissionConfigurationOwner(receiver: unknown, snapshotAccessor: unknown): PermissionConfigurationOwner | undefined {
  return permissionConfigurationOwner(receiver, snapshotAccessor);
}

/**
 * ConfigManager, Layered, mutable, persistent config system.
 *
 * Load order: shipped defaults < frontend defaults < global < project < shared < daemon < invocation overrides
 * API keys are never persisted, loaded from env vars only.
 */
export class ConfigManager {
  readonly #workspaceOwner: Readonly<{
    workingDirectory: string | null;
    configDir: string;
    projectConfigPath: string | null;
    homeDirectory: string | null;
  }>;
  static {
    const permissionSnapshot = ConfigManager.prototype.getAutonomousPermissionSnapshot;
    permissionConfigurationOwner = (receiver, accessor) => {
      if (receiver === null || typeof receiver !== 'object' || !(#config in receiver)
        || accessor !== permissionSnapshot) return undefined;
      return Object.freeze({
        readMode: () => ({ mode: receiver.#config.permissions.mode, autoApprove: receiver.#config.behavior.autoApprove }),
        captureRevision: () => {
          const revision = receiver.#permissionIncarnation;
          return () => receiver.#permissionIncarnation === revision;
        },
      });
    };
  }

  private profilePostalReader: ProfilePostalReader | null = null;
  private profilePostalEpoch = 0;
  private readonly readOnly: boolean;
  private readonly diagnosticMode: 'default' | 'structural';
  private readonly hostSettings: HostSettings;
  /** Host defaults projected by malformed/unreadable input, independently of accepted underlay tiers. */
  private hostDefaultOrigins = new Set<string>();
  #config: GoodVibesConfig;
  private runtimeState: ConfigRuntimeState;
  private readonly configDir: string;
  private readonly providersDir: string;
  private readonly configPath: string;
  private readonly projectConfigPath: string | null;
  private readonly workingDirectory: string | null;
  private readonly homeDirectory: string | null;
  /** Surface-root-independent shared settings file (~/.goodvibes/shared/settings.json), or null. */
  private readonly sharedTierPath: string | null;
  /** The daemon's own settings store (`~/.goodvibes/daemon/settings.json`), or null. */
  private readonly daemonTierPath: string | null;
  /** True only in the daemon composition, the runtime allowed to REWRITE that store. */
  private readonly daemonTierOwner: boolean;
  /** Every folder whose lock file holds managed locks on this machine, as {@link readManagedLocks} reads them. */
  readonly #lockFolders: readonly string[];
  /** Shared keys whose value the last load actually sourced from the shared tier file. */
  private readonly sharedKeysPresent = new Set<ConfigKey>();
  /** Daemon-owned keys the last load sourced from the daemon store. */
  private readonly daemonKeysPresent = new Set<DaemonOwnedConfigPath>();
  /** Owner-profile read fallback for UNSET keys. Injected; null unless installed. */
  private profileFallback: ConfigProfileFallbackReader | null = null;
  #permissionIncarnation = 0;
  readonly #revisionSource = revisionSource('settings', () => this.#permissionIncarnation);
  /** The durable revision of the settings files this manager reads. */
  private readonly durablePolicy: DurablePolicyEpochOwner;
  /** This process wrote a settings file; the durable revision moves before it is next read. */
  #durableDirty = false;
  /**
   * Per settings file, the document as this process last loaded or wrote it:
   * what a bulk save compares the file with under its lock, so a change
   * another process made since is merged by key instead of written over.
   */
  readonly #fileBaselines = new Map<string, Record<string, unknown>>();
  /** The durable revision has read the files since the last load. */
  #durableObserved = false;
  #durableCache: { readonly incarnation: number; readonly value: string } | undefined;
  readonly #catalogDigests = new WeakMap<object, string>();
  private hydrating = true;
  /** Host rules on one setting's new value, registered by the composition that owns the fact they read. */
  readonly #writeAdmissions = new Map<string, SettingWriteAdmission>();
  private readonly nativeDataWriter: NativeDataWriteOwner | undefined;
  readonly #notifications: ManagerNotifications;
  readonly #daemonRouting: ManagerDaemonRouting;
  readonly #carryForwardHost: CarryForwardHost;
  readonly #storageHost: StorageHost;
  readonly #mutationsHost: MutationsHost;
  readonly #prepared: ManagerPreparedMutations;

  /** Native installation ownership stays attached to the actual configuration owner. */
  getNativeDataWriter(): NativeDataWriteOwner | undefined { return this.nativeDataWriter; }

  constructor(overrides: ConfigOverrides) {
    this.nativeDataWriter = overrides.nativeDataWriter;
    this.readOnly = overrides.readOnly ?? false;
    this.diagnosticMode = overrides.diagnosticMode ?? 'default';
    this.hostSettings = new HostSettings(overrides.hostSettings);

    const paths = resolveManagerPaths(overrides, this.readOnly);
    this.configDir = paths.configDir;
    this.providersDir = paths.providersDir;
    this.configPath = paths.configPath;
    this.workingDirectory = paths.workingDirectory;
    this.homeDirectory = paths.homeDirectory;
    this.projectConfigPath = paths.projectConfigPath;
    this.sharedTierPath = paths.sharedTierPath;
    this.daemonTierPath = paths.daemonTierPath;
    this.daemonTierOwner = paths.daemonTierOwner;
    this.#lockFolders = paths.lockFolders;
    this.#workspaceOwner = Object.freeze({
      workingDirectory: this.workingDirectory,
      configDir: this.configDir,
      projectConfigPath: this.projectConfigPath,
      homeDirectory: this.homeDirectory,
    });
    this.#config = cloneDefaultConfig();
    this.hostSettings.apply(this.#config, this.hostSettings.defaults());
    this.runtimeState = new ConfigRuntimeState(structuredClone(this.#config));
    this.durablePolicy = new DurablePolicyEpochOwner(paths.durablePolicyPaths, !this.readOnly);

    const tierPaths = {
      configPath: this.configPath,
      projectConfigPath: this.projectConfigPath,
      sharedTierPath: this.sharedTierPath,
      daemonTierPath: this.daemonTierPath,
      hostSettings: this.hostSettings,
    };
    const surfaceFields = {
      readOnly: this.readOnly,
      workingDirectory: this.workingDirectory,
      homeDirectory: this.homeDirectory,
      daemonTierOwner: this.daemonTierOwner,
    };
    const coreOps = {
      getConfig: () => this.#config,
      getRuntimeState: () => this.runtimeState,
      requireWritable: () => this.requireWritable(),
      invalidateLifetimes: () => this.invalidateLifetimes(),
      publishState: (staged: ConfigRuntimeState, effective: GoodVibesConfig) => this.publishState(staged, effective),
      updateSettingsFile: (
        path: string,
        mutate: (raw: Record<string, unknown>) => boolean | void,
        read?: (path: string) => Record<string, unknown>,
      ) => this.#updateSettingsFile(path, mutate, read),
      get: <K extends ConfigKey>(key: K) => this.get(key),
    };

    this.#notifications = new ManagerNotifications({
      owner: this,
      configDir: this.configDir,
      readOnly: this.readOnly,
      diagnosticMode: this.diagnosticMode,
      ...tierPaths,
      getDaemonHostSettingsPath: () => daemonHostSettingsPath(this.#storageHost),
      getConfig: () => this.#config,
      get: (key) => this.get(key),
      load: () => this.load(),
    });

    this.#daemonRouting = new ManagerDaemonRouting({
      daemonTierPath: this.daemonTierPath,
      daemonTierOwner: this.daemonTierOwner,
      getConfig: () => this.#config,
      getRuntimeState: () => this.runtimeState,
      publishState: (staged, effective) => this.publishState(staged, effective),
      notifyPersistedChange: (key, previous) => this.#notifications.notifyPersistedChange(key, previous),
      applyInView: (key, value, tier) => this.#applyInView(key, value, tier),
      applyAllInView: (changes, tier) => this.#applyAllInView(changes, tier),
      fallbackReset: (key) => this.reset(key, { daemonNotRunning: true }),
      fallbackSet: (key, value) => this.set(key, value as never, { daemonNotRunning: true }),
    });

    this.#carryForwardHost = {
      ...surfaceFields,
      configPath: this.configPath,
      projectConfigPath: this.projectConfigPath,
      daemonTierPath: this.daemonTierPath,
      daemonIsRemote: () => this.#daemonRouting.isRemote(),
      managedLockOf: (key) => this.managedLockOf(key),
      migrationReceipt: (id, text) => this.#notifications.migrationReceipt(id, text),
    };

    this.#storageHost = {
      ...tierPaths,
      ...surfaceFields,
      ...coreOps,
      fileBaselines: this.#fileBaselines,
      carryForwardHost: this.#carryForwardHost,
      setHostDefaultOrigins: (origins) => { this.hostDefaultOrigins = origins; },
      daemonIsRemote: () => this.#daemonRouting.isRemote(),
      remoteDaemonSettings: () => this.#daemonRouting.remoteSettings(),
      getIngestionNotices: () => this.#notifications.getIngestionQuarantine(),
      clearIngestionNotices: () => this.#notifications.clearIngestionNotices(),
      filterIngestionNotices: (predicate) => this.#notifications.filterIngestionNotices(predicate),
      recordIngestionNotice: (notice) => this.#notifications.recordIngestionNotice(notice),
      ingestionSink: () => this.#notifications.ingestionSink(),
      migrationReceipt: (id, text) => this.#notifications.migrationReceipt(id, text),
      advanceConfigurationIncarnation: () => this.advanceConfigurationIncarnation(),
      observeDurablePolicyAfterLoad: () => {
        // A later load (a file changed outside this process) reads the files for
        // the durable revision at once; the first one leaves it to the first read.
        this.#durableCache = undefined;
        if (this.hydrating) this.#durableObserved = false;
        else { this.durablePolicy.observe(); this.#durableObserved = true; }
      },
      pollFileWatch: () => this.#notifications.pollFileWatch(),
      notifyListeners: (key, oldValue, newValue) => this.#notifications.notifyListeners(key, oldValue, newValue),
      emitConfigHook: (key, previousValue, newValue) => this.#notifications.emitConfigHook(key, previousValue, newValue),
      refuseManaged: (key) => this.#refuseManaged(key),
      readHostManagedSettingLocks: () => this.readHostManagedSettingLocks(),
      setDynamic: (key, value, options) => this.setDynamic(key, value, options),
      setProjectValue: (key, value, options) => this.setProjectValue(key, value, options),
      subscribe: (key, cb) => this.subscribe(key, cb),
      reset: (key, options) => this.reset(key, options),
    };

    const mutationOps = {
      getIncarnation: () => this.#permissionIncarnation,
      hostWriteRefusal: (key: string, value: unknown) => this.hostWriteRefusal(key, value),
      outrankingProjectPath: () => this.#outrankingProjectPath(),
      projectOverridesKey: (key: string, includeRestricted?: boolean) => projectOverridesKey(this.#storageHost, key, includeRestricted),
      hostSettingHasProjectValue: (key: string) => hostSettingHasProjectValue(this.#storageHost, key),
      refreshHostSettings: (previous: HostSettingValues, emitHooks?: boolean) => refreshHostSettings(this.#storageHost, previous, emitHooks),
      notifyPersistedChange: (key: ConfigKey, previous: unknown) => this.#notifications.notifyPersistedChange(key, previous),
    };

    this.#mutationsHost = {
      ...tierPaths,
      ...surfaceFields,
      ...coreOps,
      ...mutationOps,
      lockFolders: this.#lockFolders,
      getProfileFallback: () => this.profileFallback,
      refuseManaged: (key) => this.#refuseManaged(key),
      managedLockOf: (key) => this.managedLockOf(key),
      routedDaemonWrite: (key, options) => this.#daemonRouting.routedWrite(key, options),
      mayWriteDaemonFile: (options) => this.#daemonRouting.mayWriteDaemonFile(options),
      refuseDaemonFileWrite: (key, options) => this.#daemonRouting.refuseDaemonFileWrite(key, options),
      daemonIsRemote: () => this.#daemonRouting.isRemote(),
      currentDaemonRoute: () => this.#daemonRouting.currentRoute(),
      forwardDaemonWrites: (route, changes, reset, press) => this.#daemonRouting.forwardWrites(route, changes, reset, press),
      markReportedRefusals: (refusals) => this.#daemonRouting.markReported(refusals),
      withWriteAct: (act, write) => this.#notifications.withWriteAct(act, write),
      replaceSettingsFile: (path, content) => replaceSettingsFile(this.#storageHost, path, content),
      resetHostSetting: (key, value) => resetHostSetting(this.#storageHost, key, value),
      load: () => this.load(),
      set: (key, value, options) => this.set(key, value, options),
      setProjectValue: (key, value, options) => this.setProjectValue(key, value, options),
      setMany: (changes, by, options) => this.setMany(changes, by, options),
      reset: (key, options) => this.reset(key, options),
    };

    this.#prepared = new ManagerPreparedMutations({
      ...tierPaths,
      ...coreOps,
      ...mutationOps,
      sharedKeysPresent: this.sharedKeysPresent,
      daemonKeysPresent: this.daemonKeysPresent,
      getHostSettingsSchema: () => this.getHostSettingsSchema(),
      readHostManagedSettingLocks: () => this.readHostManagedSettingLocks(),
      refuseUnboundDestination: (changes) => refuseUnboundDestination(this.#mutationsHost, changes),
      hostLayerOf: (path) => hostLayerOf(this.#storageHost, path),
      updateHostSources: (staged, stores) => updateHostSources(this.#storageHost, staged, stores),
      applyHostValues: (values, previous, emitHooks, defaultOrigins) => applyHostValues(this.#storageHost, values, previous, emitHooks, defaultOrigins),
    });

    try { this.load(); } finally { this.hydrating = false; }

    // Apply constructor overrides (CLI args, etc.) after load
    if (overrides.model !== undefined) {
      this.setRuntimeOverride('provider.model', overrides.model);
    }
    if (overrides.autoApprove !== undefined) {
      this.setRuntimeOverride('behavior.autoApprove', overrides.autoApprove);
    }
    if (overrides.systemPromptFile !== undefined) {
      this.setRuntimeOverride('provider.systemPromptFile', overrides.systemPromptFile);
    }
  }

  getControlPlaneConfigDir(): string { return this.configDir; }

  /** Every folder whose lock file this manager's writes honour: its own first, then the daemon's and each program's. */
  managedLockFolders(): readonly string[] { return this.#lockFolders; }

  /** The managed lock on `key` wherever it was recorded on this machine, or null (the one reader, readManagedLocks). */
  managedLockOf(key: string): ManagedLockHeld | null { return readManagedLock(key, this.#lockFolders); }

  /** Throws the one refusal sentence when `key` is locked as managed anywhere on this machine. */
  #refuseManaged(key: string): void {
    const lock = this.managedLockOf(key);
    if (lock) {
      throw new RefusalError(buildRefusal({
        code: 'CONFIG_MANAGED',
        reason: managedLockRefusalText(lock, isSecretBearingConfigKey(key)),
        next: [`Ask the owner: only the owner removes the lock ${lock.source} set.`],
        state: 'nothing was saved',
        status: 403,
      }), { category: 'config', source: 'config' });
    }
  }

  /** The folder the custom provider files are read from. */
  getCustomProvidersDir(): string { return this.providersDir; }

  /** One owned, synchronous permission frame; no listeners/hooks run while it is copied. */
  getAutonomousPermissionSnapshot(): Readonly<{ permissions: GoodVibesConfig['permissions']; autoApprove: boolean; directory: string | null; incarnation: number }> {
    // Preserve the public detached-copy contract. Admission captures its own
    // deeply frozen frame through snapshotJudgmentInput before any await.
    return structuredClone({
      permissions: this.#config.permissions,
      autoApprove: this.#config.behavior.autoApprove,
      directory: this.workingDirectory,
      incarnation: this.#permissionIncarnation,
    });
  }

  getWorkingDirectory(): string | null { return this.workingDirectory; }

  /**
   * The directories this manager was built for. They are fixed at construction,
   * so `assertCurrent` has nothing to re-check; it stays for callers that hold
   * the reference across awaits.
   */
  retainConfiguredWorkspace(): ConfiguredWorkspaceReference {
    const owner = this.#workspaceOwner;
    return Object.freeze({ directory: owner.workingDirectory, configDirectory: owner.configDir, assertCurrent: () => {} });
  }

  getHomeDirectory(): string | null { return this.homeDirectory; }

  /** Absolute global surface settings path. */
  getConfigPath(): string { return this.configPath; }

  /** Project settings path, when a working directory was supplied. */
  getProjectConfigPath(): string | undefined { return this.projectConfigPath ?? undefined; }

  attachHookDispatcher(hookDispatcher: Pick<HookDispatcher, 'fire'> | null): () => void {
    return this.#notifications.attachHookDispatcher(hookDispatcher);
  }

  /** Install (or clear) the owner-profile read fallback. See ./profile-fallback.ts. */
  attachProfileFallback(reader: ConfigProfileFallbackReader | null): void {
    if (this.profileFallback === reader) return;
    this.profileFallback = reader;
    // Unset keys now read through a different fallback. Nothing is persisted,
    // so the durable revision stays; only the in-memory incarnation moves.
    this.advanceConfigurationIncarnation();
  }

  /** Owned async seam; a previous composition cannot clear its replacement. */
  attachProfilePostalFallback(reader: ProfilePostalReader): () => void {
    const epoch = ++this.profilePostalEpoch;
    this.profilePostalReader = reader;
    return () => { if (this.profilePostalEpoch === epoch) { this.profilePostalEpoch += 1; this.profilePostalReader = null; } };
  }

  /** One named address only. Never used by a dump/category/listing. */
  async preparePostalAddress(kind: PostalKind, options: PostalReadOptions = {}): Promise<PreparedPostalAddress> {
    return withDecisionModelPolicy(() => this.get('judgment.policy'), async () => {
      const revision = this.getConfigurationIncarnation();
      const reader = this.profilePostalReader;
      const installation = this.profilePostalEpoch;
      const stored = Object.fromEntries(POSTAL_PARTS.map(part => {
        const { parent, field } = resolveConfigPath(this.#config, `payments.${kind}Address.${part}` as ConfigKey);
        return [part, typeof parent[field] === 'string' ? (parent[field] as string).trim() : ''];
      })) as Record<typeof POSTAL_PARTS[number], string>;
      const check = () => {
        options.signal?.throwIfAborted();
        assertSynchronousJudgmentGuard(() => options.assertCurrent?.(), () => new PostalAddressHeldError());
        if (this.getConfigurationIncarnation() !== revision || this.profilePostalReader !== reader || this.profilePostalEpoch !== installation) throw new PostalAddressHeldError();
      };
      check();
      // The reader owns both paths: with no decision model in use it returns
      // the profile text's fields unchecked and says so (`profileText`).
      const readProfile = () => reader && POSTAL_PARTS.some(part => stored[part] === '')
        ? reader(kind, { ...options, assertCurrent: check }) : Promise.resolve(null);
      const fallback = await decisionOrClassic<PreparedPostalAddress | null>(readProfile, readProfile);
      check(); fallback?.assertCurrent();
      const value = Object.freeze(Object.fromEntries(POSTAL_PARTS.map(part => [part, stored[part] || fallback?.value?.[part] || ''])) as unknown as PostalParts);
      const splitParts = fallback?.profileText === 'split-unchecked'
        ? POSTAL_PARTS.filter(part => stored[part] === '' && (fallback.value?.[part] ?? '') !== '') : [];
      return Object.freeze({
        value: POSTAL_PARTS.some(part => value[part] !== '') ? value : null,
        ...(isClassicOperation() ? { provenance: 'classic' as const, profileAssessment: 'not-evaluated' as const } : {}),
        ...(splitParts.length > 0 ? { profileText: 'split-unchecked' as const, splitParts: Object.freeze(splitParts) }
          : fallback?.profileText === 'not-split' ? { profileText: 'not-split' as const } : {}),
        assertCurrent: () => { check(); fallback?.assertCurrent(); },
      });
    });
  }

  /**
   * Get a config value by dot-path key: the setting as stored (or its
   * default). Never the owner profile, so a settings row, dump, snapshot or
   * export carries only what was set; see `resolveForConsumer`.
   */
  get<K extends ConfigKey>(key: K): ConfigValue<K> {
    const { parent, field } = resolveConfigPath(this.#config, key);
    return detachedConfigValue(parent[field]) as ConfigValue<K>;
  }

  /**
   * The value a feature acts on: the stored setting, or, when it is unset and
   * the owner profile records the fact (the owner's zone, currency, quiet hours
   * or preferred channel), the profile's value. One keyed read by the consumer
   * that needs it; never used for a listing or export. See ./profile-fallback.ts.
   */
  resolveForConsumer<K extends ConfigKey>(key: K): ConfigValue<K> {
    const { parent, field } = resolveConfigPath(this.#config, key);
    return detachedConfigValue(resolveWithProfileFallback(key, parent[field], this.profileFallback)) as ConfigValue<K>;
  }

  /** Whether a settings file or a runtime override holds this key, rather than the shipped default. One map lookup. */
  isExplicitlySet(key: ConfigKey): boolean {
    return this.runtimeState.sources.has(key) || this.runtimeState.overrides.has(key);
  }

  /** Where the loaded value of a key comes from (one map read, no file read). */
  sourceOf(key: ConfigKey): ConfigKeyTier | 'host' {
    const tier = this.runtimeState.sources.get(key);
    if (tier !== undefined) return tier;
    if (this.hostSettings.has(key)) return 'host';
    return 'default';
  }

  /** Set `key` to `next` only while it still holds `expected` (compared by value). */
  setIfUnchanged<K extends ConfigKey>(key: K, expected: unknown, next: ConfigValue<K>, options: ConfigSetOptions = {}): 'set' | 'superseded' {
    if (JSON.stringify(this.get(key)) !== JSON.stringify(expected)) return 'superseded';
    (this.set as (k: ConfigKey, v: unknown, o: ConfigSetOptions) => void)(key, next, options);
    return 'set';
  }

  /** Validate registration and return an immutable, manager-bound boolean handle. */
  getHostBooleanSetting(key: string): HostBooleanSettingHandle {
    return createHostBooleanSettingHandle(this.#storageHost, key);
  }

  /** Every managed lock from one read of the policy file, for resolving several host settings at once. */
  readHostManagedSettingLocks(): HostManagedSettingLocks {
    try { return readManagedLocks(this.#lockFolders); }
    catch { throw new ConfigError('Host setting metadata unavailable because managed policy could not be read.'); }
  }

  /** Opaque pre-mutation lifetime signal, including category changes and reloads. */
  onDidInvalidate(listener: () => void): () => void { return this.#notifications.onDidInvalidate(listener); }

  /** Value-free owner revision, including save and failed/no-op mutation intent. */
  getConfigurationIncarnation(): number { return this.#permissionIncarnation; }

  /** The configuration incarnation as a revision source: every setting change, reload from disk and save moves it. */
  get revisionSource(): RevisionSource { return this.#revisionSource; }

  /** The durable configuration revision (files + build + host defaults + invocation values). */
  getDurableConfigurationIncarnation(_version?: 1 | 2): string {
    if (this.#durableDirty) { this.#durableDirty = false; this.durablePolicy.advance(); this.#durableObserved = true; this.#durableCache = undefined; }
    if (!this.#durableObserved) { this.durablePolicy.observe(); this.#durableObserved = true; this.#durableCache = undefined; }
    const cached = this.#durableCache;
    if (cached?.incarnation === this.#permissionIncarnation) return cached.value;
    const value = `${this.durablePolicy.current()}:${this.#invocationDigest()}`;
    this.#durableCache = { incarnation: this.#permissionIncarnation, value };
    return value;
  }

  /** The same revision, read when a new grant is issued. */
  captureDurableConfigurationIncarnation(): string { return this.getDurableConfigurationIncarnation(); }

  /** What the files do not hold: the build, the registered host defaults and the invocation values. */
  #invocationDigest(): string {
    const overlays: Array<readonly [string, string, unknown]> = [];
    for (const [kind, values] of [['default', this.runtimeState.defaults], ['override', this.runtimeState.overrides]] as const) {
      for (const [key, value] of values) {
        if (kind === 'default' && this.runtimeState.sources.has(key)) continue;
        if (isDeepStrictEqual(readDotPath(this.runtimeState.nonRuntime, key).value, value)) continue;
        overlays.push([kind, key, value]);
      }
    }
    overlays.sort(([a, keyA], [b, keyB]) => a.localeCompare(b) || keyA.localeCompare(keyB));
    const hostDefaults = [...this.hostSettings.defaults()].sort(([a], [b]) => a.localeCompare(b));
    return createHash('sha256').update(JSON.stringify([VERSION, shippedDefaultsDigest(), hostDefaults, overlays])).digest('hex').slice(0, 32);
  }

  /** A gateway catalog's revision: its registered descriptors bound to the durable configuration revision. */
  getDurableGatewayPolicyRevision(snapshot: unknown): string {
    const held = snapshot !== null && typeof snapshot === 'object' ? this.#catalogDigests.get(snapshot) : undefined;
    const catalog = held ?? createHash('sha256').update(JSON.stringify(snapshot) ?? '').digest('hex').slice(0, 32);
    if (held === undefined && snapshot !== null && typeof snapshot === 'object') this.#catalogDigests.set(snapshot, catalog);
    return `${catalog}:${this.getDurableConfigurationIncarnation()}`;
  }

  /** A policy outside the settings files is about to change: move the durable revision now. */
  invalidateExternalPolicy(): void {
    this.invalidateLifetimes();
    this.durablePolicy.advance();
    this.#durableDirty = false; this.#durableObserved = true; this.#durableCache = undefined;
  }

  /** Observe every revision without changing existing setting/invalidation subscriptions. */
  onDidChangeIncarnation(listener: () => void): () => void { return this.#notifications.onDidChangeIncarnation(listener); }

  private advanceConfigurationIncarnation(): void {
    this.#permissionIncarnation++;
    this.#notifications.fireIncarnationListeners();
  }

  private invalidateLifetimes(): void {
    // Publish before observers run, even if a mutation subsequently restores
    // the same value. Outstanding admission cannot survive an A -> B -> A turn.
    this.advanceConfigurationIncarnation();
    this.#notifications.fireInvalidationListeners();
  }

  prepareSettingMutation(request: PreparedConfigMutationRequest): PreparedConfigMutation { return this.#prepared.prepareSettingMutation(request); }
  prepareSettingMutationPlan(requests: readonly PreparedConfigMutationRequest[]): PreparedConfigMutation { return this.#prepared.prepareSettingMutationPlan(requests); }
  inspectPreparedMutation(handle: PreparedConfigMutation): PreparedConfigMutationFacts { return this.#prepared.inspectPreparedMutation(handle); }
  assertPreparedMutation(handle: PreparedConfigMutation): void { this.#prepared.assertPreparedMutation(handle); }
  beginPreparedMutation(handle: PreparedConfigMutation): PreparedConfigMutationTransition { return this.#prepared.beginPreparedMutation(handle); }
  inspectPreparedMutationTransition(handle: PreparedConfigMutation, transition: PreparedConfigMutationTransition): PreparedConfigMutationTransitionFacts { return this.#prepared.inspectPreparedMutationTransition(handle, transition); }
  assertPreparedMutationTransition(handle: PreparedConfigMutation, transition: PreparedConfigMutationTransition): void { this.#prepared.assertPreparedMutationTransition(handle, transition); }
  inspectCompletedMutation(handle: PreparedConfigMutation): PreparedConfigMutationTransitionFacts { return this.#prepared.inspectCompletedMutation(handle); }
  assertSettingsWritable(): void { this.requireWritable(); }
  protectPreparedMutationTargets(handle: PreparedConfigMutation): void { this.#prepared.protectPreparedMutationTargets(handle); }
  assertCompletedMutation(handle: PreparedConfigMutation): void { this.#prepared.assertCompletedMutation(handle); }
  finishPreparedMutation(handle: PreparedConfigMutation, transition: PreparedConfigMutationTransition, beforeEffect?: () => void): PreparedConfigMutationReceipt { return this.#prepared.finishPreparedMutation(handle, transition, beforeEffect); }

  /** Register an invocation-only value without filesystem effects, even on a read-only manager. */
  setRuntimeOverride<K extends ConfigKey>(key: K, value: ConfigValue<K>): void { this.setRuntimeInput(key, value, false); }

  /** Register a frontend default below every accepted persisted value and invocation override. */
  setRuntimeDefault<K extends ConfigKey>(key: K, value: ConfigValue<K>): void { this.setRuntimeInput(key, value, true); }

  /** The value `key` has when nothing is stored for it in this product. */
  defaultOf(key: string): unknown {
    if (this.runtimeState.defaults.has(key as ConfigKey)) return structuredClone(this.runtimeState.defaults.get(key as ConfigKey));
    if (this.hostSettings.has(key)) return structuredClone(this.hostSettings.schema(key)?.default);
    return structuredClone(readDotPath(DEFAULT_CONFIG_SNAPSHOT, key).value);
  }

  private setRuntimeInput(key: ConfigKey, value: unknown, isDefault: boolean): void {
    this.invalidateLifetimes();
    const owned = captureRuntimeValue(key, value);
    // A program's own default sits below every stored value and changes nothing a lock holds; an override is refused.
    if (!isDefault) this.#refuseManaged(key);
    if (!isDefault && key === 'permissions.mode' && this.get('behavior.autoApprove')) {
      this.setRuntimeInput('behavior.autoApprove', false, false);
    }
    const previous = readDotPath(this.#config, key).value;
    const staged = this.runtimeState.fork();
    (isDefault ? staged.defaults : staged.overrides).set(key, owned);
    const effective = staged.compose();
    this.runtimeState = staged;
    this.#config = effective;
    const next = readDotPath(effective, key).value;
    if (JSON.stringify(previous) !== JSON.stringify(next)) {
      this.#notifications.notifyListeners(key, previous, next);
      this.#notifications.emitConfigHook(key, previous, next);
    }
  }

  /** Publish every part of a staged mutation before any observer can run. */
  private publishState(staged: ConfigRuntimeState, effective: GoodVibesConfig): void {
    this.#settleDurable();
    this.runtimeState = staged;
    this.#config = effective;
    this.sharedKeysPresent.clear();
    this.daemonKeysPresent.clear();
    for (const [key, tier] of staged.sources) {
      if (tier === 'shared') this.sharedKeysPresent.add(key as ConfigKey);
      if (tier === 'daemon') this.daemonKeysPresent.add(key as DaemonOwnedConfigPath);
    }
  }

  /** Move the durable revision once for everything this process wrote since it last moved. */
  #settleDurable(): void {
    if (!this.#durableDirty) return;
    this.#durableDirty = false; this.#durableObserved = true; this.#durableCache = undefined;
    this.durablePolicy.advance();
  }

  /**
   * The one writer of every settings file: under the file's lock, read it,
   * apply `mutate` (return false to write nothing), write it atomically, and
   * mark the durable revision to move.
   */
  #updateSettingsFile(
    path: string,
    mutate: (raw: Record<string, unknown>) => boolean | void,
    read: (path: string) => Record<string, unknown> = this.#readerFor(path),
  ): Record<string, unknown> {
    return withSettingsFileLock(path, () => {
      const foreign = this.#notifications.changedSinceBaseline(path);
      const raw = read(path);
      if (mutate(raw) === false) return raw;
      writeJsonFileAtomic(path, raw, { durable: true });
      this.#fileBaselines.set(path, structuredClone(raw));
      this.#durableDirty = true;
      if (!foreign) this.#notifications.acknowledgeFile(path);
      else queueMicrotask(() => this.#notifications.pollFileWatch());
      return raw;
    });
  }

  /** The tier files refuse an unreadable file; the surface and project files set one aside and start fresh. */
  #readerFor(path: string): (path: string) => Record<string, unknown> {
    if (path === this.daemonTierPath) return readDaemonTierFile;
    if (path === this.sharedTierPath) return readSharedTierFile;
    return readRawSettingsFile;
  }

  /** Set one key in the in-memory view only (no file), publish, and notify like a persisted change. */
  #applyInView(key: ConfigKey, value: unknown, tier: ConfigKeyTier | undefined): void {
    this.#applyAllInView([{ key, value }], tier);
  }

  /** Set keys in the in-memory view only (no file), publish once, and notify each like a persisted change. */
  #applyAllInView(changes: readonly { readonly key: ConfigKey; readonly value: unknown }[], tier: ConfigKeyTier | undefined): void {
    const previous = changes.map(change => readDotPath(this.#config, change.key).value);
    const staged = this.runtimeState.fork();
    for (const change of changes) {
      const { parent, field } = resolveConfigPath(staged.nonRuntime, change.key);
      parent[field] = structuredClone(change.value);
      staged.retire(change.key);
      staged.mark(change.key, tier);
    }
    this.publishState(staged, staged.compose());
    changes.forEach((change, index) => this.#notifications.notifyPersistedChange(change.key, previous[index]));
  }

  attachDaemonRoute(route: DaemonWriteRoute | null): () => void { return this.#daemonRouting.attachRoute(route); }
  async refreshDaemonSettings(): Promise<void> { return this.#daemonRouting.refreshDaemonSettings(); }
  adoptDaemonValue(key: ConfigKey, value: unknown): void { this.#daemonRouting.adoptDaemonValue(key, value); }
  async settleDaemonWrites(): Promise<readonly DaemonWriteRefusal[]> { return this.#daemonRouting.settleWrites(); }
  watchDaemonWrites(): () => Promise<readonly DaemonWriteRefusal[]> { return this.#daemonRouting.watchWrites(); }

  validateDynamic(key: ConfigKey, value: unknown, options: ConfigSetOptions = {}): void { validateDynamicSetting(this.#mutationsHost, key, value, options); }

  /** Add a host rule on one setting's new value, checked after the value's own admission. */
  registerWriteAdmission(key: ConfigKey, admit: SettingWriteAdmission): () => void {
    this.#writeAdmissions.set(key, admit);
    return () => { if (this.#writeAdmissions.get(key) === admit) this.#writeAdmissions.delete(key); };
  }

  /** The registered host rule's refusal of `value` for `key`, or null. */
  private hostWriteRefusal(key: string, value: unknown): { readonly reason: string; readonly next: readonly string[] } | null {
    const admit = this.#writeAdmissions.get(key);
    return admit ? admit(value, readDotPath(this.#config, key).value) : null;
  }

  /** The project file this surface's own file is outranked by, or null. */
  #outrankingProjectPath(): string | null {
    return this.projectConfigPath && this.projectConfigPath !== this.configPath ? this.projectConfigPath : null;
  }

  describeLoosening(key: string, value: unknown, options: { readonly toDefault?: boolean } = {}): string | null { return describeLooseningForHost(this.#mutationsHost, key, value, options); }
  resetRefusal(key: string): Refusal | null { return resetRefusalForHost(this.#mutationsHost, key); }
  set<K extends ConfigKey>(key: K, value: ConfigValue<K>, options: ConfigSetOptions = {}): void { setSetting(this.#mutationsHost, key, value, options); }
  loosenRefusal(key: string, value: unknown, actor: Actor, decision?: ToolDecision | undefined): { readonly code: string; readonly reason: string; readonly next: readonly string[]; readonly status: number } | null { return loosenRefusalForHost(this.#mutationsHost, key, value, actor, decision); }
  setDaemonValues(patch: DaemonConfigPatch, by: Actor = localOwnerActor()): void { setDaemonValuesForHost(this.#mutationsHost, patch, by); }
  setMany(changes: readonly ConfigChange[], by: Actor, options: ConfigSetOptions = {}): SetResult { return setManySettings(this.#mutationsHost, changes, by, options); }
  setProjectValue<K extends ConfigKey>(key: K, value: ConfigValue<K>, options: ConfigSetOptions = {}): void { setProjectSetting(this.#mutationsHost, key, value, options); }

  subscribe<K extends ConfigKey>(key: K, cb: ConfigChangeCallback<K>): ConfigUnsubscribe { return this.#notifications.subscribe(key, cb); }
  watchConfigFiles(options: { intervalMs?: number } = {}): () => void { return this.#notifications.watchConfigFiles(options); }
  flushConfigFileChanges(): void { this.#notifications.flushConfigFileChanges(); }
  stopWatchingConfigFiles(): void { this.#notifications.stopWatchingConfigFiles(); }

  /** Set a config value from a validated ConfigKey with unknown value type. */
  setDynamic(key: ConfigKey, value: unknown, options: ConfigSetOptions = {}): void {
    this.#notifications.withWriteAct(options.press?.act, () => this.set(key, value as never, options));
  }

  /** Who made the write a change notice is being delivered for, or undefined. */
  writeAct(): SettingAct | undefined { return this.#notifications.writeAct(); }

  /** Return a deep-readonly snapshot of the full config. Nested objects are immutable. */
  getAll(): DeepReadonly<GoodVibesConfig> { return structuredClone(this.#config) as DeepReadonly<GoodVibesConfig>; }

  /** Return a deep-cloned snapshot of a config category. */
  getCategory<C extends keyof GoodVibesConfig>(category: C): Readonly<GoodVibesConfig[C]> { return structuredClone(this.#config[category]); }

  /** A key's value as the settings files and defaults hold it, under any runtime override. */
  getSavedValue(key: ConfigKey): unknown { return structuredClone(readDotPath(this.runtimeState.nonRuntime, key).value); }

  /** Return a deep-cloned snapshot of the live config (read-only consumers). */
  getRaw(): Readonly<GoodVibesConfig> { return structuredClone(this.#config) as Readonly<GoodVibesConfig>; }

  /** Return the builtin schema; host descriptors are a separate typed surface. */
  getSchema(): ConfigSetting[] { return visibleConfigSchema; }

  /** Immutable descriptors for the settings registered by this host. */
  getHostSettingsSchema(): readonly HostSetting[] { return this.hostSettings.definitions; }

  save(): void { saveConfig(this.#storageHost); }
  saveProject(): void { saveProjectConfig(this.#storageHost); }

  getIngestionQuarantine(): readonly SettingsIngestionNotice[] { return this.#notifications.getIngestionQuarantine(); }
  subscribeIngestionNotices(listener: (notice: SettingsIngestionNotice) => void): () => void { return this.#notifications.subscribeIngestionNotices(listener); }
  onSettingsAnnouncement(listener: (announcement: { readonly id: string; readonly text: string }) => void): () => void { return this.#notifications.onSettingsAnnouncement(listener); }

  load(): void { loadConfig(this.#storageHost); }

  /** The daemon store path, or null when no daemon tier is configured. */
  getDaemonTierPath(): string | null { return this.daemonTierPath; }

  /** The shared-tier settings file path, or null when no shared tier is configured. */
  getSharedTierPath(): string | null { return this.sharedTierPath; }

  /** Report the accepted/post-write underlay tier and the effective origin. */
  describeConfigKeySource(key: ConfigKey): ConfigKeySource {
    return describeKeySource({
      key,
      value: this.get(key),
      shareable: isSharedConfigKey(key),
      daemonOwned: isDaemonOwnedConfigKey(key),
      sharedTierPath: this.sharedTierPath,
      daemonTierPath: this.daemonTierPath,
      projectConfigPath: this.projectConfigPath,
      configPath: this.configPath,
      sharedKeysPresent: this.sharedKeysPresent,
      daemonKeysPresent: this.daemonKeysPresent,
      acceptedTier: this.runtimeState.sources.get(key) ?? 'default',
      effectiveOrigin: this.hostDefaultOrigins.has(key) ? 'default'
        : this.runtimeState.overrides.has(key) ? 'runtime'
        : this.runtimeState.defaults.has(key) && !this.runtimeState.sources.has(key) ? 'runtime-default'
        : this.runtimeState.sources.get(key) ?? 'default',
    });
  }

  private requireWritable(): void {
    if (this.readOnly) throw new PreparedMutationRefusal('read-only', 'ConfigManager is read-only.');
  }

  mergeCategory<C extends keyof GoodVibesConfig>(category: C, patch: Partial<GoodVibesConfig[C]>): void { mergeCategorySettings(this.#mutationsHost, category, patch); }
  removeCategoryKey<C extends keyof GoodVibesConfig>(category: C, key: string): void { removeCategoryKeySetting(this.#mutationsHost, category, key); }
  reset(key?: ConfigKey, options: ConfigSetOptions = {}): void { resetSettings(this.#mutationsHost, key, options); }
}

const nativeWorkspaceReader = ConfigManager.prototype.retainConfiguredWorkspace;
/** Internal module bridge deliberately absent from the public config barrel. */
export function retainConfiguredWorkspace(configManager: ConfigManager): ConfiguredWorkspaceReference {
  return nativeWorkspaceReader.call(configManager);
}
