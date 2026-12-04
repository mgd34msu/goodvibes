/**
 * manager-types.ts — shared public types, constants, and stateless helpers for
 * ConfigManager and its sibling modules.
 *
 * Leaf module: never imports from `./manager.js` or any other `manager-*.ts`
 * peer outside the pre-existing bootstrap/key-source helpers.
 */

import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { JudgmentAuthorityRetiredError, type Refusal } from '@goodvibes/engine/errors';
import type { SettingAct } from '@goodvibes/engine/daemon-api/control-routes';
import type { NativeDataWriteOwner } from '../runtime/native-reader-compatibility.js';
import { ConfigError } from '../types/errors.js';
import type { ToolDecision } from '../types/tools.js';
import type { DaemonOwnedConfigPath } from './config-ownership.js';
import type { HostSetting } from './host-settings.js';
import { DEFAULT_CONFIG_SNAPSHOT } from './manager-bootstrap.js';
import type { ConfigKeySource, ConfigKeyTier } from './manager-key-source.js';
import type { PreparedConfigMutationReceipt } from './prepared-mutation.js';
import { CONFIG_SCHEMA, type ConfigKey, type ConfigSetting, type ConfigValue, type GoodVibesConfig } from './schema.js';
import { writeRawDotPath } from './settings-io.js';

export type { ConfigKeyTier, ConfigKeySource };

// Keep schema identity stable for prepared settings and catalog ownership checks.
export const visibleConfigSchema = CONFIG_SCHEMA.filter(setting => !setting.deprecated);

type SelectedScalar = string | number | boolean | null | undefined;
export interface ConfigScalarSelection { readonly key: string; readonly value: unknown; }
/**
 * Runs the caller's boundary check at entry and exit, confirming after each
 * that the selected settings still hold the captured values. Throws
 * JudgmentAuthorityRetiredError when a setting changed; returns true otherwise.
 */
export type ConfigSelectedScalarGuard = (assertBoundary: () => void) => boolean;

/** Native permission state has one owner and one revision across all mutations. */
export interface PermissionConfigurationOwner {
  readMode(): Readonly<{ mode: GoodVibesConfig['permissions']['mode']; autoApprove: boolean }>;
  captureRevision(): () => boolean;
}

/**
 * Capture a few scalar settings once. Every change, reload and save moves the
 * configuration revision, so the guard compares one integer instead of the
 * values. Works for any reader with `get` and `getConfigurationIncarnation`,
 * including a wrapped manager; undefined when a value already differs.
 */
export function captureConfigSelectedScalars(receiver: unknown, selections: readonly ConfigScalarSelection[]): ConfigSelectedScalarGuard | undefined {
  const reader = receiver as { readonly get?: unknown; readonly getConfigurationIncarnation?: unknown } | null;
  if (reader === null || typeof reader !== 'object' || typeof reader.get !== 'function'
    || typeof reader.getConfigurationIncarnation !== 'function' || !Array.isArray(selections) || selections.length === 0) return undefined;
  const get = (reader.get as (key: string) => unknown).bind(reader);
  const revisionOf = (reader.getConfigurationIncarnation as () => number).bind(reader);
  const revision = revisionOf();
  try {
    if (!selections.every(({ key, value }) => scalarValue(value) && Object.is(get(key), value))) return undefined;
  } catch { return undefined; }
  // The caller's boundary runs at entry and exit; either may change settings.
  return assertBoundary => {
    assertBoundary();
    if (revisionOf() !== revision) throw new JudgmentAuthorityRetiredError();
    assertBoundary();
    if (revisionOf() !== revision) throw new JudgmentAuthorityRetiredError();
    return true;
  };
}

function scalarValue(value: unknown): value is SelectedScalar {
  return value === null || value === undefined || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';
}

/** Typed values for a single daemon-settings update; scope is checked at runtime. */
export type DaemonConfigPatch = { readonly [K in ConfigKey]?: ConfigValue<K> };

