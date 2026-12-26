import { Database } from 'bun:sqlite';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  existsSync,
  fchmodSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  openSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { z } from 'zod';
import { defineModule, type DeletedKey, type GoodVibesModule, KEYS_FOR_SERVERS, noteAfter, type SecretChanges, unrefTimer } from '@goodvibes/contracts';
import {
  classifyCredentialScope,
  isBlockedInternalSecretRefKey,
  resolveEffectiveCredentialScope,
  type CredentialScopeClass,
} from '@goodvibes/policy';
import { readTextFileNoFollowSync } from './fs-nofollow.ts';
import {
  computeMasterKeyFingerprint,
  createPlatformAsyncOsKeychainBackend,
  createPlatformOsKeychainBackend,
  OsKeychainError,
  secureWipeAndUnlinkFile,
  zeroBuffer,
  type AsyncKeychainCommandRunner,
  type AsyncOsKeychainBackend,
  type KeychainCommandRunner,
  type OsKeychainBackend,
  type OsKeychainErrorCode,
} from './os-keychain.ts';

export {
  AsyncLinuxSecretServiceBackend,
  AsyncMacOsKeychainBackend,
  computeMasterKeyFingerprint,
  createPlatformAsyncOsKeychainBackend,
  createPlatformOsKeychainBackend,
  DEFAULT_LINUX_KEYCHAIN_APPLICATION,
  DEFAULT_LINUX_KEYCHAIN_KIND,
  DEFAULT_MACOS_KEYCHAIN_ACCOUNT,
  DEFAULT_MACOS_KEYCHAIN_SERVICE,
  deriveVaultKeychainSlotId,
  isDefaultV4VaultDataDir,
  isHeadlessOrIsolatedEnv,
  LinuxSecretServiceBackend,
  MacOsKeychainBackend,
  MemoryAsyncKeychainBackend,
  MemoryKeychainBackend,
  OsKeychainError,
  secureWipeAndUnlinkFile,
  zeroBuffer,
  type AsyncKeychainCommandRunner,
  type AsyncLinuxSecretServiceOptions,
  type AsyncMacOsKeychainOptions,
  type AsyncOsKeychainBackend,
  type CreatePlatformAsyncOsKeychainOptions,
  type CreatePlatformOsKeychainOptions,
  type KeychainCommandOptions,
  type KeychainCommandResult,
  type KeychainCommandRunner,
  type LinuxSecretServiceOptions,
  type MacOsKeychainOptions,
  type MemoryKeychainOptions,
  type OsKeychainBackend,
  type OsKeychainErrorCode,
  type PatientLook,
} from './os-keychain.ts';

export interface SecretMetadataRecord {
  readonly key: string;
  readonly scope: CredentialScopeClass;
  readonly updatedAt: number;
}

export type MasterKeyStorageMode = 'auto' | 'keychain' | 'file';

export interface MasterKeyStorageStatus {
  readonly storage: 'keychain' | 'file';
  readonly backend?: string | undefined;
  readonly hardened: boolean;
}

export interface MasterKeyMetaRecord {
  readonly version: 1;
  readonly storage: 'keychain';
  readonly backend: string;
  readonly fingerprint: string;
  readonly migratedAt?: number | undefined;
  /** The service could not reach the OS keychain when it needed the key: the key belongs in `secrets.key` and stays there. */
  readonly keepInFile?: true | undefined;
  readonly updatedAt: number;
}

export type ExternalSecretRefResolver = (
  ref: string,
) => Promise<string | undefined> | string | undefined;

export interface ExternalSecretRefRegistry {
  registerExternalRefResolver(scheme: string, resolver: ExternalSecretRefResolver): void;
  unregisterExternalRefResolver(scheme: string, resolver?: ExternalSecretRefResolver): boolean;
}

export interface ResolveRefAsyncOptions {
  /** Override the TTL (ms) for caching external secret ref resolutions (`0` disables caching for this call). */
  readonly cacheTtlMs?: number | undefined;
  /** Skip reading from the external ref cache and force a fresh external lookup. */
  readonly bypassCache?: boolean | undefined;
}

export interface EncryptedSecretsStoreOptions {
  readonly keyStorage?: MasterKeyStorageMode | undefined;
  readonly keychain?: OsKeychainBackend | undefined;
  readonly keychainRunner?: KeychainCommandRunner | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  /** TTL (ms) for bounded in-memory caching of resolved external secret refs such as `op://...` (default `30_000`; set `0` to disable). */
  readonly externalRefCacheTtlMs?: number | undefined;
  /** Maximum number of cached external secret reference entries (default `128`, clamped to `1..1024`). */
  readonly externalRefCacheMaxEntries?: number | undefined;
  /** Optional clock provider (defaults to `Date.now`), useful for deterministic TTL testing. */
  readonly now?: (() => number) | undefined;
}

export interface EncryptedSecretsStoreAsyncOptions extends Omit<EncryptedSecretsStoreOptions, 'keychainRunner'> {
  readonly asyncKeychain?: AsyncOsKeychainBackend | undefined;
  readonly asyncKeychainRunner?: AsyncKeychainCommandRunner | undefined;
  /** Accepts either an async keychain runner (e.g. `createContainedKeychainRunner()`) or a sync `KeychainCommandRunner`. */
  readonly keychainRunner?: AsyncKeychainCommandRunner | KeychainCommandRunner | undefined;
  /** For a look into the vault from beside the service, e.g. a backup: the key is read where it lies and never moved. */
  readonly leaveKeyInPlace?: boolean | undefined;
  /** For the service: when it cannot reach the OS keychain, the next one to open the vault that can puts the key back into `secrets.key`. */
  readonly needsKeyAtEveryStart?: boolean | undefined;
  /** For the service, which may start while nobody is there: waits for a keychain that is locked or out of reach. */
  readonly wait?: KeychainWait | undefined;
}

export interface KeychainWait {
  /** Ends the wait. */
  readonly signal: AbortSignal;
  /** Gets a sentence that says for what it waits, and another one when that changes. */
  onWaiting(why: string): void;
}

interface InternalPreloadedKeychainState {
  readonly masterKey: Buffer;
  readonly backend: string;
}

export class SecretStoreUnreadableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SecretStoreUnreadableError';
  }
}

type OutOfReach = Exclude<OsKeychainErrorCode, 'corrupt' | 'error'>;

const whyOutOfReach = (err: unknown): OutOfReach | undefined => (
  err instanceof OsKeychainError && err.code !== 'corrupt' && err.code !== 'error' ? err.code : undefined
);

/** The key lies in a keychain that is locked, does not answer or can't be reached from here. GoodVibes can't do anything about that. */
export class KeyOutOfReachError extends SecretStoreUnreadableError {
  constructor(message: string) {
    super(message);
    this.name = 'KeyOutOfReachError';
  }
}

interface EncryptedEnvelopeV1 {
  readonly version: 1;
  readonly iv: string;
  readonly tag: string;
  readonly ciphertext: string;
}

interface EncryptedEnvelopeV2 {
  readonly version: 2;
  readonly aad: 'goodvibes.secrets.v2';
  readonly iv: string;
  readonly tag: string;
  readonly ciphertext: string;
}

type EncryptedEnvelope = EncryptedEnvelopeV1 | EncryptedEnvelopeV2;

export interface EncryptedSecretEntryV2 {
  readonly version: 2;
  readonly iv: string;
  readonly tag: string;
  readonly ciphertext: string;
  readonly scope: CredentialScopeClass;
  readonly updatedAt: number;
  readonly isFor?: string | undefined;
}

interface StoredSecretEntry {
  readonly value: string;
  readonly scope: CredentialScopeClass;
  readonly updatedAt: number;
  /** See `savedFor`. Versions up to 4.4 write none, and drop it from all entries when they change one. */
  readonly isFor?: string | undefined;
}

/** Under their names. `undefined` stands for one that isn't there. */
type StoredSecretEntries = ReadonlyMap<string, StoredSecretEntry | undefined>;

type PersistedSecretEntry = StoredSecretEntry | EncryptedSecretEntryV2;

const SECRET_KEY_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const HEX_64_RE = /^[0-9a-f]{64}$/i;
const FINGERPRINT_HEX_16_RE = /^[0-9a-f]{16}$/i;
const URI_SCHEME_PREFIX_RE = /^([a-zA-Z][a-zA-Z0-9+.-]{0,31}):\/\//;
const VALID_SCHEME_RE = /^[a-z][a-z0-9+.-]{0,31}$/;
const RESERVED_INTERNAL_SCHEMES: ReadonlySet<string> = new Set(['secret', 'goodvibes']);
const KNOWN_FAIL_CLOSED_EXTERNAL_SCHEMES: ReadonlySet<string> = new Set(['op']);
const AUTH_PREFIXED_SECRET_REF_RE = /^((?:Bearer|Basic|Token)\s+)([a-zA-Z][a-zA-Z0-9+.-]{0,31}:\/\/.*)$/i;
const AUTH_PREFIX_STRIP_RE = /^(?:Bearer|Basic|Token)\s+/i;
const UNRESOLVED_SECRET_REF_BODY_RE = /^(?:[a-zA-Z][a-zA-Z0-9+.-]*:\/\/|(?:env|file):)/i;
const OUTER_ENVELOPE_AAD_V2 = 'goodvibes.secrets.v2';
const ENTRY_AAD_NAMESPACE_V1 = 'goodvibes.secrets.v1';
const DEFAULT_EXTERNAL_REF_CACHE_TTL_MS = 30_000;
const DEFAULT_EXTERNAL_REF_CACHE_MAX_ENTRIES = 128;
const DEFAULT_EXTERNAL_REDACTION_MAX_VALUES = 1024;
const DEFAULT_ASYNC_LOCK_TIMEOUT_MS = 35_000;

const GOODVIBES_SECRET_URI_PREFIXES = [
  'secret://',
  'goodvibes://secrets/goodvibes/',
  'goodvibes://secrets/',
] as const;
const MAX_INTERNAL_REF_DEPTH = 4;

function extractInternalSecretKey(raw: string): string | null {
  const lower = raw.toLowerCase();
  for (const prefix of GOODVIBES_SECRET_URI_PREFIXES) {
    if (lower.startsWith(prefix)) {
      return raw.slice(prefix.length);
    }
  }
  return null;
}

function isReservedInternalRef(raw: string): boolean {
  if (extractInternalSecretKey(raw) !== null) return true;
  const scheme = extractUriScheme(raw);
  return scheme !== null && RESERVED_INTERNAL_SCHEMES.has(scheme);
}

const STRUCTURED_SECRET_LEAF_TOKENS: ReadonlySet<string> = new Set([
  'token', 'accesstoken', 'refreshtoken', 'idtoken', 'bearertoken', 'authtoken',
  'apikey', 'accesskey', 'secret', 'secretkey', 'clientsecret', 'password', 'passwd', 'passphrase',
  'privatekey', 'privatekeypem', 'signingkey', 'authorization', 'auth', 'cookie', 'setcookie', 'credential',
  'credentials', 'cvv', 'cvv2', 'cvc', 'cvc2', 'csc', 'pan', 'cardnumber',
  'securitycode', 'cardcode', 'apppassword', 'bottoken', 'webhooksecret',
  'verifier', 'joinverifier', 'pkcs8', 'presharedkey', 'psk', 'masterkey', 'encryptionkey', 'symmetrickey',
]);
const STRUCTURED_ENCODING_QUALIFIERS: ReadonlySet<string> = new Set([
  'base64url', 'base64', 'b64', 'hex', 'pem', 'der', 'raw', 'bytes',
]);
const STRUCTURED_NON_SECRET_KEY_PREFIXES: ReadonlySet<string> = new Set([
  'public', 'pub', 'verify', 'verifying', 'site', 'publishable', 'idempotency',
  'cache', 'sort', 'partition', 'primary', 'foreign', 'lookup', 'map', 'storage',
  'object', 'bucket', 'config', 'setting', 'option', 'header', 'query', 'param',
  'field', 'index', 'group', 'session', 'route', 'path', 'item', 'entry', 'record',
  'row', 'node', 'parent', 'child', 'root', 'base', 'prefix', 'suffix', 'tag',
  'label', 'event', 'metric', 'trace', 'span',
]);
const STRUCTURED_JWK_PRIVATE_FIELDS: ReadonlySet<string> = new Set([
  'd', 'p', 'q', 'dp', 'dq', 'qi', 'k',
]);
const STRUCTURED_NON_SECRET_SUFFIXES: ReadonlySet<string> = new Set([
  'mode', 'method', 'type', 'kind', 'id', 'name', 'format', 'port', 'url', 'uri',
  'host', 'hostname', 'provider', 'label', 'scheme', 'scope', 'status', 'state',
  'version', 'alg', 'algorithm', 'issuer', 'audience', 'email', 'user', 'username',
]);
const STRUCTURED_BENIGN_ENUM_VALUES: ReadonlySet<string> = new Set([
  'plain', 'basic', 'oauth', 'oauth2', 'bearer', 'none', 'default', 'true', 'false',
  'password', 'login', 'cram-md5', 'xoauth2', 'starttls', 'tls', 'ssl', 'hmac',
  'ed25519', 'rsa', 'ecdsa', 'aes-256-gcm',
]);

function isStructuredSecretKeyHint(keyHint: string): boolean {
  if (!keyHint) return false;
  const words = keyHint
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .split(/[\s.\[\]\/:_-]+/)
    .map((w) => w.toLowerCase().replace(/[^a-z0-9]/g, ''))
    .filter(Boolean);
  if (words.length === 0) return false;

  // Strip trailing encoding qualifiers (`Base64Url`, `Base64`, `Hex`, `Pem`, `Der`, etc.)
  // before suffix/leaf classification so cryptographic fields like `x25519Pkcs8Base64Url`,
  // `keyBase64Url`, and `privateKeyPem` are recognized as secret material rather than URLs.
  let hadEncodingQualifier = false;
  while (words.length >= 2 && words[words.length - 2] === 'base64' && words[words.length - 1] === 'url') {
    words.splice(words.length - 2, 2);
    hadEncodingQualifier = true;
  }
  while (words.length >= 1 && STRUCTURED_ENCODING_QUALIFIERS.has(words[words.length - 1]!)) {
    words.pop();
    hadEncodingQualifier = true;
  }
  if (words.length === 0) return false;

  const last = words[words.length - 1]!;
  if (STRUCTURED_NON_SECRET_SUFFIXES.has(last)) return false;
  const flat = words.join('');
  if (STRUCTURED_SECRET_LEAF_TOKENS.has(flat) || STRUCTURED_SECRET_LEAF_TOKENS.has(last)) return true;
  if (words.length >= 2) {
    const prev = words[words.length - 2]!;
    const lastTwo = `${prev}${last}`;
    if (STRUCTURED_SECRET_LEAF_TOKENS.has(lastTwo)) return true;
    // Match vendor/service `*_KEY` (e.g. `OPENAI_KEY`, `STRIPE_KEY`) while excluding
    // non-secret keys (`publicKey`, `cacheKey`, `primaryKey`, `idempotencyKey`, etc.).
    if (last === 'key' && !STRUCTURED_NON_SECRET_KEY_PREFIXES.has(prev)) {
      return true;
    }
  } else if (last === 'key' && hadEncodingQualifier) {
    // Match encoding-qualified symmetric/private key fields such as `keyBase64Url` / `keyHex`.
    return true;
  }
  return false;
}

