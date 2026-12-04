/**
 * manager-mutations.ts — direct write admission, loosening checks, scalar/batch/
 * project/category persistence, and reset operations for ConfigManager.
 */

import { existsSync } from 'fs';
import { RefusalError, refusal as buildRefusal, type Refusal } from '@goodvibes/engine/errors';
import type { SettingAct } from '@goodvibes/engine/daemon-api/control-routes';
import { localOwnerActor, type Actor } from '@goodvibes/engine/daemon-api/http-policy';
import { managedLockRefusalText, readManagedLocks, type ManagedLockHeld } from '../runtime/settings/host-setting-policy-read.js';
import { admitEffects } from '../security/effect-authority.js';
import { ConfigError } from '../types/errors.js';
import type { ToolDecision } from '../types/tools.js';
import { ProcessLockBusyError } from '../utils/process-lock.js';
import { configKeyFacts } from './config-key-facts.js';
import { isDaemonOwnedConfigKey, listDaemonOwnedConfigPaths } from './config-ownership.js';
import { unboundCredentialDestinationRefusal } from './credential-destination-keys.js';
import type { HostSettings, HostSettingValue, HostSettingValues } from './host-settings.js';
import { DEFAULT_CONFIG_SNAPSHOT, cloneDefaultConfig } from './manager-bootstrap.js';
import { persistCategoryKeyRemoval, persistCategoryPatch, type CategoryIoDeps } from './manager-category-io.js';
import { recoverHostSettingsWriteFailure } from './manager-host-settings.js';
import type { ConfigRuntimeState } from './manager-runtime-state.js';
import {
  SCHEMA_BY_KEY,
  SET_TIER_LABEL,
  SET_TIER_ORDER,
  daemonOwnedRefusal,
  detachedConfigValue,
  ownerSettled,
  remoteDaemonUnreachableRefusal,
  resolveConfigPath,
  type AdmittedChange,
  type ConfigChange,
  type ConfigSetOptions,
  type DaemonConfigPatch,
  type DaemonWritePending,
  type DaemonWritePress,
  type DaemonWriteRefusal,
  type DaemonWriteRoute,
  type SetResult,
  type SetTier,
} from './manager-types.js';
import { resolveWithProfileFallback, type ConfigProfileFallbackReader } from './profile-fallback.js';
import { restrictProjectLayer } from './project-layer-restrictions.js';
import { CONFIG_SCHEMA, type ConfigKey, type ConfigValue, type GoodVibesConfig } from './schema.js';
import { isSecretBearingConfigKey } from './secret-bearing-config-keys.js';
import { deleteRawDotPath, writeRawDotPath } from './settings-io.js';
import { SHARED_CONFIG_KEYS, isSharedConfigKey, readDotPath } from './shared-config-tier.js';
import { admitSettingValue, credentialValueRefusal, stricterProjectValueRefusal } from './write-admission.js';

export interface MutationsHost {
  readonly readOnly: boolean;
  readonly configPath: string;
  readonly projectConfigPath: string | null;
  readonly sharedTierPath: string | null;
  readonly daemonTierPath: string | null;
  readonly daemonTierOwner: boolean;
  readonly lockFolders: readonly string[];
  readonly hostSettings: HostSettings;
  getConfig(): GoodVibesConfig;
  getRuntimeState(): ConfigRuntimeState;
  getIncarnation(): number;
  getProfileFallback(): ConfigProfileFallbackReader | null;
  requireWritable(): void;
  invalidateLifetimes(): void;
  refuseManaged(key: string): void;
  managedLockOf(key: string): ManagedLockHeld | null;
  hostWriteRefusal(key: string, value: unknown): { readonly reason: string; readonly next: readonly string[] } | null;
  outrankingProjectPath(): string | null;
  projectOverridesKey(key: string, includeRestricted?: boolean): boolean;
  hostSettingHasProjectValue(key: string): boolean;
  routedDaemonWrite(key: string, options: ConfigSetOptions): DaemonWriteRoute | null;
  mayWriteDaemonFile(options: ConfigSetOptions): boolean;
  refuseDaemonFileWrite(key: string, options: ConfigSetOptions): void;
  daemonIsRemote(): boolean;
  currentDaemonRoute(): DaemonWriteRoute | null;
  forwardDaemonWrites(
    route: DaemonWriteRoute,
    changes: readonly { readonly key: ConfigKey; readonly value: unknown }[],
    reset: boolean,
    press?: DaemonWritePress,
  ): Promise<readonly DaemonWriteRefusal[]>;
  markReportedRefusals(refusals: readonly DaemonWriteRefusal[]): readonly DaemonWriteRefusal[];
  withWriteAct<T>(act: SettingAct | undefined, write: () => T): T;
  updateSettingsFile(
    path: string,
    mutate: (raw: Record<string, unknown>) => boolean | void,
    read?: (path: string) => Record<string, unknown>,
  ): Record<string, unknown>;
  replaceSettingsFile(path: string, content: () => Record<string, unknown>): void;
  publishState(staged: ConfigRuntimeState, effective: GoodVibesConfig): void;
  refreshHostSettings(previous: HostSettingValues, emitHooks?: boolean): void;
  resetHostSetting(key: ConfigKey, value: HostSettingValue): void;
  notifyPersistedChange(key: ConfigKey, previous: unknown): void;
  load(): void;
  get<K extends ConfigKey>(key: K): ConfigValue<K>;
  set<K extends ConfigKey>(key: K, value: ConfigValue<K>, options?: ConfigSetOptions): void;
  setProjectValue<K extends ConfigKey>(key: K, value: ConfigValue<K>, options?: ConfigSetOptions): void;
  setMany(changes: readonly ConfigChange[], by: Actor, options?: ConfigSetOptions): SetResult;
  reset(key?: ConfigKey, options?: ConfigSetOptions): void;
}