/** Internal native composition reference; no caller-selected project identity. */
export interface ConfiguredWorkspaceReference {
  readonly directory: string | null;
  readonly configDirectory: string;
  readonly assertCurrent: () => void;
}

/** Deep immutable type, prevents mutation of nested objects returned from getAll(). */
export type DeepReadonly<T> = {
  readonly [K in keyof T]: T[K] extends object ? DeepReadonly<T[K]> : T[K];
};

/** Constructor overrides for CLI args and programmatic instantiation. */
export interface ConfigCliOverrides {
  /** Installation-admitted data publisher, supplied by the actual executable root. */
  readonly nativeDataWriter?: NativeDataWriteOwner | undefined;
  /** Per-instance surface-owned scalar leaves; a policy-sensitive one declares a restrictive default. */
  hostSettings?: readonly HostSetting[] | undefined;
  /** Read without filesystem effects; persistent mutators refuse, runtime inputs are allowed. */
  readOnly?: boolean | undefined;
  /** Withhold borrowed parse-error text from unreadable-settings diagnostics; private errors retain it. */
  diagnosticMode?: 'default' | 'structural' | undefined;
  model?: string | undefined;
  autoApprove?: boolean | undefined;
  systemPromptFile?: string | undefined;
  workingDir?: string | undefined;
  surfaceRoot?: string | undefined;
  /**
   * The surface whose `settings.json` files (global and project) hold this
   * manager's client-scoped keys. Omitted: `surfaceRoot`. The daemon keeps its
   * own, so a preference set in one terminal app (such as `permissions.mode`)
   * does not become the daemon's, while its state stays under `surfaceRoot`.
   */
  settingsSurfaceRoot?: string | undefined;
  /**
   * Where the custom provider files are read (absolute). Omitted: `providers`
   * under this manager's own directory. An embedded daemon that reads the
   * terminal app's settings reads that app's providers with them.
   */
  providersDir?: string | undefined;
  /**
   * True only in the daemon composition, which OWNS the daemon tier file. A
   * client only READS it; the default is that non-writing answer.
   */
  ownsDaemonTier?: boolean | undefined;
}

export type ConfigOverrides = ConfigCliOverrides & (
  | {
    configDir: string;
    homeDir?: string | undefined;
    sharedConfigPath?: string | undefined;
    sharedTierPath?: string | undefined;
    daemonTierPath?: string | undefined;
  }
  | {
    homeDir: string;
    configDir?: string | undefined;
    sharedConfigPath?: string | undefined;
    sharedTierPath?: string | undefined;
    daemonTierPath?: string | undefined;
  }
);

export interface ConfigRoots {
  configDir?: string | undefined;
  homeDir?: string | undefined;
  sharedConfigPath?: string | undefined;
  sharedTierPath?: string | undefined;
  daemonTierPath?: string | undefined;
  surfaceRoot?: string | undefined;
}

export interface ConfigSetOptions {
  bypassManagedLock?: boolean | undefined;
  /**
   * For a write a model makes (an actor with `agentFor`): the gate's decision
   * on that tool call. A change that loosens security stands only when the
   * owner, the owner's standing rule or the mode settled it, never on Jev's
   * reading alone. Read by `ConfigManager.setMany`.
   */
  decision?: ToolDecision | undefined;
  /**
   * The caller established that no daemon is running to apply a daemon-owned
   * setting, so it is written to the daemon's settings file for the daemon to
   * read when it starts. Only the routed write (daemon-config-route.ts and the
   * settings screens' offline branch) states this.
   */
  daemonNotRunning?: boolean | undefined;
  /**
   * Who decided this write, from the call site that handled it: the person's own press (a key, a typed line, a
   * submitted form), or the program's gate deciding a model's call. Sent with a daemon-owned write, so the daemon
   * runs an act it decides for the owner at once on their press, and does not decide a call their program's gate decided
   * again. Absent: neither, and such an act is put to the owner.
   */
  press?: DaemonWritePress | undefined;
}

