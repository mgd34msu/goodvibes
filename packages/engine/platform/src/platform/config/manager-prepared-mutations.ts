/**
 * manager-prepared-mutations.ts — same-owner prepared settings mutation
 * lifecycle (prepare, inspect, assert, target protection, begin, transition,
 * finish, and completion verification) for ConfigManager.
 */

import { ConfigError } from '../types/errors.js';
import { isDaemonOwnedConfigKey, type DaemonOwnedConfigPath } from './config-ownership.js';
import type { HostManagedSettingLocks, HostSetting, HostSettings, HostSettingValues } from './host-settings.js';
import { DEFAULT_CONFIG_SNAPSHOT } from './manager-bootstrap.js';
import { readHostSettingsFile } from './manager-host-settings.js';
import type { ConfigRuntimeState } from './manager-runtime-state.js';
import {
  SCHEMA_BY_KEY,
  preparedReceiptWrites,
  resolveConfigPath,
  type PreparedConfigMutationCommit,
  type PreparedSettingWrite,
} from './manager-types.js';
import {
  PreparedMutationRefusal,
  freezePreparedData,
  normalizePreparedValue,
  preparedMutationLifecycle,
  preparedSchemaSignature,
  type PreparedConfigMutation,
  type PreparedConfigMutationDestination,
  type PreparedConfigMutationFacts,
  type PreparedConfigMutationReceipt,
  type PreparedConfigMutationRequest,
  type PreparedConfigMutationTransition,
  type PreparedConfigMutationTransitionFacts,
  type PreparedMutationRecord,
} from './prepared-mutation.js';
import { PreparedSettingsTarget, settingsFileIdentity } from './prepared-target.js';
import { CONFIG_SCHEMA, type ConfigKey, type ConfigSetting, type ConfigValue, type GoodVibesConfig } from './schema.js';
import { deleteRawDotPath, writeRawDotPath } from './settings-io.js';
import { isSharedConfigKey, readDotPath } from './shared-config-tier.js';
import type { SettingAdmissionContext } from './write-admission.js';

export interface PreparedMutationHost {
  readonly configPath: string;
  readonly projectConfigPath: string | null;
  readonly sharedTierPath: string | null;
  readonly daemonTierPath: string | null;
  readonly hostSettings: HostSettings;
  readonly sharedKeysPresent: Set<ConfigKey>;
  readonly daemonKeysPresent: Set<DaemonOwnedConfigPath>;
  getConfig(): GoodVibesConfig;
  getRuntimeState(): ConfigRuntimeState;
  getIncarnation(): number;
  get<K extends ConfigKey>(key: K): ConfigValue<K>;
  getHostSettingsSchema(): readonly HostSetting[];
  requireWritable(): void;
  invalidateLifetimes(): void;
  readHostManagedSettingLocks(): HostManagedSettingLocks;
  hostWriteRefusal(key: string, value: unknown): { readonly reason: string; readonly next: readonly string[] } | null;
  refuseUnboundDestination(changes: readonly { readonly key: string; readonly value: unknown }[]): void;
  outrankingProjectPath(): string | null;
  projectOverridesKey(key: string, includeRestricted?: boolean): boolean;
  hostSettingHasProjectValue(key: string): boolean;
  hostLayerOf(path: string): 'global' | 'project';
  updateSettingsFile(
    path: string,
    mutate: (raw: Record<string, unknown>) => boolean | void,
    read?: (path: string) => Record<string, unknown>,
  ): Record<string, unknown>;
  updateHostSources(staged: ConfigRuntimeState, stores: ReadonlyMap<string, Record<string, unknown>>): Set<string>;
  publishState(staged: ConfigRuntimeState, effective: GoodVibesConfig): void;
  applyHostValues(values: HostSettingValues, previous: HostSettingValues, emitHooks?: boolean, defaultOrigins?: ReadonlySet<string>): void;
  refreshHostSettings(previous: HostSettingValues, emitHooks?: boolean): void;
  notifyPersistedChange(key: ConfigKey, previous: unknown): void;
}

