import { Database } from 'bun:sqlite';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { callOtherService, RefusedThereError } from '@goodvibes/client-runtime/other-service';
import { defineModule, PermissionModeSchema, type GoodVibesModule, type PermissionMode } from '@goodvibes/contracts';
import { runSchemaMigrations, runStatements, type SchemaMigrationSpec } from '@goodvibes/kernel';
import { redactKnownValues } from '@goodvibes/redaction';

const MOD_PEER_LINKS_V1_DDL = `
  CREATE TABLE IF NOT EXISTS mod_peer_links (
    id TEXT PRIMARY KEY,
    label TEXT NOT NULL,
    url TEXT NOT NULL,
    link_origin TEXT NOT NULL,
    mode_ceiling TEXT NOT NULL,
    token_hash TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL,
    revoked_at INTEGER,
    allow_insecure_http INTEGER NOT NULL DEFAULT 0
  );
`;

const MOD_PEER_LINKS_V1_INDEXES = `
  CREATE UNIQUE INDEX IF NOT EXISTS idx_mod_peer_links_token_hash
    ON mod_peer_links(token_hash);
  CREATE INDEX IF NOT EXISTS idx_mod_peer_links_active_created
    ON mod_peer_links(enabled, revoked_at, created_at DESC);
`;

const MOD_PEER_LINKS_MIGRATIONS: readonly SchemaMigrationSpec[] = [
  {
    version: 1,
    name: 'mod_peer_links_v1_baseline',
    checksumSource: `${MOD_PEER_LINKS_V1_DDL}\n-- additive-v1:allow_insecure_http\n${MOD_PEER_LINKS_V1_INDEXES}`,
    up(db: Database): void {
      db.exec(MOD_PEER_LINKS_V1_DDL);
      const cols = db.query<{ name: string }, []>('PRAGMA table_info(mod_peer_links)').all();
      if (!cols.some((c) => c.name === 'allow_insecure_http')) {
        db.exec('ALTER TABLE mod_peer_links ADD COLUMN allow_insecure_http INTEGER NOT NULL DEFAULT 0;');
      }
      runStatements(db, MOD_PEER_LINKS_V1_INDEXES);
    },
  },
];
import {
  assertSafeServiceBaseUrl,
  mayHaveArrived,
  NoAnswerError,
  pinnedHttpRequestAnyAddress,
  readBoundedJsonStrict,
  requestsToOther,
  resolveSafeServiceDestination,
  type DnsLookupFn,
} from '@goodvibes/sandbox';

export const MAX_ACTIVE_PEER_LINKS = 256;
export const MAX_TOTAL_PEER_LINKS = 1_000;
const MAX_PEER_LABEL_LENGTH = 128;
const MAX_PEER_URL_LENGTH = 2048;
const MAX_PEER_ORIGIN_LENGTH = 256;

export interface PeerLinkRecord {
  readonly id: string;
  readonly label: string;
  readonly url: string;
  readonly linkOrigin: string;
  readonly modeCeiling: PermissionMode;
  readonly enabled: boolean;
  readonly createdAt: number;
  readonly revokedAt?: number | undefined;
  readonly allowInsecureHttp?: boolean | undefined;
}

export interface ForwardHandoffChunksOptions {
  readonly bearerToken: string;
  readonly initMethod?: string | undefined;
  readonly chunkMethod?: string | undefined;
  readonly commitMethod?: string | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly dnsLookupFn?: DnsLookupFn | undefined;
  readonly requestFn?: typeof pinnedHttpRequestAnyAddress | undefined;
  readonly allowInsecureHttp?: boolean | undefined;
  readonly timeoutMs?: number | undefined;
  /** For the last call, in which the other computer works on everything that arrived. */
  readonly commitTimeoutMs?: number | undefined;
}

/** A call the linked computer did not answer, or refused. */
export class PeerRpcError extends Error {
  override readonly name = 'PeerRpcError';
  constructor(
    message: string,
    readonly method: string,
    readonly status?: number | undefined,
    /** What the other computer said about it. */
    readonly remoteMessage?: string | undefined,
    /** How the connection failed, when that is why no answer came. */
    readonly code?: string | undefined,
  ) {
    super(message);
  }
}

