/**
 * Prepared, exact-scope secret deletion transactions for SecretsManager.
 */
import { writeJsonFileAtomic } from '../utils/atomic-json-store.js';
import {
  SECRETS_STORE_FORMAT_VERSION,
  decryptStore as decrypt,
  encryptStore as encrypt,
  type EncryptedStoreEnvelope,
} from './secrets-keyfile.js';
import type { SecretScope } from './secrets-store-paths.js';
import type { PreparedConfigMutationReceipt } from './prepared-mutation.js';
import type {
  PreparedScopedSecretDeletion,
  PreparedScopedSecretDeletionFacts,
  SecretStorageMode,
} from './secrets-types.js';
import { deletionFileObservation, type SecretFileStore } from './secrets-file-store.js';

interface ScopedDeletionRecord {
  readonly facts: PreparedScopedSecretDeletionFacts;
  readonly generation: number;
  readonly policy: SecretStorageMode;
  readonly observations: readonly { path: string; stamp: string }[];
  readonly publications: readonly { path: string; payload: unknown }[];
  spent: boolean;
  completed?: { generation: number; observations: readonly { path: string; stamp: string }[] };
}

export interface ScopedDeletionHost {
  readonly fileStore: SecretFileStore;
  readonly getPolicy: () => SecretStorageMode;
  readonly getCredentialMutationState: () => Readonly<{ generation: number; pending: boolean }>;
  readonly getGeneration: () => number;
  readonly hasAnyPendingMutations: () => boolean;
  readonly isExactPendingMutation: (key: string) => boolean;
  readonly beginDirectMutation: (key: string) => void;
  readonly endDirectMutation: (key: string) => void;
  readonly notifyChanged: (key: string) => void;
}

export class ScopedSecretDeletionManager {
  private readonly preparedScopedDeletions = new WeakMap<PreparedScopedSecretDeletion, ScopedDeletionRecord>();

  constructor(private readonly host: ScopedDeletionHost) {}

  /** Exact physical scope only. Capture never resolves refs, repairs stores or creates a keyfile. */
  prepareScopedDeletion(key: string, scope: SecretScope): PreparedScopedSecretDeletion {
    if (!key || !['project', 'user', 'daemon'].includes(scope)) throw new Error('Invalid scoped secret deletion.');
    const state = this.host.getCredentialMutationState();
    if (state.pending) throw new Error('Credential owner is busy.');
    const policy = this.host.getPolicy();
    const { fileStore } = this.host;
    const targets = [fileStore.resolveWriteTarget(scope, 'secure'), fileStore.resolveWriteTarget(scope, 'plaintext')];
    const observations: { path: string; stamp: string }[] = [];
    const publications: { path: string; payload: unknown }[] = [];
    const keyObservation = deletionFileObservation(fileStore.keyFilePath);
    observations.push({ path: fileStore.keyFilePath, stamp: keyObservation.stamp });
    for (const target of targets) {
      const observed = deletionFileObservation(target.path); observations.push({ path: target.path, stamp: observed.stamp });
      if (observed.raw === null) continue;
      const parsed = JSON.parse(observed.raw) as Record<string, unknown>;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Secret store unavailable.');
      let values: Record<string, string>; let encryptionKey: Buffer | undefined;
      if (target.secure) {
        if (parsed.version !== SECRETS_STORE_FORMAT_VERSION || !keyObservation.raw || !/^[0-9a-f]{64}$/i.test(keyObservation.raw.trim())) throw new Error('Secret store unavailable.');
        encryptionKey = Buffer.from(keyObservation.raw.trim(), 'hex');
        values = JSON.parse(decrypt(parsed as unknown as EncryptedStoreEnvelope, encryptionKey)) as Record<string, string>;
      } else values = ('version' in parsed && 'secrets' in parsed ? parsed.secrets : parsed) as Record<string, string>;
      if (!values || typeof values !== 'object' || Array.isArray(values)) throw new Error('Secret store unavailable.');
      if (!Object.hasOwn(values, key)) continue;
      const next = { ...values }; delete next[key];
      let payload: unknown = { version: 1, secrets: next };
      if (encryptionKey) {
        const encrypted = encrypt(JSON.stringify(next), encryptionKey);
        payload = encrypted;
      }
      publications.push({ path: target.path, payload });
    }
    const handle = Object.freeze({}) as PreparedScopedSecretDeletion;
    const facts = Object.freeze({ operation: 'delete' as const, key, scope, destinations: Object.freeze(publications.map(item => Object.freeze({ path: item.path, operation: 'remove' as const, tier: scope }))) });
    this.preparedScopedDeletions.set(handle, { facts, generation: state.generation, policy, observations, publications, spent: false });
    this.assertPreparedScopedDeletion(handle); return handle;
  }

