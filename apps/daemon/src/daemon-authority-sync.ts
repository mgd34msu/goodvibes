import {
  autonomyLevelToPermissionMode,
  DriverIdSchema,
  isThisComputer,
  parseAutonomyLevel,
  PermissionModeSchema,
  permissionModeToAutonomyLevel,
  settingsOfChoice,
  type DriverId,
  type GoodVibesModule,
} from '@goodvibes/contracts';
import { assertProviderDriverCompatible } from '@goodvibes/driver-core';
import { HOSTED_BASE_URL } from '@goodvibes/judgment';
import { groupTimeOf, type EventSink, type ModuleRegistry, type SessionEngine } from '@goodvibes/kernel';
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
} from './judgment-wiring.ts';
import { isChoice, type OwnChoices } from './machine-local-settings.ts';
import { bringAgentModels } from './agent-models.ts';
import { bringPinnedModels } from './pinned-models.ts';
import { valueInItsKind } from './setting-names.ts';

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

/** The group that has got what was set on this machine before. From then on, the change made last counts. */
const SHARED_WITH = 'cluster.settingsSharedWith';

/** What was changed here while Machines was switched off, and when. The group gets it once that is on again. */
const CHANGED_WHILE_OFF = 'cluster.changedWhileOff';

/** The reason in the group's list for a device that ended its pairing itself. Those that were paired from its screen stay. */
const DEVICE_SIGNED_OUT = 'device-signed-out';

/** Settings that only make sense together. */
const BROUGHT_AS_A_WHOLE = ['decision.', 'embeddings.', 'voice.'];

