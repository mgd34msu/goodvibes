import { assertSecurityReadSource } from '../security/read-source.js';
import type { Secret } from '../security/secret.js';
import { noteProcessSecretStore } from './secret-store-unreadable.js';
/**
 * SecretsManager, hierarchy-aware secret resolution and persistence.
 *
 * Resolution order:
 *   1. Environment variable (process.env[key])
 *   2. Daemon stores (~/.goodvibes/daemon/secrets.enc, then secrets.json)
 *   3. User secure store (~/.goodvibes/<surface>/secrets.enc)
 *   4. User plaintext store (~/.goodvibes/<surface>.secrets.json)
 *   5. The project root's stores (<root>/.goodvibes/<surface>/secrets.enc, then
 *      <root>/.goodvibes/<surface>.secrets.json), never a parent directory's, and
 *      a key there only once the user stored or confirmed it
 *   6. If a resolved value is a SecretRef, resolve through the referenced provider
 *      (a password-manager reference once per credential revision)
 *
 * Each store file is read once and kept; a lookup costs one `stat` per store,
 * and a file another process rewrote is noticed by that `stat` or the store watch.
 *
 * The three scopes and the files behind them are documented in
 * secrets-store-paths.ts. The daemon tier leads because a credential the daemon
 * executes with has one home and a surface silo can only hold a stale copy of
 * it; the tier is empty until something writes to it, so a store with no daemon
 * secrets resolves exactly as it did before the tier existed.
 *
 * The active policy decides whether plaintext stores are eligible:
 *   - plaintext_allowed  → read/write plaintext or secure
 *   - preferred_secure   → prefer secure, allow plaintext fallback with warning
 *   - require_secure     → never read/write plaintext
 *
 * Encryption keys come from a random keyfile (~/.goodvibes/secrets.key,
 * 0600 in a 0700 directory), generated on first need, never from host
 * identity, so stores survive hostname/username changes and machine moves.
 * Only the versioned keyfile format is supported. A store that
 * exists but cannot be decrypted is a distinct, surfaced error state, it is
 * never treated as empty and never overwritten.
 *
 * Secret values are never logged.
 */

import { dirname, join } from 'path';
import { AsyncLocalStorage } from 'node:async_hooks';
import { revisionSource, type RevisionSource } from '../utils/revision.js';
import type { SettingAct } from '@goodvibes/engine/daemon-api/control-routes';
import { requireAbsoluteOwnedPath } from './manager-bootstrap.js';
import { readSecretProviderHostConfig, type SecretProviderHostConfig } from './secret-refs.js';
import { ProjectSecretApprovals } from './project-secret-approvals.js';
import { logger } from '../utils/logger.js';
import { requireSurfaceRoot, resolveSharedDirectory } from '../runtime/surface-root.js';
import { summarizeError } from '../utils/error-display.js';
import {
  defaultDaemonSecretHome,
  secretWriteTarget,
  type SecretScope,
  type SecretStoreLayout,
} from './secrets-store-paths.js';
import type { PreparedConfigMutationReceipt } from './prepared-mutation.js';
import {
  loadConfiguredSecretPolicy,
  normalizeOptionalOwnedPath,
  type ConfirmedProjectSecret,
  type PreparedScopedSecretDeletion,
  type PreparedScopedSecretDeletionFacts,
  type SecretDeleteOptions,
  type SecretDeletion,
  type SecretRecord,
  type SecretStorageMode,
  type SecretStorageReview,
  type SecretWriteOptions,
  type SecretWriteTransition,
  type SecretWriteTransitionFacts,
  type SecretsManagerOptions,
  type WriteScopeEntries,
} from './secrets-types.js';
import { SecretFileStore } from './secrets-file-store.js';
import { ScopedSecretDeletionManager } from './secrets-scoped-deletion.js';
import { SecretResolver } from './secrets-resolution.js';
import { SecretMutator } from './secrets-mutations.js';

