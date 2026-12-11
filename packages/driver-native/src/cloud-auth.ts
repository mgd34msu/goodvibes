import { createHash, createHmac, createSign } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { redactLocalText } from '@goodvibes/redaction';
import {
  assertSafePublicHttpUrlResolved,
  assertSafeServiceBaseUrlResolved,
  readBoundedJsonStrict,
  type DnsLookupFn,
} from '@goodvibes/sandbox';
import { ProviderHttpError } from './retry.ts';

/**
 * Real Cloud & Subscription Auth implementations lifted from `main`:
 * 1. AWS SigV4 HMAC-SHA256 signing + Amazon Bedrock control-plane model & inference-profile listing
 * 2. Google ADC (authorized_user refresh token + service_account RS256 JWT) & Vertex Anthropic transform/listing
 * 3. OpenAI ChatGPT / Codex OAuth subscription auto-refresh (60s skew + 401/403 retry backstop + JWT account ID)
 * 4. GitHub Copilot multi-domain Device Flow + Session Exchange (`;proxy-ep=` allowlist + 403/404 direct fallback)
 */

export type CloudAuthFetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

// ---------------------------------------------------------------------------
// 1. AWS SigV4 Signing & Amazon Bedrock Control-Plane Model Listing
// ---------------------------------------------------------------------------

export interface AwsCredentials {
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly sessionToken?: string | undefined;
  readonly region: string;
  readonly service?: string | undefined;
}

