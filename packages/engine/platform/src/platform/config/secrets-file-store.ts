/**
 * Low-level encrypted/plaintext secret store file I/O, stat-identity caching,
 * directory watching, and cross-process mutation locking.
 */
import { dirname, join, basename } from 'path';
import { mkdirSync, readFileSync, statSync, watch, type FSWatcher, type Stats } from 'fs';
import { acquireCrossProcessLock } from '../workspace/checkpoint/cross-process-lock.js';
import { writeJsonFileAtomic } from '../utils/atomic-json-store.js';
import {
  SecretStoreUnreadableError,
  SECRETS_STORE_FORMAT_VERSION,
  assertCachedKeyIsCurrent,
  decryptStore as decrypt,
  encryptStore as encrypt,
  loadExistingKeyfile,
  loadOrCreateKeyfile,
  type EncryptedStoreEnvelope,
} from './secrets-keyfile.js';
import {
  allSecretStores,
  secretReadOrder,
  secretWriteTarget,
  type SecretScope,
  type SecretStorageMedium,
  type SecretStoreLayout,
  type SecretStorePath,
} from './secrets-store-paths.js';
import type { PlaintextStore, StoreReadResult } from './secrets-types.js';
import { logger } from '../utils/logger.js';
import { summarizeError } from '../utils/error-display.js';

export function storeIdentity(stat: Stats): string {
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
}

export function deletionFileObservation(path: string): { stamp: string; raw: string | null } {
  try {
    const before = statSync(path, { bigint: true }); const raw = readFileSync(path, 'utf8');
    const after = statSync(path, { bigint: true });
    const identity = (value: typeof before) => [value.dev, value.ino, value.size, value.mtimeNs, value.ctimeNs].join(':');
    if (identity(before) !== identity(after)) throw new Error('Secret store changed.');
    return { stamp: identity(after) + ':' + raw, raw };
  } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { stamp: 'absent', raw: null }; throw error; }
}

export interface SecretFileStoreHost {
  readonly layout: SecretStoreLayout;
  readonly keyFilePath: string;
  readonly diagnosticMode: 'default' | 'structural' | undefined;
  readonly hasActiveWatchListeners: () => boolean;
  readonly onForeignChange: () => void;
}

export class SecretFileStore {
  private encKey: Buffer | null = null;
  private readonly reportedUnreadableStores = new Set<string>();
  private readonly ownedMutationPaths = new Set<string>();
  /** Identity of each store file as this owner last read or wrote it; a different one on a later read is another process's write. */
  readonly #storeIdentities = new Map<string, string>();
  /** Parsed contents per store file, valid while the file keeps the identity it was read with. */
  readonly #storeCache = new Map<string, { readonly identity: string; readonly secrets: Readonly<Record<string, string>> }>();
  #foreignStoreWrites = 0;
  #watchers: FSWatcher[] | null = null;
  /** A capture relies on the watch to move the revision; it stays until {@link close}. */
  #watchForCaptures = false;
  #closed = false;

  constructor(private readonly host: SecretFileStoreHost) {}

  get keyFilePath(): string { return this.host.keyFilePath; }
  get foreignStoreWrites(): number { return this.#foreignStoreWrites; }

  hasOwnedMutationPath(path: string): boolean {
    return this.ownedMutationPaths.has(path);
  }

  getReadOrder(includePlaintext: boolean): SecretStorePath[] {
    return secretReadOrder(this.host.layout, includePlaintext);
  }

  getAllCandidateStores(): SecretStorePath[] {
    return allSecretStores(this.host.layout);
  }

  resolveWriteTarget(scope: SecretScope, medium: SecretStorageMedium): SecretStorePath {
    return secretWriteTarget(this.host.layout, scope, medium);
  }

  /** Load the encryption key, generating a fresh one exclusively on first need, see secrets-keyfile.ts. */
  private getEncryptionKey(): Buffer {
    this.encKey ??= loadOrCreateKeyfile(this.host.keyFilePath);
    return this.encKey;
  }

  /** The key for reading a store: never mints a keyfile, since a read must not create durable state. */
  private getReadEncryptionKey(): Buffer | null {
    this.encKey ??= loadExistingKeyfile(this.host.keyFilePath);
    return this.encKey;
  }

  #observeStore(filePath: string, identity: string, ownWrite: boolean): void {
    const previous = this.#storeIdentities.get(filePath);
    this.#storeIdentities.set(filePath, identity);
    if (!ownWrite && previous !== undefined && previous !== identity) this.#foreignStoreWrites++;
  }