/** Who decided a write sent to the daemon (ConfigSetOptions `press`). */
export interface DaemonWritePress {
  /** The person asked for exactly this, now (their press in their own program). */
  readonly personAsked?: boolean | undefined;
  /** The program's own gate decided the model's call that writes it. */
  readonly decidedByProgramGate?: boolean | undefined;
  /**
   * In the daemon: who made this write and how it was decided (the owner's press, their yes to a held call, or admitted under their
   * rules for a named caller), as its dispatch bound it to the request. Held while the change notices go out
   * (`writeAct()`), so the machine group keeps it with the change and carries it to every member.
   */
  readonly act?: SettingAct | undefined;
}

/**
 * How a process that does not own the daemon's settings file writes a
 * daemon-owned setting while the daemon is reachable: through the daemon
 * (`config.set` / `config.reset`), never into the daemon's file.
 */
export interface DaemonWriteRoute {
  /** Whether the daemon can take a write now; no request is made. */
  reachable(): boolean;
  /**
   * Whether that daemon runs on this machine, so the daemon's settings file
   * this process knows is the one it reads; no request is made. For a daemon on
   * another machine, daemon-owned settings are read from it (`snapshot`) and
   * written only through it: this machine's file is never read or written for it.
   */
  thisMachine(): boolean;
  /** The daemon named in a refusal ("the daemon at https://10.0.0.7:3421"). */
  describe?(): string;
  /** The daemon's resolved settings (`config.get`), or null when it could not answer. */
  snapshot?(): Promise<Record<string, unknown> | null>;
  write(key: string, value: unknown, press?: DaemonWritePress): Promise<void>;
  /**
   * Several keys as one request the daemon admits whole (`config.setMany`):
   * every key is written or none is. Without it, the keys of one update go
   * one request each.
   */
  writeMany?(changes: readonly { readonly key: string; readonly value: unknown }[], press?: DaemonWritePress): Promise<void>;
  reset?(key: string, press?: DaemonWritePress): Promise<void>;
  /** The daemon refused a forwarded write; this process's view of the key was put back. */
  refused?(key: string, error: unknown): void;
}

/**
 * Whether a forwarded write failed because nothing accepted the connection
 * (Bun names it `ConnectionRefused`, Node `ECONNREFUSED`), so nothing was sent.
 * The code may sit on a transport error's cause chain.
 */
