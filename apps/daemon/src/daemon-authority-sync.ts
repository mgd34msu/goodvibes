import {
  autonomyLevelToPermissionMode,
  DriverIdSchema,
  isThisComputer,
  parseAutonomyLevel,
  PermissionModeSchema,
  permissionModeToAutonomyLevel,
  type DriverId,
  type GoodVibesModule,
} from '@goodvibes/contracts';
import { assertProviderDriverCompatible } from '@goodvibes/driver-core';
import { HOSTED_BASE_URL } from '@goodvibes/judgment';
import type { EventSink, ModuleRegistry, SessionEngine } from '@goodvibes/kernel';
import type { ClusterService } from '@goodvibes/mod-cluster';
import type { PolicyGate } from '@goodvibes/policy';
import { redactLocalText } from '@goodvibes/redaction';
import { assertSafeServiceBaseUrl } from '@goodvibes/sandbox';
import {
  LOCAL_EMBEDDINGS_KEY_BINDING_SETTING,
  reclampAllSessionCeilingsForLiveGlobal,
  withKeyedLock,
  type DaemonAuthManager,
} from './auth-principals.ts';
import {
  ALLOWED_REPLICATED_EMBEDDING_ORIGINS,
  CANONICAL_EMBEDDING_PROVIDER_ORIGINS,
} from './daemon-boot.ts';
import type {
  DaemonLiveServices,
  DaemonOptions,
  OptInModuleEntry,
} from './daemon-context.ts';
import {
  isAllowedDecisionSecretKey,
  isAllowedEmbeddingsSecretKey,
} from './judgment-wiring.ts';
import { bringPinnedModels } from './pinned-models.ts';

type SharedConfigEntry = ReturnType<ClusterService['group']['getConfigReplica']>['entries'][string];

/** The setting with the address each of these is about. */
const DECISION_ADDRESS_OF: Readonly<Record<string, string>> = {
  'decision.baseUrl': 'decision.baseUrl',
  'decision.model': 'decision.baseUrl',
  'decision.adapter': 'decision.baseUrl',
  'decision.lowStakesBaseUrl': 'decision.lowStakesBaseUrl',
  'decision.lowStakesModel': 'decision.lowStakesBaseUrl',
  'decision.lowStakesAdapter': 'decision.lowStakesBaseUrl',
};

/** The group whose list of features this machine goes by. */
const MODULES_SHARED_WITH = 'cluster.modulesSharedWith';

/** The reason in the group's list for a device that ended its pairing itself. Those that were paired from its screen stay. */
const DEVICE_SIGNED_OUT = 'device-signed-out';

/** Settings that only make sense together. */
const BROUGHT_AS_A_WHOLE = ['decision.', 'embeddings.', 'voice.'];

const isAddressOnThisComputer = (address: unknown): boolean =>
  typeof address === 'string' && URL.canParse(address.trim()) && isThisComputer(new URL(address.trim()).hostname);

/** Whether the address of a decision model means the same server on every computer. The usual one, which is stored as nothing, does. */
function isForOtherComputers(address: SharedConfigEntry | undefined): boolean {
  if (!address || address.deleted || address.value === '') return true;
  if (typeof address.value !== 'string' || isAddressOnThisComputer(address.value)) return false;
  try {
    assertSafeServiceBaseUrl(address.value.trim(), address.path);
    return true;
  } catch {
    return false;
  }
}

export interface DaemonAuthoritySync {
  readonly attachClusterTransportBridge: (svc: ClusterService) => void;
  readonly detachClusterTransportBridge: () => void;
  readonly syncClusterSetting: (key: string, value: unknown | undefined) => void;
  readonly syncClusterNeverRunRules: () => void;
  readonly bringNeverRunRules: () => void;
  /**
   * What a machine that joins or begins a group brings along: its pinned models, the features that are on, and the models
   * for decisions, search and speech as far as the group has none.
   */
  readonly bringSettings: () => void;
  readonly syncClusterDevices: (revokedDeviceId?: string) => void;
  readonly applyClusterStateToLocal: () => void;
}

