import { isDeepStrictEqual } from 'node:util';
import { refusal } from '@goodvibes/contracts';
import { redactLocalText, redactValue } from '@goodvibes/redaction';
import {
  UnreadableAnswerError,
  assertSafePublicHttpsUrl,
  assertSafeServiceBaseUrl,
  assertSafeServiceBaseUrlResolved,
  mayHaveArrived,
  readBoundedTextStrict,
  whyServiceFailed,
  type DnsLookupFn,
} from '@goodvibes/sandbox';
import {
  CLOUDFLARE_API_BASE_PATH,
  CLOUDFLARE_API_BASE_URL,
  CLOUDFLARE_API_HOST,
  MAX_CLOUDFLARE_RESPONSE_BYTES,
  TUNNEL_TARGET,
} from './constants.ts';
import { type CloudflareDnsRecordInput, dnsRecordBody, dnsRecordOf, isProxiable, type RawDnsRecord } from './dns-content.ts';
import {
  assertCloudflareSlug,
  assertValidAccessDomain,
  assertValidAccessTeamDomain,
  assertValidDnsRecordName,
  assertValidHostname,
  assertValidTunnelIngressHostname,
  assertValidWorkerName,
  cleanString,
  nameNeeded,
  normalizeAccessDomain,
  normalizeHostname,
  shownAccessDomain,
  shownAddress,
  shownHostname,
} from './hostnames.ts';
import { RequestCutError, requestPublic } from './request.ts';
import {
  CloudflareControlPlaneError,
  CloudflareUnansweredError,
  cloudflareIsOver,
  type CloudflareAccessAppChanges,
  type CloudflareAccessAppInput,
  type CloudflareAccessAppRecord,
  type CloudflareAccessPolicyInput,
  type CloudflareAccessPolicyRecord,
  type CloudflareAccessPolicyRule,
  type CloudflareAccessServiceTokenRecord,
  type CloudflareAccountRecord,
  type CloudflareClientOptions,
  type CloudflareDnsRecord,
  type CloudflareFetchLike,
  type CloudflareKvNamespaceRecord,
  type CloudflareOtherSettings,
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

/** Fields Cloudflare fills in by itself and doesn't take back. */
const READ_ONLY_FIELDS: ReadonlySet<string> = new Set([
  'id', 'uid', 'aud', 'account_id', 'created_at', 'updated_at', 'reusable', 'app_count',
]);
const TUNNEL_CONFIG_FIELDS: ReadonlySet<string> = new Set(['ingress']);
const ACCESS_POLICY_FIELDS: ReadonlySet<string> = new Set([
  ...READ_ONLY_FIELDS, 'name', 'decision', 'precedence', 'include', 'exclude', 'require', 'session_duration',
]);
/** `policies` never goes back: as long as it is missing, Cloudflare leaves the policies of the app as they are. */
const ACCESS_APP_FIELDS: ReadonlySet<string> = new Set([
  ...READ_ONLY_FIELDS, 'name', 'domain', 'session_duration', 'allowed_idps', 'auto_redirect_to_identity', 'policies',
]);

/** Everything in `raw` that GoodVibes has no field of its own for, to be sent back unchanged with the next update. */
function otherSettingsOf(raw: object | undefined | null, known: ReadonlySet<string>): { otherSettings?: CloudflareOtherSettings } {
  const entries = Object.entries(raw ?? {}).filter(([key, value]) => !known.has(key) && value !== null && value !== undefined);
  return entries.length > 0 ? { otherSettings: Object.fromEntries(entries) } : {};
}

interface RawAccessPolicy {
  readonly id?: string;
  readonly name?: string;
  readonly decision?: CloudflareAccessPolicyRecord['decision'];
  readonly precedence?: number;
  readonly include?: CloudflareAccessPolicyRecord['include'];
  readonly exclude?: CloudflareAccessPolicyRecord['exclude'];
  readonly require?: CloudflareAccessPolicyRecord['require'];
  readonly session_duration?: string;
  readonly reusable?: boolean;
  readonly app_count?: number;
}

interface RawAccessApp {
  readonly id?: string;
  readonly name?: string;
  readonly domain?: string;
  readonly aud?: string;
  readonly type?: string;
  readonly session_duration?: string;
  readonly allowed_idps?: unknown;
  readonly auto_redirect_to_identity?: unknown;
  readonly self_hosted_domains?: unknown;
  readonly destinations?: unknown;
}

interface RawTunnelConfig {
  readonly ingress?: CloudflareTunnelIngressRule[];
  readonly 'warp-routing'?: { readonly enabled?: boolean };
}

function toAccessPolicyRecord(
  p: RawAccessPolicy,
  fallback?: { readonly id?: string; readonly input?: CloudflareAccessPolicyInput },
): CloudflareAccessPolicyRecord {
  return {
    id: String(p.id ?? fallback?.id ?? ''),
    name: String(p.name ?? fallback?.input?.name ?? ''),
    decision: p.decision ?? fallback?.input?.decision ?? 'allow',
    ...(typeof p.precedence === 'number' ? { precedence: p.precedence } : {}),
    include: Array.isArray(p.include) ? p.include : (fallback?.input?.include ?? []),
    ...(Array.isArray(p.exclude) ? { exclude: p.exclude } : {}),
    ...(Array.isArray(p.require) ? { require: p.require } : {}),
    ...(typeof p.session_duration === 'string' ? { sessionDuration: p.session_duration } : {}),
    ...(typeof p.reusable === 'boolean' ? { reusable: p.reusable } : {}),
  };
}

/** A policy to be looked at, with the names in its rules as people read them. One that is sent back stays as it came. */
function shownAccessPolicy(policy: CloudflareAccessPolicyRecord): CloudflareAccessPolicyRecord {
  const shown = (rules: readonly CloudflareAccessPolicyRule[]): readonly CloudflareAccessPolicyRule[] => rules.map((rule) => ({
    ...rule,
    ...(typeof rule.email?.email === 'string' ? { email: { ...rule.email, email: shownAddress(rule.email.email) } } : {}),
    ...(typeof rule.email_domain?.domain === 'string' ? { email_domain: { ...rule.email_domain, domain: shownHostname(rule.email_domain.domain) } } : {}),
  }));
  const { include, exclude, require } = policy;
  return { ...policy, include: shown(include), ...(exclude ? { exclude: shown(exclude) } : {}), ...(require ? { require: shown(require) } : {}) };
}

/** The settings of an app or policy as Cloudflare takes them back: without the ones it fills in by itself. */
function writableFields(raw: object): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(raw).filter(([key, value]) => !READ_ONLY_FIELDS.has(key) && value !== null && value !== undefined),
  );
}

