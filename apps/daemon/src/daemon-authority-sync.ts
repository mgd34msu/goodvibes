import {
  autonomyLevelToPermissionMode,
  DriverIdSchema,
  parseAutonomyLevel,
  PermissionModeSchema,
  permissionModeToAutonomyLevel,
  type DriverId,
  type GoodVibesModule,
  type PermissionMode,
} from '@goodvibes/contracts';
import { assertProviderDriverCompatible } from '@goodvibes/driver-core';
import { HOSTED_BASE_URL } from '@goodvibes/judgment';
import type { EventSink, ModuleRegistry, SessionEngine } from '@goodvibes/kernel';
import {
  assertNoRawSecretInReplica,
  classifyConfigPath,
  isEffectivelyRevoked,
  type ClusterService,
} from '@goodvibes/mod-cluster';
import type { PolicyGate } from '@goodvibes/policy';
import { redactLocalText } from '@goodvibes/redaction';
import { assertSafeServiceBaseUrl } from '@goodvibes/sandbox';
import {
  LOCAL_EMBEDDINGS_KEY_BINDING_SETTING,
  LOCAL_EMBEDDINGS_REPLICATED_SETTING,
  reclampAllSessionCeilingsForLiveGlobal,
  withKeyedLock,
  type DaemonAuthManager,
} from './auth-principals.ts';
import {
  ALLOWED_REPLICATED_EMBEDDING_ORIGINS,
  CANONICAL_EMBEDDING_PROVIDER_ORIGINS,
} from './daemon-boot.ts';
import type {
  ActiveDriverSessionEntry,
  DaemonLiveServices,
  DaemonOptions,
  OptInModuleEntry,
} from './daemon-context.ts';
import {
  isAllowedDecisionSecretKey,
  isAllowedEmbeddingsSecretKey,
} from './judgment-wiring.ts';

