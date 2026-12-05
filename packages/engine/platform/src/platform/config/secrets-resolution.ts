/**
 * Secret lookup, reference resolution, local snapshots, project-store
 * approvals, and storage inspection for SecretsManager.
 */
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { existsSync } from 'fs';
import { Secret } from '../security/secret.js';
import { SecretStoreUnreadableError } from './secrets-keyfile.js';
import { decodeLiteralSecret, shouldStoreAsLiteral } from './secret-literal-codec.js';
import {
  getSecretRefSource,
  isSecretRefInput,
  normalizeSecretRef,
  resolveSecretRef,
  type SecretProviderHostConfig,
} from './secret-refs.js';
import type { ProjectSecretApprovals } from './project-secret-approvals.js';
import type { SecretScope, SecretStorePath } from './secrets-store-paths.js';
import type { SecretFileStore } from './secrets-file-store.js';
import {
  COMMAND_BACKED_SOURCES,
  DECLARED_PROVIDER_ENV_NAMES,
  ownEnvValue,
  type ConfirmedProjectSecret,
  type SecretRecord,
  type SecretStorageMode,
  type SecretStorageReview,
  type WriteScopeEntries,
} from './secrets-types.js';
import { logger } from '../utils/logger.js';
import { summarizeError } from '../utils/error-display.js';

/**
 * The longest a value resolved from a password-manager reference is served
 * without asking the manager again: one command per credential per window,
 * and a key rotated in the manager is in use within it.
 */
const RESOLVED_REFERENCE_MAX_AGE_MS = 10 * 60_000;

export interface SecretResolverHost {
  readonly fileStore: SecretFileStore;
  readonly approvals: ProjectSecretApprovals;
  readonly globalHome: string;
  readonly diagnosticMode: 'default' | 'structural' | undefined;
  readonly getPolicy: () => SecretStorageMode;
  readonly getRevision: () => number;
  readonly getGeneration: () => number;
  readonly hasPendingMutation: (key: string) => boolean;
  readonly getSecretProviderHostConfig: () => SecretProviderHostConfig | undefined;
  readonly onConfirmProjectSecret: (key: string) => void;
}

export class SecretResolver {
  // Private, bounded observations: revisions name this owner's actual lookup
  // results. Credential bytes never become a public identity or persisted key.
  readonly #credentialSnapshotOwner = randomUUID();
  #credentialSnapshotSequence = 0;
  readonly #credentialSnapshots = new Map<string, { readonly chain: readonly unknown[]; readonly revision: string }>();
  readonly #reportedUnconfirmed = new Set<string>();
  /**
   * Values of references that run a password-manager command, resolved once per
   * credential revision. Any set, delete, import or store change clears them,
   * a reader that saw the value refused clears them
   * ({@link releaseResolvedReferences}), and each is held at most
   * {@link RESOLVED_REFERENCE_MAX_AGE_MS}, so a key rotated in the password
   * manager is picked up even by a reader that cannot tell a refusal apart.
   */
  readonly #resolvedReferences = new Map<string, { readonly value: string; readonly at: number }>();
  /** Command-backed resolutions still running, by the same key; a credential change drops them so later reads start afresh. */
  readonly #inFlightReferences = new Map<string, Promise<string | null>>();

  constructor(private readonly host: SecretResolverHost) {}

  clearOnInvalidation(): void {
    this.#credentialSnapshots.clear();
    this.#resolvedReferences.clear();
    this.#inFlightReferences.clear();
  }

  clearOnClose(): void {
    this.#resolvedReferences.clear();
  }