function writableAppFields(app: RawAccessApp): Record<string, unknown> {
  const { policies: _policies, ...rest } = writableFields(app);
  void _policies;
  return rest;
}

function accessPolicyBody(input: CloudflareAccessPolicyInput): Record<string, unknown> {
  return {
    ...input.otherSettings,
    name: input.name,
    decision: input.decision,
    ...(input.precedence !== undefined ? { precedence: input.precedence } : {}),
    include: input.include,
    ...(input.exclude ? { exclude: input.exclude } : {}),
    ...(input.require ? { require: input.require } : {}),
    ...(input.sessionDuration ? { session_duration: input.sessionDuration } : {}),
  };
}

/** An app that moves to another address: its own address in the lists Cloudflare keeps beside `domain` moves with it. */
function movedAppAddresses(app: RawAccessApp, domain: string): Record<string, unknown> {
  const isOld = (value: unknown): boolean =>
    typeof value === 'string' && normalizeAccessDomain(value) === normalizeAccessDomain(app.domain ?? '');
  return {
    ...(Array.isArray(app.self_hosted_domains)
      ? { self_hosted_domains: app.self_hosted_domains.map((entry: unknown) => (isOld(entry) ? domain : entry)) }
      : {}),
    ...(Array.isArray(app.destinations)
      ? {
          destinations: app.destinations.map((entry: unknown) =>
            entry && typeof entry === 'object' && isOld((entry as { uri?: unknown }).uri) ? { ...entry, uri: domain } : entry),
        }
      : {}),
  };
}

/** All that Cloudflare asks for the sign-in of an app at. */
function placesOfApp({ destinations, self_hosted_domains: older, domain }: RawAccessApp): readonly unknown[] {
  if (Array.isArray(destinations) && destinations.length > 0) return destinations;
  return (Array.isArray(older) && older.length > 0 ? older : [domain]).map((uri: unknown) => ({ type: 'public', uri }));
}

const nameOfPlace = (place: unknown): string => normalizeHostname(String((place as { uri?: unknown } | null)?.uri ?? ''));

const NOT_FOUND_RULE: CloudflareTunnelIngressRule = { service: 'http_status:404' };

/** The rule for every request no other rule takes. Cloudflare wants one at the end of a tunnel's rules. */
function isCatchAllRule(rule: CloudflareTunnelIngressRule): boolean {
  const host = normalizeHostname(rule.hostname);
  return (!host || host === '*') && !rule.path;
}

/** With its name as people read it. */
const shownRule = (rule: CloudflareTunnelIngressRule): CloudflareTunnelIngressRule =>
  rule.hostname ? { ...rule, hostname: shownHostname(rule.hostname) } : rule;

/** The rules as they are, with an answer for all other requests behind them if they have none. */
export function withCatchAllRule(ingress: readonly CloudflareTunnelIngressRule[]): CloudflareTunnelIngressRule[] {
  const last = ingress.at(-1);
  return last && isCatchAllRule(last) ? [...ingress] : [...ingress, NOT_FOUND_RULE];
}

/**
 * The rules of a tunnel with one hostname (and path) pointed at a service. A rule that is there keeps its place and its
 * other settings. cloudflared takes the first rule that fits, so a new one, or one that an earlier rule leaves without
 * requests, goes before the first that would take them.
 */
export function withTunnelIngressRule(
  ingress: readonly CloudflareTunnelIngressRule[],
  rule: CloudflareTunnelIngressRule & { readonly hostname: string },
): CloudflareTunnelIngressRule[] {
  const at = ingress.findIndex(
    (r) => normalizeHostname(r.hostname) === rule.hostname && (r.path || undefined) === rule.path,
  );
  const takesItsRequests = (r: CloudflareTunnelIngressRule): boolean => {
    const host = normalizeHostname(r.hostname);
    if (host === rule.hostname) return !r.path;
    return !host || host === '*' || (host.startsWith('*.') && rule.hostname.endsWith(host.slice(1)));
  };
  const own = { ...ingress[at], ...rule };
  const others = ingress.filter((_, i) => i !== at);
  const before = others.findIndex(takesItsRequests);
  const place = at >= 0 && (before < 0 || at <= before) ? at : before < 0 ? others.length : before;
  return withCatchAllRule([...others.slice(0, place), own, ...others.slice(place)]);
}

/**
 * Strictly validate a Cloudflare Tunnel ingress `rule.service` target:
 * - Allows Cloudflare built-ins: `http_status:<100-599>`, `hello_world`, `bastion`
 * - Validates `http:` / `https:` via `@goodvibes/sandbox`'s `assertSafeServiceBaseUrl`
 *   (blocks cloud metadata IMDS, embedded credentials, query/fragment)
 * - Validates `tcp:` / `ssh:` / `rdp:` / `ws:` / `wss:` URLs, blocking embedded credentials
 *   and, the same way, cloud metadata hosts
 * - Rejects all other schemes (e.g. `file:`, `unix:`, `ftp:`, etc.)
 */