export interface ForwardHandoffChunksResult {
  readonly initResponse: unknown;
  readonly chunkResponses: readonly unknown[];
  readonly commitResponse: unknown;
  readonly chunksForwarded: number;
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

function isLoopbackHost(rawHost: string): boolean {
  const bare = rawHost.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (bare === 'localhost' || bare === '::1' || bare === '0:0:0:0:0:0:0:1') return true;
  if (/^127\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/.test(bare)) {
    return true;
  }
  if (/^::ffff:127\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/.test(bare)) {
    return true;
  }
  return false;
}

function validatePeerUrl(raw: string, options?: { readonly allowInsecureHttp?: boolean | undefined }): string {
  const trimmed = raw.trim();
  if (trimmed.length > MAX_PEER_URL_LENGTH) {
    throw new Error(`An address of more than ${MAX_PEER_URL_LENGTH.toLocaleString('en-US')} characters is not possible.`);
  }
  const normalized = assertSafeServiceBaseUrl(trimmed, 'peer link URL');
  const parsed = new URL(normalized);
  if (parsed.protocol === 'http:' && !isLoopbackHost(parsed.hostname) && !options?.allowInsecureHttp) {
    throw new Error(
      `With http:// anybody on the way to ${parsed.hostname} can read along. Use https://, or say that you want it without encryption (allowInsecureHttp).`,
    );
  }
  return normalized;
}

interface PeerLinkRow {
  id: string;
  label: string;
  url: string;
  link_origin: string;
  mode_ceiling: string;
  enabled: number;
  created_at: number;
  revoked_at: number | null;
  allow_insecure_http: number;
}

function mapPeerLinkRow(r: PeerLinkRow): PeerLinkRecord {
  return {
    id: r.id,
    label: r.label,
    url: r.url,
    linkOrigin: r.link_origin,
    modeCeiling: r.mode_ceiling as PermissionMode,
    enabled: r.enabled === 1,
    createdAt: r.created_at,
    ...(r.revoked_at !== null ? { revokedAt: r.revoked_at } : {}),
    ...(r.allow_insecure_http === 1 ? { allowInsecureHttp: true } : {}),
  };
}

export class PeerLinkStore {
  constructor(private readonly db: Database) {
    runSchemaMigrations(this.db, 'mod-peer-links', MOD_PEER_LINKS_MIGRATIONS, {
      allowBaselineChecksumAdoption: true,
    });
  }

  private pruneExcessRevokedRows(): void {
    const totalRow = this.db.query<{ count: number }, []>('SELECT COUNT(*) AS count FROM mod_peer_links').get();
    const total = totalRow?.count ?? 0;
    if (total < MAX_TOTAL_PEER_LINKS) return;
    const toRemove = total - MAX_TOTAL_PEER_LINKS + 1;
    this.db.query(`
      DELETE FROM mod_peer_links
      WHERE id IN (
        SELECT id FROM mod_peer_links
        WHERE enabled = 0 OR revoked_at IS NOT NULL
        ORDER BY COALESCE(revoked_at, created_at) ASC, created_at ASC
        LIMIT ?
      )
    `).run(toRemove);
  }