function validateSecretKey(raw: string): string {
  const key = raw.trim();
  if (!SECRET_KEY_RE.test(key) || key === '__proto__' || key === 'constructor' || key === 'prototype') {
    throw new Error(`Invalid secret key format: "${key.slice(0, 32)}"`);
  }
  return key;
}

function normalizeExternalScheme(raw: string): string {
  const cleaned = raw.trim().toLowerCase().replace(/:\/\/$/, '').replace(/:$/, '');
  if (!VALID_SCHEME_RE.test(cleaned)) {
    throw new Error(`Invalid external secret reference scheme: "${raw.slice(0, 32)}"`);
  }
  if (RESERVED_INTERNAL_SCHEMES.has(cleaned)) {
    throw new Error(`Cannot override built-in secret reference scheme "${cleaned}://"`);
  }
  return cleaned;
}

function extractUriScheme(value: string): string | null {
  const match = URI_SCHEME_PREFIX_RE.exec(value);
  return match?.[1] ? match[1].toLowerCase() : null;
}

/**
 * Returns `true` if `value` appears to be an unresolved secret reference URI
 * (`<scheme>://...`, `env:...`, `file:...`) or an auth-prefixed form
 * (`Bearer <ref>`, `Basic <ref>`, `Token <ref>`).
 */
export function isUnresolvedSecretRefValue(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  const body = trimmed.replace(AUTH_PREFIX_STRIP_RE, '').trimStart();
  return UNRESOLVED_SECRET_REF_BODY_RE.test(body);
}

function isPromiseLike<T>(value: Promise<T> | T): value is Promise<T> {
  return (
    value !== null
    && (typeof value === 'object' || typeof value === 'function')
    && typeof (value as { then?: unknown }).then === 'function'
  );
}

function buildEntryAad(secretKey: string): Buffer {
  return Buffer.from(JSON.stringify([ENTRY_AAD_NAMESPACE_V1, secretKey]), 'utf8');
}

/**
 * Encrypt an individual secret entry's plaintext value with AES-256-GCM bound to
 * AAD `['goodvibes.secrets.v1', secretKey]` to prevent cross-key ciphertext substitution.
 */
export function encryptSecretEntryValue(
  masterKey: Buffer,
  secretKey: string,
  value: string,
): { readonly iv: string; readonly tag: string; readonly ciphertext: string } {
  const iv = randomBytes(12);
  const plaintext = Buffer.from(value, 'utf8');
  try {
    const cipher = createCipheriv('aes-256-gcm', masterKey, iv, { authTagLength: 16 });
    cipher.setAAD(buildEntryAad(secretKey));
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const tag = cipher.getAuthTag();
    return {
      iv: iv.toString('base64'),
      tag: tag.toString('base64'),
      ciphertext: ciphertext.toString('base64'),
    };
  } finally {
    zeroBuffer(plaintext);
  }
}

/**
 * Decrypt an individual v2 AAD-bound secret entry bound to `['goodvibes.secrets.v1', secretKey]`.
 */
export function decryptSecretEntryValue(
  masterKey: Buffer,
  secretKey: string,
  sealed: { readonly iv: string; readonly tag: string; readonly ciphertext: string },
): string {
  const iv = Buffer.from(sealed.iv, 'base64');
  const tag = Buffer.from(sealed.tag, 'base64');
  if (iv.length !== 12) {
    throw new SecretStoreUnreadableError(`Invalid AES-GCM IV length for secret entry "${secretKey}" (${iv.length} bytes, expected 12)`);
  }
  if (tag.length !== 16) {
    throw new SecretStoreUnreadableError(`Invalid AES-GCM auth tag length for secret entry "${secretKey}" (${tag.length} bytes, expected 16)`);
  }
  let plainBuf: Buffer | null = null;
  try {
    const decipher = createDecipheriv('aes-256-gcm', masterKey, iv, { authTagLength: 16 });
    decipher.setAAD(buildEntryAad(secretKey));
    decipher.setAuthTag(tag);
    plainBuf = Buffer.concat([
      decipher.update(Buffer.from(sealed.ciphertext, 'base64')),
      decipher.final(),
    ]);
    return plainBuf.toString('utf8');
  } catch (err) {
    throw new SecretStoreUnreadableError(
      `Failed to decrypt AAD-bound secret entry "${secretKey}": ${err instanceof Error ? err.message : String(err)}`,
    );
  } finally {
    zeroBuffer(plainBuf);
  }
}

function isEncryptedEntryV2(entry: PersistedSecretEntry): entry is EncryptedSecretEntryV2 {
  return (
    typeof entry === 'object'
    && entry !== null
    && (entry as { version?: unknown }).version === 2
    && typeof (entry as { iv?: unknown }).iv === 'string'
    && typeof (entry as { tag?: unknown }).tag === 'string'
    && typeof (entry as { ciphertext?: unknown }).ciphertext === 'string'
  );
}

function writeAllSync(fd: number, buf: Uint8Array): void {
  let offset = 0;
  while (offset < buf.byteLength) {
    const written = writeSync(fd, buf, offset, buf.byteLength - offset);
    if (written <= 0) {
      throw new Error(`Short write to fd ${fd}: wrote ${offset}/${buf.byteLength} bytes`);
    }
    offset += written;
  }
}

const CREATE_SECRETS_LOCK_TABLE_SQL = 'CREATE TABLE IF NOT EXISTS _secrets_lock (id INTEGER PRIMARY KEY CHECK (id = 1), pid INTEGER NOT NULL, updated_at INTEGER NOT NULL);';
function ensureSecretsLockTable(db: Database): void { db.exec('PRAGMA journal_mode = DELETE;'); db.exec(CREATE_SECRETS_LOCK_TABLE_SQL); }
function recordSecretsLockHolder(db: Database): void { db.query('INSERT INTO _secrets_lock (id, pid, updated_at) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET pid = excluded.pid, updated_at = excluded.updated_at').run(process.pid, Date.now()); }
const inProcessAsyncLockQueues = new Map<string, Promise<void>>();
const activeInProcessAsyncLocks = new Set<string>();
const activeInProcessSyncLocks = new Set<string>();

/**
 * Acquire a kernel-released cross-process exclusive lock via SQLite `BEGIN IMMEDIATE`
 * (matching `home-lock.ts` / `main:process-lock.ts` — eliminates PID-file unlink reaping races
 * and releases automatically if a holder crashes or receives SIGKILL).
 *
 * Fails fast instead of deadlocking the JS event loop if the same lock path is currently held
 * synchronously or asynchronously by this process.
 */
function withCrossProcessLock<T>(lockDbPath: string, fn: () => T): T {
  const lockKey = resolve(lockDbPath);
  if (activeInProcessAsyncLocks.has(lockKey)) {
    throw new Error(
      `Refused synchronous vault lock acquisition on "${lockKey}" while already held asynchronously in this process`,
    );
  }
  if (activeInProcessSyncLocks.has(lockKey)) {
    throw new Error(
      `Refused re-entrant synchronous vault lock acquisition on "${lockKey}" in this process`,
    );
  }
  const db = new Database(lockDbPath);
  try {
    try { chmodSync(lockDbPath, 0o600); } catch { /* ignore */ }
    db.exec('PRAGMA busy_timeout = 15000;');
    ensureSecretsLockTable(db);
    db.exec('BEGIN IMMEDIATE;');
    activeInProcessSyncLocks.add(lockKey);
    try {
      recordSecretsLockHolder(db);
      const res = fn();
      db.exec('COMMIT;');
      return res;
    } catch (err) {
      try { db.exec('ROLLBACK;'); } catch { /* ignore */ }
      throw err;
    } finally {
      activeInProcessSyncLocks.delete(lockKey);
    }
  } finally {
    try { db.close(); } catch { /* ignore */ }
  }
}

async function withInProcessAsyncLock<T>(lockKey: string, fn: () => Promise<T>): Promise<T> {
  const prev = inProcessAsyncLockQueues.get(lockKey) ?? Promise.resolve();
  let release!: () => void;
  const next = new Promise<void>((resolveLock) => {
    release = resolveLock;
  });
  const chained = prev.catch(() => undefined).then(() => next);
  inProcessAsyncLockQueues.set(lockKey, chained);
  try {
    await prev.catch(() => undefined);
    return await fn();
  } finally {
    release();
    if (inProcessAsyncLockQueues.get(lockKey) === chained) {
      inProcessAsyncLockQueues.delete(lockKey);
    }
  }
}

function isSqliteBusyError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = (err as { code?: unknown }).code;
  if (code === 'SQLITE_BUSY' || code === 'SQLITE_LOCKED') return true;
  const msg = err instanceof Error ? err.message : String(err);
  return msg.includes('SQLITE_BUSY') || msg.includes('database is locked');
}

function sleepAsyncUnref(ms: number): Promise<void> {
  return new Promise((resolveTimer) => {
    const timer = setTimeout(resolveTimer, ms);
    unrefTimer(timer);
  });
}

/**
 * Acquire a cross-process exclusive lock asynchronously without ever blocking the JS event
 * loop or holding the synchronous vault write lock (`secrets.lock.sqlite`) across `await`.
 * Serializes concurrent in-process callers via an async Promise queue and acquires the SQLite
 * lock with `busy_timeout = 0` + non-blocking exponential backoff.
 */
async function withCrossProcessLockAsync<T>(
  lockDbPath: string,
  fn: () => Promise<T>,
  timeoutMs = DEFAULT_ASYNC_LOCK_TIMEOUT_MS,
): Promise<T> {
  const lockKey = resolve(lockDbPath);
  return withInProcessAsyncLock(lockKey, async () => {
    const db = new Database(lockDbPath);
    let acquired = false;
    try {
      try { chmodSync(lockDbPath, 0o600); } catch { /* ignore */ }
      db.exec('PRAGMA busy_timeout = 0;');
      const deadline = Date.now() + Math.max(100, timeoutMs);
      let backoffMs = 15;
      while (true) {
        try {
          ensureSecretsLockTable(db);
          db.exec('BEGIN IMMEDIATE;');
          acquired = true;
          break;
        } catch (err) {
          if (!isSqliteBusyError(err) || Date.now() >= deadline) {
            throw err;
          }
          const remaining = deadline - Date.now();
          await sleepAsyncUnref(Math.min(backoffMs, Math.max(1, remaining)));
          backoffMs = Math.min(100, backoffMs * 2);
        }
      }
      try {
        recordSecretsLockHolder(db);
        activeInProcessAsyncLocks.add(lockKey);
        const res = await fn();
        db.exec('COMMIT;');
        acquired = false;
        return res;
      } catch (err) {
        if (acquired) {
          try { db.exec('ROLLBACK;'); } catch { /* ignore */ }
          acquired = false;
        }
        throw err;
      } finally {
        activeInProcessAsyncLocks.delete(lockKey);
      }
    } finally {
      if (acquired) {
        try { db.exec('ROLLBACK;'); } catch { /* ignore */ }
      }
      try { db.close(); } catch { /* ignore */ }
    }
  });
}

