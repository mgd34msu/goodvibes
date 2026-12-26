import { createHash, createHmac, createSign, randomBytes } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { firstChars } from '@goodvibes/contracts';
import { GOODVIBES_VERSION } from '@goodvibes/contracts/version';
import { redactLocalText } from '@goodvibes/redaction';
import {
  pinnedHttpRequestAnyAddress,
  readBoundedJsonStrict,
  readBoundedTextStrict,
  resolveSafePublicDestination,
  resolveSafeServiceDestination,
  type DnsLookupFn,
  type ResolvedDestination,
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

async function fetchPinnedDestination(
  dest: ResolvedDestination,
  fetchFn: CloudAuthFetchLike,
  init: {
    readonly method?: string | undefined;
    readonly headers?: Record<string, string> | undefined;
    readonly body?: string | undefined;
    readonly signal?: AbortSignal | undefined;
    readonly redirect?: 'error' | 'manual' | undefined;
  },
  targetUrl?: URL,
): Promise<Response> {
  const url = targetUrl ?? dest.url;
  const redirectMode = init.redirect ?? 'error';
  if (fetchFn === fetch && dest.addresses.length > 0) {
    const resp = await pinnedHttpRequestAnyAddress(url, dest.addresses, {
      method: init.method ?? 'GET',
      headers: init.headers,
      body: init.body,
      signal: init.signal,
    });
    if (redirectMode === 'error' && resp.status >= 300 && resp.status < 400) {
      await resp.body?.cancel().catch(() => {});
      throw new Error(`Unexpected redirect (HTTP ${resp.status}) from ${url.origin}`);
    }
    return resp;
  }
  return fetchFn(url.toString(), {
    method: init.method ?? 'GET',
    redirect: redirectMode,
    ...(init.headers !== undefined ? { headers: init.headers } : {}),
    ...(init.body !== undefined ? { body: init.body } : {}),
    ...(init.signal !== undefined ? { signal: init.signal } : {}),
  });
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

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
    : `https://bedrock-runtime.${safeRegion}.amazonaws.com`;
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
    const lk = k.toLowerCase();
    // Never include a pre-existing `authorization` header in SignedHeaders before overwriting it
    if (lk === 'authorization') continue;
    normalizedHeaders.set(lk, v.trim().replace(/\s+/g, ' '));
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
  if (geo === 'jp') {
    return r === 'ap-northeast-1' || r === 'ap-northeast-3' ? 1 : 3;
  }
  if (geo === 'au') {
    return r === 'ap-southeast-2' || r === 'ap-southeast-4' ? 1 : 3;
  }
  if (geo === 'apac' || geo === 'ap') {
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
function extractReleaseDateScore(id: string): number {
  const m = /-(\d{8})(?:-v\d+(?::\d+)?)?$/.exec(id);
  return m?.[1] ? Number(m[1]) : 0;
}

function combineTimeoutSignal(timeoutMs: number, signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([timeout, signal]) : timeout;
}

function createAbortError(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  if (reason instanceof Error) return reason;
  const err = new Error(typeof reason === 'string' && reason ? reason : 'The operation was aborted.');
  err.name = 'AbortError';
  return err;
}

function raceWithAbortSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    void promise.catch(() => {});
    return Promise.reject(createAbortError(signal));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      reject(createAbortError(signal));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (val) => {
        signal.removeEventListener('abort', onAbort);
        resolve(val);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

export async function listBedrockModels(options: {
  readonly region: string;
  readonly bearerToken?: string | undefined;
  readonly awsCredentials?: Omit<AwsCredentials, 'region'> | undefined;
  readonly controlPlaneBaseUrl?: string | undefined;
  readonly idPrefix?: string | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly fetchImpl?: CloudAuthFetchLike | undefined;
  readonly dnsLookupFn?: DnsLookupFn | undefined;
  readonly now?: Date | undefined;
}): Promise<BedrockListedModel[]> {
  const fetchFn = options.fetchImpl ?? fetch;
  const idPrefix = options.idPrefix?.trim() || 'amazon-bedrock';
  const safeRegion = assertValidCloudRegion(options.region, 'AWS region');
  const dest = await resolveSafeServiceDestination(
    options.controlPlaneBaseUrl ?? `https://bedrock.${safeRegion}.amazonaws.com`,
    'Bedrock control plane URL',
    { dnsLookupFn: options.dnsLookupFn },
  );
  const baseUrl = `${dest.url.origin}${dest.url.pathname.replace(/\/$/, '')}`;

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
  const fmRes = await fetchPinnedDestination(dest, fetchFn, {
    method: 'GET',
    headers: authHeadersFor(fmUrl),
    redirect: 'manual',
    signal: combineTimeoutSignal(15_000, options.signal),
  }, new URL(fmUrl));
  if (!fmRes.ok) {
    await fmRes.body?.cancel().catch(() => {});
    throw new ProviderHttpError(`Bedrock foundation-models returned HTTP ${fmRes.status}`, { statusCode: fmRes.status });
  }
  const fmRaw = await readBoundedJsonStrict(fmRes, 16 * 1024 * 1024, 'Bedrock foundation-models');
  const fmJson = asRecord(fmRaw);
  if (!fmJson) {
    throw new ProviderHttpError('Bedrock foundation-models returned a non-object JSON response', { statusCode: 502 });
  }
  const summariesRaw = fmJson['modelSummaries'];
  if (summariesRaw !== undefined && !Array.isArray(summariesRaw)) {
    throw new ProviderHttpError('Bedrock foundation-models returned a non-array modelSummaries field', { statusCode: 502 });
  }

  const activeFoundationIds = new Set<string>();
  const candidates = new Map<string, BedrockListedModel & { readonly dateScore: number }>();

  const registerCandidate = (invocationId: string): void => {
    const alias = normalizeBedrockModelAlias(invocationId);
    const rank = bedrockInvocationRank(invocationId, options.region);
    const dateScore = extractReleaseDateScore(invocationId);
    const existing = candidates.get(alias);
    if (
      !existing
      || rank < existing.rank
      || (rank === existing.rank && dateScore > existing.dateScore)
    ) {
      candidates.set(alias, {
        id: `${idPrefix}/${invocationId}`,
        alias,
        invocationId,
        rank,
        dateScore,
      });
    }
  };

  for (const rawSummary of summariesRaw ?? []) {
    const summary = asRecord(rawSummary);
    if (!summary) continue;
    const modelId = typeof summary['modelId'] === 'string' ? summary['modelId'] : '';
    if (!modelId) continue;
    const providerName = typeof summary['providerName'] === 'string' ? summary['providerName'] : '';
    if (providerName.toLowerCase() !== 'anthropic') continue;
    const lifecycle = asRecord(summary['modelLifecycle']);
    if (typeof lifecycle?.['status'] === 'string' && lifecycle['status'] !== 'ACTIVE') continue;
    const outputModalities = summary['outputModalities'];
    if (outputModalities !== undefined && (!Array.isArray(outputModalities) || !outputModalities.includes('TEXT'))) continue;
    if (summary['responseStreamingSupported'] === false) continue;
    activeFoundationIds.add(modelId);
    registerCandidate(modelId);
  }

  // Best-effort system-defined inference profiles (preferred when lower rank e.g. global.* / us.*)
  try {
    const ipUrl = `${baseUrl}/inference-profiles?typeEquals=SYSTEM_DEFINED&maxResults=1000`;
    const ipRes = await fetchPinnedDestination(dest, fetchFn, {
      method: 'GET',
      headers: authHeadersFor(ipUrl),
      redirect: 'manual',
      signal: combineTimeoutSignal(15_000, options.signal),
    }, new URL(ipUrl));
    if (ipRes.ok) {
      const ipRaw = await readBoundedJsonStrict(ipRes, 16 * 1024 * 1024, 'Bedrock inference-profiles');
      const ipJson = asRecord(ipRaw);
      if (!ipJson) {
        throw new ProviderHttpError('Bedrock inference-profiles returned a non-object JSON response', { statusCode: 502 });
      }
      const profilesRaw = ipJson['inferenceProfileSummaries'];
      if (Array.isArray(profilesRaw)) {
        for (const rawProf of profilesRaw) {
          const prof = asRecord(rawProf);
          if (!prof) continue;
          const inferenceProfileId = typeof prof['inferenceProfileId'] === 'string' ? prof['inferenceProfileId'] : '';
          const status = typeof prof['status'] === 'string' ? prof['status'] : '';
          if (!inferenceProfileId || (status && status !== 'ACTIVE')) continue;
          const modelsArr = Array.isArray(prof['models']) ? prof['models'] : [];
          const servesActive = modelsArr.some((rawModel) => {
            const m = asRecord(rawModel);
            const arn = typeof m?.['modelArn'] === 'string' ? m['modelArn'] : '';
            const idx = arn.indexOf('foundation-model/');
            const fmId = idx >= 0 ? arn.slice(idx + 'foundation-model/'.length) : arn;
            return activeFoundationIds.has(fmId);
          });
          if (servesActive) {
            registerCandidate(inferenceProfileId);
          }
        }
      }
    } else {
      await ipRes.body?.cancel().catch(() => {});
    }
  } catch (err) {
    if (options.signal?.aborted || (err instanceof Error && err.name === 'AbortError')) {
      throw err;
    }
    // Inference profile listing is best-effort; foundation IDs remain valid
  }

  return [...candidates.values()]
    .map(({ dateScore: _dateScore, ...rest }) => rest)
    .sort((a, b) => a.alias.localeCompare(b.alias));
}

// ---------------------------------------------------------------------------
// 2. Google Cloud ADC / OAuth Refresh & Vertex Anthropic
// ---------------------------------------------------------------------------

export const VERTEX_ANTHROPIC_VERSION = 'vertex-2023-10-16';
export const VERTEX_CLOUD_PLATFORM_SCOPE = 'https://www.googleapis.com/auth/cloud-platform';

function normalizeVertexBaseUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim().replace(/\/+$/, '');
  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname.toLowerCase();
    const isVertexHost = host === 'aiplatform.googleapis.com'
      || host.endsWith('.aiplatform.googleapis.com')
      || host.endsWith('-aiplatform.googleapis.com')
      || /^aiplatform\.[a-z0-9-]+\.rep\.googleapis\.com$/.test(host);
    if (isVertexHost && !/\/v1(?:beta1)?(?:\/|$)/i.test(parsed.pathname)) {
      return `${trimmed}/v1`;
    }
  } catch {
    // Keep trimmed URL as-is if unparseable
  }
  return trimmed;
}

export function resolveVertexBaseUrl(region: string, override?: string): string {
  if (override?.trim()) return normalizeVertexBaseUrl(override);
  const r = assertValidCloudRegion(region.trim() || 'global', 'Vertex region');
  if (r === 'global') return 'https://aiplatform.googleapis.com/v1';
  if (r === 'us') return 'https://aiplatform.us.rep.googleapis.com/v1';
  if (r === 'eu') return 'https://aiplatform.eu.rep.googleapis.com/v1';
  return `https://${r}-aiplatform.googleapis.com/v1`;
}

export function resolveWellKnownAdcPath(env: Readonly<Record<string, string | undefined>> = process.env): string {
  const explicit = env['GOOGLE_APPLICATION_CREDENTIALS']?.trim();
  if (explicit) return explicit;
  const home = env['HOME']?.trim() || homedir();
  const gcloudDir = env['CLOUDSDK_CONFIG']?.trim() || join(home, '.config', 'gcloud');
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

interface AdcServiceAccount {
  readonly type: 'service_account';
  readonly client_email: string;
  readonly private_key: string;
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
  readonly quotaProjectId?: string | undefined;
}

const ALLOWED_GOOGLE_OAUTH_TOKEN_URIS: ReadonlySet<string> = new Set([
  'https://oauth2.googleapis.com/token',
  'https://www.googleapis.com/oauth2/v4/token',
]);

export function assertAllowedGoogleTokenUri(rawUri: string): string {
  const trimmed = rawUri.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid Google ADC token_uri: "${trimmed}"`);
  }
  if (
    parsed.protocol !== 'https:'
    || parsed.port !== ''
    || parsed.username !== ''
    || parsed.password !== ''
    || parsed.search !== ''
    || parsed.hash !== ''
  ) {
    throw new Error(`Disallowed Google ADC token_uri "${trimmed}": must be an exact HTTPS Google OAuth token endpoint`);
  }
  const normalized = `${parsed.origin.toLowerCase()}${parsed.pathname}`;
  if (!ALLOWED_GOOGLE_OAUTH_TOKEN_URIS.has(normalized)) {
    throw new Error(`Disallowed Google ADC token_uri "${normalized}": only official Google OAuth token endpoints are permitted`);
  }
  return normalized;
}

export class GoogleVertexAuthManager {
  private cached: { readonly token: VertexAccessToken; readonly adcStamp: string; readonly generation: number } | null = null;
  private inflight: { readonly adcStamp: string; readonly generation: number; readonly promise: Promise<VertexAccessToken> } | null = null;
  private generation = 0;

  constructor(private readonly options?: {
    readonly env?: Readonly<Record<string, string | undefined>> | undefined;
    readonly adcPath?: string | undefined;
    readonly tokenEndpoint?: string | undefined;
    readonly fetchImpl?: CloudAuthFetchLike | undefined;
    readonly dnsLookupFn?: DnsLookupFn | undefined;
    readonly now?: (() => number) | undefined;
  }) {}

  invalidate(): void {
    this.generation += 1;
    this.cached = null;
    this.inflight = null;
  }

  private getAdcStamp(adcPath: string): string {
    try {
      const st = statSync(adcPath);
      return `${adcPath}:${st.mtimeMs}:${st.size}`;
    } catch {
      return adcPath;
    }
  }

  async getAccessToken(explicitToken?: string, signal?: AbortSignal): Promise<VertexAccessToken> {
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
    if (
      (this.cached && this.cached.adcStamp !== stamp)
      || (this.inflight && this.inflight.adcStamp !== stamp)
    ) {
      this.generation += 1;
      this.cached = null;
      this.inflight = null;
    }
    const gen = this.generation;
    if (
      this.cached
      && this.cached.generation === gen
      && this.cached.adcStamp === stamp
      && this.cached.token.expiresAt - 60_000 > now
    ) {
      return this.cached.token;
    }
    if (this.inflight && this.inflight.generation === gen && this.inflight.adcStamp === stamp) {
      return raceWithAbortSignal(this.inflight.promise, signal);
    }
    if (signal?.aborted) {
      throw createAbortError(signal);
    }

    const promise = this.refreshFromAdc(env, adcPath, stamp, gen, now).finally(() => {
      if (this.inflight?.promise === promise) {
        this.inflight = null;
      }
    });
    void promise.catch(() => {});
    this.inflight = { adcStamp: stamp, generation: gen, promise };
    return raceWithAbortSignal(promise, signal);
  }

  private async refreshFromAdc(
    env: Readonly<Record<string, string | undefined>>,
    adcPath: string,
    adcStamp: string,
    startGen: number,
    now: number,
  ): Promise<VertexAccessToken> {
    if (!existsSync(adcPath)) {
      throw new Error(`Google ADC credentials file not found at "${adcPath}" and no GOOGLE_VERTEX_ACCESS_TOKEN set`);
    }
    const parsedAdc: unknown = JSON.parse(readFileSync(adcPath, 'utf8'));
    const raw = asRecord(parsedAdc);
    if (!raw) {
      throw new Error(`Google ADC credentials file at "${adcPath}" must contain a JSON object`);
    }
    const fetchFn = this.options?.fetchImpl ?? fetch;

    const adcType = typeof raw['type'] === 'string' ? raw['type'] : undefined;
    const adcTokenUri = typeof raw['token_uri'] === 'string' && raw['token_uri'].trim() ? raw['token_uri'].trim() : undefined;
    let rawTokenUrl: string;
    if (this.options?.tokenEndpoint) {
      rawTokenUrl = this.options.tokenEndpoint;
    } else if (adcType === 'service_account' && adcTokenUri) {
      rawTokenUrl = assertAllowedGoogleTokenUri(adcTokenUri);
    } else {
      rawTokenUrl = 'https://oauth2.googleapis.com/token';
    }
    // Validate external token_uri strictly via public HTTPS SSRF check; allow explicit test override via service base check
    let tokenDest: ResolvedDestination;
    if (this.options?.tokenEndpoint) {
      tokenDest = await resolveSafeServiceDestination(rawTokenUrl, 'Google OAuth token endpoint', {
        dnsLookupFn: this.options?.dnsLookupFn,
      });
    } else {
      tokenDest = await resolveSafePublicDestination(rawTokenUrl, this.options?.dnsLookupFn, { requireHttps: true });
    }
    const validatedTokenUrl = tokenDest.url.toString();

    const form = new URLSearchParams();
    let projectId = resolveVertexProjectId(env);
    let quotaProjectId: string | undefined;

    if (
      adcType === 'authorized_user'
      && typeof raw['client_id'] === 'string' && raw['client_id']
      && typeof raw['client_secret'] === 'string' && raw['client_secret']
      && typeof raw['refresh_token'] === 'string' && raw['refresh_token']
    ) {
      form.set('grant_type', 'refresh_token');
      form.set('client_id', raw['client_id']);
      form.set('client_secret', raw['client_secret']);
      form.set('refresh_token', raw['refresh_token']);
      const rawQuotaProject = typeof raw['quota_project_id'] === 'string' ? raw['quota_project_id'].trim() : '';
      quotaProjectId = rawQuotaProject || projectId;
      projectId = projectId ?? (rawQuotaProject || undefined);
    } else if (
      adcType === 'service_account'
      && typeof raw['client_email'] === 'string' && raw['client_email']
      && typeof raw['private_key'] === 'string' && raw['private_key']
    ) {
      const sa: AdcServiceAccount = {
        type: 'service_account',
        client_email: raw['client_email'],
        private_key: raw['private_key'],
        ...(adcTokenUri ? { token_uri: adcTokenUri } : {}),
        ...(typeof raw['project_id'] === 'string' ? { project_id: raw['project_id'] } : {}),
      };
      const assertion = createServiceAccountJwtAssertion(sa, Math.floor(now / 1000), validatedTokenUrl);
      form.set('grant_type', 'urn:ietf:params:oauth:grant-type:jwt-bearer');
      form.set('assertion', assertion);
      const rawProject = typeof raw['project_id'] === 'string' ? raw['project_id'].trim() : '';
      projectId = projectId ?? (rawProject || undefined);
    } else {
      throw new Error(`Unsupported Google ADC credential type "${String(raw['type'] ?? 'unknown')}"`);
    }

    const res = await fetchPinnedDestination(tokenDest, fetchFn, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      throw new ProviderHttpError(`Google OAuth token exchange failed (HTTP ${res.status})`, { statusCode: res.status });
    }
    const rawJson = await readBoundedJsonStrict(res, 1024 * 1024, 'Google OAuth token');
    const json = asRecord(rawJson);
    if (!json) {
      throw new ProviderHttpError('Google OAuth token endpoint returned a non-object JSON response', { statusCode: 502 });
    }
    if (typeof json['access_token'] !== 'string' || !json['access_token']) {
      throw new Error('Google OAuth token response missing access_token');
    }
    const expiresInSec = typeof json['expires_in'] === 'number' && Number.isFinite(json['expires_in']) ? json['expires_in'] : 3600;
    const token: VertexAccessToken = {
      accessToken: json['access_token'],
      expiresAt: now + expiresInSec * 1000,
      ...(projectId ? { projectId } : {}),
      ...(quotaProjectId ? { quotaProjectId } : {}),
    };
    if (this.generation === startGen && this.getAdcStamp(adcPath) === adcStamp) {
      this.cached = { token, adcStamp, generation: startGen };
    }
    return token;
  }
}

const UNSAFE_PATH_SEGMENT_CONTROL_RE = /[\x00-\x1f\x7f]/;

export function encodeSafePathSegment(raw: string, label: string): string {
  const value = raw.trim();
  if (
    value.length === 0
    || value === '.'
    || value === '..'
    || value.includes('/')
    || value.includes('\\')
    || UNSAFE_PATH_SEGMENT_CONTROL_RE.test(raw)
  ) {
    throw new Error(`Invalid ${label}: unsafe path segment`);
  }
  return encodeURIComponent(value);
}

export function buildVertexAnthropicUrl(input: {
  readonly baseUrl: string;
  readonly projectId: string;
  readonly region: string;
  readonly model: string;
  readonly stream: boolean;
}): string {
  const cleanModel = input.model.replace(/^anthropic-vertex[/:]/i, '');
  const safeProjectId = encodeSafePathSegment(input.projectId, 'Vertex project ID');
  const safeRegion = assertValidCloudRegion(input.region, 'Vertex region');
  const safeModel = encodeSafePathSegment(cleanModel, 'Vertex model ID');
  const action = input.stream ? 'streamRawPredict' : 'rawPredict';
  const normalizedBase = normalizeVertexBaseUrl(input.baseUrl);
  return `${normalizedBase}/projects/${safeProjectId}/locations/${encodeURIComponent(safeRegion)}/publishers/anthropic/models/${safeModel}:${action}`;
}

export async function listVertexAnthropicModels(options: {
  readonly region: string;
  readonly accessToken: string;
  readonly quotaProjectId?: string | undefined;
  readonly baseUrlOverride?: string | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly fetchImpl?: CloudAuthFetchLike | undefined;
  readonly dnsLookupFn?: DnsLookupFn | undefined;
}): Promise<string[]> {
  const fetchFn = options.fetchImpl ?? fetch;
  const dest = await resolveSafeServiceDestination(
    resolveVertexBaseUrl(options.region, options.baseUrlOverride),
    'Vertex AI base URL',
    { dnsLookupFn: options.dnsLookupFn },
  );
  const baseUrl = `${dest.url.origin}${dest.url.pathname.replace(/\/$/, '')}`;
  const res = await fetchPinnedDestination(dest, fetchFn, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${options.accessToken}`,
      Accept: 'application/json',
      ...(options.quotaProjectId ? { 'x-goog-user-project': options.quotaProjectId } : {}),
    },
    redirect: 'manual',
    signal: combineTimeoutSignal(15_000, options.signal),
  }, new URL(`${baseUrl}/publishers/anthropic/models`));
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw new ProviderHttpError(`Vertex model listing returned HTTP ${res.status}`, { statusCode: res.status });
  }
  const rawJson = await readBoundedJsonStrict(res, 8 * 1024 * 1024, 'Vertex models');
  const json = asRecord(rawJson);
  if (!json) {
    throw new ProviderHttpError('Vertex model listing returned a non-object JSON response', { statusCode: 502 });
  }
  const publisherModels = json['publisherModels'];
  if (publisherModels !== undefined && !Array.isArray(publisherModels)) {
    throw new ProviderHttpError('Vertex model listing returned a non-array publisherModels field', { statusCode: 502 });
  }
  const seen = new Set<string>();
  for (const rawItem of publisherModels ?? []) {
    const item = asRecord(rawItem);
    const name = typeof item?.['name'] === 'string' ? item['name'] : '';
    if (!name) continue;
    const clean = name.replace(/^publishers\/anthropic\/models\//, '').replace(/@.*$/, '');
    if (clean) seen.add(`anthropic-vertex/${clean}`);
  }
  return [...seen].sort();
}