export function validateDynamicSetting(host: MutationsHost, key: ConfigKey, value: unknown, options: ConfigSetOptions = {}): void {
  host.requireWritable();
  validateSetValue(host, key, value, options);
}

/**
 * The one admission of a value (write-admission.ts): its type, schema,
 * credential form, and the rules across settings read against `config` with
 * the value in place. A value is checked against what the loader insists on,
 * so a write cannot be reported as saved and then skipped at the next start.
 * The refusal never echoes the value.
 */
function validateSetValue(host: MutationsHost, key: ConfigKey, value: unknown, options: ConfigSetOptions): unknown {
  const config = host.getConfig();
  const schema = host.hostSettings.schema(key) ?? SCHEMA_BY_KEY.get(key);
  const admission = admitSettingValue(key, schema, value, { config });
  if (!admission.ok) {
    throw new ConfigError(credentialValueRefusal(key, value) ? admission.reason : `Invalid value for ${key} (${admission.reason})`);
  }
  const hostRefusal = host.hostWriteRefusal(key, admission.value);
  if (hostRefusal) throw new ConfigError(`${key} was not changed: ${hostRefusal.reason} ${hostRefusal.next.join(' ')}`);
  if (!options.bypassManagedLock) host.refuseManaged(key);
  resolveConfigPath(config, key);
  return admission.value;
}

/** Refuses a write to this surface's own file that the project file's stricter value would undo at the next start. */
function refuseHeldByProject(host: MutationsHost, key: string, value: unknown): void {
  const projectPath = host.outrankingProjectPath();
  const held = projectPath ? stricterProjectValueRefusal(key, value, host.getConfig(), projectPath) : null;
  if (held) throw new ConfigError(`Setting ${key} is ${held}.`);
}

/**
 * What changing `key` to `value` would loosen (a security, permission,
 * judgment or payment setting), in words, or null when it would not. Weighed
 * against the value features act on: an unset setting the owner profile
 * fills (the zone, the currency) is loosened from that value. With
 * `toDefault`, the change is a reset to the key's shipped default and
 * `value` is not read.
 */
export function describeLooseningForHost(
  host: Pick<MutationsHost, 'getConfig' | 'getProfileFallback'>,
  key: string,
  value: unknown,
  options: { readonly toDefault?: boolean } = {},
): string | null {
  const facts = configKeyFacts(key);
  if (!facts.loosens) return null;
  const next = options.toDefault === true ? SCHEMA_BY_KEY.get(key)?.default : value;
  const current = resolveWithProfileFallback(key, readDotPath(host.getConfig(), key).value, host.getProfileFallback());
  return facts.loosens(current, next) ? (facts.loosening ?? 'loosen security') : null;
}

/**
 * Refuses (CREDENTIAL_DESTINATION_UNBOUND) an update that moves where a
 * configured credential is sent without stating that credential in the
 * same update (credential-destination-keys.ts). `changes` holds each key
 * with the value it will have afterwards.
 */
export function refuseUnboundDestination(
  host: Pick<MutationsHost, 'getConfig'>,
  changes: readonly { readonly key: string; readonly value: unknown }[],
): void {
  const config = host.getConfig();
  const refused = unboundCredentialDestinationRefusal(changes, key => readDotPath(config, key).value);
  if (refused) throw new RefusalError(refused, { category: 'config', source: 'config' });
}

/** Why reset of `key` would be refused for moving a credential's destination, or null: for a caller that asks before it acts. */
export function resetRefusalForHost(host: Pick<MutationsHost, 'getConfig'>, key: string): Refusal | null {
  const config = host.getConfig();
  return unboundCredentialDestinationRefusal(
    [{ key, value: readDotPath(DEFAULT_CONFIG_SNAPSHOT, key).value }],
    current => readDotPath(config, current).value,
  );
}