export { SecretStoreUnreadableError } from './secrets-keyfile.js';
export type {
  SecretScope,
  SecretSource,
  SecretStorageMedium,
  SecretStorePath,
} from './secrets-store-paths.js';
export {
  SecretWriteCommittedError,
  describeSecretWriteScope,
  isCommandBackedSecretSource,
  resolveSecretDeleteScope,
  resolveSecretWriteScope,
  secretWriteScopeWasOverridden,
} from './secrets-types.js';
export type {
  ConfirmedProjectSecret,
  PreparedScopedSecretDeletion,
  PreparedScopedSecretDeletionFacts,
  SecretDeleteOptions,
  SecretDeletion,
  SecretRecord,
  SecretStorageMode,
  SecretStorageReview,
  SecretWriteEffectOwner,
  SecretWriteOptions,
  SecretWriteTransition,
  SecretWriteTransitionFacts,
  SecretsManagerOptions,
  WriteScopeEntries,
} from './secrets-types.js';

/** A check that the stored credentials did not change while a status read ran. */
export function captureSecretsReadSource(owner: SecretsManager): () => void {
  return owner.captureReadSource();
}

export class SecretsManager {
  /** Change listeners, fired after a successful set() or delete() so credential consumers (e.g. the provider registry) re-resolve LIVE, no restart. */
  private readonly changeListeners = new Set<(key: string) => void>();
  // An owner must not admit the old credential while its replacement/revoke
  // waits for filesystem ownership. Counts keep overlapping writes fenced.
  private credentialMutationGeneration = 0;
  private readonly credentialInvalidationListeners = new Set<() => void>();
  private readonly pendingLocalMutations = new Map<string, number>();
  readonly #elsewhereListeners = new Set<() => void>();
  /** Who made the write whose change notice is being delivered (SecretWriteOptions `press.act`), per write. */
  readonly #writeActs = new AsyncLocalStorage<SettingAct | undefined>();

  private readonly options: SecretsManagerOptions;
  private readonly surfaceRoot: string;
  private readonly layout: SecretStoreLayout;
  readonly #fileStore: SecretFileStore;
  readonly #resolver: SecretResolver;
  readonly #mutator: SecretMutator;
  readonly #scopedDeletions: ScopedSecretDeletionManager;
  readonly #revisionSource: RevisionSource;

