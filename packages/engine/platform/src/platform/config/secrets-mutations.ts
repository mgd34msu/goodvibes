/**
 * Secret write, delete, transactional effect write, daemon creation, and
 * write-scope rollback operations for SecretsManager.
 */
import { existsSync } from 'fs';
import { assertSynchronousJudgmentGuard } from '@goodvibes/judgment/decisions';
import { Secret } from '../security/secret.js';
import { SecretStoreUnreadableError } from './secrets-keyfile.js';
import { decodeLiteralSecret, encodeLiteralSecret, shouldStoreAsLiteral } from './secret-literal-codec.js';
import { describeCredentialScope } from './credential-scope-registry.js';
import type { SecretScope, SecretStorageMedium, SecretStorePath } from './secrets-store-paths.js';
import { deletionFileObservation, type SecretFileStore } from './secrets-file-store.js';
import {
  SecretWriteCommittedError,
  resolveSecretDeleteScope,
  resolveSecretWriteScope,
  secretWriteScopeWasOverridden,
  type SecretDeleteOptions,
  type SecretDeletion,
  type SecretStorageMode,
  type SecretWriteOptions,
  type SecretWriteTransition,
  type SecretWriteTransitionFacts,
  type WriteScopeEntries,
} from './secrets-types.js';
import { logger } from '../utils/logger.js';
import { summarizeError } from '../utils/error-display.js';

export interface SecretMutationHost {
  readonly fileStore: SecretFileStore;
  readonly getPolicy: () => SecretStorageMode;
  readonly getCredentialMutationState: () => Readonly<{ generation: number; pending: boolean }>;
  readonly isExactPendingMutation: (key: string) => boolean;
  readonly withCredentialMutation: <T>(key: string, operation: () => Promise<T>) => Promise<T>;
  readonly bumpGeneration: () => void;
  readonly resolveLocalSecretSync: (key: string) =>
    | { readonly state: 'resolved'; readonly value: Secret }
    | { readonly state: 'absent' | 'unsupported' };
  readonly approveProjectWrite: (target: SecretStorePath, keys: readonly string[]) => void;
  readonly notifyChanged: (key: string) => void;
}

function defaultWriteMedium(policy: SecretStorageMode): SecretStorageMedium {
  return policy === 'plaintext_allowed' ? 'plaintext' : 'secure';
}

export class SecretMutator {
  private readonly writeTransitions = new WeakMap<
    SecretWriteTransition,
    { readonly assertCurrent: () => void; readonly facts: () => SecretWriteTransitionFacts }
  >();

  constructor(private readonly host: SecretMutationHost) {}

  assertWriteTransition(transition: SecretWriteTransition): void {
    const record = this.writeTransitions.get(transition);
    if (!record) throw new Error('Secret write transition is not authentic.');
    record.assertCurrent();
  }

  inspectWriteTransition(transition: SecretWriteTransition): SecretWriteTransitionFacts {
    this.assertWriteTransition(transition);
    return this.writeTransitions.get(transition)!.facts();
  }

  /**
   * The stores a write locks: its target first, then the optional other store
   * of the same scope it may touch (the plaintext fallback of a secure write,
   * or the secure store a plaintext write removes an older copy from).
   */
  private writeStorePaths(scope: SecretScope, medium: SecretStorageMedium, policy: SecretStorageMode): string[] {
    const target = this.host.fileStore.resolveWriteTarget(scope, medium);
    if (!target.secure) return [target.path, this.host.fileStore.resolveWriteTarget(scope, 'secure').path];
    return [target.path, ...(policy === 'preferred_secure' ? [this.host.fileStore.resolveWriteTarget(scope, 'plaintext').path] : [])];
  }

  async getOrCreateDaemonSecret(key: string, create: () => string, assertCurrent?: () => void): Promise<Secret> {
    const guard = () => {
      assertSynchronousJudgmentGuard(assertCurrent, () => new Error('Daemon key ownership must be checked synchronously.'));
    };
    guard();
    const policy = this.host.getPolicy();
    const paths = this.writeStorePaths('daemon', 'secure', policy);
    return this.host.fileStore.withStoreMutations(paths, () => {
      guard();
      if (this.host.getPolicy() !== policy) throw new Error('Secret storage policy changed during acquisition');
      const current = this.host.resolveLocalSecretSync(key);
      if (current.state === 'unsupported') throw new Error('Daemon key material is unavailable; existing material was preserved.');
      if (current.state === 'resolved') return current.value;
      const value = create();
      guard();
      this.host.bumpGeneration();
      try {
        this.writeOwned(key, value, { scope: 'daemon', medium: 'secure' }, assertCurrent ? { beforeWrite: guard, committed: () => {} } : undefined);
      } finally {
        this.host.bumpGeneration();
      }
      return Secret.of(value, key);
    }, paths.slice(1), guard);
  }

