import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { chmodSync, closeSync, existsSync, fsyncSync, linkSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { defineModule, type GoodVibesModule } from '@goodvibes/contracts';
import {
  classifyCredentialScope,
  resolveEffectiveCredentialScope,
  type CredentialScopeClass,
} from '@goodvibes/policy-jev';

export interface SecretMetadataRecord {
  readonly key: string;
  readonly scope: CredentialScopeClass;
  readonly updatedAt: number;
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

function validateSecretKey(raw: string): string {
  const key = raw.trim();
  if (!SECRET_KEY_RE.test(key)) {
    throw new Error(`Invalid secret key format: "${key.slice(0, 32)}"`);
  }
  return key;
}

/**
 * AES-256-GCM encrypted at-rest secrets store wired to GoodVibes's
 * Credential Scope Registry (`@goodvibes/policy-jev`).
 * Master keyfile is persisted with 0600 permissions inside the v4 state dir.
 */
export class EncryptedSecretsStore {
  private readonly storePath: string;
  private readonly keyPath: string;
  private masterKey: Buffer | null = null;
  private entries: Record<string, StoredSecretEntry> = Object.create(null) as Record<string, StoredSecretEntry>;

  constructor(dataDir: string) {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    this.storePath = join(dataDir, 'secrets.enc');
    this.keyPath = join(dataDir, 'secrets.key');
    this.load();
  }

  private readMasterKeyFromDisk(): Buffer {
    const hex = readFileSync(this.keyPath, 'utf8').trim();
    const buf = Buffer.from(hex, 'hex');
    if (buf.length !== 32) {
      throw new Error('Corrupt secrets.key master keyfile (expected 32 bytes)');
    }
    this.masterKey = buf;
    return buf;
  }

  private ensureMasterKey(): Buffer {
    if (this.masterKey) return this.masterKey;
    if (existsSync(this.keyPath)) {
      return this.readMasterKeyFromDisk();
    }
    const fresh = randomBytes(32);
    const dir = dirname(this.keyPath);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    try { chmodSync(dir, 0o700); } catch { /* ignore on filesystems without chmod */ }
    const tmpKey = `${this.keyPath}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`;
    try {
      // Write + fsync to a mode-0600 temp file, then atomically publish via hard link (`EEXIST`-safe, never exposes partial keyfile)
      const fd = openSync(tmpKey, 'wx', 0o600);
      try {
        writeSync(fd, fresh.toString('hex'), undefined, 'utf8');
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      linkSync(tmpKey, this.keyPath);
      this.masterKey = fresh;
      return fresh;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
        return this.readMasterKeyFromDisk();
      }
      throw err;
    } finally {
      try { unlinkSync(tmpKey); } catch { /* ignore */ }
    }
  }

  private load(): void {
    if (!existsSync(this.storePath)) {
      this.entries = Object.create(null) as Record<string, StoredSecretEntry>;
      return;
    }
    const key = this.ensureMasterKey();
    const raw = JSON.parse(readFileSync(this.storePath, 'utf8')) as EncryptedEnvelope;
    if (raw.version !== 1) throw new Error(`Unsupported secrets.enc version: ${String(raw.version)}`);
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(raw.iv, 'base64'));
    decipher.setAuthTag(Buffer.from(raw.tag, 'base64'));
    const plain = Buffer.concat([
      decipher.update(Buffer.from(raw.ciphertext, 'base64')),
      decipher.final(),
    ]).toString('utf8');
    const parsed = JSON.parse(plain) as Record<string, StoredSecretEntry>;
    this.entries = Object.assign(Object.create(null) as Record<string, StoredSecretEntry>, parsed);
  }

  private persist(): void {
    const key = this.ensureMasterKey();
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    const plaintext = Buffer.from(JSON.stringify(this.entries), 'utf8');
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const tag = cipher.getAuthTag();
    const envelope: EncryptedEnvelope = {
      version: 1,
      iv: iv.toString('base64'),
      tag: tag.toString('base64'),
      ciphertext: ciphertext.toString('base64'),
    };
    const tmpStore = `${this.storePath}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`;
    try {
      const fd = openSync(tmpStore, 'wx', 0o600);
      try {
        writeSync(fd, JSON.stringify(envelope, null, 2), undefined, 'utf8');
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(tmpStore, this.storePath);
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
  }

  /** Server-side secret read (NEVER exposed directly over operator RPCs). */
  get(keyRaw: string): string | undefined {
    const key = validateSecretKey(keyRaw);
    return this.entries[key]?.value;
  }

  has(keyRaw: string): boolean {
    const key = validateSecretKey(keyRaw);
    return Object.prototype.hasOwnProperty.call(this.entries, key);
  }

  /** List stored secret keys and scope metadata ONLY — never returns plaintext values. */
  list(): SecretMetadataRecord[] {
    return Object.entries(this.entries)
      .map(([key, entry]) => ({ key, scope: entry.scope, updatedAt: entry.updatedAt }))
      .sort((a, b) => a.key.localeCompare(b.key));
  }

  delete(keyRaw: string): boolean {
    const key = validateSecretKey(keyRaw);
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
  }

  /** Return all stored plaintext values (length >= 6) so redaction can guarantee zero leakage. */
  allSecretValuesForRedaction(): string[] {
    return Object.values(this.entries)
      .map((e) => e.value)
      .filter((v) => v.length >= 6);
  }

  /** Resolve a `secret://<key>` reference or return plain env fallback. */
  resolveRef(refOrEnvKey: string, env: Readonly<Record<string, string | undefined>> = process.env): string | undefined {
    if (refOrEnvKey.startsWith('secret://')) {
      return this.get(refOrEnvKey.slice('secret://'.length));
    }
    return this.get(refOrEnvKey) ?? env[refOrEnvKey]?.trim();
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
        description: 'List stored secret keys and scope metadata (never returns plaintext)',
        inputSchema: z.object({}).optional(),
        handler: async () => ({ secrets: store.list() }),
      });
      ctx.registerRpc({
        method: 'secrets.has',
        riskClass: 'read',
        description: 'Check whether a secret key is configured',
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
          options?.onChange?.(p.key);
          return { deleted };
        },
      });
    },
  });
}
