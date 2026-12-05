/**
 * Shared types, error classes, and scope/source helpers for SecretsManager.
 */
import type { ConfigManager, DaemonWritePress } from './manager.js';
import type { Secret } from '../security/secret.js';
import { requireAbsoluteOwnedPath } from './manager-bootstrap.js';
import { BUILTIN_PROVIDER_ENV_KEYS } from './provider-credential-catalog.js';
import { describeCredentialScope, isDaemonNeededSecretKey } from './credential-scope-registry.js';
import type { SecretScope, SecretSource, SecretStorageMedium } from './secrets-store-paths.js';

export type SecretStorageMode = 'plaintext_allowed' | 'preferred_secure' | 'require_secure';

/** Every environment variable name a built-in provider declares for its credential. */
export const DECLARED_PROVIDER_ENV_NAMES: ReadonlySet<string> = new Set(Object.values(BUILTIN_PROVIDER_ENV_KEYS).flat());

/** Reference sources that run a password-manager or other command to resolve. */
export const COMMAND_BACKED_SOURCES: ReadonlySet<string> = new Set([
  'exec',
  '1password',
  'onepassword',
  'bitwarden',
  'vaultwarden',
  'bitwarden-secrets-manager',
  'bws',
]);

/** Whether resolving a reference of this source runs a command (a password manager or `exec`). */
export function isCommandBackedSecretSource(source: string | null | undefined): boolean {
  return typeof source === 'string' && COMMAND_BACKED_SOURCES.has(source);
}

/** An environment value only when `key` is really a variable, so names such as `__proto__` never read an inherited property. */
export function ownEnvValue(key: string): string | undefined {
  return Object.hasOwn(process.env, key) ? process.env[key] : undefined;
}

export interface SecretRecord {
  readonly key: string;
  readonly source: SecretSource;
  readonly scope: SecretScope | 'env';
  readonly secure: boolean;
  readonly path?: string | undefined;
  readonly overriddenByEnv: boolean;
  readonly refSource?: string | undefined;
  /** A key in this project's store that is not used until the user confirms it (`/secrets trust`). */
  readonly unconfirmed?: true | undefined;
}

export class SecretWriteCommittedError extends Error {
  constructor() { super('The credential write committed, but its owner changed afterward.'); this.name = 'SecretWriteCommittedError'; }
}

declare const secretWriteTransitionBrand: unique symbol;
/** One project store a key was confirmed in, and what its value points at when it is a pointer. */
export interface ConfirmedProjectSecret {
  readonly path: string;
  /** The stored pointer (`goodvibes://secrets/...`) when the confirmed value is one, not a credential. */
  readonly pointsAt?: string | undefined;
}
export interface SecretWriteTransition { readonly [secretWriteTransitionBrand]: true }
export interface SecretWriteTransitionFacts {
  readonly key: string;
  readonly scope: SecretScope;
  readonly paths: readonly string[];
  readonly beforeGeneration: number;
  readonly phase: 'prepared' | 'pending' | 'committed';
}
export interface SecretWriteEffectOwner {
  readonly assertCurrent: () => void;
  readonly committed: () => void;
}
export interface SecretWriteOptions {
  /** Optional exact effect transaction; never grants permission by itself. */
  readonly effect?: ((transition: SecretWriteTransition) => SecretWriteEffectOwner) | undefined;
  /** Retained caller authority, checked again after queued store-lock acquisition. */
  readonly assertCurrent?: (() => void) | undefined;
  readonly scope?: SecretScope | undefined;
  readonly medium?: SecretStorageMedium | undefined;
  /**
   * Who decided this write (the same press the settings writers carry, ConfigSetOptions `press`): in the daemon its
   * `act` (who made it and how it was decided) is held while the change notice goes out (`writeAct()`), so a machine
   * group keeps it with the credential's change and carries it to every member.
   */
  readonly press?: DaemonWritePress | undefined;
}

/** What a scope's own write stores hold for one key, as stored, per medium (null: no entry). */
export interface WriteScopeEntries {
  readonly secure: Secret | null;
  readonly plaintext: Secret | null;
}

export interface SecretDeleteOptions {
  readonly scope?: SecretScope | undefined;
  readonly medium?: SecretStorageMedium | undefined;
  /** As SecretWriteOptions `press`: who decided the removal, held while its change notice goes out. */
  readonly press?: DaemonWritePress | undefined;
}

/** One store a deletion removed the key from. */
export interface SecretDeletion {
  readonly scope: SecretScope;
  readonly medium: SecretStorageMedium;
  readonly source: Exclude<SecretSource, 'env'>;
}

export interface SecretStorageReview {
  readonly policy: SecretStorageMode;
  readonly secureAvailable: boolean;
  readonly storedKeys: number;
  readonly envBackedKeys: number;
  readonly secureKeys: number;
  readonly plaintextKeys: number;
  readonly warnings: readonly string[];
  readonly locations: readonly {
    readonly source: Exclude<SecretSource, 'env'>;
    readonly path: string;
    readonly exists: boolean;
    readonly readable: boolean;
  }[];
  /** Every record the review read (the same list `listDetailed` answers), so a caller needs no second read. */
  readonly records?: readonly SecretRecord[] | undefined;
}