/**
 * Why `actor` may not change `key` to `value` because the change loosens a
 * security, permission, judgment or payment setting, or null when it does
 * not loosen one or the actor may (`settings.loosen`, the effect table). A
 * model acting for someone (`agentFor`) also needs the gate's decision on
 * its call to be the owner's, their rule's or the mode's. The one check every
 * settings write path asks, the routed write to the daemon included.
 */
export function loosenRefusalForHost(
  host: Pick<MutationsHost, 'getConfig' | 'getProfileFallback'>,
  key: string,
  value: unknown,
  actor: Actor,
  decision?: ToolDecision | undefined,
): { readonly code: string; readonly reason: string; readonly next: readonly string[]; readonly status: number } | null {
  const loosening = describeLooseningForHost(host, key, value);
  if (loosening === null) return null;
  const admission = admitEffects(actor, ['settings.loosen']);
  if (admission.kind === 'allowed' && (actor.agentFor === undefined || ownerSettled(decision))) return null;
  return admission.kind === 'ask-owner'
    ? {
      code: 'OWNER_APPROVAL_REQUIRED',
      reason: `Changing ${key} would ${loosening}, which is the owner's to decide; nothing was changed.`,
      next: ['Send the change through the daemon\'s config.set or config.setMany, which puts it to the owner as an approval.'],
      status: 403,
    }
    : {
      code: 'OWNER_ONLY',
      reason: `Changing ${key} would ${loosening}, which only the owner decides.`,
      next: ['Ask the owner to make this change, or to approve it when asked.'],
      status: 403,
    };
}

/** Set a config value by dot-path key and auto-save to disk. */
export function setSetting<K extends ConfigKey>(host: MutationsHost, key: K, value: ConfigValue<K>, options: ConfigSetOptions = {}): void {
  host.requireWritable();
  refuseUnboundDestination(host, [{ key, value }]);
  host.invalidateLifetimes();
  if (host.hostSettings.has(key) && host.hostSettingHasProjectValue(key)) {
    (host.setProjectValue as (k: ConfigKey, v: unknown, o: ConfigSetOptions) => void)(key, value, options);
    return;
  }
  // A project file that holds the key outranks the global file at every load,
  // so the value is written where it will actually win.
  if (host.projectOverridesKey(key)) {
    (host.setProjectValue as (k: ConfigKey, v: unknown, o: ConfigSetOptions) => void)(key, value, options);
    return;
  }
  value = validateSetValue(host, key, value, options) as ConfigValue<K>;
  const route = host.routedDaemonWrite(key, options);
  if (route) {
    void host.forwardDaemonWrites(route, [{ key, value }], false, options.press);
    return;
  }
  host.refuseDaemonFileWrite(key, options);
  const useDaemonTier = host.daemonTierPath !== null && isDaemonOwnedConfigKey(key);
  refuseHeldByProject(host, key, value);

  if (key === 'permissions.mode' && host.get('behavior.autoApprove')) {
    host.set('behavior.autoApprove', false, options);
  }

  const config = host.getConfig();
  const previousValue = readDotPath(config, key).value;
  const previousHost = host.hostSettings.has(key) ? host.hostSettings.snapshot(config) : null;
  const staged = host.getRuntimeState().fork();
  const { parent, field } = resolveConfigPath(staged.nonRuntime, key);
  parent[field] = structuredClone(value);
  const useSharedTier = !useDaemonTier && host.sharedTierPath !== null && isSharedConfigKey(key);
  staged.retire(key);
  staged.mark(key, useDaemonTier ? 'daemon' : useSharedTier ? 'shared' : 'global');
  const effective = staged.compose();
  try {
    const target = useDaemonTier ? host.daemonTierPath! : useSharedTier ? host.sharedTierPath! : host.configPath;
    host.updateSettingsFile(target, raw => { writeRawDotPath(raw, key, structuredClone(parent[field])); });
  } catch (error) {
    if (previousHost) recoverHostSettingsWriteFailure(error, () => host.refreshHostSettings(previousHost, true));
    throw error;
  }
  host.publishState(staged, effective);
  if (previousHost) host.refreshHostSettings(previousHost, true);
  else host.notifyPersistedChange(key, previousValue);
}

/**
 * Update daemon-owned, non-credential settings in the daemon's one settings
 * file, through `setMany`: one admission, one write, one revision.
 * Throws a ConfigError naming the setting and the reason; never echoes a value.
 */
export function setDaemonValuesForHost(host: MutationsHost, patch: DaemonConfigPatch, by: Actor = localOwnerActor()): void {
  host.requireWritable();
  if (!host.daemonTierPath) throw new ConfigError('A daemon settings file is required for this update.');
  const changes: ConfigChange[] = [];
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    const facts = configKeyFacts(key);
    if (!facts.inSchema || facts.owner !== 'daemon' || facts.secret || facts.cardMaterial) {
      throw new ConfigError('The update contains an unsupported daemon setting.');
    }
    changes.push({ key: key as ConfigKey, value });
  }
  const result = host.setMany(changes, by);
  if (!result.ok) throw new ConfigError(result.refusal.reason);
}

