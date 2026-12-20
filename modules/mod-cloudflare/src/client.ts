import { redactLocalText, redactValue } from '@goodvibes/redaction';
import {
  assertSafePublicHttpsUrl,
  assertSafeServiceBaseUrl,
  assertSafeServiceBaseUrlResolved,
  isCloudMetadataHost,
  pinnedHttpRequestAnyAddress,
  readBoundedTextStrict,
  resolveSafePublicDestination,
  type DnsLookupFn,
} from '@goodvibes/sandbox';
import {
  CLOUDFLARE_API_BASE_PATH,
  CLOUDFLARE_API_BASE_URL,
  CLOUDFLARE_API_HOST,
  MAX_CLOUDFLARE_RESPONSE_BYTES,
  MAX_DISCOVERY_ITEMS,
} from './constants.ts';
import {
  assertCloudflareSlug,
  assertValidDnsRecordName,
  assertValidHostname,
  assertValidTunnelIngressHostname,
  assertValidWorkerName,
  cleanString,
} from './hostnames.ts';
import {
  CloudflareControlPlaneError,
  type CloudflareAccessAppInput,
  type CloudflareAccessAppRecord,
  type CloudflareAccessPolicyInput,
  type CloudflareAccessPolicyRecord,
  type CloudflareAccessServiceTokenRecord,
  type CloudflareAccountRecord,
  type CloudflareClientOptions,
  type CloudflareDnsRecord,
  type CloudflareFetchLike,
  type CloudflareKvNamespaceRecord,
  type CloudflarePermissionGroupRecord,
  type CloudflareQueueRecord,
  type CloudflareR2BucketRecord,
  type CloudflareSecretsStoreRecord,
  type CloudflareTokenPolicyParam,
  type CloudflareTunnelConfig,
  type CloudflareTunnelIngressRule,
  type CloudflareTunnelRecord,
  type CloudflareWorkerRecord,
  type CloudflareZoneRecord,
} from './types.ts';

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_PAGINATED_MAX_ITEMS = MAX_DISCOVERY_ITEMS + 1;
const PERMISSION_GROUPS_MAX_ITEMS = 2_000;
const HTTP_STATUS_SERVICE_RE = /^http_status:[1-5]\d\d$/;
const ALLOWED_NON_HTTP_INGRESS_PROTOCOLS: ReadonlySet<string> = new Set(['tcp:', 'ssh:', 'rdp:', 'ws:', 'wss:']);
const ACCESS_POLICY_PRESERVED_KEYS: ReadonlySet<string> = new Set([
  'include',
  'exclude',
  'require',
  'service_token',
  'any_valid_service_token',
  'token_id',
]);

function redactAccessPolicyResult<T>(value: T, secrets: readonly string[]): T {
  const walk = (node: unknown): unknown => {
    if (typeof node === 'string') {
      return redactLocalText(node, secrets);
    }
    if (Array.isArray(node)) {
      return node.map((item) => walk(item));
    }
    if (node && typeof node === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
        if (ACCESS_POLICY_PRESERVED_KEYS.has(k)) {
          out[k] = walk(v);
        } else {
          const redacted = redactValue({ [k]: v }, 'local', { secretValues: secrets }) as Record<string, unknown>;
          out[k] = redacted[k];
        }
      }
      return out;
    }
    return node;
  };
  return walk(value) as T;
}

/**
 * Strictly validate a Cloudflare Tunnel ingress `rule.service` target:
 * - Allows Cloudflare built-ins: `http_status:<100-599>`, `hello_world`, `bastion`
 * - Validates `http:` / `https:` via `@goodvibes/sandbox`'s `assertSafeServiceBaseUrl`
 *   (blocks cloud metadata IMDS, embedded credentials, query/fragment)
 * - Validates `tcp:` / `ssh:` / `rdp:` / `ws:` / `wss:` URLs, blocking embedded credentials
 *   and cloud metadata hosts via `@goodvibes/sandbox`'s `isCloudMetadataHost`
 * - Rejects all other schemes (e.g. `file:`, `unix:`, `ftp:`, etc.)
 */
export function validateTunnelIngressService(rawService: string): string {
  const service = cleanString(rawService);
  if (!service) {
    throw new CloudflareControlPlaneError(
      'Tunnel ingress rule must specify a service target',
      'CLOUDFLARE_INVALID_INGRESS',
      400,
    );
  }
  if (/[\x00-\x1f\x7f]/.test(service)) {
    throw new CloudflareControlPlaneError(
      'Control characters are not allowed in ingress.service',
      'CLOUDFLARE_INVALID_INGRESS',
      400,
    );
  }
  if (HTTP_STATUS_SERVICE_RE.test(service) || service === 'hello_world' || service === 'bastion') {
    return service;
  }

  let parsed: URL;
  try {
    parsed = new URL(service);
  } catch {
    throw new CloudflareControlPlaneError(
      `Invalid tunnel ingress service target "${redactLocalText(service)}"`,
      'CLOUDFLARE_INVALID_INGRESS',
      400,
    );
  }

  if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
    try {
      return assertSafeServiceBaseUrl(service, 'ingress.service');
    } catch (err) {
      throw new CloudflareControlPlaneError(
        redactLocalText(err instanceof Error ? err.message : String(err)),
        'CLOUDFLARE_INVALID_INGRESS',
        400,
      );
    }
  }

  if (ALLOWED_NON_HTTP_INGRESS_PROTOCOLS.has(parsed.protocol)) {
    if (/[\\?#\s]/.test(service)) {
      throw new CloudflareControlPlaneError(
        'Backslashes, query parameters, fragments, and whitespace are not allowed in non-HTTP ingress.service',
        'CLOUDFLARE_INVALID_INGRESS',
        400,
      );
    }
    if (parsed.username || parsed.password) {
      throw new CloudflareControlPlaneError(
        'Embedded credentials are not allowed in ingress.service',
        'CLOUDFLARE_INVALID_INGRESS',
        400,
      );
    }
    if (parsed.search !== '' || parsed.hash !== '') {
      throw new CloudflareControlPlaneError(
        'Query parameters and fragments are not allowed in ingress.service',
        'CLOUDFLARE_INVALID_INGRESS',
        400,
      );
    }
    if (!parsed.hostname) {
      throw new CloudflareControlPlaneError(
        `Tunnel ingress service "${redactLocalText(service)}" must specify a host`,
        'CLOUDFLARE_INVALID_INGRESS',
        400,
      );
    }
    if (parsed.hostname.includes('%')) {
      throw new CloudflareControlPlaneError(
        `Percent-encoded characters are not allowed in ingress.service host: ${redactLocalText(parsed.hostname)}`,
        'CLOUDFLARE_INVALID_INGRESS',
        400,
      );
    }
    if (isCloudMetadataHost(parsed.hostname)) {
      throw new CloudflareControlPlaneError(
        `Blocked cloud metadata host in ingress.service: ${redactLocalText(parsed.hostname)}`,
        'CLOUDFLARE_INVALID_INGRESS',
        400,
      );
    }
    try {
      assertSafeServiceBaseUrl(`http://${parsed.host}`, 'ingress.service');
    } catch (err) {
      throw new CloudflareControlPlaneError(
        redactLocalText(err instanceof Error ? err.message : String(err)),
        'CLOUDFLARE_INVALID_INGRESS',
        400,
      );
    }
    const normalizedPath = parsed.pathname === '/' ? '' : parsed.pathname;
    return `${parsed.protocol}//${parsed.host}${normalizedPath}`;
  }

  throw new CloudflareControlPlaneError(
    `Unsupported tunnel ingress service scheme "${redactLocalText(parsed.protocol)}"`,
    'CLOUDFLARE_INVALID_INGRESS',
    400,
  );
}

/**
 * Validate a Cloudflare Tunnel ingress `rule.service` target BOTH syntactically and against
 * DNS-resolved cloud metadata (IMDS) IP addresses for all network URL schemes
 * (`http:`, `https:`, `tcp:`, `ssh:`, `rdp:`, `ws:`, `wss:`).
 */
