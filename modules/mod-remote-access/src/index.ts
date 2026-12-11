import { Database } from 'bun:sqlite';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { defineModule, type GoodVibesModule } from '@goodvibes/contracts';
import { redactLocalText } from '@goodvibes/redaction';
import { assertSafePublicHttpUrlResolved, isRestrictedHost } from '@goodvibes/sandbox';

export interface PairingOffer {
  readonly id: string;
  readonly code: string;
  readonly scopes: readonly string[];
  readonly expiresAt: number;
}

export interface PairedDeviceRecord {
  readonly id: string;
  readonly name: string;
  readonly principalId: string;
  readonly scopes: readonly string[];
  readonly createdAt: number;
  readonly revokedAt?: number | undefined;
}

export interface PushSubscriptionRecord {
  readonly id: string;
  readonly deviceId: string;
  readonly endpoint: string;
  readonly createdAt: number;
}

export type PushDispatcherFn = (endpoint: string, payload: { readonly title: string; readonly body: string }) => Promise<{ readonly delivered: boolean }>;

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function validatePushEndpoint(raw: string): string {
  const parsed = new URL(raw.trim());
  if (parsed.protocol !== 'https:') {
    throw new Error(`Push endpoint must use https:// (got ${parsed.protocol})`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('Embedded credentials are not allowed in push endpoint');
  }
  if (isRestrictedHost(parsed.hostname)) {
    throw new Error(`Blocked restricted push endpoint host: ${parsed.hostname}`);
  }
  return parsed.toString();
}

export class RemoteAccessService {
  constructor(
    private readonly db: Database,
    private readonly nowFn: () => number = () => Date.now(),
    private readonly pushDispatcher?: PushDispatcherFn,
  ) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS mod_pairing_codes (
        id TEXT PRIMARY KEY,
        code_hash TEXT NOT NULL UNIQUE,
        scopes_json TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        consumed_at INTEGER,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS mod_paired_devices (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        principal_id TEXT NOT NULL,
        scopes_json TEXT NOT NULL,
        token_hash TEXT NOT NULL,
        revoked_at INTEGER,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS mod_push_subscriptions (
        id TEXT PRIMARY KEY,
        device_id TEXT NOT NULL,
        endpoint TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
    `);
  }

  createPairingCode(input: { readonly scopes?: readonly string[] | undefined; readonly ttlMs?: number | undefined } = {}): PairingOffer {
    const id = `pair_${randomUUID().slice(0, 10)}`;
    const scopes = [...new Set((input.scopes ?? ['session:read', 'session:write']).map((s) => s.trim()).filter(Boolean))];
    if (scopes.length === 0) throw new Error('Pairing code must specify at least one scope');
    const ttlMs = Math.max(30_000, Math.min(900_000, Math.floor(Number.isFinite(input.ttlMs) ? input.ttlMs! : 300_000)));
    const now = this.nowFn();
    const expiresAt = now + ttlMs;
    const code = `GVP-${randomBytes(12).toString('base64url')}`;
    this.db.query(
      'INSERT INTO mod_pairing_codes (id, code_hash, scopes_json, expires_at, consumed_at, created_at) VALUES (?, ?, ?, ?, NULL, ?)',
    ).run(id, sha256Hex(code), JSON.stringify(scopes), expiresAt, now);
    return { id, code, scopes, expiresAt };
  }

  redeemPairingCode(input: {
    readonly code: string;
    readonly deviceName: string;
    readonly principalId: string;
  }): { readonly device: PairedDeviceRecord; readonly bearerToken: string } {
    const deviceName = redactLocalText(input.deviceName.trim());
    const principalId = redactLocalText(input.principalId.trim());
    if (!deviceName) throw new Error('deviceName cannot be empty');
    if (!principalId) throw new Error('principalId cannot be empty');
    const now = this.nowFn();
    const codeHash = sha256Hex(input.code.trim());

    return this.db.transaction(() => {
      const consumed = this.db.query<{ id: string; scopes_json: string }, [number, string, number]>(
        'UPDATE mod_pairing_codes SET consumed_at = ? WHERE code_hash = ? AND consumed_at IS NULL AND expires_at > ? RETURNING id, scopes_json',
      ).get(now, codeHash, now);
      if (!consumed) {
        throw new Error('Pairing code is invalid, expired, or already used');
      }
      const scopes = JSON.parse(consumed.scopes_json) as string[];
      const deviceId = `dev_${randomUUID().slice(0, 10)}`;
      const bearerToken = `gvdev_${randomBytes(24).toString('base64url')}`;
      this.db.query(
        'INSERT INTO mod_paired_devices (id, name, principal_id, scopes_json, token_hash, revoked_at, created_at) VALUES (?, ?, ?, ?, ?, NULL, ?)',
      ).run(deviceId, deviceName, principalId, JSON.stringify(scopes), sha256Hex(bearerToken), now);
      return {
        device: { id: deviceId, name: deviceName, principalId, scopes, createdAt: now },
        bearerToken,
      };
    })();
  }

  listDevices(limit = 200): PairedDeviceRecord[] {
    const clamped = Math.max(1, Math.min(500, Math.floor(Number.isFinite(limit) ? limit : 200)));
    return this.db.query<
      { id: string; name: string; principal_id: string; scopes_json: string; revoked_at: number | null; created_at: number },
      [number]
    >('SELECT id, name, principal_id, scopes_json, revoked_at, created_at FROM mod_paired_devices ORDER BY created_at DESC LIMIT ?').all(clamped).map((r) => ({
      id: r.id,
      name: r.name,
      principalId: r.principal_id,
      scopes: JSON.parse(r.scopes_json) as string[],
      createdAt: r.created_at,
      ...(r.revoked_at !== null ? { revokedAt: r.revoked_at } : {}),
    }));
  }

  verifyDeviceToken(deviceId: string, bearerToken: string): { readonly valid: boolean; readonly scopes?: readonly string[]; readonly principalId?: string } {
    const r = this.db.query<{ token_hash: string; scopes_json: string; principal_id: string; revoked_at: number | null }, [string]>(
      'SELECT token_hash, scopes_json, principal_id, revoked_at FROM mod_paired_devices WHERE id = ?',
    ).get(deviceId);
    if (!r || r.revoked_at !== null) return { valid: false };
    const presented = Buffer.from(sha256Hex(bearerToken), 'utf8');
    const stored = Buffer.from(r.token_hash, 'utf8');
    if (presented.length !== stored.length || !timingSafeEqual(presented, stored)) return { valid: false };
    return { valid: true, scopes: JSON.parse(r.scopes_json) as string[], principalId: r.principal_id };
  }

  revokeDevice(deviceId: string): boolean {
    const now = this.nowFn();
    return this.db.transaction(() => {
      const changed = this.db.query('UPDATE mod_paired_devices SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL').run(now, deviceId).changes > 0;
      if (changed) {
        this.db.query('DELETE FROM mod_push_subscriptions WHERE device_id = ?').run(deviceId);
      }
      return changed;
    })();
  }

  registerPushSubscription(input: { readonly deviceId: string; readonly endpoint: string }): PushSubscriptionRecord {
    const dev = this.db.query<{ id: string; revoked_at: number | null }, [string]>(
      'SELECT id, revoked_at FROM mod_paired_devices WHERE id = ?',
    ).get(input.deviceId);
    if (!dev || dev.revoked_at !== null) throw new Error(`Active paired device not found: ${input.deviceId}`);
    const existingCount = this.db.query<{ c: number }, [string]>(
      'SELECT COUNT(*) AS c FROM mod_push_subscriptions WHERE device_id = ?',
    ).get(dev.id)?.c ?? 0;
    if (existingCount >= 16) {
      throw new Error(`Push subscription limit (16) reached for device ${dev.id}`);
    }
    const endpoint = validatePushEndpoint(input.endpoint);
    const id = `push_${randomUUID().slice(0, 10)}`;
    const createdAt = this.nowFn();
    this.db.query('INSERT INTO mod_push_subscriptions (id, device_id, endpoint, created_at) VALUES (?, ?, ?, ?)')
      .run(id, dev.id, endpoint, createdAt);
    return { id, deviceId: dev.id, endpoint, createdAt };
  }

  async dispatchPush(input: { readonly deviceId: string; readonly title: string; readonly body: string }): Promise<{ readonly sent: number }> {
    const dev = this.db.query<{ revoked_at: number | null }, [string]>('SELECT revoked_at FROM mod_paired_devices WHERE id = ?').get(input.deviceId);
    if (!dev || dev.revoked_at !== null) throw new Error(`Active paired device not found: ${input.deviceId}`);
    const subs = this.db.query<{ endpoint: string }, [string]>('SELECT endpoint FROM mod_push_subscriptions WHERE device_id = ? LIMIT 16').all(input.deviceId);
    const safeTitle = redactLocalText(input.title.trim());
    const safeBody = redactLocalText(input.body);
    let sent = 0;
    for (const sub of subs) {
      const safeEndpoint = validatePushEndpoint(sub.endpoint);
      try {
        if (this.pushDispatcher) {
          const res = await this.pushDispatcher(safeEndpoint, { title: safeTitle, body: safeBody });
          if (res.delivered) sent++;
        } else {
          await assertSafePublicHttpUrlResolved(safeEndpoint);
          const resp = await fetch(safeEndpoint, {
            method: 'POST',
            redirect: 'error',
            headers: { 'content-type': 'application/json' },
            signal: AbortSignal.timeout(15_000),
            body: JSON.stringify({ title: safeTitle, body: safeBody }),
          });
          if (resp.ok) sent++;
        }
      } catch (err) {
        throw new Error(`Push dispatch failed: ${redactLocalText(err instanceof Error ? err.message : String(err))}`);
      }
    }
    return { sent };
  }
  verifyAnyDeviceToken(bearerToken: string): { readonly valid: boolean; readonly deviceId?: string | undefined; readonly scopes?: readonly string[] | undefined } {
    const trimmed = bearerToken.trim();
    if (!trimmed.startsWith('gvdev_')) return { valid: false };
    const candidate = Buffer.from(sha256Hex(trimmed), 'utf8');
    const rows = this.db.query<{ id: string; token_hash: string; scopes_json: string }, []>(
      'SELECT id, token_hash, scopes_json FROM mod_paired_devices WHERE revoked_at IS NULL',
    ).all();
    for (const row of rows) {
      const expected = Buffer.from(row.token_hash, 'utf8');
      if (candidate.length === expected.length && timingSafeEqual(candidate, expected)) {
        return { valid: true, deviceId: row.id, scopes: JSON.parse(row.scopes_json) as string[] };
      }
    }
    return { valid: false };
  }

  dispatchPushToAll(input: { readonly title: string; readonly body: string }): Promise<number> {
    const devices = this.listDevices(100).filter((d) => !d.revokedAt);
    return Promise.all(
      devices.map((d) => this.dispatchPush({ deviceId: d.id, title: input.title, body: input.body }).then((r) => r.sent).catch(() => 0)),
    ).then((counts) => counts.reduce((a, b) => a + b, 0));
  }
}

export function createRemoteAccessModule(
  db: Database,
  pushDispatcher?: PushDispatcherFn,
  onServiceReady?: (svc: RemoteAccessService | null) => void,
  onDeviceRevoked?: (deviceId: string) => void,
): GoodVibesModule {
  let service: RemoteAccessService | null = null;
  const getService = (): RemoteAccessService => {
    if (!service) service = new RemoteAccessService(db, undefined, pushDispatcher);
    return service;
  };
  return defineModule({
    manifest: {
      id: 'mod-remote-access',
      name: 'Remote Access & Pairing',
      version: '4.0.0-alpha.1',
      kind: 'tool-pack',
      description: 'One-time pairing codes, paired device/principal registry, token revocation, and HTTPS push relay dispatch',
      capabilities: [
        'remote.createPairingCode',
        'remote.redeemPairingCode',
        'remote.listDevices',
        'remote.verifyDeviceToken',
        'remote.revokeDevice',
        'remote.registerPush',
        'remote.dispatchPush',
      ],
    },
    setup(ctx) {
      onServiceReady?.(getService());
      ctx.registerRpc({
        method: 'remote.createPairingCode',
        riskClass: 'admin',
        description: 'Mint a short-lived one-time device pairing code',
        inputSchema: z.object({ scopes: z.array(z.string().min(1)).optional(), ttlMs: z.number().int().positive().optional() }).optional(),
        handler: async (p) => getService().createPairingCode(p ?? {}),
      });
      ctx.registerRpc({
        method: 'remote.redeemPairingCode',
        riskClass: 'admin',
        description: 'Redeem a one-time pairing code to register a device and mint a bearer token',
        inputSchema: z.object({ code: z.string().min(1), deviceName: z.string().trim().min(1), principalId: z.string().trim().min(1) }),
        handler: async (p) => getService().redeemPairingCode(p),
      });
      ctx.registerRpc({
        method: 'remote.listDevices',
        riskClass: 'read',
        description: 'List paired remote devices (without bearer tokens)',
        inputSchema: z.object({}).optional(),
        handler: async () => ({ devices: getService().listDevices() }),
      });
      ctx.registerRpc({
        method: 'remote.verifyDeviceToken',
        riskClass: 'read',
        description: 'Verify a paired device bearer token',
        inputSchema: z.object({ deviceId: z.string().min(1), bearerToken: z.string().min(1) }),
        handler: async (p) => getService().verifyDeviceToken(p.deviceId, p.bearerToken),
      });
      ctx.registerRpc({
        method: 'remote.revokeDevice',
        riskClass: 'admin',
        description: 'Revoke a paired device and remove its push subscriptions',
        inputSchema: z.object({ deviceId: z.string().min(1) }),
        handler: async (p) => {
          const revoked = getService().revokeDevice(p.deviceId);
          if (revoked) onDeviceRevoked?.(p.deviceId);
          return { revoked };
        },
      });
      ctx.registerRpc({
        method: 'remote.registerPush',
        riskClass: 'write',
        description: 'Register an HTTPS push notification subscription for an active paired device',
        inputSchema: z.object({ deviceId: z.string().min(1), endpoint: z.string().min(1) }),
        handler: async (p) => getService().registerPushSubscription(p),
      });
      ctx.registerRpc({
        method: 'remote.dispatchPush',
        riskClass: 'network',
        description: 'Dispatch a redacted push notification to a paired device',
        inputSchema: z.object({ deviceId: z.string().min(1), title: z.string().trim().min(1), body: z.string() }),
        handler: async (p) => getService().dispatchPush(p),
      });
    },
    dispose() {
      onServiceReady?.(null);
    },
  });
}