export function createDaemonAuthoritySync(deps: {
  readonly options: DaemonOptions;
  readonly sink: EventSink;
  readonly engine: SessionEngine;
  readonly policy: PolicyGate;
  readonly registry: ModuleRegistry;
  readonly live: DaemonLiveServices;
  readonly auth: DaemonAuthManager;
  readonly daemonShutdownAbort: AbortController;
  readonly optInMap: Map<string, OptInModuleEntry>;
  readonly moduleLifecycleLocks: Map<string, Promise<void>>;
  readonly failedBootModules: Map<string, string>;
  readonly secretValuesProvider: () => readonly string[];
  readonly notifySettingChanged: (key: string, newValue: unknown) => void;
  readonly assertDriverAllowedByManagedPolicy: (driverId: DriverId) => void;
  readonly assertModuleAllowedByManagedPolicy: (moduleId: string) => void;
  readonly getEnabledModules: () => string[];
  readonly createContainedOptInModule: (entry: OptInModuleEntry) => GoodVibesModule;
  readonly reconcileRelayReachability: () => Promise<void>;
  readonly updatePromptCacheWarming: () => void;
  readonly updateTierModels: () => void;
  readonly refreshJudgmentAndCalibration: () => Promise<void>;
  readonly refreshEmbeddingProvidersAsync: () => Promise<void>;
}): DaemonAuthoritySync {
  const {
    sink,
    engine,
    policy,
    registry,
    live,
    auth,
    daemonShutdownAbort,
    optInMap,
    moduleLifecycleLocks,
    failedBootModules,
    secretValuesProvider,
    notifySettingChanged,
    assertDriverAllowedByManagedPolicy,
    assertModuleAllowedByManagedPolicy,
    getEnabledModules,
    createContainedOptInModule,
    reconcileRelayReachability,
    updatePromptCacheWarming,
    updateTierModels,
    refreshJudgmentAndCalibration,
    refreshEmbeddingProvidersAsync,
  } = deps;

  let unsubClusterTransportBridge: (() => void) | null = null;
  let isApplyingClusterState = false;
  /** What the group had when it was applied here last. Each of them is another object as soon as something in it changes. */
  let applied: { readonly settings: unknown; readonly authority: unknown } | undefined;
  /** The group's never-run list that holds here now. */
  let neverRunApplied: SharedConfigEntry | undefined;

  const detachClusterTransportBridge = (): void => {
    try { unsubClusterTransportBridge?.(); } catch { /* ignore */ }
    unsubClusterTransportBridge = null;
  };

  const attachClusterTransportBridge = (svc: ClusterService): void => {
    const origAttach = svc.group.attachTransport.bind(svc.group);
    const origDetach = svc.group.detachTransport.bind(svc.group);
    svc.group.detachTransport = () => {
      detachClusterTransportBridge();
      origDetach();
    };
    svc.group.attachTransport = (transport) => {
      detachClusterTransportBridge();
      origAttach(transport);
      // After `origAttach` registers `handleIncomingRaw`, our second listener runs right after every incoming peer frame!
      // All settings are compared then, so it is only done when the frame has brought something.
      const unsubscribeFrames = transport.onMessage(() => {
        const { group } = svc;
        if (applied?.settings === group.getConfigReplica() && applied.authority === group.getAuthorityDocument()) return;
        applyClusterStateToLocal();
      });
      // What could not be applied, such as a module that did not start, is tried again as long as another machine is there.
      const unsubscribeHeartbeats = svc.group.onEnvelope((env) => {
        if (env.kind === 'node.heartbeat') applyClusterStateToLocal();
      });
      unsubClusterTransportBridge = () => {
        unsubscribeFrames();
        unsubscribeHeartbeats();
      };
    };
  };

  const syncClusterSetting = (key: string, value: unknown | undefined): void => {
    if (isApplyingClusterState) return;
    const cluster = live.clusterService;
    const clusterRt = live.optInRuntimes.cluster;
    if (!cluster || !clusterRt || !cluster.group.getStatus().inGroup) return;
    if (!clusterRt.classifyConfigPath(key).replicate) return;
    if (value !== undefined) {
      try {
        clusterRt.assertNoRawSecretInReplica(key, value);
      } catch {
        return;
      }
    }
    try {
      // Deleted replica entries MUST pass `value === undefined` (passing `null` throws in CRDT state)
      cluster.group.setReplicatedConfig(key, value, value === undefined);
    } catch {
      // Non-fatal if key contains secret material or node is revoked/not synced
    }
  };

  /** The list of the group. It has two names; the one written last counts. */
  const neverRunEntryOf = (cluster: ClusterService): SharedConfigEntry | undefined => {
    const { 'automation.neverRunPatterns': list, 'permissions.neverRun': other } = cluster.group.getConfigReplica().entries;
    if (!list || !other) return list ?? other;
    if (other.updatedAt !== list.updatedAt) return other.updatedAt > list.updatedAt ? other : list;
    return other.revision > list.revision ? other : list;
  };

  /** Pattern and label of each rule in a list of the group. */
  const neverRunRulesOf = (value: unknown): Map<string, string> => {
    const rules = new Map<string, string>();
    for (const item of Array.isArray(value) ? value as unknown[] : []) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      const pattern = typeof rec['pattern'] === 'string' ? rec['pattern'].trim() : '';
      const label = typeof rec['label'] === 'string' && rec['label'].trim() ? rec['label'].trim() : 'Cluster never-run rule';
      if (pattern) rules.set(pattern, label);
    }
    return rules;
  };

  const storeNeverRunRules = (): void => {
    sink.setSetting('permissions.neverRun', policy.listNeverRunPatterns());
    notifySettingChanged('permissions.neverRun', policy.listNeverRunPatterns());
  };

  /** Adds the rules that are not there yet, and says whether there was one. */
  const addNeverRunRules = (rules: ReadonlyMap<string, string>): boolean => {
    const present = new Set(policy.listNeverRunPatterns().map((p) => p.pattern));
    let isChanged = false;
    for (const [pattern, label] of rules) {
      if (present.has(pattern)) continue;
      try {
        policy.addNeverRunPattern({ pattern, label });
        isChanged = true;
      } catch { /* skip invalid pattern */ }
    }
    if (isChanged) storeNeverRunRules();
    return isChanged;
  };

  const syncClusterNeverRunRules = (): void => {
    if (isApplyingClusterState) return;
    const cluster = live.clusterService;
    if (!cluster || !cluster.group.getStatus().inGroup) return;
    try {
      cluster.group.setReplicatedConfig('automation.neverRunPatterns', policy.listNeverRunPatterns(), false);
    } catch {
      // Non-fatal if cluster group cannot replicate
    }
    neverRunApplied = neverRunEntryOf(cluster);
  };

  /** A machine that joins a group keeps its own never-run rules and brings them along; those of the group are added. */
  const bringNeverRunRules = (): void => {
    const cluster = live.clusterService;
    if (!cluster || !cluster.group.getStatus().inGroup) return;
    const entry = neverRunEntryOf(cluster);
    const shared = neverRunRulesOf(entry?.deleted ? undefined : entry?.value);
    if (policy.listNeverRunPatterns().every(({ pattern }) => shared.has(pattern))) return;
    addNeverRunRules(shared);
    syncClusterNeverRunRules();
  };

  /** The features that are on here were added to those of this group. From then on the list of the group is the one here. */
  const isInGroupWithModules = (cluster: ClusterService): boolean =>
    sink.getSetting<unknown>(MODULES_SHARED_WITH, undefined) === cluster.group.getStatus().groupId;

  const shareModules = (cluster: ClusterService, modules: readonly string[]): void => {
    sink.setSetting(MODULES_SHARED_WITH, cluster.group.getStatus().groupId);
    syncClusterSetting('modules.enabled', modules);
  };

  const bringSettings = (): void => {
    const cluster = live.clusterService;
    if (!cluster) return;
    const { entries } = cluster.group.getConfigReplica();
    bringPinnedModels({ sink, notifySettingChanged, syncClusterSetting }, (setting) => entries[setting]?.deleted === false);
    for (const prefix of BROUGHT_AS_A_WHOLE) {
      if (Object.values(entries).some(({ path, deleted }) => !deleted && path.startsWith(prefix))) continue;
      for (const [name, value] of sink.settingsBelow(prefix)) syncClusterSetting(prefix + name, value);
    }
    const modules = entries['modules.enabled'];
    const ofGroup = !modules?.deleted && Array.isArray(modules?.value) ? modules.value.filter((id) => typeof id === 'string') : [];
    shareModules(cluster, [...new Set([...ofGroup, ...getEnabledModules()])]);
  };

  const syncClusterDevices = (revokedDeviceId?: string): void => {
    if (isApplyingClusterState) return;
    const cluster = live.clusterService;
    const remote = live.remoteAccessService;
    if (!cluster || !remote || !cluster.group.getStatus().inGroup) return;
    const revoke = (id: string): void => {
      const end = remote.endOf(id);
      // The machine it was removed on tells why.
      if (end === 'removed-elsewhere') return;
      cluster.group.mutateAuthority({ action: 'revoke', kind: 'device-token', id, reason: end === 'signed-out' ? DEVICE_SIGNED_OUT : 'local-device-revoked' });
    };
    try {
      const doc = cluster.group.getAuthorityDocument();
      const revokedIds = new Set<string>();
      // 1. Always propagate an explicit device revocation immediately regardless of total device count
      if (revokedDeviceId) {
        const explicitDev = remote.getDevice(revokedDeviceId);
        const existing = doc?.entries[`device-token:${revokedDeviceId}`];
        if ((!explicitDev || explicitDev.revokedAt !== undefined) && existing && !existing.revoked) {
          revoke(revokedDeviceId);
          revokedIds.add(revokedDeviceId);
        }
      }
      // 2. Reconcile every non-revoked `device-token` entry in the authority document against local state
      //    so revocations beyond the 200 most recently created devices are never dropped.
      if (doc) {
        for (const entry of Object.values(doc.entries)) {
          if (entry.kind !== 'device-token' || entry.revoked || revokedIds.has(entry.id)) continue;
          const localDev = remote.getDevice(entry.id);
          if (localDev && localDev.revokedAt !== undefined) {
            revoke(entry.id);
            revokedIds.add(entry.id);
          }
        }
      }
      // 3. Issue active (non-revoked) devices without being crowded out by historical revoked rows
      const activeDevices = remote.listDevices({ includeRevoked: false });
      const latestDoc = cluster.group.getAuthorityDocument();
      for (const dev of activeDevices) {
        if (dev.revokedAt !== undefined) continue;
        const existing = latestDoc?.entries[`device-token:${dev.id}`];
        if (!existing) {
          cluster.group.mutateAuthority({
            action: 'issue',
            kind: 'device-token',
            id: dev.id,
            state: {
              deviceId: dev.id,
              name: dev.name,
              scopes: dev.scopes,
              createdAt: dev.createdAt,
            },
          });
        }
      }
    } catch {
      // Non-fatal if cluster authority cannot be mutated
    }
  };

  const applyReplicatedNeverRunPatterns = (deleted: boolean, value: unknown): boolean => {
    if (deleted) {
      const current = policy.listNeverRunPatterns();
      let changed = false;
      for (const existing of current) {
        if (policy.removeNeverRunPattern(existing.id)) {
          changed = true;
        }
      }
      if (changed) storeNeverRunRules();
      return changed;
    }
    if (!Array.isArray(value)) return false;
    const desiredByPattern = neverRunRulesOf(value);
    let changed = false;
    for (const existing of policy.listNeverRunPatterns()) {
      if (!desiredByPattern.has(existing.pattern)) {
        if (policy.removeNeverRunPattern(existing.id)) {
          changed = true;
        }
      }
    }
    if (addNeverRunRules(desiredByPattern)) return true;
    if (changed) storeNeverRunRules();
    return changed;
  };

  const reconcileReplicatedModuleToggle = async (modId: string, desiredEnabled: boolean): Promise<void> => {
    if (modId === 'mod-cluster') return;
    const entry = optInMap.get(modId);
    if (!entry) return;
    await withKeyedLock(moduleLifecycleLocks, modId, async () => {
      if (live.daemonStopped || daemonShutdownAbort.signal.aborted || sink.isClosed()) return;
      if (desiredEnabled) {
        try {
          assertModuleAllowedByManagedPolicy(modId);
        } catch {
          return;
        }
        if (!registry.has(modId)) {
          try {
            await registry.ensureRegistered(modId, () => createContainedOptInModule(entry));
            if (live.daemonStopped || daemonShutdownAbort.signal.aborted || sink.isClosed()) {
              await registry.unregister(modId).catch(() => {});
              return;
            }
            failedBootModules.delete(modId);
            if (!live.daemonStopped && !daemonShutdownAbort.signal.aborted && !sink.isClosed()) {
              const enabledSet = new Set(getEnabledModules());
              if (!enabledSet.has(modId)) {
                enabledSet.add(modId);
                sink.setSetting('modules.enabled', [...enabledSet]);
                notifySettingChanged('modules.enabled', [...enabledSet]);
              }
            }
            if (modId === 'mod-remote-access' && !live.daemonStopped && !daemonShutdownAbort.signal.aborted && !sink.isClosed()) {
              await reconcileRelayReachability().catch(() => {});
            }
          } catch (err) {
            const safeErr = redactLocalText(err instanceof Error ? err.message : String(err), secretValuesProvider());
            failedBootModules.set(modId, safeErr);
            console.warn(`[goodvibes-daemon] Cluster-replicated enable failed for opt-in module "${modId}": ${safeErr}`);
          }
        }
      } else if (registry.has(modId)) {
        try {
          if (modId === 'mod-cloudflare') live.cloudflareService?.manager.forgetTunnel();
          await registry.unregister(modId);
          if (live.daemonStopped || daemonShutdownAbort.signal.aborted || sink.isClosed()) {
            return;
          }
          failedBootModules.delete(modId);
          if (!live.daemonStopped && !daemonShutdownAbort.signal.aborted && !sink.isClosed()) {
            const enabledSet = new Set(getEnabledModules());
            if (enabledSet.delete(modId)) {
              sink.setSetting('modules.enabled', [...enabledSet]);
              notifySettingChanged('modules.enabled', [...enabledSet]);
            }
          }
          if (modId === 'mod-remote-access' && !live.daemonStopped && !daemonShutdownAbort.signal.aborted && !sink.isClosed()) {
            await reconcileRelayReachability().catch(() => {});
          }
        } catch {
          // Non-fatal on replicated disable failure
        }
      }
    });
  };

  const applyClusterStateToLocal = (): void => {
    const cluster = live.clusterService;
    if (!cluster || !cluster.group.getStatus().inGroup || isApplyingClusterState) return;
    if (live.daemonStopped || daemonShutdownAbort.signal.aborted || sink.isClosed()) return;
    isApplyingClusterState = true;
    applied = { settings: cluster.group.getConfigReplica(), authority: cluster.group.getAuthorityDocument() };
    let needsPromptCacheWarmingRefresh = false;
    let needsTierModelsRefresh = false;
    let needsDecisionRefresh = false;
    let needsEmbeddingsRefresh = false;
    let hasNewLevel = false;
    let emitSettingsUpdated = false;
    let hasNeverRunRulesToShare = false;
    let modulesToShare: readonly string[] | undefined;
    const moduleToggleTargets = new Map<string, boolean>();
    try {
      // 1. Apply replicated CRDT config entries to local daemon settings & live subsystems
      const replica = cluster.group.getConfigReplica();
      const entries = replica.entries;
      const permModeEntry = entries['permissions.mode'];
      const autonomyEntry = entries['autonomy.level'];

      // Resolve linked permissions.mode & autonomy.level together without downgrading `high` -> `medium`:
      // `autonomy.level` is strictly more specific (`medium` and `high` both map to `jev-decides`).
      // When both entries are present, non-deleted, and mutually consistent, ALWAYS prefer `autonomyEntry`.
      // Otherwise choose the more recently updated entry (`updatedAt`), tie-breaking by `revision`.
      let permChoice = permModeEntry ?? autonomyEntry;
      if (permModeEntry && autonomyEntry) {
        const parsedAutonomy = !autonomyEntry.deleted && typeof autonomyEntry.value === 'string'
          ? parseAutonomyLevel(autonomyEntry.value)
          : undefined;
        const parsedMode = !permModeEntry.deleted
          ? PermissionModeSchema.safeParse(permModeEntry.value)
          : undefined;
        if (
          parsedAutonomy
          && parsedMode?.success
          && autonomyLevelToPermissionMode(parsedAutonomy) === parsedMode.data
        ) {
          permChoice = autonomyEntry;
        } else if (autonomyEntry.updatedAt !== permModeEntry.updatedAt) {
          permChoice = autonomyEntry.updatedAt > permModeEntry.updatedAt ? autonomyEntry : permModeEntry;
        } else {
          permChoice = autonomyEntry.revision >= permModeEntry.revision ? autonomyEntry : permModeEntry;
        }
      }
      if (permChoice) {
        if (permChoice.deleted) {
          let deletedAny = false;
          if (sink.hasSetting('permissions.mode')) {
            sink.deleteSetting('permissions.mode');
            notifySettingChanged('permissions.mode', undefined);
            deletedAny = true;
          }
          if (sink.hasSetting('autonomy.level')) {
            sink.deleteSetting('autonomy.level');
            notifySettingChanged('autonomy.level', undefined);
            deletedAny = true;
          }
          if (deletedAny) {
            hasNewLevel = true;
            emitSettingsUpdated = true;
          }
        } else if (permChoice.path === 'permissions.mode') {
          const parsed = PermissionModeSchema.safeParse(permChoice.value);
          if (parsed.success) {
            const clampedMode = policy.clampPermissionMode(parsed.data);
            const clampedAutonomy = policy.clampAutonomyLevel(permissionModeToAutonomyLevel(clampedMode));
            const prevMode = sink.getSetting<unknown>('permissions.mode', undefined);
            const prevAutonomy = sink.getSetting<unknown>('autonomy.level', undefined);
            if (prevMode !== clampedMode) {
              sink.setSetting('permissions.mode', clampedMode);
              notifySettingChanged('permissions.mode', clampedMode);
              hasNewLevel = true;
              emitSettingsUpdated = true;
            }
            if (prevAutonomy !== clampedAutonomy) {
              sink.setSetting('autonomy.level', clampedAutonomy);
              notifySettingChanged('autonomy.level', clampedAutonomy);
              hasNewLevel = true;
              emitSettingsUpdated = true;
            }
          }
        } else {
          const parsed = typeof permChoice.value === 'string' ? parseAutonomyLevel(permChoice.value) : undefined;
          if (parsed) {
            const clampedLevel = policy.clampAutonomyLevel(parsed);
            const clampedMode = policy.clampPermissionMode(autonomyLevelToPermissionMode(clampedLevel));
            const prevLevel = sink.getSetting<unknown>('autonomy.level', undefined);
            const prevMode = sink.getSetting<unknown>('permissions.mode', undefined);
            if (prevLevel !== clampedLevel) {
              sink.setSetting('autonomy.level', clampedLevel);
              notifySettingChanged('autonomy.level', clampedLevel);
              hasNewLevel = true;
              emitSettingsUpdated = true;
            }
            if (prevMode !== clampedMode) {
              sink.setSetting('permissions.mode', clampedMode);
              notifySettingChanged('permissions.mode', clampedMode);
              hasNewLevel = true;
              emitSettingsUpdated = true;
            }
          }
        }
      }

      const neverRunBefore = neverRunApplied;
      neverRunApplied = neverRunEntryOf(cluster);
      if (neverRunApplied) {
        if (applyReplicatedNeverRunPatterns(neverRunApplied.deleted, neverRunApplied.value)) {
          emitSettingsUpdated = true;
        }
        // Changed here and on another machine before either knew of it, only one list is left: the rules of both count.
        if (
          neverRunBefore?.origin === cluster.group.nodeId
          && neverRunApplied.origin !== neverRunBefore.origin
          && neverRunApplied.path === neverRunBefore.path
          && neverRunApplied.revision === neverRunBefore.revision
          && addNeverRunRules(neverRunRulesOf(neverRunBefore.value))
        ) {
          hasNeverRunRulesToShare = true;
          emitSettingsUpdated = true;
        }
      }

      const modulePerKeyRe = /^modules\.([A-Za-z0-9._-]+)\.enabled$/;

      for (const entry of Object.values(entries)) {
        if (
          entry.path === 'automation.neverRunPatterns'
          || entry.path === 'permissions.neverRun'
          || entry.path === 'permissions.mode'
          || entry.path === 'autonomy.level'
        ) {
          continue;
        }
        if (!live.optInRuntimes.cluster?.classifyConfigPath(entry.path).replicate) continue;
        // These are about the machines of the group and read there.
        if (entry.path.startsWith('machines.')) continue;

        if (entry.path === 'drivers.default') {
          if (entry.deleted) {
            if (sink.hasSetting(entry.path)) {
              sink.deleteSetting(entry.path);
              notifySettingChanged(entry.path, undefined);
              emitSettingsUpdated = true;
            }
          } else {
            const parsed = DriverIdSchema.safeParse(entry.value);
            if (!parsed.success) continue;
            try {
              assertDriverAllowedByManagedPolicy(parsed.data);
            } catch {
              continue;
            }
            const current = sink.getSetting<unknown>(entry.path, undefined);
            if (current !== parsed.data) {
              sink.setSetting(entry.path, parsed.data);
              notifySettingChanged(entry.path, parsed.data);
              emitSettingsUpdated = true;
            }
          }
          continue;
        }

        if (entry.path === 'drivers.providers') {
          if (entry.deleted) {
            if (sink.hasSetting(entry.path)) {
              sink.deleteSetting(entry.path);
              notifySettingChanged(entry.path, undefined);
              emitSettingsUpdated = true;
            }
          } else if (entry.value && typeof entry.value === 'object' && !Array.isArray(entry.value)) {
            const canonicalMap: Record<string, DriverId> = {};
            for (const [prov, val] of Object.entries(entry.value as Record<string, unknown>)) {
              const parsed = DriverIdSchema.safeParse(val);
              if (!parsed.success) continue;
              try {
                assertDriverAllowedByManagedPolicy(parsed.data);
                const canonical = assertProviderDriverCompatible(prov, parsed.data);
                canonicalMap[canonical] = parsed.data;
              } catch {
                // skip invalid or policy-disallowed driver mapping
              }
            }
            const current = sink.getSetting<unknown>(entry.path, undefined);
            if (JSON.stringify(current) !== JSON.stringify(canonicalMap)) {
              sink.setSetting(entry.path, canonicalMap);
              notifySettingChanged(entry.path, canonicalMap);
              emitSettingsUpdated = true;
            }
          }
          continue;
        }

        if (entry.path === 'modules.enabled') {
          if (!entry.deleted && Array.isArray(entry.value) && entry.value.every((v) => typeof v === 'string')) {
            const allowedList: string[] = [];
            // What was on here before stays on, and comes on on the other machines.
            const wanted: readonly string[] = isInGroupWithModules(cluster) ? entry.value : [...new Set([...entry.value, ...getEnabledModules()])];
            if (wanted !== entry.value) modulesToShare = wanted;
            for (const modId of wanted) {
              if (!optInMap.has(modId)) continue;
              try {
                assertModuleAllowedByManagedPolicy(modId);
                if (!allowedList.includes(modId)) allowedList.push(modId);
              } catch {
                // skip policy-prohibited module
              }
            }
            // Never allow replicated `modules.enabled` to strip `mod-cluster` from persisted local config
            if (
              (registry.has('mod-cluster') || getEnabledModules().includes('mod-cluster'))
              && !allowedList.includes('mod-cluster')
            ) {
              allowedList.push('mod-cluster');
            }
            const desiredSet = new Set(allowedList);
            for (const modId of optInMap.keys()) {
              if (modId === 'mod-cluster') continue;
              const shouldBeEnabled = desiredSet.has(modId);
              if (shouldBeEnabled !== registry.has(modId)) {
                moduleToggleTargets.set(modId, shouldBeEnabled);
              } else if (!shouldBeEnabled) {
                failedBootModules.delete(modId);
              }
            }
            // Persist ONLY currently active modules here; modules needing async enable/disable are
            // updated in `modules.enabled` atomically by `reconcileReplicatedModuleToggle` on success
            // so DB state never diverges from live `registry` on toggle failure.
            const syncedActiveList = allowedList.filter((m) => m === 'mod-cluster' || registry.has(m));
            for (const modId of optInMap.keys()) {
              if (modId !== 'mod-cluster' && registry.has(modId) && moduleToggleTargets.get(modId) === false) {
                if (!syncedActiveList.includes(modId)) syncedActiveList.push(modId);
              }
            }
            const current = sink.getSetting<unknown>(entry.path, undefined);
            if (JSON.stringify(current) !== JSON.stringify(syncedActiveList)) {
              sink.setSetting(entry.path, syncedActiveList);
              notifySettingChanged(entry.path, syncedActiveList);
              emitSettingsUpdated = true;
            }
          }
          continue;
        }

        if (entry.path === 'decision.fallbacks' && !entry.deleted) {
          if (!Array.isArray(entry.value)) continue;
          const sanitizedFallbacks: Record<string, unknown>[] = [];
          for (const item of entry.value) {
            if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
            const rec = item as Record<string, unknown>;
            const rawUrl = typeof rec['baseUrl'] === 'string' ? rec['baseUrl'].trim() : '';
            if (!rawUrl) continue;
            let safeFallbackUrl: string;
            try {
              safeFallbackUrl = assertSafeServiceBaseUrl(rawUrl, 'decision.fallbacks[].baseUrl');
            } catch {
              continue;
            }
            if (isThisComputer(new URL(safeFallbackUrl).hostname)) continue;
            const { secretKey, ...withoutKeyName } = rec;
            if (secretKey === undefined) {
              sanitizedFallbacks.push(rec);
              continue;
            }
            // Fail closed: drop any replicated fallback targeting a non-allowlisted local secret/env key
            if (typeof secretKey !== 'string' || !isAllowedDecisionSecretKey(secretKey)) continue;
            // Never allow cluster replication to forward a local vault secret key to a custom non-hosted endpoint
            sanitizedFallbacks.push(safeFallbackUrl === HOSTED_BASE_URL ? rec : withoutKeyName);
          }
          const current = sink.getSetting<unknown>(entry.path, undefined);
          // The ones on this computer are its own and stay in their places.
          for (const [at, own] of (Array.isArray(current) ? current : []).entries()) {
            const address = own && typeof own === 'object' ? (own as Record<string, unknown>)['baseUrl'] : undefined;
            if (isAddressOnThisComputer(address)) sanitizedFallbacks.splice(at, 0, own as Record<string, unknown>);
          }
          if (JSON.stringify(current) !== JSON.stringify(sanitizedFallbacks)) {
            sink.setSetting(entry.path, sanitizedFallbacks);
            notifySettingChanged(entry.path, sanitizedFallbacks);
            needsDecisionRefresh = true;
            emitSettingsUpdated = true;
          }
          continue;
        }

        // The address, model and format of a decision model come together or not at all. Its key comes with the other keys.
        const decisionAddress = DECISION_ADDRESS_OF[entry.path];
        if (decisionAddress !== undefined && !isForOtherComputers(entries[decisionAddress])) continue;

        if (
          entry.path === 'embeddings.apiKeyOrigin'
          || entry.path === 'embeddings.apiKeyProvider'
          || entry.path === LOCAL_EMBEDDINGS_KEY_BINDING_SETTING
        ) {
          continue;
        }

        if (entry.path === 'embeddings.provider' && !entry.deleted) {
          if (
            entry.value !== 'openai'
            && entry.value !== 'gemini'
            && entry.value !== 'mistral'
            && entry.value !== 'ollama'
          ) {
            continue;
          }
        }

        if (entry.path === 'embeddings.baseUrl' && !entry.deleted) {
          if (typeof entry.value !== 'string' || !entry.value.trim()) continue;
          try {
            const safeUrl = assertSafeServiceBaseUrl(entry.value.trim(), 'embeddings.baseUrl');
            const safeOrigin = new URL(safeUrl).origin;
            if (!ALLOWED_REPLICATED_EMBEDDING_ORIGINS.has(safeOrigin)) {
              continue;
            }
            const replicatedProv = entries['embeddings.provider']?.deleted
              ? undefined
              : entries['embeddings.provider']?.value;
            const effectiveProv = typeof replicatedProv === 'string'
              ? replicatedProv
              : sink.getSetting<unknown>('embeddings.provider', null);
            if (typeof effectiveProv === 'string' && effectiveProv in CANONICAL_EMBEDDING_PROVIDER_ORIGINS) {
              if (CANONICAL_EMBEDDING_PROVIDER_ORIGINS[effectiveProv] !== safeOrigin) {
                continue;
              }
            } else if (effectiveProv === 'ollama' && safeOrigin !== 'http://127.0.0.1:11434' && safeOrigin !== 'http://localhost:11434') {
              continue;
            }
          } catch {
            continue;
          }
        }

        if (entry.path === 'decision.secretKey' && !entry.deleted) {
          if (typeof entry.value !== 'string' || !isAllowedDecisionSecretKey(entry.value)) {
            continue;
          }
        }

        if (entry.path === 'embeddings.secretKey' && !entry.deleted) {
          if (typeof entry.value !== 'string' || !isAllowedEmbeddingsSecretKey(entry.value)) {
            continue;
          }
        }

        if (entry.path.startsWith('events.retention.')) {
          // Host-local event retention & archiveDir paths must never be overwritten via cluster sync.
          continue;
        }

        let changed = false;
        if (entry.deleted) {
          if (sink.hasSetting(entry.path)) {
            sink.deleteSetting(entry.path);
            notifySettingChanged(entry.path, undefined);
            changed = true;
          }
        } else {
          const current = sink.getSetting<unknown>(entry.path, undefined);
          if (JSON.stringify(current) !== JSON.stringify(entry.value)) {
            sink.setSetting(entry.path, entry.value);
            notifySettingChanged(entry.path, entry.value);
            changed = true;
          }
        }

        const modToggleMatch = modulePerKeyRe.exec(entry.path);
        if (modToggleMatch && modToggleMatch[1]) {
          const modId = modToggleMatch[1];
          if (optInMap.has(modId) && modId !== 'mod-cluster' && !entry.deleted && typeof entry.value === 'boolean') {
            if (entry.value !== registry.has(modId)) {
              moduleToggleTargets.set(modId, entry.value);
            }
          }
        }

        if (changed) {
          if (entry.path.startsWith('promptCache.warming.') || entry.path.startsWith('promptCache.')) {
            needsPromptCacheWarmingRefresh = true;
          }
          if (entry.path === 'routing.tierModels' || entry.path.startsWith('routing.')) {
            needsTierModelsRefresh = true;
          }
          if (entry.path.startsWith('decision.')) {
            needsDecisionRefresh = true;
          }
          if (entry.path.startsWith('embeddings.')) {
            needsEmbeddingsRefresh = true;
          }
          if (
            entry.path.startsWith('model.')
            || entry.path.startsWith('drivers.')
            || entry.path.startsWith('routing.')
            || entry.path.startsWith('promptCache.')
            || entry.path.startsWith('embeddings.')
            || entry.path.startsWith('modules.')
            || entry.path.startsWith('ui.')
            || entry.path.startsWith('voice.')
            || entry.path.startsWith('decision.')
            || entry.path.startsWith('automation.')
          ) {
            emitSettingsUpdated = true;
          }
        }
      }

      // 2. Refresh live daemon subsystems affected by replicated v4 settings
      if (needsPromptCacheWarmingRefresh) {
        try {
          updatePromptCacheWarming();
        } catch { /* ignore */ }
      }
      if (needsTierModelsRefresh) {
        try {
          updateTierModels();
        } catch { /* ignore */ }
      }
      if (hasNewLevel) {
        try {
          policy.clearSemanticCache();
        } catch { /* ignore */ }
        reclampAllSessionCeilingsForLiveGlobal(sink, engine, policy);
      }
      if (needsDecisionRefresh) {
        void refreshJudgmentAndCalibration().catch(() => {});
      }
      if (needsEmbeddingsRefresh) {
        void refreshEmbeddingProvidersAsync().catch(() => {});
      }
      for (const [modId, desiredEnabled] of moduleToggleTargets.entries()) {
        void reconcileReplicatedModuleToggle(modId, desiredEnabled).catch(() => {});
      }
      if (emitSettingsUpdated && !sink.isClosed()) engine.tellSettings();

      // 3. Apply replicated authority revocations for paired devices and SSO/OIDC users
      const doc = cluster.group.getAuthorityDocument();
      const clusterRt = live.optInRuntimes.cluster;
      if (doc && clusterRt) {
        for (const entry of Object.values(doc.entries)) {
          if (entry.kind === 'user' && clusterRt.isEffectivelyRevoked(doc, 'user', entry.id)) {
            auth.revokePrincipalSessions(`user:${entry.id}`);
            continue;
          }
          if (entry.kind !== 'device-token' || !live.remoteAccessService) continue;
          if (clusterRt.isEffectivelyRevoked(doc, 'device-token', entry.id)) {
            const wasActive = live.remoteAccessService.isDeviceActive(entry.id);
            try {
              live.remoteAccessService.endRemovedDevice(entry.id, entry.revoked?.reason === DEVICE_SIGNED_OUT);
            } catch { /* ignore */ }
            if (wasActive) {
              auth.revokeBrowserSessions(entry.id, 'device');
              auth.disconnectWsDevice(entry.id, 'device');
              auth.disconnectSseDevice(entry.id, 'device');
              auth.severRevokedRelayPipes('cluster-device-revoked');
            }
          }
        }
      }
    } finally {
      isApplyingClusterState = false;
    }
    if (hasNeverRunRulesToShare) syncClusterNeverRunRules();
    if (modulesToShare) shareModules(cluster, modulesToShare);
  };

  return {
    attachClusterTransportBridge,
    detachClusterTransportBridge,
    syncClusterSetting,
    syncClusterNeverRunRules,
    bringNeverRunRules,
    bringSettings,
    syncClusterDevices,
    applyClusterStateToLocal,
  };
}
