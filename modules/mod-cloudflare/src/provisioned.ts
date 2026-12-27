import type { Database } from 'bun:sqlite';
import { type BegunThing, BegunThings, describeBegun } from './begun.ts';
import { DEFAULT_CLOUDFLARE_CONFIG } from './constants.ts';
import { shownHostname } from './hostnames.ts';
import { ensureCloudflareStateSchema } from './schema.ts';
import type { CloudflareControlPlaneConfig, CloudflareProvisionedResources } from './types.ts';

const STATE_KEY_CONFIG = 'control_plane_config';
const STATE_KEY_PROVISIONED = 'provisioned_resources';
const STATE_KEY_BEGUN = 'begun_things';

export interface StoredTunnelRow {
  readonly id: string;
  readonly accountId: string;
  readonly name: string;
  readonly hostname?: string | undefined;
  readonly serviceUrl?: string | undefined;
  readonly cnameTarget: string;
  readonly status: string;
  readonly updatedAt: number;
}

/**
 * Strictly lazy SQLite persistence store for non-secret Cloudflare control-plane state:
 * - `mod_cloudflare_state` (config + provisioned resource IDs — ZERO raw tokens or secrets!)
 * - `mod_cloudflare_tunnels` (tunnel metadata — ZERO tunnel tokens or credentials!)
 *
 * Tables are NEVER created on import or constructor; only when first accessed via a live operation.
 */
export class CloudflareStateStore {
  private schemaReady = false;
  private memConfig: CloudflareControlPlaneConfig = { ...DEFAULT_CLOUDFLARE_CONFIG };
  private memProvisioned: CloudflareProvisionedResources | null = null;
  private memBegun: readonly BegunThing[] = [];
  private readonly memTunnels = new Map<string, StoredTunnelRow>();

  constructor(private readonly db?: Database) {}

  /**
   * Run a group of state mutations atomically:
   * - With SQLite `db`: executes inside `db.transaction(...)` so any thrown error rolls back all writes.
   * - In-memory mode: snapshots config, provisioned record, and tunnel rows and restores them on throw.
   */
  runInTransaction<T>(fn: () => T): T {
    if (this.db) {
      this.ensureSchema();
      return this.db.transaction(fn)();
    }
    const prevConfig = { ...this.memConfig };
    const prevProvisioned = this.memProvisioned ? structuredClone(this.memProvisioned) : null;
    const prevBegun = this.memBegun;
    const prevTunnels = new Map(this.memTunnels);
    try {
      return fn();
    } catch (err) {
      this.memConfig = prevConfig;
      this.memProvisioned = prevProvisioned;
      this.memBegun = prevBegun;
      this.memTunnels.clear();
      for (const [k, v] of prevTunnels) {
        this.memTunnels.set(k, v);
      }
      throw err;
    }
  }

  private ensureSchema(): void {
    if (!this.db || this.schemaReady) return;
    ensureCloudflareStateSchema(this.db);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS mod_cloudflare_tunnels (
        id TEXT PRIMARY KEY,
        account_id TEXT NOT NULL,
        name TEXT NOT NULL,
        hostname TEXT,
        service_url TEXT,
        cname_target TEXT NOT NULL,
        status TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);
    this.schemaReady = true;
  }

  readConfig(): CloudflareControlPlaneConfig {
    if (!this.db) return this.memConfig;
    this.ensureSchema();
    const row = this.db
      .query<{ value_json: string }, [string]>('SELECT value_json FROM mod_cloudflare_state WHERE key = ?')
      .get(STATE_KEY_CONFIG);
    if (!row) return { ...DEFAULT_CLOUDFLARE_CONFIG };
    try {
      const parsed = JSON.parse(row.value_json) as Partial<CloudflareControlPlaneConfig>;
      return { ...DEFAULT_CLOUDFLARE_CONFIG, ...parsed };
    } catch {
      return { ...DEFAULT_CLOUDFLARE_CONFIG };
    }
  }

  updateConfig(patch: Partial<CloudflareControlPlaneConfig>): CloudflareControlPlaneConfig {
    const next: CloudflareControlPlaneConfig = { ...this.readConfig(), ...patch };
    if (!this.db) {
      this.memConfig = next;
      return next;
    }
    this.ensureSchema();
    this.db
      .query(
        'INSERT INTO mod_cloudflare_state (key, value_json, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at',
      )
      .run(STATE_KEY_CONFIG, JSON.stringify(next), Date.now());
    return next;
  }