  createLink(input: {
    readonly label: string;
    readonly url: string;
    readonly linkOrigin: string;
    readonly requestedCeiling: PermissionMode;
    readonly hostCeiling: PermissionMode;
    readonly allowInsecureHttp?: boolean | undefined;
  }): { readonly link: PeerLinkRecord; readonly bearerToken: string } {
    const label = input.label.trim();
    if (!label) throw new Error('Enter a name for the computer.');
    if (label.length > MAX_PEER_LABEL_LENGTH) {
      throw new Error(`The name of a linked computer has at most ${MAX_PEER_LABEL_LENGTH} characters.`);
    }
    const allowInsecureHttp = input.allowInsecureHttp === true;
    const url = validatePeerUrl(input.url, { allowInsecureHttp });
    const linkOrigin = input.linkOrigin.trim();
    if (!linkOrigin) throw new Error('linkOrigin cannot be empty');
    if (linkOrigin.length > MAX_PEER_ORIGIN_LENGTH) {
      throw new Error(`linkOrigin exceeds maximum length of ${MAX_PEER_ORIGIN_LENGTH} characters`);
    }
    const modeCeiling = intersectModeCeiling(input.hostCeiling, input.requestedCeiling);

    const activeRow = this.db.query<{ count: number }, []>(
      'SELECT COUNT(*) AS count FROM mod_peer_links WHERE enabled = 1 AND revoked_at IS NULL',
    ).get();
    if ((activeRow?.count ?? 0) >= MAX_ACTIVE_PEER_LINKS) {
      throw new Error(`${MAX_ACTIVE_PEER_LINKS} computers are linked already. Remove one of them first.`);
    }
    this.pruneExcessRevokedRows();
    const totalAfterPrune = this.db.query<{ count: number }, []>('SELECT COUNT(*) AS count FROM mod_peer_links').get()?.count ?? 0;
    if (totalAfterPrune >= MAX_TOTAL_PEER_LINKS) {
      throw new Error(`${MAX_TOTAL_PEER_LINKS.toLocaleString('en-US')} linked computers are kept already. Remove one of them first.`);
    }

    const id = `peer_${randomUUID().slice(0, 10)}`;
    const bearerToken = `gvpeer_${randomBytes(24).toString('base64url')}`;
    const tokenHash = sha256Hex(bearerToken);
    const createdAt = Date.now();
    this.db.query(`
      INSERT INTO mod_peer_links (id, label, url, link_origin, mode_ceiling, token_hash, enabled, created_at, revoked_at, allow_insecure_http)
      VALUES (?, ?, ?, ?, ?, ?, 1, ?, NULL, ?)
    `).run(id, label, url, linkOrigin, modeCeiling, tokenHash, createdAt, allowInsecureHttp ? 1 : 0);
    return {
      link: {
        id,
        label,
        url,
        linkOrigin,
        modeCeiling,
        enabled: true,
        createdAt,
        ...(allowInsecureHttp ? { allowInsecureHttp: true } : {}),
      },
      bearerToken,
    };
  }

  listLinks(
    limit = 200,
    options?: { readonly includeRevoked?: boolean | undefined },
  ): PeerLinkRecord[] {
    const clamped = Math.max(1, Math.min(500, Math.floor(Number.isFinite(limit) ? limit : 200)));
    const includeRevoked = options?.includeRevoked !== false;
    const sql = includeRevoked
      ? `SELECT id, label, url, link_origin, mode_ceiling, enabled, created_at, revoked_at, allow_insecure_http
         FROM mod_peer_links
         ORDER BY (CASE WHEN enabled = 1 AND revoked_at IS NULL THEN 0 ELSE 1 END) ASC, created_at DESC
         LIMIT ?`
      : `SELECT id, label, url, link_origin, mode_ceiling, enabled, created_at, revoked_at, allow_insecure_http
         FROM mod_peer_links
         WHERE enabled = 1 AND revoked_at IS NULL
         ORDER BY created_at DESC
         LIMIT ?`;
    return this.db.query<PeerLinkRow, [number]>(sql).all(clamped).map(mapPeerLinkRow);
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
    const presentedHashHex = sha256Hex(trimmed);
    const r = this.db.query<
      { id: string; token_hash: string; mode_ceiling: string; link_origin: string },
      [string]
    >(
      'SELECT id, token_hash, mode_ceiling, link_origin FROM mod_peer_links WHERE token_hash = ? AND enabled = 1 AND revoked_at IS NULL LIMIT 1',
    ).get(presentedHashHex);
    if (!r) return { valid: false };
    const presentedHash = Buffer.from(presentedHashHex, 'utf8');
    const storedHash = Buffer.from(r.token_hash, 'utf8');
    if (presentedHash.length !== storedHash.length || !timingSafeEqual(presentedHash, storedHash)) {
      return { valid: false };
    }
    return {
      valid: true,
      linkId: r.id,
      effectiveCeiling: intersectModeCeiling(currentHostCeiling, r.mode_ceiling as PermissionMode),
      linkOrigin: r.link_origin,
    };
  }

  getLinkById(linkId: string): PeerLinkRecord | null {
    const r = this.db.query<PeerLinkRow, [string]>(
      'SELECT id, label, url, link_origin, mode_ceiling, enabled, created_at, revoked_at, allow_insecure_http FROM mod_peer_links WHERE id = ?',
    ).get(linkId);
    if (!r) return null;
    return mapPeerLinkRow(r);
  }