export class ManagerPreparedMutations {
  readonly #host: PreparedMutationHost;
  // Private identities contain no authority grant and cannot be copied or forged.
  readonly #mutations = new WeakMap<PreparedConfigMutation, PreparedMutationRecord>();
  readonly #transitions = new WeakMap<PreparedConfigMutationTransition, PreparedConfigMutation>();

  constructor(host: PreparedMutationHost) {
    this.#host = host;
  }

  /**
   * Capture an exact, detached mutation on this owner. This is not admission:
   * callers must authenticate their execution separately before begin/finish.
   * Preparation never recovers, quarantines, cleans up, or writes a store.
   */
  prepareSettingMutation(request: PreparedConfigMutationRequest): PreparedConfigMutation {
    return this.prepareSettingMutationPlan([request]);
  }

  #prepareSingleSettingMutation(request: PreparedConfigMutationRequest, projected?: Record<string, unknown>): PreparedConfigMutation {
    this.#host.requireWritable();
    const incarnation = this.#host.getIncarnation();
    if (request.operation !== 'set' && request.operation !== 'reset') throw new ConfigError('Unsupported prepared operation.');
    const { schema, identity } = this.#preparedSchema(request.key);
    const signature = preparedSchemaSignature(schema);
    const validator = schema.validate;
    const requested = this.#preparedRequestedValue(request);
    const destinations = this.#preparedDestinations(request.operation, request.key);
    // The same admission set() and setMany() apply: the rules across settings
    // (against the whole plan) and, for a write to this surface's own file,
    // the stricter project value that would undo it at the next start.
    const value = normalizePreparedValue(request.key, schema, requested, this.#preparedAdmissionContext(request.key, destinations, projected));
    if (request.operation === 'set') {
      const hostRefusal = this.#host.hostWriteRefusal(request.key, value);
      if (hostRefusal) throw new ConfigError(`${request.key} was not changed: ${hostRefusal.reason} ${hostRefusal.next.join(' ')}`);
    }
    const handle = Object.freeze({}) as PreparedConfigMutation;
    const record: PreparedMutationRecord = {
      facts: freezePreparedData({ operation: request.operation, key: request.key, value, destinations, incarnation }),
      schemaIdentity: identity, schemaSignature: signature, validator,
      normalizedJson: JSON.stringify(value), phase: 'prepared',
    };
    this.#mutations.set(handle, record);
    try { this.#assertPreparedCurrent(record, incarnation); }
    catch (error) { this.#spendPrepared(record); throw error; }
    return handle;
  }

  /** Capture every companion before admission; never re-prepare after an earlier effect. */
  prepareSettingMutationPlan(requests: readonly PreparedConfigMutationRequest[]): PreparedConfigMutation {
    if (requests.some(request => request.key === 'permissions.mode' && request.operation === 'set')
      && this.#host.get('behavior.autoApprove')) {
      const override = requests.find(request => request.key === 'behavior.autoApprove');
      if (override && (override.operation !== 'set' || override.value !== false)) {
        throw new ConfigError('Selecting an execution mode must clear the legacy auto-approve override.');
      }
      // Clear the override first: if a later step fails, the partial result is
      // the previous mode without auto-approve, never the new mode still in yolo.
      requests = [{ operation: 'set', key: 'behavior.autoApprove', value: false }, ...requests.filter(request => request !== override)];
    }
    const knownKeys = new Set([...CONFIG_SCHEMA, ...this.#host.getHostSettingsSchema()].map(setting => setting.key));
    if (requests.length < 1 || requests.length > knownKeys.size || new Set(requests.map(request => request.key)).size !== requests.length
      || requests.some(request => !knownKeys.has(request.key))) {
      throw new ConfigError('Invalid prepared settings plan.');
    }
    this.#host.refuseUnboundDestination(requests.map(request => ({
      key: request.key,
      value: request.operation === 'reset' ? readDotPath(DEFAULT_CONFIG_SNAPSHOT, request.key).value : request.value,
    })));
    if (requests.length === 1) return this.#prepareSingleSettingMutation(requests[0]!);
    const projected = this.#preparedProjection(requests.map(request => ({ key: request.key, value: this.#preparedRequestedValue(request) })));
    const steps = Object.freeze(requests.map(request => this.#prepareSingleSettingMutation(request, projected)));
    const first = this.#preparedRecord(steps[0]!);
    const effects = steps.map(step => this.inspectPreparedMutation(step));
    const handle = Object.freeze({}) as PreparedConfigMutation;
    this.#mutations.set(handle, {
      ...first, steps,
      facts: freezePreparedData({ ...first.facts, effects, destinations: effects.flatMap(effect => [...effect.destinations]) }),
    });
    this.assertPreparedMutation(handle);
    return handle;
  }