  noteOwnWrite(filePath: string): void {
    this.#storeCache.delete(filePath);
    try { this.#observeStore(filePath, storeIdentity(statSync(filePath)), true); }
    catch { this.#storeIdentities.delete(filePath); }
  }

  /**
   * One `stat` of a store file. Its contents are re-read only when the identity
   * moved, which is also how a write by another process is noticed.
   */
  #statStore(filePath: string): { readonly status: 'present'; readonly identity: string } | { readonly status: 'missing' } | { readonly status: 'unreadable'; readonly reason: string } {
    try {
      const identity = storeIdentity(statSync(filePath));
      this.#observeStore(filePath, identity, false);
      return { status: 'present', identity };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return { status: 'unreadable', reason: summarizeError(error) };
      this.#observeStore(filePath, 'absent', false);
      this.#storeCache.delete(filePath);
      return { status: 'missing' };
    }
  }

  #cachedStore(filePath: string, identity: string): Readonly<Record<string, string>> | undefined {
    const cached = this.#storeCache.get(filePath);
    return cached && cached.identity === identity ? cached.secrets : undefined;
  }

  #keepStore(filePath: string, identity: string, secrets: Record<string, string>): Readonly<Record<string, string>> {
    const kept = Object.freeze(secrets);
    this.#storeCache.set(filePath, { identity, secrets: kept });
    return kept;
  }

  startWatching(forCapture = false): void {
    if (forCapture) this.#watchForCaptures = true;
    if (this.#watchers || this.#closed) return;
    this.#watchers = [];
    const directories = new Map<string, Set<string>>();
    for (const path of [...this.getAllCandidateStores().map((candidate) => candidate.path), this.host.keyFilePath]) {
      const names = directories.get(dirname(path)) ?? new Set<string>();
      names.add(basename(path));
      directories.set(dirname(path), names);
    }
    for (const [directory, names] of directories) {
      try {
        const watcher = watch(directory, { persistent: false }, (_event, name) => {
          const changed = !name ? [...names] : names.has(String(name)) ? [String(name)] : [];
          if (changed.length) this.#noticeStoreChange(changed.map((entry) => join(directory, entry)));
        });
        watcher.on('error', () => { try { watcher.close(); } catch { /* already closed */ } });
        (watcher as FSWatcher & { unref?: () => void }).unref?.();
        this.#watchers.push(watcher);
      } catch { /* not watchable now; reads still compare identities */ }
    }
  }

  #stopWatching(): void {
    const watchers = this.#watchers;
    this.#watchers = null;
    for (const watcher of watchers ?? []) {
      try { watcher.close(); } catch { /* already closed */ }
    }
  }

  /** Closes the store watches when no subscriber or capture needs them any more. */
  releaseWatch(): void {
    if (this.#watchForCaptures || this.host.hasActiveWatchListeners()) return;
    this.#stopWatching();
  }

  close(): void {
    this.#closed = true;
    this.#stopWatching();
    this.#storeCache.clear();
  }

  #noticeStoreChange(paths: readonly string[]): void {
    const before = this.#foreignStoreWrites;
    for (const path of paths) {
      if (path === this.host.keyFilePath) { this.#foreignStoreWrites++; continue; }
      const known = this.#storeIdentities.get(path);
      let identity = 'absent';
      try { identity = storeIdentity(statSync(path)); } catch { /* removed */ }
      if (known === undefined || known === identity) continue;
      this.#storeCache.delete(path);
      this.#observeStore(path, identity, false);
    }
    if (this.#foreignStoreWrites === before) return;
    this.host.onForeignChange();
  }

  checkStoresChangedElsewhere(): void {
    this.#noticeStoreChange([...this.#storeIdentities.keys()].filter((path) => path !== this.host.keyFilePath));
  }

  /** Lock actual whole-file mutation targets; independent homes may share a tier. */
  async withStoreMutations<T>(
    paths: readonly string[],
    operation: () => T,
    optionalPaths: readonly string[] = [],
    assertCurrent?: () => void,
  ): Promise<T> {
    const owned: string[] = [];
    const releases: Array<() => void> = [];
    try {
      for (const path of [...new Set(paths)].sort()) {
        assertCurrent?.();
        try {
          mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
          releases.push(await acquireCrossProcessLock(`${path}.mutation.lock`, { totalTimeoutMs: 10_000 }));
          assertCurrent?.();
          owned.push(path);
        } catch (error) {
          // An unusable fallback must not prevent a valid secure write. A busy
          // lock is never bypassed, and this target remains unwritable below.
          if (path === paths[0] || !optionalPaths.includes(path)
            || !['EEXIST', 'ENOTDIR', 'EACCES', 'EPERM', 'EROFS'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
        }
      }
      for (const path of owned) this.ownedMutationPaths.add(path);
      return operation();
    } finally {
      for (const path of owned) this.ownedMutationPaths.delete(path);
      for (const release of releases.reverse()) release();
    }
  }

  /**
   * Load a store's current contents ahead of a write. A missing file is a
   * legitimately empty store; a file that exists but cannot be read refuses
   * the write outright, overwriting it would destroy every secret it holds.
   */
  readStoreForWrite(target: SecretStorePath): Record<string, string> {
    const result = target.secure
      ? this.readEncryptedStore(target.path)
      : this.readPlaintextStore(target.path);
    if (result.status === 'unreadable') {
      throw new SecretStoreUnreadableError(
        `Refusing to write to the secrets store at ${target.path}: the file exists but cannot be read (${result.reason}). Overwriting it would destroy its contents; restore or move the file first.`,
      );
    }
    // No prototype, so a key such as `__proto__` is stored as data instead of being dropped.
    return Object.assign(Object.create(null) as Record<string, string>, result.status === 'ok' ? result.secrets : {});
  }

  /**
   * Whether a candidate store holds `key`. A store that exists but cannot be
   * read is never "does not hold it": the delete refuses, naming the file,
   * because the key may still be there. Re-read under ownership before
   * changing any selected file, so unrelated writes survive.
   */
  storeContainsKey(target: SecretStorePath, key: string): boolean {
    const result = target.secure ? this.readEncryptedStore(target.path) : this.readPlaintextStore(target.path);
    if (result.status === 'unreadable') {
      throw new SecretStoreUnreadableError(
        `Secret ${key} was not deleted: the secrets store at ${target.path} exists but cannot be read (${result.reason}), so the key may still be there; nothing was changed. Restore the file or make it readable, then delete again.`,
      );
    }
    return result.status === 'ok' && Object.hasOwn(result.secrets, key);
  }

  /**
   * Read an encrypted store with three distinct outcomes: `ok` (decrypted),
   * `missing` (no file, a legitimately empty store), and `unreadable` (a file
   * exists but cannot be decrypted or parsed). Unreadable is never collapsed
   * into empty: writes to an unreadable store are refused so its contents are
   * never destroyed.
   */
  readEncryptedStore(filePath: string): StoreReadResult {
    const observed = this.#statStore(filePath);
    if (observed.status !== 'present') return observed;
    const cached = this.#cachedStore(filePath, observed.identity);
    if (cached) return { status: 'ok', secrets: cached };
    let raw: string;
    try {
      raw = readFileSync(filePath, 'utf-8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { status: 'missing' };
      return { status: 'unreadable', reason: summarizeError(err) };
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return { status: 'unreadable', reason: 'store file is not valid JSON' };
    }
    if (!parsed || typeof parsed !== 'object') {
      return { status: 'unreadable', reason: 'store file has an unrecognized shape' };
    }
    const envelope = parsed as Partial<EncryptedStoreEnvelope>;
    if (typeof envelope.iv !== 'string' || typeof envelope.tag !== 'string' || typeof envelope.data !== 'string') {
      return { status: 'unreadable', reason: 'store file has an unrecognized shape' };
    }

    if (envelope.version !== SECRETS_STORE_FORMAT_VERSION) {
      return {
        status: 'unreadable',
        reason: `store format version ${typeof envelope.version === 'number' ? envelope.version : '(not a number)'} is not supported by this platform version`,
      };
    }

    try {
      const readKey = this.getReadEncryptionKey();
      if (readKey === null) {
        return {
          status: 'unreadable',
          reason: `the keyfile at ${this.host.keyFilePath} is missing; restore it next to the store, a new key was not created`,
        };
      }
      const secrets = JSON.parse(decrypt(envelope as EncryptedStoreEnvelope, readKey)) as Record<string, string>;
      return { status: 'ok', secrets: this.#keepStore(filePath, observed.identity, secrets) };
    } catch (err) {
      return {
        status: 'unreadable',
        reason: `cannot decrypt with the current keyfile (${summarizeError(err)})`,
      };
    }
  }

  /**
   * Lookup-flavored read: returns the secrets when readable, null otherwise.
   * An unreadable store logs one honest error per file per process; it is
   * never mistaken for an empty store on the write path (see set/delete).
   */
  readEncryptedFile(filePath: string): Readonly<Record<string, string>> | null {
    const result = this.readEncryptedStore(filePath);
    if (result.status === 'ok') return result.secrets;
    if (result.status === 'unreadable') this.reportUnreadableStore(filePath, result.reason);
    return null;
  }

  private reportUnreadableStore(filePath: string, reason: string): void {
    if (this.reportedUnreadableStores.has(filePath)) return;
    this.reportedUnreadableStores.add(filePath);
    logger.error('SecretsManager: store exists but cannot be read; its secrets are unavailable and the file will not be overwritten', {
      path: filePath,
      reason: this.host.diagnosticMode === 'structural' ? 'secret store could not be read' : reason,
    });
  }

  writeEncryptedFile(filePath: string, secrets: Record<string, string>): void {
    const key = this.getEncryptionKey();
    // Never encrypt with a cached key the keyfile no longer backs, the
    // resulting store would be unreadable by every other process (and by this
    // one after restart). A missing keyfile is restored from the cached key.
    assertCachedKeyIsCurrent(this.host.keyFilePath, key);
    const payload = encrypt(JSON.stringify(secrets), key);
    // The 0700 directory mode is this store's own; the helper only creates the
    // directory when it is missing, so establishing it here keeps the mode.
    mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
    writeJsonFileAtomic(filePath, payload, { mode: 0o600, durable: true });
    this.noteOwnWrite(filePath);
  }

  readPlaintextStore(filePath: string): StoreReadResult {
    const observed = this.#statStore(filePath);
    if (observed.status !== 'present') return observed;
    const cached = this.#cachedStore(filePath, observed.identity);
    if (cached) return { status: 'ok', secrets: cached };
    let raw: string;
    try {
      raw = readFileSync(filePath, 'utf-8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { status: 'missing' };
      return { status: 'unreadable', reason: summarizeError(err) };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return { status: 'unreadable', reason: 'store file is not valid JSON' };
    }
    if (!parsed || typeof parsed !== 'object') {
      return { status: 'unreadable', reason: 'store file has an unrecognized shape' };
    }
    if ('version' in parsed && 'secrets' in parsed) {
      const secrets = (parsed as PlaintextStore).secrets;
      return secrets && typeof secrets === 'object'
        ? { status: 'ok', secrets: this.#keepStore(filePath, observed.identity, secrets) }
        : { status: 'unreadable', reason: 'store file has an unrecognized shape' };
    }
    return { status: 'ok', secrets: this.#keepStore(filePath, observed.identity, parsed as Record<string, string>) };
  }

  readPlaintextFile(filePath: string): Readonly<Record<string, string>> | null {
    const result = this.readPlaintextStore(filePath);
    if (result.status === 'ok') return result.secrets;
    if (result.status === 'unreadable') this.reportUnreadableStore(filePath, result.reason);
    return null;
  }

  writePlaintextFile(filePath: string, secrets: Record<string, string>): void {
    mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
    const payload: PlaintextStore = { version: 1, secrets };
    writeJsonFileAtomic(filePath, payload, { mode: 0o600, durable: true });
    this.noteOwnWrite(filePath);
  }
}