export type StoreReadResult =
  | { readonly status: 'ok'; readonly secrets: Readonly<Record<string, string>> }
  | { readonly status: 'missing' }
  | { readonly status: 'unreadable'; readonly reason: string };

export interface PlaintextStore {
  readonly version: 1;
  readonly secrets: Record<string, string>;
}

export interface SecretsManagerOptions {
  readonly projectRoot: string;
  readonly globalHome: string;
  readonly surfaceRoot: string;
  /** Withhold borrowed secret-provider/store failure text from read diagnostics. */
  readonly diagnosticMode?: 'default' | 'structural' | undefined;
  /**
   * The daemon's state root, holding the daemon-scoped stores. Defaults to
   * `<globalHome>/.goodvibes/daemon`; a caller that honors `--daemon-home` or
   * `GOODVIBES_DAEMON_HOME` resolves it first and passes it here, so the daemon
   * and its clients agree on one file.
   */
  readonly daemonHome?: string | undefined;
  readonly configManager?: Pick<ConfigManager, 'get'> | undefined;
  readonly policy?: SecretStorageMode | undefined;
  readonly secureProjectFilePath?: string | undefined;
  readonly secureUserFilePath?: string | undefined;
  readonly secureDaemonFilePath?: string | undefined;
  readonly plaintextProjectFilePath?: string | undefined;
  readonly plaintextUserFilePath?: string | undefined;
  readonly plaintextDaemonFilePath?: string | undefined;
  /** Override the keyfile location (defaults to <globalHome>/.goodvibes/secrets.key). */
  readonly keyFilePath?: string | undefined;
}

declare const scopedDeletionBrand: unique symbol;
export interface PreparedScopedSecretDeletion { readonly [scopedDeletionBrand]: true; }
export interface PreparedScopedSecretDeletionFacts {
  readonly operation: 'delete'; readonly key: string; readonly scope: SecretScope;
  readonly destinations: readonly { readonly path: string; readonly operation: 'remove'; readonly tier: SecretScope }[];
}

export function normalizeOptionalOwnedPath(path: string | undefined, name: string): string | undefined {
  return requireAbsoluteOwnedPath(path, name, 'SecretsManager');
}

export function loadConfiguredSecretPolicy(configManager?: Pick<ConfigManager, 'get'>): SecretStorageMode {
  try {
    return (configManager?.get('storage.secretPolicy') as SecretStorageMode | undefined) ?? 'preferred_secure';
  } catch {
    return 'preferred_secure';
  }
}

/**
 * Where a write lands when the caller did not name a scope.
 *
 * A credential a daemon-owned config path names is one the daemon executes
 * with, so its home is the daemon tier, the same rule config-ownership.ts
 * applies to the setting that points at it. Getting this wrong is not cosmetic:
 * a replicated surface token written to the project store lands under whatever
 * directory the daemon happened to start in, and the next start from a
 * different directory reads a store that does not have it.
 *
 * Everything that is not daemon-owned keeps the historical default.
 */
function defaultScopeForKey(key: string): SecretScope {
  return isDaemonNeededSecretKey(key) ? 'daemon' : 'project';
}

/**
 * Where a write to `key` will actually go, given what the caller asked for.
 *
 * **Daemon ownership beats an explicit scope, deliberately.** It used to be the
 * other way round, an explicit `scope` won, and that made the routing above
 * defeatable by the ordinary path a person takes to store a credential:
 * `/secrets set` passes a scope on every call, so a daemon-owned password went
 * into a client silo the daemon never reads. The credential reported success
 * and did nothing, which is the exact failure the ownership rule exists to
 * prevent.
 *
 * The alternative, refusing the write and telling the caller to pick a
 * different scope, was rejected: it turns a storage bug into a wall in front
 * of the credentials people most need to set, and the caller's scope argument
 * is nearly always a default it never thought about rather than an intent.
 *
 * So the write is honoured and RELOCATED, never dropped, and the relocation is
 * disclosed rather than silent: `set()` logs it naming both scopes, and this
 * function is exported so a surface can tell the operator where a credential is
 * going BEFORE it asks for it.
 */
export function resolveSecretWriteScope(key: string, requested?: SecretScope | undefined): SecretScope {
  if (isDaemonNeededSecretKey(key)) return 'daemon';
  return requested ?? defaultScopeForKey(key);
}

/**
 * The tiers a delete of `key` sweeps: `undefined` is every tier. A credential
 * the daemon reads lives in the daemon tier whatever scope the caller named, so
 * a delete narrowed to that scope would report success and leave the live copy.
 */
export function resolveSecretDeleteScope(key: string, requested?: SecretScope | undefined): SecretScope | undefined {
  return isDaemonNeededSecretKey(key) ? undefined : requested;
}

/** True when `requested` would have sent a daemon-owned credential somewhere the daemon cannot read. */
export function secretWriteScopeWasOverridden(key: string, requested?: SecretScope | undefined): boolean {
  return requested !== undefined && requested !== 'daemon' && isDaemonNeededSecretKey(key);
}

/** Why `key` was filed where it was. Safe to display: names only, never values. */
export function describeSecretWriteScope(key: string): string {
  return describeCredentialScope(key);
}