  private async resolvePeerRpcTarget(input: {
    readonly linkId: string;
    readonly fetchImpl?: typeof fetch | undefined;
    readonly dnsLookupFn?: DnsLookupFn | undefined;
    readonly requestFn?: typeof pinnedHttpRequestAnyAddress | undefined;
    readonly allowInsecureHttp?: boolean | undefined;
    readonly signal?: AbortSignal | undefined;
  }): Promise<{
    readonly url: URL;
    readonly rpcUrl: URL;
    readonly addresses: readonly string[];
    readonly usePinnedTransport: boolean;
    readonly fetchImpl: typeof fetch;
    readonly requestFn: typeof pinnedHttpRequestAnyAddress;
  }> {
    const link = this.getLinkById(input.linkId);
    if (!link || !link.enabled || link.revokedAt !== undefined) {
      throw new Error('This computer is no longer linked.');
    }
    const allowInsecureHttp = link.allowInsecureHttp === true || input.allowInsecureHttp === true;
    const validatedUrl = validatePeerUrl(link.url, { allowInsecureHttp });
    const fetchImpl = input.fetchImpl ?? fetch;
    const usePinnedTransport = input.requestFn !== undefined || fetchImpl === fetch;
    const dest = await resolveSafeServiceDestination(validatedUrl, 'peer link URL', {
      ...(input.dnsLookupFn
        ? { dnsLookupFn: input.dnsLookupFn }
        : !usePinnedTransport
          ? { dnsLookupFn: async () => [], allowUnresolvedDns: true }
          : {}),
      signal: input.signal,
    });
    if (dest.url.protocol === 'http:' && !allowInsecureHttp) {
      for (const addr of dest.addresses) {
        if (!isLoopbackHost(addr)) {
          throw new Error(
            `With http:// anybody on the way to ${dest.url.hostname} can read along. Use https://, or say that you want it without encryption (allowInsecureHttp).`,
          );
        }
      }
    }
    const basePath = dest.url.pathname.replace(/\/$/, '');
    const rpcUrl = new URL(`${dest.url.origin}${basePath}/api/rpc`);
    return {
      url: dest.url,
      rpcUrl,
      addresses: dest.addresses,
      usePinnedTransport,
      fetchImpl,
      requestFn: input.requestFn ?? pinnedHttpRequestAnyAddress,
    };
  }

  private async postPeerRpc(
    target: {
      readonly rpcUrl: URL;
      readonly addresses: readonly string[];
      readonly usePinnedTransport: boolean;
      readonly fetchImpl: typeof fetch;
      readonly requestFn: typeof pinnedHttpRequestAnyAddress;
    },
    method: string,
    params: unknown,
    bearerToken: string,
    timeoutMs = 20_000,
  ): Promise<unknown> {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      authorization: `Bearer ${bearerToken}`,
    };
    const body = JSON.stringify({ method, params: params ?? {} });
    const signal = AbortSignal.timeout(timeoutMs);
    const clean = (text: string): string => redactKnownValues(text, [bearerToken]);
    try {
      const resp = target.usePinnedTransport && target.addresses.length > 0
        ? await target.requestFn(target.rpcUrl, target.addresses, {
            method: 'POST',
            headers,
            body,
            signal,
          })
        : await target.fetchImpl(target.rpcUrl.toString(), {
            method: 'POST',
            redirect: 'error',
            headers,
            signal,
            body,
          });
      if (resp.status >= 300 && resp.status < 400) {
        await resp.body?.cancel().catch(() => {});
        throw new Error(`The linked computer sends GoodVibes on to another address (HTTP ${resp.status}). Enter the address it really has.`);
      }
      if (!resp.ok) {
        const answer = await readBoundedJsonStrict(resp, 64 * 1024, 'Peer RPC response').catch(() => undefined);
        const said = answer && typeof answer === 'object' && 'message' in answer && typeof answer.message === 'string'
          ? clean(answer.message) : undefined;
        const why = said ?? (resp.status === 401 ? 'it does not know the token stored here' : `it answered HTTP ${resp.status}`);
        throw new PeerRpcError(`The linked computer refused this: ${why}`, method, resp.status, said);
      }
      return await readBoundedJsonStrict(resp, 1024 * 1024, 'Peer RPC response');
    } catch (err) {
      if (err instanceof PeerRpcError) throw err;
      const code = err instanceof Error && 'code' in err && typeof err.code === 'string' ? err.code : undefined;
      throw new PeerRpcError(clean(err instanceof Error ? err.message : String(err)), method, undefined, undefined, code);
    }
  }