  async writeValue(key: string, value: string, options: SecretWriteOptions): Promise<void> {
    const assertCurrent = options.assertCurrent;
    const current = () => {
      assertSynchronousJudgmentGuard(assertCurrent, () => new Error('Secret write ownership must be checked synchronously.'));
    };
    current();
    const scope = resolveSecretWriteScope(key, options.scope);
    const policy = this.host.getPolicy();
    const medium = options.medium ?? defaultWriteMedium(policy);
    if (policy === 'require_secure' && medium === 'plaintext') throw new Error('Secret policy require_secure forbids plaintext persistence');
    const paths = this.writeStorePaths(scope, medium, policy);
    const effect = options.effect;
    if (!effect) {
      await this.host.withCredentialMutation(key, () => this.host.fileStore.withStoreMutations(paths, () => {
        current();
        if (this.host.getPolicy() !== policy) throw new Error('Secret storage policy changed during acquisition');
        this.writeOwned(key, value, { ...options, medium });
      }, paths.slice(1)));
      return;
    }
    const before = this.host.getCredentialMutationState();
    if (before.pending) throw new Error('Credential owner is busy.');
    const observed = [...new Set([...paths, this.host.fileStore.keyFilePath])].map(path => ({ path, stamp: deletionFileObservation(path).stamp }));
    let phase: 'prepared' | 'pending' | 'committed' | 'failed' = 'prepared';
    const transition = Object.freeze({}) as SecretWriteTransition;
    const assertTransition = () => {
      const state = this.host.getCredentialMutationState();
      const offset = phase === 'pending' ? 1 : phase === 'committed' ? 2 : 0;
      if (phase === 'failed' || this.host.getPolicy() !== policy || state.generation !== before.generation + offset
        || (phase === 'pending' ? !this.host.isExactPendingMutation(key) : state.pending)) throw new Error('Secret write owner changed.');
      for (const item of observed) if (deletionFileObservation(item.path).stamp !== item.stamp) throw new Error('Secret write destination changed.');
    };
    this.writeTransitions.set(transition, {
      assertCurrent: assertTransition,
      facts: () => Object.freeze({ key, scope, paths: Object.freeze([...paths]), beforeGeneration: before.generation, phase: phase as 'prepared' | 'pending' | 'committed' }),
    });
    let published = false;
    try {
      assertTransition();
      const owner = effect(transition), assertEffect = owner.assertCurrent, committed = owner.committed;
      const checkEffect = () => {
        assertSynchronousJudgmentGuard(assertEffect, () => new Error('Secret write effect ownership must be synchronous.'));
      };
      checkEffect(); assertTransition();
      phase = 'pending';
      await this.host.withCredentialMutation(key, () => {
        assertTransition(); checkEffect(); assertTransition();
        return this.host.fileStore.withStoreMutations(paths, () => {
          // Intent and its invalidation notifications already happened. Only this
          // exact +1 mutation may remain pending; listeners cannot add a rival.
          assertTransition(); checkEffect(); assertTransition();
          this.writeOwned(key, value, { scope, medium }, {
            beforeWrite: () => { assertTransition(); checkEffect(); assertTransition(); },
            committed: () => { published = true; for (const item of observed) item.stamp = deletionFileObservation(item.path).stamp; },
          });
        }, paths.slice(1));
      });
      phase = 'committed'; assertTransition();
      // Receipt is consumed only after the matching settlement generation.
      assertSynchronousJudgmentGuard(committed, () => new Error('Secret write settlement must be synchronous.'));
    } catch (error) {
      phase = 'failed';
      if (published) throw new SecretWriteCommittedError();
      throw error;
    }
  }

