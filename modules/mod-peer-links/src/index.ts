import { Database } from 'bun:sqlite';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { defineModule, PermissionModeSchema, type GoodVibesModule, type PermissionMode } from '@goodvibes/contracts';
import { redactLocalText } from '@goodvibes/redaction';
import { assertSafeServiceBaseUrl, assertSafeServiceBaseUrlResolved, readBoundedJsonStrict } from '@goodvibes/sandbox';

export interface PeerLinkRecord {
  readonly id: string;
  readonly label: string;
  readonly url: string;
  readonly linkOrigin: string;
  readonly modeCeiling: PermissionMode;
  readonly enabled: boolean;
  readonly createdAt: number;
  readonly revokedAt?: number | undefined;
}

const MODE_RANK: Record<PermissionMode, number> = {
  plan: 0,
  ask: 1,
  'jev-decides': 2,
  'just-vibes': 3,
  yolo: 4,
};

/**
 * Security invariant: a peer link can ONLY narrow permissions, NEVER elevate above
 * the host's configured ceiling.
 */
export function intersectModeCeiling(hostCeiling: PermissionMode, requestedCeiling: PermissionMode): PermissionMode {
  return MODE_RANK[requestedCeiling] <= MODE_RANK[hostCeiling] ? requestedCeiling : hostCeiling;
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function validatePeerUrl(raw: string): string {
  return assertSafeServiceBaseUrl(raw, 'peer link URL');
}

export class PeerLinkStore {
  constructor(private readonly db: Database) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS mod_peer_links (
        id TEXT PRIMARY KEY,
        label TEXT NOT NULL,
        url TEXT NOT NULL,
        link_origin TEXT NOT NULL,
        mode_ceiling TEXT NOT NULL,
        token_hash TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL,
        revoked_at INTEGER
      );
    `);
  }

  createLink(input: {
    readonly label: string;
    readonly url: string;
    readonly linkOrigin: string;
    readonly requestedCeiling: PermissionMode;
    readonly hostCeiling: PermissionMode;
  }): { readonly link: PeerLinkRecord; readonly bearerToken: string } {
    const id = `peer_${randomUUID().slice(0, 10)}`;
    const label = redactLocalText(input.label.trim());
    if (!label) throw new Error('Peer link label cannot be empty');
    const url = validatePeerUrl(input.url);
    const linkOrigin = redactLocalText(input.linkOrigin.trim());
    if (!linkOrigin) throw new Error('linkOrigin cannot be empty');
    const modeCeiling = intersectModeCeiling(input.hostCeiling, input.requestedCeiling);
    const bearerToken = `gvpeer_${randomBytes(24).toString('base64url')}`;
    const tokenHash = sha256Hex(bearerToken);
    const createdAt = Date.now();
    this.db.query(`
      INSERT INTO mod_peer_links (id, label, url, link_origin, mode_ceiling, token_hash, enabled, created_at, revoked_at)
      VALUES (?, ?, ?, ?, ?, ?, 1, ?, NULL)
    `).run(id, label, url, linkOrigin, modeCeiling, tokenHash, createdAt);
    return {
      link: { id, label, url, linkOrigin, modeCeiling, enabled: true, createdAt },
      bearerToken,
    };
  }

  listLinks(limit = 200): PeerLinkRecord[] {
    const clamped = Math.max(1, Math.min(500, Math.floor(Number.isFinite(limit) ? limit : 200)));
    return this.db.query<
      {
        id: string;
        label: string;
        url: string;
        link_origin: string;
        mode_ceiling: string;
        enabled: number;
        created_at: number;
        revoked_at: number | null;
      },
      [number]
    >('SELECT id, label, url, link_origin, mode_ceiling, enabled, created_at, revoked_at FROM mod_peer_links ORDER BY created_at DESC LIMIT ?').all(clamped).map((r) => ({
      id: r.id,
      label: r.label,
      url: r.url,
      linkOrigin: r.link_origin,
      modeCeiling: r.mode_ceiling as PermissionMode,
      enabled: r.enabled === 1,
      createdAt: r.created_at,
      ...(r.revoked_at !== null ? { revokedAt: r.revoked_at } : {}),
    }));
  }

  verifyToken(
    linkId: string,
    presentedToken: string,
    currentHostCeiling: PermissionMode,
  ): { readonly valid: boolean; readonly effectiveCeiling?: PermissionMode; readonly linkOrigin?: string } {
    const r = this.db.query<
      { token_hash: string; enabled: number; revoked_at: number | null; mode_ceiling: string; link_origin: string },
      [string]
    >('SELECT token_hash, enabled, revoked_at, mode_ceiling, link_origin FROM mod_peer_links WHERE id = ?').get(linkId);
    if (!r || r.enabled !== 1 || r.revoked_at !== null) return { valid: false };
    const presentedHash = Buffer.from(sha256Hex(presentedToken), 'utf8');
    const storedHash = Buffer.from(r.token_hash, 'utf8');
    if (presentedHash.length !== storedHash.length || !timingSafeEqual(presentedHash, storedHash)) {
      return { valid: false };
    }
    const effectiveCeiling = intersectModeCeiling(currentHostCeiling, r.mode_ceiling as PermissionMode);
    return { valid: true, effectiveCeiling, linkOrigin: r.link_origin };
  }

  verifyAnyToken(
    presentedToken: string,
    currentHostCeiling: PermissionMode,
  ): { readonly valid: boolean; readonly linkId?: string | undefined; readonly effectiveCeiling?: PermissionMode | undefined; readonly linkOrigin?: string | undefined } {
    const trimmed = presentedToken.trim();
    if (!trimmed.startsWith('gvpeer_')) return { valid: false };
    const presentedHash = Buffer.from(sha256Hex(trimmed), 'utf8');
    const rows = this.db.query<
      { id: string; token_hash: string; mode_ceiling: string; link_origin: string },
      []
    >('SELECT id, token_hash, mode_ceiling, link_origin FROM mod_peer_links WHERE enabled = 1 AND revoked_at IS NULL').all();
    for (const r of rows) {
      const storedHash = Buffer.from(r.token_hash, 'utf8');
      if (presentedHash.length === storedHash.length && timingSafeEqual(presentedHash, storedHash)) {
        return {
          valid: true,
          linkId: r.id,
          effectiveCeiling: intersectModeCeiling(currentHostCeiling, r.mode_ceiling as PermissionMode),
          linkOrigin: r.link_origin,
        };
      }
    }
    return { valid: false };
  }

  /** Forward a JSON-RPC call to an active peer daemon link over HTTP `/api/rpc`. */
  async forwardRpc(input: {
    readonly linkId: string;
    readonly method: string;
    readonly params?: unknown;
    readonly bearerToken: string;
    readonly fetchImpl?: typeof fetch | undefined;
  }): Promise<unknown> {
    const link = this.listLinks(500).find((l) => l.id === input.linkId);
    if (!link || !link.enabled || link.revokedAt !== undefined) {
      throw new Error(`Active peer link not found: ${input.linkId}`);
    }
    const fetchImpl = input.fetchImpl ?? fetch;
    const base = await assertSafeServiceBaseUrlResolved(link.url, 'peer link URL', {
      ...(fetchImpl !== fetch ? { dnsLookupFn: async () => [] } : {}),
    });
    const resp = await fetchImpl(`${base}/api/rpc`, {
      method: 'POST',
      redirect: 'error',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${input.bearerToken}`,
      },
      signal: AbortSignal.timeout(20_000),
      body: JSON.stringify({ method: input.method, params: input.params ?? {} }),
    });
    if (!resp.ok) throw new Error(`Peer RPC "${input.method}" failed: HTTP ${resp.status}`);
    return readBoundedJsonStrict(resp, 1024 * 1024, 'Peer RPC response');
  }

  revokeLink(linkId: string): boolean {
    return this.db.query('UPDATE mod_peer_links SET enabled = 0, revoked_at = ? WHERE id = ? AND revoked_at IS NULL')
      .run(Date.now(), linkId).changes > 0;
  }
}