  /** Detached proposed values are private substrate data, not redacted evidence. */
  inspectPreparedMutation(handle: PreparedConfigMutation): PreparedConfigMutationFacts {
    return freezePreparedData(structuredClone(this.#preparedRecord(handle).facts));
  }

  assertPreparedMutation(handle: PreparedConfigMutation): void {
    const record = this.#preparedRecord(handle);
    this.#requirePreparedMove(record, 'beginning');
    this.#assertPreparedCurrent(record, record.facts.incarnation);
  }

  /** The refusal for a move the lifecycle does not allow; names the phase and what would be allowed. */
  #requirePreparedMove(record: PreparedMutationRecord, to: PreparedMutationRecord['phase']): void {
    const check = preparedMutationLifecycle.check(record.phase, to);
    if (!check.ok) throw new PreparedMutationRefusal('spent', check.reason);
  }

  #movePrepared(record: PreparedMutationRecord, to: PreparedMutationRecord['phase']): void {
    this.#requirePreparedMove(record, to);
    record.phase = to;
  }

  /** Failure paths settle whatever phase they interrupted; a record that is already spent stays so. */
  #spendPrepared(record: PreparedMutationRecord): void {
    if (record.phase !== 'spent') record.phase = 'spent';
  }

  /** Run all reentrant work before exposing the one exact owner transition. */
  beginPreparedMutation(handle: PreparedConfigMutation): PreparedConfigMutationTransition {
    const record = this.#preparedRecord(handle);
    this.#movePrepared(record, 'beginning');
    try {
      this.#assertPreparedCurrent(record, record.facts.incarnation);
      const currents = record.steps ? record.steps.map(step => this.#preparedRecord(step)) : [record];
      const projected = this.#preparedProjection(currents.map(current => ({ key: current.facts.key, value: current.facts.value })));
      for (const current of currents) {
        const { schema } = this.#preparedSchema(current.facts.key);
        const next = normalizePreparedValue(current.facts.key, schema, current.facts.value,
          this.#preparedAdmissionContext(current.facts.key, current.facts.destinations, projected));
        if (JSON.stringify(next) !== current.normalizedJson) throw new ConfigError('Prepared value changed.');
      }
      this.#host.invalidateLifetimes();
      // Invalidation listeners run caller code; nothing they did may have moved the owner.
      this.#assertPreparedCurrent(record, record.facts.incarnation + 1);
      const transition = Object.freeze({}) as PreparedConfigMutationTransition;
      this.#movePrepared(record, 'begun'); record.transition = transition;
      this.#transitions.set(transition, handle);
      return transition;
    } catch (error) { this.#spendPrepared(record); throw error; }
  }

  inspectPreparedMutationTransition(handle: PreparedConfigMutation, transition: PreparedConfigMutationTransition): PreparedConfigMutationTransitionFacts {
    this.assertPreparedMutationTransition(handle, transition);
    const record = this.#preparedRecord(handle);
    return Object.freeze({ beforeIncarnation: record.facts.incarnation, afterIncarnation: record.facts.incarnation + 1 });
  }

  assertPreparedMutationTransition(handle: PreparedConfigMutation, transition: PreparedConfigMutationTransition): void {
    const record = this.#preparedRecord(handle);
    if ((record.phase !== 'begun' && record.phase !== 'committing') || record.transition !== transition || this.#transitions.get(transition) !== handle) {
      throw new PreparedMutationRefusal('spent', 'Prepared mutation transition is not authentic or has been spent.');
    }
    this.#assertPreparedCurrent(record, record.facts.incarnation + 1);
  }

  /** Exact native result, including physical stores, remains restrictive after publication. */
  inspectCompletedMutation(handle: PreparedConfigMutation): PreparedConfigMutationTransitionFacts {
    this.assertCompletedMutation(handle);
    const record = this.#mutations.get(handle)!;
    return Object.freeze({ beforeIncarnation: record.facts.incarnation, afterIncarnation: record.completion!.incarnation });
  }

  /** Registration adds a source restriction; bare legacy prepared writes retain their merge contract. */
  protectPreparedMutationTargets(handle: PreparedConfigMutation): void {
    this.assertPreparedMutation(handle);
    const record = this.#preparedRecord(handle);
    if (record.targets) return;
    const records = record.steps ? record.steps.map(step => this.#preparedRecord(step)) : [record];
    const paths = new Map<string, string[]>();
    for (const step of records) for (const destination of step.facts.destinations) {
      const keys = paths.get(destination.path) ?? []; keys.push(step.facts.key); paths.set(destination.path, keys);
    }
    const targets = Object.freeze([...paths].map(([path, keys]) => new PreparedSettingsTarget(path, keys)));
    record.targets = targets;
    for (const step of records) step.targets = targets;
    this.assertPreparedMutation(handle);
  }

  assertCompletedMutation(handle: PreparedConfigMutation): void {
    const record = this.#mutations.get(handle), completion = record?.completion;
    if (!record || record.phase !== 'spent' || !completion || completion.receipt.status !== 'committed'
      || completion.incarnation !== record.facts.incarnation + 1 || this.#host.getIncarnation() !== completion.incarnation
      || JSON.stringify(this.#host.getConfig()) !== completion.runtimeJson) throw new ConfigError('Prepared mutation completion is stale.');
    this.#assertPreparedCurrent(record, completion.incarnation);
    if (record.steps) for (const step of record.steps) {
      const child = this.#mutations.get(step);
      if (child?.phase !== 'spent' || child.completion?.receipt.status !== 'committed'
        || child.completion.incarnation !== completion.incarnation) throw new ConfigError('Prepared plan completion is stale.');
    }
    for (const store of completion.stores) if (settingsFileIdentity(store.path) !== store.stamp) {
      throw new ConfigError('Prepared mutation completion store changed.');
    }
  }

  #capturePreparedCompletion(record: PreparedMutationRecord, receipt: PreparedConfigMutationReceipt): void {
    const incarnation = this.#host.getIncarnation();
    if (receipt.status !== 'committed' || incarnation !== record.facts.incarnation + 1) return;
    try {
      record.completion = {
        receipt,
        incarnation,
        runtimeJson: JSON.stringify(this.#host.getConfig()),
        stores: [...new Set([
          this.#host.configPath,
          this.#host.projectConfigPath,
          this.#host.sharedTierPath,
          this.#host.daemonTierPath,
          ...record.facts.destinations.map(destination => destination.path),
        ].filter((path): path is string => path !== null))]
          .map(path => ({ path, stamp: settingsFileIdentity(path) })),
      };
    } catch { /* A receipt remains honest when resulting owner currentness cannot be retained. */ }
  }

  /**
   * After the caller's final authority check, commit synchronously with no
   * validator, invalidation subscriber or notification in the publication tail.
   * Existing whole-file last-writer-wins semantics remain; this is not file CAS.
   */
  finishPreparedMutation(handle: PreparedConfigMutation, transition: PreparedConfigMutationTransition, beforeEffect?: () => void): PreparedConfigMutationReceipt {
    const record = this.#preparedRecord(handle);
    // A forged transition cannot consume a different authentic operation.
    if (record.transition !== transition || this.#transitions.get(transition) !== handle) {
      throw new PreparedMutationRefusal('spent', 'Prepared mutation transition is not authentic.');
    }
    if (record.steps) {
      this.#requirePreparedMove(record, 'committing');
      this.assertPreparedMutationTransition(handle, transition);
      // Only the transition guard remains usable while committing. Reentrant
      // finish calls cannot repeat a step; unrelated mutation stops the tail.
      this.#movePrepared(record, 'committing');
      const completedPaths: string[] = [];
      const written: PreparedSettingWrite[] = [];
      for (const step of record.steps) {
        const child = this.#preparedRecord(step);
        let receipt: PreparedConfigMutationReceipt;
        try {
          beforeEffect?.();
          this.#assertPreparedCurrent(child, record.facts.incarnation + 1);
          const childTransition = Object.freeze({}) as PreparedConfigMutationTransition;
          this.#movePrepared(child, 'begun'); child.transition = childTransition;
          this.#transitions.set(childTransition, step);
          receipt = this.finishPreparedMutation(step, childTransition, beforeEffect);
        } catch {
          this.#spendPrepared(record);
          return freezePreparedData({
            status: completedPaths.length ? 'partial' : 'unknown',
            completedPaths,
            ...(child.facts.destinations[0] ? { uncertainPath: child.facts.destinations[0].path } : {}),
          });
        }
        completedPaths.push(...receipt.completedPaths);
        written.push(...preparedReceiptWrites(receipt));
        if (receipt.status !== 'committed') {
          this.#spendPrepared(record);
          return freezePreparedData({
            ...receipt,
            status: completedPaths.length ? 'partial' : 'unknown',
            completedPaths,
            written,
          });
        }
      }
      this.#spendPrepared(record);
      const receipt: PreparedConfigMutationCommit = freezePreparedData({ status: 'committed', completedPaths, written });
      this.#capturePreparedCompletion(record, receipt);
      return receipt;
    }
    // A finish re-entered from its own beforeEffect callback must not publish twice.
    this.#requirePreparedMove(record, 'committing');
    try { this.assertPreparedMutationTransition(handle, transition); }
    catch (error) { this.#spendPrepared(record); throw error; }
    this.#movePrepared(record, 'committing');
    const { key, value, destinations } = record.facts;
    const config = this.#host.getConfig();
    const previousPath = resolveConfigPath(config, key);
    const previousValue = previousPath.parent[previousPath.field];
    const previousHost = this.#host.hostSettings.has(key) ? this.#host.hostSettings.snapshot(config) : null;
    // Pure detached staging: never run validators, invalidation callbacks, or
    // runtime admission in the sealed publication tail. Unknown/no-write
    // receipts retain this owner's previous runtime authority.
    const staged = this.#host.getRuntimeState().fork();
    writeRawDotPath(staged.nonRuntime as unknown as Record<string, unknown>, key, structuredClone(value));
    staged.retire(key);
    staged.mark(key, record.facts.operation === 'set' ? destinations[0]!.tier : undefined);
    const effective = staged.compose();
    // Each destination is read once, under its lock, right before it is written.
    const stores = new Map<string, Record<string, unknown>>();
    const completedPaths: string[] = [];
    const written: PreparedSettingWrite[] = [];
    let uncertainPath: string | undefined;
    for (const destination of destinations) {
      let skipped = false, read = false;
      try {
        const raw = this.#host.updateSettingsFile(destination.path, candidate => {
          read = true;
          beforeEffect?.(); this.assertPreparedMutationTransition(handle, transition);
          const removed = destination.operation === 'remove' ? deleteRawDotPath(candidate, key) : false;
          if (destination.operation === 'set') writeRawDotPath(candidate, key, structuredClone(value));
          // Legacy local reset always rewrites global; tier reset skips absent keys.
          else if (!removed && destination.tier !== 'global') { skipped = true; return false; }
        }, readHostSettingsFile);
        stores.set(destination.path, raw);
        if (destination.tier === 'daemon') {
          if (destination.operation === 'set') this.#host.daemonKeysPresent.add(key);
          else this.#host.daemonKeysPresent.delete(key);
        }
        if (destination.tier === 'shared') {
          if (destination.operation === 'set') this.#host.sharedKeysPresent.add(key);
          else this.#host.sharedKeysPresent.delete(key);
        }
        if (skipped) continue;
        completedPaths.push(destination.path);
        const found = readDotPath(raw, key);
        written.push(Object.freeze({ path: destination.path, key, present: found.present, ...(found.present ? { value: structuredClone(found.value) } : {}) }));
        record.targets?.find(target => target.path === destination.path)?.acceptPublication(key, destination.operation === 'set', value);
      } catch (error) {
        // A destination that could not be read was not written: with nothing written yet, that is a refusal.
        if (!read && completedPaths.length === 0) { this.#spendPrepared(record); throw error; }
        uncertainPath = destination.path; break;
      }
    }
    // Record the actual effect BEFORE any user callback. A later subscriber
    // failure, cancellation or supersession cannot rewrite this receipt.
    const receipt: PreparedConfigMutationCommit = freezePreparedData({
      status: uncertainPath === undefined ? 'committed' : completedPaths.length > 0 ? 'partial' : 'unknown',
      completedPaths, ...(uncertainPath === undefined ? {} : { uncertainPath }), written,
    });
    this.#spendPrepared(record);
    if (receipt.status === 'committed' || completedPaths.length > 0) {
      if (previousHost) {
        // A host mutation also preserves the current effective project/global
        // resolution, without running ingestion announcements or recovery hooks.
        let hostStores: Map<string, Record<string, unknown>> | undefined = stores;
        try {
          for (const path of [this.#host.configPath, this.#host.projectConfigPath]) {
            if (path && !hostStores.has(path)) hostStores.set(path, readHostSettingsFile(path));
          }
        } catch { hostStores = undefined; }
        if (hostStores) {
          const values = this.#host.hostSettings.defaults();
          this.#host.hostSettings.overlay(values, hostStores.get(this.#host.configPath)!);
          if (this.#host.projectConfigPath) this.#host.hostSettings.overlay(values, hostStores.get(this.#host.projectConfigPath)!, this.#host.hostLayerOf(this.#host.projectConfigPath));
          this.#host.hostSettings.apply(staged.nonRuntime, values);
          const hostDefaultOrigins = this.#host.updateHostSources(staged, hostStores);
          this.#host.publishState(staged, staged.compose());
          this.#capturePreparedCompletion(record, receipt);
          // No callback may escape after persistence, including logging failures.
          try { this.#host.applyHostValues(values, previousHost, true, hostDefaultOrigins); } catch { /* Receipt remains truthful. */ }
        } else {
          // The file was written but cannot be read back: registered host settings fall back to their restrictive defaults.
          this.#host.publishState(staged, effective);
          try { this.#host.refreshHostSettings(previousHost, true); } catch { /* Receipt remains truthful. */ }
        }
      } else {
        this.#host.publishState(staged, effective);
        this.#capturePreparedCompletion(record, receipt);
        try {
          this.#host.notifyPersistedChange(key, previousValue);
        } catch { /* Publication already completed; never report a false refusal. */ }
      }
    }
    return receipt;
  }

  #preparedRecord(handle: PreparedConfigMutation): PreparedMutationRecord {
    const record = this.#mutations.get(handle);
    if (!record || record.phase === 'spent') throw new PreparedMutationRefusal('spent', 'Prepared mutation is not authentic or has been spent.');
    return record;
  }

  #preparedSchema(key: ConfigKey): { schema: Omit<ConfigSetting, 'key'>; identity: object } {
    const host = this.#host.hostSettings.definitions.find(definition => definition.key === key);
    if (host) return { schema: this.#host.hostSettings.schema(key)!, identity: host };
    const schema = CONFIG_SCHEMA.find(entry => entry.key === key);
    if (!schema) throw new ConfigError('Unknown prepared setting key.');
    resolveConfigPath(this.#host.getConfig(), key);
    return { schema, identity: schema };
  }

  /** The value a prepared request would write: its own for a set, the default for a reset. */
  #preparedRequestedValue(request: PreparedConfigMutationRequest): unknown {
    if (request.operation === 'set') return request.value;
    return this.#host.hostSettings.has(request.key) ? this.#preparedSchema(request.key).schema.default : readDotPath(DEFAULT_CONFIG_SNAPSHOT, request.key).value;
  }

  /** The live config with every change of a plan in place, which the rules across settings read. */
  #preparedProjection(changes: readonly { readonly key: string; readonly value: unknown }[]): Record<string, unknown> {
    const projected = structuredClone(this.#host.getConfig()) as unknown as Record<string, unknown>;
    for (const change of changes) writeRawDotPath(projected, change.key, structuredClone(change.value));
    return projected;
  }

  /**
   * The admission context of a prepared write. A non-schema key is checked
   * against the live config (its path must exist there); the project hold
   * applies only to a write that lands in this surface's own file.
   */
  #preparedAdmissionContext(key: string, destinations: readonly PreparedConfigMutationDestination[], projected?: Record<string, unknown>): SettingAdmissionContext {
    const schemaKey = this.#host.hostSettings.has(key) || SCHEMA_BY_KEY.has(key);
    const config = schemaKey ? projected ?? this.#host.getConfig() : this.#host.getConfig();
    const ownFileOnly = destinations.length > 0 && destinations.every(destination => destination.tier === 'global' && destination.operation === 'set');
    return { config, projectConfigPath: ownFileOnly ? this.#host.outrankingProjectPath() : null };
  }

  #preparedDestinations(operation: 'set' | 'reset', key: ConfigKey): PreparedConfigMutationDestination[] {
    const destination = (path: string, tier: PreparedConfigMutationDestination['tier'], effect: 'set' | 'remove'): PreparedConfigMutationDestination => ({ path, tier, operation: effect });
    if (this.#host.hostSettings.has(key)) {
      const project = this.#host.hostSettingHasProjectValue(key);
      if (operation === 'set') return [destination(project ? this.#host.projectConfigPath! : this.#host.configPath, project ? 'project' : 'global', 'set')];
      return [...(project ? [destination(this.#host.projectConfigPath!, 'project', 'set')] : []), destination(this.#host.configPath, 'global', 'set')];
    }
    const project = this.#host.projectOverridesKey(key);
    if (operation === 'set') {
      if (this.#host.daemonTierPath && isDaemonOwnedConfigKey(key)) return [destination(this.#host.daemonTierPath, 'daemon', 'set')];
      if (this.#host.sharedTierPath && isSharedConfigKey(key)) return [destination(this.#host.sharedTierPath, 'shared', 'set')];
      if (project) return [destination(this.#host.projectConfigPath!, 'project', 'set')];
      return [destination(this.#host.configPath, 'global', 'set')];
    }
    return [
      destination(this.#host.configPath, 'global', 'remove'),
      ...(project ? [destination(this.#host.projectConfigPath!, 'project', 'remove')] : []),
      ...(this.#host.daemonTierPath && isDaemonOwnedConfigKey(key) ? [destination(this.#host.daemonTierPath, 'daemon', 'remove')] : []),
      ...(this.#host.sharedTierPath && isSharedConfigKey(key) ? [destination(this.#host.sharedTierPath, 'shared', 'remove')] : []),
    ];
  }

  #assertPreparedCurrent(record: PreparedMutationRecord, incarnation: number): void {
    this.#host.requireWritable();
    for (const target of record.targets ?? []) target.assertCurrent();
    if (record.steps) {
      for (const step of record.steps) this.#assertPreparedCurrent(this.#mutations.get(step)!, incarnation);
      return;
    }
    const { key, operation } = record.facts;
    const { schema, identity } = this.#preparedSchema(key);
    // Host validators are freshly allocated by the legacy accessor; the frozen
    // per-instance host descriptor is their stable identity.
    if (identity !== record.schemaIdentity || preparedSchemaSignature(schema) !== record.schemaSignature
      || (!this.#host.hostSettings.has(key) && schema.validate !== record.validator)) throw new PreparedMutationRefusal('stale', 'Prepared setting schema changed.');
    if (JSON.stringify(this.#preparedDestinations(operation, key)) !== JSON.stringify(record.facts.destinations)) {
      throw new PreparedMutationRefusal('stale', 'Prepared setting destination changed.');
    }
    if (this.#host.readHostManagedSettingLocks().get(key)) throw new PreparedMutationRefusal('managed', 'Prepared setting is managed and cannot be changed.');
    if (this.#host.getIncarnation() !== incarnation) throw new PreparedMutationRefusal('stale', 'Prepared setting owner changed.');
  }
}