  /** Forward a JSON-RPC call to an active peer daemon link over HTTP `/api/rpc`. */
  async forwardRpc(input: {
    readonly linkId: string;
    readonly method: string;
    readonly params?: unknown;
    readonly bearerToken: string;
    readonly fetchImpl?: typeof fetch | undefined;
    readonly dnsLookupFn?: DnsLookupFn | undefined;
    readonly requestFn?: typeof pinnedHttpRequestAnyAddress | undefined;
    readonly allowInsecureHttp?: boolean | undefined;
    readonly signal?: AbortSignal | undefined;
  }): Promise<unknown> {
    const { url, addresses, usePinnedTransport, fetchImpl, requestFn } = await this.resolvePeerRpcTarget(input);
    const send = requestsToOther({
      name: 'The linked computer',
      url,
      addresses,
      requestFn,
      ...(usePinnedTransport && addresses.length > 0 ? {} : { fetchImpl }),
    });
    const { method, bearerToken: token, signal } = input;
    try {
      return { ok: true, result: await callOtherService(send, { method, params: input.params ?? {}, token, signal, mayHaveArrived }) };
    } catch (err) {
      const said = redactKnownValues(err instanceof Error ? err.message : String(err), [token]);
      if (err instanceof RefusedThereError) {
        const itsWords = err.said && redactKnownValues(err.said, [token]);
        throw new PeerRpcError(`The linked computer refused this: ${said}`, method, err.status, itsWords);
      }
      throw new PeerRpcError(said, method, undefined, undefined, err instanceof NoAnswerError ? err.code : undefined);
    }
  }

  /**
   * Forward a chunked handoff sequence (`init` -> ordered `chunks` -> `commit`) to an active peer daemon
   * over the canonical DNS-pinned HTTPS transport while honoring `allowInsecureHttp` and redacting bearer tokens.
   */
  async forwardHandoffChunks(
    linkId: string,
    initPayload: unknown,
    chunks: readonly unknown[],
    commitPayload: unknown,
    opts: ForwardHandoffChunksOptions,
  ): Promise<ForwardHandoffChunksResult> {
    const bearerToken = opts.bearerToken.trim();
    if (!bearerToken) {
      throw new Error('The token of the linked computer is missing.');
    }
    const initMethod = opts.initMethod?.trim() || 'session.handoff.init';
    const chunkMethod = opts.chunkMethod?.trim() || 'session.handoff.chunk';
    const commitMethod = opts.commitMethod?.trim() || 'session.handoff.commit';
    const timeoutMs = opts.timeoutMs ?? 20_000;

    let target: Awaited<ReturnType<PeerLinkStore['resolvePeerRpcTarget']>>;
    try {
      target = await this.resolvePeerRpcTarget({
        linkId,
        fetchImpl: opts.fetchImpl,
        dnsLookupFn: opts.dnsLookupFn,
        requestFn: opts.requestFn,
        allowInsecureHttp: opts.allowInsecureHttp,
      });
    } catch (err) {
      throw new Error(redactKnownValues(err instanceof Error ? err.message : String(err), [bearerToken]));
    }

    const initResponse = await this.postPeerRpc(target, initMethod, initPayload, bearerToken, timeoutMs);
    const chunkResponses: unknown[] = [];
    for (const chunk of chunks) {
      const resp = await this.postPeerRpc(target, chunkMethod, chunk, bearerToken, timeoutMs);
      chunkResponses.push(resp);
    }
    const commitResponse = await this.postPeerRpc(target, commitMethod, commitPayload, bearerToken, opts.commitTimeoutMs ?? timeoutMs);
    return {
      initResponse,
      chunkResponses,
      commitResponse,
      chunksForwarded: chunks.length,
    };
  }

  revokeLink(linkId: string): boolean {
    return this.db.query('UPDATE mod_peer_links SET enabled = 0, revoked_at = ? WHERE id = ? AND revoked_at IS NULL')
      .run(Date.now(), linkId).changes > 0;
  }
}

export interface PeerLinksCallerPrincipal {
  readonly kind: 'owner' | 'device';
  readonly deviceId?: string | undefined;
  readonly scopes?: readonly string[] | undefined;
  readonly authSource?: 'cookie' | 'token' | 'continuation' | undefined;
  readonly credentialExpiresAt?: number | undefined;
}