  readProvisioned(): CloudflareProvisionedResources | null {
    if (!this.db) return this.memProvisioned;
    this.ensureSchema();
    const row = this.db
      .query<{ value_json: string }, [string]>('SELECT value_json FROM mod_cloudflare_state WHERE key = ?')
      .get(STATE_KEY_PROVISIONED);
    if (!row) return null;
    try {
      const parsed = JSON.parse(row.value_json) as CloudflareProvisionedResources;
      if (!parsed || typeof parsed !== 'object' || parsed.version !== 1 || typeof parsed.accountId !== 'string') {
        return null;
      }
      return parsed;
    } catch {
      return null;
    }
  }

  replaceProvisioned(record: CloudflareProvisionedResources | null): void {
    if (!this.db) {
      this.memProvisioned = record;
      return;
    }
    this.ensureSchema();
    if (!record) {
      this.db.query('DELETE FROM mod_cloudflare_state WHERE key = ?').run(STATE_KEY_PROVISIONED);
      return;
    }
    this.db
      .query(
        'INSERT INTO mod_cloudflare_state (key, value_json, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at',
      )
      .run(STATE_KEY_PROVISIONED, JSON.stringify(record), Date.now());
  }

  mergeProvisioned(
    patch: Partial<Omit<CloudflareProvisionedResources, 'version' | 'updatedAt'>> & { readonly accountId: string },
  ): CloudflareProvisionedResources {
    const prev = this.readProvisioned();
    const sameAccount = prev && prev.accountId === patch.accountId ? prev : null;
    const base: CloudflareProvisionedResources = sameAccount ?? {
      version: 1,
      accountId: patch.accountId,
      updatedAt: 0,
    };
    const next: CloudflareProvisionedResources = {
      ...base,
      ...(patch.worker !== undefined ? { worker: patch.worker } : {}),
      ...(patch.queues !== undefined ? { queues: patch.queues } : {}),
      ...(patch.tunnel !== undefined ? { tunnel: patch.tunnel } : {}),
      ...(patch.access !== undefined ? { access: patch.access } : {}),
      ...(patch.dns !== undefined ? { dns: patch.dns } : {}),
      ...(patch.kv !== undefined ? { kv: patch.kv } : {}),
      ...(patch.durableObjects !== undefined ? { durableObjects: patch.durableObjects } : {}),
      ...(patch.r2 !== undefined ? { r2: patch.r2 } : {}),
      ...(patch.secretsStore !== undefined ? { secretsStore: patch.secretsStore } : {}),
      version: 1,
      accountId: patch.accountId,
      updatedAt: Date.now(),
    };
    this.replaceProvisioned(next);
    return next;
  }

  /** What GoodVibes began to make in this account and has in no record yet. */
  begunIn(accountId: string): BegunThings {
    return new BegunThings(accountId, this);
  }

  readBegun(): readonly BegunThing[] {
    if (!this.db) return this.memBegun;
    this.ensureSchema();
    const row = this.db
      .query<{ value_json: string }, [string]>('SELECT value_json FROM mod_cloudflare_state WHERE key = ?')
      .get(STATE_KEY_BEGUN);
    if (!row) return [];
    try {
      const parsed = JSON.parse(row.value_json) as unknown;
      return Array.isArray(parsed) ? parsed as BegunThing[] : [];
    } catch {
      return [];
    }
  }

  writeBegun(things: readonly BegunThing[]): void {
    if (!this.db) {
      this.memBegun = things;
      return;
    }
    this.ensureSchema();
    if (things.length === 0) {
      this.db.query('DELETE FROM mod_cloudflare_state WHERE key = ?').run(STATE_KEY_BEGUN);
      return;
    }
    this.db
      .query(
        'INSERT INTO mod_cloudflare_state (key, value_json, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at',
      )
      .run(STATE_KEY_BEGUN, JSON.stringify(things), Date.now());
  }

  upsertTunnel(row: StoredTunnelRow): void {
    if (!this.db) {
      this.memTunnels.set(row.id, row);
      return;
    }
    this.ensureSchema();
    this.db
      .query(
        `INSERT INTO mod_cloudflare_tunnels (id, account_id, name, hostname, service_url, cname_target, status, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           account_id = excluded.account_id,
           name = excluded.name,
           hostname = excluded.hostname,
           service_url = excluded.service_url,
           cname_target = excluded.cname_target,
           status = excluded.status,
           updated_at = excluded.updated_at`,
      )
      .run(
        row.id,
        row.accountId,
        row.name,
        row.hostname ?? null,
        row.serviceUrl ?? null,
        row.cnameTarget,
        row.status,
        row.updatedAt,
      );
  }

  deleteTunnel(tunnelId: string, accountId?: string): void {
    if (!this.db) {
      if (accountId) {
        const existing = this.memTunnels.get(tunnelId);
        if (!existing || existing.accountId !== accountId) return;
      }
      this.memTunnels.delete(tunnelId);
      return;
    }
    this.ensureSchema();
    if (accountId) {
      this.db.query('DELETE FROM mod_cloudflare_tunnels WHERE id = ? AND account_id = ?').run(tunnelId, accountId);
      return;
    }
    this.db.query('DELETE FROM mod_cloudflare_tunnels WHERE id = ?').run(tunnelId);
  }