export function nothingListening(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current !== null && typeof current === 'object'; depth += 1) {
    const code = (current as { code?: unknown }).code;
    if (code === 'ECONNREFUSED' || code === 'ConnectionRefused') return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

/** A daemon-owned write the daemon refused; this process's view of the key is back at what it was. */
export interface DaemonWriteRefusal {
  readonly key: string;
  readonly error: unknown;
}

/**
 * Keys an update sent to the daemon and shows already: `settle()` resolves
 * once the daemon has answered, to the keys it refused (empty when it took
 * them all). A refusal returned here counts as reported to the caller.
 */
export interface DaemonWritePending {
  readonly keys: readonly ConfigKey[];
  settle(): Promise<readonly DaemonWriteRefusal[]>;
}

/**
 * A host's rule on one setting's new value, for a fact only the host knows
 * (the daemon refusing to require step-up while no passkey is registered).
 * Synchronous: it reads what the host already holds. Returns why the value is
 * refused and what to do, or null to admit it.
 */
export type SettingWriteAdmission = (value: unknown, current: unknown) =>
  { readonly reason: string; readonly next: readonly string[] } | null;

/** One setting in a `ConfigManager.setMany` update. */
export interface ConfigChange {
  readonly key: ConfigKey;
  readonly value: unknown;
}

/**
 * The outcome of `ConfigManager.setMany`. `saved` names every key that
 * reached its settings file or was sent to the daemon; on a refusal it is
 * empty unless a later file could not be written after an earlier one was.
 * `pending`, present when keys went to the daemon, is what a caller reporting
 * to a person awaits: those keys stand only once its answer has none refused.
 */
export type SetResult =
  | { readonly ok: true; readonly revision: number; readonly saved: readonly ConfigKey[]; readonly pending?: DaemonWritePending | undefined }
  | { readonly ok: false; readonly refusal: Refusal; readonly saved: readonly ConfigKey[]; readonly pending?: DaemonWritePending | undefined };

export type SetTier = 'daemon' | 'shared' | 'project' | 'global';
export const SET_TIER_ORDER: readonly SetTier[] = ['daemon', 'shared', 'project', 'global'];
export const SET_TIER_LABEL: Readonly<Record<SetTier, string>> = {
  daemon: "daemon's", shared: 'shared', project: 'project', global: "this surface's",
};
export interface AdmittedChange { readonly key: ConfigKey; readonly value: unknown; tier: SetTier }

export const SCHEMA_BY_KEY: ReadonlyMap<string, ConfigSetting> = new Map(CONFIG_SCHEMA.map(setting => [setting.key, setting]));

/** An agent's loosening change stands only on the owner's word, the owner's rule, or the mode. */
export function ownerSettled(decision: ToolDecision | undefined): boolean {
  return decision?.state === 'allowed'
    && (decision.decidedBy === 'owner' || decision.decidedBy === 'rule' || decision.decidedBy === 'mode');
}

/** One setting as a committed prepared change wrote it, read from the document it persisted. */
export interface PreparedSettingWrite { readonly path: string; readonly key: string; readonly present: boolean; readonly value?: unknown }
/** A prepared change's receipt with what it wrote; `written` is present on a committed change. */
export type PreparedConfigMutationCommit = PreparedConfigMutationReceipt & { readonly written?: readonly PreparedSettingWrite[] };
/** What a committed prepared change wrote, so a caller reports it without reading the files again. */
export function preparedReceiptWrites(receipt: object): readonly PreparedSettingWrite[] {
  return (receipt as { readonly written?: readonly PreparedSettingWrite[] }).written ?? [];
}

/** Digest of the shipped defaults, taken once: part of the durable revision, since a new build may ship new defaults. */
let defaultsDigest: string | undefined;
export function shippedDefaultsDigest(): string {
  return defaultsDigest ??= createHash('sha256').update(JSON.stringify(DEFAULT_CONFIG_SNAPSHOT)).digest('hex');
}

/** A daemon-owned write for a daemon on another machine that cannot be reached: nothing is written anywhere. */
export function remoteDaemonUnreachableRefusal(key: string, route: DaemonWriteRoute): ConfigError {
  return new ConfigError(`${key} was not changed: ${route.describe?.() ?? 'the connected daemon'} is not reachable, and its settings are kept on that machine, so nothing was changed. Try again once it answers.`);
}

/** Refused write of a daemon-owned setting from a process that does not own the daemon's file. */
export function daemonOwnedRefusal(key: string): ConfigError {
  return new ConfigError(`${key} is a daemon setting, and only the daemon writes its settings file. `
    + `Change it with \`goodvibes-daemon config set ${key} <value>\`, or with /settings or the settings screen in a terminal app, `
    + 'which send it to the daemon (or, with no daemon running, write it for the daemon to read when it starts).');
}

/** Callback invoked when a watched config key changes. */
export type ConfigChangeCallback<K extends ConfigKey> = (newValue: ConfigValue<K>, oldValue: ConfigValue<K>) => void;

/** Unsubscribe handle returned by ConfigManager.subscribe(). */
export type ConfigUnsubscribe = () => void;

/** Every leaf of a settings document by dotted path (a non-empty object is a branch; anything else, arrays included, a leaf). */
export function settingsLeaves(document: Record<string, unknown>): Map<string, unknown> {
  const leaves = new Map<string, unknown>();
  const walk = (value: unknown, prefix: string): void => {
    if (value !== null && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length > 0) {
      for (const [field, child] of Object.entries(value)) walk(child, prefix ? `${prefix}.${field}` : field);
    } else if (prefix) leaves.set(prefix, value);
  };
  walk(document, '');
  return leaves;
}

/**
 * Three-way merge of a bulk settings save: `baseline` is what the file held
 * when the save's snapshot (`ours`) was taken, `theirs` what it holds now.
 * Per leaf, the side that changed it wins; both changing it to different
 * values is a conflict, named.
 */
export function mergeBulkSettingsSave(baseline: Record<string, unknown>, ours: Record<string, unknown>, theirs: Record<string, unknown>):
  { readonly result: Record<string, unknown>; readonly conflicts: string[] } {
  const base = settingsLeaves(baseline), mine = settingsLeaves(ours), other = settingsLeaves(theirs);
  const result: Record<string, unknown> = {};
  const conflicts: string[] = [];
  for (const key of new Set([...base.keys(), ...mine.keys(), ...other.keys()])) {
    const b = base.get(key), o = mine.get(key), t = other.get(key);
    const chosen = isDeepStrictEqual(o, b) ? { present: other.has(key), value: t }
      : isDeepStrictEqual(t, b) || isDeepStrictEqual(o, t) ? { present: mine.has(key), value: o }
        : undefined;
    if (!chosen) { conflicts.push(key); continue; }
    if (chosen.present) writeRawDotPath(result, key, structuredClone(chosen.value));
  }
  return { result, conflicts };
}

/** Resolve a dotted config key to its owning parent object and leaf field name. */
export function resolveConfigPath(
  config: GoodVibesConfig,
  key: DaemonOwnedConfigPath,
): { parent: Record<string, unknown>; field: string } {
  const parts = key.split('.');
  let cursor: unknown = config;

  for (let i = 0; i < parts.length - 1; i++) {
    const part = parts[i]!;
    if (cursor == null || typeof cursor !== 'object' || !(part in (cursor as Record<string, unknown>))) {
      throw new Error(`Invalid config path: section '${parts.slice(0, i + 1).join('.')}' does not exist`);
    }
    cursor = (cursor as Record<string, unknown>)[part];
  }

  if (cursor == null || typeof cursor !== 'object') {
    throw new Error(`Invalid config path: section '${parts.slice(0, -1).join('.')}' does not exist`);
  }

  return {
    parent: cursor as Record<string, unknown>,
    field: parts[parts.length - 1]!,
  };
}

/**
 * Deep-merge source into target. Returns a new object. Source non-objects are ignored, target clone is returned.
 * Non-object source values will not overwrite object target values (type-safe merge).
 */
export function deepMerge(target: unknown, source: unknown): unknown {
  const result: Record<string, unknown> = isObject(target)
    ? structuredClone(target) as Record<string, unknown>
    : {};
  if (!isObject(source)) return result;
  for (const key of Object.keys(source)) {
    const sv = source[key]!;
    const tv = result[key]!;
    if (isObject(sv) && isObject(tv)) {
      result[key] = deepMerge(tv, sv);
    } else if (sv !== undefined && !isObject(tv)) {
      // Only overwrite non-object target values, never replace an object with a scalar.
      // Clone assigned values so config instances never share mutable references.
      result[key] = structuredClone(sv);
    }
  }
  return result;
}

export function isObject(val: unknown): val is Record<string, unknown> {
  return val !== null && typeof val === 'object' && !Array.isArray(val);
}

/** Caller-owned values at every read/observer boundary, including individual listeners. */
export function detachedConfigValue(value: unknown): unknown {
  return value !== null && typeof value === 'object' ? structuredClone(value) : value;
}