  inspectPreparedScopedDeletion(handle: PreparedScopedSecretDeletion): PreparedScopedSecretDeletionFacts {
    const entry = this.preparedScopedDeletions.get(handle); if (!entry) throw new Error('Secret deletion is not authentic.'); return entry.facts;
  }

  assertPreparedScopedDeletion(handle: PreparedScopedSecretDeletion): void {
    const entry = this.preparedScopedDeletions.get(handle);
    if (!entry || entry.spent || this.host.getCredentialMutationState().pending || this.host.getGeneration() !== entry.generation || this.host.getPolicy() !== entry.policy) throw new Error('Secret deletion is stale.');
    for (const observation of entry.observations) if (deletionFileObservation(observation.path).stamp !== observation.stamp) throw new Error('Secret deletion store changed.');
  }

  /** Acquire the captured file namespace outside the synchronous final owner boundary. */
  async withPreparedScopedDeletion<T>(
    handle: PreparedScopedSecretDeletion,
    operation: (finish: (assertCurrent: () => void) => PreparedConfigMutationReceipt) => T,
  ): Promise<T> {
    this.assertPreparedScopedDeletion(handle);
    const entry = this.preparedScopedDeletions.get(handle)!; entry.spent = true;
    const { fileStore } = this.host;
    return fileStore.withStoreMutations(entry.publications.map(item => item.path), () => {
      let consumed = false; let active = true;
      try {
        return operation((assertCurrent) => {
          if (!active || consumed) throw new Error('Secret deletion is spent.'); consumed = true;
          const completedPaths: string[] = []; let uncertainPath: string | undefined;
          const observations = entry.observations.map(item => ({ ...item }));
          let begun = false;
          try {
            assertCurrent();
            if (this.host.getGeneration() !== entry.generation || this.host.hasAnyPendingMutations() || this.host.getPolicy() !== entry.policy) throw new Error('Credential owner changed.');
            this.host.beginDirectMutation(entry.facts.key);
            begun = true;
            const current = () => {
              assertCurrent();
              if (this.host.getGeneration() !== entry.generation + 1 || !this.host.isExactPendingMutation(entry.facts.key) || this.host.getPolicy() !== entry.policy) throw new Error('Credential owner changed.');
              for (const observation of observations) if (deletionFileObservation(observation.path).stamp !== observation.stamp) throw new Error('Secret deletion store changed.');
            };
            current();
            for (const publication of entry.publications) {
              current();
              writeJsonFileAtomic(publication.path, publication.payload, { mode: 0o600, durable: true, cleanupStaleTemps: false });
              fileStore.noteOwnWrite(publication.path);
              completedPaths.push(publication.path);
              observations.find(item => item.path === publication.path)!.stamp = deletionFileObservation(publication.path).stamp;
            }
          } catch {
            uncertainPath = entry.publications[completedPaths.length]?.path;
            return Object.freeze({ status: completedPaths.length ? 'partial' : 'unknown', completedPaths: Object.freeze(completedPaths), ...(uncertainPath ? { uncertainPath } : {}) });
          } finally {
            if (begun) this.host.endDirectMutation(entry.facts.key);
            if (completedPaths.length) { try { this.host.notifyChanged(entry.facts.key); } catch { /* Receipt stays truthful. */ } }
          }
          entry.completed = { generation: entry.generation + 2, observations };
          return Object.freeze({ status: 'committed', completedPaths: Object.freeze(completedPaths) });
        });
      } finally { active = false; }
    });
  }

  /** Restriction-only post-effect fence; never re-captures a changed credential as this plan's effect. */
  assertCompletedScopedDeletion(handle: PreparedScopedSecretDeletion): void {
    const entry = this.preparedScopedDeletions.get(handle); const completed = entry?.completed;
    if (!entry || !completed || this.host.getGeneration() !== completed.generation || this.host.hasAnyPendingMutations() || this.host.getPolicy() !== entry.policy) throw new Error('Completed secret deletion changed.');
    for (const observation of completed.observations) if (deletionFileObservation(observation.path).stamp !== observation.stamp) throw new Error('Completed secret deletion store changed.');
  }
}