/** Set several settings as one update (see ConfigManager.setMany). */
export function setManySettings(host: MutationsHost, changes: readonly ConfigChange[], by: Actor, options: ConfigSetOptions = {}): SetResult {
  return host.withWriteAct(options.press?.act, () => executeSetMany(host, changes, by, options));
}

function executeSetMany(host: MutationsHost, changes: readonly ConfigChange[], by: Actor, options: ConfigSetOptions): SetResult {
  const refuse = (init: { code: string; reason: string; next: readonly string[]; retryable?: boolean; status?: number },
    saved: readonly ConfigKey[] = []): SetResult => ({
    ok: false, saved,
    refusal: buildRefusal({ ...init, state: saved.length > 0 ? `saved ${saved.join(', ')}; the rest was not saved` : 'nothing was saved' }),
  });
  if (host.readOnly) {
    return refuse({ code: 'CONFIG_READ_ONLY', reason: 'Settings are read-only in this process.', next: ['Change the setting from a terminal app or the daemon, which own their settings files.'], status: 409 });
  }
  if (changes.length === 0) return { ok: true, revision: host.getIncarnation(), saved: [] };
  const keys = new Set<string>();
  for (const change of changes) {
    if (keys.has(change.key)) {
      return refuse({ code: 'CONFIG_INVALID', reason: `${change.key} appears more than once in one update.`, next: ['Send each setting once.'], status: 400 });
    }
    keys.add(change.key);
  }
  // Choosing a mode retires the legacy auto-approve override in the same write.
  const batch: readonly ConfigChange[] = keys.has('permissions.mode') && !keys.has('behavior.autoApprove') && host.get('behavior.autoApprove')
    ? [{ key: 'behavior.autoApprove', value: false }, ...changes] : changes;
  const config = host.getConfig();
  const unbound = unboundCredentialDestinationRefusal(batch, key => readDotPath(config, key).value);
  if (unbound) return { ok: false, saved: [], refusal: unbound };

  const invalid = (key: string, detail: string): SetResult =>
    refuse({ code: 'CONFIG_INVALID', reason: `Invalid value for ${key} (${detail}).`, next: [`Check ${key} against the settings list and send a valid value.`], status: 400 });
  const admitted: AdmittedChange[] = [];
  const projected = structuredClone(config) as unknown as Record<string, unknown>;
  for (const change of batch) {
    const key = change.key;
    const facts = configKeyFacts(key);
    if (facts.cardMaterial) {
      const card = credentialValueRefusal(key, change.value)!;
      return refuse({ code: card.code, reason: card.reason, next: [card.next], status: 400 });
    }
    const schema = host.hostSettings.schema(key) ?? SCHEMA_BY_KEY.get(key);
    // The one admission (write-admission.ts), per key here; a schema key's
    // rules across settings run below against the whole update.
    const admission = admitSettingValue(key, schema, change.value, schema ? {} : { config });
    if (!admission.ok) {
      const credential = credentialValueRefusal(key, change.value);
      if (credential) return refuse({ code: credential.code, reason: credential.reason, next: [credential.next], status: 400 });
      return invalid(key, admission.reason);
    }
    const value = admission.value;
    const hostRefusal = host.hostWriteRefusal(key, value);
    if (hostRefusal) return refuse({ code: 'CONFIG_HOST_REFUSED', reason: `${key} was not changed: ${hostRefusal.reason}`, next: hostRefusal.next, status: 409 });
    if (!options.bypassManagedLock) {
      const lock = host.managedLockOf(key);
      if (lock) {
        return refuse({ code: 'CONFIG_MANAGED', reason: managedLockRefusalText(lock, isSecretBearingConfigKey(key)), next: [`Ask the owner: only the owner removes the lock ${lock.source} set.`], status: 403 });
      }
    }
    try { resolveConfigPath(config, key); }
    catch { return invalid(key, 'no such setting; check the spelling against the settings list'); }
    // Weighed against the value features act on: an unset setting the owner
    // profile fills (the zone, the currency) is loosened from that value.
    const loosening = loosenRefusalForHost(host, key, value, by, options.decision);
    if (loosening) return refuse(loosening);
    writeRawDotPath(projected, key, structuredClone(value));
    admitted.push({ key, value, tier: 'global' });
  }

  // Checks across settings see the whole update, so a set of values that is
  // valid together is not refused one key at a time.
  for (const change of admitted) {
    const { key, value } = change;
    const schema = host.hostSettings.schema(key) ?? SCHEMA_BY_KEY.get(key);
    const across = schema ? admitSettingValue(key, schema, value, { config: projected }) : null;
    if (across && !across.ok) return invalid(key, across.reason);
    try {
      if (host.hostSettings.has(key) && host.hostSettingHasProjectValue(key)) change.tier = 'project';
      else if (host.daemonTierPath !== null && isDaemonOwnedConfigKey(key)) change.tier = 'daemon';
      else if (host.sharedTierPath !== null && isSharedConfigKey(key)) change.tier = 'shared';
      else if (host.projectOverridesKey(key)) change.tier = 'project';
      else refuseHeldByProject(host, key, value);
    } catch (error) {
      return refuse({
        code: 'CONFIG_HELD',
        reason: error instanceof Error ? error.message : `${key} cannot be written now.`,
        next: ['Remove the key from the project settings file, then set it again.'],
        status: 409,
      });
    }
  }

  // While the daemon is reachable it is the one writer of its settings: its
  // changes go through it. With none running, a person's write lands in its
  // file for it to read at start; an agent's waits for the daemon.
  const daemonChange = admitted.find(change => change.tier === 'daemon');
  const route = daemonChange ? host.routedDaemonWrite(daemonChange.key, options) : null;
  // A person's write lands in the daemon's file when none runs; a model's or the program's waits for the daemon.
  const byPerson = by.agentFor === undefined && by.class !== 'system';
  const fileWritable = host.daemonTierOwner
    || (!host.daemonIsRemote() && (options.daemonNotRunning === true || (byPerson && host.mayWriteDaemonFile(options))));
  if (daemonChange && !route && !fileWritable) {
    const remote = host.daemonIsRemote() ? host.currentDaemonRoute() : null;
    return refuse({
      code: 'CONFIG_DAEMON_OWNED',
      reason: remote ? remoteDaemonUnreachableRefusal(daemonChange.key, remote).message : daemonOwnedRefusal(daemonChange.key).message,
      next: remote ? ['try again once the connected daemon answers'] : [`goodvibes-daemon config set ${daemonChange.key} <value>`],
      status: 409,
    });
  }
  host.invalidateLifetimes();
  const forwarded: ConfigKey[] = [];
  let pending: DaemonWritePending | undefined;
  if (route) {
    // One request for every daemon key of this update, admitted whole by the daemon.
    const daemonChanges = admitted.filter(entry => entry.tier === 'daemon').map(({ key, value }) => ({ key, value }));
    forwarded.push(...daemonChanges.map(change => change.key));
    const answer = host.forwardDaemonWrites(route, daemonChanges, false, options.press);
    pending = { keys: [...forwarded], settle: async () => host.markReportedRefusals(await answer) };
    admitted.splice(0, admitted.length, ...admitted.filter(entry => entry.tier !== 'daemon'));
  }
  const withPending = (result: SetResult): SetResult => pending ? { ...result, pending } : result;

  const liveConfig = host.getConfig();
  const previousHost = admitted.some(change => host.hostSettings.has(change.key)) ? host.hostSettings.snapshot(liveConfig) : null;
  const previous = new Map(admitted.map(change => [change.key, readDotPath(liveConfig, change.key).value] as const));
  const written: AdmittedChange[] = [];
  let failedTier: SetTier | undefined, busy = false;
  for (const tier of SET_TIER_ORDER) {
    const group = admitted.filter(change => change.tier === tier);
    if (group.length === 0) continue;
    try { writeTierSettingsFile(host, tier, group); }
    catch (error) { failedTier = tier; busy = error instanceof ProcessLockBusyError; break; }
    written.push(...group);
  }

  if (written.length > 0) {
    const staged = host.getRuntimeState().fork();
    for (const change of written) {
      writeRawDotPath(staged.nonRuntime as unknown as Record<string, unknown>, change.key, structuredClone(change.value));
      staged.retire(change.key);
      staged.mark(change.key, change.tier);
    }
    host.publishState(staged, staged.compose());
  }
  const saved = [...forwarded, ...written.map(change => change.key)];
  let hostRefreshFailed = false;
  if (previousHost) {
    try { host.refreshHostSettings(previousHost, true); }
    catch { hostRefreshFailed = true; }
  }
  for (const change of written) {
    if (!host.hostSettings.has(change.key)) host.notifyPersistedChange(change.key, previous.get(change.key));
  }
  if (failedTier !== undefined) {
    const unsaved = admitted.filter(change => !written.includes(change)).map(change => change.key);
    if (busy) {
      return withPending(refuse({
        code: 'CONFIG_BUSY',
        reason: `Another process is saving the ${SET_TIER_LABEL[failedTier]} settings file right now; ${unsaved.join(', ')} ${unsaved.length === 1 ? 'was' : 'were'} not applied.`,
        next: ['Send the unsaved settings again in a moment.'],
        retryable: true,
        status: 409,
      }, saved));
    }
    return withPending(refuse({
      code: 'CONFIG_WRITE_FAILED',
      reason: `Could not save the ${SET_TIER_LABEL[failedTier]} settings file; ${unsaved.join(', ')} ${unsaved.length === 1 ? 'was' : 'were'} not applied.`,
      next: ['Check that the settings directory is writable, then send the unsaved settings again.'],
      status: 500,
    }, saved));
  }
  if (hostRefreshFailed) {
    return withPending(refuse({
      code: 'CONFIG_HOST_READ_FAILED',
      reason: 'The settings were saved, but this surface could not read its own settings back; its registered settings use their restrictive defaults.',
      next: ['Check the settings file named in the startup notice, then reload settings.'],
      status: 500,
    }, saved));
  }
  return withPending({ ok: true, revision: host.getIncarnation(), saved });
}