/** What the user has said of models in the usage history. Each list has one entry for a model. */
const USAGE_LISTS = ['usage.leftOutModels', 'usage.prices'] as const;
/** Settings in which each thing that is different goes to the group by itself. */
const SHARED_BY_PARTS = ['drivers.providers', 'routing.tierModels', ...USAGE_LISTS] as const;
type SharedByParts = typeof SHARED_BY_PARTS[number];
const isSharedByParts = (setting: string): setting is SharedByParts => (SHARED_BY_PARTS as readonly string[]).includes(setting);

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
  /**
   * Takes these settings back, because what they name is gone. What was chosen for this machine alone is as on the others
   * again. `isElsewhere`: it was removed on another machine, which has told the group already.
   */
  readonly unsetGone: (keys: readonly string[], isElsewhere: boolean) => void;
  /** To be called when the user has switched a feature on or off. */
  readonly syncClusterFeature: (moduleId: string, isOn: boolean) => void;
  /** To be called when the user has added or removed the never-run rule with this pattern. */
  readonly syncClusterNeverRunRule: (pattern: string) => void;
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
  readonly ownChoices: OwnChoices;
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
    ownChoices,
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

  /** The group's settings and what is known of them; undefined while this machine is in no group. */
  const inGroup = () => {
    const group = live.clusterService?.group;
    const runtime = live.optInRuntimes.cluster;
    return group && runtime && group.getStatus().inGroup ? { group, runtime, parts: runtime.settingsInParts } : undefined;
  };

  /** `at` says when it was changed, if that wasn't now. */
  const share = (path: string, value: unknown, at?: number): void => {
    if (!isChoice(path)) {
      if (!ownChoices.has(path)) send(path, value, at);
      return;
    }
    if (ownChoices.placeOf(value) === 'here') {
      ownChoices.add(path);
      return;
    }
    const wasOwn = ownChoices.drop(path);
    send(path, value, at);
    if (wasOwn) for (const name of settingsOfChoice(path)) send(name, sink.getSetting<unknown>(name, undefined), at);
  };

  const send = (path: string, value: unknown, at: number | undefined): void => {
    const now = inGroup();
    if (!now) return;
    const name = now.parts.nameInGroup(path);
    if (!now.runtime.classifyConfigPath(name).replicate) return;
    try {
      if (value !== undefined) now.runtime.assertNoRawSecretInReplica(name, value);
      now.group.setReplicatedConfig(name, value, value === undefined, at);
    } catch {
      // It holds a key, or this machine was removed from the group.
    }
  };

  /** Provider and program as they are stored here; undefined when this machine can't use that program for it. */
  const usableRoute = (provider: string, program: unknown): readonly [string, DriverId] | undefined => {
    const parsed = DriverIdSchema.safeParse(program);
    if (!parsed.success) return undefined;
    try {
      assertDriverAllowedByManagedPolicy(parsed.data);
      return [assertProviderDriverCompatible(provider, parsed.data), parsed.data];
    } catch {
      return undefined;
    }
  };

  /** Shares only those things in the setting that are different here now, each by itself. */
  const shareParts = (setting: SharedByParts, value: unknown, at?: number): void => {
    const now = inGroup();
    if (!now) return;
    const { entries } = now.group.getConfigReplica();
    const here = now.parts.partsOf(setting, value);
    for (const [path, part] of here) {
      const there = entries[path];
      const isSame = there && !there.deleted && JSON.stringify(there.value) === JSON.stringify(part);
      if (!isSame || ownChoices.has(path)) share(path, part, at);
    }
    const known = Object.values(entries).filter(({ deleted }) => !deleted).map(({ path }) => path);
    for (const path of new Set([...known, ...ownChoices.all()])) {
      const part = here.has(path) ? undefined : now.parts.partAt(path);
      if (part?.setting !== setting) continue;
      // What can't be used here is missing here without having been taken out.
      if (setting !== 'drivers.providers' || usableRoute(part.name, entries[path]?.value)) share(path, undefined, at);
    }
  };

  /** Machines is switched off, and this machine is still in its group. */
  const noteForLater = (what: 'setting' | 'feature' | 'rule', name: string): void => {
    if (sink.isClosed() || !sink.hasSetting(SHARED_WITH)) return;
    const noted = sink.getSetting<Record<string, number>>(CHANGED_WHILE_OFF, {});
    sink.setSetting(CHANGED_WHILE_OFF, { ...noted, [`${what} ${name}`]: groupTimeOf(sink.db).stamp() });
  };

  const syncClusterSetting = (key: string, value: unknown | undefined, at?: number): void => {
    if (isApplyingClusterState) return;
    if (!live.clusterService) noteForLater('setting', key);
    else if (isSharedByParts(key)) shareParts(key, value, at);
    else share(key, value, at);
  };

  const unsetGone = (keys: readonly string[], isElsewhere: boolean): void => {
    const own = keys.filter((key) => ownChoices.has(key));
    const gone = (isElsewhere ? own : keys).filter((key) => sink.deleteSetting(key));
    for (const key of gone) {
      notifySettingChanged(key, undefined);
      if (!own.includes(key)) syncClusterSetting(key, undefined);
    }
    if (ownChoices.drop(...own)) applyClusterStateToLocal();
  };

  const syncClusterFeature = (moduleId: string, isOn: boolean, at?: number): void => {
    if (isApplyingClusterState || moduleId === 'mod-cluster') return;
    const now = inGroup();
    if (now) share(now.parts.featurePath(moduleId), isOn, at);
    else if (!live.clusterService) noteForLater('feature', moduleId);
  };

  const syncClusterNeverRunRule = (pattern: string, at?: number): void => {
    if (isApplyingClusterState) return;
    const now = inGroup();
    if (now) {
      const rule = policy.listNeverRunPatterns().find((own) => own.pattern === pattern);
      share(now.parts.neverRunPath(pattern), rule && now.parts.neverRunRuleOf(rule), at);
    } else if (!live.clusterService) {
      noteForLater('rule', pattern);
    }
  };

  /**
   * What a machine that joins or begins a group brings along: its pinned models and those for agents, its never-run rules,
   * the features that are on, and the models for decisions, search and speech as far as the group has none.
   */
  const bringSettings = (cluster: ClusterService): void => {
    const { entries } = cluster.group.getConfigReplica();
    const hasInGroup = (setting: string): boolean => entries[setting]?.deleted === false;
    bringPinnedModels({ sink, notifySettingChanged, syncClusterSetting }, hasInGroup);
    bringAgentModels({ sink, syncClusterSetting }, hasInGroup);
    for (const prefix of BROUGHT_AS_A_WHOLE) {
      if (Object.values(entries).some(({ path, deleted }) => !deleted && path.startsWith(prefix))) continue;
      for (const [name, value] of sink.settingsBelow(prefix)) syncClusterSetting(prefix + name, value);
    }
    bringOwn(cluster, (entry) => !entry || entry.deleted);
    bringParts(cluster, (entry) => !entry || entry.deleted || entry.value === false);
    sink.setSetting(SHARED_WITH, cluster.group.getStatus().groupId);
  };

  /** Shares what of the settings that were not shared up to 4.7.1 is set here, and of which the group says something like this. */
  const bringOwn = (cluster: ClusterService, isMissing: (entry: SharedConfigEntry | undefined) => boolean): void => {
    const parts = live.optInRuntimes.cluster?.settingsInParts;
    if (!parts) return;
    const { entries } = cluster.group.getConfigReplica();
    for (const name of parts.NAMED_OTHERWISE) {
      if (isMissing(entries[parts.nameInGroup(name)]) && sink.hasSetting(name)) syncClusterSetting(name, sink.getSetting<unknown>(name, undefined));
    }
    for (const setting of USAGE_LISTS) {
      for (const [path, entry] of parts.partsOf(setting, sink.getSetting<unknown>(setting, []))) if (isMissing(entries[path])) share(path, entry);
    }
  };

  /** Shares the features that are on here and the never-run rules of which the group says something like this. */
  const bringParts = (cluster: ClusterService, isMissing: (entry: SharedConfigEntry | undefined) => boolean): void => {
    const parts = live.optInRuntimes.cluster?.settingsInParts;
    if (!parts) return;
    const { entries } = cluster.group.getConfigReplica();
    for (const moduleId of getEnabledModules()) if (isMissing(entries[parts.featurePath(moduleId)])) syncClusterFeature(moduleId, true);
    for (const { pattern } of policy.listNeverRunPatterns()) if (isMissing(entries[parts.neverRunPath(pattern)])) syncClusterNeverRunRule(pattern);
  };

  /** Before the other machines are linked again, so that what they have changed since then is compared with it. */
  const shareChangedWhileOff = (): void => {
    if (!sink.hasSetting(CHANGED_WHILE_OFF)) return;
    const all = Object.entries(sink.getSetting<Record<string, number>>(CHANGED_WHILE_OFF, {}));
    const unclear: typeof all = [];
    for (const [noted, at] of all) {
      const [what] = noted.split(' ', 1);
      const name = noted.slice(what!.length + 1);
      if (what === 'feature') syncClusterFeature(name, getEnabledModules().includes(name), at);
      else if (what === 'rule') syncClusterNeverRunRule(name, at);
      else if (ownChoices.isUnclear(name)) unclear.push([noted, at]);
      else syncClusterSetting(name, sink.getSetting<unknown>(name, undefined), at);
    }
    if (unclear.length === 0) sink.deleteSetting(CHANGED_WHILE_OFF);
    else if (unclear.length < all.length) sink.setSetting(CHANGED_WHILE_OFF, Object.fromEntries(unclear));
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

  type SharedParts = NonNullable<DaemonLiveServices['optInRuntimes']['cluster']>['settingsInParts'];
  interface PartOfGroup {
    readonly name: string;
    readonly entry: SharedConfigEntry;
  }

  /** Whether a rule was added, changed or removed here. */
  const applyNeverRunRules = (parts: SharedParts, rules: readonly PartOfGroup[]): boolean => {
    if (rules.length === 0) return false;
    const here = policy.listNeverRunPatterns().map((rule) => ({ ...rule, path: parts.neverRunPath(rule.pattern) }));
    let isChanged = false;
    for (const { entry: { path, deleted, value } } of rules) {
      const own = here.filter((rule) => rule.path === path);
      const rule = deleted ? undefined : parts.neverRunRuleOf(value);
      if (rule ? own.some(({ label }) => rule.label === undefined || label === rule.label) : !deleted || own.length === 0) continue;
      try {
        if (rule) policy.addNeverRunPattern(rule);
      } catch {
        continue;
      }
      for (const { id } of own) policy.removeNeverRunPattern(id);
      isChanged = true;
    }
    if (!isChanged) return false;
    sink.setSetting('permissions.neverRun', policy.listNeverRunPatterns());
    notifySettingChanged('permissions.neverRun', policy.listNeverRunPatterns());
    return true;
  };

  /** Whether something in the setting is different here now. What the group says nothing about stays. */
  const applyMembers = (setting: 'drivers.providers' | 'routing.tierModels', members: readonly PartOfGroup[]): boolean => {
    const before = sink.getSetting<Record<string, unknown> | null>(setting, null) ?? {};
    const now = { ...before };
    for (const { name, entry } of members) {
      const usable = entry.deleted || setting === 'routing.tierModels' ? [name, entry.value] as const : usableRoute(name, entry.value);
      if (!usable) continue;
      if (entry.deleted) delete now[name];
      else now[usable[0]] = usable[1];
    }
    if (JSON.stringify(now) === JSON.stringify(before)) return false;
    if (Object.keys(now).length > 0) sink.setSetting(setting, now);
    else sink.deleteSetting(setting);
    notifySettingChanged(setting, Object.keys(now).length > 0 ? now : undefined);
    return true;
  };

  /** Whether the list has other entries here now. */
  const applyUsageList = (parts: SharedParts, setting: typeof USAGE_LISTS[number], members: readonly PartOfGroup[]): boolean => {
    if (members.length === 0) return false;
    const before = sink.getSetting<unknown>(setting, []);
    const now = new Map(parts.partsOf(setting, before));
    for (const { entry: { path, deleted, value } } of members) {
      if (deleted) now.delete(path);
      else now.set(path, value);
    }
    const list = [...now.values()];
    if (JSON.stringify(list) === JSON.stringify(before)) return false;
    sink.setSetting(setting, list);
    notifySettingChanged(setting, list);
    return true;
  };

  /** Switches the features on and off that are different here. One that doesn't start here is tried again, and stays on elsewhere. */
  const applyFeatures = (features: readonly PartOfGroup[]): void => {
    const listed = getEnabledModules();
    const isOff = new Set<string>();
    for (const { name: moduleId, entry: { deleted, value } } of features) {
      if (moduleId === 'mod-cluster' || !optInMap.has(moduleId) || deleted || typeof value !== 'boolean') continue;
      if (value !== registry.has(moduleId)) {
        void reconcileReplicatedModuleToggle(moduleId, value).catch(() => {});
      } else if (!value) {
        failedBootModules.delete(moduleId);
        if (listed.includes(moduleId)) isOff.add(moduleId);
      }
    }
    if (isOff.size === 0) return;
    const left = listed.filter((moduleId) => !isOff.has(moduleId));
    sink.setSetting('modules.enabled', left);
    notifySettingChanged('modules.enabled', left);
    engine.tellSettings();
  };

  const reconcileReplicatedModuleToggle = async (modId: string, desiredEnabled: boolean): Promise<void> => {
    if (modId === 'mod-cluster') return;
    const entry = optInMap.get(modId);
    if (!entry) return;
    await withKeyedLock(moduleLifecycleLocks, modId, async () => {
      if (live.daemonStopped || daemonShutdownAbort.signal.aborted || sink.isClosed()) return;
      const now = inGroup();
      // The user may just have switched it themselves.
      if (now?.group.getConfigReplica().entries[now.parts.featurePath(modId)]?.value !== desiredEnabled) return;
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
    if (!cluster || isApplyingClusterState) return;
    if (live.daemonStopped || daemonShutdownAbort.signal.aborted || sink.isClosed()) return;
    const parts = live.optInRuntimes.cluster?.settingsInParts;
    const { inGroup: isInGroup, groupId } = cluster.group.getStatus();
    if (!isInGroup || !parts) {
      if (isInGroup) return;
      for (const key of [SHARED_WITH, CHANGED_WHILE_OFF]) if (sink.hasSetting(key)) sink.deleteSetting(key);
      ownChoices.clear();
      return;
    }
    ownChoices.look();
    // Before anything of the group takes its place.
    if (sink.getSetting<unknown>(SHARED_WITH, undefined) !== groupId) bringSettings(cluster);
    else shareChangedWhileOff();
    isApplyingClusterState = true;
    applied = { settings: cluster.group.getConfigReplica(), authority: cluster.group.getAuthorityDocument() };
    let needsPromptCacheWarmingRefresh = false;
    let needsTierModelsRefresh = false;
    let needsDecisionRefresh = false;
    let needsEmbeddingsRefresh = false;
    let hasNewLevel = false;
    let emitSettingsUpdated = false;
    const hasNoted = sink.hasSetting(CHANGED_WHILE_OFF);
    /** What the user has chosen for this machine, also when nobody can say yet whether they have. */
    const staysHere = (path: string): boolean => ownChoices.has(path) || (hasNoted && ownChoices.isUnclear(path));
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

      const inParts = Object.values(entries).flatMap((entry) => {
        const part = staysHere(entry.path) ? undefined : parts.partAt(entry.path);
        return part ? [{ ...part, entry }] : [];
      });
      const partsOf = (of: string): readonly PartOfGroup[] => inParts.filter(({ setting }) => setting === of);
      if (applyNeverRunRules(parts, partsOf('permissions.neverRun'))) emitSettingsUpdated = true;
      if (applyMembers('drivers.providers', partsOf('drivers.providers'))) emitSettingsUpdated = true;
      if (applyMembers('routing.tierModels', partsOf('routing.tierModels'))) {
        needsTierModelsRefresh = true;
        emitSettingsUpdated = true;
      }
      for (const setting of USAGE_LISTS) if (applyUsageList(parts, setting, partsOf(setting))) emitSettingsUpdated = true;

      for (const entry of Object.values(entries)) {
        if (
          entry.path === 'permissions.mode'
          || entry.path === 'autonomy.level'
          || parts.FORMER_WHOLES.has(entry.path)
          || parts.partAt(entry.path)
        ) {
          continue;
        }
        if (!live.optInRuntimes.cluster?.classifyConfigPath(entry.path).replicate) continue;
        // These are about the machines of the group and read there.
        if (entry.path.startsWith('machines.') || staysHere(entry.path)) continue;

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

        if (entry.path.startsWith('events.retention.')) {
          // Host-local event retention & archiveDir paths must never be overwritten via cluster sync.
          continue;
        }

        let changed = false;
        const name = parts.settingNamed(entry.path);
        if (entry.deleted) {
          if (sink.hasSetting(name)) {
            sink.deleteSetting(name);
            notifySettingChanged(name, undefined);
            changed = true;
          }
        } else {
          const current = sink.getSetting<unknown>(name, undefined);
          const value = valueInItsKind(name, entry.value);
          if (JSON.stringify(current) !== JSON.stringify(value)) {
            sink.setSetting(name, value);
            notifySettingChanged(name, value);
            changed = true;
          }
        }

        if (changed) {
          if (entry.path.startsWith('promptCache.warming.') || entry.path.startsWith('promptCache.')) {
            needsPromptCacheWarmingRefresh = true;
          }
          if (entry.path.startsWith('routing.')) {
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
      applyFeatures(partsOf('modules.enabled'));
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
    // What the group has never heard of, such as a feature that could not be shared before.
    bringOwn(cluster, (entry) => entry === undefined);
    bringParts(cluster, (entry) => entry === undefined);
  };

  return {
    attachClusterTransportBridge,
    detachClusterTransportBridge,
    syncClusterSetting: (key, value) => syncClusterSetting(key, value),
    unsetGone,
    syncClusterFeature: (moduleId, isOn) => syncClusterFeature(moduleId, isOn),
    syncClusterNeverRunRule: (pattern) => syncClusterNeverRunRule(pattern),
    syncClusterDevices,
    applyClusterStateToLocal,
  };
}