export function validateTunnelIngressService(rawService: string): string {
  const service = cleanString(rawService);
  if (!service) {
    throw new CloudflareControlPlaneError(
      'Enter the address that the name leads to, such as http://127.0.0.1:3000.',
      'CLOUDFLARE_INVALID_INGRESS',
      400,
    );
  }
  if (/[\x00-\x1f\x7f]/.test(service)) {
    throw new CloudflareControlPlaneError(
      'The address the tunnel leads to has a sign in it that can\'t be seen. Type it anew.',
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
      `A tunnel can't lead to "${redactLocalText(service)}". An address for it looks like http://127.0.0.1:3000.`,
      'CLOUDFLARE_INVALID_INGRESS',
      400,
    );
  }

  if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
    try {
      return assertSafeServiceBaseUrl(service, TUNNEL_TARGET);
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
        'The address the tunnel leads to has a space, a \\, a ? or a # in it. Leave it out with everything behind it.',
        'CLOUDFLARE_INVALID_INGRESS',
        400,
      );
    }
    if (parsed.username || parsed.password) {
      throw new CloudflareControlPlaneError(
        'The address the tunnel leads to has a user name or password in it. Leave them out.',
        'CLOUDFLARE_INVALID_INGRESS',
        400,
      );
    }
    if (parsed.search !== '' || parsed.hash !== '') {
      throw new CloudflareControlPlaneError(
        'The address the tunnel leads to has a ? or # in it. Leave it out with everything behind it.',
        'CLOUDFLARE_INVALID_INGRESS',
        400,
      );
    }
    if (!parsed.hostname) {
      throw new CloudflareControlPlaneError(
        `In "${redactLocalText(service)}" the name or the address of the computer is missing.`,
        'CLOUDFLARE_INVALID_INGRESS',
        400,
      );
    }
    if (parsed.hostname.includes('%')) {
      throw new CloudflareControlPlaneError(
        `The name of the computer the tunnel leads to has a % in it: ${redactLocalText(parsed.hostname)}. Write it without.`,
        'CLOUDFLARE_INVALID_INGRESS',
        400,
      );
    }
    try {
      assertSafeServiceBaseUrl(`http://${parsed.host}`, TUNNEL_TARGET);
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
    `A tunnel can't lead to an address that begins with ${redactLocalText(parsed.protocol)}. It can begin with http, https, tcp, ssh, rdp, ws or wss.`,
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
      return await assertSafeServiceBaseUrlResolved(normalized, TUNNEL_TARGET, lookupOpts);
    }
    if (ALLOWED_NON_HTTP_INGRESS_PROTOCOLS.has(parsed.protocol)) {
      await assertSafeServiceBaseUrlResolved(`http://${parsed.host}`, TUNNEL_TARGET, lookupOpts);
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
  const normalized = assertSafeServiceBaseUrl(candidate, 'the address of Cloudflare');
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

const LED_ELSEWHERE = 'What answers for Cloudflare here sends GoodVibes on to another address. GoodVibes does not follow, because the key would go there too. '
  + 'Your network may want you to sign in first: open a page in the browser, then try again.';

/** What GoodVibes can make at Cloudflare and tells a person about by its name. */
const NAMED_THINGS = /^\/(?:user\/tokens|accounts\/[^/]+\/(?:cfd_tunnel|access\/apps|access\/service_tokens|storage\/kv\/namespaces|queues|secrets_store\/stores)(?:\/[^/]+)?)$/;

/** Adds the rows of a page that weren't there yet, and says whether there were any. */
function addNewRows<T>(collected: Map<string, T>, rows: readonly T[]): boolean {
  const before = collected.size;
  for (const row of rows) {
    const { id, queue_id: queueId, name } = (row ?? {}) as { readonly id?: unknown; readonly queue_id?: unknown; readonly name?: unknown };
    const key = JSON.stringify(id || queueId || name || row);
    if (!collected.has(key)) collected.set(key, row);
  }
  return collected.size > before;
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
  private readonly getExtraSecrets: (() => readonly string[]) | undefined;
  private readonly stop: AbortSignal | undefined;
  private readonly onName: CloudflareClientOptions['onName'];

  constructor(
    private readonly token: string,
    options?: CloudflareClientOptions,
  ) {
    const cleanedToken = cleanString(token);
    if (!cleanedToken) {
      throw new CloudflareControlPlaneError('GoodVibes has no key for Cloudflare yet.', 'CLOUDFLARE_TOKEN_MISSING', 400);
    }
    this.token = cleanedToken;
    this.baseUrl = validatePinnedCloudflareApiBaseUrl(options?.baseUrl);
    this.fetchImpl = options?.fetchImpl ?? fetch;
    this.dnsLookupFn = options?.dnsLookupFn;
    this.getExtraSecrets = options?.getExtraSecrets;
    this.stop = options?.stop;
    this.onName = options?.onName;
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

    let resp: Response | undefined;
    try {
      const { fetchImpl, dnsLookupFn, stop } = this;
      resp = await requestPublic('Cloudflare', verifiedUrl, { method, headers, body: serializedBody }, { fetchImpl, dnsLookupFn, stop });
      if (resp.status >= 300 && resp.status < 400) {
        await resp.body?.cancel().catch(() => {});
        throw new CloudflareControlPlaneError(
          LED_ELSEWHERE,
          'CLOUDFLARE_REDIRECT_BLOCKED',
          502,
        );
      }

      const rawText = await readBoundedTextStrict(resp, MAX_CLOUDFLARE_RESPONSE_BYTES, 'The answer of Cloudflare');
      let parsed: unknown = {};
      if (rawText.trim()) {
        try {
          parsed = JSON.parse(rawText);
        } catch {
          if (!resp.ok) throw new CloudflareControlPlaneError(refusal('Cloudflare', resp.status).message, 'CLOUDFLARE_API_ERROR', resp.status);
          throw new UnreadableAnswerError('Cloudflare', rawText);
        }
      }

      const envelope = (parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}) as CloudflareEnvelope;
      if (!resp.ok || envelope.success === false) {
        const said = (Array.isArray(envelope.errors) ? envelope.errors : [])
          .map((e) => (e && typeof e === 'object' && typeof e.message === 'string' ? e.message : ''))
          .filter(Boolean)
          .join('; ');
        const errorStatus = !resp.ok && resp.status >= 400 ? resp.status : 502;
        const { message } = resp.ok ? refusal('Cloudflare', 400, said || 'it did not say why.') : refusal('Cloudflare', resp.status, said);
        throw new CloudflareControlPlaneError(message, resp.ok ? 'CLOUDFLARE_REFUSED' : 'CLOUDFLARE_API_ERROR', errorStatus);
      }

      const rawResult = envelope.result ?? {};
      if (this.onName && NAMED_THINGS.test(path)) this.tellNames(rawResult, secrets);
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
      if (err instanceof RequestCutError) {
        if (method === 'GET') throw cloudflareIsOver();
        throw new CloudflareUnansweredError(`${safeMsg}. It may have been done there all the same: look before you try again.`, safeMsg);
      }
      if (method !== 'GET' && (resp?.ok || mayHaveArrived(err))) {
        const said = err instanceof UnreadableAnswerError ? redactLocalText(err.what, secrets) : safeMsg;
        throw new CloudflareUnansweredError(redactLocalText(whyServiceFailed(err, true), secrets), said);
      }
      throw new CloudflareControlPlaneError(safeMsg, 'CLOUDFLARE_REQUEST_FAILED', 502);
    }
  }

  private tellNames(result: unknown, secrets: readonly string[]): void {
    for (const row of Array.isArray(result) ? result : [result]) {
      if (!row || typeof row !== 'object') continue;
      const { id, queue_id: queueId, queue_name: queueName, title, name, domain } = row as Readonly<Record<string, unknown>>;
      const number = id ?? queueId;
      // A sign-in is told by the address that it stands in front of, as all of GoodVibes have the same name.
      const called = domain ?? queueName ?? title ?? name;
      if (typeof number === 'string' && typeof called === 'string' && number && called) {
        this.onName?.(number, redactLocalText(domain ? shownHostname(called) : called, secrets));
      }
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
   * A whole list of Cloudflare API v4, page after page: `page = 1..total_pages`, or up to a short page where Cloudflare
   * doesn't say how many there are. Some lists come whole for every page that is asked for, so one with nothing new in it
   * is the end too.
   */
  async requestPaginated<T>(
    path: string,
    init?: {
      readonly query?: Readonly<Record<string, string | number | boolean | undefined>> | undefined;
      readonly preserveSecretsInResult?: boolean | undefined;
    },
    perPage = 100,
  ): Promise<T[]> {
    const collected = new Map<string, T>();
    for (let page = 1; ; page += 1) {
      const { result, resultInfo } = await this.requestRaw<T[]>(path, {
        method: 'GET',
        query: {
          ...init?.query,
          page,
          per_page: perPage,
        },
        preserveSecretsInResult: true,
      });
      const rows = Array.isArray(result) ? result : [];
      if (!addNewRows(collected, rows) || !resultInfo) break;
      const isCount = (count: number | undefined): count is number => typeof count === 'number' && Number.isFinite(count);
      const { total_pages: totalPages, per_page: given } = resultInfo;
      if (isCount(totalPages) ? page >= totalPages : rows.length < (isCount(given) && given > 0 ? given : perPage)) break;
    }
    const rows = [...collected.values()];
    return init?.preserveSecretsInResult ? rows : this.masked(rows);
  }

  /** Not before a list is whole: masked, two different names can look the same. */
  private masked<T>(rows: readonly T[]): T[] {
    return redactValue(rows, 'local', { secretValues: this.secretList() }) as T[];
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
      throw nameNeeded('A key', 120, 'CLOUDFLARE_INVALID_TOKEN_NAME');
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

  /** The keys of this user, unmasked so that their names can be compared. Cloudflare never gives their values with them. */
  async readUserTokens(): Promise<{ readonly id: string; readonly name: string }[]> {
    const rows = await this.requestPaginated<{ id?: string; name?: string }>('/user/tokens', { preserveSecretsInResult: true });
    return rows.map((row) => ({ id: String(row.id ?? ''), name: String(row.name ?? '') }));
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
      50,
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
    const zonesOf = (name?: string) => this.requestPaginated<{ id?: string; name?: string; status?: string; account?: { id?: string } }>(
      '/zones',
      { query: { ...query, name } },
      50,
    );
    // Cloudflare calls a domain what people call it, `müller.example`, but the names in it what they are on the way, `xn--…`.
    const name = filter?.name ? assertValidHostname(filter.name) : undefined;
    const shown = name && shownHostname(name);
    const found = await zonesOf(shown);
    const rows = found.length === 0 && name !== shown ? await zonesOf(name) : found;
    return rows.map((z) => ({
      id: String(z.id ?? ''),
      name: shownHostname(String(z.name ?? '')),
      ...(typeof z.status === 'string' ? { status: z.status } : {}),
      ...(typeof z.account?.id === 'string' ? { accountId: z.account.id } : {}),
    }));
  }

  async getZone(zoneId: string): Promise<CloudflareZoneRecord> {
    const id = assertCloudflareSlug(zoneId, 'zoneId');
    const z = await this.request<{ id?: string; name?: string; status?: string; account?: { id?: string }; name_servers?: unknown }>(`/zones/${id}`);
    const nameServers = Array.isArray(z.name_servers) ? z.name_servers.filter((one): one is string => typeof one === 'string') : [];
    return {
      ...(nameServers.length > 0 ? { nameServers } : {}),
      id: String(z.id ?? id),
      name: shownHostname(String(z.name ?? '')),
      ...(typeof z.status === 'string' ? { status: z.status } : {}),
      ...(typeof z.account?.id === 'string' ? { accountId: z.account.id } : {}),
    };
  }

  /** The address of the account's team, where its sign-ins are made: `my-team.cloudflareaccess.com`. */
  async readAccessTeam(accountId: string): Promise<string> {
    const id = assertCloudflareSlug(accountId, 'accountId');
    const team = await this.request<{ auth_domain?: string }>(`/accounts/${id}/access/organizations`);
    return assertValidAccessTeamDomain(team.auth_domain ?? '');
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
      throw nameNeeded('A tunnel', 100, 'CLOUDFLARE_INVALID_TUNNEL_NAME');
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
    const r = await this.request<{ config?: RawTunnelConfig | null }>(
      `/accounts/${accId}/cfd_tunnel/${tunId}/configurations`,
    );
    const ingress = Array.isArray(r.config?.ingress) ? r.config.ingress : [];
    const warp = r.config?.['warp-routing'];
    return {
      ingress: ingress.map(shownRule),
      ...(warp && typeof warp.enabled === 'boolean' ? { warpRouting: { enabled: warp.enabled } } : {}),
    };
  }

  /** The whole configuration of a tunnel, unmasked: only for changing it and sending it back, never to show or log. */
  async readTunnelConfiguration(accountId: string, tunnelId: string): Promise<CloudflareTunnelConfig> {
    const accId = assertCloudflareSlug(accountId, 'accountId');
    const tunId = assertCloudflareSlug(tunnelId, 'tunnelId');
    const r = await this.request<{ config?: RawTunnelConfig | null }>(
      `/accounts/${accId}/cfd_tunnel/${tunId}/configurations`,
      { preserveSecretsInResult: true },
    );
    const warp = r.config?.['warp-routing'];
    return {
      ingress: Array.isArray(r.config?.ingress) ? r.config.ingress : [],
      ...(warp && typeof warp.enabled === 'boolean' ? { warpRouting: { enabled: warp.enabled } } : {}),
      ...otherSettingsOf(r.config, TUNNEL_CONFIG_FIELDS),
    };
  }

  private async putTunnelConfiguration(
    accId: string,
    tunId: string,
    config: CloudflareTunnelConfig,
  ): Promise<CloudflareTunnelConfig> {
    const r = await this.request<{ config?: RawTunnelConfig | null }>(
      `/accounts/${accId}/cfd_tunnel/${tunId}/configurations`,
      {
        method: 'PUT',
        body: {
          config: {
            ...config.otherSettings,
            ingress: config.ingress,
            ...(config.warpRouting
              ? { 'warp-routing': { ...(config.otherSettings?.['warp-routing'] ?? {}), enabled: config.warpRouting.enabled } }
              : {}),
          },
        },
      },
    );
    const warp = r.config?.['warp-routing'] ?? config.warpRouting;
    return {
      ingress: (Array.isArray(r.config?.ingress) ? r.config.ingress : this.masked(config.ingress)).map(shownRule),
      ...(warp && typeof warp.enabled === 'boolean' ? { warpRouting: { enabled: warp.enabled } } : {}),
    };
  }

  /** Points one hostname of a tunnel at a service. Every other rule and setting goes back to Cloudflare as it came. */
  async setTunnelIngressRule(
    accountId: string,
    tunnelId: string,
    rule: CloudflareTunnelIngressRule & { readonly hostname: string },
  ): Promise<CloudflareTunnelConfig> {
    const accId = assertCloudflareSlug(accountId, 'accountId');
    const tunId = assertCloudflareSlug(tunnelId, 'tunnelId');
    const hostname = assertValidTunnelIngressHostname(rule.hostname);
    const path = cleanString(rule.path);
    const service = await validateTunnelIngressServiceResolved(rule.service, {
      dnsLookupFn: this.dnsLookupFn,
      extraSecrets: this.secretList(),
    });
    const current = await this.readTunnelConfiguration(accId, tunId);
    return this.putTunnelConfiguration(accId, tunId, {
      ...current,
      ingress: withTunnelIngressRule(current.ingress, {
        hostname,
        ...(path ? { path } : {}),
        service,
        ...(rule.originRequest !== undefined ? { originRequest: rule.originRequest } : {}),
      }),
    });
  }

  /** Takes one hostname (with its path) out of a tunnel. Every other rule and setting goes back to Cloudflare as it came. */
  async removeTunnelIngressRule(
    accountId: string,
    tunnelId: string,
    { hostname, path }: { readonly hostname: string; readonly path?: string | undefined },
  ): Promise<CloudflareTunnelConfig> {
    const current = await this.readTunnelConfiguration(accountId, tunnelId);
    const others = current.ingress.filter((r) => normalizeHostname(r.hostname) !== normalizeHostname(hostname) || (r.path || undefined) !== path);
    if (others.length === current.ingress.length) return this.getTunnelConfiguration(accountId, tunnelId);
    return this.putTunnelConfiguration(assertCloudflareSlug(accountId, 'accountId'), assertCloudflareSlug(tunnelId, 'tunnelId'), {
      ...current,
      ingress: withCatchAllRule(others),
    });
  }

  /**
   * Replaces the configuration of a tunnel. The rules in `unchanged` are at Cloudflare already: they go back exactly as
   * they came, whatever they are. Only the others are checked.
   */
  async updateTunnelConfiguration(
    accountId: string,
    tunnelId: string,
    config: CloudflareTunnelConfig,
    unchanged: readonly CloudflareTunnelIngressRule[] = [],
  ): Promise<CloudflareTunnelConfig> {
    const accId = assertCloudflareSlug(accountId, 'accountId');
    const tunId = assertCloudflareSlug(tunnelId, 'tunnelId');
    if (!Array.isArray(config.ingress) || config.ingress.length === 0) {
      throw new CloudflareControlPlaneError('Tunnel ingress configuration must contain at least one catch-all rule', 'CLOUDFLARE_INVALID_INGRESS', 400);
    }
    const lastRule = config.ingress[config.ingress.length - 1];
    if (!lastRule || !isCatchAllRule(lastRule)) {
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
      const known = unchanged.find((r) => r === rule || isDeepStrictEqual(r, rule) || isDeepStrictEqual(shownRule(r), rule));
      if (known) {
        normalizedIngress.push(known);
        continue;
      }
      if (rule.path !== undefined && !cleanString(rule.path)) {
        throw new CloudflareControlPlaneError(
          'Tunnel ingress rule path cannot be empty',
          'CLOUDFLARE_INVALID_INGRESS',
          400,
        );
      }
      if (i < config.ingress.length - 1 && isCatchAllRule(rule)) {
        throw new CloudflareControlPlaneError(
          'Tunnel ingress configuration cannot contain a catch-all rule (without hostname or path) before the final rule',
          'CLOUDFLARE_INVALID_INGRESS',
          400,
        );
      }
      const normalizedHostname =
        rule.hostname !== undefined && !isCatchAllRule(rule)
          ? assertValidTunnelIngressHostname(rule.hostname)
          : undefined;
      const normalizedService = await validateTunnelIngressServiceResolved(rule.service, {
        dnsLookupFn: this.dnsLookupFn,
        extraSecrets,
      });
      normalizedIngress.push({
        ...rule,
        ...(normalizedHostname !== undefined ? { hostname: normalizedHostname } : {}),
        service: normalizedService,
      });
    }
    return this.putTunnelConfiguration(accId, tunId, { ...config, ingress: normalizedIngress });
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
      throw new CloudflareControlPlaneError('Cloudflare did not give out the key of the tunnel. Try again later.', 'CLOUDFLARE_TUNNEL_TOKEN_EMPTY', 502);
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
    const rows = await this.requestPaginated<RawDnsRecord>(
      `/zones/${id}/dns_records`,
      { query },
    );
    return rows.map((r) => dnsRecordOf(r));
  }

  async createDnsRecord(input: CloudflareDnsRecordInput & { readonly zoneId: string }): Promise<CloudflareDnsRecord> {
    const zoneId = assertCloudflareSlug(input.zoneId, 'zoneId');
    const body = dnsRecordBody({ ...input, proxied: input.proxied ?? isProxiable(input.type) });
    const r = await this.request<RawDnsRecord>(`/zones/${zoneId}/dns_records`, { method: 'POST', body });
    return dnsRecordOf({ ...body, ...r });
  }

  async getDnsRecord(zoneId: string, recordId: string): Promise<CloudflareDnsRecord> {
    const zId = assertCloudflareSlug(zoneId, 'zoneId');
    const rId = assertCloudflareSlug(recordId, 'recordId');
    return dnsRecordOf(await this.request<RawDnsRecord>(`/zones/${zId}/dns_records/${rId}`));
  }

  /** Changes what `input` names. Everything else of the record, its tags and settings too, stays as it is at Cloudflare. */
  async updateDnsRecord(zoneId: string, recordId: string, input: CloudflareDnsRecordInput): Promise<CloudflareDnsRecord> {
    const zId = assertCloudflareSlug(zoneId, 'zoneId');
    const rId = assertCloudflareSlug(recordId, 'recordId');
    const body = dnsRecordBody(input);
    const r = await this.request<RawDnsRecord>(`/zones/${zId}/dns_records/${rId}`, { method: 'PATCH', body });
    return dnsRecordOf({ id: rId, ...body, ...r });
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
      domain: shownAccessDomain(String(app.domain ?? fallback?.domain ?? '')),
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
    const domain = filter?.domain ? assertValidAccessDomain(filter.domain) : undefined;
    // An app has the spelling its maker gave it, `müller.example` or `xn--…`, so where there are two Cloudflare isn't asked for one.
    const hasTwoSpellings = domain !== undefined && domain !== shownAccessDomain(domain);
    if (domain && !hasTwoSpellings) query['domain'] = domain;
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
    );
    const apps = rows.map((app) => this.parseAccessAppRecord(app));
    return hasTwoSpellings ? apps.filter((app) => normalizeAccessDomain(app.domain) === domain) : apps;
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

  private async readRawAccessApplication(accId: string, aId: string): Promise<RawAccessApp> {
    const app = await this.request<RawAccessApp>(`/accounts/${accId}/access/apps/${aId}`, { preserveSecretsInResult: true });
    if (!app.type) {
      throw new CloudflareControlPlaneError(
        'Cloudflare sent only a part of what the sign-in is set to, so it was left as it is. Try again later.',
        'CLOUDFLARE_MALFORMED_RESPONSE',
        502,
      );
    }
    return app;
  }

  /** An Access app with all of its settings, unmasked: only for changing it and sending it back, never to show or log. */
  async readAccessApplication(accountId: string, appId: string): Promise<CloudflareAccessAppRecord> {
    const accId = assertCloudflareSlug(accountId, 'accountId');
    const aId = assertCloudflareSlug(appId, 'appId');
    const app = await this.readRawAccessApplication(accId, aId);
    return { ...this.parseAccessAppRecord(app, { id: aId }), ...otherSettingsOf(app, ACCESS_APP_FIELDS) };
  }

  /** Changes what `changes` names and sends every other setting of the app back as it came. */
  async changeAccessApplication(
    accountId: string,
    appId: string,
    changes: CloudflareAccessAppChanges,
  ): Promise<CloudflareAccessAppRecord> {
    const accId = assertCloudflareSlug(accountId, 'accountId');
    const aId = assertCloudflareSlug(appId, 'appId');
    const name = changes.name !== undefined ? cleanString(changes.name) : undefined;
    if (name !== undefined && (!name || name.length > 128)) {
      throw nameNeeded('A sign-in at Cloudflare', 128, 'CLOUDFLARE_ACCESS_APP_INVALID');
    }
    const app = await this.readRawAccessApplication(accId, aId);
    // Where it stands already needs no check: Cloudflare knows more places than can be typed here, such as an address in a private network.
    const sent = changes.domain !== undefined ? normalizeAccessDomain(changes.domain) : undefined;
    const domain = changes.domain !== undefined && sent !== normalizeAccessDomain(app.domain ?? '') ? assertValidAccessDomain(changes.domain) : sent;
    const updated = await this.request<RawAccessApp>(`/accounts/${accId}/access/apps/${aId}`, {
      method: 'PUT',
      body: {
        ...writableAppFields(app),
        ...(name !== undefined ? { name } : {}),
        ...(domain !== undefined ? { domain, ...movedAppAddresses(app, domain) } : {}),
        ...(changes.type ? { type: changes.type } : {}),
        ...(changes.sessionDuration ? { session_duration: changes.sessionDuration } : {}),
        ...(changes.allowedIdps ? { allowed_idps: changes.allowedIdps } : {}),
        ...(changes.autoRedirectToIdentity !== undefined ? { auto_redirect_to_identity: changes.autoRedirectToIdentity } : {}),
      },
    });
    return this.parseAccessAppRecord(updated, {
      id: aId,
      ...(name !== undefined ? { name } : {}),
      ...(domain !== undefined ? { domain } : {}),
    });
  }

  /**
   * Has the sign-in of an app stand in front of one more name, or no longer. Says whether that changed anything.
   *
   * What the browser gets for the sign-in counts at all of these names, so no page may read it. And Cloudflare would lead
   * every sign-in through all of them at once, where a single one that is gone would keep the person out of the others.
   */
  async setAccessForName(accountId: string, appId: string, hostname: string, isAsked: boolean): Promise<boolean> {
    const accId = assertCloudflareSlug(accountId, 'accountId');
    const aId = assertCloudflareSlug(appId, 'appId');
    const name = assertValidHostname(hostname);
    const app = await this.readRawAccessApplication(accId, aId);
    const { self_hosted_domains: _older, ...settings } = writableAppFields(app);
    void _older;
    const isName = (entry: unknown): boolean => nameOfPlace(entry) === name;
    const places = placesOfApp(app);
    const wasAsked = places.some(isName);
    const safe = { http_only_cookie_attribute: true, eager_redirect_cookie_setting: false };
    if (wasAsked === isAsked && (!isAsked || Object.entries(safe).every(([key, value]) => settings[key] === value))) return false;
    const updated = await this.request<RawAccessApp>(`/accounts/${accId}/access/apps/${aId}`, {
      method: 'PUT',
      body: {
        ...settings,
        ...(isAsked ? safe : {}),
        destinations: wasAsked === isAsked ? places : isAsked ? [...places, { type: 'public', uri: name }] : places.filter((entry) => !isName(entry)),
      },
    });
    if (isAsked && !(Array.isArray(updated.destinations) && updated.destinations.some(isName))) {
      throw new CloudflareControlPlaneError(`Cloudflare did not take ${shownHostname(name)} into its sign-in`, 'CLOUDFLARE_MALFORMED_RESPONSE', 502);
    }
    return wasAsked !== isAsked;
  }

  /** Whether Cloudflare asks for the sign-in of this app at the name. */
  async isAskedAt(accountId: string, appId: string, hostname: string): Promise<boolean> {
    const name = normalizeHostname(hostname);
    try {
      const app = await this.readRawAccessApplication(assertCloudflareSlug(accountId, 'accountId'), assertCloudflareSlug(appId, 'appId'));
      return placesOfApp(app).map(nameOfPlace).some((place) => place === name || (place.startsWith('*.') && name.endsWith(place.slice(1))));
    } catch (err) {
      if (err instanceof CloudflareControlPlaneError && err.status === 404) return false;
      throw err;
    }
  }

  async createAccessApplication(accountId: string, input: CloudflareAccessAppInput): Promise<CloudflareAccessAppRecord> {
    const accId = assertCloudflareSlug(accountId, 'accountId');
    const domain = assertValidAccessDomain(input.domain);
    const name = cleanString(input.name);
    if (!name || name.length > 128) {
      throw nameNeeded('A sign-in at Cloudflare', 128, 'CLOUDFLARE_ACCESS_APP_INVALID');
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
    const domain = assertValidAccessDomain(input.domain);
    const name = cleanString(input.name);
    if (!name || name.length > 128) {
      throw nameNeeded('A sign-in at Cloudflare', 128, 'CLOUDFLARE_ACCESS_APP_INVALID');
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
          ...input.otherSettings,
          name,
          domain,
          type: input.type ?? input.otherSettings?.['type'] ?? 'self_hosted',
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
    const rows = redactAccessPolicyResult(await this.readRawAccessPolicies(accId, aId), this.secretList());
    return rows.map((p) => shownAccessPolicy(toAccessPolicyRecord(p)));
  }

  private async readRawAccessPolicies(accId: string, aId: string): Promise<RawAccessPolicy[]> {
    return this.requestPaginated<RawAccessPolicy>(
      `/accounts/${accId}/access/apps/${aId}/policies`,
      { preserveSecretsInResult: true },
    );
  }

  /** The policies of an app with all of their settings, unmasked: only for changing them and sending them back, never to show or log. */
  async readAccessPolicies(accountId: string, appId: string): Promise<CloudflareAccessPolicyRecord[]> {
    const rows = await this.readRawAccessPolicies(
      assertCloudflareSlug(accountId, 'accountId'),
      assertCloudflareSlug(appId, 'appId'),
    );
    return rows.map((p) => ({ ...toAccessPolicyRecord(p), ...otherSettingsOf(p, ACCESS_POLICY_FIELDS) }));
  }

  /**
   * A reusable policy belongs to the account and any number of apps can use it, so it is read, changed and deleted at
   * the account's own address. Undefined if this is a policy of one app only.
   */
  private async readReusablePolicy(accId: string, polId: string): Promise<RawAccessPolicy | undefined> {
    try {
      return await this.request<RawAccessPolicy>(`/accounts/${accId}/access/policies/${polId}`, { preserveSecretsInResult: true });
    } catch (err) {
      if (err instanceof CloudflareControlPlaneError && (err.status === 404 || err.status === 403)) return undefined;
      throw err;
    }
  }

  /** `known` is what Cloudflare said about the policy, which doesn't always name whether it is reusable. */
  private async isReusablePolicy(accId: string, polId: string, known?: { readonly reusable?: boolean | undefined }): Promise<boolean> {
    return known?.reusable ?? (await this.readReusablePolicy(accId, polId)) !== undefined;
  }

  /** Sends the policies of an app back with `change` made to them. An app's own policies go whole, the reusable ones as links. */
  private async changePoliciesOfApp(
    accId: string,
    aId: string,
    change: (policies: readonly RawAccessPolicy[]) => readonly RawAccessPolicy[],
  ): Promise<void> {
    const before = await this.readRawAccessPolicies(accId, aId);
    const after = change(before);
    if (after.length === before.length && after.every((p, i) => p === before[i])) return;
    const app = await this.readRawAccessApplication(accId, aId);
    const policies: unknown[] = [];
    for (const p of after) {
      const reusable = await this.isReusablePolicy(accId, String(p.id ?? ''), p);
      policies.push({ ...(reusable ? { precedence: p.precedence } : writableFields(p)), id: p.id });
    }
    await this.request(`/accounts/${accId}/access/apps/${aId}`, { method: 'PUT', body: { ...writableAppFields(app), policies } });
  }

  async isReusable(accountId: string, policy: Pick<CloudflareAccessPolicyRecord, 'id' | 'reusable'>): Promise<boolean> {
    return this.isReusablePolicy(assertCloudflareSlug(accountId, 'accountId'), assertCloudflareSlug(policy.id, 'policyId'), policy);
  }

  /** Has an app use these reusable policies as well, each at its place among the others. */
  async addReusablePolicies(
    accountId: string,
    appId: string,
    added: readonly Pick<CloudflareAccessPolicyRecord, 'id' | 'precedence'>[],
  ): Promise<void> {
    await this.changePoliciesOfApp(assertCloudflareSlug(accountId, 'accountId'), assertCloudflareSlug(appId, 'appId'), (policies) => [
      ...policies,
      ...added.filter(({ id }) => !policies.some((p) => p.id === id)).map(({ id, precedence }) => ({ id, reusable: true, ...(precedence !== undefined ? { precedence } : {}) })),
    ]);
  }

  /** One policy with all of its settings, unmasked: only for changing it and sending it back, never to show or log. */
  async readAccessPolicy(accountId: string, appId: string, policyId: string): Promise<CloudflareAccessPolicyRecord> {
    const accId = assertCloudflareSlug(accountId, 'accountId');
    const aId = assertCloudflareSlug(appId, 'appId');
    const polId = assertCloudflareSlug(policyId, 'policyId');
    const p = await this.request<RawAccessPolicy>(
      `/accounts/${accId}/access/apps/${aId}/policies/${polId}`,
      { preserveSecretsInResult: true },
    );
    if (!p.name || !p.decision || !Array.isArray(p.include)) {
      throw new CloudflareControlPlaneError(
        'Cloudflare sent only a part of who gets in, so it was left as it is. Try again later.',
        'CLOUDFLARE_MALFORMED_RESPONSE',
        502,
      );
    }
    return {
      ...toAccessPolicyRecord({ ...p, reusable: await this.isReusablePolicy(accId, polId, p) }, { id: polId }),
      ...otherSettingsOf(p, ACCESS_POLICY_FIELDS),
    };
  }

  async createAccessPolicy(
    accountId: string,
    appId: string,
    input: CloudflareAccessPolicyInput,
  ): Promise<CloudflareAccessPolicyRecord> {
    const accId = assertCloudflareSlug(accountId, 'accountId');
    const aId = assertCloudflareSlug(appId, 'appId');
    const rawP = await this.request<RawAccessPolicy>(`/accounts/${accId}/access/apps/${aId}/policies`, {
      method: 'POST',
      preserveSecretsInResult: true,
      body: accessPolicyBody(input),
    });
    return shownAccessPolicy(toAccessPolicyRecord(redactAccessPolicyResult(rawP, this.secretList()), { input }));
  }

  /** Replaces the whole policy: `input` needs the `otherSettings` that were read with it, or they are gone. */
  async updateAccessPolicy(
    accountId: string,
    appId: string,
    policyId: string,
    input: CloudflareAccessPolicyInput,
    current?: Pick<CloudflareAccessPolicyRecord, 'reusable' | 'precedence'>,
  ): Promise<CloudflareAccessPolicyRecord> {
    const accId = assertCloudflareSlug(accountId, 'accountId');
    const aId = assertCloudflareSlug(appId, 'appId');
    const polId = assertCloudflareSlug(policyId, 'policyId');
    const reusable = await this.isReusablePolicy(accId, polId, current);
    const { precedence, ...settings } = input;
    const rawP = await this.request<RawAccessPolicy>(
      reusable ? `/accounts/${accId}/access/policies/${polId}` : `/accounts/${accId}/access/apps/${aId}/policies/${polId}`,
      {
        method: 'PUT',
        preserveSecretsInResult: true,
        body: accessPolicyBody(reusable ? settings : input),
      },
    );
    // The place of a reusable policy among the others belongs to the app, not to the policy.
    if (reusable && precedence !== undefined && precedence !== current?.precedence) {
      await this.changePoliciesOfApp(accId, aId, (policies) => policies.map((p) => (p.id === polId ? { ...p, precedence } : p)));
    }
    return shownAccessPolicy(toAccessPolicyRecord(
      redactAccessPolicyResult({ ...rawP, ...(reusable ? { reusable, ...(precedence !== undefined ? { precedence } : {}) } : {}) }, this.secretList()),
      { id: polId, input },
    ));
  }

  /**
   * Deletes a policy of an app. A reusable one is taken out of the app, and deleted unless other apps still use it:
   * `usedByOtherApps` says how many do.
   */
  async deleteAccessPolicy(
    accountId: string,
    appId: string,
    policyId: string,
    known?: Pick<CloudflareAccessPolicyRecord, 'reusable'>,
  ): Promise<{ readonly usedByOtherApps: number }> {
    const accId = assertCloudflareSlug(accountId, 'accountId');
    const aId = assertCloudflareSlug(appId, 'appId');
    const polId = assertCloudflareSlug(policyId, 'policyId');
    const reusable = known?.reusable === false ? undefined : await this.readReusablePolicy(accId, polId);
    if (!reusable) {
      await this.request(`/accounts/${accId}/access/apps/${aId}/policies/${polId}`, { method: 'DELETE' });
      return { usedByOtherApps: 0 };
    }
    let usedHere = false;
    await this.changePoliciesOfApp(accId, aId, (policies) => {
      usedHere = policies.some((p) => p.id === polId);
      return policies.filter((p) => p.id !== polId);
    });
    const usedByOtherApps = (await this.readReusablePolicy(accId, polId))?.app_count ?? 0;
    if (usedByOtherApps === 0) {
      await this.request(`/accounts/${accId}/access/policies/${polId}`, { method: 'DELETE' });
    } else if (!usedHere) {
      throw new CloudflareControlPlaneError(
        `This Access application doesn't use that policy, other ones do (${usedByOtherApps}). Nothing was changed.`,
        'CLOUDFLARE_ACCESS_POLICY_NOT_IN_APP',
        409,
      );
    }
    return { usedByOtherApps };
  }

  async listAccessServiceTokens(accountId: string): Promise<CloudflareAccessServiceTokenRecord[]> {
    const accId = assertCloudflareSlug(accountId, 'accountId');
    const rows = await this.requestPaginated<{ id?: string; name?: string; client_id?: string; duration?: string; expires_at?: string }>(
      `/accounts/${accId}/access/service_tokens`,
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
      throw nameNeeded('A service token', 128, 'CLOUDFLARE_ACCESS_TOKEN_INVALID');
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
      throw nameNeeded('A KV namespace', 128, 'CLOUDFLARE_KV_INVALID');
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
    const perPage = 100;
    const collected = new Map<string, { readonly name?: string; readonly creation_date?: string }>();
    let cursor: string | undefined;

    while (true) {
      const { result, resultInfo } = await this.requestRaw<{ buckets?: Array<{ name?: string; creation_date?: string }> }>(
        `/accounts/${id}/r2/buckets`,
        {
          method: 'GET',
          query: {
            per_page: perPage,
            ...(cursor ? { cursor } : {}),
          },
          preserveSecretsInResult: true,
        },
      );
      const hasNew = addNewRows(collected, Array.isArray(result.buckets) ? result.buckets : []);
      cursor = typeof resultInfo?.cursor === 'string' ? resultInfo.cursor.trim() : '';
      if (!hasNew || !cursor) break;
    }

    return this.masked([...collected.values()]).map((b) => ({
      name: String(b.name ?? ''),
      ...(typeof b.creation_date === 'string' ? { creationDate: b.creation_date } : {}),
    }));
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
      throw nameNeeded('A Secrets Store', 128, 'CLOUDFLARE_SECRETS_STORE_INVALID');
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