export function createPeerLinksModule(
  db: Database,
  getHostCeiling: () => PermissionMode = () => 'ask',
  onStoreReady?: (store: PeerLinkStore | null) => void,
  onLinkRevoked?: (linkId: string) => void,
): GoodVibesModule {
  let store: PeerLinkStore | null = null;
  const getStore = (): PeerLinkStore => {
    if (!store) store = new PeerLinkStore(db);
    return store;
  };
  return defineModule({
    manifest: {
      id: 'mod-peer-links',
      name: 'Peer Daemon Links',
      version: '4.0.0-alpha.1',
      kind: 'tool-pack',
      description: 'Authenticated peer daemon links with linkOrigin tracking, narrowed permission ceilings, and outbound RPC forwarding',
      capabilities: ['peers.createLink', 'peers.listLinks', 'peers.verifyToken', 'peers.rpc', 'peers.revokeLink'],
    },
    setup(ctx) {
      onStoreReady?.(getStore());
      ctx.registerRpc({
        method: 'peers.rpc',
        riskClass: 'network',
        description: 'Forward a JSON-RPC request to an active linked peer daemon',
        inputSchema: z.object({
          linkId: z.string().min(1),
          method: z.string().min(1),
          params: z.unknown().optional(),
          bearerToken: z.string().min(1),
        }),
        handler: async (p) => getStore().forwardRpc(p),
      });
      ctx.registerRpc({
        method: 'peers.createLink',
        riskClass: 'admin',
        description: 'Create a peer link with hashed bearer token and narrowed permission ceiling',
        inputSchema: z.object({
          label: z.string().trim().min(1),
          url: z.string().min(1),
          linkOrigin: z.string().trim().min(1),
          requestedCeiling: PermissionModeSchema,
          hostCeiling: PermissionModeSchema.optional(),
        }),
        handler: async (p) => {
          const liveHostCeiling = getHostCeiling();
          const effectiveHostCeiling = p.hostCeiling
            ? intersectModeCeiling(liveHostCeiling, p.hostCeiling)
            : liveHostCeiling;
          return getStore().createLink({
            label: p.label,
            url: p.url,
            linkOrigin: p.linkOrigin,
            requestedCeiling: p.requestedCeiling,
            hostCeiling: effectiveHostCeiling,
          });
        },
      });
      ctx.registerRpc({
        method: 'peers.listLinks',
        riskClass: 'read',
        description: 'List peer daemon links (never returns bearer tokens or hashes)',
        inputSchema: z.object({}).optional(),
        handler: async () => ({ links: getStore().listLinks() }),
      });
      ctx.registerRpc({
        method: 'peers.verifyToken',
        riskClass: 'read',
        description: 'Verify a presented peer bearer token in constant time',
        inputSchema: z.object({
          linkId: z.string().min(1),
          presentedToken: z.string().min(1),
          currentHostCeiling: PermissionModeSchema.optional(),
        }),
        handler: async (p) => {
          const liveHostCeiling = getHostCeiling();
          const effectiveHostCeiling = p.currentHostCeiling
            ? intersectModeCeiling(liveHostCeiling, p.currentHostCeiling)
            : liveHostCeiling;
          return getStore().verifyToken(p.linkId, p.presentedToken, effectiveHostCeiling);
        },
      });
      ctx.registerRpc({
        method: 'peers.revokeLink',
        riskClass: 'admin',
        description: 'Revoke a peer daemon link',
        inputSchema: z.object({ linkId: z.string().min(1) }),
        handler: async (p) => {
          const revoked = getStore().revokeLink(p.linkId);
          if (revoked) onLinkRevoked?.(p.linkId);
          return { revoked };
        },
      });
    },
    dispose() {
      onStoreReady?.(null);
      store = null;
    },
  });
}