/** Write one settings file with every change of one update that lands in it. */
function writeTierSettingsFile(host: MutationsHost, tier: SetTier, changes: readonly AdmittedChange[]): void {
  const path = tier === 'daemon' ? host.daemonTierPath! : tier === 'shared' ? host.sharedTierPath!
    : tier === 'project' ? host.projectConfigPath! : host.configPath;
  host.updateSettingsFile(path, raw => { for (const change of changes) writeRawDotPath(raw, change.key, structuredClone(change.value)); });
}

/**
 * Set a single key and persist it to the PROJECT settings overlay (merged
 * into the raw on-disk shape, keeping only explicit keys), leaving the global
 * file untouched, so an approval like fetch.allowLocalhost scopes to this
 * project and survives restarts. Falls back to set() with no project path.
 */
export function setProjectSetting<K extends ConfigKey>(host: MutationsHost, key: K, value: ConfigValue<K>, options: ConfigSetOptions = {}): void {
  host.requireWritable();
  refuseUnboundDestination(host, [{ key, value }]);
  host.invalidateLifetimes();
  if (!host.projectConfigPath) {
    (host.set as (k: ConfigKey, v: unknown, o: ConfigSetOptions) => void)(key, value, options);
    return;
  }
  value = validateSetValue(host, key, value, options) as ConfigValue<K>;
  // One admission for write and reload: a value the project layer would skip when the file
  // is read again is refused here, before anything is written.
  if (host.projectConfigPath !== host.configPath) {
    const layer: Record<string, unknown> = {};
    writeRawDotPath(layer, key, structuredClone(value));
    const admitted = restrictProjectLayer(layer, host.getConfig(), host.projectConfigPath, host.hostSettings);
    const refused = admitted.notices[0];
    if (refused) throw new Error(`${key} was not saved to the project settings file: ${refused.reason}. ${refused.remedy}.`);
  }
  if (key === 'permissions.mode' && host.get('behavior.autoApprove')) {
    host.setProjectValue('behavior.autoApprove', false, options);
  }
  const config = host.getConfig();
  const previousValue = readDotPath(config, key).value;
  const previousHost = host.hostSettings.has(key) ? host.hostSettings.snapshot(config) : null;
  const staged = host.getRuntimeState().fork();
  const { parent, field } = resolveConfigPath(staged.nonRuntime, key);
  parent[field] = structuredClone(value);
  staged.retire(key);
  staged.mark(key, 'project');
  const effective = staged.compose();
  // Raw-file preparation is inside the same refusal boundary as the write.
  try {
    host.updateSettingsFile(host.projectConfigPath, raw => { writeRawDotPath(raw, key, structuredClone(parent[field])); });
  } catch (error) {
    if (previousHost) recoverHostSettingsWriteFailure(error, () => host.refreshHostSettings(previousHost, true));
    throw error;
  }
  host.publishState(staged, effective);
  if (previousHost) host.refreshHostSettings(previousHost, true);
  else host.notifyPersistedChange(key, previousValue);
}

