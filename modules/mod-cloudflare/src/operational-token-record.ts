import type { Database } from 'bun:sqlite';
import { CLOUDFLARE_OPERATIONAL_TOKEN_KEY } from './constants.ts';
import { ensureCloudflareStateSchema } from './schema.ts';
import { formatVaultSecretRef, isOperationalTokenExpired } from './token-resolvers.ts';
export { isOperationalTokenExpired };
import type {
  CloudflareComponent,
  CloudflareOperationalTokenRecord,
  CloudflareSecretStorePort,
} from './types.ts';

const STATE_KEY_OPERATIONAL_TOKEN = 'operational_token_record';

/**
 * Deterministic signature of what an operational token's permissions cover:
 * account, optional zone, sorted component flags, and the rights it has (`CloudflareTokenPermissionRequirement`).
 */
export function operationalTokenSignature(
  accountId: string,
  zoneId: string | undefined,
  components: Readonly<Record<CloudflareComponent, boolean>>,
  rights: readonly { readonly permission: string }[],
): string {
  const sorted = Object.fromEntries(
    Object.entries(components).sort(([a], [b]) => a.localeCompare(b)),
  );
  return JSON.stringify({ accountId, zoneId: zoneId ?? null, components: sorted, rights: rights.map(({ permission }) => permission).sort() });
}

function parseOperationalTokenRecord(raw: string): CloudflareOperationalTokenRecord | null {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const rec = parsed as Record<string, unknown>;
    if (rec['version'] !== 1) return null;
    // Hard invariant: never allow a raw token value to be deserialized from metadata storage.
    if ('token' in rec || 'value' in rec || 'secret' in rec) return null;
    for (const key of ['accountId', 'tokenId', 'tokenName', 'apiTokenRef', 'signature'] as const) {
      if (typeof rec[key] !== 'string' || rec[key].length === 0) return null;
    }
    if (typeof rec['createdAt'] !== 'number' || !Number.isFinite(rec['createdAt'])) return null;
    return {
      version: 1,
      accountId: rec['accountId'] as string,
      tokenId: rec['tokenId'] as string,
      tokenName: rec['tokenName'] as string,
      apiTokenRef: rec['apiTokenRef'] as string,
      ...(typeof rec['zoneId'] === 'string' && rec['zoneId'].length > 0 ? { zoneId: rec['zoneId'] } : {}),
      signature: rec['signature'] as string,
      createdAt: rec['createdAt'] as number,
      ...(typeof rec['expiresOn'] === 'string' && rec['expiresOn'].length > 0 ? { expiresOn: rec['expiresOn'] } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * Operational token record store:
 * - Metadata ONLY (`tokenId`, `accountId`, `signature`, `apiTokenRef`, timestamps) in SQLite `mod_cloudflare_state` (or memory).
 * - Actual token secret stored EXCLUSIVELY in vault `secretStore` under `GOODVIBES_CLOUDFLARE_OPERATIONAL_TOKEN` (`daemon-needed`).
 * - Strictly lazy: SQLite table is created only when first read/written, never on module import or construction.
 */
export class OperationalTokenStore {
  private schemaReady = false;
  private memoryRecord: CloudflareOperationalTokenRecord | null = null;

  constructor(
    private readonly db?: Database,
    private readonly secretStore?: CloudflareSecretStorePort,
  ) {}

  private ensureSchema(): void {
    if (!this.db || this.schemaReady) return;
    ensureCloudflareStateSchema(this.db);
    this.schemaReady = true;
  }

  readRecord(): CloudflareOperationalTokenRecord | null {
    if (!this.db) return this.memoryRecord;
    this.ensureSchema();
    const row = this.db
      .query<{ value_json: string }, [string]>('SELECT value_json FROM mod_cloudflare_state WHERE key = ?')
      .get(STATE_KEY_OPERATIONAL_TOKEN);
    if (!row) return null;
    return parseOperationalTokenRecord(row.value_json);
  }

  writeRecord(record: CloudflareOperationalTokenRecord): void {
    // Strip any accidental non-metadata fields before persisting
    const safeRecord: CloudflareOperationalTokenRecord = {
      version: 1,
      accountId: record.accountId,
      tokenId: record.tokenId,
      tokenName: record.tokenName,
      apiTokenRef: record.apiTokenRef,
      ...(record.zoneId ? { zoneId: record.zoneId } : {}),
      signature: record.signature,
      createdAt: record.createdAt,
      ...(record.expiresOn ? { expiresOn: record.expiresOn } : {}),
    };
    if (!this.db) {
      this.memoryRecord = safeRecord;
      return;
    }
    this.ensureSchema();
    this.db
      .query(
        'INSERT INTO mod_cloudflare_state (key, value_json, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at',
      )
      .run(STATE_KEY_OPERATIONAL_TOKEN, JSON.stringify(safeRecord), Date.now());
  }

  clearRecord(): void {
    if (!this.db) {
      this.memoryRecord = null;
      return;
    }
    this.ensureSchema();
    this.db.query('DELETE FROM mod_cloudflare_state WHERE key = ?').run(STATE_KEY_OPERATIONAL_TOKEN);
  }

  /** Store the operational token secret EXCLUSIVELY in the vault with explicit `daemon-needed` scope. */
  async storeSecret(tokenValue: string, secretKey = CLOUDFLARE_OPERATIONAL_TOKEN_KEY): Promise<{ readonly stored: boolean; readonly ref: string }> {
    const ref = formatVaultSecretRef(secretKey);
    if (!this.secretStore) {
      return { stored: false, ref };
    }
    await this.secretStore.set(secretKey, tokenValue, 'daemon-needed');
    return { stored: true, ref };
  }

  async readSecret(secretKey = CLOUDFLARE_OPERATIONAL_TOKEN_KEY): Promise<string | null> {
    if (!this.secretStore) return null;
    const value = await this.secretStore.get(secretKey);
    const trimmed = typeof value === 'string' ? value.trim() : '';
    return trimmed || null;
  }

  async deleteSecret(secretKey = CLOUDFLARE_OPERATIONAL_TOKEN_KEY): Promise<void> {
    if (!this.secretStore?.delete) return;
    await this.secretStore.delete(secretKey);
  }
}