  releaseResolvedReferences(key?: string): void {
    if (key === undefined) { this.#resolvedReferences.clear(); return; }
    for (const cacheKey of [...this.#resolvedReferences.keys()]) {
      if (cacheKey.startsWith(`${key}\0`)) this.#resolvedReferences.delete(cacheKey);
    }
  }

  private getReadOrder(): SecretStorePath[] {
    return this.host.fileStore.getReadOrder(this.host.getPolicy() !== 'require_secure');
  }

  /**
   * True unless `target` is this project's store and `key` in it was not
   * confirmed with this stored value (a value changed since, a pointer
   * included, is unconfirmed again).
   */
  isUsable(target: SecretStorePath, key: string, storedValue: unknown, report = false): boolean {
    if (target.scope !== 'project') return true;
    if (typeof storedValue === 'string' && this.host.approvals.isApproved(target.path, key, storedValue)) return true;
    const id = `${target.path}\0${key}`;
    if (report && !this.#reportedUnconfirmed.has(id)) {
      this.#reportedUnconfirmed.add(id);
      logger.warn('SecretsManager: a key in this project\'s secret store is not used until you confirm it', {
        key, path: target.path, next: `"Use a secret from this project's store" on ${key} (Permissions and safety, Secrets), or store it for all your projects`,
      });
    }
    return false;
  }

  approveProjectWrite(target: SecretStorePath, keys: readonly string[]): void {
    if (target.scope !== 'project' || keys.length === 0) return;
    try {
      // Bound to the values as this program just stored them.
      const stored = (target.secure
        ? this.host.fileStore.readEncryptedFile(target.path)
        : this.host.fileStore.readPlaintextFile(target.path)) ?? {};
      const values: Record<string, string> = {};
      for (const key of keys) if (typeof stored[key] === 'string') values[key] = stored[key]!;
      this.host.approvals.approve(target.path, values);
    } catch (error) {
      logger.warn('SecretsManager: stored in the project store, but the confirmation could not be recorded; confirm it with "Use a secret from this project\'s store" (Permissions and safety, Secrets)', {
        keys, path: target.path, error: summarizeError(error),
      });
    }
  }

  confirmProjectSecret(key: string): readonly ConfirmedProjectSecret[] {
    const confirmed: ConfirmedProjectSecret[] = [];
    for (const candidate of this.host.fileStore.getAllCandidateStores()) {
      if (candidate.scope !== 'project') continue;
      const values = candidate.secure
        ? this.host.fileStore.readEncryptedFile(candidate.path)
        : this.host.fileStore.readPlaintextFile(candidate.path);
      if (!values || !Object.hasOwn(values, key) || typeof values[key] !== 'string') continue;
      const value = values[key]!;
      this.host.approvals.approve(candidate.path, { [key]: value });
      const pointer = decodeLiteralSecret(value) === null && isSecretRefInput(value) ? value : undefined;
      confirmed.push({ path: candidate.path, ...(pointer !== undefined ? { pointsAt: pointer } : {}) });
    }
    if (confirmed.length) {
      this.host.onConfirmProjectSecret(key);
    }
    return confirmed;
  }

  async get(key: string): Promise<Secret | null> {
    const value = await this.getInternal(key, new Set([key]));
    return value === null ? null : Secret.of(value, key);
  }

  async getStored(key: string): Promise<Secret | null> {
    for (const path of this.getReadOrder()) {
      const result = path.secure
        ? this.host.fileStore.readEncryptedStore(path.path)
        : this.host.fileStore.readPlaintextStore(path.path);
      if (result.status === 'unreadable') {
        throw new SecretStoreUnreadableError(`The secrets store at ${path.path} exists but cannot be read (${result.reason}).`, result.reason);
      }
      if (result.status !== 'ok' || !Object.hasOwn(result.secrets, key) || !this.isUsable(path, key, result.secrets[key])) continue;
      const stored = result.secrets[key];
      if (typeof stored !== 'string') continue;
      return Secret.of(decodeLiteralSecret(stored) ?? stored, key);
    }
    return null;
  }

  resolveLocalSecretSync(key: string):
    | { readonly state: 'resolved'; readonly value: Secret }
    | { readonly state: 'absent' | 'unsupported' } {
    const capture = (value: unknown): ReturnType<SecretResolver['resolveLocalSecretSync']> => {
      if (typeof value !== 'string') return { state: 'unsupported' };
      const literal = decodeLiteralSecret(value);
      if (literal !== null) return { state: 'resolved', value: Secret.of(literal, key) };
      return isSecretRefInput(value) ? { state: 'unsupported' } : { state: 'resolved', value: Secret.of(value, key) };
    };
    const envValue = ownEnvValue(key);
    if (envValue !== undefined) return capture(envValue);
    if (this.host.hasPendingMutation(key)) return { state: 'unsupported' };
    for (const path of this.getReadOrder()) {
      const result = path.secure
        ? this.host.fileStore.readEncryptedStore(path.path)
        : this.host.fileStore.readPlaintextStore(path.path);
      if (result.status === 'unreadable') return { state: 'unsupported' };
      if (result.status === 'ok' && Object.hasOwn(result.secrets, key) && this.isUsable(path, key, result.secrets[key])) return capture(result.secrets[key]);
    }
    return { state: 'absent' };
  }

  resolveLocalCredentialSnapshot(key: string):
    | { readonly state: 'resolved'; readonly value: Secret; readonly revision: string }
    | { readonly state: 'absent'; readonly revision: string }
    | { readonly state: 'unsupported'; readonly reason: string } {
    const chain: unknown[] = [this.host.getPolicy(), this.host.getGeneration()];
    const seen = new Set<string>();
    const revision = () => {
      const previous = this.#credentialSnapshots.get(key);
      if (previous && isDeepStrictEqual(previous.chain, chain)) return previous.revision;
      // Eviction can only retire an old observation, never admit stale state.
      if (this.#credentialSnapshots.size >= 128) this.#credentialSnapshots.clear();
      const value = `${this.#credentialSnapshotOwner}:${(++this.#credentialSnapshotSequence).toString(36)}`;
      this.#credentialSnapshots.set(key, { chain, revision: value });
      return value;
    };
    let current = key;
    // A pointer read from a project store is followed only inside that same
    // store: a checkout cannot name the user's own credentials or environment.
    let within: SecretStorePath | null = null;
    for (let depth = 0; depth < 32; depth++) {
      if (seen.has(current)) return { state: 'unsupported', reason: 'stored references form a loop' };
      if (this.host.hasPendingMutation(current)) return { state: 'unsupported', reason: 'write pending' };
      if (within === null && ownEnvValue(current) !== undefined) return { state: 'unsupported', reason: 'set in the environment' };
      seen.add(current);
      let value: string | undefined;
      let from: SecretStorePath | undefined;
      for (const path of within ? [within] : this.getReadOrder()) {
        const result = path.secure
          ? this.host.fileStore.readEncryptedStore(path.path)
          : this.host.fileStore.readPlaintextStore(path.path);
        if (result.status === 'unreadable') return { state: 'unsupported', reason: 'store unreadable' };
        const found = result.status === 'ok' && Object.hasOwn(result.secrets, current) && this.isUsable(path, current, result.secrets[current]);
        chain.push([current, path.path, path.secure, found]);
        if (found) { value = result.secrets[current]; from = path; break; }
      }
      if (from?.scope === 'project') within = from;
      if (value === undefined) {
        return depth === 0 ? { state: 'absent', revision: revision() } : { state: 'unsupported', reason: 'stored reference names a secret that is not stored' };
      }
      if (typeof value !== 'string') return { state: 'unsupported', reason: 'stored value is not text' };
      chain.push(value);
      const literal = decodeLiteralSecret(value);
      if (literal !== null) return { state: 'resolved', value: Secret.of(literal, key), revision: revision() };
      if (!isSecretRefInput(value)) return { state: 'resolved', value: Secret.of(value, key), revision: revision() };
      const ref = normalizeSecretRef(value);
      if (!ref || ref.source !== 'goodvibes') return { state: 'unsupported', reason: 'held by an external secret provider' };
      current = ref.id;
    }
    return { state: 'unsupported', reason: 'stored references nest too deeply' };
  }

  async getFromScope(key: string, scope: SecretScope): Promise<Secret | null> {
    for (const path of this.host.fileStore.getAllCandidateStores()) {
      if (path.scope !== scope) continue;
      const values = path.secure
        ? this.host.fileStore.readEncryptedFile(path.path)
        : this.host.fileStore.readPlaintextFile(path.path);
      if (values !== null && Object.hasOwn(values, key)) {
        const value = values[key];
        return value === undefined ? null : Secret.of(value, key);
      }
    }
    return null;
  }

  async getWriteScopeEntry(key: string, scope: SecretScope): Promise<Secret | null> {
    for (const medium of ['secure', 'plaintext'] as const) {
      const target = this.host.fileStore.resolveWriteTarget(scope, medium);
      const result = target.secure
        ? this.host.fileStore.readEncryptedStore(target.path)
        : this.host.fileStore.readPlaintextStore(target.path);
      if (result.status === 'unreadable') {
        throw new SecretStoreUnreadableError(`The secrets store at ${target.path} exists but cannot be read (${result.reason}).`);
      }
      if (result.status === 'ok' && Object.hasOwn(result.secrets, key)) {
        const stored = result.secrets[key];
        return stored === undefined ? null : Secret.of(stored, key);
      }
    }
    return null;
  }

  async readWriteScopeEntries(key: string, scope: SecretScope): Promise<WriteScopeEntries> {
    const entries: { secure: Secret | null; plaintext: Secret | null } = { secure: null, plaintext: null };
    for (const medium of ['secure', 'plaintext'] as const) {
      const target = this.host.fileStore.resolveWriteTarget(scope, medium);
      const result = target.secure
        ? this.host.fileStore.readEncryptedStore(target.path)
        : this.host.fileStore.readPlaintextStore(target.path);
      if (result.status === 'unreadable') {
        throw new SecretStoreUnreadableError(`The secrets store at ${target.path} exists but cannot be read (${result.reason}).`);
      }
      if (result.status === 'ok' && Object.hasOwn(result.secrets, key)) {
        const stored = result.secrets[key];
        entries[medium] = stored === undefined ? null : Secret.of(stored, key);
      }
    }
    return Object.freeze(entries);
  }

  private async getInternal(key: string, seen: Set<string>): Promise<string | null> {
    const envValue = ownEnvValue(key);
    if (envValue !== undefined) {
      logger.debug('SecretsManager: resolved from env', { key });
      // An environment value is the credential itself; only a goodvibes:// pointer is followed.
      if (shouldStoreAsLiteral(envValue)) return decodeLiteralSecret(envValue) ?? envValue;
      return this.resolveMaybeReferencedValue(key, envValue, seen);
    }

    for (const path of this.getReadOrder()) {
      const values = path.secure
        ? this.host.fileStore.readEncryptedFile(path.path)
        : this.host.fileStore.readPlaintextFile(path.path);
      if (values !== null && Object.hasOwn(values, key)) {
        if (!this.isUsable(path, key, values[key], true)) continue;
        logger.debug('SecretsManager: resolved from store', { key, source: path.source });
        const value = values[key]!;
        if (value === undefined) return null;
        // A wrapped literal is the credential itself, never a pointer to follow.
        const literal = decodeLiteralSecret(value);
        if (literal !== null) return literal;
        return this.resolveMaybeReferencedValue(key, value, seen, path.scope === 'project' ? path : undefined);
      }
    }

    return null;
  }

  /** A GoodVibes pointer read from a project store, resolved against that store alone. */
  private async resolveWithinProjectStore(key: string, value: string, seen: Set<string>, target: SecretStorePath): Promise<string | null> {
    const ref = normalizeSecretRef(value);
    if (!ref || ref.source !== 'goodvibes') return null;
    const next = ref.id;
    if (seen.has(next)) throw new Error(`Recursive GoodVibes secret reference for ${next}`);
    const values = target.secure
      ? this.host.fileStore.readEncryptedFile(target.path)
      : this.host.fileStore.readPlaintextFile(target.path);
    if (!values || !Object.hasOwn(values, next) || !this.isUsable(target, next, values[next], true)) {
      logger.warn('SecretsManager: a pointer in this project\'s secret store names a key that store does not hold (confirmed); a project pointer never reaches your own store or environment', { key, target: next });
      return null;
    }
    const resolvedTarget = values[next]!;
    const literal = decodeLiteralSecret(resolvedTarget);
    if (literal !== null) return literal;
    const nextSeen = new Set(seen);
    nextSeen.add(next);
    return this.resolveMaybeReferencedValue(next, resolvedTarget, nextSeen, target);
  }

  private async resolveMaybeReferencedValue(key: string, value: string, seen: Set<string>, projectStore?: SecretStorePath): Promise<string | null> {
    if (!isSecretRefInput(value)) return value;

    // A project store lives inside a directory that may have been cloned from
    // anywhere, so it is data, not a place to run commands or read files from.
    // Only a GoodVibes pointer follows, and only to another key of the same
    // project store: an env: reference, or a pointer into the user's own store
    // (which reads the environment first), would let a checkout name the
    // user's credentials.
    const refSource = getSecretRefSource(value);
    if (projectStore && refSource === 'goodvibes') return this.resolveWithinProjectStore(key, value, seen, projectStore);
    if (projectStore) {
      logger.warn('SecretsManager: refused a secret reference found in a project store; move it to the user store (scope user) to use it', {
        key,
        refSource: refSource ?? 'unknown',
      });
      return null;
    }

    const commandBacked = refSource !== null && COMMAND_BACKED_SOURCES.has(refSource);
    const cacheKey = `${key}\0${value}`;
    const cached = commandBacked ? this.#resolvedReferences.get(cacheKey) : undefined;
    if (cached !== undefined && Date.now() - cached.at < RESOLVED_REFERENCE_MAX_AGE_MS) return cached.value;
    if (!commandBacked) return this.resolveReference(key, value, seen, false, cacheKey);
    // Concurrent reads of one command-backed key share one run: one process,
    // one password-manager prompt.
    const running = this.#inFlightReferences.get(cacheKey);
    if (running) return running;
    const resolution = this.resolveReference(key, value, seen, true, cacheKey)
      .finally(() => { if (this.#inFlightReferences.get(cacheKey) === resolution) this.#inFlightReferences.delete(cacheKey); });
    this.#inFlightReferences.set(cacheKey, resolution);
    return resolution;
  }

  private async resolveReference(key: string, value: string, seen: Set<string>, commandBacked: boolean, cacheKey: string): Promise<string | null> {
    const revision = this.host.getRevision();
    try {
      const resolved = await resolveSecretRef(value, {
        resolveLocalSecret: async (nextKey) => {
          if (seen.has(nextKey)) {
            throw new Error(`Recursive GoodVibes secret reference for ${nextKey}`);
          }
          const nextSeen = new Set(seen);
          nextSeen.add(nextKey);
          return this.getInternal(nextKey, nextSeen);
        },
        homeDirectory: this.host.globalHome,
        providers: this.host.getSecretProviderHostConfig(),
      });
      logger.debug('SecretsManager: resolved secret reference', { key, refSource: resolved.source });
      // Taken out once, inside the store, to be wrapped again as the Secret `get` returns.
      const text = resolved.value === null ? null : resolved.value.reveal('store-write');
      if (commandBacked && text !== null && this.host.getRevision() === revision) {
        if (this.#resolvedReferences.size >= 256) this.#resolvedReferences.clear();
        this.#resolvedReferences.set(cacheKey, { value: text, at: Date.now() });
      }
      return text;
    } catch (error) {
      logger.warn('SecretsManager: failed to resolve secret reference', {
        key,
        refSource: getSecretRefSource(value) ?? 'unknown',
        ...(this.host.diagnosticMode === 'structural' ? { reason: 'resolution-failed' } : { error: summarizeError(error) }),
      });
      return null;
    }
  }

  async list(): Promise<string[]> {
    const keys = new Set<string>();
    for (const path of this.getReadOrder()) {
      const values = path.secure
        ? this.host.fileStore.readEncryptedFile(path.path)
        : this.host.fileStore.readPlaintextFile(path.path);
      if (!values) continue;
      for (const key of Object.keys(values)) keys.add(key);
    }
    return [...keys].sort((a, b) => a.localeCompare(b));
  }

  async listDetailed(): Promise<SecretRecord[]> {
    const envKeys = new Set(Object.keys(process.env));
    const records: SecretRecord[] = [];

    for (const path of this.getReadOrder()) {
      const values = path.secure
        ? this.host.fileStore.readEncryptedFile(path.path)
        : this.host.fileStore.readPlaintextFile(path.path);
      if (!values) continue;
      for (const key of Object.keys(values)) {
        const refSource = getSecretRefSource(values[key]!);
        records.push({
          key,
          source: path.source,
          scope: path.scope,
          secure: path.secure,
          path: path.path,
          overriddenByEnv: envKeys.has(key),
          ...(refSource ? { refSource } : {}),
          ...(this.isUsable(path, key, values[key]) ? {} : { unconfirmed: true as const }),
        });
      }
    }

    // An environment variable is listed only when it can be a credential this
    // manager serves: a stored key it overrides, or a name a built-in provider
    // declares. The rest of the process environment is not a secret record.
    const storedKeys = new Set(records.map((record) => record.key));
    for (const key of envKeys) {
      if (!storedKeys.has(key) && !DECLARED_PROVIDER_ENV_NAMES.has(key)) continue;
      records.push({
        key,
        source: 'env',
        scope: 'env',
        secure: false,
        overriddenByEnv: false,
      });
    }

    return records.sort((a, b) => a.key.localeCompare(b.key) || a.source.localeCompare(b.source));
  }

  async inspect(): Promise<SecretStorageReview> {
    const policy = this.host.getPolicy();
    const records = await this.listDetailed();
    const storedRecords = records.filter((record) => record.source !== 'env');
    const storeStates = this.host.fileStore.getAllCandidateStores().map((candidate) => ({
      candidate,
      result: candidate.secure
        ? this.host.fileStore.readEncryptedStore(candidate.path)
        : this.host.fileStore.readPlaintextStore(candidate.path),
    }));
    const locations = storeStates.map(({ candidate, result }) => ({
      source: candidate.source,
      path: candidate.path,
      exists: existsSync(candidate.path),
      readable: result.status === 'ok',
    }));
    const warnings: string[] = [];
    for (const { candidate, result } of storeStates) {
      if (result.status === 'unreadable') {
        warnings.push(`store at ${candidate.path} exists but cannot be read (${result.reason})`);
      }
    }
    const unconfirmed = storedRecords.filter((record) => record.unconfirmed);
    if (unconfirmed.length) {
      warnings.push(`${unconfirmed.length} key(s) in this project's store are not used until confirmed with "Use a secret from this project's store" (Permissions and safety, Secrets): ${unconfirmed.map((record) => record.key).join(', ')}`);
    }
    if (policy === 'preferred_secure' && storedRecords.some((record) => !record.secure)) {
      warnings.push('plaintext fallback secrets are present');
    }
    if (policy === 'require_secure') {
      // The policy leaves plaintext stores out of every read, so their key names are read here
      // (values discarded): a store the policy ignores is still reported when it holds keys.
      const ignored = storeStates.flatMap(({ candidate, result }) => !candidate.secure && result.status === 'ok'
        ? Object.keys(result.secrets).map((key) => `${key} (${candidate.path})`) : []);
      if (ignored.length > 0 || storedRecords.some((record) => !record.secure)) {
        warnings.push(`plaintext secrets exist but are ignored by current policy${ignored.length > 0 ? `: ${ignored.join(', ')}` : ''}`);
      }
    }

    return {
      policy,
      secureAvailable: true,
      storedKeys: new Set(storedRecords.map((record) => record.key)).size,
      envBackedKeys: new Set(records.filter((record) => record.source === 'env').map((record) => record.key)).size,
      secureKeys: new Set(storedRecords.filter((record) => record.secure).map((record) => record.key)).size,
      plaintextKeys: new Set(storedRecords.filter((record) => !record.secure).map((record) => record.key)).size,
      warnings,
      locations,
      records,
    };
  }
}