export interface DaemonAuthoritySync {
  readonly attachClusterTransportBridge: (svc: ClusterService) => void;
  readonly detachClusterTransportBridge: () => void;
  readonly syncClusterSetting: (key: string, value: unknown | undefined) => void;
  readonly syncClusterNeverRunRules: () => void;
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
  readonly activeDriverSessions: Map<string, ActiveDriverSessionEntry>;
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
  readonly isPeerExposed: (sessionId: string) => boolean;
}): DaemonAuthoritySync {
  const {
    options,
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
    activeDriverSessions,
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
    isPeerExposed,
  } = deps;

  let unsubClusterTransportBridge: (() => void) | null = null;
  let isApplyingClusterState = false;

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
      unsubClusterTransportBridge = transport.onMessage(() => {
        applyClusterStateToLocal();
      });
    };
  };

  const syncClusterSetting = (key: string, value: unknown | undefined): void => {
    if (isApplyingClusterState) return;
    const cluster = live.clusterService;
    if (!cluster || !cluster.group.getStatus().inGroup) return;
    if (!classifyConfigPath(key).replicate) return;
    if (value !== undefined) {
      try {
        assertNoRawSecretInReplica(key, value);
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

  const syncClusterNeverRunRules = (): void => {
    if (isApplyingClusterState) return;
    const cluster = live.clusterService;
    if (!cluster || !cluster.group.getStatus().inGroup) return;
    try {
      cluster.group.setReplicatedConfig('automation.neverRunPatterns', policy.listNeverRunPatterns(), false);
    } catch {
      // Non-fatal if cluster group cannot replicate
    }
  };

  const syncClusterDevices = (revokedDeviceId?: string): void => {
    if (isApplyingClusterState) return;
    const cluster = live.clusterService;
    const remote = live.remoteAccessService;
    if (!cluster || !remote || !cluster.group.getStatus().inGroup) return;
    try {
      const doc = cluster.group.getAuthorityDocument();
      const revokedIds = new Set<string>();
      // 1. Always propagate an explicit device revocation immediately regardless of total device count
      if (revokedDeviceId) {
        const explicitDev = remote.getDevice(revokedDeviceId);
        const existing = doc?.entries[`device-token:${revokedDeviceId}`];
        if ((!explicitDev || explicitDev.revokedAt !== undefined) && existing && !existing.revoked) {
          cluster.group.mutateAuthority({
            action: 'revoke',
            kind: 'device-token',
            id: revokedDeviceId,
            reason: 'local-device-revoked',
          });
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
            cluster.group.mutateAuthority({
              action: 'revoke',
              kind: 'device-token',
              id: entry.id,
              reason: 'local-device-revoked',
            });
            revokedIds.add(entry.id);
          }
        }
      }
      // 3. Issue active (non-revoked) devices without being crowded out by historical revoked rows
      const activeDevices = remote.listDevices(500, { includeRevoked: false });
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
      if (changed) {
        sink.setSetting('permissions.neverRun', policy.listNeverRunPatterns());
        notifySettingChanged('permissions.neverRun', policy.listNeverRunPatterns());
      }
      return changed;
    }
    if (!Array.isArray(value)) return false;
    const desiredByPattern = new Map<string, string>();
    for (const item of value) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      const pattern = typeof rec['pattern'] === 'string' ? rec['pattern'].trim() : '';
      const label = typeof rec['label'] === 'string' && rec['label'].trim() ? rec['label'].trim() : 'Cluster never-run rule';
      if (pattern) desiredByPattern.set(pattern, label);
    }
    let changed = false;
    for (const existing of policy.listNeverRunPatterns()) {
      if (!desiredByPattern.has(existing.pattern)) {
        if (policy.removeNeverRunPattern(existing.id)) {
          changed = true;
        }
      }
    }
    const remainingPatterns = new Set(policy.listNeverRunPatterns().map((p) => p.pattern));
    for (const [pattern, label] of desiredByPattern.entries()) {
      if (!remainingPatterns.has(pattern)) {
        try {
          policy.addNeverRunPattern({ pattern, label });
          remainingPatterns.add(pattern);
          changed = true;
        } catch { /* skip invalid pattern */ }
      }
    }
    if (changed) {
      sink.setSetting('permissions.neverRun', policy.listNeverRunPatterns());
      notifySettingChanged('permissions.neverRun', policy.listNeverRunPatterns());
    }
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
          await registry.unregister(modId);
          if (live.daemonStopped || daemonShutdownAbort.signal.aborted || sink.isClosed()) {
            return;
          }
          failedBootModules.delete(modId);
          if (!live.daemonStopped && !daemonShutdownAbort.signal.aborted && !sink.isClosed()) {
            const enabledSet = new Set(getEnabledModules());
            if (enabledSet.delete(modId)) {
              sink.setSetting('modules.enabled', [...enabledSet]);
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
    let needsPromptCacheWarmingRefresh = false;
    let needsTierModelsRefresh = false;
    let needsDecisionRefresh = false;
    let needsEmbeddingsRefresh = false;
    let needsPermissionEvict = false;
    let emitSettingsUpdated = false;
    const moduleToggleTargets = new Map<string, boolean>();
    try {
      // 1. Apply replicated CRDT config entries to local daemon settings & live subsystems
      const replica = cluster.group.getConfigReplica();
      const entries = replica.entries;
      const permModeEntry = entries['permissions.mode'];
      const autonomyEntry = entries['autonomy.level'];
      const neverRunAutoEntry = entries['automation.neverRunPatterns'];
      const neverRunPermEntry = entries['permissions.neverRun'];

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
            needsPermissionEvict = true;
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
              needsPermissionEvict = true;
              emitSettingsUpdated = true;
            }
            if (prevAutonomy !== clampedAutonomy) {
              sink.setSetting('autonomy.level', clampedAutonomy);
              notifySettingChanged('autonomy.level', clampedAutonomy);
              needsPermissionEvict = true;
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
              needsPermissionEvict = true;
              emitSettingsUpdated = true;
            }
            if (prevMode !== clampedMode) {
              sink.setSetting('permissions.mode', clampedMode);
              notifySettingChanged('permissions.mode', clampedMode);
              needsPermissionEvict = true;
              emitSettingsUpdated = true;
            }
          }
        }
      }

      // Resolve never-run patterns from either `automation.neverRunPatterns` or `permissions.neverRun`
      const neverRunChoice =
        neverRunAutoEntry && neverRunPermEntry
          ? (
              neverRunPermEntry.updatedAt !== neverRunAutoEntry.updatedAt
                ? (neverRunPermEntry.updatedAt > neverRunAutoEntry.updatedAt ? neverRunPermEntry : neverRunAutoEntry)
                : (neverRunPermEntry.revision > neverRunAutoEntry.revision ? neverRunPermEntry : neverRunAutoEntry)
            )
          : (neverRunAutoEntry ?? neverRunPermEntry);
      if (neverRunChoice) {
        if (applyReplicatedNeverRunPatterns(neverRunChoice.deleted, neverRunChoice.value)) {
          emitSettingsUpdated = true;
        }
      }

      const allowStubAgy = Boolean(options.customDrivers && options.customDrivers.some((d) => d.id === 'antigravity'));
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
        if (!classifyConfigPath(entry.path).replicate) continue;

        if (entry.path === 'drivers.default') {
          if (entry.deleted) {
            if (sink.hasSetting(entry.path)) {
              sink.deleteSetting(entry.path);
              notifySettingChanged(entry.path, undefined);
              emitSettingsUpdated = true;
            }
          } else {
            const parsed = DriverIdSchema.safeParse(entry.value);
            if (!parsed.success || (parsed.data === 'antigravity' && !allowStubAgy)) continue;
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
              if (!parsed.success || (parsed.data === 'antigravity' && !allowStubAgy)) continue;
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
            for (const modId of entry.value) {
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
            if (rec['secretKey'] !== undefined) {
              if (typeof rec['secretKey'] !== 'string' || !isAllowedDecisionSecretKey(rec['secretKey'])) {
                // Fail closed: drop any replicated fallback targeting a non-allowlisted local secret/env key
                continue;
              }
              // Never allow cluster replication to forward a local vault secret key to a custom non-hosted endpoint
              if (safeFallbackUrl !== HOSTED_BASE_URL) {
                continue;
              }
            }
            if (safeFallbackUrl !== HOSTED_BASE_URL && rec['authentication'] !== 'none') {
              // Non-hosted replicated fallbacks must run keyless so cluster peers cannot exfiltrate local keys
              continue;
            }
            sanitizedFallbacks.push(rec);
          }
          const current = sink.getSetting<unknown>(entry.path, undefined);
          if (JSON.stringify(current) !== JSON.stringify(sanitizedFallbacks)) {
            sink.setSetting(entry.path, sanitizedFallbacks);
            notifySettingChanged(entry.path, sanitizedFallbacks);
            needsDecisionRefresh = true;
            emitSettingsUpdated = true;
          }
          continue;
        }

        // Block cluster replication from redirecting secret-bearing decision/embedding baseUrls to arbitrary hosts
        if ((entry.path === 'decision.baseUrl' || entry.path === 'decision.lowStakesBaseUrl') && !entry.deleted) {
          if (typeof entry.value !== 'string' || !entry.value.trim()) continue;
          try {
            const safeUrl = assertSafeServiceBaseUrl(entry.value.trim(), entry.path);
            if (safeUrl !== HOSTED_BASE_URL) continue;
          } catch {
            continue;
          }
        }

        if (
          entry.path === 'embeddings.apiKeyOrigin'
          || entry.path === 'embeddings.apiKeyProvider'
          || entry.path === 'embeddings.allowInsecureHttpApiKey'
          || entry.path === LOCAL_EMBEDDINGS_KEY_BINDING_SETTING
          || entry.path === LOCAL_EMBEDDINGS_REPLICATED_SETTING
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

        if (changed && (entry.path === 'embeddings.provider' || entry.path === 'embeddings.baseUrl')) {
          sink.setSetting(LOCAL_EMBEDDINGS_REPLICATED_SETTING, true);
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
      if (needsPermissionEvict) {
        try {
          policy.clearSemanticCache();
        } catch { /* ignore */ }
        const reclampedSessions = reclampAllSessionCeilingsForLiveGlobal(sink, engine, policy, isPeerExposed);
        for (const [sid, active] of [...activeDriverSessions.entries()]) {
          if (active.session.driverId !== 'native' || reclampedSessions.has(sid)) {
            if (activeDriverSessions.get(sid) === active) activeDriverSessions.delete(sid);
            void active.session.stop().catch(() => {});
          }
        }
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
      if (emitSettingsUpdated && !sink.isClosed()) {
        sink.commit([{
          event: {
            type: 'settings.updated',
            permissionMode: policy.clampPermissionMode(sink.getSetting<PermissionMode>('permissions.mode', 'jev-decides')),
            autonomyLevel: policy.clampAutonomyLevel(sink.getAutonomyLevel()),
            defaultDriver: sink.getSetting<DriverId>('drivers.default', 'native'),
            providerDrivers: sink.getSetting<Record<string, DriverId>>('drivers.providers', {}),
          },
        }]);
      }

      // 3. Apply replicated authority revocations for paired devices and SSO/OIDC users
      const doc = cluster.group.getAuthorityDocument();
      if (doc) {
        for (const entry of Object.values(doc.entries)) {
          if (entry.kind === 'user' && isEffectivelyRevoked(doc, 'user', entry.id)) {
            auth.revokePrincipalSessions(`user:${entry.id}`);
            continue;
          }
          if (entry.kind !== 'device-token' || !live.remoteAccessService) continue;
          if (isEffectivelyRevoked(doc, 'device-token', entry.id)) {
            if (live.remoteAccessService.isDeviceActive(entry.id)) {
              try {
                live.remoteAccessService.revokeDevice(entry.id);
              } catch { /* ignore */ }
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
  };

  return {
    attachClusterTransportBridge,
    detachClusterTransportBridge,
    syncClusterSetting,
    syncClusterNeverRunRules,
    syncClusterDevices,
    applyClusterStateToLocal,
  };
}