/**
 * Merge a partial patch into a config category and auto-save, the correct
 * way to update array/object fields that cannot be expressed as a scalar
 * dot-path key (e.g. notifications.webhookUrls). Shallow-merged.
 */
export function mergeCategorySettings<C extends keyof GoodVibesConfig>(
  host: MutationsHost,
  category: C,
  patch: Partial<GoodVibesConfig[C]>,
): void {
  host.requireWritable();
  host.invalidateLifetimes();
  if (Object.keys(patch).some((key) => host.hostSettings.has(`${String(category)}.${key}`))) {
    throw new ConfigError('Registered host settings require the guarded scalar set API.');
  }
  const ownedPatch = structuredClone(patch) as Record<string, unknown>;
  // Every field is admitted before any is written: the same lock and schema
  // checks as set(), so this path cannot change what set() would refuse.
  const previous = new Map<string, unknown>();
  // A credential or card field nested anywhere in the patch is refused like a
  // scalar write of it: one facts lookup per leaf.
  const refuseCredentialLeaves = (path: string, value: unknown): void => {
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      for (const [field, child] of Object.entries(value)) refuseCredentialLeaves(`${path}.${field}`, child);
      return;
    }
    const credential = credentialValueRefusal(path, value);
    if (credential) throw new ConfigError(`${credential.reason} ${credential.next}`);
  };
  const config = host.getConfig();
  // The rules across settings read the config with the whole patch in place.
  const projected = structuredClone(config) as unknown as Record<string, unknown>;
  for (const [field, value] of Object.entries(ownedPatch)) {
    if (value !== undefined) writeRawDotPath(projected, `${String(category)}.${field}`, structuredClone(value));
  }
  for (const [field, value] of Object.entries(ownedPatch)) {
    if (value === undefined) continue;
    const path = `${String(category)}.${field}`;
    refuseCredentialLeaves(path, value);
    // A category patch cannot be sent to the daemon key by key, so a daemon-owned
    // field is written here only where this process may write the daemon's file.
    host.refuseDaemonFileWrite(path, {});
    const schema = SCHEMA_BY_KEY.get(path);
    if (schema) {
      const admission = admitSettingValue(path, schema, value, { config: projected });
      if (!admission.ok) throw new ConfigError(`Invalid value for ${path} (${admission.reason})`);
    }
    host.refuseManaged(path);
    previous.set(path, readDotPath(config, path).value);
  }
  const staged = host.getRuntimeState().fork();
  const current = staged.nonRuntime[category] as Record<string, unknown>;
  for (const [field, value] of Object.entries(ownedPatch)) {
    if (value === undefined) continue;
    const path = `${String(category)}.${field}`;
    current[field] = value;
    staged.retire(path);
    staged.mark(path, host.daemonTierPath && isDaemonOwnedConfigKey(path) ? 'daemon' : 'global');
  }
  const effective = staged.compose();
  persistCategoryPatch(String(category), ownedPatch, current, categoryIoDeps(host, staged));
  host.publishState(staged, effective);
  for (const [path, before] of previous) host.notifyPersistedChange(path as ConfigKey, before);
}