export function createPeerLinksModule(
  db: Database,
  getHostCeiling: () => PermissionMode = () => 'ask',
  onStoreReady?: (store: PeerLinkStore | null) => void,
  onLinkRevoked?: (linkId: string) => void,
  getCallerPrincipal?: () => PeerLinksCallerPrincipal | undefined,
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
      version: '4.4.0',
      kind: 'tool-pack',
      description: 'Authenticated peer daemon links with linkOrigin tracking, narrowed permission ceilings, and outbound RPC forwarding',
      capabilities: ['peers.createLink', 'peers.listLinks', 'peers.verifyToken', 'peers.rpc', 'peers.revokeLink'],
    },
    setup(ctx) {
      const ns = ctx.getStorageNamespace?.();
      ns?.registerOwnedTables(['mod_peer_links']);
      onStoreReady?.(getStore());
      ctx.registerRpc({
        method: 'peers.rpc',
        riskClass: 'admin',
        description: 'Forward a JSON-RPC request to an active linked peer daemon',
        inputSchema: z.object({
          linkId: z.string().min(1).max(128),
          method: z.string().min(1).max(128),
          params: z.unknown().optional(),
          bearerToken: z.string().min(1),
          allowInsecureHttp: z.boolean().optional(),
        }),
        handler: async (p, call) => {
          const caller = getCallerPrincipal?.();
          if (caller && (caller.authSource === 'continuation' || caller.credentialExpiresAt !== undefined)) {
            throw new Error('Forbidden: short-lived or continuation credentials cannot forward peer RPCs');
          }
          return getStore().forwardRpc({ ...p, signal: call.signal });
        },
      });
      ctx.registerRpc({
        method: 'peers.createLink',
        riskClass: 'admin',
        description: 'Create a peer link with hashed bearer token and narrowed permission ceiling',
        inputSchema: z.object({
          label: z.string().trim().min(1).max(MAX_PEER_LABEL_LENGTH),
          url: z.string().min(1).max(MAX_PEER_URL_LENGTH),
          linkOrigin: z.string().trim().min(1).max(MAX_PEER_ORIGIN_LENGTH),
          requestedCeiling: PermissionModeSchema,
          hostCeiling: PermissionModeSchema.optional(),
          allowInsecureHttp: z.boolean().optional(),
        }),
        handler: async (p) => {
          const caller = getCallerPrincipal?.();
          if (caller && (caller.authSource === 'continuation' || caller.credentialExpiresAt !== undefined)) {
            throw new Error('Forbidden: short-lived or continuation credentials cannot create peer links');
          }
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
            ...(p.allowInsecureHttp !== undefined ? { allowInsecureHttp: p.allowInsecureHttp } : {}),
          });
        },
      });
      ctx.registerRpc({
        method: 'peers.listLinks',
        riskClass: 'admin',
        description: 'List peer daemon links (never returns bearer tokens or hashes)',
        inputSchema: z.object({
          limit: z.number().int().min(1).max(500).optional(),
          includeRevoked: z.boolean().optional(),
        }).optional(),
        handler: async (p) => ({
          links: getStore().listLinks(p?.limit, p?.includeRevoked !== undefined ? { includeRevoked: p.includeRevoked } : undefined),
        }),
      });
      ctx.registerRpc({
        method: 'peers.verifyToken',
        riskClass: 'admin',
        description: 'Verify a presented peer bearer token in constant time',
        inputSchema: z.object({
          linkId: z.string().min(1).max(128),
          presentedToken: z.string().min(1),
          currentHostCeiling: PermissionModeSchema.optional(),
        }),
        handler: async (p) => {
          const caller = getCallerPrincipal?.();
          if (caller && (caller.authSource === 'continuation' || caller.credentialExpiresAt !== undefined)) {
            throw new Error('Forbidden: short-lived or continuation credentials cannot verify peer link tokens');
          }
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
        inputSchema: z.object({ linkId: z.string().min(1).max(128) }),
        handler: async (p) => {
          const caller = getCallerPrincipal?.();
          if (caller && (caller.authSource === 'continuation' || caller.credentialExpiresAt !== undefined)) {
            throw new Error('Forbidden: short-lived or continuation credentials cannot revoke peer links');
          }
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