export async function validateTunnelIngressServiceResolved(
  rawService: string,
  options?: {
    readonly dnsLookupFn?: DnsLookupFn | undefined;
    readonly extraSecrets?: readonly string[] | undefined;
  },
): Promise<string> {
  const extraSecrets = options?.extraSecrets ?? [];
  let normalized: string;
  try {
    normalized = validateTunnelIngressService(rawService);
  } catch (err) {
    const safeMsg = redactLocalText(err instanceof Error ? err.message : String(err), extraSecrets);
    if (err instanceof CloudflareControlPlaneError) {
      throw new CloudflareControlPlaneError(safeMsg, err.code, err.status);
    }
    throw new CloudflareControlPlaneError(safeMsg, 'CLOUDFLARE_INVALID_INGRESS', 400);
  }

  if (HTTP_STATUS_SERVICE_RE.test(normalized) || normalized === 'hello_world' || normalized === 'bastion') {
    return normalized;
  }

  const parsed = new URL(normalized);
  const lookupOpts = options?.dnsLookupFn ? { dnsLookupFn: options.dnsLookupFn } : undefined;
  try {
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return await assertSafeServiceBaseUrlResolved(normalized, 'ingress.service', lookupOpts);
    }
    if (ALLOWED_NON_HTTP_INGRESS_PROTOCOLS.has(parsed.protocol)) {
      await assertSafeServiceBaseUrlResolved(`http://${parsed.host}`, 'ingress.service', lookupOpts);
      return normalized;
    }
    return normalized;
  } catch (err) {
    const safeMsg = redactLocalText(err instanceof Error ? err.message : String(err), extraSecrets);
    throw new CloudflareControlPlaneError(safeMsg, 'CLOUDFLARE_INVALID_INGRESS', 400);
  }
}

/**
 * Strictly validate and pin the Cloudflare API v4 base URL:
 * 1. Rejects cloud metadata / embedded creds / query / fragment via `assertSafeServiceBaseUrl`
 * 2. Requires public HTTPS via `assertSafePublicHttpsUrl`
 * 3. Pins hostname strictly to `api.cloudflare.com` and path prefix to `/client/v4`
 */
export function validatePinnedCloudflareApiBaseUrl(raw?: string): string {
  const candidate = cleanString(raw) || CLOUDFLARE_API_BASE_URL;
  const normalized = assertSafeServiceBaseUrl(candidate, 'Cloudflare API base');
  const parsed = assertSafePublicHttpsUrl(normalized);
  if (parsed.hostname.toLowerCase() !== CLOUDFLARE_API_HOST) {
    throw new CloudflareControlPlaneError(
      `Cloudflare API base URL must target https://${CLOUDFLARE_API_HOST} (got ${parsed.hostname})`,
      'CLOUDFLARE_ENDPOINT_NOT_PINNED',
      400,
    );
  }
  if (parsed.port !== '') {
    throw new CloudflareControlPlaneError(
      `Cloudflare API base URL must use default HTTPS port 443 (got port ${parsed.port})`,
      'CLOUDFLARE_ENDPOINT_NOT_PINNED',
      400,
    );
  }
  if (parsed.pathname !== CLOUDFLARE_API_BASE_PATH && parsed.pathname !== `${CLOUDFLARE_API_BASE_PATH}/`) {
    throw new CloudflareControlPlaneError(
      `Cloudflare API base URL path must start with ${CLOUDFLARE_API_BASE_PATH} and match ${CLOUDFLARE_API_BASE_PATH} exactly`,
      'CLOUDFLARE_ENDPOINT_NOT_PINNED',
      400,
    );
  }
  return `${parsed.origin}${parsed.pathname.replace(/\/$/, '')}`;
}

interface CloudflareEnvelope {
  readonly success?: boolean;
  readonly result?: unknown;
  readonly errors?: ReadonlyArray<{ readonly code?: number; readonly message?: string }>;
  readonly result_info?: {
    readonly page?: number;
    readonly per_page?: number;
    readonly total_pages?: number;
    readonly count?: number;
    readonly total_count?: number;
    readonly cursor?: string;
  };
}

export interface CloudflareCreatedUserTokenPolicy {
  readonly effect?: string | undefined;
  readonly resources?: Readonly<Record<string, unknown>> | undefined;
  readonly permission_groups?: readonly { readonly id?: string }[] | undefined;
}

export interface CloudflareCreatedUserToken {
  readonly id: string;
  readonly name: string;
  readonly status?: string | undefined;
  readonly value?: string | undefined;
  readonly policies?: readonly CloudflareCreatedUserTokenPolicy[] | undefined;
}

export class CloudflareApiClient {
  private readonly baseUrl: string;
  private readonly fetchImpl: CloudflareFetchLike;
  private readonly dnsLookupFn: DnsLookupFn | undefined;
  private readonly timeoutMs: number;
  private readonly getExtraSecrets: (() => readonly string[]) | undefined;

  constructor(
    private readonly token: string,
    options?: CloudflareClientOptions,
  ) {
    const cleanedToken = cleanString(token);
    if (!cleanedToken) {
      throw new CloudflareControlPlaneError('CLOUDFLARE_API_TOKEN is not configured', 'CLOUDFLARE_TOKEN_MISSING', 400);
    }
    this.token = cleanedToken;
    this.baseUrl = validatePinnedCloudflareApiBaseUrl(options?.baseUrl);
    this.fetchImpl = options?.fetchImpl ?? fetch;
    this.dnsLookupFn = options?.dnsLookupFn;
    this.timeoutMs =
      options?.timeoutMs !== undefined && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
        ? Math.max(100, Math.floor(options.timeoutMs))
        : DEFAULT_TIMEOUT_MS;
    this.getExtraSecrets = options?.getExtraSecrets;
  }

  private secretList(extra: readonly string[] = []): readonly string[] {
    const out = new Set<string>([this.token]);
    for (const item of extra) {
      if (item && item.length >= 4) out.add(item);
    }
    if (this.getExtraSecrets) {
      for (const item of this.getExtraSecrets()) {
        if (item && item.length >= 4) out.add(item);
      }
    }
    return [...out];
  }