  constructor(options: SecretsManagerOptions) {
    // Known to readers with no store of their own, so a store that cannot be read is never taken for "no key".
    noteProcessSecretStore(this);
    this.surfaceRoot = requireSurfaceRoot(options.surfaceRoot, 'SecretsManager surfaceRoot');
    const globalHome = requireAbsoluteOwnedPath(options.globalHome, 'globalHome', 'SecretsManager');
    this.options = {
      ...options,
      projectRoot: requireAbsoluteOwnedPath(options.projectRoot, 'projectRoot', 'SecretsManager'),
      globalHome,
      daemonHome: normalizeOptionalOwnedPath(options.daemonHome, 'daemonHome')
        ?? defaultDaemonSecretHome(globalHome),
      secureProjectFilePath: normalizeOptionalOwnedPath(options.secureProjectFilePath, 'secureProjectFilePath'),
      secureUserFilePath: normalizeOptionalOwnedPath(options.secureUserFilePath, 'secureUserFilePath'),
      secureDaemonFilePath: normalizeOptionalOwnedPath(options.secureDaemonFilePath, 'secureDaemonFilePath'),
      plaintextProjectFilePath: normalizeOptionalOwnedPath(options.plaintextProjectFilePath, 'plaintextProjectFilePath'),
      plaintextUserFilePath: normalizeOptionalOwnedPath(options.plaintextUserFilePath, 'plaintextUserFilePath'),
      plaintextDaemonFilePath: normalizeOptionalOwnedPath(options.plaintextDaemonFilePath, 'plaintextDaemonFilePath'),
    };
    this.layout = {
      projectRoot: this.options.projectRoot,
      globalHome: this.options.globalHome,
      daemonHome: this.options.daemonHome ?? defaultDaemonSecretHome(globalHome),
      surfaceRoot: this.surfaceRoot,
      secureProjectFilePath: this.options.secureProjectFilePath,
      secureUserFilePath: this.options.secureUserFilePath,
      secureDaemonFilePath: this.options.secureDaemonFilePath,
      plaintextProjectFilePath: this.options.plaintextProjectFilePath,
      plaintextUserFilePath: this.options.plaintextUserFilePath,
      plaintextDaemonFilePath: this.options.plaintextDaemonFilePath,
    };
    const keyFilePath = normalizeOptionalOwnedPath(options.keyFilePath, 'keyFilePath')
      ?? resolveSharedDirectory(this.options.globalHome, 'secrets.key');
    const approvals = new ProjectSecretApprovals(
      join(dirname(secretWriteTarget(this.layout, 'user', 'secure').path), 'project-secret-approvals.json'),
    );

    this.#fileStore = new SecretFileStore({
      layout: this.layout,
      keyFilePath,
      diagnosticMode: this.options.diagnosticMode,
      hasActiveWatchListeners: () => this.#elsewhereListeners.size > 0 || this.credentialInvalidationListeners.size > 0,
      onForeignChange: () => {
        this.notifyCredentialInvalidation();
        for (const listener of [...this.#elsewhereListeners]) {
          try { listener(); } catch { /* One observer cannot hide a foreign write from another. */ }
        }
      },
    });
    this.#revisionSource = revisionSource(
      'credentials',
      () => this.credentialMutationGeneration + this.#fileStore.foreignStoreWrites,
    );
    this.#resolver = new SecretResolver({
      fileStore: this.#fileStore,
      approvals,
      globalHome: this.options.globalHome,
      diagnosticMode: this.options.diagnosticMode,
      getPolicy: () => this.getPolicy(),
      getRevision: () => this.#revisionSource.revision(),
      getGeneration: () => this.credentialMutationGeneration,
      hasPendingMutation: (key) => this.pendingLocalMutations.has(key),
      getSecretProviderHostConfig: () => this.getSecretProviderHostConfig(),
      onConfirmProjectSecret: (key) => {
        this.credentialMutationGeneration += 2;
        this.notifyCredentialInvalidation();
        this.notifyChanged(key);
      },
    });
    this.#mutator = new SecretMutator({
      fileStore: this.#fileStore,
      getPolicy: () => this.getPolicy(),
      getCredentialMutationState: () => this.getCredentialMutationState(),
      isExactPendingMutation: (key) => this.pendingLocalMutations.size === 1 && this.pendingLocalMutations.get(key) === 1,
      withCredentialMutation: (key, operation) => this.withCredentialMutation(key, operation),
      bumpGeneration: () => { this.credentialMutationGeneration++; },
      resolveLocalSecretSync: (key) => this.#resolver.resolveLocalSecretSync(key),
      approveProjectWrite: (target, keys) => this.#resolver.approveProjectWrite(target, keys),
      notifyChanged: (key) => this.notifyChanged(key),
    });
    this.#scopedDeletions = new ScopedSecretDeletionManager({
      fileStore: this.#fileStore,
      getPolicy: () => this.getPolicy(),
      getCredentialMutationState: () => this.getCredentialMutationState(),
      getGeneration: () => this.credentialMutationGeneration,
      hasAnyPendingMutations: () => this.pendingLocalMutations.size > 0,
      isExactPendingMutation: (key) => this.pendingLocalMutations.size === 1 && this.pendingLocalMutations.get(key) === 1,
      beginDirectMutation: (key) => {
        this.credentialMutationGeneration++;
        this.pendingLocalMutations.set(key, 1);
        this.notifyCredentialInvalidation();
      },
      endDirectMutation: (key) => {
        this.credentialMutationGeneration++;
        const remaining = (this.pendingLocalMutations.get(key) ?? 1) - 1;
        if (remaining) this.pendingLocalMutations.set(key, remaining);
        else this.pendingLocalMutations.delete(key);
        this.notifyCredentialInvalidation();
      },
      notifyChanged: (key) => this.notifyChanged(key),
    });
  }

  /**
   * A check that the stored credentials did not change while a status read ran:
   * integer compares of this owner's revision (its own writes, and another
   * process's writes seen by the store watch) and the storage policy.
   */
  captureReadSource(): () => void {
    assertSecurityReadSource(!this.pendingLocalMutations.size, 'secret store');
    this.#fileStore.startWatching(true);
    const revision = this.#revisionSource.revision(), policy = this.getPolicy();
    return () => assertSecurityReadSource(!this.pendingLocalMutations.size && this.#revisionSource.revision() === revision
      && this.getPolicy() === policy, 'secret store');
  }

  /** Subscribe to secret writes/deletes. Returns an unsubscribe function. */
  onDidChange(listener: (key: string) => void): () => void {
    this.changeListeners.add(listener);
    return () => { this.changeListeners.delete(listener); };
  }

  private notifyChanged(key: string): void {
    for (const listener of [...this.changeListeners]) {
      try { listener(key); } catch (error) {
        logger.warn('SecretsManager: change listener failed', { key, error: summarizeError(error) });
      }
    }
  }

  /**
   * Stored credentials as a revision source: every set, delete, import and
   * daemon-key creation here, and a store file another process rewrote once
   * this owner reads it. Environment variables and secret references resolved
   * elsewhere are not covered.
   */
  get revisionSource(): RevisionSource { return this.#revisionSource; }

  /**
   * Ends this manager's store watches for good. A manager built for a hosted
   * workspace or a one-shot command calls this from the disposal scope that
   * built it, so neither the watches nor the decrypted store cache they keep
   * reachable outlive it. Reads still work after it; they compare file
   * identities on each read instead of being told by a watch.
   */
  close(): void {
    this.#fileStore.close();
    this.#resolver.clearOnClose();
  }

  /**
   * Another process rewrote a secret store this manager reads (the store
   * watcher saw it; which key changed is not known). In-process writes are
   * reported by key through {@link onDidChange}.
   */
  onDidChangeElsewhere(listener: () => void): () => void {
    this.#fileStore.startWatching();
    this.#elsewhereListeners.add(listener);
    return () => { this.#elsewhereListeners.delete(listener); this.#fileStore.releaseWatch(); };
  }

  /**
   * Re-`stat` every store file this owner has read (one `stat` each) and count a
   * rewrite by another process exactly as the directory watch does when it fires,
   * telling the invalidation subscribers. For a reader whose stores another
   * process writes, where a missed or unavailable watch would otherwise keep a
   * rotated or removed credential in use. Returns the owner's credential revision.
   */
  checkStoresChangedElsewhere(): number {
    this.#fileStore.checkStoresChangedElsewhere();
    return this.credentialMutationGeneration + this.#fileStore.foreignStoreWrites;
  }

  /** Value-free local owner state; no credential names, paths, bytes or hashes. */
  getCredentialMutationState(): Readonly<{ generation: number; pending: boolean }> {
    return Object.freeze({ generation: this.credentialMutationGeneration, pending: this.pendingLocalMutations.size > 0 });
  }

  /** Pre-effect and settlement notifications, including failed or no-op writes. */
  onDidInvalidateCredentials(listener: () => void): () => void {
    this.#fileStore.startWatching();
    this.credentialInvalidationListeners.add(listener);
    return () => { this.credentialInvalidationListeners.delete(listener); this.#fileStore.releaseWatch(); };
  }

  private notifyCredentialInvalidation(): void {
    this.#resolver.clearOnInvalidation();
    for (const listener of [...this.credentialInvalidationListeners]) {
      try { listener(); } catch { /* An observer cannot defeat credential revocation. */ }
    }
  }

  private async withCredentialMutation<T>(key: string, operation: () => Promise<T>): Promise<T> {
    this.credentialMutationGeneration++;
    this.pendingLocalMutations.set(key, (this.pendingLocalMutations.get(key) ?? 0) + 1);
    this.notifyCredentialInvalidation();
    try { return await operation(); }
    finally {
      this.credentialMutationGeneration++;
      const remaining = this.pendingLocalMutations.get(key)! - 1;
      if (remaining === 0) this.pendingLocalMutations.delete(key);
      else this.pendingLocalMutations.set(key, remaining);
      this.notifyCredentialInvalidation();
    }
  }

  /**
   * A check that the stored credentials are still the ones read now: integer
   * compares of this owner's revision (its own writes, and another process's
   * writes seen by the store watch) and the storage policy. No disk access.
   */
  captureLocalCredentialReadset(): () => void {
    if (this.pendingLocalMutations.size) throw new Error('Credential owner is busy.');
    this.#fileStore.startWatching(true);
    const revision = this.#revisionSource.revision(), policy = this.getPolicy();
    return () => {
      if (this.pendingLocalMutations.size || this.#revisionSource.revision() !== revision || this.getPolicy() !== policy) throw new Error('Credential source changed.');
    };
  }

  /** Exact physical scope only. Capture never resolves refs, repairs stores or creates a keyfile. */
  prepareScopedDeletion(key: string, scope: SecretScope): PreparedScopedSecretDeletion {
    return this.#scopedDeletions.prepareScopedDeletion(key, scope);
  }

  inspectPreparedScopedDeletion(handle: PreparedScopedSecretDeletion): PreparedScopedSecretDeletionFacts {
    return this.#scopedDeletions.inspectPreparedScopedDeletion(handle);
  }

  assertPreparedScopedDeletion(handle: PreparedScopedSecretDeletion): void {
    this.#scopedDeletions.assertPreparedScopedDeletion(handle);
  }

  /** Acquire the captured file namespace outside the synchronous final owner boundary. */
  async withPreparedScopedDeletion<T>(
    handle: PreparedScopedSecretDeletion,
    operation: (finish: (assertCurrent: () => void) => PreparedConfigMutationReceipt) => T,
  ): Promise<T> {
    return this.#scopedDeletions.withPreparedScopedDeletion(handle, operation);
  }

  /** Restriction-only post-effect fence; never re-captures a changed credential as this plan's effect. */
  assertCompletedScopedDeletion(handle: PreparedScopedSecretDeletion): void {
    this.#scopedDeletions.assertCompletedScopedDeletion(handle);
  }

  /**
   * Drop the values held for password-manager references, so the next read of
   * each runs the manager again: for a caller whose provider refused the value
   * (a rotated or revoked key). `key` drops only that key's entries.
   */
  releaseResolvedReferences(key?: string): void {
    this.#resolver.releaseResolvedReferences(key);
  }

  getGlobalHome(): string {
    return this.options.globalHome;
  }

  /**
   * The password-manager host settings of this store's owner, read now from
   * its settings; undefined when it was built without settings (each provider
   * then runs with its own defaults). Passed as `providers` by every
   * resolution made on this store's behalf.
   */
  getSecretProviderHostConfig(): SecretProviderHostConfig | undefined {
    const configManager = this.options.configManager;
    return configManager ? readSecretProviderHostConfig(configManager) : undefined;
  }

  /**
   * The user confirms `key` found in this project's secret store, with the
   * value it holds now, so it is used from now on (until that value changes).
   * Returns each store file it was confirmed in and, when the value is a
   * pointer, what it points at; empty when this project's store does not hold the key.
   */
  confirmProjectSecret(key: string): readonly ConfirmedProjectSecret[] {
    return this.#resolver.confirmProjectSecret(key);
  }

  /**
   * The value that would be used for `key`, as a `Secret` (security/secret.ts):
   * it prints `[secret <key>]` everywhere and its text comes out only through
   * `reveal(purpose)` at the sink it is for (a request to its service, a
   * child's environment, the store, or an owner's explicit "show").
   */
  async get(key: string): Promise<Secret | null> {
    return this.#resolver.get(key);
  }

  /**
   * `key` as the stores hold it, in read order, never the environment: the
   * value that is still there after a restart without the variable. A literal
   * is decoded; a stored reference is returned as stored, not followed. An
   * unreadable store throws, so a caller never reads it as "not stored".
   */
  async getStored(key: string): Promise<Secret | null> {
    return this.#resolver.getStored(key);
  }

  /** Atomic first creation for daemon-owned material, shared across process creators.
   * References and unreadable tiers cannot be treated as missing material.
   * This does not authorize replacing an existing key or changing its scope.
   */
  async getOrCreateDaemonSecret(key: string, create: () => string, assertCurrent?: () => void): Promise<Secret> {
    return this.#mutator.getOrCreateDaemonSecret(key, create, assertCurrent);
  }

  /**
   * Synchronous credential-owner fence for a local literal only. This follows
   * the same local precedence as get(), but never follows references, launches
   * commands, or contacts a secret provider. Keep the value inside credential
   * ownership; it is not an identity or provenance snapshot.
   */
  resolveLocalSecretSync(key: string):
    | { readonly state: 'resolved'; readonly value: Secret }
    | { readonly state: 'absent' | 'unsupported' } {
    return this.#resolver.resolveLocalSecretSync(key);
  }

  /** Local alias-aware observation. Private credential bytes never become judgment facts. */
  resolveLocalCredentialSnapshot(key: string):
    | { readonly state: 'resolved'; readonly value: Secret; readonly revision: string }
    | { readonly state: 'absent'; readonly revision: string }
    | { readonly state: 'unsupported'; readonly reason: string } {
    return this.#resolver.resolveLocalCredentialSnapshot(key);
  }

  /**
   * Read `key` from ONE tier, ignoring the read order and the environment.
   *
   * `get()` answers "what value would be used", which is the right question
   * almost everywhere and the wrong one for a read-back of a write: a copy read
   * through `get()` returns whatever the DAEMON tier holds, because the daemon
   * tier leads.
   *
   * Returns the value exactly as stored. A `goodvibes://` reference is NOT
   * followed: a read-back compares the stored bytes.
   */
  async getFromScope(key: string, scope: SecretScope): Promise<Secret | null> {
    return this.#resolver.getFromScope(key, scope);
  }

  /**
   * The entry `set(key, _, { scope })` replaces, exactly as stored: the
   * scope's own write stores (secure first, as reads see them), never the
   * environment, another tier, another surface's silo or a followed reference.
   * A caller that must undo a failed write restores this, not the effective
   * value `get()` would resolve. An unreadable store throws rather than
   * reading as "no entry", so an undo never deletes what it could not see.
   */
  async getWriteScopeEntry(key: string, scope: SecretScope): Promise<Secret | null> {
    return this.#resolver.getWriteScopeEntry(key, scope);
  }

  /** Remove `key` from the scope's own write stores only; the counterpart of {@link getWriteScopeEntry}. */
  async deleteWriteScopeEntry(key: string, scope: SecretScope): Promise<void> {
    return this.#mutator.deleteWriteScopeEntry(key, scope);
  }

  /**
   * What each of the scope's own write stores holds for `key`, exactly as
   * stored, per medium: the state an undo puts back, so a value read from the
   * secure store is never restored into the plaintext one. An unreadable store
   * throws, as {@link getWriteScopeEntry} does.
   */
  async readWriteScopeEntries(key: string, scope: SecretScope): Promise<WriteScopeEntries> {
    return this.#resolver.readWriteScopeEntries(key, scope);
  }

  /**
   * Undo a write of `key` in `scope`: put each medium's entry back to
   * `previous` (as stored, in the medium it came from), but only while every
   * entry that differs from `previous` still holds `wrote`, the value the
   * undoing caller stored. The compare and the restore run under the same store locks, so a
   * value another writer stored after that write is never rolled back:
   * `newer` says so and changes nothing. `unchanged` when the stores already
   * hold `previous` (the write never landed); `restored` when they hold it now.
   */
  async restoreWriteScopeEntriesIf(
    key: string,
    scope: SecretScope,
    wrote: string,
    previous: WriteScopeEntries,
  ): Promise<'restored' | 'unchanged' | 'newer'> {
    return this.#mutator.restoreWriteScopeEntriesIf(key, scope, wrote, previous);
  }

  assertWriteTransition(transition: SecretWriteTransition): void {
    this.#mutator.assertWriteTransition(transition);
  }

  inspectWriteTransition(transition: SecretWriteTransition): SecretWriteTransitionFacts {
    return this.#mutator.inspectWriteTransition(transition);
  }

  /**
   * Who made the write a change notice is being delivered for, and how it was decided, or undefined when the write
   * stated none. Read by a listener while it is called (the machine group keeps it with the credential's change).
   */
  writeAct(): SettingAct | undefined {
    return this.#writeActs.getStore();
  }

  async set(key: string, value: string, options: SecretWriteOptions = {}): Promise<void> {
    const act = options.press?.act;
    if (act) return this.#writeActs.run(act, () => this.#mutator.writeValue(key, value, options));
    return this.#mutator.writeValue(key, value, options);
  }

  async list(): Promise<string[]> {
    return this.#resolver.list();
  }

  async listDetailed(): Promise<SecretRecord[]> {
    return this.#resolver.listDetailed();
  }

  async inspect(): Promise<SecretStorageReview> {
    return this.#resolver.inspect();
  }

  /**
   * REVOKE. Removes the credential everywhere it can be reached.
   *
   * For a daemon-needed key the caller's `scope` is deliberately DISCARDED and
   * every tier is swept, because a revoke narrowed to one tier reports success
   * while leaving a live copy behind, a credential the operator believes is
   * gone and is not.
   */
  async delete(key: string, options: SecretDeleteOptions = {}): Promise<void> {
    const act = options.press?.act;
    if (act) { await this.#writeActs.run(act, () => this.deleteWithReceipt(key, options)); return; }
    await this.deleteWithReceipt(key, options);
  }

  /** As `delete`, answering which stores held the key; an empty answer means none did and nothing changed. */
  async deleteWithReceipt(key: string, options: SecretDeleteOptions = {}): Promise<readonly SecretDeletion[]> {
    return this.#mutator.deleteWithReceipt(key, options);
  }

  private getPolicy(): SecretStorageMode {
    return this.options.policy ?? loadConfiguredSecretPolicy(this.options.configManager);
  }
}