  private writeOwned(
    key: string,
    value: string,
    options: SecretWriteOptions,
    effect?: { readonly beforeWrite: () => void; readonly committed: () => void },
  ): void {
    const policy = this.host.getPolicy();
    const medium = options.medium ?? defaultWriteMedium(policy);
    const scope = resolveSecretWriteScope(key, options.scope);
    if (secretWriteScopeWasOverridden(key, options.scope)) {
      // Disclosed, not silent: the caller asked for one home and the credential
      // went to another, and it did so because the other one is the only home
      // the daemon reads. See resolveSecretWriteScope.
      logger.info('SecretsManager: daemon-owned credential filed in the daemon tier', {
        key,
        requestedScope: options.scope,
        actualScope: scope,
        reason: describeCredentialScope(key),
      });
    }

    if (policy === 'require_secure' && medium === 'plaintext') {
      throw new Error('Secret policy require_secure forbids plaintext persistence');
    }

    const { fileStore } = this.host;
    const target = fileStore.resolveWriteTarget(scope, medium);
    const existing = fileStore.readStoreForWrite(target);
    const replacesSecureCopy = target.secure && Object.hasOwn(existing, key);
    // A credential whose text merely looks like a reference (`op://…`, a JSON
    // ref) is stored wrapped, so every read hands back the credential instead of
    // running a password-manager command; `goodvibes://secrets/…` stays a pointer.
    const stored = shouldStoreAsLiteral(value) ? encodeLiteralSecret(value) : value;
    existing[key] = stored;
    // Reads consult a scope's secure store before its plaintext one, so a
    // plaintext write removes this key's secure copy in the same scope, or is
    // refused before anything is written when that copy cannot be removed.
    const secureCopy = target.secure ? null : this.#secureCopyToRemove(key, scope);

    try {
      effect?.beforeWrite();
      if (target.secure) {
        fileStore.writeEncryptedFile(target.path, existing);
      } else {
        fileStore.writePlaintextFile(target.path, existing);
      }
      if (secureCopy) {
        try { fileStore.writeEncryptedFile(secureCopy.path, secureCopy.values); } catch (error) {
          throw new Error(
            `Secret ${key} was written to ${target.path}, but its old secure copy in ${secureCopy.path} could not be removed (${summarizeError(error)}), so the old value is still the one read. Fix the secure store and set ${key} again.`,
            { cause: error },
          );
        }
      }
      effect?.committed();
      logger.debug('SecretsManager: stored secret', { key, source: target.source });
      this.host.approveProjectWrite(target, [key]);
      this.host.notifyChanged(key);
      return;
    } catch (error) {
      if (policy === 'preferred_secure' && target.secure && !(error instanceof SecretStoreUnreadableError)) {
        const fallback = fileStore.resolveWriteTarget(scope, 'plaintext');
        if (!fileStore.hasOwnedMutationPath(fallback.path)) throw error;
        // Reads consult the secure store before the plaintext one, so a plaintext
        // copy written beside an existing secure copy would be saved but never
        // read, leaving the old (possibly rotated-out) credential in force.
        if (replacesSecureCopy) {
          throw new Error(
            `Secret ${key} was not changed: the secure store write failed (${summarizeError(error)}) and a plaintext fallback would be ignored while the old secure copy exists. Fix the secure store and retry.`,
            { cause: error },
          );
        }
        const fallbackExisting = fileStore.readStoreForWrite(fallback);
        fallbackExisting[key] = stored;
        effect?.beforeWrite();
        fileStore.writePlaintextFile(fallback.path, fallbackExisting);
        effect?.committed();
        this.host.approveProjectWrite(fallback, [key]);
        logger.warn('SecretsManager: secure write failed, fell back to plaintext', {
          key,
          path: fallback.path,
          error: summarizeError(error),
        });
        this.host.notifyChanged(key);
        return;
      }
      throw error;
    }
  }