function sha256Hex(data: string | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

function hmacSha256(key: string | Buffer, data: string): Buffer {
  return createHmac('sha256', key).update(data, 'utf8').digest();
}

function rfc3986Encode(str: string): string {
  return encodeURIComponent(str).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

const AWS_REGION_RE = /^[a-z0-9-]+$/i;

export function assertValidCloudRegion(region: string, label = 'region'): string {
  const clean = region.trim();
  if (!clean || !AWS_REGION_RE.test(clean)) {
    throw new Error(`Invalid ${label}: "${region}"`);
  }
  return clean.toLowerCase();
}

export function resolveBedrockRuntimeBaseUrl(region: string, mantle = false, override?: string): string {
  if (override?.trim()) return override.trim().replace(/\/$/, '');
  const safeRegion = assertValidCloudRegion(region, 'AWS region');
  return mantle
    ? `https://bedrock-mantle.${safeRegion}.api.aws/v1`
    : `https://bedrock-runtime.${safeRegion}.amazonaws.com/openai/v1`;
}

function safeDecodeSegment(seg: string): string {
  try {
    return decodeURIComponent(seg);
  } catch {
    return seg;
  }
}

function encodeCanonicalPath(pathname: string, doubleEncode: boolean): string {
  if (!pathname || pathname === '/') return '/';
  return pathname
    .split('/')
    .map((seg) => {
      const once = rfc3986Encode(safeDecodeSegment(seg));
      return doubleEncode ? rfc3986Encode(once) : once;
    })
    .join('/');
}

function asciiCompare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function encodeCanonicalQuery(searchParams: URLSearchParams): string {
  const pairs: Array<[string, string]> = [];
  for (const [k, v] of searchParams.entries()) {
    pairs.push([rfc3986Encode(k), rfc3986Encode(v)]);
  }
  pairs.sort((a, b) => asciiCompare(a[0], b[0]) || asciiCompare(a[1], b[1]));
  return pairs.map(([k, v]) => `${k}=${v}`).join('&');
}

export function formatAmzDate(date: Date): { readonly amzDate: string; readonly dateStamp: string } {
  const iso = date.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
  return { amzDate: iso, dateStamp: iso.slice(0, 8) };
}

/**
 * Pure AWS Signature Version 4 (`AWS4-HMAC-SHA256`) request signer for both
 * `bedrock` (control plane) and `bedrock-runtime` (inference).
 */
export function signAwsSigV4Request(input: {
  readonly method: string;
  readonly url: string;
  readonly service: string;
  readonly credentials: AwsCredentials;
  readonly body?: string | Uint8Array | undefined;
  readonly headers?: Readonly<Record<string, string>> | undefined;
  readonly now?: Date | undefined;
}): Record<string, string> {
  const parsed = new URL(input.url);
  const region = assertValidCloudRegion(input.credentials.region, 'AWS region');
  const { amzDate, dateStamp } = formatAmzDate(input.now ?? new Date());
  const payloadHash = sha256Hex(input.body ?? '');

  const normalizedHeaders = new Map<string, string>();
  for (const [k, v] of Object.entries(input.headers ?? {})) {
    normalizedHeaders.set(k.toLowerCase(), v.trim().replace(/\s+/g, ' '));
  }
  normalizedHeaders.set('host', parsed.host);
  normalizedHeaders.set('x-amz-date', amzDate);
  normalizedHeaders.set('x-amz-content-sha256', payloadHash);
  if (input.credentials.sessionToken) {
    normalizedHeaders.set('x-amz-security-token', input.credentials.sessionToken);
  }

  const sortedHeaderKeys = [...normalizedHeaders.keys()].sort();
  const canonicalHeaders = sortedHeaderKeys.map((k) => `${k}:${normalizedHeaders.get(k)!}\n`).join('');
  const signedHeaders = sortedHeaderKeys.join(';');

  const canonicalRequest = [
    input.method.toUpperCase(),
    encodeCanonicalPath(parsed.pathname, input.service !== 's3'),
    encodeCanonicalQuery(parsed.searchParams),
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n');

  const credentialScope = `${dateStamp}/${region}/${input.service}/aws4_request`;
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join('\n');

  const kDate = hmacSha256(`AWS4${input.credentials.secretAccessKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, region);
  const kService = hmacSha256(kRegion, input.service);
  const kSigning = hmacSha256(kService, 'aws4_request');
  const signature = hmacSha256(kSigning, stringToSign).toString('hex');

  const out: Record<string, string> = {};
  for (const [k, v] of normalizedHeaders.entries()) {
    if (k !== 'host') out[k] = v;
  }
  out['authorization'] = `AWS4-HMAC-SHA256 Credential=${input.credentials.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
  return out;
}

const BEDROCK_GEO_PREFIX = /^(?:global|us-gov|us|eu|apac|ap|jp|au|ca)\./;

export function bedrockInvocationRank(id: string, region: string): number {
  if (id.startsWith('global.')) return 0;
  const r = region.trim().toLowerCase();
  const geoMatch = BEDROCK_GEO_PREFIX.exec(id);
  if (!geoMatch) return 2;
  const geo = geoMatch[0].slice(0, -1).toLowerCase();
  if (r.startsWith('us-gov-')) {
    return geo === 'us-gov' ? 1 : 3;
  }
  if (geo === 'us-gov') return 3;
  if (geo === 'apac' || geo === 'ap' || geo === 'jp' || geo === 'au') {
    return r.startsWith('ap-') ? 1 : 3;
  }
  if (r.startsWith(`${geo}-`)) return 1;
  return 3;
}

export function normalizeBedrockModelAlias(rawId: string): string {
  return rawId
    .replace(BEDROCK_GEO_PREFIX, '')
    .replace(/^anthropic\./, '')
    .replace(/-v\d+(?::\d+)?$/, '')
    .replace(/-\d{8}$/, '');
}

export interface BedrockListedModel {
  readonly id: string;
  readonly alias: string;
  readonly invocationId: string;
  readonly rank: number;
}

/**
 * List active streaming Anthropic foundation models + system-defined inference profiles
 * from the Amazon Bedrock control plane using either Bearer token or SigV4 credentials.
 */
export async function listBedrockModels(options: {
  readonly region: string;
  readonly bearerToken?: string | undefined;
  readonly awsCredentials?: Omit<AwsCredentials, 'region'> | undefined;
  readonly controlPlaneBaseUrl?: string | undefined;
  readonly fetchImpl?: CloudAuthFetchLike | undefined;
  readonly dnsLookupFn?: DnsLookupFn | undefined;
  readonly now?: Date | undefined;
}): Promise<BedrockListedModel[]> {
  const fetchFn = options.fetchImpl ?? fetch;
  const safeRegion = assertValidCloudRegion(options.region, 'AWS region');
  const baseUrl = await assertSafeServiceBaseUrlResolved(
    options.controlPlaneBaseUrl ?? `https://bedrock.${safeRegion}.amazonaws.com`,
    'Bedrock control plane URL',
    { dnsLookupFn: options.dnsLookupFn },
  );

  const authHeadersFor = (url: string): Record<string, string> => {
    if (options.bearerToken) {
      return { Authorization: `Bearer ${options.bearerToken}`, Accept: 'application/json' };
    }
    if (options.awsCredentials) {
      return signAwsSigV4Request({
        method: 'GET',
        url,
        service: 'bedrock',
        credentials: { ...options.awsCredentials, region: safeRegion },
        headers: { accept: 'application/json' },
        now: options.now,
      });
    }
    throw new Error('Amazon Bedrock requires AWS_BEARER_TOKEN_BEDROCK or AWS_ACCESS_KEY_ID + AWS_SECRET_ACCESS_KEY');
  };

  const fmUrl = `${baseUrl}/foundation-models`;
  const fmRes = await fetchFn(fmUrl, { method: 'GET', headers: authHeadersFor(fmUrl), redirect: 'manual' });
  if (!fmRes.ok) {
    throw new ProviderHttpError(`Bedrock foundation-models returned HTTP ${fmRes.status}`, { statusCode: fmRes.status });
  }
  const fmJson = (await readBoundedJsonStrict(fmRes, 16 * 1024 * 1024, 'Bedrock foundation-models')) as {
    modelSummaries?: Array<{
      modelId?: string;
      providerName?: string;
      outputModalities?: string[];
      responseStreamingSupported?: boolean;
      modelLifecycle?: { status?: string };
    }>;
  };

  const activeFoundationIds = new Set<string>();
  const candidates = new Map<string, BedrockListedModel>();

  const registerCandidate = (invocationId: string): void => {
    const alias = normalizeBedrockModelAlias(invocationId);
    const rank = bedrockInvocationRank(invocationId, options.region);
    const existing = candidates.get(alias);
    if (!existing || rank < existing.rank) {
      candidates.set(alias, {
        id: `amazon-bedrock/${invocationId}`,
        alias,
        invocationId,
        rank,
      });
    }
  };

  for (const summary of fmJson.modelSummaries ?? []) {
    if (!summary.modelId) continue;
    if ((summary.providerName ?? '').toLowerCase() !== 'anthropic') continue;
    if (summary.modelLifecycle?.status && summary.modelLifecycle.status !== 'ACTIVE') continue;
    if (summary.outputModalities && !summary.outputModalities.includes('TEXT')) continue;
    if (summary.responseStreamingSupported === false) continue;
    activeFoundationIds.add(summary.modelId);
    registerCandidate(summary.modelId);
  }

  // Best-effort system-defined inference profiles (preferred when lower rank e.g. global.* / us.*)
  try {
    const ipUrl = `${baseUrl}/inference-profiles?typeEquals=SYSTEM_DEFINED&maxResults=1000`;
    const ipRes = await fetchFn(ipUrl, { method: 'GET', headers: authHeadersFor(ipUrl), redirect: 'manual' });
    if (ipRes.ok) {
      const ipJson = (await readBoundedJsonStrict(ipRes, 16 * 1024 * 1024, 'Bedrock inference-profiles')) as {
        inferenceProfileSummaries?: Array<{
          inferenceProfileId?: string;
          status?: string;
          models?: Array<{ modelArn?: string }>;
        }>;
      };
      for (const prof of ipJson.inferenceProfileSummaries ?? []) {
        if (!prof.inferenceProfileId || (prof.status && prof.status !== 'ACTIVE')) continue;
        const servesActive = (prof.models ?? []).some((m) => {
          const arn = m.modelArn ?? '';
          const idx = arn.indexOf('foundation-model/');
          const fmId = idx >= 0 ? arn.slice(idx + 'foundation-model/'.length) : arn;
          return activeFoundationIds.has(fmId);
        });
        if (servesActive) {
          registerCandidate(prof.inferenceProfileId);
        }
      }
    }
  } catch {
    // Inference profile listing is best-effort; foundation IDs remain valid
  }

  return [...candidates.values()].sort((a, b) => a.alias.localeCompare(b.alias));
}

// ---------------------------------------------------------------------------
// 2. Google Cloud ADC / OAuth Refresh & Vertex Anthropic
// ---------------------------------------------------------------------------

export const VERTEX_ANTHROPIC_VERSION = 'vertex-2023-10-16';
export const VERTEX_CLOUD_PLATFORM_SCOPE = 'https://www.googleapis.com/auth/cloud-platform';

export function resolveVertexBaseUrl(region: string, override?: string): string {
  if (override?.trim()) return override.trim().replace(/\/$/, '');
  const r = assertValidCloudRegion(region.trim() || 'global', 'Vertex region');
  if (r === 'global') return 'https://aiplatform.googleapis.com/v1';
  if (r === 'us') return 'https://aiplatform.us.rep.googleapis.com/v1';
  if (r === 'eu') return 'https://aiplatform.eu.rep.googleapis.com/v1';
  return `https://${r}-aiplatform.googleapis.com/v1`;
}

export function resolveWellKnownAdcPath(env: Readonly<Record<string, string | undefined>> = process.env): string {
  const explicit = env['GOOGLE_APPLICATION_CREDENTIALS']?.trim();
  if (explicit) return explicit;
  const gcloudDir = env['CLOUDSDK_CONFIG']?.trim() || join(homedir(), '.config', 'gcloud');
  return join(gcloudDir, 'application_default_credentials.json');
}

export function resolveVertexProjectId(env: Readonly<Record<string, string | undefined>> = process.env): string | undefined {
  return (
    env['ANTHROPIC_VERTEX_PROJECT_ID']?.trim()
    || env['GOOGLE_CLOUD_PROJECT']?.trim()
    || env['GOOGLE_CLOUD_PROJECT_ID']?.trim()
    || undefined
  );
}

interface AdcAuthorizedUser {
  readonly type: 'authorized_user';
  readonly client_id: string;
  readonly client_secret: string;
  readonly refresh_token: string;
  readonly quota_project_id?: string | undefined;
}

interface AdcServiceAccount {
  readonly type: 'service_account';
  readonly client_email: string;
  readonly private_key: string;
  readonly token_uri?: string | undefined;
  readonly project_id?: string | undefined;
}

interface AdcFileShape {
  readonly type?: string | undefined;
  readonly client_id?: string | undefined;
  readonly client_secret?: string | undefined;
  readonly refresh_token?: string | undefined;
  readonly quota_project_id?: string | undefined;
  readonly client_email?: string | undefined;
  readonly private_key?: string | undefined;
  readonly token_uri?: string | undefined;
  readonly project_id?: string | undefined;
}

function base64UrlEncode(input: string | Buffer): string {
  const buf = typeof input === 'string' ? Buffer.from(input, 'utf8') : input;
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function createServiceAccountJwtAssertion(sa: AdcServiceAccount, nowSec: number, audienceUrl: string): string {
  const header = base64UrlEncode(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const payload = base64UrlEncode(JSON.stringify({
    iss: sa.client_email,
    scope: VERTEX_CLOUD_PLATFORM_SCOPE,
    aud: audienceUrl,
    iat: nowSec,
    exp: nowSec + 3600,
  }));
  const signingInput = `${header}.${payload}`;
  const signer = createSign('RSA-SHA256');
  signer.update(signingInput, 'utf8');
  const sig = base64UrlEncode(signer.sign(sa.private_key));
  return `${signingInput}.${sig}`;
}

export interface VertexAccessToken {
  readonly accessToken: string;
  readonly expiresAt: number;
  readonly projectId?: string | undefined;
}

export class GoogleVertexAuthManager {
  private cached: { readonly token: VertexAccessToken; readonly adcStamp: string } | null = null;
  private inflight: Promise<VertexAccessToken> | null = null;

  constructor(private readonly options?: {
    readonly env?: Readonly<Record<string, string | undefined>> | undefined;
    readonly adcPath?: string | undefined;
    readonly tokenEndpoint?: string | undefined;
    readonly fetchImpl?: CloudAuthFetchLike | undefined;
    readonly dnsLookupFn?: DnsLookupFn | undefined;
    readonly now?: (() => number) | undefined;
  }) {}

  invalidate(): void {
    this.cached = null;
  }

  private getAdcStamp(adcPath: string): string {
    try {
      const st = statSync(adcPath);
      return `${adcPath}:${st.mtimeMs}:${st.size}`;
    } catch {
      return adcPath;
    }
  }

  async getAccessToken(explicitToken?: string): Promise<VertexAccessToken> {
    const env = this.options?.env ?? process.env;
    const now = (this.options?.now ?? Date.now)();
    if (explicitToken?.trim()) {
      return {
        accessToken: explicitToken.trim(),
        expiresAt: now + 3_600_000,
        projectId: resolveVertexProjectId(env),
      };
    }
    const adcPath = this.options?.adcPath ?? resolveWellKnownAdcPath(env);
    const stamp = this.getAdcStamp(adcPath);
    if (this.cached && this.cached.adcStamp === stamp && this.cached.token.expiresAt - 60_000 > now) {
      return this.cached.token;
    }
    if (this.inflight) return this.inflight;

    this.inflight = this.refreshFromAdc(env, adcPath, stamp, now).finally(() => {
      this.inflight = null;
    });
    return this.inflight;
  }

  private async refreshFromAdc(
    env: Readonly<Record<string, string | undefined>>,
    adcPath: string,
    adcStamp: string,
    now: number,
  ): Promise<VertexAccessToken> {
    if (!existsSync(adcPath)) {
      throw new Error(`Google ADC credentials file not found at "${adcPath}" and no GOOGLE_VERTEX_ACCESS_TOKEN set`);
    }
    const raw = JSON.parse(readFileSync(adcPath, 'utf8')) as AdcFileShape;
    const fetchFn = this.options?.fetchImpl ?? fetch;

    const rawTokenUrl = this.options?.tokenEndpoint
      ?? (raw.type === 'service_account' && raw.token_uri ? raw.token_uri : 'https://oauth2.googleapis.com/token');
    // Validate external token_uri strictly via public HTTPS SSRF check; allow explicit test override via service base check
    let validatedTokenUrl: string;
    if (this.options?.tokenEndpoint) {
      validatedTokenUrl = await assertSafeServiceBaseUrlResolved(rawTokenUrl, 'Google OAuth token endpoint', {
        dnsLookupFn: this.options?.dnsLookupFn,
      });
    } else {
      const parsed = await assertSafePublicHttpUrlResolved(rawTokenUrl, this.options?.dnsLookupFn);
      if (parsed.protocol !== 'https:') {
        throw new Error(`Google ADC token_uri must use https:// (got ${parsed.protocol})`);
      }
      validatedTokenUrl = parsed.toString();
    }

    const form = new URLSearchParams();
    let projectId = resolveVertexProjectId(env);

    if (raw.type === 'authorized_user' && raw.client_id && raw.client_secret && raw.refresh_token) {
      form.set('grant_type', 'refresh_token');
      form.set('client_id', raw.client_id);
      form.set('client_secret', raw.client_secret);
      form.set('refresh_token', raw.refresh_token);
      projectId = projectId ?? raw.quota_project_id;
    } else if (raw.type === 'service_account' && raw.client_email && raw.private_key) {
      const assertion = createServiceAccountJwtAssertion(raw as AdcServiceAccount, Math.floor(now / 1000), validatedTokenUrl);
      form.set('grant_type', 'urn:ietf:params:oauth:grant-type:jwt-bearer');
      form.set('assertion', assertion);
      projectId = projectId ?? raw.project_id;
    } else {
      throw new Error(`Unsupported Google ADC credential type "${String(raw.type ?? 'unknown')}"`);
    }

    const res = await fetchFn(validatedTokenUrl, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
    });
    if (!res.ok) {
      throw new ProviderHttpError(`Google OAuth token exchange failed (HTTP ${res.status})`, { statusCode: res.status });
    }
    const json = (await readBoundedJsonStrict(res, 1024 * 1024, 'Google OAuth token')) as {
      access_token?: unknown;
      expires_in?: unknown;
    };
    if (typeof json.access_token !== 'string' || !json.access_token) {
      throw new Error('Google OAuth token response missing access_token');
    }
    const expiresInSec = typeof json.expires_in === 'number' && Number.isFinite(json.expires_in) ? json.expires_in : 3600;
    const token: VertexAccessToken = {
      accessToken: json.access_token,
      expiresAt: now + expiresInSec * 1000,
      ...(projectId ? { projectId } : {}),
    };
    this.cached = { token, adcStamp };
    return token;
  }
}

export function buildVertexAnthropicUrl(input: {
  readonly baseUrl: string;
  readonly projectId: string;
  readonly region: string;
  readonly model: string;
  readonly stream: boolean;
}): string {
  const cleanModel = input.model.replace(/^anthropic-vertex\//i, '');
  const safeRegion = assertValidCloudRegion(input.region, 'Vertex region');
  const action = input.stream ? 'streamRawPredict' : 'rawPredict';
  return `${input.baseUrl.replace(/\/$/, '')}/projects/${encodeURIComponent(input.projectId)}/locations/${encodeURIComponent(safeRegion)}/publishers/anthropic/models/${encodeURIComponent(cleanModel)}:${action}`;
}

export async function listVertexAnthropicModels(options: {
  readonly region: string;
  readonly accessToken: string;
  readonly baseUrlOverride?: string | undefined;
  readonly fetchImpl?: CloudAuthFetchLike | undefined;
  readonly dnsLookupFn?: DnsLookupFn | undefined;
}): Promise<string[]> {
  const fetchFn = options.fetchImpl ?? fetch;
  const baseUrl = await assertSafeServiceBaseUrlResolved(
    resolveVertexBaseUrl(options.region, options.baseUrlOverride),
    'Vertex AI base URL',
    { dnsLookupFn: options.dnsLookupFn },
  );
  const res = await fetchFn(`${baseUrl}/publishers/anthropic/models`, {
    method: 'GET',
    headers: { Authorization: `Bearer ${options.accessToken}`, Accept: 'application/json' },
    redirect: 'manual',
  });
  if (!res.ok) {
    throw new ProviderHttpError(`Vertex model listing returned HTTP ${res.status}`, { statusCode: res.status });
  }
  const json = (await readBoundedJsonStrict(res, 8 * 1024 * 1024, 'Vertex models')) as {
    publisherModels?: Array<{ name?: string }>;
  };
  const seen = new Set<string>();
  for (const item of json.publisherModels ?? []) {
    if (!item.name) continue;
    const clean = item.name.replace(/^publishers\/anthropic\/models\//, '').replace(/@.*$/, '');
    if (clean) seen.add(`anthropic-vertex/${clean}`);
  }
  return [...seen].sort();
}

// ---------------------------------------------------------------------------
// 3. OpenAI ChatGPT / Codex OAuth Subscription Auto-Refresh
// ---------------------------------------------------------------------------

export const OPENAI_CODEX_OAUTH_CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann';
export const OPENAI_CODEX_TOKEN_URL = 'https://auth.openai.com/oauth/token';
export const SUBSCRIPTION_EXPIRY_SKEW_MS = 60_000;

export interface CodexTokenBundle {
  readonly accessToken: string;
  readonly refreshToken?: string | undefined;
  readonly expiresAt?: number | undefined;
}

export function extractChatGptAccountId(jwt: string): string | undefined {
  const parts = jwt.split('.');
  if (parts.length < 2 || !parts[1]) return undefined;
  try {
    const padded = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const decoded = JSON.parse(Buffer.from(padded, 'base64').toString('utf8')) as Record<string, unknown>;
    const authClaim = decoded['https://api.openai.com/auth'];
    if (authClaim && typeof authClaim === 'object') {
      const acct = (authClaim as Record<string, unknown>)['chatgpt_account_id'];
      if (typeof acct === 'string' && acct.trim()) return acct.trim();
    }
  } catch {
    // Non-JWT or malformed payload
  }
  return undefined;
}

export function extractJwtExpiryMs(jwt: string): number | undefined {
  const parts = jwt.split('.');
  if (parts.length < 2 || !parts[1]) return undefined;
  try {
    const padded = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const decoded = JSON.parse(Buffer.from(padded, 'base64').toString('utf8')) as { exp?: unknown };
    if (typeof decoded.exp === 'number' && Number.isFinite(decoded.exp)) {
      return decoded.exp * 1000;
    }
  } catch {
    // ignore
  }
  return undefined;
}

export type CodexRefreshOutcome =
  | { readonly status: 'refreshed'; readonly bundle: CodexTokenBundle }
  | { readonly status: 'session-dead'; readonly reason: string }
  | { readonly status: 'unavailable'; readonly reason: string };

export class OpenAiCodexAuthManager {
  private current: { readonly sourceKey: string; readonly initialAccessToken: string; readonly bundle: CodexTokenBundle } | null = null;
  private inflight: Promise<CodexRefreshOutcome> | null = null;

  constructor(private readonly options?: {
    readonly tokenUrl?: string | undefined;
    readonly clientId?: string | undefined;
    readonly fetchImpl?: CloudAuthFetchLike | undefined;
    readonly dnsLookupFn?: DnsLookupFn | undefined;
    readonly onTokensUpdated?: ((bundle: CodexTokenBundle) => void) | undefined;
    readonly now?: (() => number) | undefined;
  }) {}

  private sourceKeyFor(stored: CodexTokenBundle): string {
    return `${stored.accessToken}\0${stored.refreshToken ?? ''}`;
  }

  /** Pre-send resolution: silently refreshes when within 60s of expiry; invalidates cache if stored credentials rotated. */
  async resolveFreshToken(stored: CodexTokenBundle): Promise<CodexTokenBundle> {
    const key = this.sourceKeyFor(stored);
    const active = this.current && (this.current.sourceKey === key || this.current.bundle.accessToken === stored.accessToken)
      ? this.current.bundle
      : stored;
    if (this.current && this.current.sourceKey !== key && this.current.bundle.accessToken !== stored.accessToken) {
      this.current = null;
    }
    const now = (this.options?.now ?? Date.now)();
    const expiresAt = active.expiresAt ?? extractJwtExpiryMs(active.accessToken);
    if (!expiresAt || now + SUBSCRIPTION_EXPIRY_SKEW_MS < expiresAt) {
      return active;
    }
    if (!active.refreshToken) return active;
    const refreshed = await this.refresh(key, active.accessToken, active);
    if (refreshed.status === 'refreshed') return refreshed.bundle;
    return active;
  }

  /** Post-401/403 backstop distinguishing refreshed vs revoked session-dead vs transient unavailable. */
  async refreshAfterRejection(rejectedAccessToken: string, stored: CodexTokenBundle): Promise<CodexRefreshOutcome> {
    const key = this.sourceKeyFor(stored);
    if (
      this.current
      && this.current.bundle.accessToken !== rejectedAccessToken
      && (this.current.sourceKey === key || this.current.initialAccessToken === rejectedAccessToken)
    ) {
      return { status: 'refreshed', bundle: this.current.bundle };
    }
    const active = this.current
      && (this.current.sourceKey === key || this.current.bundle.accessToken === rejectedAccessToken)
      ? this.current.bundle
      : stored;
    if (!active.refreshToken) {
      return { status: 'session-dead', reason: 'No refresh token available for OpenAI Codex subscription' };
    }
    return this.refresh(key, rejectedAccessToken, active);
  }

  private async refresh(sourceKey: string, initialAccessToken: string, bundle: CodexTokenBundle): Promise<CodexRefreshOutcome> {
    if (this.inflight) return this.inflight;
    this.inflight = this.doRefresh(sourceKey, initialAccessToken, bundle).finally(() => {
      this.inflight = null;
    });
    return this.inflight;
  }

  private async doRefresh(sourceKey: string, initialAccessToken: string, bundle: CodexTokenBundle): Promise<CodexRefreshOutcome> {
    const fetchFn = this.options?.fetchImpl ?? fetch;
    const rawTokenUrl = this.options?.tokenUrl ?? OPENAI_CODEX_TOKEN_URL;
    let validatedUrl: string;
    try {
      if (this.options?.tokenUrl) {
        validatedUrl = await assertSafeServiceBaseUrlResolved(rawTokenUrl, 'OpenAI OAuth tokenUrl', {
          dnsLookupFn: this.options?.dnsLookupFn,
        });
      } else {
        const parsed = await assertSafePublicHttpUrlResolved(rawTokenUrl, this.options?.dnsLookupFn);
        if (parsed.protocol !== 'https:') throw new Error('OpenAI OAuth tokenUrl must use https://');
        validatedUrl = parsed.toString();
      }
    } catch (err) {
      return { status: 'unavailable', reason: err instanceof Error ? err.message : String(err) };
    }

    const form = new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: bundle.refreshToken ?? '',
      client_id: this.options?.clientId ?? OPENAI_CODEX_OAUTH_CLIENT_ID,
    });
    let res: Response;
    try {
      res = await fetchFn(validatedUrl, {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(15_000),
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
        body: form.toString(),
      });
    } catch (err) {
      return { status: 'unavailable', reason: err instanceof Error ? err.message : String(err) };
    }

    if (res.status === 400 || res.status === 401 || res.status === 403) {
      const rawBody = await res.text().catch(() => '');
      const safeBody = redactLocalText(rawBody, [bundle.accessToken, ...(bundle.refreshToken ? [bundle.refreshToken] : [])]);
      return { status: 'session-dead', reason: `OpenAI subscription sign-in has ended (${res.status}): ${safeBody.slice(0, 200)}` };
    }
    if (!res.ok) {
      return { status: 'unavailable', reason: `OpenAI OAuth token endpoint returned HTTP ${res.status}` };
    }
    const json = (await readBoundedJsonStrict(res, 1024 * 1024, 'OpenAI OAuth refresh')) as {
      access_token?: unknown;
      refresh_token?: unknown;
      expires_in?: unknown;
    };
    if (typeof json.access_token !== 'string' || !json.access_token) {
      return { status: 'unavailable', reason: 'OpenAI OAuth refresh missing access_token' };
    }
    const now = (this.options?.now ?? Date.now)();
    const expiresAt = typeof json.expires_in === 'number' && Number.isFinite(json.expires_in)
      ? now + json.expires_in * 1000
      : extractJwtExpiryMs(json.access_token);
    const updated: CodexTokenBundle = {
      accessToken: json.access_token,
      refreshToken: typeof json.refresh_token === 'string' && json.refresh_token ? json.refresh_token : bundle.refreshToken,
      ...(expiresAt !== undefined ? { expiresAt } : {}),
    };
    this.current = { sourceKey, initialAccessToken, bundle: updated };
    this.options?.onTokensUpdated?.(updated);
    return { status: 'refreshed', bundle: updated };
  }
}

// ---------------------------------------------------------------------------
// 4. GitHub Copilot Multi-Domain Device Flow & Session Exchange
// ---------------------------------------------------------------------------

export const DEFAULT_COPILOT_OAUTH_CLIENT_ID = 'Iv1.b507a08c87ecfe98';
export const COPILOT_SESSION_EXPIRY_MARGIN_MS = 300_000;
export const COPILOT_DIRECT_SESSION_WINDOW_MS = 1_800_000;
const COPILOT_DIRECT_TOKEN_STATUSES = new Set([403, 404]);
const FORBIDDEN_GITHUB_DOMAIN_SUFFIXES = ['.localhost', '.local', '.localdomain', '.internal', '.arpa', '.lan', '.intranet'];

const VALID_GITHUB_DOMAIN_RE = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;

export function normalizeGitHubDomain(raw?: string): string {
  const domain = (raw?.trim() || 'github.com')
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/\/.*$/, '')
    .replace(/\.+$/, '');
  if (!domain || !VALID_GITHUB_DOMAIN_RE.test(domain) || domain === 'localhost') {
    throw new Error(`Invalid GitHub domain: "${raw ?? ''}"`);
  }
  if (FORBIDDEN_GITHUB_DOMAIN_SUFFIXES.some((s) => domain.endsWith(s))) {
    throw new Error(`Disallowed local/internal GitHub domain: "${domain}"`);
  }
  return domain;
}

export function resolveCopilotDomainEndpoints(rawDomain?: string): {
  readonly domain: string;
  readonly tokenUrl: string;
  readonly accountUrl: string;
  readonly defaultApiBase: string;
} {
  const domain = normalizeGitHubDomain(rawDomain);
  if (domain === 'github.com') {
    return {
      domain,
      tokenUrl: 'https://api.github.com/copilot_internal/v2/token',
      accountUrl: 'https://api.github.com/copilot_internal/user',
      defaultApiBase: 'https://api.individual.githubcopilot.com',
    };
  }
  if (domain.endsWith('.ghe.com')) {
    return {
      domain,
      tokenUrl: `https://api.${domain}/copilot_internal/v2/token`,
      accountUrl: `https://api.${domain}/copilot_internal/user`,
      defaultApiBase: `https://copilot-api.${domain}`,
    };
  }
  return {
    domain,
    tokenUrl: `https://${domain}/api/v3/copilot_internal/v2/token`,
    accountUrl: `https://${domain}/api/v3/copilot_internal/user`,
    defaultApiBase: `https://copilot-api.${domain}`,
  };
}

export function isAllowedCopilotApiHost(hostname: string, domain: string): boolean {
  const h = hostname.trim().toLowerCase();
  if (!h || !VALID_GITHUB_DOMAIN_RE.test(h)) return false;
  if (h === 'api.githubcopilot.com' || h.endsWith('.githubcopilot.com')) return true;
  if (domain !== 'github.com' && (h === `copilot-api.${domain}` || h.endsWith(`.${domain}`))) return true;
  return false;
}

export function extractCopilotProxyEndpoint(token: string, domain: string): string | undefined {
  const match = /(?:^|;)proxy-ep=([^;\s]+)/i.exec(token);
  if (!match?.[1]) return undefined;
  const raw = match[1].trim();
  let parsed: URL;
  try {
    parsed = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
  } catch {
    return undefined;
  }
  if (
    (parsed.protocol !== 'https:' && parsed.protocol !== 'http:')
    || parsed.username !== ''
    || parsed.password !== ''
    || parsed.port !== ''
    || parsed.search !== ''
    || parsed.hash !== ''
    || (parsed.pathname !== '' && parsed.pathname !== '/')
  ) {
    return undefined;
  }
  const host = parsed.hostname.toLowerCase().replace(/^proxy\./i, 'api.');
  if (!isAllowedCopilotApiHost(host, domain)) return undefined;
  return `https://${host}`;
}

export interface CopilotSessionCredentials {
  readonly token: string;
  readonly apiBaseUrl: string;
  readonly expiresAt: number;
  readonly direct: boolean;
}

export class GitHubCopilotSessionManager {
  private cached: { readonly sourceKey: string; readonly session: CopilotSessionCredentials } | null = null;

  constructor(private readonly options?: {
    readonly fetchImpl?: CloudAuthFetchLike | undefined;
    readonly dnsLookupFn?: DnsLookupFn | undefined;
    readonly now?: (() => number) | undefined;
  }) {}

  parseSourceCredential(raw: string): { readonly token: string; readonly domain: string } {
    const trimmed = raw.trim();
    if (trimmed.startsWith('{')) {
      try {
        const parsed = JSON.parse(trimmed) as { token?: unknown; domain?: unknown };
        if (typeof parsed.token === 'string' && parsed.token.trim()) {
          return {
            token: parsed.token.trim(),
            domain: normalizeGitHubDomain(typeof parsed.domain === 'string' ? parsed.domain : undefined),
          };
        }
      } catch {
        // Treat as raw token
      }
    }
    return { token: trimmed, domain: 'github.com' };
  }

  async resolveSession(rawSource: string): Promise<CopilotSessionCredentials> {
    const { token: sourceToken, domain } = this.parseSourceCredential(rawSource);
    const now = (this.options?.now ?? Date.now)();
    const cacheKey = `${domain}:${sourceToken}`;

    if (sourceToken.startsWith('tid=')) {
      const proxyBase = extractCopilotProxyEndpoint(sourceToken, domain);
      return {
        token: sourceToken,
        apiBaseUrl: proxyBase ?? resolveCopilotDomainEndpoints(domain).defaultApiBase,
        expiresAt: now + COPILOT_DIRECT_SESSION_WINDOW_MS,
        direct: false,
      };
    }

    if (
      this.cached
      && this.cached.sourceKey === cacheKey
      && this.cached.session.expiresAt - COPILOT_SESSION_EXPIRY_MARGIN_MS > now
    ) {
      return this.cached.session;
    }

    const fetchFn = this.options?.fetchImpl ?? fetch;
    const endpoints = resolveCopilotDomainEndpoints(domain);
    const tokenUrl = (await assertSafePublicHttpUrlResolved(endpoints.tokenUrl, this.options?.dnsLookupFn)).toString();
    const commonHeaders = {
      Authorization: `Bearer ${sourceToken}`,
      Accept: 'application/json',
      'Editor-Version': 'GoodVibes/4.0.0',
      'User-Agent': 'GoodVibes/4.0.0',
      'X-Github-Api-Version': '2025-04-01',
    };

    const res = await fetchFn(tokenUrl, { method: 'GET', headers: commonHeaders, redirect: 'manual' });
    if (res.ok) {
      const json = (await readBoundedJsonStrict(res, 1024 * 1024, 'Copilot session exchange')) as {
        token?: unknown;
        expires_at?: unknown;
        endpoints?: { api?: unknown };
      };
      if (typeof json.token !== 'string' || !json.token) {
        throw new Error('GitHub Copilot token exchange response missing token');
      }
      const rawExp = typeof json.expires_at === 'number' ? json.expires_at : Math.floor(now / 1000) + 1800;
      const expiresAt = rawExp < 1e11 ? rawExp * 1000 : rawExp;
      let apiBaseUrl = extractCopilotProxyEndpoint(json.token, domain) ?? endpoints.defaultApiBase;
      if (typeof json.endpoints?.api === 'string') {
        try {
          const parsedApi = new URL(json.endpoints.api);
          if (parsedApi.protocol === 'https:' && !parsedApi.port && isAllowedCopilotApiHost(parsedApi.hostname, domain)) {
            apiBaseUrl = `https://${parsedApi.hostname}`;
          }
        } catch {
          // Keep validated default
        }
      }
      const session: CopilotSessionCredentials = { token: json.token, apiBaseUrl, expiresAt, direct: false };
      this.cached = { sourceKey: cacheKey, session };
      return session;
    }

    // 403/404 direct-token fallback (e.g., gho_ user OAuth tokens)
    if (COPILOT_DIRECT_TOKEN_STATUSES.has(res.status)) {
      const acctUrl = (await assertSafePublicHttpUrlResolved(endpoints.accountUrl, this.options?.dnsLookupFn)).toString();
      const acctRes = await fetchFn(acctUrl, { method: 'GET', headers: commonHeaders, redirect: 'manual' });
      if (!acctRes.ok) {
        throw new ProviderHttpError(`GitHub Copilot direct account check failed (HTTP ${acctRes.status})`, { statusCode: acctRes.status });
      }
      const acctJson = (await readBoundedJsonStrict(acctRes, 1024 * 1024, 'Copilot account')) as {
        endpoints?: { api?: unknown };
      };
      let apiBaseUrl = endpoints.defaultApiBase;
      if (typeof acctJson.endpoints?.api === 'string') {
        try {
          const parsedApi = new URL(acctJson.endpoints.api);
          if (parsedApi.protocol === 'https:' && !parsedApi.port && isAllowedCopilotApiHost(parsedApi.hostname, domain)) {
            apiBaseUrl = `https://${parsedApi.hostname}`;
          }
        } catch {
          // Keep validated default
        }
      }
      const session: CopilotSessionCredentials = {
        token: sourceToken,
        apiBaseUrl,
        expiresAt: now + COPILOT_DIRECT_SESSION_WINDOW_MS,
        direct: true,
      };
      this.cached = { sourceKey: cacheKey, session };
      return session;
    }

    throw new ProviderHttpError(`GitHub Copilot token exchange failed (HTTP ${res.status})`, { statusCode: res.status });
  }
}

export async function startCopilotDeviceAuth(options?: {
  readonly domain?: string | undefined;
  readonly clientId?: string | undefined;
  readonly fetchImpl?: CloudAuthFetchLike | undefined;
  readonly dnsLookupFn?: DnsLookupFn | undefined;
}): Promise<{
  readonly domain: string;
  readonly deviceCode: string;
  readonly userCode: string;
  readonly verificationUri: string;
  readonly intervalSec: number;
  readonly expiresInSec: number;
}> {
  const domain = normalizeGitHubDomain(options?.domain);
  const fetchFn = options?.fetchImpl ?? fetch;
  const deviceUrl = (await assertSafePublicHttpUrlResolved(`https://${domain}/login/device/code`, options?.dnsLookupFn)).toString();
  const res = await fetchFn(deviceUrl, {
    method: 'POST',
    redirect: 'error',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'User-Agent': 'GoodVibes-Copilot-Auth/1.0',
    },
    body: JSON.stringify({
      client_id: options?.clientId ?? DEFAULT_COPILOT_OAUTH_CLIENT_ID,
      scope: 'read:user',
    }),
  });
  if (!res.ok) {
    throw new ProviderHttpError(`GitHub Copilot device auth start failed (HTTP ${res.status})`, { statusCode: res.status });
  }
  const data = (await readBoundedJsonStrict(res, 1024 * 1024, 'Copilot device auth')) as {
    device_code?: string;
    user_code?: string;
    verification_uri?: string;
    interval?: number;
    expires_in?: number;
  };
  if (!data.device_code || !data.user_code || !data.verification_uri) {
    throw new Error('GitHub Copilot device auth response missing required fields');
  }
  const verifyUrl = new URL(data.verification_uri);
  if (verifyUrl.origin !== `https://${domain}`) {
    throw new Error(`Unexpected Copilot verification_uri origin "${verifyUrl.origin}" (expected https://${domain})`);
  }
  return {
    domain,
    deviceCode: data.device_code,
    userCode: data.user_code,
    verificationUri: verifyUrl.toString(),
    intervalSec: data.interval ?? 5,
    expiresInSec: data.expires_in ?? 900,
  };
}

export async function pollCopilotDeviceAuth(input: {
  readonly domain?: string | undefined;
  readonly clientId?: string | undefined;
  readonly deviceCode: string;
  readonly fetchImpl?: CloudAuthFetchLike | undefined;
  readonly dnsLookupFn?: DnsLookupFn | undefined;
}): Promise<
  | { readonly status: 'authorized'; readonly accessToken: string; readonly domain: string }
  | { readonly status: 'pending' | 'slow_down'; readonly extraIntervalSec?: number | undefined }
> {
  const domain = normalizeGitHubDomain(input.domain);
  const fetchFn = input.fetchImpl ?? fetch;
  const tokenUrl = (await assertSafePublicHttpUrlResolved(`https://${domain}/login/oauth/access_token`, input.dnsLookupFn)).toString();
  const res = await fetchFn(tokenUrl, {
    method: 'POST',
    redirect: 'error',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'User-Agent': 'GoodVibes-Copilot-Auth/1.0',
    },
    body: JSON.stringify({
      client_id: input.clientId ?? DEFAULT_COPILOT_OAUTH_CLIENT_ID,
      device_code: input.deviceCode,
      grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
    }),
  });
  if (!res.ok) {
    throw new ProviderHttpError(`GitHub Copilot device poll failed (HTTP ${res.status})`, { statusCode: res.status });
  }
  const data = (await readBoundedJsonStrict(res, 1024 * 1024, 'Copilot device poll')) as {
    access_token?: string;
    error?: string;
    error_description?: string;
  };
  if (data.access_token) {
    return { status: 'authorized', accessToken: data.access_token, domain };
  }
  if (data.error === 'authorization_pending') return { status: 'pending' };
  if (data.error === 'slow_down') return { status: 'slow_down', extraIntervalSec: 5 };
  if (data.error === 'access_denied') {
    throw new ProviderHttpError(data.error_description ?? 'GitHub Copilot authorization denied', { statusCode: 403 });
  }
  throw new ProviderHttpError(data.error_description ?? data.error ?? 'GitHub Copilot device code expired', { statusCode: 408 });
}