  listStoredTunnels(): StoredTunnelRow[] {
    if (!this.db) return [...this.memTunnels.values()];
    this.ensureSchema();
    const rows = this.db
      .query<
        {
          id: string;
          account_id: string;
          name: string;
          hostname: string | null;
          service_url: string | null;
          cname_target: string;
          status: string;
          updated_at: number;
        },
        []
      >('SELECT id, account_id, name, hostname, service_url, cname_target, status, updated_at FROM mod_cloudflare_tunnels ORDER BY updated_at DESC')
      .all();
    return rows.map((r) => ({
      id: r.id,
      accountId: r.account_id,
      name: r.name,
      ...(r.hostname ? { hostname: r.hostname } : {}),
      ...(r.service_url ? { serviceUrl: r.service_url } : {}),
      cnameTarget: r.cname_target,
      status: r.status,
      updatedAt: r.updated_at,
    }));
  }
}

/** One summary line per resource currently deployed in Cloudflare. */
export function describeDeployedResources(
  record: CloudflareProvisionedResources | null,
  begun: readonly BegunThing[] = [],
): readonly { readonly kind: string; readonly id: string; readonly message: string }[] {
  const out = begun.map((thing) => ({
    kind: thing.kind as string,
    id: thing.name,
    message: `${describeBegun(thing)}${thing.isUnclear ? ': it is not known yet whether it is there' : ', not finished'}`,
  }));
  if (!record) return out;
  if (record.worker?.name) {
    out.push({
      kind: 'worker',
      id: record.worker.name,
      message: `The Worker ${record.worker.name}${record.worker.baseUrl ? ` (${record.worker.baseUrl})` : ''}`,
    });
  }
  if (record.queues) {
    if (record.queues.queueId) {
      out.push({ kind: 'queue', id: record.queues.queueId, message: `The queue ${record.queues.queueName}` });
    }
    if (record.queues.deadLetterQueueId) {
      out.push({ kind: 'dead-letter-queue', id: record.queues.deadLetterQueueId, message: `The queue ${record.queues.deadLetterQueueName}, for what could not be delivered` });
    }
  }
  if (record.tunnel) {
    if (record.tunnel.id) {
      out.push({ kind: 'tunnel', id: record.tunnel.id, message: `The tunnel ${record.tunnel.name}` });
    }
    for (const retiredId of record.tunnel.retiredTunnelIds ?? []) {
      if (retiredId && retiredId !== record.tunnel.id) {
        out.push({
          kind: 'tunnel',
          id: retiredId,
          message: `An earlier tunnel, ${retiredId}`,
        });
      }
    }
  }
  if (record.access) {
    if (record.access.appId) {
      out.push({ kind: 'access-application', id: record.access.appId, message: `The sign-in for ${shownHostname(record.access.hostname)} (Access application)` });
    }
    for (const retiredId of record.access.retiredAppIds ?? []) {
      if (retiredId && retiredId !== record.access.appId) {
        out.push({
          kind: 'access-application',
          id: retiredId,
          message: `An earlier sign-in (Access application ${retiredId})`,
        });
      }
    }
    if (record.access.serviceTokenId) {
      out.push({ kind: 'access-service-token', id: record.access.serviceTokenId, message: `The service token ${record.access.serviceTokenId}` });
    }
    for (const retiredStId of record.access.retiredServiceTokenIds ?? []) {
      if (retiredStId && retiredStId !== record.access.serviceTokenId) {
        out.push({
          kind: 'access-service-token',
          id: retiredStId,
          message: `An earlier service token, ${retiredStId}`,
        });
      }
    }
  }
  for (const entry of record.dns ?? []) {
    const name = shownHostname(entry.name);
    out.push(entry.preview
      ? { kind: 'preview-name', id: entry.id ?? entry.name, message: `The name ${name}, for the preview of a dev server` }
      : { kind: 'dns-record', id: entry.id ?? entry.name, message: `The DNS record ${name}, which leads to ${entry.target}` });
  }
  if (record.kv?.namespaceId) {
    out.push({ kind: 'kv-namespace', id: record.kv.namespaceId, message: `The KV namespace ${record.kv.title}` });
  }
  if (record.r2?.bucketName) {
    out.push({ kind: 'r2-bucket', id: record.r2.bucketName, message: `The R2 bucket ${record.r2.bucketName}` });
  }
  if (record.secretsStore?.storeId) {
    out.push({ kind: 'secrets-store', id: record.secretsStore.storeId, message: `The Secrets Store ${record.secretsStore.storeName}` });
  }
  return out;
}