  /**
   * For a plaintext write of `key` in `scope`: the same scope's secure store
   * without `key` when it holds a copy (to be written after the plaintext one),
   * or null when it holds none. Throws, before anything is written, when that
   * store cannot be read or was not locked for this write, since its copy would
   * still be read in place of the new value.
   */
  #secureCopyToRemove(key: string, scope: SecretScope): { readonly path: string; readonly values: Record<string, string> } | null {
    const { fileStore } = this.host;
    const secure = fileStore.resolveWriteTarget(scope, 'secure');
    const refuse = (why: string, cause?: unknown): Error => new Error(
      `Secret ${key} was not changed: ${why}, and a secure copy there is read before the plaintext one. Fix the secure store and retry.`,
      cause === undefined ? undefined : { cause },
    );
    let values: Record<string, string>;
    try { values = fileStore.readStoreForWrite(secure); } catch (error) {
      throw refuse(`the secure store at ${secure.path} cannot be read (${summarizeError(error)})`, error);
    }
    if (!Object.hasOwn(values, key)) return null;
    if (!fileStore.hasOwnedMutationPath(secure.path)) throw refuse(`the secure store at ${secure.path} could not be locked to remove the old secure copy`);
    delete values[key];
    return { path: secure.path, values };
  }

  async deleteWithReceipt(key: string, options: SecretDeleteOptions): Promise<readonly SecretDeletion[]> {
    const { fileStore } = this.host;
    const scopeFilter = resolveSecretDeleteScope(key, options.scope);
    const targets = fileStore.getAllCandidateStores().filter((candidate) => {
      if (scopeFilter && candidate.scope !== scopeFilter) return false;
      if (options.medium && (options.medium === 'secure') !== candidate.secure) return false;
      return existsSync(candidate.path) && fileStore.storeContainsKey(candidate, key);
    });
    if (targets.length === 0) return [];
    return await this.host.withCredentialMutation(
      key,
      () => fileStore.withStoreMutations(targets.map(target => target.path), () => this.deleteOwned(key, targets)),
    );
  }

  async deleteWriteScopeEntry(key: string, scope: SecretScope): Promise<void> {
    const { fileStore } = this.host;
    const targets = (['secure', 'plaintext'] as const)
      .map((medium) => fileStore.resolveWriteTarget(scope, medium))
      .filter((candidate) => existsSync(candidate.path) && fileStore.storeContainsKey(candidate, key));
    if (targets.length === 0) return;
    await this.host.withCredentialMutation(
      key,
      () => fileStore.withStoreMutations(targets.map(target => target.path), () => this.deleteFromScopeOwned(key, targets)),
    );
  }

  async restoreWriteScopeEntriesIf(
    key: string,
    scope: SecretScope,
    wrote: string,
    previous: WriteScopeEntries,
  ): Promise<'restored' | 'unchanged' | 'newer'> {
    const { fileStore } = this.host;
    const targets = (['secure', 'plaintext'] as const).map((medium) => ({ medium, target: fileStore.resolveWriteTarget(scope, medium) }));
    return this.host.withCredentialMutation(key, () => fileStore.withStoreMutations(targets.map(({ target }) => target.path), () => {
      const now = targets.map(({ medium, target }) => ({ medium, target, values: fileStore.readStoreForWrite(target) }));
      // The entries are compared and written back as stored, inside the store.
      const prior = { secure: previous.secure?.reveal('store-write') ?? null, plaintext: previous.plaintext?.reveal('store-write') ?? null };
      const held = (values: Record<string, string>): string | null => (Object.hasOwn(values, key) ? values[key]! : null);
      const moved = now.filter(({ medium, values }) => held(values) !== prior[medium]);
      if (moved.length === 0) return 'unchanged' as const;
      // Every medium that differs from before must hold exactly what this caller wrote; anything else is another writer's.
      const ours = (value: string | null): boolean => value !== null && (value === wrote || decodeLiteralSecret(value) === wrote);
      if (!moved.every(({ values }) => ours(held(values)))) return 'newer' as const;
      let changed = false;
      try {
        for (const { medium, target, values } of now) {
          const before = prior[medium];
          const current = Object.hasOwn(values, key) ? values[key]! : null;
          if (current === before) continue;
          // eslint-disable-next-line @typescript-eslint/no-dynamic-delete
          if (before === null) delete values[key];
          else values[key] = before;
          if (target.secure) fileStore.writeEncryptedFile(target.path, values);
          else fileStore.writePlaintextFile(target.path, values);
          changed = true;
        }
      } finally {
        if (changed) this.host.notifyChanged(key);
      }
      return 'restored' as const;
    }, [targets[1]!.target.path]));
  }

  private deleteOwned(key: string, targets: readonly SecretStorePath[]): readonly SecretDeletion[] {
    const { fileStore } = this.host;
    let removed = false;
    const deletions: SecretDeletion[] = [];
    try {
      for (const target of targets) {
        const current = target.secure
          ? fileStore.readEncryptedFile(target.path)
          : fileStore.readPlaintextFile(target.path);
        if (!current || !Object.hasOwn(current, key)) continue;
        const values = Object.assign(Object.create(null) as Record<string, string>, current);
        // eslint-disable-next-line @typescript-eslint/no-dynamic-delete
        delete values[key];
        if (target.secure) fileStore.writeEncryptedFile(target.path, values);
        else fileStore.writePlaintextFile(target.path, values);
        logger.debug('SecretsManager: deleted secret', { key, source: target.source });
        removed = true;
        deletions.push({ scope: target.scope, medium: target.secure ? 'secure' : 'plaintext', source: target.source });
      }
    } finally {
      // A later store failing must not leave listeners holding a credential an earlier store already lost.
      if (removed) this.host.notifyChanged(key);
    }
    return deletions;
  }

  private deleteFromScopeOwned(key: string, targets: readonly SecretStorePath[]): void {
    const { fileStore } = this.host;
    let removed = false;
    try {
      for (const target of targets) {
        const current = target.secure ? fileStore.readEncryptedFile(target.path) : fileStore.readPlaintextFile(target.path);
        if (!current || !Object.hasOwn(current, key)) continue;
        const values = Object.assign(Object.create(null) as Record<string, string>, current);
        // eslint-disable-next-line @typescript-eslint/no-dynamic-delete
        delete values[key];
        if (target.secure) fileStore.writeEncryptedFile(target.path, values);
        else fileStore.writePlaintextFile(target.path, values);
        logger.debug('SecretsManager: removed one tier copy', { key, source: target.source });
        removed = true;
      }
    } finally {
      if (removed) this.host.notifyChanged(key);
    }
  }
}