/**
 * Remove a key from an object-shaped category and auto-save. mergeCategory
 * can only set keys, so clearing an override (e.g. a feature-flag entry back
 * to its default) requires this explicit removal.
 */
export function removeCategoryKeySetting<C extends keyof GoodVibesConfig>(
  host: MutationsHost,
  category: C,
  key: string,
): void {
  host.requireWritable();
  host.invalidateLifetimes();
  const hostKey = `${String(category)}.${key}`;
  if (host.hostSettings.has(hostKey)) { host.reset(hostKey as ConfigKey); return; }
  const staged = host.getRuntimeState().fork();
  const current = staged.nonRuntime[category] as Record<string, unknown>;
  if (!(key in current) && ![...staged.overrides.keys()].some(entry => entry === hostKey || entry.startsWith(`${hostKey}.`))) return;
  host.refuseManaged(hostKey);
  host.refuseDaemonFileWrite(hostKey, {});
  const previousValue = readDotPath(host.getConfig(), hostKey).value;
  delete current[key];
  staged.retire(hostKey);
  staged.mark(hostKey);
  const effective = staged.compose();
  persistCategoryKeyRemoval(String(category), key, categoryIoDeps(host, staged));
  host.publishState(staged, effective);
  host.notifyPersistedChange(hostKey as ConfigKey, previousValue);
}

function categoryIoDeps(host: MutationsHost, staged: ConfigRuntimeState): CategoryIoDeps {
  return {
    configPath: host.configPath,
    daemonTierPath: host.daemonTierPath,
    update: (path, mutate) => host.updateSettingsFile(path, mutate),
    markDaemonKey: (key, present) => { staged.mark(key, present ? 'daemon' : undefined); },
  };
}

function resetDynamicToolPermission(host: MutationsHost, key: ConfigKey): void {
  host.invalidateLifetimes();
  host.updateSettingsFile(host.configPath, raw => { deleteRawDotPath(raw, key); });
  if (host.projectOverridesKey(key, true)) host.updateSettingsFile(host.projectConfigPath!, raw => deleteRawDotPath(raw, key));
  host.load();
}

/** Remove explicit preferences; full reset retains this frontend's defaults. Cross-tier disk writes are not transactional. */
export function resetSettings(host: MutationsHost, key?: ConfigKey, options: ConfigSetOptions = {}): void {
  host.withWriteAct(options.press?.act, () => executeReset(host, key, options));
}