function syncDirectoryBestEffort(dirPath: string): void {
  try {
    const fd = openSync(dirPath, 'r');
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch {
    // Some platforms/filesystems do not support fsync on directory descriptors
  }
}

function statIdentity(filePath: string): string | null {
  try {
    const st = statSync(filePath);
    return `${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

function writePrivateJsonAtomic(filePath: string, payload: unknown): void {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { chmodSync(dir, 0o700); } catch { /* ignore */ }
  const tmpPath = `${filePath}.tmp.${process.pid}.${randomBytes(6).toString('hex')}`;
  try {
    const fd = openSync(tmpPath, 'wx', 0o600);
    try {
      writeAllSync(fd, Buffer.from(JSON.stringify(payload, null, 2), 'utf8'));
      try { fchmodSync(fd, 0o600); } catch { /* ignore */ }
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmpPath, filePath);
    syncDirectoryBestEffort(dir);
  } catch (err) {
    try { unlinkSync(tmpPath); } catch { /* ignore */ }
    throw err;
  }
}

function readKeyBytesFromPath(keyPath: string): Buffer {
  if (statIdentity(keyPath) === null) {
    throw new SecretStoreUnreadableError('Missing secrets.key master keyfile for existing secrets.enc');
  }
  let hex: string;
  try {
    hex = readTextFileNoFollowSync(keyPath, { maxBytes: 4096 }).trim();
  } catch (err) {
    throw new SecretStoreUnreadableError(
      `Failed to read secrets.key master keyfile: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!HEX_64_RE.test(hex)) {
    throw new SecretStoreUnreadableError('Corrupt secrets.key master keyfile (expected exactly 64 hex characters)');
  }
  const buf = Buffer.from(hex, 'hex');
  if (buf.length !== 32) {
    zeroBuffer(buf);
    throw new SecretStoreUnreadableError('Corrupt secrets.key master keyfile (expected 32 bytes)');
  }
  return buf;
}

function readKeyMetaFromPath(keyMetaPath: string): MasterKeyMetaRecord | null {
  if (statIdentity(keyMetaPath) === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readTextFileNoFollowSync(keyMetaPath, { maxBytes: 65_536 }));
  } catch (err) {
    throw new SecretStoreUnreadableError(
      `Failed to parse secrets.key.meta: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!parsed || typeof parsed !== 'object') {
    throw new SecretStoreUnreadableError('Malformed secrets.key.meta metadata file');
  }
  const obj = parsed as Record<string, unknown>;
  if (
    obj['version'] !== 1
    || obj['storage'] !== 'keychain'
    || typeof obj['backend'] !== 'string'
    || !obj['backend'].trim()
    || typeof obj['fingerprint'] !== 'string'
    || !FINGERPRINT_HEX_16_RE.test(obj['fingerprint'])
    || typeof obj['updatedAt'] !== 'number'
  ) {
    throw new SecretStoreUnreadableError('Malformed secrets.key.meta metadata file');
  }
  const migratedAt = typeof obj['migratedAt'] === 'number' ? obj['migratedAt'] : undefined;
  return {
    version: 1,
    storage: 'keychain',
    backend: obj['backend'].trim(),
    fingerprint: obj['fingerprint'].toLowerCase(),
    ...(migratedAt !== undefined ? { migratedAt } : {}),
    ...(obj['keepInFile'] === true ? { keepInFile: true as const } : {}),
    updatedAt: obj['updatedAt'],
  };
}

/** Writes `secrets.key` unless there is one already; the answer says whether it was written. */
function writeKeyfileExclusive(keyPath: string, keyBytes: Buffer): boolean {
  const hexBytes = Buffer.from(keyBytes.toString('hex'), 'utf8');
  const dir = dirname(keyPath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { chmodSync(dir, 0o700); } catch { /* ignore on filesystems without chmod */ }
  const tmpKey = `${keyPath}.tmp.${process.pid}.${randomBytes(6).toString('hex')}`;
  try {
    const fd = openSync(tmpKey, 'wx', 0o600);
    try {
      writeAllSync(fd, hexBytes);
      try { fchmodSync(fd, 0o600); } catch { /* ignore on filesystems without fchmod */ }
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    try {
      linkSync(tmpKey, keyPath);
    } catch (linkErr) {
      const code = (linkErr as NodeJS.ErrnoException).code;
      if (code === 'EEXIST') {
        return false;
      }
      // Fallback for filesystems without hard-link support (EXDEV/EPERM/ENOTSUP/ENOSYS)
      if (code === 'EXDEV' || code === 'EPERM' || code === 'ENOTSUP' || code === 'ENOSYS') {
        try {
          const directFd = openSync(keyPath, 'wx', 0o600);
          try {
            writeAllSync(directFd, hexBytes);
            try { fchmodSync(directFd, 0o600); } catch { /* ignore on filesystems without fchmod */ }
            fsyncSync(directFd);
          } finally {
            closeSync(directFd);
          }
        } catch (directErr) {
          if ((directErr as NodeJS.ErrnoException).code === 'EEXIST') {
            return false;
          }
          throw directErr;
        }
      } else {
        throw linkErr;
      }
    }
    syncDirectoryBestEffort(dir);
    return true;
  } finally {
    zeroBuffer(hexBytes);
    try { unlinkSync(tmpKey); } catch { /* ignore */ }
  }
}

/** Notes that the key belongs in `secrets.key`, and puts it there when it is at hand. */
function keepKeyInFile(dataDir: string, key: Buffer | null): void {
  const keyMetaPath = join(dataDir, 'secrets.key.meta');
  withCrossProcessLock(join(dataDir, 'secrets.lock.sqlite'), () => {
    const meta = readKeyMetaFromPath(keyMetaPath);
    if (meta === null) return;
    // The note first: without it a key that lies in both places would be taken for one on its way into the keychain.
    if (!meta.keepInFile) writePrivateJsonAtomic(keyMetaPath, { ...meta, keepInFile: true, updatedAt: Date.now() } satisfies MasterKeyMetaRecord);
    if (key !== null) writeKeyfileExclusive(join(dataDir, 'secrets.key'), key);
  });
}

/** A service that was started without the desktop's settings still finds the user's session bus in its usual place. */
function usualSessionBusEnv(
  platform: NodeJS.Platform,
  env: Readonly<Record<string, string | undefined>>,
): Readonly<Record<string, string | undefined>> | null {
  if (platform !== 'linux' || env['DBUS_SESSION_BUS_ADDRESS']?.trim()) return null;
  const bus = join(env['XDG_RUNTIME_DIR']?.trim() || `/run/user/${process.getuid?.() ?? ''}`, 'bus');
  try {
    if (!statSync(bus).isSocket()) return null;
  } catch {
    return null;
  }
  return { ...env, DBUS_SESSION_BUS_ADDRESS: `unix:path=${bus}` };
}

const KEY_OUT_OF_REACH_HELP = 'Start GoodVibes once from a terminal on your desktop: '
  + 'it then puts the key back into secrets.key, where a service without the keychain can read it.';

const WAITS_FOR: Readonly<Record<OutOfReach | 'answer', string>> = {
  // Nobody can tell from outside whether it only takes long or shows a window.
  answer: 'GoodVibes waits for your keychain, which holds the key to your stored passwords and API keys. If it asks for its password, enter it.',
  locked: 'GoodVibes waits until you unlock your keychain, which holds the key to your stored passwords and API keys.',
  dismissed: 'GoodVibes waits until your keychain is unlocked, which holds the key to your stored passwords and API keys. To be asked for its password again: goodvibes service restart',
  silent: 'GoodVibes waits for your keychain, which does not answer. It holds the key to your stored passwords and API keys.',
  unavailable: `GoodVibes waits for your keychain, which it can't reach from here. ${KEY_OUT_OF_REACH_HELP}`,
};

/** An unlocked keychain has answered by then. */
const SAY_AFTER_MS = 1_000;
const LOOK_AGAIN_MS = 5_000;

/**
 * For a program on the desktop while a service waits for a keychain that it can't reach: puts the key into `secrets.key`,
 * where the service finds it. Does nothing while no service has asked for that.
 */
export async function bringKeyWithinReach(dataDir: string, keychainRunner: AsyncKeychainCommandRunner, signal: AbortSignal): Promise<void> {
  if (!readKeyMetaFromPath(join(dataDir, 'secrets.key.meta'))?.keepInFile || statIdentity(join(dataDir, 'secrets.key')) !== null) return;
  (await EncryptedSecretsStore.open(dataDir, { keychainRunner, wait: { signal, onWaiting: () => {} } })).dispose();
}

export function resolveKeyStorageMode(
  options?: Pick<EncryptedSecretsStoreOptions, 'keyStorage' | 'env'>,
): MasterKeyStorageMode {
  if (options?.keyStorage) return options.keyStorage;
  const env = options?.env ?? process.env;
  const raw = env['GOODVIBES_KEY_STORAGE']?.trim().toLowerCase();
  if (raw === 'file' || raw === 'keychain' || raw === 'auto') {
    return raw;
  }
  return 'auto';
}

/**
 * Extract sensitive leaf string values from JSON-serialized vault blobs (e.g. `payments.card.*`,
 * `email.account.*`, `calendar.account.*`, `mcp.*`) so daemon-wide redaction masks individual
 * tokens, passwords, and card numbers rather than only matching the raw outer JSON string.
 */
function collectRedactionStringsFromValue(raw: string, out: Set<string>): void {
  if (raw.length >= 4) out.add(raw);
  const trimmed = raw.trim();
  if (
    trimmed.length >= 4
    && trimmed !== raw
    && !/^\d{1,5}$/.test(trimmed)
    && !STRUCTURED_BENIGN_ENUM_VALUES.has(trimmed.toLowerCase())
  ) {
    out.add(trimmed);
  }
  const rawAuthMatch = /^(?:Bearer|Basic|Token)\s+(\S{4,})$/i.exec(trimmed);
  if (rawAuthMatch?.[1] && !/^\d{1,5}$/.test(rawAuthMatch[1]) && !STRUCTURED_BENIGN_ENUM_VALUES.has(rawAuthMatch[1].toLowerCase())) {
    out.add(rawAuthMatch[1]);
  }
  if (trimmed.length < 2 || (!trimmed.startsWith('{') && !trimmed.startsWith('['))) return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return;
  }
  const isJwkHint = (hint: string): boolean => /(?:^|[\s._-])jwk$/i.test(hint);
  const visit = (node: unknown, keyHint: string, depth: number, inJwkObject: boolean): void => {
    if (depth > 8 || node === null || node === undefined) return;
    if (typeof node === 'string') {
      const s = node.trim();
      const digits = s.replace(/[\s-]+/g, '');
      const looksLikeCardPan = /^\d{13,19}$/.test(digits);
      const looksLikePrivatePem = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/.test(s);
      // Never emit bare short purely-numeric values (such as 3-4 digit Amex/Visa CVVs,
      // ports, or years) as unconstrained global substring needles; CVV fields are
      // redacted in context by `@goodvibes/redaction` without corrupting PANs/timestamps.
      const isShortPurelyNumeric = /^\d{1,5}$/.test(s);
      // Always unwrap `Bearer` / `Basic` / `Token` credentials regardless of field name
      // (e.g. custom MCP header keys like `X-Custom-Header: Bearer <tok>`).
      const authMatch = /^(?:Bearer|Basic|Token)\s+(\S{4,})$/i.exec(s);
      if (authMatch?.[1] && !/^\d{1,5}$/.test(authMatch[1]) && !STRUCTURED_BENIGN_ENUM_VALUES.has(authMatch[1].toLowerCase())) {
        if (s.length >= 4) out.add(s);
        out.add(authMatch[1]);
      }
      const isJwkSecretField = inJwkObject && STRUCTURED_JWK_PRIVATE_FIELDS.has(keyHint);
      if (
        s.length >= 4
        && !isShortPurelyNumeric
        && (looksLikeCardPan || looksLikePrivatePem || isJwkSecretField || isStructuredSecretKeyHint(keyHint))
        && !STRUCTURED_BENIGN_ENUM_VALUES.has(s.toLowerCase())
      ) {
        out.add(s);
        if (looksLikeCardPan) out.add(digits);
      }
      return;
    }
    if (Array.isArray(node)) {
      for (const item of node) visit(item, keyHint, depth + 1, false);
      return;
    }
    if (typeof node === 'object') {
      const rec = node as Record<string, unknown>;
      const recIsJwk = typeof rec['kty'] === 'string' || isJwkHint(keyHint);
      for (const [k, v] of Object.entries(rec)) {
        visit(v, k, depth + 1, recIsJwk);
      }
    }
  };
  visit(parsed, '', 0, false);
}

/**
 * AES-256-GCM encrypted at-rest secrets store wired to GoodVibes's
 * Credential Scope Registry (`@goodvibes/policy`).
 * - Master key is wrapped in the OS Keychain / libsecret / Windows DPAPI when available
 *   (writing only non-secret `secrets.key.meta` on disk and wiping+unlinking plaintext `secrets.key`
 *   after verifying round-trip readback), with clean `0600` file fallback on headless/CI hosts.
 * - NEVER mints a new key on read when `secrets.enc` already exists (throws `SecretStoreUnreadableError`).
 * - Writes AAD-bound v2 envelopes (`['goodvibes.secrets.v1', key]` per entry + outer v2 AAD) while
 *   remaining backward-compatible with legacy un-AAD v1 vaults.
 * - Tracks `secrets.enc` stat identity across processes so concurrent CLI/daemon writes reload and merge cleanly.
 * - Supports pluggable external secret reference resolvers (e.g. `op://` via `@goodvibes/secrets-1password`).
 */
export class EncryptedSecretsStore implements ExternalSecretRefRegistry {
  private readonly dataDir: string;
  private readonly storePath: string;
  private readonly keyPath: string;
  private readonly keyMetaPath: string;
  private readonly lockPath: string;
  private readonly initLockPath: string;
  private readonly keyStorageMode: MasterKeyStorageMode;
  private readonly keychain: OsKeychainBackend | null;
  private readonly preloadedKeychainBackend: string | null;
  private activeStorage: MasterKeyStorageStatus;
  private masterKey: Buffer | null = null;
  private lastStoreIdentity: string | null = null;
  private entries: Record<string, StoredSecretEntry> = Object.create(null) as Record<string, StoredSecretEntry>;
  /** Keys that are answered with the entry of another one. */
  private readonly standIns = new Map<string, { readonly from: string; readonly onEnded: () => void }>();
  /** The name a version of GoodVibes that can come back looks for a key under. */
  private readonly formerNames = new Map<string, string>();
  private readonly externalRefResolvers = new Map<string, ExternalSecretRefResolver>();
  private readonly asyncExternalRefResolvers = new WeakSet<ExternalSecretRefResolver>();
  private readonly externalRefCache = new Map<string, { readonly scheme: string; readonly value: string; readonly expiresAt: number }>();
  private readonly externalRedactionValues = new Set<string>();
  private readonly inFlightExternalRefs = new Map<string, Promise<string | undefined>>();
  private cacheGeneration = 0;
  private readonly externalRefCacheTtlMs: number;
  private readonly externalRefCacheMaxEntries: number;
  private readonly nowFn: () => number;

  constructor(
    dataDir: string,
    options?: EncryptedSecretsStoreOptions,
    preloaded?: InternalPreloadedKeychainState,
  ) {
    this.dataDir = dataDir;
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    try { chmodSync(dataDir, 0o700); } catch { /* ignore on filesystems without chmod */ }
    this.storePath = join(dataDir, 'secrets.enc');
    this.keyPath = join(dataDir, 'secrets.key');
    this.keyMetaPath = join(dataDir, 'secrets.key.meta');
    this.lockPath = join(dataDir, 'secrets.lock.sqlite');
    this.initLockPath = join(dataDir, 'secrets.init.lock.sqlite');
    this.keyStorageMode = resolveKeyStorageMode(options);
    const rawTtl = options?.externalRefCacheTtlMs ?? DEFAULT_EXTERNAL_REF_CACHE_TTL_MS;
    this.externalRefCacheTtlMs = Math.max(0, Number.isFinite(rawTtl) ? rawTtl : DEFAULT_EXTERNAL_REF_CACHE_TTL_MS);
    const rawMax = options?.externalRefCacheMaxEntries ?? DEFAULT_EXTERNAL_REF_CACHE_MAX_ENTRIES;
    this.externalRefCacheMaxEntries = Math.max(1, Math.min(1024, Math.floor(Number.isFinite(rawMax) ? rawMax : DEFAULT_EXTERNAL_REF_CACHE_MAX_ENTRIES)));
    this.nowFn = options?.now ?? Date.now;
    this.keychain = this.keyStorageMode === 'file' || (this.keyStorageMode !== 'keychain' && this.isKeyKeptInFile())
      ? null
      : (options?.keychain
        ?? createPlatformOsKeychainBackend({
          dataDir,
          runner: options?.keychainRunner,
          platform: options?.platform,
          env: options?.env,
        }));
    this.preloadedKeychainBackend = preloaded?.backend ?? null;
    if (preloaded) {
      this.masterKey = Buffer.from(preloaded.masterKey);
      this.activeStorage = {
        storage: 'keychain',
        backend: preloaded.backend,
        hardened: true,
      };
    } else {
      this.activeStorage = { storage: 'file', hardened: false };
    }
    this.load();
  }

  /**
   * Async factory for callers wiring an async OS keychain backend (such as `@goodvibes/sandbox`'s
   * `spawnContainedProcess`-backed command runner). Transparently loads, creates, or migrates
   * plaintext `secrets.key` into the OS keychain, verifies round-trip readback, and returns a
   * ready `EncryptedSecretsStore` instance.
   */
  static async open(
    dataDir: string,
    options?: EncryptedSecretsStoreAsyncOptions,
  ): Promise<EncryptedSecretsStore> {
    const mode = resolveKeyStorageMode(options);
    const baseSyncOptions: EncryptedSecretsStoreOptions = {
      ...(options?.keyStorage !== undefined ? { keyStorage: options.keyStorage } : {}),
      ...(options?.keychain !== undefined ? { keychain: options.keychain } : {}),
      ...(options?.platform !== undefined ? { platform: options.platform } : {}),
      ...(options?.env !== undefined ? { env: options.env } : {}),
      ...(options?.externalRefCacheTtlMs !== undefined ? { externalRefCacheTtlMs: options.externalRefCacheTtlMs } : {}),
      ...(options?.externalRefCacheMaxEntries !== undefined ? { externalRefCacheMaxEntries: options.externalRefCacheMaxEntries } : {}),
      ...(options?.now !== undefined ? { now: options.now } : {}),
    };
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    try { chmodSync(dataDir, 0o700); } catch { /* ignore */ }
    const storePath = join(dataDir, 'secrets.enc');
    const keyPath = join(dataDir, 'secrets.key');
    const keyMetaPath = join(dataDir, 'secrets.key.meta');
    const openWithKeyFile = (): EncryptedSecretsStore => new EncryptedSecretsStore(dataDir, { ...baseSyncOptions, keyStorage: 'file' });
    const existingMeta = readKeyMetaFromPath(keyMetaPath);
    const hasKeyFile = statIdentity(keyPath) !== null;
    if (options?.leaveKeyInPlace && (hasKeyFile || existingMeta === null)) return openWithKeyFile();
    if (hasKeyFile && existingMeta?.keepInFile && mode !== 'keychain') return openWithKeyFile();
    const effectiveRunner = options?.asyncKeychainRunner ?? options?.keychainRunner;
    const asyncKeychain = mode === 'file'
      ? null
      : (options?.asyncKeychain
        ?? createPlatformAsyncOsKeychainBackend({
          dataDir,
          runner: effectiveRunner,
          platform: options?.platform,
          env: options?.env,
        }));

    if (!asyncKeychain) {
      return new EncryptedSecretsStore(dataDir, baseSyncOptions);
    }

    // Keep the async OS keychain initialization lock (`secrets.init.lock.sqlite`) separate from the
    // synchronous vault write lock (`secrets.lock.sqlite`) so `open()` NEVER holds `secrets.lock.sqlite`
    // across `await` (preventing same-process self-deadlock & 15s event-loop freeze when sync vault
    // operations run concurrently), while committing disk metadata atomically under `secrets.lock.sqlite`.
    const lockPath = join(dataDir, 'secrets.lock.sqlite');
    const initLockPath = join(dataDir, 'secrets.init.lock.sqlite');

    let available = false;
    try {
      available = await asyncKeychain.isAvailable();
    } catch {
      available = false;
    }

    /** Called when the key lies out of reach; the answer goes into the error message. */
    const askForKey = (): string => {
      if (!options?.needsKeyAtEveryStart || mode === 'keychain') return '';
      try { keepKeyInFile(dataDir, null); } catch { return ''; }
      return `. ${KEY_OUT_OF_REACH_HELP}`;
    };
    const keychainOnUsualBus = async (): Promise<AsyncOsKeychainBackend | null> => {
      const busEnv = options?.asyncKeychain ? null : usualSessionBusEnv(options?.platform ?? process.platform, options?.env ?? process.env);
      const onUsualBus = busEnv && createPlatformAsyncOsKeychainBackend({ dataDir, runner: effectiveRunner, platform: options?.platform, env: busEnv });
      return onUsualBus && await onUsualBus.isAvailable() ? onUsualBus : null;
    };
    const keyThatFits = (key: Buffer | null, meta: MasterKeyMetaRecord): Buffer => {
      if (!key) {
        throw new SecretStoreUnreadableError(
          `Missing master key in OS keychain (${meta.backend}) for existing vault`,
        );
      }
      if (computeMasterKeyFingerprint(key) !== meta.fingerprint) {
        zeroBuffer(key);
        throw new SecretStoreUnreadableError(
          `OS keychain (${meta.backend}) master key fingerprint mismatch`,
        );
      }
      return key;
    };

    /** Opens the vault as soon as its key can be had, from the keychain or from `secrets.key`. */
    const openOnceInReach = async (wait: KeychainWait, meta: MasterKeyMetaRecord): Promise<EncryptedSecretsStore> => {
      let mayAsk = true;
      let looksWithoutKeychain = 0;
      let last: OutOfReach | undefined;
      while (true) {
        const isAsking = mayAsk && last !== 'silent' ? setTimeout(() => { wait.onWaiting(WAITS_FOR.answer); }, last ? LOOK_AGAIN_MS : SAY_AFTER_MS) : undefined;
        try {
          const keychain = available ? asyncKeychain : await keychainOnUsualBus();
          if (!keychain) throw new OsKeychainError('unavailable', meta.backend, 'No session bus');
          const key = keyThatFits(await keychain.getMasterKey({ mayAsk, signal: wait.signal }), meta);
          try {
            if (mode === 'keychain' || (available && !readKeyMetaFromPath(keyMetaPath)?.keepInFile)) {
              return new EncryptedSecretsStore(dataDir, baseSyncOptions, { masterKey: key, backend: keychain.name });
            }
            keepKeyInFile(dataDir, key);
            return openWithKeyFile();
          } finally {
            zeroBuffer(key);
          }
        } catch (err) {
          wait.signal.throwIfAborted();
          const why = whyOutOfReach(err);
          if (why === undefined) {
            throw err instanceof SecretStoreUnreadableError
              ? err
              : new SecretStoreUnreadableError(`Failed to read master key from OS keychain (${meta.backend}): ${err instanceof Error ? err.message : String(err)}`);
          }
          // Whoever closes the window is not asked again and again.
          if (why === 'dismissed') mayAsk = false;
          last = why;
          looksWithoutKeychain = why === 'unavailable' ? looksWithoutKeychain + 1 : 0;
          // One that only just comes up, as after the login, needs no help.
          if (looksWithoutKeychain === 2) askForKey();
          if (looksWithoutKeychain !== 1) wait.onWaiting(WAITS_FOR[why]);
        } finally {
          clearTimeout(isAsking);
        }
        await pause(LOOK_AGAIN_MS, undefined, { signal: wait.signal });
        if (statIdentity(keyPath) !== null) return openWithKeyFile();
      }
    };
    if (options?.wait && existingMeta && !hasKeyFile && (available || mode === 'keychain' || statIdentity(storePath) !== null)) {
      return openOnceInReach(options.wait, existingMeta);
    }

    if (!available) {
      if (mode === 'keychain') {
        throw new KeyOutOfReachError(
          `OS keychain (${asyncKeychain.name}) is unavailable while keyStorage="keychain" is enforced`,
        );
      }
      if (existingMeta && statIdentity(storePath) !== null && !hasKeyFile) {
        let key: Buffer | null = null;
        try {
          key = await (await keychainOnUsualBus())?.getMasterKey() ?? null;
          if (key && computeMasterKeyFingerprint(key) === existingMeta.fingerprint) {
            if (!options?.needsKeyAtEveryStart) return new EncryptedSecretsStore(dataDir, baseSyncOptions, { masterKey: key, backend: existingMeta.backend });
            keepKeyInFile(dataDir, key);
            return openWithKeyFile();
          }
        } catch {
          // Not to be had there either
        } finally {
          zeroBuffer(key);
        }
        throw new KeyOutOfReachError(
          `Vault master key is stored in OS keychain (${existingMeta.backend}), which is currently unavailable${askForKey()}`,
        );
      }
      return openWithKeyFile();
    }

    const readExistingKeychainMasterKey = async (meta: MasterKeyMetaRecord): Promise<Buffer> => {
      let kcKey: Buffer | null = null;
      try {
        kcKey = await asyncKeychain.getMasterKey();
      } catch (err) {
        const why = whyOutOfReach(err);
        const message = `Failed to read master key from OS keychain (${meta.backend}): ${err instanceof Error ? err.message : String(err)}${why === 'unavailable' ? askForKey() : ''}`;
        throw why ? new KeyOutOfReachError(message) : new SecretStoreUnreadableError(message);
      }
      return keyThatFits(kcKey, meta);
    };

    let hydratedKey: Buffer | null = null;
    try {
      // Fast read-only path: existing keychain-backed vault with no pending secrets.key migration
      // needs no exclusive cross-process lock across async OS keychain IPC.
      if (existingMeta !== null && statIdentity(keyPath) === null) {
        hydratedKey = await readExistingKeychainMasterKey(existingMeta);
        if (existingMeta.keepInFile && mode !== 'keychain') {
          keepKeyInFile(dataDir, hydratedKey);
          return openWithKeyFile();
        }
      } else {
        hydratedKey = await withCrossProcessLockAsync(initLockPath, async () => {
          for (let attempt = 0; attempt < 3; attempt += 1) {
            const snapshot = withCrossProcessLock(lockPath, () => {
              const meta = readKeyMetaFromPath(keyMetaPath);
              const hasPlainKey = statIdentity(keyPath) !== null;
              const hasStore = statIdentity(storePath) !== null;
              const diskKey = hasPlainKey ? readKeyBytesFromPath(keyPath) : null;
              return { meta, hasPlainKey, hasStore, diskKey };
            });

            // 1. Plaintext `secrets.key` exists -> transparently migrate into async OS keychain with readback verification
            if (snapshot.hasPlainKey && snapshot.diskKey !== null) {
              const diskKey = snapshot.diskKey;
              let readback: Buffer | null = null;
              try {
                const diskFingerprint = computeMasterKeyFingerprint(diskKey);
                // Verify metadata consistency BEFORE writing to the OS keychain so we never overwrite a mismatched slot.
                if (snapshot.meta !== null && snapshot.meta.fingerprint !== diskFingerprint) {
                  throw new SecretStoreUnreadableError(
                    `OS keychain (${snapshot.meta.backend}) master key fingerprint mismatch during migration`,
                  );
                }
                await asyncKeychain.setMasterKey(diskKey);
                readback = await asyncKeychain.getMasterKey();
                if (!readback || readback.length !== 32 || !readback.equals(diskKey)) {
                  throw new OsKeychainError(
                    'error',
                    asyncKeychain.name,
                    'Keychain readback verification failed during migration; keeping secrets.key intact',
                  );
                }
                const committed = withCrossProcessLock(lockPath, () => {
                  const latestMeta = readKeyMetaFromPath(keyMetaPath);
                  if (latestMeta !== null && latestMeta.fingerprint !== diskFingerprint) {
                    throw new SecretStoreUnreadableError(
                      `OS keychain (${latestMeta.backend}) master key fingerprint mismatch during migration`,
                    );
                  }
                  if (statIdentity(keyPath) !== null) {
                    const latestDiskKey = readKeyBytesFromPath(keyPath);
                    try {
                      if (!latestDiskKey.equals(diskKey)) {
                        return false; // Disk key rotated concurrently; retry
                      }
                    } finally {
                      zeroBuffer(latestDiskKey);
                    }
                  } else if (latestMeta === null) {
                    return false; // State changed concurrently; retry
                  }
                  const now = Date.now();
                  writePrivateJsonAtomic(keyMetaPath, {
                    version: 1,
                    storage: 'keychain',
                    backend: asyncKeychain.name,
                    fingerprint: diskFingerprint,
                    migratedAt: latestMeta?.migratedAt ?? snapshot.meta?.migratedAt ?? now,
                    updatedAt: now,
                  } satisfies MasterKeyMetaRecord);
                  if (statIdentity(keyPath) !== null) {
                    secureWipeAndUnlinkFile(keyPath);
                  }
                  return true;
                });
                if (committed) {
                  return diskKey;
                }
                zeroBuffer(diskKey);
                continue;
              } catch (err) {
                zeroBuffer(diskKey);
                if (err instanceof SecretStoreUnreadableError) {
                  throw err;
                }
                if (mode === 'keychain') {
                  throw new SecretStoreUnreadableError(
                    `Failed to migrate secrets.key into OS keychain (${asyncKeychain.name}): ${err instanceof Error ? err.message : String(err)}`,
                  );
                }
                return null;
              } finally {
                zeroBuffer(readback);
              }
            }

            // 2. Existing keychain-backed vault (`secrets.key.meta` present)
            if (snapshot.meta !== null) {
              return await readExistingKeychainMasterKey(snapshot.meta);
            }

            // 3. Existing `secrets.enc` with neither `secrets.key` nor `secrets.key.meta` -> never mint
            if (snapshot.hasStore) {
              throw new SecretStoreUnreadableError(
                'Missing secrets.key master keyfile and secrets.key.meta for existing secrets.enc',
              );
            }

            // 4. Brand-new vault -> mint 32-byte key, store + verify readback in async OS keychain,
            //    then commit non-secret meta strictly under synchronous `secrets.lock.sqlite` ONLY if
            //    no concurrent writer created `secrets.key`/`secrets.key.meta`/`secrets.enc` in the meantime.
            //    Both `open()` and sync keychain initializers/migrators coordinate on `initLockPath`
            //    (strictly ordered `initLockPath -> lockPath`), preventing a concurrent sync writer from
            //    minting a keychain key that `setMasterKey(fresh)` would overwrite.
            const fresh = randomBytes(32);
            let readback: Buffer | null = null;
            try {
              if (
                readKeyMetaFromPath(keyMetaPath) !== null
                || statIdentity(keyPath) !== null
                || statIdentity(storePath) !== null
              ) {
                zeroBuffer(fresh);
                continue;
              }
              await asyncKeychain.setMasterKey(fresh);
              readback = await asyncKeychain.getMasterKey();
              if (!readback || readback.length !== 32 || !readback.equals(fresh)) {
                throw new OsKeychainError(
                  'error',
                  asyncKeychain.name,
                  'Keychain readback verification failed while initializing vault master key',
                );
              }
              const freshFingerprint = computeMasterKeyFingerprint(fresh);
              const committed = withCrossProcessLock(lockPath, () => {
                if (
                  readKeyMetaFromPath(keyMetaPath) !== null
                  || statIdentity(keyPath) !== null
                  || statIdentity(storePath) !== null
                ) {
                  return false; // Concurrent sync writer initialized the vault; retry to adopt/migrate it
                }
                writePrivateJsonAtomic(keyMetaPath, {
                  version: 1,
                  storage: 'keychain',
                  backend: asyncKeychain.name,
                  fingerprint: freshFingerprint,
                  updatedAt: Date.now(),
                } satisfies MasterKeyMetaRecord);
                return true;
              });
              if (committed) {
                return fresh;
              }
              zeroBuffer(fresh);
              continue;
            } catch (err) {
              zeroBuffer(fresh);
              if (err instanceof SecretStoreUnreadableError) {
                throw err;
              }
              if (mode === 'keychain') {
                throw new SecretStoreUnreadableError(
                  `Failed to initialize master key in OS keychain (${asyncKeychain.name}): ${err instanceof Error ? err.message : String(err)}`,
                );
              }
              return null;
            } finally {
              zeroBuffer(readback);
            }
          }
          throw new SecretStoreUnreadableError(
            `Vault master key state changed concurrently during initialization in ${dataDir}`,
          );
        });
      }

      if (hydratedKey !== null) {
        return new EncryptedSecretsStore(dataDir, baseSyncOptions, {
          masterKey: hydratedKey,
          backend: asyncKeychain.name,
        });
      }
      return new EncryptedSecretsStore(dataDir, { ...baseSyncOptions, keyStorage: 'file' });
    } finally {
      zeroBuffer(hydratedKey);
    }
  }

  /**
   * Report whether the vault master key is currently protected by an OS keychain or falls back
   * to a `0600` keyfile on disk, so diagnostics/CLI/UI can surface hardening status accurately.
   */
  masterKeyStorageStatus(): MasterKeyStorageStatus {
    if (this.activeStorage.storage === 'keychain' && this.activeStorage.backend) {
      return {
        storage: 'keychain',
        backend: this.activeStorage.backend,
        hardened: this.activeStorage.hardened,
      };
    }
    return {
      storage: 'file',
      hardened: false,
    };
  }

  /**
   * Explicitly zero the in-memory master key buffer and clear in-memory cached entries.
   */
  dispose(): void {
    zeroBuffer(this.masterKey);
    this.masterKey = null;
    this.entries = Object.create(null) as Record<string, StoredSecretEntry>;
    this.lastStoreIdentity = null;
    this.cacheGeneration += 1;
    this.externalRefResolvers.clear();
    this.externalRefCache.clear();
    this.externalRedactionValues.clear();
    this.inFlightExternalRefs.clear();
  }

  private isKeychainUsable(): boolean {
    if (this.keyStorageMode === 'file' || !this.keychain) return false;
    try {
      return this.keychain.isAvailable();
    } catch {
      return false;
    }
  }

  private readKeyBytesFromDisk(): Buffer {
    return readKeyBytesFromPath(this.keyPath);
  }

  /** The metadata of a key that lies in the OS keychain. */
  private readKeyMetaFromDisk(): MasterKeyMetaRecord | null {
    return this.isKeyKeptInFile() ? null : readKeyMetaFromPath(this.keyMetaPath);
  }

  private isKeyKeptInFile(): boolean {
    return statIdentity(this.keyPath) !== null && readKeyMetaFromPath(this.keyMetaPath)?.keepInFile === true;
  }

  private readMasterKeyFromDisk(): Buffer {
    const key = this.readKeyBytesFromDisk();
    this.setCachedMasterKey(key);
    this.activeStorage = { storage: 'file', hardened: false };
    return key;
  }

  private setCachedMasterKey(nextKey: Buffer): void {
    if (this.masterKey && this.masterKey !== nextKey) {
      zeroBuffer(this.masterKey);
    }
    this.masterKey = nextKey;
  }

  private storeAndVerifyInKeychain(key: Buffer, migrated: boolean): MasterKeyMetaRecord {
    if (!this.keychain) {
      throw new OsKeychainError('unavailable', 'none', 'No OS keychain backend configured');
    }
    this.keychain.setMasterKey(key);
    let readback: Buffer | null = null;
    try {
      readback = this.keychain.getMasterKey();
      if (!readback || readback.length !== 32 || !readback.equals(key)) {
        throw new OsKeychainError(
          'error',
          this.keychain.name,
          'OS keychain readback verification failed (stored key did not round-trip identically)',
        );
      }
    } finally {
      zeroBuffer(readback);
    }
    const now = Date.now();
    const meta: MasterKeyMetaRecord = {
      version: 1,
      storage: 'keychain',
      backend: this.keychain.name,
      fingerprint: computeMasterKeyFingerprint(key),
      ...(migrated ? { migratedAt: now } : {}),
      updatedAt: now,
    };
    writePrivateJsonAtomic(this.keyMetaPath, meta);
    return meta;
  }

  /**
   * Transparently migrate an existing plaintext `secrets.key` into the active OS keychain,
   * verify round-trip readback, write non-secret `secrets.key.meta`, and wipe+unlink `secrets.key`.
   * Returns the verified 32-byte master key on success, or `null` if fallback to file storage is allowed.
   */
  private tryMigratePlaintextKeyToKeychain(alreadyLocked: boolean): Buffer | null {
    if (!this.isKeychainUsable() || !this.keychain) return null;

    const runMigration = (): Buffer | null => {
      if (statIdentity(this.keyPath) === null) {
        // Another process already completed migration.
        return null;
      }
      const diskKey = this.readKeyBytesFromDisk();
      try {
        const existingMeta = this.readKeyMetaFromDisk();
        const diskFingerprint = computeMasterKeyFingerprint(diskKey);
        if (existingMeta !== null && existingMeta.fingerprint !== diskFingerprint) {
          throw new SecretStoreUnreadableError(
            `OS keychain (${existingMeta.backend}) master key fingerprint mismatch during migration`,
          );
        }
        const meta = this.storeAndVerifyInKeychain(diskKey, true);
        secureWipeAndUnlinkFile(this.keyPath);
        this.activeStorage = {
          storage: 'keychain',
          backend: meta.backend,
          hardened: true,
        };
        return diskKey;
      } catch (err) {
        zeroBuffer(diskKey);
        if (err instanceof SecretStoreUnreadableError) {
          throw err;
        }
        if (this.keyStorageMode === 'keychain') {
          throw new SecretStoreUnreadableError(
            `Failed to migrate plaintext secrets.key to OS keychain (${this.keychain!.name}): ${err instanceof Error ? err.message : String(err)}`,
          );
        }
        // Zero data loss: plaintext `secrets.key` was untouched; fall back cleanly to file mode.
        this.activeStorage = { storage: 'file', hardened: false };
        return null;
      }
    };

    return alreadyLocked
      ? runMigration()
      : withCrossProcessLock(this.initLockPath, () =>
          withCrossProcessLock(this.lockPath, runMigration),
        );
  }

  private needsKeychainInitLock(): boolean {
    if (!this.isKeychainUsable() && this.preloadedKeychainBackend === null) return false;
    return statIdentity(this.keyPath) !== null || statIdentity(this.keyMetaPath) === null;
  }

  /**
   * Acquire the vault write lock(s) in strict canonical order (`initLockPath` -> `lockPath`)
   * whenever a synchronous write may initialize, migrate, or restore the OS keychain master key.
   * Coordinates with async `EncryptedSecretsStore.open()` without ever inverting lock order.
   */
  private withWriteLock<T>(fn: () => T): T {
    if (this.needsKeychainInitLock()) {
      return withCrossProcessLock(this.initLockPath, () =>
        withCrossProcessLock(this.lockPath, fn),
      );
    }
    const outcome = withCrossProcessLock(
      this.lockPath,
      (): { readonly ok: true; readonly value: T } | { readonly ok: false } => {
        if (this.needsKeychainInitLock()) {
          return { ok: false };
        }
        return { ok: true, value: fn() };
      },
    );
    if (!outcome.ok) {
      return withCrossProcessLock(this.initLockPath, () =>
        withCrossProcessLock(this.lockPath, fn),
      );
    }
    return outcome.value;
  }

  private readMasterKeyFromKeychain(meta: MasterKeyMetaRecord): Buffer {
    if (this.preloadedKeychainBackend && this.masterKey !== null && this.preloadedKeychainBackend === meta.backend) {
      const fp = computeMasterKeyFingerprint(this.masterKey);
      if (fp !== meta.fingerprint) {
        throw new SecretStoreUnreadableError(
          `OS keychain (${meta.backend}) master key fingerprint changed on disk; restart to pick up the current key`,
        );
      }
      this.activeStorage = {
        storage: 'keychain',
        backend: meta.backend,
        hardened: true,
      };
      return this.masterKey;
    }
    if (!this.isKeychainUsable() || !this.keychain) {
      throw new SecretStoreUnreadableError(
        `Vault master key is stored in OS keychain (${meta.backend}), which is currently unavailable`,
      );
    }
    let kcKey: Buffer | null = null;
    try {
      kcKey = this.keychain.getMasterKey();
    } catch (err) {
      throw new SecretStoreUnreadableError(
        `Failed to read master key from OS keychain (${meta.backend}): ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (!kcKey) {
      throw new SecretStoreUnreadableError(
        `Missing master key in OS keychain (${meta.backend}) for existing secrets.enc`,
      );
    }
    const fp = computeMasterKeyFingerprint(kcKey);
    if (fp !== meta.fingerprint) {
      zeroBuffer(kcKey);
      throw new SecretStoreUnreadableError(
        `OS keychain (${meta.backend}) master key fingerprint mismatch for secrets.enc`,
      );
    }
    this.activeStorage = {
      storage: 'keychain',
      backend: meta.backend,
      hardened: true,
    };
    return kcKey;
  }

  private resolveMasterKeyForRead(alreadyLocked = false): Buffer {
    const hasPlaintextKey = statIdentity(this.keyPath) !== null;
    if (hasPlaintextKey && this.isKeychainUsable()) {
      const migrated = this.tryMigratePlaintextKeyToKeychain(alreadyLocked);
      if (migrated !== null) {
        return migrated;
      }
    }

    const meta = this.readKeyMetaFromDisk();
    if (meta !== null) {
      if (this.isKeychainUsable() || (this.preloadedKeychainBackend !== null && this.masterKey !== null)) {
        return this.readMasterKeyFromKeychain(meta);
      }
      if (statIdentity(this.keyPath) !== null && this.keyStorageMode !== 'keychain') {
        this.activeStorage = { storage: 'file', hardened: false };
        return this.readKeyBytesFromDisk();
      }
      throw new SecretStoreUnreadableError(
        `Vault master key is stored in OS keychain (${meta.backend}), which is currently unavailable`,
      );
    }

    if (this.keyStorageMode === 'keychain') {
      throw new SecretStoreUnreadableError(
        'Keychain master-key storage is enforced, but no OS keychain backend is available to migrate or unlock secrets.enc',
      );
    }
    this.activeStorage = { storage: 'file', hardened: false };
    return this.readKeyBytesFromDisk();
  }

  private ensureMasterKeyForWrite(): Buffer {
    const currentKeyId = statIdentity(this.keyPath);
    const meta = this.readKeyMetaFromDisk();

    if (this.masterKey !== null) {
      if (meta !== null) {
        const cachedFp = computeMasterKeyFingerprint(this.masterKey);
        if (cachedFp !== meta.fingerprint) {
          throw new SecretStoreUnreadableError(
            `Refusing to write a secrets store: this process's cached encryption key no longer matches ${this.keyMetaPath}. `
            + 'The master key changed after this process started; restart the process to pick up the current key.',
          );
        }
        if (this.isKeychainUsable() && this.keychain) {
          let kcKey: Buffer | null = null;
          try {
            kcKey = this.keychain.getMasterKey();
            if (!kcKey || !kcKey.equals(this.masterKey)) {
              throw new SecretStoreUnreadableError(
                `Refusing to write a secrets store: OS keychain (${meta.backend}) master key no longer matches this process's cached key.`,
              );
            }
          } catch (err) {
            if (err instanceof SecretStoreUnreadableError) throw err;
            throw new SecretStoreUnreadableError(
              `Refusing to write a secrets store: unable to verify OS keychain (${meta.backend}) master key: ${err instanceof Error ? err.message : String(err)}`,
            );
          } finally {
            zeroBuffer(kcKey);
          }
          this.activeStorage = { storage: 'keychain', backend: meta.backend, hardened: true };
          return this.masterKey;
        }
        if (this.preloadedKeychainBackend === meta.backend) {
          this.activeStorage = { storage: 'keychain', backend: meta.backend, hardened: true };
          return this.masterKey;
        }
        throw new SecretStoreUnreadableError(
          `Refusing to write a secrets store: OS keychain (${meta.backend}) is unavailable.`,
        );
      }

      if (currentKeyId !== null) {
        const onDisk = this.readKeyBytesFromDisk();
        let matches = false;
        try {
          matches = onDisk.equals(this.masterKey);
        } finally {
          zeroBuffer(onDisk);
        }
        if (!matches) {
          throw new SecretStoreUnreadableError(
            `Refusing to write a secrets store: this process's cached encryption key no longer matches the keyfile at ${this.keyPath}. `
            + 'The keyfile changed after this process started; restart the process to pick up the current key.',
          );
        }
        if (this.isKeychainUsable()) {
          const migrated = this.tryMigratePlaintextKeyToKeychain(true);
          if (migrated !== null) {
            zeroBuffer(migrated);
            return this.masterKey;
          }
        }
        if (this.keyStorageMode === 'keychain') {
          throw new SecretStoreUnreadableError(
            'Keychain master-key storage is enforced, but no OS keychain backend is available to migrate plaintext secrets.key',
          );
        }
        this.activeStorage = { storage: 'file', hardened: false };
        return this.masterKey;
      }

      // Neither secrets.key nor secrets.key.meta exists while this process holds the cached master key.
      if (
        this.activeStorage.storage === 'keychain'
        || this.preloadedKeychainBackend !== null
        || this.keyStorageMode === 'keychain'
      ) {
        if (this.isKeychainUsable() && this.keychain) {
          const restoredMeta = this.storeAndVerifyInKeychain(this.masterKey, false);
          this.activeStorage = { storage: 'keychain', backend: restoredMeta.backend, hardened: true };
          return this.masterKey;
        }
        if (this.preloadedKeychainBackend !== null) {
          const restoredMeta: MasterKeyMetaRecord = {
            version: 1,
            storage: 'keychain',
            backend: this.preloadedKeychainBackend,
            fingerprint: computeMasterKeyFingerprint(this.masterKey),
            updatedAt: Date.now(),
          };
          writePrivateJsonAtomic(this.keyMetaPath, restoredMeta);
          this.activeStorage = { storage: 'keychain', backend: this.preloadedKeychainBackend, hardened: true };
          return this.masterKey;
        }
        throw new SecretStoreUnreadableError(
          this.keyStorageMode === 'keychain'
            ? 'Refusing to write plaintext secrets.key while keyStorage="keychain" is enforced and no OS keychain backend is available'
            : 'Refusing to downgrade keychain-backed master key to plaintext secrets.key after secrets.key.meta disappeared while the OS keychain backend is unavailable',
        );
      }

      // Keyfile was removed while this process holds the cached master key: restore atomically with O_EXCL.
      if (writeKeyfileExclusive(this.keyPath, this.masterKey)) {
        return this.masterKey;
      }
      // Lost restore race: verify the winner wrote the identical key, else refuse write.
      const onDisk = this.readKeyBytesFromDisk();
      let matches = false;
      try {
        matches = onDisk.equals(this.masterKey);
      } finally {
        zeroBuffer(onDisk);
      }
      if (!matches) {
        throw new SecretStoreUnreadableError(
          `Refusing to write a secrets store: the keyfile at ${this.keyPath} was replaced by another process `
          + 'and no longer matches this process\'s cached key. Restart the process to pick up the current key.',
        );
      }
      return this.masterKey;
    }

    if (currentKeyId !== null) {
      if (this.isKeychainUsable()) {
        const migrated = this.tryMigratePlaintextKeyToKeychain(true);
        if (migrated !== null) {
          this.setCachedMasterKey(migrated);
          return migrated;
        }
      }
      if (this.keyStorageMode === 'keychain') {
        throw new SecretStoreUnreadableError(
          'Keychain master-key storage is enforced, but no OS keychain backend is available to migrate plaintext secrets.key',
        );
      }
      return this.readMasterKeyFromDisk();
    }

    if (meta !== null) {
      const kcKey = this.readMasterKeyFromKeychain(meta);
      this.setCachedMasterKey(kcKey);
      return kcKey;
    }

    if (existsSync(this.storePath)) {
      this.masterKey = null;
      throw new SecretStoreUnreadableError('Refusing to mint a new secrets.key while secrets.enc already exists');
    }

    const fresh = randomBytes(32);
    if (this.isKeychainUsable()) {
      try {
        const createdMeta = this.storeAndVerifyInKeychain(fresh, false);
        this.activeStorage = {
          storage: 'keychain',
          backend: createdMeta.backend,
          hardened: true,
        };
        this.setCachedMasterKey(fresh);
        return fresh;
      } catch (err) {
        if (this.keyStorageMode === 'keychain') {
          zeroBuffer(fresh);
          throw new SecretStoreUnreadableError(
            `Failed to store new master key in OS keychain (${this.keychain?.name ?? 'unknown'}): ${err instanceof Error ? err.message : String(err)}`,
          );
        }
        // Auto mode: fall back cleanly to 0600 file storage below.
      }
    } else if (this.keyStorageMode === 'keychain') {
      zeroBuffer(fresh);
      throw new SecretStoreUnreadableError(
        'Keychain master-key storage is enforced, but no OS keychain backend is available',
      );
    }

    if (!writeKeyfileExclusive(this.keyPath, fresh)) {
      zeroBuffer(fresh);
      return this.readMasterKeyFromDisk();
    }
    this.activeStorage = { storage: 'file', hardened: false };
    this.setCachedMasterKey(fresh);
    return fresh;
  }

  private load(alreadyLocked = false): void {
    const id = statIdentity(this.storePath);
    if (id === null) {
      // Even before `secrets.enc` exists, transparently migrate a pre-existing plaintext `secrets.key` if keychain is usable.
      if (statIdentity(this.keyPath) !== null && this.isKeychainUsable()) {
        const migrated = this.tryMigratePlaintextKeyToKeychain(alreadyLocked);
        if (migrated !== null) {
          this.setCachedMasterKey(migrated);
        }
      }
      const meta = this.readKeyMetaFromDisk();
      if (meta !== null) {
        if (!this.isKeychainUsable() && this.preloadedKeychainBackend !== meta.backend) {
          if (this.keyStorageMode === 'keychain') {
            throw new SecretStoreUnreadableError(
              `Vault master key is stored in OS keychain (${meta.backend}), which is currently unavailable`,
            );
          }
          this.activeStorage = { storage: 'keychain', backend: meta.backend, hardened: false };
        } else {
          this.activeStorage = { storage: 'keychain', backend: meta.backend, hardened: true };
        }
      } else if (this.isKeychainUsable() && this.keychain) {
        this.activeStorage = { storage: 'keychain', backend: this.keychain.name, hardened: true };
      } else if (this.preloadedKeychainBackend) {
        this.activeStorage = { storage: 'keychain', backend: this.preloadedKeychainBackend, hardened: true };
      } else if (this.keyStorageMode === 'keychain') {
        throw new SecretStoreUnreadableError(
          'Keychain master-key storage is enforced, but no OS keychain backend is available',
        );
      } else {
        this.activeStorage = { storage: 'file', hardened: false };
      }
      this.entries = Object.create(null) as Record<string, StoredSecretEntry>;
      this.lastStoreIdentity = null;
      return;
    }

    const key = this.resolveMasterKeyForRead(alreadyLocked);
    let raw: EncryptedEnvelope;
    try {
      raw = JSON.parse(readTextFileNoFollowSync(this.storePath)) as EncryptedEnvelope;
    } catch (err) {
      if (key !== this.masterKey) zeroBuffer(key);
      throw new SecretStoreUnreadableError(`Failed to parse secrets.enc: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (
      !raw
      || (raw.version !== 1 && raw.version !== 2)
      || typeof raw.iv !== 'string'
      || typeof raw.tag !== 'string'
      || typeof raw.ciphertext !== 'string'
    ) {
      if (key !== this.masterKey) zeroBuffer(key);
      throw new SecretStoreUnreadableError('Unsupported or malformed secrets.enc envelope');
    }
    if (raw.version === 2 && raw.aad !== OUTER_ENVELOPE_AAD_V2) {
      if (key !== this.masterKey) zeroBuffer(key);
      throw new SecretStoreUnreadableError('Unsupported or tampered AAD tag in secrets.enc v2 envelope');
    }
    const iv = Buffer.from(raw.iv, 'base64');
    const tag = Buffer.from(raw.tag, 'base64');
    if (iv.length !== 12) {
      if (key !== this.masterKey) zeroBuffer(key);
      throw new SecretStoreUnreadableError(`Invalid AES-GCM IV length in secrets.enc (${iv.length} bytes, expected 12)`);
    }
    if (tag.length !== 16) {
      if (key !== this.masterKey) zeroBuffer(key);
      throw new SecretStoreUnreadableError(`Invalid AES-GCM auth tag length in secrets.enc (${tag.length} bytes, expected 16)`);
    }
    let parsed: Record<string, PersistedSecretEntry>;
    let plainBuf: Buffer | null = null;
    try {
      const decipher = createDecipheriv('aes-256-gcm', key, iv, { authTagLength: 16 });
      if (raw.version === 2) {
        decipher.setAAD(Buffer.from(OUTER_ENVELOPE_AAD_V2, 'utf8'));
      }
      decipher.setAuthTag(tag);
      plainBuf = Buffer.concat([
        decipher.update(Buffer.from(raw.ciphertext, 'base64')),
        decipher.final(),
      ]);
      parsed = JSON.parse(plainBuf.toString('utf8')) as Record<string, PersistedSecretEntry>;
    } catch (err) {
      if (key !== this.masterKey) zeroBuffer(key);
      throw new SecretStoreUnreadableError(
        `Failed to decrypt or parse secrets.enc: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      zeroBuffer(plainBuf);
    }

    const freshEntries = Object.create(null) as Record<string, StoredSecretEntry>;
    try {
      if (parsed && typeof parsed === 'object') {
        for (const [k, v] of Object.entries(parsed)) {
          if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
          if (!v || typeof v !== 'object') continue;
          if (isEncryptedEntryV2(v)) {
            const decryptedValue = decryptSecretEntryValue(key, k, v);
            freshEntries[k] = {
              value: decryptedValue,
              scope: v.scope,
              updatedAt: v.updatedAt,
              ...(typeof v.isFor === 'string' ? { isFor: v.isFor } : {}),
            };
          } else if (typeof v.value === 'string') {
            // Backward-compatible legacy v1 un-AAD entry
            freshEntries[k] = {
              value: v.value,
              scope: v.scope,
              updatedAt: v.updatedAt,
            };
          }
        }
      }
    } catch (err) {
      if (key !== this.masterKey) zeroBuffer(key);
      throw err;
    }

    this.setCachedMasterKey(key);
    this.entries = freshEntries;
    this.lastStoreIdentity = id;
  }

  /** Reload from disk whenever another process modified `secrets.enc`. */
  private syncFromDiskIfChanged(alreadyLocked = false): void {
    const id = statIdentity(this.storePath);
    if (id !== this.lastStoreIdentity) {
      this.load(alreadyLocked);
      this.cacheGeneration += 1;
    }
  }

  private persist(): void {
    const key = this.ensureMasterKeyForWrite();
    const sealedEntries: Record<string, EncryptedSecretEntryV2> = Object.create(null) as Record<string, EncryptedSecretEntryV2>;
    for (const [entryKey, entry] of Object.entries(this.entries)) {
      const sealed = encryptSecretEntryValue(key, entryKey, entry.value);
      sealedEntries[entryKey] = {
        version: 2,
        iv: sealed.iv,
        tag: sealed.tag,
        ciphertext: sealed.ciphertext,
        scope: entry.scope,
        updatedAt: entry.updatedAt,
        ...(entry.isFor === undefined ? {} : { isFor: entry.isFor }),
      };
    }

    const iv = randomBytes(12);
    const plaintext = Buffer.from(JSON.stringify(sealedEntries), 'utf8');
    let envelope: EncryptedEnvelopeV2;
    try {
      const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: 16 });
      cipher.setAAD(Buffer.from(OUTER_ENVELOPE_AAD_V2, 'utf8'));
      const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
      const tag = cipher.getAuthTag();
      envelope = {
        version: 2,
        aad: OUTER_ENVELOPE_AAD_V2,
        iv: iv.toString('base64'),
        tag: tag.toString('base64'),
        ciphertext: ciphertext.toString('base64'),
      };
    } finally {
      zeroBuffer(plaintext);
    }

    const tmpStore = `${this.storePath}.tmp.${process.pid}.${randomBytes(6).toString('hex')}`;
    try {
      const fd = openSync(tmpStore, 'wx', 0o600);
      try {
        writeAllSync(fd, Buffer.from(JSON.stringify(envelope, null, 2), 'utf8'));
        try { fchmodSync(fd, 0o600); } catch { /* ignore */ }
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(tmpStore, this.storePath);
      syncDirectoryBestEffort(this.dataDir);
      this.lastStoreIdentity = statIdentity(this.storePath);
    } catch (err) {
      try { unlinkSync(tmpStore); } catch { /* ignore */ }
      throw err;
    }
  }

  /**
   * Register an external secret reference resolver for a URI scheme (e.g. `'op'` for `op://...`).
   * Built-in vault schemes (`secret://`, `goodvibes://`) cannot be overridden.
   */
  registerExternalRefResolver(scheme: string, resolver: ExternalSecretRefResolver): void {
    const normalized = normalizeExternalScheme(scheme);
    this.externalRefResolvers.set(normalized, resolver);
    if (Object.prototype.toString.call(resolver) === '[object AsyncFunction]') {
      this.asyncExternalRefResolvers.add(resolver);
    }
    this.clearExternalRefCache(normalized);
  }

  /**
   * Unregister an external secret reference resolver for `scheme`.
   * When `resolver` is supplied, only unregisters if it matches the currently active resolver.
   */
  unregisterExternalRefResolver(scheme: string, resolver?: ExternalSecretRefResolver): boolean {
    const normalized = normalizeExternalScheme(scheme);
    const existing = this.externalRefResolvers.get(normalized);
    if (!existing) return false;
    if (resolver !== undefined && existing !== resolver) return false;
    const deleted = this.externalRefResolvers.delete(normalized);
    this.clearExternalRefCache(normalized);
    return deleted;
  }

  /** Clear cached external reference lookups (optionally scoped to a single scheme such as `'op'`). */
  clearExternalRefCache(scheme?: string): void {
    this.cacheGeneration += 1;
    if (scheme === undefined) {
      this.externalRefCache.clear();
      this.inFlightExternalRefs.clear();
      return;
    }
    const normalized = normalizeExternalScheme(scheme);
    for (const [key, entry] of this.externalRefCache.entries()) {
      if (entry.scheme === normalized) {
        this.externalRefCache.delete(key);
      }
    }
    const prefix = `${normalized}\0`;
    for (const key of [...this.inFlightExternalRefs.keys()]) {
      if (key.startsWith(prefix)) {
        this.inFlightExternalRefs.delete(key);
      }
    }
  }

  hasExternalRefResolver(scheme: string): boolean {
    const normalized = normalizeExternalScheme(scheme);
    return this.externalRefResolvers.has(normalized);
  }

  listExternalRefSchemes(): string[] {
    return [...this.externalRefResolvers.keys()].sort();
  }

  /**
   * Store a secret encrypted at rest. Enforces Credential Scope Registry rules:
   * callers cannot downgrade a `daemon-needed` credential into a `surface-local` scope.
   */
  set(keyRaw: string, value: string, requestedScope?: CredentialScopeClass): SecretMetadataRecord {
    if (!value) throw new Error('Secret value cannot be empty');
    return this.change([[keyRaw, value]], requestedScope).written[0]!;
  }

  /**
   * Several secrets of the service in one write, all of them or none: a token and the address it is sent to never
   * stand there with only one of them changed. `null` removes one, `undefined` leaves it as it is. What is returned puts
   * back what stood there, for when something that belongs to them could not be saved. `isFor` is saved with each: see
   * `savedFor`.
   */
  setAll(changes: SecretChanges, isFor?: string): () => void {
    const given = Object.entries(changes).flatMap(([key, value]) => (value === undefined ? [] : [[key, value] as const]));
    if (given.length === 0) return () => {};
    const { before } = this.change(given, 'daemon-needed', isFor);
    return () => {
      this.withWriteLock(() => {
        this.syncFromDiskIfChanged(true);
        this.putAll(before);
      });
    };
  }

  /**
   * Adds what these secrets are for, by name, where it is missing: GoodVibes up to 4.4 saved them without it. They stay
   * as they are otherwise. All in one write, and none when nothing is missing.
   */
  noteFor(places: Readonly<Record<string, string | undefined>>): void {
    const wanted = Object.entries(places).map(([keyRaw, isFor]) => [validateSecretKey(keyRaw), isFor] as const);
    const missing = (): StoredSecretEntries => {
      const entries = new Map<string, StoredSecretEntry>();
      for (const [key, isFor] of wanted) {
        if (isFor === undefined) continue;
        for (const name of [key, this.formerNames.get(key), this.standIns.get(key)?.from]) {
          const entry = name !== undefined && Object.hasOwn(this.entries, name) ? this.entries[name] : undefined;
          if (name !== undefined && entry && entry.isFor === undefined) entries.set(name, { ...entry, isFor });
        }
      }
      return entries;
    };
    this.syncFromDiskIfChanged();
    if (missing().size === 0) return;
    this.withWriteLock(() => {
      this.syncFromDiskIfChanged(true);
      this.putAll(missing());
    });
  }

  /** Saves the secrets of a backup in one write, each with what it is for, where the backup says it. */
  putFromBackup(entries: ReadonlyArray<Omit<StoredSecretEntry, 'updatedAt'> & { readonly key: string }>): void {
    const updatedAt = Date.now();
    const restored = new Map(entries.map(({ key: keyRaw, value, scope: requestedScope, isFor }) => {
      const key = validateSecretKey(keyRaw);
      const { scope } = resolveEffectiveCredentialScope(key, requestedScope);
      return [key, { value, scope, updatedAt, ...(isFor === undefined ? {} : { isFor }) }] as const;
    }));
    this.withWriteLock(() => {
      this.syncFromDiskIfChanged(true);
      this.putAll(restored);
    });
  }

  /** Writes these entries at once and returns what stood there before. */
  private putAll(entries: StoredSecretEntries): StoredSecretEntries {
    const before = new Map([...entries.keys()].map((name) => [name, Object.hasOwn(this.entries, name) ? this.entries[name] : undefined] as const));
    if (entries.size === 0) return before;
    const put = (all: StoredSecretEntries): void => {
      for (const [name, entry] of all) {
        if (entry) this.entries[name] = entry;
        else delete this.entries[name];
      }
    };
    put(entries);
    try {
      this.persist();
    } catch (err) {
      put(before);
      throw err;
    }
    this.cacheGeneration += 1;
    for (const entry of [...before.values(), ...entries.values()]) this.invalidateExternalRefCacheForValue(entry?.value);
    return before;
  }

  /** Adds to a write which server each token is for whose address is a secret of its own. */
  private noteServers(after: Map<string, StoredSecretEntry | undefined>): void {
    const before = (name: string): string | undefined => this.entries[name]?.value;
    const now = (name: string): string | undefined => (after.has(name) ? after.get(name)?.value : before(name));
    for (const key of KEYS_FOR_SERVERS) {
      const isNew = after.has(key);
      const entry = isNew ? after.get(key) : this.entries[key];
      if (!entry) continue;
      const isFor = noteAfter(key, { isNew, note: entry.isFor, before, after: now, env: (name) => process.env[name] });
      if (isFor !== undefined && isFor !== entry.isFor) after.set(key, { ...entry, isFor });
    }
  }

  private change(
    changes: ReadonlyArray<readonly [key: string, value: string | null]>,
    requestedScope?: CredentialScopeClass,
    isFor?: string,
  ): { readonly written: readonly SecretMetadataRecord[]; readonly hasRemoved: boolean; readonly before: StoredSecretEntries } {
    const wanted = changes.map(([keyRaw, value]) => {
      const key = validateSecretKey(keyRaw);
      if (value === '') throw new Error('Secret value cannot be empty');
      const { scope } = resolveEffectiveCredentialScope(key, requestedScope ?? classifyCredentialScope(key)?.scope ?? 'daemon-needed');
      return { key, value, scope };
    });
    return this.withWriteLock(() => {
      this.syncFromDiskIfChanged(true);
      const updatedAt = Date.now();
      const after = new Map<string, StoredSecretEntry | undefined>();
      for (const { key, value, scope } of wanted) {
        for (const name of [key, this.formerNames.get(key)]) {
          if (name === undefined) continue;
          const previous = Object.hasOwn(this.entries, name) ? this.entries[name] : undefined;
          // What was stored under a former name goes along; nothing is added there.
          if (!previous && (value === null || name !== key)) continue;
          after.set(name, value === null ? undefined : {
            value,
            scope: name !== key && previous ? previous.scope : scope,
            updatedAt,
            ...(isFor === undefined ? {} : { isFor }),
          });
        }
      }
      if (after.size > 0) this.noteServers(after);
      const before = this.putAll(after);
      const written: SecretMetadataRecord[] = [];
      let hasRemoved = false;
      for (const { key, value, scope } of wanted) {
        const hasEnded = this.endStandIn(key);
        if (value !== null) written.push({ key, scope, updatedAt });
        else if (hasEnded || before.size > 0) hasRemoved = true;
      }
      return { written, hasRemoved, before };
    });
  }

  /**
   * From now on `keyRaw` is answered with what is stored under `from`. The file stays as it is, so a version of
   * GoodVibes that comes back finds there what it left. Ends when somebody writes or deletes `keyRaw`.
   */
  answerWith(keyRaw: string, from: string, onEnded: () => void): void {
    this.keepAlsoUnder(keyRaw, from);
    this.standIns.set(validateSecretKey(keyRaw), { from: validateSecretKey(from), onEnded });
    this.cacheGeneration += 1;
  }

  /** What is stored under `former` changes and goes together with `keyRaw`: a version that comes back looks there. */
  keepAlsoUnder(keyRaw: string, former: string): void {
    this.formerNames.set(validateSecretKey(keyRaw), validateSecretKey(former));
  }

  private endStandIn(key: string): boolean {
    const standIn = this.standIns.get(key);
    this.standIns.delete(key);
    standIn?.onEnded();
    return standIn !== undefined;
  }

  private entryOf(key: string): StoredSecretEntry | undefined {
    const standIn = this.standIns.get(key);
    return (standIn && this.entries[standIn.from]) ?? this.entries[key];
  }

  /** Server-side secret read (NEVER exposed directly over operator RPCs). */
  get(keyRaw: string): string | undefined {
    const key = validateSecretKey(keyRaw);
    this.syncFromDiskIfChanged();
    return this.entryOf(key)?.value;
  }

  /**
   * What this one was saved for: the server it is sent to, or the program it is given to. That is kept elsewhere too,
   * and what is there can be older when the service ended between the two writes. Whoever sends the secret compares them
   * first. Nothing for one that was saved without it.
   */
  savedFor(keyRaw: string): string | undefined {
    const key = validateSecretKey(keyRaw);
    this.syncFromDiskIfChanged();
    return this.entryOf(key)?.isFor;
  }

  has(keyRaw: string): boolean {
    const key = validateSecretKey(keyRaw);
    this.syncFromDiskIfChanged();
    return this.entryOf(key) !== undefined;
  }

  /** List stored secret keys and scope metadata ONLY — never returns plaintext values. */
  list(): SecretMetadataRecord[] {
    this.syncFromDiskIfChanged();
    return [...new Set([...Object.keys(this.entries), ...this.standIns.keys()])]
      .flatMap((key) => {
        const entry = this.entryOf(key);
        return entry ? [{ key, scope: entry.scope, updatedAt: entry.updatedAt }] : [];
      })
      .sort((a, b) => a.key.localeCompare(b.key));
  }

  delete(keyRaw: string): boolean {
    return this.change([[keyRaw, null]]).hasRemoved;
  }

  /**
   * Return all stored plaintext values AND extracted sensitive leaf fields from JSON-serialized
   * vault blobs (`payments.card.*`, `email.account.*`, `calendar.account.*`, `mcp.*`) so redaction
   * guarantees zero leakage across all surfaces.
   */
  allSecretValuesForRedaction(): string[] {
    this.syncFromDiskIfChanged();
    const out = new Set<string>();
    for (const entry of Object.values(this.entries)) {
      collectRedactionStringsFromValue(entry.value, out);
    }
    const now = this.nowFn();
    for (const [ref, cached] of this.externalRefCache.entries()) {
      collectRedactionStringsFromValue(cached.value, out);
      if (cached.expiresAt <= now) {
        this.externalRefCache.delete(ref);
      }
    }
    for (const redactionValue of this.externalRedactionValues) {
      out.add(redactionValue);
    }
    return [...out];
  }

  private recordExternalRedactionValue(value: string): void {
    if (!value) return;
    const extracted = new Set<string>();
    collectRedactionStringsFromValue(value, extracted);
    for (const secretStr of extracted) {
      if (this.externalRedactionValues.has(secretStr)) {
        this.externalRedactionValues.delete(secretStr);
      }
      this.externalRedactionValues.add(secretStr);
      while (this.externalRedactionValues.size > DEFAULT_EXTERNAL_REDACTION_MAX_VALUES) {
        const oldest = this.externalRedactionValues.values().next();
        if (oldest.done) break;
        this.externalRedactionValues.delete(oldest.value);
      }
    }
  }

  private collectExternalRefsFromValue(value: string | undefined, out: Set<string>, depth = 0): void {
    if (typeof value !== 'string' || depth > 4) return;
    const trimmed = value.trim();
    if (!trimmed) return;
    const prefixed = this.parseAuthPrefixedSecretRef(trimmed);
    if (prefixed && !isReservedInternalRef(prefixed.ref)) {
      out.add(prefixed.ref);
      return;
    }
    const scheme = extractUriScheme(trimmed);
    if (
      scheme !== null
      && !RESERVED_INTERNAL_SCHEMES.has(scheme)
      && (this.externalRefResolvers.has(scheme) || KNOWN_FAIL_CLOSED_EXTERNAL_SCHEMES.has(scheme))
    ) {
      out.add(trimmed);
      return;
    }
    if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        const visit = (node: unknown, nestedDepth: number): void => {
          if (nestedDepth > 4 || node === null || node === undefined) return;
          if (typeof node === 'string') {
            this.collectExternalRefsFromValue(node, out, nestedDepth + 1);
            return;
          }
          if (Array.isArray(node)) {
            for (const item of node) visit(item, nestedDepth + 1);
            return;
          }
          if (typeof node === 'object') {
            for (const v of Object.values(node as Record<string, unknown>)) {
              visit(v, nestedDepth + 1);
            }
          }
        };
        visit(parsed, depth + 1);
      } catch {
        // Not valid JSON; nothing extra to invalidate
      }
    }
  }

  private invalidateExternalRefCacheForValue(value: string | undefined): void {
    if (typeof value !== 'string' || value.length === 0) return;
    const refs = new Set<string>();
    this.collectExternalRefsFromValue(value, refs);
    for (const ref of refs) {
      this.externalRefCache.delete(ref);
      const scheme = extractUriScheme(ref);
      if (scheme !== null) {
        this.inFlightExternalRefs.delete(`${scheme}\0${ref}`);
      }
    }
  }

  private getCachedExternalRef(scheme: string, ref: string): string | undefined {
    const hit = this.externalRefCache.get(ref);
    if (!hit) return undefined;
    const now = this.nowFn();
    if (hit.scheme === scheme && hit.expiresAt > now) {
      // Refresh LRU position
      this.externalRefCache.delete(ref);
      this.externalRefCache.set(ref, hit);
      return hit.value;
    }
    this.externalRefCache.delete(ref);
    return undefined;
  }

  private putCachedExternalRef(scheme: string, ref: string, value: string, ttlMs: number): void {
    if (value.length > 0) {
      this.recordExternalRedactionValue(value);
    }
    if (ttlMs <= 0 || value.length === 0) return;
    const writeNow = this.nowFn();
    this.externalRefCache.delete(ref);
    this.externalRefCache.set(ref, {
      scheme,
      value,
      expiresAt: writeNow + ttlMs,
    });
    while (this.externalRefCache.size > this.externalRefCacheMaxEntries) {
      const oldest = this.externalRefCache.keys().next();
      if (oldest.done) break;
      this.externalRefCache.delete(oldest.value);
    }
  }

  private static isBlockedInternalRefTarget(key: string): boolean {
    return isBlockedInternalSecretRefKey(key);
  }

  private static isDaemonNeededKey(key: string): boolean {
    const trimmed = key.trim();
    if (!trimmed) return false;
    return (
      classifyCredentialScope(trimmed)?.scope === 'daemon-needed'
      || classifyCredentialScope(trimmed.toUpperCase())?.scope === 'daemon-needed'
      || classifyCredentialScope(trimmed.toLowerCase())?.scope === 'daemon-needed'
    );
  }

  private safeGetInternalKey(keyRaw: string): string | undefined {
    const key = keyRaw.trim();
    if (
      !SECRET_KEY_RE.test(key)
      || key === '__proto__'
      || key === 'constructor'
      || key === 'prototype'
      || EncryptedSecretsStore.isBlockedInternalRefTarget(key)
    ) {
      return undefined;
    }
    this.syncFromDiskIfChanged();
    return this.entryOf(key)?.value;
  }

  private parseAuthPrefixedSecretRef(value: string): { readonly prefix: string; readonly ref: string } | null {
    const m = AUTH_PREFIXED_SECRET_REF_RE.exec(value);
    if (!m || !m[1] || !m[2]) return null;
    const ref = m[2].trim();
    if (isReservedInternalRef(ref)) {
      return { prefix: m[1], ref };
    }
    const scheme = extractUriScheme(ref);
    if (
      scheme !== null
      && !RESERVED_INTERNAL_SCHEMES.has(scheme)
      && (this.externalRefResolvers.has(scheme) || KNOWN_FAIL_CLOSED_EXTERNAL_SCHEMES.has(scheme))
    ) {
      return { prefix: m[1], ref };
    }
    return null;
  }

  private isExternalSecretRefValue(value: string): boolean {
    const trimmed = value.trim();
    if (!trimmed) return false;
    const prefixed = this.parseAuthPrefixedSecretRef(trimmed);
    if (prefixed) {
      return !isReservedInternalRef(prefixed.ref);
    }
    const scheme = extractUriScheme(trimmed);
    return (
      scheme !== null
      && !RESERVED_INTERNAL_SCHEMES.has(scheme)
      && (this.externalRefResolvers.has(scheme) || KNOWN_FAIL_CLOSED_EXTERNAL_SCHEMES.has(scheme))
    );
  }

  private isKnownAsyncExternalResolver(resolver: ExternalSecretRefResolver): boolean {
    return (
      this.asyncExternalRefResolvers.has(resolver)
      || Object.prototype.toString.call(resolver) === '[object AsyncFunction]'
    );
  }

  private invokeExternalRefResolverSync(
    scheme: string,
    trimmedRef: string,
    externalResolver: ExternalSecretRefResolver,
    throwOnUncachedAsync: boolean,
  ): string | undefined {
    const inFlightKey = `${scheme}\0${trimmedRef}`;
    if (this.isKnownAsyncExternalResolver(externalResolver) || this.inFlightExternalRefs.has(inFlightKey)) {
      if (throwOnUncachedAsync) {
        throw new Error(
          `External secret reference scheme "${scheme}://" requires asynchronous resolution; call resolveRefAsync() instead`,
        );
      }
      return undefined;
    }

    const result = externalResolver(trimmedRef);
    if (isPromiseLike(result)) {
      this.asyncExternalRefResolvers.add(externalResolver);
      // Capture and deduplicate the in-flight resolution into cache rather than discarding an orphaned Promise.
      const inFlightGeneration = this.cacheGeneration;
      const ttlMs = this.externalRefCacheTtlMs;
      const tracked = Promise.resolve(result)
        .then((resolved) => {
          if (typeof resolved === 'string' && resolved.length > 0) {
            this.recordExternalRedactionValue(resolved);
            if (
              ttlMs > 0
              && inFlightGeneration === this.cacheGeneration
              && this.inFlightExternalRefs.get(inFlightKey) === tracked
              && this.externalRefResolvers.get(scheme) === externalResolver
            ) {
              this.putCachedExternalRef(scheme, trimmedRef, resolved, ttlMs);
            }
          }
          return resolved;
        })
        .catch(() => undefined)
        .finally(() => {
          if (this.inFlightExternalRefs.get(inFlightKey) === tracked) {
            this.inFlightExternalRefs.delete(inFlightKey);
          }
        });
      if (ttlMs > 0) {
        this.inFlightExternalRefs.set(inFlightKey, tracked);
      }
      if (throwOnUncachedAsync) {
        throw new Error(
          `External secret reference scheme "${scheme}://" requires asynchronous resolution; call resolveRefAsync() instead`,
        );
      }
      return undefined;
    }
    if (typeof result === 'string' && result.length > 0) {
      this.recordExternalRedactionValue(result);
      if (this.externalRefCacheTtlMs > 0) {
        this.putCachedExternalRef(scheme, trimmedRef, result, this.externalRefCacheTtlMs);
      }
    }
    return result;
  }

  private dereferenceExternalRefSync(
    value: string | undefined,
    throwOnUncachedAsync: boolean,
    depth = 0,
    visited?: ReadonlySet<string>,
  ): string | undefined {
    if (value === undefined) return undefined;
    const trimmed = value.trim();
    if (!trimmed) return value;

    const prefixed = this.parseAuthPrefixedSecretRef(trimmed);
    if (prefixed) {
      const inner = this.dereferenceExternalRefSync(prefixed.ref, throwOnUncachedAsync, depth, visited);
      return inner === undefined ? undefined : `${prefixed.prefix}${inner}`;
    }

    const internalKey = extractInternalSecretKey(trimmed);
    if (internalKey !== null) {
      if (depth >= MAX_INTERNAL_REF_DEPTH) return undefined;
      const normalizedKey = internalKey.trim();
      if (!normalizedKey) return undefined;
      // Block chained/multi-hop internal vault indirection into `daemon-needed` keys
      // (e.g. `site.login.password = "secret://alias"` -> `alias = "secret://OPENAI_API_KEY"`).
      if (depth >= 1 && EncryptedSecretsStore.isDaemonNeededKey(normalizedKey)) return undefined;
      if (visited?.has(normalizedKey)) return undefined;
      const nextVisited = new Set(visited);
      nextVisited.add(normalizedKey);
      return this.dereferenceExternalRefSync(
        this.safeGetInternalKey(normalizedKey),
        throwOnUncachedAsync,
        depth + 1,
        nextVisited,
      );
    }

    const scheme = extractUriScheme(trimmed);
    if (scheme === null) {
      return value;
    }
    if (RESERVED_INTERNAL_SCHEMES.has(scheme)) {
      // Fail closed: never return literal `secret://...` or `goodvibes://...` URIs
      return undefined;
    }
    const externalResolver = this.externalRefResolvers.get(scheme);
    if (!externalResolver && !KNOWN_FAIL_CLOSED_EXTERNAL_SCHEMES.has(scheme)) {
      return value;
    }

    const cached = this.getCachedExternalRef(scheme, trimmed);
    if (cached !== undefined) {
      return cached;
    }

    if (!externalResolver) {
      return undefined;
    }

    return this.invokeExternalRefResolverSync(scheme, trimmed, externalResolver, throwOnUncachedAsync);
  }

  /**
   * Synchronously resolve a secret reference (`secret://<key>` or `goodvibes://secrets/[goodvibes/]<key>`)
   * directly from the encrypted store, the bounded TTL external-ref cache, a synchronous registered
   * external resolver, or a plain key with `env > store` precedence (ignoring empty/whitespace env values).
   * Stored or embedded `op://...`, `secret://...`, or `goodvibes://...` references dereference or fail
   * closed (`undefined`) rather than returning literal URI strings.
   */
  resolveRef(refOrEnvKey: string, env: Readonly<Record<string, string | undefined>> = process.env): string | undefined {
    const trimmedInput = refOrEnvKey.trim();
    const internalKey = extractInternalSecretKey(trimmedInput);
    if (internalKey !== null) {
      const normalizedKey = internalKey.trim();
      if (!normalizedKey) return undefined;
      return this.dereferenceExternalRefSync(
        this.safeGetInternalKey(normalizedKey),
        false,
        1,
        new Set([normalizedKey]),
      );
    }
    const prefixedDirect = this.parseAuthPrefixedSecretRef(trimmedInput);
    if (prefixedDirect) {
      return this.dereferenceExternalRefSync(refOrEnvKey, true);
    }
    if (AUTH_PREFIXED_SECRET_REF_RE.test(trimmedInput)) {
      return undefined;
    }
    const scheme = extractUriScheme(trimmedInput);
    if (scheme !== null) {
      if (RESERVED_INTERNAL_SCHEMES.has(scheme)) {
        return undefined;
      }
      const cached = this.getCachedExternalRef(scheme, trimmedInput);
      if (cached !== undefined) {
        return cached;
      }
      const externalResolver = this.externalRefResolvers.get(scheme);
      if (!externalResolver) {
        return undefined;
      }
      return this.invokeExternalRefResolverSync(scheme, trimmedInput, externalResolver, true);
    }
    const envVal = Object.hasOwn(env, refOrEnvKey) ? env[refOrEnvKey] : undefined;
    const envRaw = typeof envVal === 'string' ? envVal.trim() : '';
    if (envRaw.length > 0) return this.dereferenceExternalRefSync(envRaw, false);
    return this.dereferenceExternalRefSync(this.get(refOrEnvKey), false, 1, new Set([trimmedInput]));
  }

  private async resolveExternalRefWithCache(
    scheme: string,
    ref: string,
    resolver: ExternalSecretRefResolver,
    options?: ResolveRefAsyncOptions,
  ): Promise<string | undefined> {
    const rawTtl = options?.cacheTtlMs ?? this.externalRefCacheTtlMs;
    const effectiveTtlMs = Math.max(0, Number.isFinite(rawTtl) ? rawTtl : 0);
    const inFlightKey = `${scheme}\0${ref}`;
    const callResolver = async (): Promise<string | undefined> => {
      const raw = resolver(ref);
      if (isPromiseLike(raw)) {
        this.asyncExternalRefResolvers.add(resolver);
        return await raw;
      }
      return raw;
    };

    if (options?.bypassCache) {
      this.externalRefCache.delete(ref);
      this.inFlightExternalRefs.delete(inFlightKey);
      const bypassGeneration = this.cacheGeneration;
      const resolved = await callResolver();
      if (typeof resolved === 'string' && resolved.length > 0) {
        this.recordExternalRedactionValue(resolved);
        if (
          effectiveTtlMs > 0
          && bypassGeneration === this.cacheGeneration
          && this.externalRefResolvers.get(scheme) === resolver
        ) {
          this.putCachedExternalRef(scheme, ref, resolved, effectiveTtlMs);
        }
      }
      return resolved;
    }

    if (effectiveTtlMs > 0) {
      const cached = this.getCachedExternalRef(scheme, ref);
      if (cached !== undefined) {
        return cached;
      }
      const existing = this.inFlightExternalRefs.get(inFlightKey);
      if (existing) {
        return existing;
      }
      const inFlightGeneration = this.cacheGeneration;
      const req = Promise.resolve()
        .then(() => callResolver())
        .then((resolved) => {
          if (typeof resolved === 'string' && resolved.length > 0) {
            this.recordExternalRedactionValue(resolved);
            if (
              inFlightGeneration === this.cacheGeneration
              && this.inFlightExternalRefs.get(inFlightKey) === req
              && this.externalRefResolvers.get(scheme) === resolver
            ) {
              this.putCachedExternalRef(scheme, ref, resolved, effectiveTtlMs);
            }
          }
          return resolved;
        })
        .finally(() => {
          if (this.inFlightExternalRefs.get(inFlightKey) === req) {
            this.inFlightExternalRefs.delete(inFlightKey);
          }
        });
      this.inFlightExternalRefs.set(inFlightKey, req);
      return req;
    }

    const resolved = await callResolver();
    if (typeof resolved === 'string' && resolved.length > 0) {
      this.recordExternalRedactionValue(resolved);
    }
    return resolved;
  }

  private async dereferenceIfRegisteredExternalRef(
    value: string | undefined,
    options?: ResolveRefAsyncOptions,
    depth = 0,
    visited?: ReadonlySet<string>,
  ): Promise<string | undefined> {
    if (value === undefined) return undefined;
    const trimmed = value.trim();
    if (!trimmed) return value;

    const prefixed = this.parseAuthPrefixedSecretRef(trimmed);
    if (prefixed) {
      const inner = await this.dereferenceIfRegisteredExternalRef(prefixed.ref, options, depth, visited);
      return inner === undefined ? undefined : `${prefixed.prefix}${inner}`;
    }

    const internalKey = extractInternalSecretKey(trimmed);
    if (internalKey !== null) {
      if (depth >= MAX_INTERNAL_REF_DEPTH) return undefined;
      const normalizedKey = internalKey.trim();
      if (!normalizedKey) return undefined;
      // Block chained/multi-hop internal vault indirection into `daemon-needed` keys
      // (e.g. `site.login.password = "secret://alias"` -> `alias = "secret://OPENAI_API_KEY"`).
      if (depth >= 1 && EncryptedSecretsStore.isDaemonNeededKey(normalizedKey)) return undefined;
      if (visited?.has(normalizedKey)) return undefined;
      const nextVisited = new Set(visited);
      nextVisited.add(normalizedKey);
      const stored = this.safeGetInternalKey(normalizedKey);
      return this.dereferenceIfRegisteredExternalRef(stored, options, depth + 1, nextVisited);
    }

    const scheme = extractUriScheme(trimmed);
    if (scheme === null) {
      return value;
    }
    if (RESERVED_INTERNAL_SCHEMES.has(scheme)) {
      // Fail closed: never return literal `secret://...` or `goodvibes://...` URIs
      return undefined;
    }
    const resolver = this.externalRefResolvers.get(scheme);
    if (!resolver) {
      // Never return literal unresolved `op://...` references as credentials
      if (KNOWN_FAIL_CLOSED_EXTERNAL_SCHEMES.has(scheme)) {
        return undefined;
      }
      return value;
    }
    return this.resolveExternalRefWithCache(scheme, trimmed, resolver, options);
  }

  /**
   * Resolve a raw string value that may be a direct secret ref (`op://...`, `secret://...`,
   * `goodvibes://secrets/...`), an auth-prefixed ref (`Bearer op://...`, `Basic secret://...`),
   * or a plain literal string. Returns `undefined` if an embedded/direct secret reference fails
   * to resolve (failing closed rather than leaking literal `op://...` or `secret://...`).
   */
  async resolveSecretStringAsync(
    value: string,
    options?: ResolveRefAsyncOptions,
  ): Promise<string | undefined> {
    const trimmed = value.trim();
    if (!trimmed) return value;
    return this.dereferenceIfRegisteredExternalRef(value, options);
  }

  /**
   * Pre-warm the bounded TTL external-ref cache for explicit keys/refs or for all stored
   * vault entries AND environment variables pointing to external references (e.g. `op://...`).
   * Vault entries are warmed independently of `process.env` shadowing so vault-first sync
   * consumers always see a warm cache.
   */
  async warmExternalRefsAsync(
    keys?: readonly string[],
    env?: Readonly<Record<string, string | undefined>>,
    options?: ResolveRefAsyncOptions,
  ): Promise<void>;
  async warmExternalRefsAsync(
    keys: readonly string[] | undefined,
    options: ResolveRefAsyncOptions,
  ): Promise<void>;
  async warmExternalRefsAsync(
    keys?: readonly string[],
    envOrOptions?: Readonly<Record<string, string | undefined>> | ResolveRefAsyncOptions,
    options?: ResolveRefAsyncOptions,
  ): Promise<void> {
    this.syncFromDiskIfChanged();
    const isOptionsArg =
      options === undefined
      && envOrOptions !== undefined
      && typeof envOrOptions === 'object'
      && (
        ('bypassCache' in envOrOptions && typeof envOrOptions.bypassCache === 'boolean')
        || ('cacheTtlMs' in envOrOptions && typeof envOrOptions.cacheTtlMs === 'number')
      )
      && Object.keys(envOrOptions).every((k) => k === 'bypassCache' || k === 'cacheTtlMs');
    const env: Readonly<Record<string, string | undefined>> = isOptionsArg
      ? process.env
      : ((envOrOptions as Readonly<Record<string, string | undefined>> | undefined) ?? process.env);
    const effectiveOptions: ResolveRefAsyncOptions | undefined = isOptionsArg
      ? (envOrOptions as ResolveRefAsyncOptions)
      : options;

    const candidates = new Set<string>();
    const vaultDirectWarmKeys = new Set<string>();
    const shouldWarmVaultValue = (rawVal: string): boolean => {
      const trimmed = rawVal.trim();
      return (
        this.isExternalSecretRefValue(trimmed)
        || isReservedInternalRef(trimmed)
        || this.parseAuthPrefixedSecretRef(trimmed) !== null
      );
    };

    if (keys !== undefined) {
      for (const rawKey of keys) {
        if (typeof rawKey !== 'string') continue;
        const key = rawKey.trim();
        if (!key) continue;
        candidates.add(key);
        // If `key` is a plain key shadowed by `env`, also warm its vault entry directly so
        // vault-stored external refs are warmed even when `env` defines the same key.
        if (
          extractUriScheme(key) === null
          && this.parseAuthPrefixedSecretRef(key) === null
          && Object.prototype.hasOwnProperty.call(this.entries, key)
        ) {
          const envVal = Object.hasOwn(env, key) && typeof env[key] === 'string' ? env[key]!.trim() : '';
          const vaultVal = this.entries[key]!.value.trim();
          if (envVal.length > 0 && vaultVal !== envVal && shouldWarmVaultValue(vaultVal)) {
            vaultDirectWarmKeys.add(key);
          }
        }
      }
    } else {
      for (const [key, entry] of Object.entries(this.entries)) {
        if (shouldWarmVaultValue(entry.value)) {
          vaultDirectWarmKeys.add(key);
        }
      }
      for (const [envKey, envVal] of Object.entries(env)) {
        if (typeof envVal !== 'string') continue;
        const trimmedEnv = envVal.trim();
        if (!trimmedEnv || !shouldWarmVaultValue(trimmedEnv)) continue;
        const vaultEntry = Object.prototype.hasOwnProperty.call(this.entries, envKey)
          ? this.entries[envKey]
          : undefined;
        // Skip duplicate work if the vault entry already queued the exact same raw ref string
        if (vaultEntry && vaultEntry.value.trim() === trimmedEnv && vaultDirectWarmKeys.has(envKey)) {
          continue;
        }
        candidates.add(envKey);
      }
    }
    await Promise.all([
      ...[...candidates].map(async (key) => {
        try {
          await this.resolveRefAsync(key, env, effectiveOptions);
        } catch {
          // Best-effort warming: individual external ref failures do not abort warming other keys
        }
      }),
      ...[...vaultDirectWarmKeys].map(async (key) => {
        try {
          const stored = this.get(key);
          if (stored !== undefined) {
            await this.dereferenceIfRegisteredExternalRef(stored, effectiveOptions, 1, new Set([key]));
          }
        } catch {
          // Best-effort warming: individual external ref failures do not abort warming other keys
        }
      }),
    ]);
  }

  /**
   * Asynchronously resolve a secret reference across:
   * - Built-in encrypted vault URIs (`secret://<key>`, `goodvibes://secrets/[goodvibes/]<key>`)
   * - Registered external reference schemes (e.g. `op://<vault>/<item>/<field>`) with bounded TTL caching
   * - Auth-prefixed references (e.g. `Bearer op://...`, `Bearer secret://...`)
   * - Plain env/store keys with `env > store` precedence
   * Also supports bounded indirection when a vault/env value stores an internal or external ref.
   */
  async resolveRefAsync(
    refOrEnvKey: string,
    env: Readonly<Record<string, string | undefined>> = process.env,
    options?: ResolveRefAsyncOptions,
  ): Promise<string | undefined> {
    const trimmedInput = refOrEnvKey.trim();
    const internalKey = extractInternalSecretKey(trimmedInput);
    if (internalKey !== null) {
      const normalizedKey = internalKey.trim();
      if (!normalizedKey) return undefined;
      const stored = this.safeGetInternalKey(normalizedKey);
      return this.dereferenceIfRegisteredExternalRef(stored, options, 1, new Set([normalizedKey]));
    }
    const prefixedDirect = this.parseAuthPrefixedSecretRef(trimmedInput);
    if (prefixedDirect) {
      return this.dereferenceIfRegisteredExternalRef(refOrEnvKey, options);
    }
    if (AUTH_PREFIXED_SECRET_REF_RE.test(trimmedInput)) {
      return undefined;
    }
    const scheme = extractUriScheme(trimmedInput);
    if (scheme !== null) {
      if (RESERVED_INTERNAL_SCHEMES.has(scheme)) {
        return undefined;
      }
      const externalResolver = this.externalRefResolvers.get(scheme);
      if (!externalResolver) return undefined;
      return this.resolveExternalRefWithCache(scheme, trimmedInput, externalResolver, options);
    }
    const envVal = Object.hasOwn(env, refOrEnvKey) ? env[refOrEnvKey] : undefined;
    const envRaw = typeof envVal === 'string' ? envVal.trim() : '';
    if (envRaw.length > 0) {
      return this.dereferenceIfRegisteredExternalRef(envRaw, options);
    }
    const stored = this.get(refOrEnvKey);
    return this.dereferenceIfRegisteredExternalRef(stored, options, 1, new Set([trimmedInput]));
  }
}