// ---------------------------------------------------------------------------
// 3. OpenAI ChatGPT / Codex OAuth Subscription Auto-Refresh
// ---------------------------------------------------------------------------

export const OPENAI_CODEX_OAUTH_CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann';
export const OPENAI_CODEX_AUTH_URL = 'https://auth.openai.com/oauth/authorize';
export const OPENAI_CODEX_TOKEN_URL = 'https://auth.openai.com/oauth/token';
export const OPENAI_CODEX_REDIRECT_URI = 'http://localhost:1455/auth/callback';
export const SUBSCRIPTION_EXPIRY_SKEW_MS = 60_000;

export interface OpenAiCodexPkceFlow {
  readonly state: string;
  readonly codeVerifier: string;
  readonly codeChallenge: string;
  readonly redirectUri: string;
  readonly authorizationUrl: string;
  readonly expiresAt: number;
}

function toBase64Url(buf: Uint8Array): string {
  return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Build a PKCE S256 OpenAI ChatGPT / Codex OAuth authorization flow matching GoodVibes v3. */
export function createOpenAiCodexPkceFlow(options?: {
  readonly redirectUri?: string | undefined;
  readonly clientId?: string | undefined;
  readonly now?: (() => number) | undefined;
}): OpenAiCodexPkceFlow {
  const redirectUri = options?.redirectUri ?? OPENAI_CODEX_REDIRECT_URI;
  const clientId = options?.clientId ?? OPENAI_CODEX_OAUTH_CLIENT_ID;
  const codeVerifier = toBase64Url(randomBytes(32));
  const codeChallenge = toBase64Url(createHash('sha256').update(codeVerifier).digest());
  const state = toBase64Url(randomBytes(24));
  const url = new URL(OPENAI_CODEX_AUTH_URL);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', clientId);
  url.searchParams.set('redirect_uri', redirectUri);
  url.searchParams.set('scope', 'openid profile email offline_access');
  url.searchParams.set('code_challenge', codeChallenge);
  url.searchParams.set('code_challenge_method', 'S256');
  url.searchParams.set('state', state);
  url.searchParams.set('id_token_add_organizations', 'true');
  url.searchParams.set('codex_cli_simplified_flow', 'true');
  url.searchParams.set('originator', 'goodvibes');
  const now = (options?.now ?? Date.now)();
  return {
    state,
    codeVerifier,
    codeChallenge,
    redirectUri,
    authorizationUrl: url.toString(),
    expiresAt: now + 10 * 60 * 1000,
  };
}

/** Parse either a full callback URL (`http://localhost:1455/auth/callback?code=...&state=...`) or a bare authorization code. */
export function parseOpenAiCodexCallbackInput(
  rawInput: string,
  expectedState: string,
): { readonly code: string } {
  const trimmed = rawInput.trim();
  if (!trimmed) {
    throw new Error('Paste the address the browser ended up at, or the code from it.');
  }
  if (/^https?:\/\//i.test(trimmed) || trimmed.includes('code=') || trimmed.includes('error=') || trimmed.includes('state=')) {
    const parsed = /^https?:\/\//i.test(trimmed)
      ? new URL(trimmed)
      : new URL(`http://localhost:1455/auth/callback?${trimmed.replace(/^\?/, '')}`);
    const state = parsed.searchParams.get('state');
    if (!state || state !== expectedState) {
      throw new Error('This does not belong to the sign-in you started. Begin again.');
    }
    const errCode = parsed.searchParams.get('error');
    if (errCode) {
      const desc = parsed.searchParams.get('error_description') ?? errCode;
      throw new Error(`ChatGPT refused the sign-in: ${desc}`);
    }
    const code = parsed.searchParams.get('code')?.trim();
    if (!code) {
      throw new Error('There is no code in this address. Paste the one the browser ended up at.');
    }
    return { code };
  }
  return { code: trimmed };
}

/** Exchange an OpenAI Codex OAuth PKCE authorization code for an access + refresh token bundle. */
export async function exchangeOpenAiCodexAuthCode(input: {
  readonly code: string;
  readonly codeVerifier: string;
  readonly redirectUri?: string | undefined;
  readonly clientId?: string | undefined;
  readonly tokenUrl?: string | undefined;
  readonly fetchImpl?: CloudAuthFetchLike | undefined;
  readonly dnsLookupFn?: DnsLookupFn | undefined;
  readonly now?: (() => number) | undefined;
}): Promise<CodexTokenBundle> {
  const fetchFn = input.fetchImpl ?? fetch;
  const tokenUrl = input.tokenUrl ?? OPENAI_CODEX_TOKEN_URL;
  const tokenDest = await resolveSafePublicDestination(tokenUrl, input.dnsLookupFn, { requireHttps: true });
  const form = new URLSearchParams({
    grant_type: 'authorization_code',
    client_id: input.clientId ?? OPENAI_CODEX_OAUTH_CLIENT_ID,
    code: input.code,
    code_verifier: input.codeVerifier,
    redirect_uri: input.redirectUri ?? OPENAI_CODEX_REDIRECT_URI,
  });
  const res = await fetchPinnedDestination(tokenDest, fetchFn, {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(15_000),
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: form.toString(),
  });
  if (!res.ok) {
    const rawBody = await readBoundedTextStrict(res, 64 * 1024, 'OpenAI OAuth exchange error').catch(() => '');
    const safeBody = redactLocalText(rawBody, [input.code, input.codeVerifier]);
    throw new Error(`OpenAI subscription code exchange failed (${res.status}): ${firstChars(safeBody, 200)}`);
  }
  const rawJson = await readBoundedJsonStrict(res, 1024 * 1024, 'OpenAI OAuth exchange');
  const json = asRecord(rawJson);
  if (!json || typeof json['access_token'] !== 'string' || !json['access_token']) {
    throw new Error('OpenAI OAuth exchange response missing access_token');
  }
  const now = (input.now ?? Date.now)();
  const expiresAt = typeof json['expires_in'] === 'number' && Number.isFinite(json['expires_in'])
    ? now + json['expires_in'] * 1000
    : extractJwtExpiryMs(json['access_token']);
  return {
    accessToken: json['access_token'],
    ...(typeof json['refresh_token'] === 'string' && json['refresh_token'] ? { refreshToken: json['refresh_token'] } : {}),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
  };
}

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
    const decoded = asRecord(JSON.parse(Buffer.from(padded, 'base64').toString('utf8')));
    const authClaim = asRecord(decoded?.['https://api.openai.com/auth']);
    if (authClaim) {
      const acct = authClaim['chatgpt_account_id'];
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
    const decoded = asRecord(JSON.parse(Buffer.from(padded, 'base64').toString('utf8')));
    if (typeof decoded?.['exp'] === 'number' && Number.isFinite(decoded['exp'])) {
      return decoded['exp'] * 1000;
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
  private current: {
    readonly originKeys: Set<string>;
    readonly initialAccessToken: string;
    readonly bundle: CodexTokenBundle;
  } | null = null;
  private inflight: {
    readonly refreshToken: string;
    readonly initialAccessToken: string;
    readonly originKeys: Set<string>;
    readonly promise: Promise<CodexRefreshOutcome>;
  } | null = null;
  private generation = 0;

  constructor(private readonly options?: {
    readonly tokenUrl?: string | undefined;
    readonly clientId?: string | undefined;
    readonly fetchImpl?: CloudAuthFetchLike | undefined;
    readonly dnsLookupFn?: DnsLookupFn | undefined;
    readonly onTokensUpdated?: ((bundle: CodexTokenBundle) => void) | undefined;
    readonly now?: (() => number) | undefined;
  }) {}

  invalidate(): void {
    this.generation += 1;
    this.current = null;
    this.inflight = null;
  }

  private sourceKeyFor(stored: CodexTokenBundle): string {
    return `${stored.accessToken}\0${stored.refreshToken ?? ''}`;
  }

  private matchesCurrent(key: string, stored: CodexTokenBundle): boolean {
    if (!this.current) return false;
    return (
      this.current.originKeys.has(key)
      || this.current.bundle.accessToken === stored.accessToken
      || this.current.initialAccessToken === stored.accessToken
      || (Boolean(stored.refreshToken) && this.current.bundle.refreshToken === stored.refreshToken)
    );
  }

  private matchesInflight(
    key: string,
    stored: CodexTokenBundle,
    active: CodexTokenBundle,
    rejectedAccessToken?: string,
  ): boolean {
    const cur = this.inflight;
    if (!cur) return false;
    return (
      (Boolean(active.refreshToken) && cur.refreshToken === active.refreshToken)
      || (Boolean(stored.refreshToken) && cur.refreshToken === stored.refreshToken)
      || cur.initialAccessToken === active.accessToken
      || cur.initialAccessToken === stored.accessToken
      || (rejectedAccessToken !== undefined && cur.initialAccessToken === rejectedAccessToken)
      || cur.originKeys.has(key)
    );
  }

  /** Pre-send resolution: silently refreshes when within 60s of expiry; invalidates cache if stored credentials rotated to a different account. */
  async resolveFreshToken(stored: CodexTokenBundle, signal?: AbortSignal): Promise<CodexTokenBundle> {
    const key = this.sourceKeyFor(stored);
    const sameAccount = this.matchesCurrent(key, stored);
    const active = sameAccount && this.current ? this.current.bundle : stored;
    const sameInflight = this.matchesInflight(key, stored, active);

    // Only invalidate/reset generation when switching to a genuinely different account (never when
    // a concurrent same-account call arrives with a transiently missing refreshToken).
    if ((this.current && !sameAccount) || (this.inflight && !sameInflight)) {
      this.generation += 1;
      this.current = null;
      this.inflight = null;
    }

    // Coalesce onto an already-in-flight same-account refresh (including an active 401/403
    // `refreshAfterRejection` for a non-expired token) before returning `active`.
    if (this.inflight && sameInflight) {
      this.inflight.originKeys.add(key);
      const joined = await raceWithAbortSignal(this.inflight.promise, signal);
      return joined.status === 'refreshed' ? joined.bundle : active;
    }

    const now = (this.options?.now ?? Date.now)();
    const expiresAt = active.expiresAt ?? extractJwtExpiryMs(active.accessToken);
    if (!expiresAt || now + SUBSCRIPTION_EXPIRY_SKEW_MS < expiresAt) {
      return active;
    }

    if (!active.refreshToken) return active;
    const originKeys = sameAccount && this.current ? new Set([...this.current.originKeys, key]) : new Set([key]);
    const refreshed = await this.refresh(originKeys, active.accessToken, active, signal);
    if (refreshed.status === 'refreshed') return refreshed.bundle;
    return active;
  }

  /** Post-401/403 backstop distinguishing refreshed vs revoked session-dead vs transient unavailable. */
  async refreshAfterRejection(rejectedAccessToken: string, stored: CodexTokenBundle, signal?: AbortSignal): Promise<CodexRefreshOutcome> {
    const key = this.sourceKeyFor(stored);
    const sameAccount =
      this.matchesCurrent(key, stored)
      || Boolean(this.current && this.current.initialAccessToken === rejectedAccessToken);
    const active = sameAccount && this.current ? this.current.bundle : stored;
    const sameInflight = this.matchesInflight(key, stored, active, rejectedAccessToken);

    if ((this.current && !sameAccount) || (this.inflight && !sameInflight)) {
      this.generation += 1;
      this.current = null;
      this.inflight = null;
    }

    if (
      sameAccount
      && this.current
      && this.current.bundle.accessToken !== rejectedAccessToken
    ) {
      return { status: 'refreshed', bundle: this.current.bundle };
    }

    if (this.inflight && sameInflight) {
      this.inflight.originKeys.add(key);
      return raceWithAbortSignal(this.inflight.promise, signal);
    }

    if (!active.refreshToken) {
      return { status: 'session-dead', reason: 'No refresh token available for OpenAI Codex subscription' };
    }
    // Preserve ALL prior originKeys so a post-refresh 401 never forgets the original env sourceKey
    // and never reverts to an already-spent rotating refresh token!
    const originKeys = sameAccount && this.current ? new Set([...this.current.originKeys, key]) : new Set([key]);
    return this.refresh(originKeys, rejectedAccessToken, active, signal);
  }

  private async refresh(
    originKeys: Set<string>,
    initialAccessToken: string,
    bundle: CodexTokenBundle,
    signal?: AbortSignal,
  ): Promise<CodexRefreshOutcome> {
    const rt = bundle.refreshToken ?? '';
    if (this.inflight && this.inflight.refreshToken === rt) {
      for (const ok of originKeys) this.inflight.originKeys.add(ok);
      return raceWithAbortSignal(this.inflight.promise, signal);
    }
    if (signal?.aborted) {
      throw createAbortError(signal);
    }
    const startGen = this.generation;
    const entry: {
      readonly refreshToken: string;
      readonly initialAccessToken: string;
      readonly originKeys: Set<string>;
      promise: Promise<CodexRefreshOutcome>;
    } = {
      refreshToken: rt,
      initialAccessToken,
      originKeys,
      promise: Promise.resolve({ status: 'unavailable', reason: 'initializing' }),
    };
    const promise = this.doRefresh(originKeys, initialAccessToken, bundle, startGen).finally(() => {
      if (this.inflight === entry) {
        this.inflight = null;
      }
    });
    entry.promise = promise;
    void promise.catch(() => {});
    this.inflight = entry;
    return raceWithAbortSignal(promise, signal);
  }

  private async doRefresh(
    originKeys: Set<string>,
    initialAccessToken: string,
    bundle: CodexTokenBundle,
    startGen: number,
  ): Promise<CodexRefreshOutcome> {
    const fetchFn = this.options?.fetchImpl ?? fetch;
    const rawTokenUrl = this.options?.tokenUrl ?? OPENAI_CODEX_TOKEN_URL;
    let tokenDest: ResolvedDestination;
    try {
      if (this.options?.tokenUrl) {
        tokenDest = await resolveSafeServiceDestination(rawTokenUrl, 'OpenAI OAuth tokenUrl', {
          dnsLookupFn: this.options?.dnsLookupFn,
        });
      } else {
        tokenDest = await resolveSafePublicDestination(rawTokenUrl, this.options?.dnsLookupFn, { requireHttps: true });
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
      res = await fetchPinnedDestination(tokenDest, fetchFn, {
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
      const rawBody = await readBoundedTextStrict(res, 64 * 1024, 'OpenAI OAuth error').catch(() => '');
      const safeBody = redactLocalText(rawBody, [bundle.accessToken, ...(bundle.refreshToken ? [bundle.refreshToken] : [])]);
      if (this.generation === startGen && this.current?.bundle === bundle) {
        this.current = null;
      }
      return { status: 'session-dead', reason: `OpenAI subscription sign-in has ended (${res.status}): ${firstChars(safeBody, 200)}` };
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      return { status: 'unavailable', reason: `OpenAI OAuth token endpoint returned HTTP ${res.status}` };
    }
    let rawJson: unknown;
    try {
      rawJson = await readBoundedJsonStrict(res, 1024 * 1024, 'OpenAI OAuth refresh');
    } catch (err) {
      return {
        status: 'unavailable',
        reason: err instanceof Error ? err.message : String(err),
      };
    }
    const json = asRecord(rawJson);
    if (!json || typeof json['access_token'] !== 'string' || !json['access_token']) {
      return { status: 'unavailable', reason: 'OpenAI OAuth refresh missing access_token' };
    }
    const now = (this.options?.now ?? Date.now)();
    const expiresAt = typeof json['expires_in'] === 'number' && Number.isFinite(json['expires_in'])
      ? now + json['expires_in'] * 1000
      : extractJwtExpiryMs(json['access_token']);
    const updated: CodexTokenBundle = {
      accessToken: json['access_token'],
      refreshToken: typeof json['refresh_token'] === 'string' && json['refresh_token'] ? json['refresh_token'] : bundle.refreshToken,
      ...(expiresAt !== undefined ? { expiresAt } : {}),
    };
    if (this.generation === startGen) {
      originKeys.add(this.sourceKeyFor(updated));
      this.current = { originKeys, initialAccessToken, bundle: updated };
      try {
        this.options?.onTokensUpdated?.(updated);
      } catch {
        // Never discard an already-rotated single-use refresh token if the persistence hook throws
      }
    }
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

const VALID_GITHUB_DOMAIN_RE = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:[a-z]{2,63}|xn--[a-z0-9-]{2,59})$/i;

export function normalizeGitHubDomain(raw?: string): string {
  const domain = (raw?.trim() || 'github.com')
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/\/.*$/, '')
    .replace(/(?<!\.)\.$/, '');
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
  if (domain !== 'github.com' && (h === domain || h.endsWith(`.${domain}`))) return true;
  return false;
}

export function extractCopilotProxyEndpoint(token: string, domain: string): string | undefined {
  const match = /(?:^|;)\s*proxy-ep=([^;\s]+)/i.exec(token);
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
  private cached: { readonly sourceKey: string; readonly generation: number; readonly session: CopilotSessionCredentials } | null = null;
  private readonly inflightByKey = new Map<string, Promise<CopilotSessionCredentials>>();
  private generation = 0;

  constructor(private readonly options?: {
    readonly fetchImpl?: CloudAuthFetchLike | undefined;
    readonly dnsLookupFn?: DnsLookupFn | undefined;
    readonly now?: (() => number) | undefined;
  }) {}

  invalidate(): void {
    this.generation += 1;
    this.cached = null;
    this.inflightByKey.clear();
  }

  parseSourceCredential(raw: string): { readonly token: string; readonly domain: string } {
    const trimmed = raw.trim();
    if (trimmed.startsWith('{')) {
      let parsed: { token?: unknown; domain?: unknown } | undefined;
      try {
        const json = JSON.parse(trimmed) as unknown;
        if (json && typeof json === 'object' && !Array.isArray(json)) {
          parsed = json as { token?: unknown; domain?: unknown };
        }
      } catch {
        // Not valid JSON; treat as raw token
      }
      if (parsed && typeof parsed.token === 'string' && parsed.token.trim()) {
        if (parsed.domain !== undefined && typeof parsed.domain !== 'string') {
          throw new Error('Invalid GitHub domain: must be a string');
        }
        return {
          token: parsed.token.trim(),
          domain: normalizeGitHubDomain(parsed.domain),
        };
      }
    }
    return { token: trimmed, domain: 'github.com' };
  }

  async resolveSession(rawSource: string, signal?: AbortSignal): Promise<CopilotSessionCredentials> {
    const { token: sourceToken, domain } = this.parseSourceCredential(rawSource);
    const now = (this.options?.now ?? Date.now)();
    const cacheKey = `${domain}:${sourceToken}`;
    if (
      (this.cached && this.cached.sourceKey !== cacheKey)
      || (this.inflightByKey.size > 0 && !this.inflightByKey.has(cacheKey))
    ) {
      this.generation += 1;
      this.cached = null;
      this.inflightByKey.clear();
    }
    const startGen = this.generation;

    if (sourceToken.startsWith('tid=')) {
      if (signal?.aborted) {
        throw createAbortError(signal);
      }
      const proxyBase = extractCopilotProxyEndpoint(sourceToken, domain);
      const apiBaseUrl = proxyBase ?? resolveCopilotDomainEndpoints(domain).defaultApiBase;
      await raceWithAbortSignal(
        resolveSafePublicDestination(apiBaseUrl, this.options?.dnsLookupFn, { requireHttps: true }),
        signal,
      );
      return {
        token: sourceToken,
        apiBaseUrl,
        expiresAt: now + COPILOT_DIRECT_SESSION_WINDOW_MS,
        direct: false,
      };
    }

    if (
      this.cached
      && this.cached.generation === startGen
      && this.cached.sourceKey === cacheKey
      && this.cached.session.expiresAt - COPILOT_SESSION_EXPIRY_MARGIN_MS > now
    ) {
      return this.cached.session;
    }

    const existing = this.inflightByKey.get(cacheKey);
    if (existing) return raceWithAbortSignal(existing, signal);
    if (signal?.aborted) {
      throw createAbortError(signal);
    }

    const promise = this.doResolveSession(sourceToken, domain, cacheKey, startGen, now).finally(() => {
      if (this.inflightByKey.get(cacheKey) === promise) {
        this.inflightByKey.delete(cacheKey);
      }
    });
    void promise.catch(() => {});
    this.inflightByKey.set(cacheKey, promise);
    return raceWithAbortSignal(promise, signal);
  }

  private async doResolveSession(
    sourceToken: string,
    domain: string,
    cacheKey: string,
    startGen: number,
    now: number,
  ): Promise<CopilotSessionCredentials> {
    const fetchFn = this.options?.fetchImpl ?? fetch;
    const endpoints = resolveCopilotDomainEndpoints(domain);
    const tokenDest = await resolveSafePublicDestination(endpoints.tokenUrl, this.options?.dnsLookupFn, { requireHttps: true });
    const commonHeaders = {
      Authorization: `Bearer ${sourceToken}`,
      Accept: 'application/json',
      'Editor-Version': `GoodVibes/${GOODVIBES_VERSION}`,
      'User-Agent': `GoodVibes/${GOODVIBES_VERSION}`,
      'X-Github-Api-Version': '2025-04-01',
    };

    const res = await fetchPinnedDestination(tokenDest, fetchFn, {
      method: 'GET',
      headers: commonHeaders,
      redirect: 'manual',
      signal: AbortSignal.timeout(15_000),
    });
    if (res.ok) {
      const rawJson = await readBoundedJsonStrict(res, 1024 * 1024, 'Copilot session exchange');
      const json = asRecord(rawJson);
      if (!json) {
        throw new ProviderHttpError('GitHub Copilot token exchange returned a non-object JSON response', { statusCode: 502 });
      }
      const tokenVal = json['token'];
      if (typeof tokenVal !== 'string' || !tokenVal) {
        throw new Error('GitHub Copilot token exchange response missing token');
      }
      const rawExpiresAt = json['expires_at'];
      const parsedExp = typeof rawExpiresAt === 'number' && Number.isFinite(rawExpiresAt)
        ? rawExpiresAt
        : typeof rawExpiresAt === 'string' && /^\d+(?:\.\d+)?$/.test(rawExpiresAt.trim())
          ? Number(rawExpiresAt.trim())
          : Math.floor(now / 1000) + 1800;
      const expiresAt = parsedExp < 1e11 ? parsedExp * 1000 : parsedExp;
      if (!Number.isFinite(expiresAt) || expiresAt <= now) {
        throw new ProviderHttpError('GitHub Copilot token exchange returned an already-expired session token', { statusCode: 401 });
      }
      let apiBaseUrl = extractCopilotProxyEndpoint(tokenVal, domain) ?? endpoints.defaultApiBase;
      const endpointsRec = asRecord(json['endpoints']);
      if (typeof endpointsRec?.['api'] === 'string') {
        try {
          const parsedApi = new URL(endpointsRec['api']);
          if (parsedApi.protocol === 'https:' && !parsedApi.port && isAllowedCopilotApiHost(parsedApi.hostname, domain)) {
            apiBaseUrl = `https://${parsedApi.hostname}`;
          }
        } catch {
          // Keep validated default
        }
      }
      await resolveSafePublicDestination(apiBaseUrl, this.options?.dnsLookupFn, { requireHttps: true });
      const session: CopilotSessionCredentials = { token: tokenVal, apiBaseUrl, expiresAt, direct: false };
      if (this.generation === startGen) {
        this.cached = { sourceKey: cacheKey, generation: startGen, session };
      }
      return session;
    }

    await res.body?.cancel().catch(() => {});

    // 403/404 direct-token fallback (e.g., gho_ user OAuth tokens)
    if (COPILOT_DIRECT_TOKEN_STATUSES.has(res.status)) {
      const acctDest = await resolveSafePublicDestination(endpoints.accountUrl, this.options?.dnsLookupFn, { requireHttps: true });
      const acctRes = await fetchPinnedDestination(acctDest, fetchFn, {
        method: 'GET',
        headers: commonHeaders,
        redirect: 'manual',
        signal: AbortSignal.timeout(15_000),
      });
      if (!acctRes.ok) {
        await acctRes.body?.cancel().catch(() => {});
        throw new ProviderHttpError(`GitHub Copilot direct account check failed (HTTP ${acctRes.status})`, { statusCode: acctRes.status });
      }
      const rawAcctJson = await readBoundedJsonStrict(acctRes, 1024 * 1024, 'Copilot account');
      const acctJson = asRecord(rawAcctJson);
      if (!acctJson) {
        throw new ProviderHttpError('GitHub Copilot account check returned a non-object JSON response', { statusCode: 502 });
      }
      let apiBaseUrl = endpoints.defaultApiBase;
      const acctEndpoints = asRecord(acctJson['endpoints']);
      if (typeof acctEndpoints?.['api'] === 'string') {
        try {
          const parsedApi = new URL(acctEndpoints['api']);
          if (parsedApi.protocol === 'https:' && !parsedApi.port && isAllowedCopilotApiHost(parsedApi.hostname, domain)) {
            apiBaseUrl = `https://${parsedApi.hostname}`;
          }
        } catch {
          // Keep validated default
        }
      }
      await resolveSafePublicDestination(apiBaseUrl, this.options?.dnsLookupFn, { requireHttps: true });
      const session: CopilotSessionCredentials = {
        token: sourceToken,
        apiBaseUrl,
        expiresAt: now + COPILOT_DIRECT_SESSION_WINDOW_MS,
        direct: true,
      };
      if (this.generation === startGen) {
        this.cached = { sourceKey: cacheKey, generation: startGen, session };
      }
      return session;
    }

    throw new ProviderHttpError(`GitHub Copilot token exchange failed (HTTP ${res.status})`, { statusCode: res.status });
  }
}

export async function startCopilotDeviceAuth(options?: {
  readonly domain?: string | undefined;
  readonly clientId?: string | undefined;
  readonly signal?: AbortSignal | undefined;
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
  const deviceDest = await resolveSafePublicDestination(`https://${domain}/login/device/code`, options?.dnsLookupFn, { requireHttps: true });
  const res = await fetchPinnedDestination(deviceDest, fetchFn, {
    method: 'POST',
    redirect: 'error',
    signal: combineTimeoutSignal(15_000, options?.signal),
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'User-Agent': `GoodVibes-Copilot-Auth/${GOODVIBES_VERSION}`,
    },
    body: JSON.stringify({
      client_id: options?.clientId ?? DEFAULT_COPILOT_OAUTH_CLIENT_ID,
      scope: 'read:user',
    }),
  });
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw new ProviderHttpError(`GitHub Copilot device auth start failed (HTTP ${res.status})`, { statusCode: res.status });
  }
  const rawData = await readBoundedJsonStrict(res, 1024 * 1024, 'Copilot device auth');
  const data = asRecord(rawData);
  if (!data) {
    throw new ProviderHttpError('GitHub Copilot device auth returned a non-object JSON response', { statusCode: 502 });
  }
  const deviceCode = typeof data['device_code'] === 'string' ? data['device_code'] : '';
  const userCode = typeof data['user_code'] === 'string' ? data['user_code'] : '';
  const verificationUri = typeof data['verification_uri'] === 'string' ? data['verification_uri'] : '';
  if (!deviceCode || !userCode || !verificationUri) {
    throw new Error('GitHub Copilot device auth response missing required fields');
  }
  const verifyUrl = new URL(verificationUri);
  if (verifyUrl.origin !== `https://${domain}`) {
    throw new Error(`Unexpected Copilot verification_uri origin "${verifyUrl.origin}" (expected https://${domain})`);
  }
  if (verifyUrl.username !== '' || verifyUrl.password !== '') {
    throw new Error('Copilot verification_uri must not embed credentials');
  }
  const rawInterval = data['interval'];
  const rawExpiresIn = data['expires_in'];
  return {
    domain,
    deviceCode,
    userCode,
    verificationUri: verifyUrl.toString(),
    intervalSec: typeof rawInterval === 'number' && Number.isFinite(rawInterval) && rawInterval > 0 ? rawInterval : 5,
    expiresInSec: typeof rawExpiresIn === 'number' && Number.isFinite(rawExpiresIn) && rawExpiresIn > 0 ? rawExpiresIn : 900,
  };
}

export async function pollCopilotDeviceAuth(input: {
  readonly domain?: string | undefined;
  readonly clientId?: string | undefined;
  readonly deviceCode: string;
  readonly signal?: AbortSignal | undefined;
  readonly fetchImpl?: CloudAuthFetchLike | undefined;
  readonly dnsLookupFn?: DnsLookupFn | undefined;
}): Promise<
  | { readonly status: 'authorized'; readonly accessToken: string; readonly domain: string }
  | { readonly status: 'pending' | 'slow_down'; readonly extraIntervalSec?: number | undefined }
> {
  const domain = normalizeGitHubDomain(input.domain);
  const fetchFn = input.fetchImpl ?? fetch;
  const tokenDest = await resolveSafePublicDestination(`https://${domain}/login/oauth/access_token`, input.dnsLookupFn, { requireHttps: true });
  const res = await fetchPinnedDestination(tokenDest, fetchFn, {
    method: 'POST',
    redirect: 'error',
    signal: combineTimeoutSignal(15_000, input.signal),
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'User-Agent': `GoodVibes-Copilot-Auth/${GOODVIBES_VERSION}`,
    },
    body: JSON.stringify({
      client_id: input.clientId ?? DEFAULT_COPILOT_OAUTH_CLIENT_ID,
      device_code: input.deviceCode,
      grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
    }),
  });
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw new ProviderHttpError(`GitHub Copilot device poll failed (HTTP ${res.status})`, { statusCode: res.status });
  }
  const rawData = await readBoundedJsonStrict(res, 1024 * 1024, 'Copilot device poll');
  const data = asRecord(rawData);
  if (!data) {
    throw new ProviderHttpError('GitHub Copilot device poll returned a non-object JSON response', { statusCode: 502 });
  }
  if (data['access_token'] !== undefined && typeof data['access_token'] !== 'string') {
    throw new ProviderHttpError('GitHub Copilot device poll returned a non-string access_token', { statusCode: 502 });
  }
  if (typeof data['access_token'] === 'string' && data['access_token']) {
    return { status: 'authorized', accessToken: data['access_token'], domain };
  }
  const errorCode = typeof data['error'] === 'string' ? data['error'] : undefined;
  const errorDesc = typeof data['error_description'] === 'string' && data['error_description'] ? data['error_description'] : undefined;
  if (errorCode === 'authorization_pending') return { status: 'pending' };
  if (errorCode === 'slow_down') return { status: 'slow_down', extraIntervalSec: 5 };
  if (errorCode === 'access_denied') {
    throw new ProviderHttpError(errorDesc ?? 'GitHub Copilot authorization denied', { statusCode: 403 });
  }
  if (errorCode === 'expired_token') {
    throw new ProviderHttpError(errorDesc ?? 'GitHub Copilot device code expired', { statusCode: 408 });
  }
  throw new ProviderHttpError(errorDesc ?? errorCode ?? 'GitHub Copilot device authorization failed', { statusCode: 400 });
}