function executeReset(host: MutationsHost, key: ConfigKey | undefined, options: ConfigSetOptions): void {
  host.requireWritable();
  // Resetting a destination moves it to the default destination: the same change as setting it there.
  if (key !== undefined) refuseUnboundDestination(host, [{ key, value: readDotPath(DEFAULT_CONFIG_SNAPSHOT, key).value }]);
  const route = key !== undefined ? host.routedDaemonWrite(key, options) : null;
  if (key !== undefined && route) {
    host.refuseManaged(key);
    host.invalidateLifetimes();
    void host.forwardDaemonWrites(route, [{ key, value: structuredClone(readDotPath(DEFAULT_CONFIG_SNAPSHOT, key).value) }], true, options.press);
    return;
  }
  // A managed-policy lock refuses a reset the same way it refuses a write.
  if (key !== undefined) {
    host.refuseManaged(key);
    host.refuseDaemonFileWrite(key, options);
  } else {
    // A full reset would put every locked setting back to its default: refused while any setting is locked.
    const locks = [...readManagedLocks(host.lockFolders).values()];
    if (locks.length > 0) {
      throw new ConfigError(`Settings were not reset: ${locks.map(lock => managedLockRefusalText(lock, isSecretBearingConfigKey(lock.key))).join(' ')}`);
    }
  }
  // A per-tool permission has no schema row (tools register at runtime) but is still written by set() and can be
  // held by the project file, whose refusal tells the user to reset it.
  if (key !== undefined && key.startsWith('permissions.tools.') && !CONFIG_SCHEMA.some(setting => setting.key === key)) {
    resetDynamicToolPermission(host, key);
    return;
  }
  // A full reset from another process resets this surface's settings and
  // leaves the daemon's file alone: only the daemon resets all of its settings.
  const clearsDaemonTier = host.daemonTierPath !== null && (host.daemonTierOwner || key !== undefined);
  host.invalidateLifetimes();
  for (const definition of host.hostSettings.definitions) {
    if (key !== undefined && key !== definition.key) continue;
    host.resetHostSetting(definition.key as ConfigKey, definition.default);
    if (key !== undefined) return;
  }
  const config = host.getConfig();
  const runtimeState = host.getRuntimeState();
  const previousValues = CONFIG_SCHEMA.filter(setting => !host.hostSettings.has(setting.key) && (key === undefined || setting.key === key))
    .map(setting => ({ key: setting.key, value: detachedConfigValue(readDotPath(config, setting.key).value) }));
  const staged = runtimeState.fork();
  staged.retire(key);
  if (key === undefined) {
    staged.nonRuntime = cloneDefaultConfig();
    host.hostSettings.apply(staged.nonRuntime, host.hostSettings.defaults());
    staged.sources.clear();
    staged.globalLayer = {};
    for (const hostKey of host.hostSettings.keys()) {
      if (runtimeState.sources.get(hostKey) === 'project') staged.sources.set(hostKey, 'project');
    }
  } else {
    const schema = CONFIG_SCHEMA.find(setting => setting.key === key);
    if (!schema) throw new ConfigError(`Unknown config key: ${key}`);
    const path = resolveConfigPath(staged.nonRuntime, key);
    path.parent[path.field] = structuredClone(readDotPath(DEFAULT_CONFIG_SNAPSHOT, key).value);
    staged.mark(key);
  }
  const effective = staged.compose();
  try {
    if (key === undefined) host.replaceSettingsFile(host.configPath, () => ({}));
    else {
      host.updateSettingsFile(host.configPath, raw => { deleteRawDotPath(raw, key); });
      // A project value would put the key straight back at the next load.
      if (host.projectOverridesKey(key, true)) host.updateSettingsFile(host.projectConfigPath!, raw => deleteRawDotPath(raw, key));
    }
    const daemonKeys: readonly string[] = key === undefined ? listDaemonOwnedConfigPaths() : isDaemonOwnedConfigKey(key) ? [key] : [];
    if (host.daemonTierPath && clearsDaemonTier && daemonKeys.length > 0) {
      host.updateSettingsFile(host.daemonTierPath, raw => daemonKeys.map(entry => deleteRawDotPath(raw, entry)).some(Boolean));
    }
    if (host.sharedTierPath) {
      const resetKeys: readonly string[] = key === undefined ? SHARED_CONFIG_KEYS : (isSharedConfigKey(key) ? [key] : []);
      if (resetKeys.length > 0) host.updateSettingsFile(host.sharedTierPath, raw => resetKeys.map(entry => deleteRawDotPath(raw, entry)).some(Boolean));
    }
  } catch (error) {
    // Earlier tier files may already have been updated before a later write failed:
    // reload from disk so in-memory state matches what actually persisted.
    try { host.load(); } catch { /* preserve error from the failing write */ }
    throw error;
  }
  // Earlier files can have been replaced if a later write throws. Preserve
  // the complete live state; the next accepted load reconciles those bytes.
  host.publishState(staged, effective);
  for (const previous of previousValues) host.notifyPersistedChange(previous.key, previous.value);
  // A full reset leaves the project file (and, from another process, the
  // daemon's file) alone, and their values win at every load: show them now.
  const keptFile = (host.projectConfigPath && host.projectConfigPath !== host.configPath && existsSync(host.projectConfigPath))
    || (host.daemonTierPath !== null && !clearsDaemonTier);
  if (key === undefined && keptFile) {
    try { host.load(); } catch { /* the reset is written; an unreadable file is reported by the next load */ }
  }
}