export function createSecretsModule(store: EncryptedSecretsStore, options?: { readonly onChange?: ((key: string) => void) | undefined }): GoodVibesModule {
  return defineModule({
    manifest: {
      id: 'core-secrets',
      name: 'Keys and Passwords',
      version: '4.4.0',
      kind: 'core',
      description: 'The keys, tokens and passwords GoodVibes uses, stored encrypted on this computer',
      capabilities: ['secrets.set', 'secrets.setAll', 'secrets.list', 'secrets.has', 'secrets.delete'],
    },
    setup(ctx) {
      ctx.registerRpc({
        method: 'secrets.set',
        riskClass: 'admin',
        description: 'Store an encrypted secret with enforced credential scope',
        inputSchema: z.object({
          key: z.string().trim().min(1).max(128),
          value: z.string().min(1),
          scope: z.enum(['daemon-needed', 'surface-local']).optional(),
        }),
        handler: async (p) => {
          const res = store.set(p.key, p.value, p.scope);
          options?.onChange?.(p.key);
          return res;
        },
      });
      ctx.registerRpc({
        method: 'secrets.setAll',
        riskClass: 'admin',
        description: 'Store several encrypted secrets in one write, all of them or none, such as a token and the address it is sent to. null removes one.',
        inputSchema: z.object({ secrets: z.record(z.string().trim().min(1).max(128), z.string().min(1).nullable()) }),
        handler: async ({ secrets }) => {
          store.setAll(secrets);
          const keys = Object.keys(secrets);
          for (const key of keys) options?.onChange?.(key);
          return { keys };
        },
      });
      ctx.registerRpc({
        method: 'secrets.list',
        riskClass: 'read',
        description: 'List stored secret keys and scopes without exposing secret values',
        inputSchema: z.object({}).optional(),
        handler: async () => ({ secrets: store.list() }),
      });
      ctx.registerRpc({
        method: 'secrets.has',
        riskClass: 'read',
        description: 'Check whether a secret key is stored',
        inputSchema: z.object({ key: z.string().trim().min(1).max(128) }),
        handler: async (p) => ({ exists: store.has(p.key) }),
      });
      ctx.registerRpc({
        method: 'secrets.delete',
        riskClass: 'admin',
        description: 'Delete a stored secret',
        inputSchema: z.object({ key: z.string().trim().min(1).max(128) }),
        handler: async (p): Promise<DeletedKey> => {
          const deleted = store.delete(p.key);
          if (deleted) options?.onChange?.(p.key);
          return { deleted, ...(process.env[p.key]?.trim() ? { inEnvironment: true } : {}) };
        },
      });
    },
  });
}

export * from './backup.ts';
