import { Database } from 'bun:sqlite';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { defineModule, type GoodVibesModule } from '@goodvibes/contracts';
import {
  classifyCredentialScope,
  resolveEffectiveCredentialScope,
  type CredentialScopeClass,
} from '@goodvibes/policy';

export interface SecretMetadataRecord {
  readonly key: string;
  readonly scope: CredentialScopeClass;
  readonly updatedAt: number;
}

export class SecretStoreUnreadableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SecretStoreUnreadableError';
  }
}

interface EncryptedEnvelope {
  readonly version: 1;
  readonly iv: string;
  readonly tag: string;
  readonly ciphertext: string;
}

interface StoredSecretEntry {
  readonly value: string;
  readonly scope: CredentialScopeClass;
  readonly updatedAt: number;
}

const SECRET_KEY_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const HEX_64_RE = /^[0-9a-f]{64}$/i;
const GOODVIBES_SECRET_URI_PREFIXES = [
  'secret://',
  'goodvibes://secrets/goodvibes/',
  'goodvibes://secrets/',
] as const;

const STRUCTURED_SECRET_LEAF_TOKENS: ReadonlySet<string> = new Set([
  'token', 'accesstoken', 'refreshtoken', 'idtoken', 'bearertoken', 'authtoken',
  'apikey', 'secret', 'secretkey', 'clientsecret', 'password', 'passwd', 'passphrase',
  'privatekey', 'signingkey', 'authorization', 'cookie', 'setcookie', 'credential',
  'credentials', 'cvv', 'cvv2', 'cvc', 'cvc2', 'csc', 'pan', 'cardnumber',
  'securitycode', 'cardcode', 'apppassword', 'bottoken', 'webhooksecret',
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
  const last = words[words.length - 1]!;
  if (STRUCTURED_NON_SECRET_SUFFIXES.has(last)) return false;
  const flat = words.join('');
  if (STRUCTURED_SECRET_LEAF_TOKENS.has(flat) || STRUCTURED_SECRET_LEAF_TOKENS.has(last)) return true;
  if (words.length >= 2) {
    const lastTwo = `${words[words.length - 2]!}${last}`;
    if (STRUCTURED_SECRET_LEAF_TOKENS.has(lastTwo)) return true;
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

/**
 * Acquire a kernel-released cross-process exclusive lock via SQLite `BEGIN IMMEDIATE`
 * (matching `home-lock.ts` / `main:process-lock.ts` — eliminates PID-file unlink reaping races
 * and releases automatically if a holder crashes or receives SIGKILL).
 */
function withCrossProcessLock<T>(lockDbPath: string, fn: () => T): T {
  const db = new Database(lockDbPath);
  try {
    try { chmodSync(lockDbPath, 0o600); } catch { /* ignore */ }
    db.exec('PRAGMA busy_timeout = 5000;');
    db.exec('PRAGMA journal_mode = DELETE;');
    db.exec('CREATE TABLE IF NOT EXISTS _secrets_lock (id INTEGER PRIMARY KEY CHECK (id = 1), pid INTEGER NOT NULL, updated_at INTEGER NOT NULL);');
    db.exec('BEGIN IMMEDIATE;');
    try {
      db.query('INSERT INTO _secrets_lock (id, pid, updated_at) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET pid = excluded.pid, updated_at = excluded.updated_at')
        .run(process.pid, Date.now());
      const res = fn();
      db.exec('COMMIT;');
      return res;
    } catch (err) {
      try { db.exec('ROLLBACK;'); } catch { /* ignore */ }
      throw err;
    }
  } finally {
    try { db.close(); } catch { /* ignore */ }
  }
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

/**
 * Extract sensitive leaf string values from JSON-serialized vault blobs (e.g. `payments.card.*`,
 * `email.account.*`, `calendar.account.*`, `mcp.*`) so daemon-wide redaction masks individual
 * tokens, passwords, and card numbers rather than only matching the raw outer JSON string.
 */
function collectRedactionStringsFromValue(raw: string, out: Set<string>): void {
  if (raw.length >= 4) out.add(raw);
  const trimmed = raw.trim();
  const rawAuthMatch = /^(?:Bearer|Basic)\s+(\S{4,})$/i.exec(trimmed);
  if (rawAuthMatch?.[1] && !STRUCTURED_BENIGN_ENUM_VALUES.has(rawAuthMatch[1].toLowerCase())) {
    out.add(rawAuthMatch[1]);
  }
  if (trimmed.length < 2 || (!trimmed.startsWith('{') && !trimmed.startsWith('['))) return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return;
  }
  const visit = (node: unknown, keyHint: string, depth: number): void => {
    if (depth > 8 || node === null || node === undefined) return;
    if (typeof node === 'string') {
      const s = node.trim();
      const digits = s.replace(/[\s-]+/g, '');
      const looksLikeCardPan = /^\d{13,19}$/.test(digits);
      if (s.length >= 4 && (looksLikeCardPan || isStructuredSecretKeyHint(keyHint)) && !STRUCTURED_BENIGN_ENUM_VALUES.has(s.toLowerCase())) {
        out.add(s);
        if (looksLikeCardPan) out.add(digits);
        const authMatch = /^(?:Bearer|Basic)\s+(\S{4,})$/i.exec(s);
        if (authMatch?.[1] && !STRUCTURED_BENIGN_ENUM_VALUES.has(authMatch[1].toLowerCase())) {
          out.add(authMatch[1]);
        }
      }
      return;
    }
    if (Array.isArray(node)) {
      for (const item of node) visit(item, keyHint, depth + 1);
      return;
    }
    if (typeof node === 'object') {
      for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
        visit(v, k, depth + 1);
      }
    }
  };
  visit(parsed, '', 0);
}

/**
 * AES-256-GCM encrypted at-rest secrets store wired to GoodVibes's
 * Credential Scope Registry (`@goodvibes/policy`).
 * - Master keyfile is persisted with `0600` permissions inside the `0700` v4 state dir.
 * - NEVER mints a new keyfile on read when `secrets.enc` already exists (throws `SecretStoreUnreadableError`).
 * - Enforces strict 12-byte IV and 16-byte GCM authentication tag length on decrypt.
 * - Tracks `secrets.enc` stat identity across processes so concurrent CLI/daemon writes reload and merge cleanly.
 */
export class EncryptedSecretsStore {
  private readonly dataDir: string;
  private readonly storePath: string;
  private readonly keyPath: string;
  private readonly lockPath: string;
  private masterKey: Buffer | null = null;
  private lastKeyIdentity: string | null = null;
  private lastStoreIdentity: string | null = null;
  private entries: Record<string, StoredSecretEntry> = Object.create(null) as Record<string, StoredSecretEntry>;

  constructor(dataDir: string) {
    this.dataDir = dataDir;
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    try { chmodSync(dataDir, 0o700); } catch { /* ignore on filesystems without chmod */ }
    this.storePath = join(dataDir, 'secrets.enc');
    this.keyPath = join(dataDir, 'secrets.key');
    this.lockPath = join(dataDir, 'secrets.lock.sqlite');
    this.load();
  }

  private readKeyBytesFromDisk(): { readonly key: Buffer; readonly keyId: string } {
    const keyId = statIdentity(this.keyPath);
    if (keyId === null) {
      throw new SecretStoreUnreadableError('Missing secrets.key master keyfile for existing secrets.enc');
    }
    const hex = readFileSync(this.keyPath, 'utf8').trim();
    if (!HEX_64_RE.test(hex)) {
      throw new SecretStoreUnreadableError('Corrupt secrets.key master keyfile (expected exactly 64 hex characters)');
    }
    const buf = Buffer.from(hex, 'hex');
    if (buf.length !== 32) {
      throw new SecretStoreUnreadableError('Corrupt secrets.key master keyfile (expected 32 bytes)');
    }
    return { key: buf, keyId };
  }

  private readMasterKeyFromDisk(): Buffer {
    const { key, keyId } = this.readKeyBytesFromDisk();
    this.masterKey = key;
    this.lastKeyIdentity = keyId;
    return key;
  }

  private writeKeyfileExclusive(keyBytes: Buffer): boolean {
    const hexBytes = Buffer.from(keyBytes.toString('hex'), 'utf8');
    const dir = dirname(this.keyPath);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    try { chmodSync(dir, 0o700); } catch { /* ignore on filesystems without chmod */ }
    const tmpKey = `${this.keyPath}.tmp.${process.pid}.${randomBytes(6).toString('hex')}`;
    try {
      const fd = openSync(tmpKey, 'wx', 0o600);
      try {
        writeAllSync(fd, hexBytes);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      try {
        linkSync(tmpKey, this.keyPath);
      } catch (linkErr) {
        const code = (linkErr as NodeJS.ErrnoException).code;
        if (code === 'EEXIST') {
          return false;
        }
        // Fallback for filesystems without hard-link support (EXDEV/EPERM/ENOTSUP/ENOSYS)
        if (code === 'EXDEV' || code === 'EPERM' || code === 'ENOTSUP' || code === 'ENOSYS') {
          try {
            const directFd = openSync(this.keyPath, 'wx', 0o600);
            try {
              writeAllSync(directFd, hexBytes);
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
      try { chmodSync(this.keyPath, 0o600); } catch { /* ignore */ }
      syncDirectoryBestEffort(dir);
      return true;
    } finally {
      try { unlinkSync(tmpKey); } catch { /* ignore */ }
    }
  }

  private ensureMasterKeyForWrite(): Buffer {
    const currentKeyId = statIdentity(this.keyPath);
    if (this.masterKey !== null) {
      if (currentKeyId !== null) {
        const { key: onDisk, keyId } = this.readKeyBytesFromDisk();
        if (!onDisk.equals(this.masterKey)) {
          throw new SecretStoreUnreadableError(
            `Refusing to write a secrets store: this process's cached encryption key no longer matches the keyfile at ${this.keyPath}. `
            + 'The keyfile changed after this process started; restart the process to pick up the current key.',
          );
        }
        this.lastKeyIdentity = keyId;
        return this.masterKey;
      }
      // Keyfile was removed while this process holds the cached master key: restore atomically with O_EXCL.
      if (this.writeKeyfileExclusive(this.masterKey)) {
        this.lastKeyIdentity = statIdentity(this.keyPath);
        return this.masterKey;
      }
      // Lost restore race: verify the winner wrote the identical key, else refuse write.
      const { key: onDisk, keyId } = this.readKeyBytesFromDisk();
      if (!onDisk.equals(this.masterKey)) {
        throw new SecretStoreUnreadableError(
          `Refusing to write a secrets store: the keyfile at ${this.keyPath} was replaced by another process `
          + 'and no longer matches this process\'s cached key. Restart the process to pick up the current key.',
        );
      }
      this.lastKeyIdentity = keyId;
      return this.masterKey;
    }
    if (currentKeyId !== null) {
      return this.readMasterKeyFromDisk();
    }
    if (existsSync(this.storePath)) {
      this.masterKey = null;
      this.lastKeyIdentity = null;
      throw new SecretStoreUnreadableError('Refusing to mint a new secrets.key while secrets.enc already exists');
    }
    const fresh = randomBytes(32);
    if (!this.writeKeyfileExclusive(fresh)) {
      return this.readMasterKeyFromDisk();
    }
    this.masterKey = fresh;
    this.lastKeyIdentity = statIdentity(this.keyPath);
    return fresh;
  }

  private load(): void {
    const id = statIdentity(this.storePath);
    if (id === null) {
      this.entries = Object.create(null) as Record<string, StoredSecretEntry>;
      this.lastStoreIdentity = null;
      return;
    }
    const { key, keyId } = this.readKeyBytesFromDisk();
    let raw: EncryptedEnvelope;
    try {
      raw = JSON.parse(readFileSync(this.storePath, 'utf8')) as EncryptedEnvelope;
    } catch (err) {
      throw new SecretStoreUnreadableError(`Failed to parse secrets.enc: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (!raw || raw.version !== 1 || typeof raw.iv !== 'string' || typeof raw.tag !== 'string' || typeof raw.ciphertext !== 'string') {
      throw new SecretStoreUnreadableError(`Unsupported or malformed secrets.enc envelope`);
    }
    const iv = Buffer.from(raw.iv, 'base64');
    const tag = Buffer.from(raw.tag, 'base64');
    if (iv.length !== 12) {
      throw new SecretStoreUnreadableError(`Invalid AES-GCM IV length in secrets.enc (${iv.length} bytes, expected 12)`);
    }
    if (tag.length !== 16) {
      throw new SecretStoreUnreadableError(`Invalid AES-GCM auth tag length in secrets.enc (${tag.length} bytes, expected 16)`);
    }
    let parsed: Record<string, StoredSecretEntry>;
    try {
      const decipher = createDecipheriv('aes-256-gcm', key, iv, { authTagLength: 16 });
      decipher.setAuthTag(tag);
      const plain = Buffer.concat([
        decipher.update(Buffer.from(raw.ciphertext, 'base64')),
        decipher.final(),
      ]).toString('utf8');
      parsed = JSON.parse(plain) as Record<string, StoredSecretEntry>;
    } catch (err) {
      throw new SecretStoreUnreadableError(
        `Failed to decrypt or parse secrets.enc: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    const freshEntries = Object.create(null) as Record<string, StoredSecretEntry>;
    if (parsed && typeof parsed === 'object') {
      for (const [k, v] of Object.entries(parsed)) {
        if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
        freshEntries[k] = v;
      }
    }
    this.masterKey = key;
    this.lastKeyIdentity = keyId;
    this.entries = freshEntries;
    this.lastStoreIdentity = id;
  }

  /** Reload from disk whenever another process modified `secrets.enc`. */
  private syncFromDiskIfChanged(): void {
    const id = statIdentity(this.storePath);
    if (id !== this.lastStoreIdentity) {
      this.load();
    }
  }

  private persist(): void {
    const key = this.ensureMasterKeyForWrite();
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: 16 });
    const plaintext = Buffer.from(JSON.stringify(this.entries), 'utf8');
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const tag = cipher.getAuthTag();
    const envelope: EncryptedEnvelope = {
      version: 1,
      iv: iv.toString('base64'),
      tag: tag.toString('base64'),
      ciphertext: ciphertext.toString('base64'),
    };
    const tmpStore = `${this.storePath}.tmp.${process.pid}.${randomBytes(6).toString('hex')}`;
    try {
      const fd = openSync(tmpStore, 'wx', 0o600);
      try {
        writeAllSync(fd, Buffer.from(JSON.stringify(envelope, null, 2), 'utf8'));
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(tmpStore, this.storePath);
      try { chmodSync(this.storePath, 0o600); } catch { /* ignore */ }
      syncDirectoryBestEffort(this.dataDir);
      this.lastStoreIdentity = statIdentity(this.storePath);
    } catch (err) {
      try { unlinkSync(tmpStore); } catch { /* ignore */ }
      throw err;
    }
  }

  /**
   * Store a secret encrypted at rest. Enforces Credential Scope Registry rules:
   * callers cannot downgrade a `daemon-needed` credential into a `surface-local` scope.
   */
  set(keyRaw: string, value: string, requestedScope?: CredentialScopeClass): SecretMetadataRecord {
    const key = validateSecretKey(keyRaw);
    if (!value) throw new Error('Secret value cannot be empty');
    return withCrossProcessLock(this.lockPath, () => {
      this.syncFromDiskIfChanged();
      const resolved = resolveEffectiveCredentialScope(key, requestedScope ?? classifyCredentialScope(key)?.scope ?? 'daemon-needed');
      const effectiveScope: CredentialScopeClass = resolved.scope;
      const updatedAt = Date.now();
      const hadPrevious = Object.prototype.hasOwnProperty.call(this.entries, key);
      const previous = this.entries[key];
      this.entries[key] = { value, scope: effectiveScope, updatedAt };
      try {
        this.persist();
      } catch (err) {
        if (hadPrevious && previous) this.entries[key] = previous;
        else delete this.entries[key];
        throw err;
      }
      return { key, scope: effectiveScope, updatedAt };
    });
  }

  /** Server-side secret read (NEVER exposed directly over operator RPCs). */
  get(keyRaw: string): string | undefined {
    const key = validateSecretKey(keyRaw);
    this.syncFromDiskIfChanged();
    return this.entries[key]?.value;
  }

  has(keyRaw: string): boolean {
    const key = validateSecretKey(keyRaw);
    this.syncFromDiskIfChanged();
    return Object.prototype.hasOwnProperty.call(this.entries, key);
  }

  /** List stored secret keys and scope metadata ONLY — never returns plaintext values. */
  list(): SecretMetadataRecord[] {
    this.syncFromDiskIfChanged();
    return Object.entries(this.entries)
      .map(([key, entry]) => ({ key, scope: entry.scope, updatedAt: entry.updatedAt }))
      .sort((a, b) => a.key.localeCompare(b.key));
  }

  delete(keyRaw: string): boolean {
    const key = validateSecretKey(keyRaw);
    return withCrossProcessLock(this.lockPath, () => {
      this.syncFromDiskIfChanged();
      if (!Object.prototype.hasOwnProperty.call(this.entries, key)) return false;
      const previous = this.entries[key]!;
      delete this.entries[key];
      try {
        this.persist();
      } catch (err) {
        this.entries[key] = previous;
        throw err;
      }
      return true;
    });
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
    return [...out];
  }

  /**
   * Resolve a secret reference (`secret://<key>` or `goodvibes://secrets/[goodvibes/]<key>`)
   * directly from the encrypted store, or resolve a plain key with `env > store` precedence
   * (so explicit CLI/process env overrides win, ignoring empty/whitespace env values).
   */
  resolveRef(refOrEnvKey: string, env: Readonly<Record<string, string | undefined>> = process.env): string | undefined {
    for (const prefix of GOODVIBES_SECRET_URI_PREFIXES) {
      if (refOrEnvKey.startsWith(prefix)) {
        return this.get(refOrEnvKey.slice(prefix.length));
      }
    }
    const envVal = Object.hasOwn(env, refOrEnvKey) ? env[refOrEnvKey] : undefined;
    const envRaw = typeof envVal === 'string' ? envVal.trim() : '';
    if (envRaw.length > 0) return envRaw;
    return this.get(refOrEnvKey);
  }
}

export function createSecretsModule(
  store: EncryptedSecretsStore,
  options?: { readonly onChange?: ((key: string) => void) | undefined },
): GoodVibesModule {
  return defineModule({
    manifest: {
      id: 'core-secrets',
      name: 'Encrypted Secrets Store',
      version: '4.0.0-alpha.1',
      kind: 'core',
      description: 'AES-256-GCM encrypted at-rest credential store with scope-registry enforcement',
      capabilities: ['secrets.set', 'secrets.list', 'secrets.has', 'secrets.delete'],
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
        handler: async (p) => {
          const deleted = store.delete(p.key);
          if (deleted) options?.onChange?.(p.key);
          return { deleted };
        },
      });
    },
  });
}