  async requestRaw<T>(
    path: string,
    init?: {
      readonly method?: string | undefined;
      readonly body?: unknown;
      readonly query?: Readonly<Record<string, string | number | boolean | undefined>> | undefined;
      readonly preserveSecretsInResult?: boolean | undefined;
    },
  ): Promise<{ readonly result: T; readonly resultInfo?: CloudflareEnvelope['result_info'] | undefined }> {
    if (!path.startsWith('/')) {
      throw new CloudflareControlPlaneError(
        'Cloudflare API request path must start with /',
        'CLOUDFLARE_ENDPOINT_NOT_PINNED',
        400,
      );
    }
    const fullUrl = new URL(`${this.baseUrl}${path}`);
    if (init?.query) {
      for (const [k, v] of Object.entries(init.query)) {
        if (v !== undefined && String(v).length > 0) {
          fullUrl.searchParams.set(k, String(v));
        }
      }
    }
    // Re-verify the full URL stays strictly pinned to api.cloudflare.com HTTPS default port under /client/v4/
    const verifiedUrl = assertSafePublicHttpsUrl(fullUrl.toString());
    if (
      verifiedUrl.hostname.toLowerCase() !== CLOUDFLARE_API_HOST
      || verifiedUrl.port !== ''
      || !verifiedUrl.pathname.startsWith(`${CLOUDFLARE_API_BASE_PATH}/`)
    ) {
      throw new CloudflareControlPlaneError('Cloudflare API request escaped pinned endpoint', 'CLOUDFLARE_ENDPOINT_NOT_PINNED', 400);
    }

    const secrets = this.secretList();
    const headers: Record<string, string> = {
      authorization: `Bearer ${this.token}`,
      'content-type': 'application/json',
      accept: 'application/json',
    };
    const method = init?.method ?? 'GET';
    const serializedBody = init?.body !== undefined ? JSON.stringify(init.body) : undefined;
    const signal = AbortSignal.timeout(this.timeoutMs);

    let resp: Response | undefined;
    try {
      const usePinnedRealSocket = this.fetchImpl === fetch;
      if (usePinnedRealSocket || this.dnsLookupFn) {
        const dest = await resolveSafePublicDestination(verifiedUrl.toString(), this.dnsLookupFn, { requireHttps: true });
        if (usePinnedRealSocket) {
          resp = await pinnedHttpRequestAnyAddress(dest.url, dest.addresses, {
            method,
            headers,
            ...(serializedBody !== undefined ? { body: serializedBody } : {}),
            signal,
          });
        } else {
          resp = await this.fetchImpl(dest.url.toString(), {
            method,
            redirect: 'manual',
            headers,
            signal,
            ...(serializedBody !== undefined ? { body: serializedBody } : {}),
          });
        }
      } else {
        resp = await this.fetchImpl(verifiedUrl.toString(), {
          method,
          redirect: 'manual',
          headers,
          signal,
          ...(serializedBody !== undefined ? { body: serializedBody } : {}),
        });
      }

      if (resp.status >= 300 && resp.status < 400) {
        await resp.body?.cancel().catch(() => {});
        throw new CloudflareControlPlaneError(
          `Cloudflare API refused unexpected HTTP ${resp.status} redirect`,
          'CLOUDFLARE_REDIRECT_BLOCKED',
          502,
        );
      }

      const rawText = await readBoundedTextStrict(resp, MAX_CLOUDFLARE_RESPONSE_BYTES, 'Cloudflare response');
      let parsed: unknown = {};
      if (rawText.trim()) {
        try {
          parsed = JSON.parse(rawText);
        } catch {
          if (!resp.ok) {
            throw new CloudflareControlPlaneError(`Cloudflare API error: HTTP ${resp.status}`, 'CLOUDFLARE_API_ERROR', resp.status);
          }
          throw new CloudflareControlPlaneError('Cloudflare API returned malformed JSON', 'CLOUDFLARE_MALFORMED_RESPONSE', 502);
        }
      }

      const envelope = (parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}) as CloudflareEnvelope;
      if (!resp.ok || envelope.success === false) {
        const msg = Array.isArray(envelope.errors)
          ? envelope.errors
              .map((e) => (e && typeof e === 'object' && typeof e.message === 'string' ? e.message : ''))
              .filter(Boolean)
              .join('; ') || `HTTP ${resp.status}`
          : `HTTP ${resp.status}`;
        const errorStatus = !resp.ok && resp.status >= 400 ? resp.status : 502;
        throw new CloudflareControlPlaneError(`Cloudflare API error: ${msg}`, 'CLOUDFLARE_API_ERROR', errorStatus);
      }

      const rawResult = envelope.result ?? {};
      const finalResult = init?.preserveSecretsInResult
        ? (rawResult as T)
        : (redactValue(rawResult, 'local', { secretValues: secrets }) as T);
      return {
        result: finalResult,
        ...(envelope.result_info ? { resultInfo: envelope.result_info } : {}),
      };
    } catch (err) {
      if (resp) {
        await resp.body?.cancel().catch(() => {});
      }
      const safeMsg = redactLocalText(err instanceof Error ? err.message : String(err), secrets);
      if (err instanceof CloudflareControlPlaneError) {
        throw new CloudflareControlPlaneError(safeMsg, err.code, err.status);
      }
      throw new CloudflareControlPlaneError(safeMsg, 'CLOUDFLARE_REQUEST_FAILED', 502);
    }
  }

  async request<T>(
    path: string,
    init?: {
      readonly method?: string | undefined;
      readonly body?: unknown;
      readonly query?: Readonly<Record<string, string | number | boolean | undefined>> | undefined;
      readonly preserveSecretsInResult?: boolean | undefined;
    },
  ): Promise<T> {
    const { result } = await this.requestRaw<T>(path, init);
    return result;
  }

  /**
   * Bounded page-based Cloudflare API v4 list paginator:
   * loops `page = 1..total_pages` (or stops on short/empty pages / absent `result_info`)
   * up to `maxItems` (default `MAX_DISCOVERY_ITEMS + 1` so discovery truncation detection is exact).
   */
  async requestPaginated<T>(
    path: string,
    init?: {
      readonly query?: Readonly<Record<string, string | number | boolean | undefined>> | undefined;
      readonly preserveSecretsInResult?: boolean | undefined;
    },
    options?: {
      readonly maxItems?: number | undefined;
      readonly perPage?: number | undefined;
    },
  ): Promise<T[]> {
    const maxItems =
      options?.maxItems !== undefined && Number.isFinite(options.maxItems) && options.maxItems >= 1
        ? Math.floor(options.maxItems)
        : DEFAULT_PAGINATED_MAX_ITEMS;
    const perPage =
      options?.perPage !== undefined && Number.isFinite(options.perPage) && options.perPage >= 1
        ? Math.min(Math.floor(options.perPage), 100)
        : 100;
    const collected: T[] = [];
    let page = 1;

    while (collected.length < maxItems && page <= maxItems) {
      const { result, resultInfo } = await this.requestRaw<T[]>(path, {
        method: 'GET',
        query: {
          ...init?.query,
          page,
          per_page: perPage,
        },
        preserveSecretsInResult: init?.preserveSecretsInResult,
      });
      const rows = Array.isArray(result) ? result : [];
      if (rows.length === 0) break;

      const remaining = maxItems - collected.length;
      if (rows.length >= remaining) {
        collected.push(...rows.slice(0, remaining));
        break;
      }
      collected.push(...rows);

      const totalPages = typeof resultInfo?.total_pages === 'number' && Number.isFinite(resultInfo.total_pages)
        ? resultInfo.total_pages
        : undefined;
      if (totalPages !== undefined) {
        if (page >= totalPages) break;
        page += 1;
        continue;
      }

      if (!resultInfo) break;
      const effectivePerPage = typeof resultInfo.per_page === 'number' && Number.isFinite(resultInfo.per_page) && resultInfo.per_page > 0
        ? resultInfo.per_page
        : perPage;
      if (rows.length < effectivePerPage) break;
      page += 1;
    }

    return collected;
  }

  // -------------------------------------------------------------------------
  // Token Verification & Operational Token Lifecycle
  // -------------------------------------------------------------------------

  async verifyToken(): Promise<{ readonly id: string; readonly status: string; readonly expiresOn?: string | undefined }> {
    const r = await this.request<{ id?: string; status?: string; expires_on?: string }>('/user/tokens/verify');
    return {
      id: String(r.id ?? ''),
      status: String(r.status ?? 'unknown'),
      ...(typeof r.expires_on === 'string' ? { expiresOn: r.expires_on } : {}),
    };
  }

  async listPermissionGroups(): Promise<CloudflarePermissionGroupRecord[]> {
    const rows = await this.requestPaginated<{ id?: string; name?: string; scopes?: string[] }>(
      '/user/tokens/permission_groups',
      undefined,
      { maxItems: PERMISSION_GROUPS_MAX_ITEMS, perPage: 100 },
    );
    return rows.map((g) => ({
      id: String(g.id ?? ''),
      name: String(g.name ?? ''),
      ...(Array.isArray(g.scopes) ? { scopes: g.scopes.map(String) } : {}),
    }));
  }

  async createUserToken(input: {
    readonly name: string;
    readonly policies: readonly CloudflareTokenPolicyParam[];
    readonly expiresOn?: string | undefined;
  }): Promise<CloudflareCreatedUserToken> {
    const name = cleanString(input.name);
    if (!name || name.length > 120) {
      throw new CloudflareControlPlaneError('Invalid Cloudflare API token name', 'CLOUDFLARE_INVALID_TOKEN_NAME', 400);
    }
    const r = await this.request<{
      id?: string;
      name?: string;
      status?: string;
      value?: string;
      policies?: CloudflareCreatedUserTokenPolicy[];
    }>('/user/tokens', {
      method: 'POST',
      preserveSecretsInResult: true,
      body: {
        name,
        policies: input.policies,
        ...(input.expiresOn ? { expires_on: input.expiresOn } : {}),
      },
    });
    return {
      id: String(r.id ?? ''),
      name: String(r.name ?? name),
      ...(typeof r.status === 'string' ? { status: r.status } : {}),
      ...(typeof r.value === 'string' ? { value: r.value } : {}),
      ...(Array.isArray(r.policies) ? { policies: r.policies } : {}),
    };
  }

  async revokeUserToken(tokenId: string): Promise<void> {
    const id = assertCloudflareSlug(tokenId, 'tokenId');
    await this.request(`/user/tokens/${id}`, { method: 'DELETE' });
  }

  // -------------------------------------------------------------------------
  // Accounts & Zones
  // -------------------------------------------------------------------------

  async listAccounts(): Promise<CloudflareAccountRecord[]> {
    const rows = await this.requestPaginated<{ id?: string; name?: string; type?: string }>(
      '/accounts',
      undefined,
      { maxItems: DEFAULT_PAGINATED_MAX_ITEMS, perPage: 50 },
    );
    return rows.map((a) => ({
      id: String(a.id ?? ''),
      name: String(a.name ?? ''),
      ...(typeof a.type === 'string' ? { type: a.type } : {}),
    }));
  }

  async getAccount(accountId: string): Promise<CloudflareAccountRecord> {
    const id = assertCloudflareSlug(accountId, 'accountId');
    const a = await this.request<{ id?: string; name?: string; type?: string }>(`/accounts/${id}`);
    return {
      id: String(a.id ?? id),
      name: String(a.name ?? ''),
      ...(typeof a.type === 'string' ? { type: a.type } : {}),
    };
  }

  async listZones(filter?: { readonly accountId?: string | undefined; readonly name?: string | undefined }): Promise<CloudflareZoneRecord[]> {
    const query: Record<string, string> = {};
    if (filter?.accountId) query['account.id'] = assertCloudflareSlug(filter.accountId, 'accountId');
    if (filter?.name) query['name'] = assertValidHostname(filter.name, 'zoneName');
    const rows = await this.requestPaginated<{ id?: string; name?: string; status?: string; account?: { id?: string } }>(
      '/zones',
      { query },
      { maxItems: DEFAULT_PAGINATED_MAX_ITEMS, perPage: 50 },
    );
    return rows.map((z) => ({
      id: String(z.id ?? ''),
      name: String(z.name ?? ''),
      ...(typeof z.status === 'string' ? { status: z.status } : {}),
      ...(typeof z.account?.id === 'string' ? { accountId: z.account.id } : {}),
    }));
  }

  async getZone(zoneId: string): Promise<CloudflareZoneRecord> {
    const id = assertCloudflareSlug(zoneId, 'zoneId');
    const z = await this.request<{ id?: string; name?: string; status?: string; account?: { id?: string } }>(`/zones/${id}`);
    return {
      id: String(z.id ?? id),
      name: String(z.name ?? ''),
      ...(typeof z.status === 'string' ? { status: z.status } : {}),
      ...(typeof z.account?.id === 'string' ? { accountId: z.account.id } : {}),
    };
  }

  // -------------------------------------------------------------------------
  // Tunnels (`cfd_tunnel`) & Ingress Configurations
  // -------------------------------------------------------------------------

  async listTunnels(accountId: string, filter?: { readonly name?: string | undefined; readonly isDeleted?: boolean | undefined }): Promise<CloudflareTunnelRecord[]> {
    const id = assertCloudflareSlug(accountId, 'accountId');
    const query: Record<string, string | boolean> = {};
    if (filter?.name) query['name'] = cleanString(filter.name);
    if (filter?.isDeleted !== undefined) query['is_deleted'] = filter.isDeleted;
    const rows = await this.requestPaginated<{ id?: string; name?: string; status?: string; created_at?: string; account_tag?: string; deleted_at?: string | null }>(
      `/accounts/${id}/cfd_tunnel`,
      { query },
      { maxItems: DEFAULT_PAGINATED_MAX_ITEMS, perPage: 100 },
    );
    return rows.map((r) => ({
      id: String(r.id ?? ''),
      name: String(r.name ?? ''),
      status: String(r.status ?? 'unknown'),
      ...(typeof r.created_at === 'string' ? { createdAt: r.created_at } : {}),
      ...(typeof r.account_tag === 'string' ? { accountTag: r.account_tag } : {}),
      ...(r.deleted_at !== undefined ? { deletedAt: r.deleted_at } : {}),
    }));
  }

  async getTunnel(accountId: string, tunnelId: string): Promise<CloudflareTunnelRecord> {
    const accId = assertCloudflareSlug(accountId, 'accountId');
    const tunId = assertCloudflareSlug(tunnelId, 'tunnelId');
    const r = await this.request<{ id?: string; name?: string; status?: string; created_at?: string; deleted_at?: string | null }>(
      `/accounts/${accId}/cfd_tunnel/${tunId}`,
    );
    return {
      id: String(r.id ?? tunId),
      name: String(r.name ?? ''),
      status: String(r.status ?? 'unknown'),
      ...(typeof r.created_at === 'string' ? { createdAt: r.created_at } : {}),
      ...(r.deleted_at !== undefined ? { deletedAt: r.deleted_at } : {}),
    };
  }

  async createTunnel(input: { readonly accountId: string; readonly name: string }): Promise<CloudflareTunnelRecord> {
    const accountId = assertCloudflareSlug(input.accountId, 'accountId');
    const name = cleanString(input.name);
    if (!name || name.length > 100) {
      throw new CloudflareControlPlaneError('Invalid Cloudflare tunnel name', 'CLOUDFLARE_INVALID_TUNNEL_NAME', 400);
    }
    const r = await this.request<{ id?: string; name?: string; status?: string; created_at?: string }>(
      `/accounts/${accountId}/cfd_tunnel`,
      { method: 'POST', body: { name, config_src: 'cloudflare' } },
    );
    return {
      id: String(r.id ?? ''),
      name: String(r.name ?? name),
      status: String(r.status ?? 'inactive'),
      ...(typeof r.created_at === 'string' ? { createdAt: r.created_at } : {}),
    };
  }

  async deleteTunnel(accountId: string, tunnelId: string): Promise<void> {
    const accId = assertCloudflareSlug(accountId, 'accountId');
    const tunId = assertCloudflareSlug(tunnelId, 'tunnelId');
    await this.request(`/accounts/${accId}/cfd_tunnel/${tunId}`, { method: 'DELETE' });
  }

  async getTunnelConfiguration(accountId: string, tunnelId: string): Promise<CloudflareTunnelConfig> {
    const accId = assertCloudflareSlug(accountId, 'accountId');
    const tunId = assertCloudflareSlug(tunnelId, 'tunnelId');
    const r = await this.request<{ config?: { ingress?: CloudflareTunnelIngressRule[]; 'warp-routing'?: { enabled?: boolean } } }>(
      `/accounts/${accId}/cfd_tunnel/${tunId}/configurations`,
    );
    const ingress = Array.isArray(r.config?.ingress) ? r.config.ingress : [];
    const warp = r.config?.['warp-routing'];
    return {
      ingress,
      ...(warp && typeof warp.enabled === 'boolean' ? { warpRouting: { enabled: warp.enabled } } : {}),
    };
  }

  async updateTunnelConfiguration(
    accountId: string,
    tunnelId: string,
    config: CloudflareTunnelConfig,
  ): Promise<CloudflareTunnelConfig> {
    const accId = assertCloudflareSlug(accountId, 'accountId');
    const tunId = assertCloudflareSlug(tunnelId, 'tunnelId');
    if (!Array.isArray(config.ingress) || config.ingress.length === 0) {
      throw new CloudflareControlPlaneError('Tunnel ingress configuration must contain at least one catch-all rule', 'CLOUDFLARE_INVALID_INGRESS', 400);
    }
    const lastRule = config.ingress[config.ingress.length - 1];
    if (!lastRule || lastRule.hostname !== undefined || lastRule.path !== undefined) {
      throw new CloudflareControlPlaneError(
        'Tunnel ingress configuration must end with a catch-all rule (without hostname or path)',
        'CLOUDFLARE_INVALID_INGRESS',
        400,
      );
    }
    const normalizedIngress: CloudflareTunnelIngressRule[] = [];
    const extraSecrets = this.secretList();
    for (let i = 0; i < config.ingress.length; i += 1) {
      const rule = config.ingress[i]!;
      const isLast = i === config.ingress.length - 1;
      if (!isLast && rule.hostname === undefined && rule.path === undefined) {
        throw new CloudflareControlPlaneError(
          'Tunnel ingress configuration cannot contain a catch-all rule (without hostname or path) before the final rule',
          'CLOUDFLARE_INVALID_INGRESS',
          400,
        );
      }
      if (rule.path !== undefined && !cleanString(rule.path)) {
        throw new CloudflareControlPlaneError(
          'Tunnel ingress rule path cannot be empty',
          'CLOUDFLARE_INVALID_INGRESS',
          400,
        );
      }
      const normalizedHostname =
        rule.hostname !== undefined
          ? assertValidTunnelIngressHostname(rule.hostname, 'tunnel ingress hostname')
          : undefined;
      const normalizedService = await validateTunnelIngressServiceResolved(rule.service, {
        dnsLookupFn: this.dnsLookupFn,
        extraSecrets,
      });
      normalizedIngress.push({
        ...(normalizedHostname !== undefined ? { hostname: normalizedHostname } : {}),
        ...(rule.path !== undefined ? { path: rule.path } : {}),
        service: normalizedService,
        ...(rule.originRequest !== undefined ? { originRequest: rule.originRequest } : {}),
      });
    }
    const body = {
      config: {
        ingress: normalizedIngress,
        ...(config.warpRouting ? { 'warp-routing': { enabled: config.warpRouting.enabled } } : {}),
      },
    };
    const r = await this.request<{ config?: { ingress?: CloudflareTunnelIngressRule[]; 'warp-routing'?: { enabled?: boolean } } }>(
      `/accounts/${accId}/cfd_tunnel/${tunId}/configurations`,
      { method: 'PUT', body },
    );
    const warp = r.config?.['warp-routing'] ?? config.warpRouting;
    return {
      ingress: Array.isArray(r.config?.ingress) ? r.config.ingress : normalizedIngress,
      ...(warp && typeof warp.enabled === 'boolean' ? { warpRouting: { enabled: warp.enabled } } : {}),
    };
  }

  /** Fetch the remotely-managed tunnel connector token (kept unredacted ONLY for vault storage; errors are strictly redacted). */
  async getTunnelToken(accountId: string, tunnelId: string): Promise<string> {
    const accId = assertCloudflareSlug(accountId, 'accountId');
    const tunId = assertCloudflareSlug(tunnelId, 'tunnelId');
    const token = await this.request<string>(`/accounts/${accId}/cfd_tunnel/${tunId}/token`, {
      preserveSecretsInResult: true,
    });
    const cleaned = typeof token === 'string' ? token.trim() : '';
    if (!cleaned) {
      throw new CloudflareControlPlaneError('Cloudflare returned an empty tunnel token', 'CLOUDFLARE_TUNNEL_TOKEN_EMPTY', 502);
    }
    return cleaned;
  }

  // -------------------------------------------------------------------------
  // DNS Records
  // -------------------------------------------------------------------------

  async listDnsRecords(
    zoneId: string,
    filter?: { readonly type?: string | undefined; readonly name?: string | undefined; readonly match?: 'all' | 'any' | undefined },
  ): Promise<CloudflareDnsRecord[]> {
    const id = assertCloudflareSlug(zoneId, 'zoneId');
    const query: Record<string, string> = {};
    if (filter?.type) query['type'] = filter.type;
    if (filter?.name) query['name'] = assertValidDnsRecordName(filter.name);
    if (filter?.match) query['match'] = filter.match;
    const rows = await this.requestPaginated<{ id?: string; type?: string; name?: string; content?: string; proxied?: boolean; ttl?: number; comment?: string }>(
      `/zones/${id}/dns_records`,
      { query },
      { maxItems: DEFAULT_PAGINATED_MAX_ITEMS, perPage: 100 },
    );
    return rows.map((r) => ({
      id: String(r.id ?? ''),
      type: String(r.type ?? ''),
      name: String(r.name ?? ''),
      content: String(r.content ?? ''),
      proxied: Boolean(r.proxied),
      ...(typeof r.ttl === 'number' ? { ttl: r.ttl } : {}),
      ...(typeof r.comment === 'string' ? { comment: r.comment } : {}),
    }));
  }

  async createDnsRecord(input: {
    readonly zoneId: string;
    readonly type: 'A' | 'AAAA' | 'CNAME' | 'TXT';
    readonly name: string;
    readonly content: string;
    readonly proxied?: boolean | undefined;
    readonly ttl?: number | undefined;
    readonly comment?: string | undefined;
  }): Promise<CloudflareDnsRecord> {
    const zoneId = assertCloudflareSlug(input.zoneId, 'zoneId');
    const name = assertValidDnsRecordName(input.name);
    const content = cleanString(input.content);
    if (!content) {
      throw new CloudflareControlPlaneError('DNS record content cannot be empty', 'CLOUDFLARE_INVALID_DNS_CONTENT', 400);
    }
    if (input.type === 'TXT' && input.proxied === true) {
      throw new CloudflareControlPlaneError(
        'Cloudflare TXT DNS records cannot be proxied (proxied must be false or omitted)',
        'CLOUDFLARE_INVALID_DNS_PROXIED',
        400,
      );
    }
    const proxied = input.type === 'TXT' ? false : (input.proxied ?? true);
    const r = await this.request<{ id?: string; type?: string; name?: string; content?: string; proxied?: boolean; ttl?: number; comment?: string }>(
      `/zones/${zoneId}/dns_records`,
      {
        method: 'POST',
        body: {
          type: input.type,
          name,
          content,
          proxied,
          ...(input.ttl !== undefined ? { ttl: input.ttl } : {}),
          ...(input.comment !== undefined ? { comment: input.comment } : {}),
        },
      },
    );
    return {
      id: String(r.id ?? ''),
      type: String(r.type ?? input.type),
      name: String(r.name ?? name),
      content: String(r.content ?? content),
      proxied: Boolean(r.proxied),
      ...(typeof r.ttl === 'number' ? { ttl: r.ttl } : {}),
      ...(typeof r.comment === 'string' ? { comment: r.comment } : {}),
    };
  }

  async updateDnsRecord(
    zoneId: string,
    recordId: string,
    input: {
      readonly type: 'A' | 'AAAA' | 'CNAME' | 'TXT';
      readonly name: string;
      readonly content: string;
      readonly proxied?: boolean | undefined;
      readonly ttl?: number | undefined;
      readonly comment?: string | undefined;
    },
  ): Promise<CloudflareDnsRecord> {
    const zId = assertCloudflareSlug(zoneId, 'zoneId');
    const rId = assertCloudflareSlug(recordId, 'recordId');
    const name = assertValidDnsRecordName(input.name);
    const content = cleanString(input.content);
    if (!content) {
      throw new CloudflareControlPlaneError('DNS record content cannot be empty', 'CLOUDFLARE_INVALID_DNS_CONTENT', 400);
    }
    if (input.type === 'TXT' && input.proxied === true) {
      throw new CloudflareControlPlaneError(
        'Cloudflare TXT DNS records cannot be proxied (proxied must be false or omitted)',
        'CLOUDFLARE_INVALID_DNS_PROXIED',
        400,
      );
    }
    const proxied = input.type === 'TXT' ? false : (input.proxied ?? true);
    const r = await this.request<{ id?: string; type?: string; name?: string; content?: string; proxied?: boolean; ttl?: number; comment?: string }>(
      `/zones/${zId}/dns_records/${rId}`,
      {
        method: 'PUT',
        body: {
          type: input.type,
          name,
          content,
          proxied,
          ...(input.ttl !== undefined ? { ttl: input.ttl } : {}),
          ...(input.comment !== undefined ? { comment: input.comment } : {}),
        },
      },
    );
    return {
      id: String(r.id ?? rId),
      type: String(r.type ?? input.type),
      name: String(r.name ?? name),
      content: String(r.content ?? content),
      proxied: Boolean(r.proxied),
      ...(typeof r.ttl === 'number' ? { ttl: r.ttl } : {}),
      ...(typeof r.comment === 'string' ? { comment: r.comment } : {}),
    };
  }

  async deleteDnsRecord(zoneId: string, recordId: string): Promise<void> {
    const zId = assertCloudflareSlug(zoneId, 'zoneId');
    const rId = assertCloudflareSlug(recordId, 'recordId');
    await this.request(`/zones/${zId}/dns_records/${rId}`, { method: 'DELETE' });
  }

  // -------------------------------------------------------------------------
  // Zero Trust Access (Applications, Policies, Service Tokens)
  // -------------------------------------------------------------------------

  private parseAccessAppRecord(
    app: {
      id?: string;
      name?: string;
      domain?: string;
      aud?: string;
      type?: string;
      session_duration?: string;
      allowed_idps?: unknown;
      auto_redirect_to_identity?: unknown;
    },
    fallback?: { readonly id?: string; readonly name?: string; readonly domain?: string },
  ): CloudflareAccessAppRecord {
    const allowedIdps = Array.isArray(app.allowed_idps)
      ? app.allowed_idps.filter((idp): idp is string => typeof idp === 'string')
      : undefined;
    return {
      id: String(app.id ?? fallback?.id ?? ''),
      name: String(app.name ?? fallback?.name ?? ''),
      domain: String(app.domain ?? fallback?.domain ?? ''),
      ...(typeof app.aud === 'string' ? { aud: app.aud } : {}),
      ...(typeof app.type === 'string' ? { type: app.type } : {}),
      ...(typeof app.session_duration === 'string' ? { sessionDuration: app.session_duration } : {}),
      ...(allowedIdps !== undefined ? { allowedIdps } : {}),
      ...(typeof app.auto_redirect_to_identity === 'boolean'
        ? { autoRedirectToIdentity: app.auto_redirect_to_identity }
        : {}),
    };
  }

  async listAccessApplications(accountId: string, filter?: { readonly domain?: string | undefined }): Promise<CloudflareAccessAppRecord[]> {
    const id = assertCloudflareSlug(accountId, 'accountId');
    const query: Record<string, string> = {};
    if (filter?.domain) query['domain'] = assertValidHostname(filter.domain, 'Access application domain');
    const rows = await this.requestPaginated<{
      id?: string;
      name?: string;
      domain?: string;
      aud?: string;
      type?: string;
      session_duration?: string;
      allowed_idps?: unknown;
      auto_redirect_to_identity?: unknown;
    }>(
      `/accounts/${id}/access/apps`,
      { query },
      { maxItems: DEFAULT_PAGINATED_MAX_ITEMS, perPage: 100 },
    );
    return rows.map((app) => this.parseAccessAppRecord(app));
  }

  async getAccessApplication(accountId: string, appId: string): Promise<CloudflareAccessAppRecord> {
    const accId = assertCloudflareSlug(accountId, 'accountId');
    const aId = assertCloudflareSlug(appId, 'appId');
    const app = await this.request<{
      id?: string;
      name?: string;
      domain?: string;
      aud?: string;
      type?: string;
      session_duration?: string;
      allowed_idps?: unknown;
      auto_redirect_to_identity?: unknown;
    }>(
      `/accounts/${accId}/access/apps/${aId}`,
    );
    return this.parseAccessAppRecord(app, { id: aId });
  }

  async createAccessApplication(accountId: string, input: CloudflareAccessAppInput): Promise<CloudflareAccessAppRecord> {
    const accId = assertCloudflareSlug(accountId, 'accountId');
    const domain = assertValidHostname(input.domain, 'Access application domain');
    const name = cleanString(input.name);
    if (!name || name.length > 128) {
      throw new CloudflareControlPlaneError('Invalid Access application name', 'CLOUDFLARE_ACCESS_APP_INVALID', 400);
    }
    const app = await this.request<{
      id?: string;
      name?: string;
      domain?: string;
      aud?: string;
      type?: string;
      session_duration?: string;
      allowed_idps?: unknown;
      auto_redirect_to_identity?: unknown;
    }>(
      `/accounts/${accId}/access/apps`,
      {
        method: 'POST',
        body: {
          name,
          domain,
          type: input.type ?? 'self_hosted',
          session_duration: input.sessionDuration ?? '24h',
          ...(input.allowedIdps ? { allowed_idps: input.allowedIdps } : {}),
          ...(input.autoRedirectToIdentity !== undefined ? { auto_redirect_to_identity: input.autoRedirectToIdentity } : {}),
        },
      },
    );
    return this.parseAccessAppRecord(app, { name, domain });
  }

  async updateAccessApplication(
    accountId: string,
    appId: string,
    input: CloudflareAccessAppInput,
  ): Promise<CloudflareAccessAppRecord> {
    const accId = assertCloudflareSlug(accountId, 'accountId');
    const aId = assertCloudflareSlug(appId, 'appId');
    const domain = assertValidHostname(input.domain, 'Access application domain');
    const name = cleanString(input.name);
    if (!name || name.length > 128) {
      throw new CloudflareControlPlaneError('Invalid Access application name', 'CLOUDFLARE_ACCESS_APP_INVALID', 400);
    }
    const app = await this.request<{
      id?: string;
      name?: string;
      domain?: string;
      aud?: string;
      type?: string;
      session_duration?: string;
      allowed_idps?: unknown;
      auto_redirect_to_identity?: unknown;
    }>(
      `/accounts/${accId}/access/apps/${aId}`,
      {
        method: 'PUT',
        body: {
          name,
          domain,
          type: input.type ?? 'self_hosted',
          session_duration: input.sessionDuration ?? '24h',
          ...(input.allowedIdps ? { allowed_idps: input.allowedIdps } : {}),
          ...(input.autoRedirectToIdentity !== undefined ? { auto_redirect_to_identity: input.autoRedirectToIdentity } : {}),
        },
      },
    );
    return this.parseAccessAppRecord(app, { id: aId, name, domain });
  }

  async deleteAccessApplication(accountId: string, appId: string): Promise<void> {
    const accId = assertCloudflareSlug(accountId, 'accountId');
    const aId = assertCloudflareSlug(appId, 'appId');
    await this.request(`/accounts/${accId}/access/apps/${aId}`, { method: 'DELETE' });
  }

  async listAccessPolicies(accountId: string, appId: string): Promise<CloudflareAccessPolicyRecord[]> {
    const accId = assertCloudflareSlug(accountId, 'accountId');
    const aId = assertCloudflareSlug(appId, 'appId');
    const rawRows = await this.requestPaginated<{
      id?: string;
      name?: string;
      decision?: CloudflareAccessPolicyRecord['decision'];
      precedence?: number;
      include?: CloudflareAccessPolicyRecord['include'];
      exclude?: CloudflareAccessPolicyRecord['exclude'];
      require?: CloudflareAccessPolicyRecord['require'];
      session_duration?: string;
    }>(
      `/accounts/${accId}/access/apps/${aId}/policies`,
      { preserveSecretsInResult: true },
      {
        maxItems: DEFAULT_PAGINATED_MAX_ITEMS,
        perPage: 100,
      },
    );
    const rows = redactAccessPolicyResult(rawRows, this.secretList());
    return rows.map((p) => ({
      id: String(p.id ?? ''),
      name: String(p.name ?? ''),
      decision: p.decision ?? 'allow',
      ...(typeof p.precedence === 'number' ? { precedence: p.precedence } : {}),
      include: Array.isArray(p.include) ? p.include : [],
      ...(Array.isArray(p.exclude) ? { exclude: p.exclude } : {}),
      ...(Array.isArray(p.require) ? { require: p.require } : {}),
      ...(typeof p.session_duration === 'string' ? { sessionDuration: p.session_duration } : {}),
    }));
  }

  async createAccessPolicy(
    accountId: string,
    appId: string,
    input: CloudflareAccessPolicyInput,
  ): Promise<CloudflareAccessPolicyRecord> {
    const accId = assertCloudflareSlug(accountId, 'accountId');
    const aId = assertCloudflareSlug(appId, 'appId');
    const rawP = await this.request<{
      id?: string;
      name?: string;
      decision?: CloudflareAccessPolicyRecord['decision'];
      precedence?: number;
      include?: CloudflareAccessPolicyRecord['include'];
      exclude?: CloudflareAccessPolicyRecord['exclude'];
      require?: CloudflareAccessPolicyRecord['require'];
      session_duration?: string;
    }>(`/accounts/${accId}/access/apps/${aId}/policies`, {
      method: 'POST',
      preserveSecretsInResult: true,
      body: {
        name: input.name,
        decision: input.decision,
        ...(input.precedence !== undefined ? { precedence: input.precedence } : {}),
        include: input.include,
        ...(input.exclude ? { exclude: input.exclude } : {}),
        ...(input.require ? { require: input.require } : {}),
        ...(input.sessionDuration ? { session_duration: input.sessionDuration } : {}),
      },
    });
    const p = redactAccessPolicyResult(rawP, this.secretList());
    return {
      id: String(p.id ?? ''),
      name: String(p.name ?? input.name),
      decision: p.decision ?? input.decision,
      ...(typeof p.precedence === 'number' ? { precedence: p.precedence } : {}),
      include: Array.isArray(p.include) ? p.include : input.include,
      ...(Array.isArray(p.exclude) ? { exclude: p.exclude } : {}),
      ...(Array.isArray(p.require) ? { require: p.require } : {}),
      ...(typeof p.session_duration === 'string' ? { sessionDuration: p.session_duration } : {}),
    };
  }

  async updateAccessPolicy(
    accountId: string,
    appId: string,
    policyId: string,
    input: CloudflareAccessPolicyInput,
  ): Promise<CloudflareAccessPolicyRecord> {
    const accId = assertCloudflareSlug(accountId, 'accountId');
    const aId = assertCloudflareSlug(appId, 'appId');
    const polId = assertCloudflareSlug(policyId, 'policyId');
    const rawP = await this.request<{
      id?: string;
      name?: string;
      decision?: CloudflareAccessPolicyRecord['decision'];
      precedence?: number;
      include?: CloudflareAccessPolicyRecord['include'];
      exclude?: CloudflareAccessPolicyRecord['exclude'];
      require?: CloudflareAccessPolicyRecord['require'];
      session_duration?: string;
    }>(`/accounts/${accId}/access/apps/${aId}/policies/${polId}`, {
      method: 'PUT',
      preserveSecretsInResult: true,
      body: {
        name: input.name,
        decision: input.decision,
        ...(input.precedence !== undefined ? { precedence: input.precedence } : {}),
        include: input.include,
        ...(input.exclude ? { exclude: input.exclude } : {}),
        ...(input.require ? { require: input.require } : {}),
        ...(input.sessionDuration ? { session_duration: input.sessionDuration } : {}),
      },
    });
    const p = redactAccessPolicyResult(rawP, this.secretList());
    return {
      id: String(p.id ?? polId),
      name: String(p.name ?? input.name),
      decision: p.decision ?? input.decision,
      ...(typeof p.precedence === 'number' ? { precedence: p.precedence } : {}),
      include: Array.isArray(p.include) ? p.include : input.include,
      ...(Array.isArray(p.exclude) ? { exclude: p.exclude } : {}),
      ...(Array.isArray(p.require) ? { require: p.require } : {}),
      ...(typeof p.session_duration === 'string' ? { sessionDuration: p.session_duration } : {}),
    };
  }

  async deleteAccessPolicy(accountId: string, appId: string, policyId: string): Promise<void> {
    const accId = assertCloudflareSlug(accountId, 'accountId');
    const aId = assertCloudflareSlug(appId, 'appId');
    const polId = assertCloudflareSlug(policyId, 'policyId');
    await this.request(`/accounts/${accId}/access/apps/${aId}/policies/${polId}`, { method: 'DELETE' });
  }

  async listAccessServiceTokens(accountId: string): Promise<CloudflareAccessServiceTokenRecord[]> {
    const accId = assertCloudflareSlug(accountId, 'accountId');
    const rows = await this.requestPaginated<{ id?: string; name?: string; client_id?: string; duration?: string; expires_at?: string }>(
      `/accounts/${accId}/access/service_tokens`,
      undefined,
      { maxItems: DEFAULT_PAGINATED_MAX_ITEMS, perPage: 100 },
    );
    return rows.map((st) => ({
      id: String(st.id ?? ''),
      name: String(st.name ?? ''),
      ...(typeof st.client_id === 'string' ? { clientId: st.client_id } : {}),
      ...(typeof st.duration === 'string' ? { duration: st.duration } : {}),
      ...(typeof st.expires_at === 'string' ? { expiresAt: st.expires_at } : {}),
    }));
  }

  /** Create an Access service token (Cloudflare returns `client_secret` once; preserved only for immediate vault storage). */
  async createAccessServiceToken(
    accountId: string,
    input: { readonly name: string; readonly duration?: string | undefined },
  ): Promise<CloudflareAccessServiceTokenRecord> {
    const accId = assertCloudflareSlug(accountId, 'accountId');
    const name = cleanString(input.name);
    if (!name || name.length > 128) {
      throw new CloudflareControlPlaneError('Invalid Access service token name', 'CLOUDFLARE_ACCESS_TOKEN_INVALID', 400);
    }
    const st = await this.request<{
      id?: string;
      name?: string;
      client_id?: string;
      client_secret?: string;
      duration?: string;
      expires_at?: string;
    }>(`/accounts/${accId}/access/service_tokens`, {
      method: 'POST',
      preserveSecretsInResult: true,
      body: { name, duration: input.duration ?? '8760h' },
    });
    return {
      id: String(st.id ?? ''),
      name: String(st.name ?? name),
      ...(typeof st.client_id === 'string' ? { clientId: st.client_id } : {}),
      ...(typeof st.client_secret === 'string' ? { clientSecret: st.client_secret } : {}),
      ...(typeof st.duration === 'string' ? { duration: st.duration } : {}),
      ...(typeof st.expires_at === 'string' ? { expiresAt: st.expires_at } : {}),
    };
  }

  async deleteAccessServiceToken(accountId: string, tokenId: string): Promise<void> {
    const accId = assertCloudflareSlug(accountId, 'accountId');
    const stId = assertCloudflareSlug(tokenId, 'serviceTokenId');
    await this.request(`/accounts/${accId}/access/service_tokens/${stId}`, { method: 'DELETE' });
  }

  // -------------------------------------------------------------------------
  // Workers, Queues, KV, R2, Secrets Store
  // -------------------------------------------------------------------------

  async listWorkers(accountId: string): Promise<CloudflareWorkerRecord[]> {
    const id = assertCloudflareSlug(accountId, 'accountId');
    const rows = await this.requestPaginated<{ id?: string; modified_on?: string }>(
      `/accounts/${id}/workers/scripts`,
      undefined,
      { maxItems: DEFAULT_PAGINATED_MAX_ITEMS, perPage: 100 },
    );
    return rows.map((r) => ({
      id: String(r.id ?? ''),
      ...(typeof r.modified_on === 'string' ? { modifiedOn: r.modified_on } : {}),
    }));
  }

  async disableWorkerSubdomain(accountId: string, workerName: string): Promise<void> {
    const accId = assertCloudflareSlug(accountId, 'accountId');
    const name = assertValidWorkerName(workerName);
    await this.request(`/accounts/${accId}/workers/scripts/${name}/subdomain`, {
      method: 'POST',
      body: { enabled: false },
    });
  }

  async updateWorkerSchedules(accountId: string, workerName: string, schedules: readonly { readonly cron: string }[]): Promise<void> {
    const accId = assertCloudflareSlug(accountId, 'accountId');
    const name = assertValidWorkerName(workerName);
    await this.request(`/accounts/${accId}/workers/scripts/${name}/schedules`, {
      method: 'PUT',
      body: schedules,
    });
  }

  async deleteWorkerSecret(accountId: string, workerName: string, secretName: string): Promise<'deleted' | 'absent'> {
    const accId = assertCloudflareSlug(accountId, 'accountId');
    const name = assertValidWorkerName(workerName);
    const secName = assertCloudflareSlug(secretName, 'secretName');
    try {
      await this.request(`/accounts/${accId}/workers/scripts/${name}/secrets/${secName}`, { method: 'DELETE' });
      return 'deleted';
    } catch (err) {
      if (err instanceof CloudflareControlPlaneError && err.status === 404) return 'absent';
      throw err;
    }
  }

  async listQueues(accountId: string): Promise<CloudflareQueueRecord[]> {
    const id = assertCloudflareSlug(accountId, 'accountId');
    const rows = await this.requestPaginated<{ queue_id?: string; queue_name?: string }>(
      `/accounts/${id}/queues`,
      undefined,
      { maxItems: DEFAULT_PAGINATED_MAX_ITEMS, perPage: 100 },
    );
    return rows.map((q) => ({
      queueId: String(q.queue_id ?? ''),
      queueName: String(q.queue_name ?? ''),
    }));
  }

  async createQueue(accountId: string, queueName: string): Promise<CloudflareQueueRecord> {
    const id = assertCloudflareSlug(accountId, 'accountId');
    const name = assertValidWorkerName(queueName);
    const q = await this.request<{ queue_id?: string; queue_name?: string }>(`/accounts/${id}/queues`, {
      method: 'POST',
      body: { queue_name: name },
    });
    return {
      queueId: String(q.queue_id ?? ''),
      queueName: String(q.queue_name ?? name),
    };
  }

  async deleteQueue(accountId: string, queueId: string): Promise<void> {
    const accId = assertCloudflareSlug(accountId, 'accountId');
    const qId = assertCloudflareSlug(queueId, 'queueId');
    await this.request(`/accounts/${accId}/queues/${qId}`, { method: 'DELETE' });
  }

  async listKvNamespaces(accountId: string): Promise<CloudflareKvNamespaceRecord[]> {
    const id = assertCloudflareSlug(accountId, 'accountId');
    const rows = await this.requestPaginated<{ id?: string; title?: string }>(
      `/accounts/${id}/storage/kv/namespaces`,
      undefined,
      { maxItems: DEFAULT_PAGINATED_MAX_ITEMS, perPage: 100 },
    );
    return rows.map((ns) => ({
      id: String(ns.id ?? ''),
      title: String(ns.title ?? ''),
    }));
  }

  async createKvNamespace(accountId: string, title: string): Promise<CloudflareKvNamespaceRecord> {
    const id = assertCloudflareSlug(accountId, 'accountId');
    const cleaned = cleanString(title);
    if (!cleaned || cleaned.length > 128) {
      throw new CloudflareControlPlaneError('Invalid KV namespace title', 'CLOUDFLARE_KV_INVALID', 400);
    }
    const ns = await this.request<{ id?: string; title?: string }>(`/accounts/${id}/storage/kv/namespaces`, {
      method: 'POST',
      body: { title: cleaned },
    });
    return { id: String(ns.id ?? ''), title: String(ns.title ?? cleaned) };
  }

  async deleteKvNamespace(accountId: string, namespaceId: string): Promise<void> {
    const accId = assertCloudflareSlug(accountId, 'accountId');
    const nsId = assertCloudflareSlug(namespaceId, 'namespaceId');
    await this.request(`/accounts/${accId}/storage/kv/namespaces/${nsId}`, { method: 'DELETE' });
  }

  async listR2Buckets(accountId: string): Promise<CloudflareR2BucketRecord[]> {
    const id = assertCloudflareSlug(accountId, 'accountId');
    const maxItems = DEFAULT_PAGINATED_MAX_ITEMS;
    const perPage = 100;
    const collected: CloudflareR2BucketRecord[] = [];
    const seenCursors = new Set<string>();
    let cursor: string | undefined;

    while (collected.length < maxItems) {
      const { result, resultInfo } = await this.requestRaw<{ buckets?: Array<{ name?: string; creation_date?: string }> }>(
        `/accounts/${id}/r2/buckets`,
        {
          method: 'GET',
          query: {
            per_page: perPage,
            ...(cursor ? { cursor } : {}),
          },
        },
      );
      const rows = Array.isArray(result.buckets) ? result.buckets : [];
      if (rows.length === 0) break;

      const mapped = rows.map((b) => ({
        name: String(b.name ?? ''),
        ...(typeof b.creation_date === 'string' ? { creationDate: b.creation_date } : {}),
      }));
      const remaining = maxItems - collected.length;
      if (mapped.length >= remaining) {
        collected.push(...mapped.slice(0, remaining));
        break;
      }
      collected.push(...mapped);

      const nextCursor = typeof resultInfo?.cursor === 'string' ? resultInfo.cursor.trim() : '';
      if (!nextCursor || seenCursors.has(nextCursor)) break;
      seenCursors.add(nextCursor);
      cursor = nextCursor;
    }

    return collected;
  }

  async createR2Bucket(accountId: string, name: string): Promise<CloudflareR2BucketRecord> {
    const id = assertCloudflareSlug(accountId, 'accountId');
    const bucketName = assertValidWorkerName(name);
    const b = await this.request<{ name?: string; creation_date?: string }>(`/accounts/${id}/r2/buckets`, {
      method: 'POST',
      body: { name: bucketName },
    });
    return {
      name: String(b.name ?? bucketName),
      ...(typeof b.creation_date === 'string' ? { creationDate: b.creation_date } : {}),
    };
  }

  async deleteR2Bucket(accountId: string, name: string): Promise<void> {
    const accId = assertCloudflareSlug(accountId, 'accountId');
    const bucketName = assertValidWorkerName(name);
    await this.request(`/accounts/${accId}/r2/buckets/${bucketName}`, { method: 'DELETE' });
  }

  async listSecretsStores(accountId: string): Promise<CloudflareSecretsStoreRecord[]> {
    const id = assertCloudflareSlug(accountId, 'accountId');
    const rows = await this.requestPaginated<{ id?: string; name?: string }>(
      `/accounts/${id}/secrets_store/stores`,
      undefined,
      { maxItems: DEFAULT_PAGINATED_MAX_ITEMS, perPage: 100 },
    );
    return rows.map((s) => ({
      id: String(s.id ?? ''),
      name: String(s.name ?? ''),
    }));
  }

  async createSecretsStore(accountId: string, name: string): Promise<CloudflareSecretsStoreRecord> {
    const id = assertCloudflareSlug(accountId, 'accountId');
    const cleaned = cleanString(name);
    if (!cleaned || cleaned.length > 128) {
      throw new CloudflareControlPlaneError('Invalid Secrets Store name', 'CLOUDFLARE_SECRETS_STORE_INVALID', 400);
    }
    const s = await this.request<{ id?: string; name?: string }>(`/accounts/${id}/secrets_store/stores`, {
      method: 'POST',
      body: { name: cleaned },
    });
    return { id: String(s.id ?? ''), name: String(s.name ?? cleaned) };
  }

  async deleteSecretsStore(accountId: string, storeId: string): Promise<void> {
    const accId = assertCloudflareSlug(accountId, 'accountId');
    const sId = assertCloudflareSlug(storeId, 'storeId');
    await this.request(`/accounts/${accId}/secrets_store/stores/${sId}`, { method: 'DELETE' });
  }
}
