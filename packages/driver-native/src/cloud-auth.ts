import { createHash, createHmac, createSign, randomBytes } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { firstChars, readableErrorBody, refusal } from '@goodvibes/contracts';
import { GOODVIBES_VERSION } from '@goodvibes/contracts/version';
import {
  pinnedHttpRequestAnyAddress,
  readBoundedTextStrict,
  readFittingText,
  requestUntilSilent,
  resolveSafePublicDestination,
  resolveSafeServiceDestination,
  type DnsLookupFn,
  type ResolvedDestination,
} from '@goodvibes/sandbox';
import { refusedSignIn, sentElsewhere, unreadableAnswer } from './provider-error.ts';
import { ProviderHttpError } from './retry.ts';

/**
 * Real Cloud & Subscription Auth implementations lifted from `main`:
 * 1. AWS SigV4 HMAC-SHA256 signing + Amazon Bedrock control-plane model & inference-profile listing
 * 2. Google ADC (authorized_user refresh token + service_account RS256 JWT) & Vertex Anthropic transform/listing
 * 3. OpenAI ChatGPT / Codex OAuth subscription auto-refresh (60s skew + 401/403 retry backstop + JWT account ID)
 * 4. GitHub Copilot multi-domain Device Flow + Session Exchange (`;proxy-ep=` allowlist + 403/404 direct fallback)
 */

export type CloudAuthFetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/** Ends when nothing comes any more, or with `init.signal`. */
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
  return requestUntilSilent(url.host, async (signal) => {
    if (fetchFn === fetch && dest.addresses.length > 0) {
      const resp = await pinnedHttpRequestAnyAddress(url, dest.addresses, {
        method: init.method ?? 'GET',
        headers: init.headers,
        body: init.body,
        signal,
      });
      if (redirectMode === 'error' && resp.status >= 300 && resp.status < 400) {
        await resp.body?.cancel().catch(() => {});
        throw sentElsewhere(url.host, resp, url.href);
      }
      return resp;
    }
    return fetchFn(url.toString(), {
      method: init.method ?? 'GET',
      redirect: redirectMode,
      ...(init.headers !== undefined ? { headers: init.headers } : {}),
      ...(init.body !== undefined ? { body: init.body } : {}),
      signal,
    });
  }, init.signal);
}

/** What a cloud answers when it is asked for its models. */
async function readModelList(who: string, resp: Response): Promise<Record<string, unknown>> {
  const text = await readFittingText(resp, `The list of models of ${who}`);
  if (!resp.ok) throw new ProviderHttpError(refusal(who, resp.status, readableErrorBody(text)).message, { statusCode: resp.status });
  let listed: Record<string, unknown> | null = null;
  try { listed = asRecord(JSON.parse(text)); } catch { /* a page, or nothing at all */ }
  if (!listed) throw new ProviderHttpError(`${who} answers, but not with a list of models`, { statusCode: 502 });
  return listed;
}

/** What a service answers to a sign-in. */
async function readSignIn(who: string, resp: Response): Promise<Record<string, unknown>> {
  const text = await readBoundedTextStrict(resp, 1024 * 1024, `The answer of ${who}`);
  let answer: Record<string, unknown> | null = null;
  try { answer = asRecord(JSON.parse(text)); } catch { /* a page, or nothing at all */ }
  if (!answer) throw noSignIn(who);
  return answer;
}

const noSignIn = (who: string): ProviderHttpError => unreadableAnswer(who, 'there is no sign-in in it');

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

const REGION_RE = /^[a-z0-9-]+$/i;

export function assertValidCloudRegion(region: string): string {
  const clean = region.trim();
  if (!REGION_RE.test(clean)) {
    throw new Error(`"${firstChars(clean, 100)}" is not a region. One has only letters, digits and hyphens, for example us-east5. Enter it under Settings → Providers.`);
  }
  return clean.toLowerCase();
}

export function resolveBedrockRuntimeBaseUrl(region: string, mantle = false, override?: string): string {
  if (override?.trim()) return override.trim().replace(/\/$/, '');
  const safeRegion = assertValidCloudRegion(region);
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
  const region = assertValidCloudRegion(input.credentials.region);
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
  const safeRegion = assertValidCloudRegion(options.region);
  const dest = await resolveSafeServiceDestination(
    options.controlPlaneBaseUrl ?? `https://bedrock.${safeRegion}.amazonaws.com`,
    'Bedrock control plane URL',
    { dnsLookupFn: options.dnsLookupFn, signal: options.signal },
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
    throw new Error('There is no key for Amazon Bedrock yet. Enter it under Settings → Providers.');
  };

  const fmUrl = `${baseUrl}/foundation-models`;
  const fmRes = await fetchPinnedDestination(dest, fetchFn, {
    method: 'GET',
    headers: authHeadersFor(fmUrl),
    redirect: 'manual',
    signal: options.signal,
  }, new URL(fmUrl));
  const fmJson = await readModelList('Amazon Bedrock', fmRes);
  const summariesRaw = fmJson['modelSummaries'];
  if (summariesRaw !== undefined && !Array.isArray(summariesRaw)) {
    throw new ProviderHttpError('Amazon Bedrock answers, but not with a list of models', { statusCode: 502 });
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
    const ipUrl = `${baseUrl}/inference-profiles?type=SYSTEM_DEFINED&maxResults=1000`;
    const ipRes = await fetchPinnedDestination(dest, fetchFn, {
      method: 'GET',
      headers: authHeadersFor(ipUrl),
      redirect: 'manual',
      signal: options.signal,
    }, new URL(ipUrl));
    const profilesRaw = (await readModelList('Amazon Bedrock', ipRes))['inferenceProfileSummaries'];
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
  const r = assertValidCloudRegion(region.trim() || 'global');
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

/** The project in a sign-in of Google Cloud: the one that pays for a person's, or that a service account belongs to. */
function projectIn(signIn: Record<string, unknown>): string | undefined {
  const project = signIn[signIn['type'] === 'service_account' ? 'project_id' : 'quota_project_id'];
  return (typeof project === 'string' && project.trim()) || undefined;
}

export function projectOfGoogleSignIn(env: Readonly<Record<string, string | undefined>>): string | undefined {
  try {
    return projectIn(asRecord(JSON.parse(readFileSync(resolveWellKnownAdcPath(env), 'utf8'))) ?? {});
  } catch {
    // Nobody is signed in, or it can't be read, which is said when it is used.
    return undefined;
  }
}

/** The project to use Google Vertex in. Refuses a missing one, and the name of a project where its ID belongs. */
export function assertVertexProject(id: string | undefined): string {
  if (!id?.trim()) {
    throw new Error('Google Vertex needs the ID of your Google Cloud project. Enter it under Settings → Providers.');
  }
  if (!/^[a-z0-9][a-z0-9.:-]*$/i.test(id)) {
    throw new Error(`"${firstChars(id, 100)}" is not the ID of a Google Cloud project. Google shows the ID beside the name of the project, for example my-project-123456. Enter it under Settings → Providers.`);
  }
  return id;
}

interface AdcServiceAccount {
  readonly client_email: string;
  readonly private_key: string;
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

/** What Google gave for the sign-in of this computer, whatever project it is used in. */
interface GoogleSignIn extends Pick<VertexAccessToken, 'accessToken' | 'expiresAt'> {
  readonly ownProject: string | undefined;
  /** A person's: each call names a project that pays for it. */
  readonly isPersons: boolean;
}

function usedIn(project: string | undefined, { accessToken, expiresAt, ownProject, isPersons }: GoogleSignIn): VertexAccessToken {
  return {
    accessToken,
    expiresAt,
    projectId: project ?? ownProject,
    quotaProjectId: isPersons ? ownProject ?? project : undefined,
  };
}

const ALLOWED_GOOGLE_OAUTH_TOKEN_URIS: ReadonlySet<string> = new Set([
  'https://oauth2.googleapis.com/token',
  'https://www.googleapis.com/oauth2/v4/token',
]);

const notGoogles = (address: string): Error =>
  new Error(`The file with the sign-in for Google Cloud names an address that is not one of Google's sign-in: ${firstChars(address, 200)}. Create the file again at Google Cloud.`);

export function assertAllowedGoogleTokenUri(rawUri: string): string {
  const trimmed = rawUri.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw notGoogles(trimmed);
  }
  if (
    parsed.protocol !== 'https:'
    || parsed.port !== ''
    || parsed.username !== ''
    || parsed.password !== ''
    || parsed.search !== ''
    || parsed.hash !== ''
  ) {
    throw notGoogles(trimmed);
  }
  const normalized = `${parsed.origin.toLowerCase()}${parsed.pathname}`;
  if (!ALLOWED_GOOGLE_OAUTH_TOKEN_URIS.has(normalized)) {
    throw notGoogles(normalized);
  }
  return normalized;
}

const unusableSignIn = (path: string): Error =>
  new Error(`GoodVibes can't use the sign-in for Google Cloud in ${path}. Sign in again on this computer with "gcloud auth application-default login", or use the key file of a service account.`);

export class GoogleVertexAuthManager {
  private cached: { readonly token: GoogleSignIn; readonly adcStamp: string; readonly generation: number } | null = null;
  private inflight: { readonly adcStamp: string; readonly generation: number; readonly promise: Promise<GoogleSignIn> } | null = null;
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

  /** `project`: the one to use it in. Without it that is the one in the sign-in of this computer. */
  async getAccessToken(explicitToken?: string, signal?: AbortSignal, project?: string): Promise<VertexAccessToken> {
    const now = (this.options?.now ?? Date.now)();
    if (explicitToken?.trim()) return { accessToken: explicitToken.trim(), expiresAt: now + 3_600_000, projectId: project };
    return usedIn(project, await this.signIn(now, signal));
  }

  private async signIn(now: number, signal: AbortSignal | undefined): Promise<GoogleSignIn> {
    const env = this.options?.env ?? process.env;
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

    const promise = this.refreshFromAdc(adcPath, stamp, gen, now).finally(() => {
      if (this.inflight?.promise === promise) {
        this.inflight = null;
      }
    });
    void promise.catch(() => {});
    this.inflight = { adcStamp: stamp, generation: gen, promise };
    return raceWithAbortSignal(promise, signal);
  }

  private async refreshFromAdc(
    adcPath: string,
    adcStamp: string,
    startGen: number,
    now: number,
  ): Promise<GoogleSignIn> {
    if (!existsSync(adcPath)) {
      throw new Error(`There is no sign-in for Google Vertex yet. Enter a token under Settings → Providers, or sign in on this computer with "gcloud auth application-default login": GoodVibes then takes the sign-in from ${adcPath}.`);
    }
    let raw: Record<string, unknown> | null = null;
    try { raw = asRecord(JSON.parse(readFileSync(adcPath, 'utf8'))); } catch { /* no JSON, or it can't be read */ }
    if (!raw) throw unusableSignIn(adcPath);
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
    } else if (
      adcType === 'service_account'
      && typeof raw['client_email'] === 'string' && raw['client_email']
      && typeof raw['private_key'] === 'string' && raw['private_key']
    ) {
      const sa: AdcServiceAccount = { client_email: raw['client_email'], private_key: raw['private_key'] };
      const assertion = createServiceAccountJwtAssertion(sa, Math.floor(now / 1000), validatedTokenUrl);
      form.set('grant_type', 'urn:ietf:params:oauth:grant-type:jwt-bearer');
      form.set('assertion', assertion);
    } else {
      throw unusableSignIn(adcPath);
    }

    const res = await fetchPinnedDestination(tokenDest, fetchFn, {
      method: 'POST',
      redirect: 'error',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
    });
    if (!res.ok) throw await refusedSignIn('Google', res, [...form.values()]);
    const json = await readSignIn('Google', res);
    if (typeof json['access_token'] !== 'string' || !json['access_token']) throw noSignIn('Google');
    const expiresInSec = typeof json['expires_in'] === 'number' && Number.isFinite(json['expires_in']) ? json['expires_in'] : 3600;
    const token: GoogleSignIn = {
      accessToken: json['access_token'],
      expiresAt: now + expiresInSec * 1000,
      ownProject: projectIn(raw),
      isPersons: adcType === 'authorized_user',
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
  readonly projectId: string | undefined;
  readonly region: string;
  readonly model: string;
  readonly stream: boolean;
}): string {
  const cleanModel = input.model.replace(/^anthropic-vertex[/:]/i, '');
  const safeProjectId = encodeURIComponent(assertVertexProject(input.projectId));
  const safeRegion = assertValidCloudRegion(input.region);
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
    { dnsLookupFn: options.dnsLookupFn, signal: options.signal },
  );
  // Google has this list only here, and answers the models themselves at /v1.
  const url = new URL(`${dest.url.origin}${dest.url.pathname.replace(/\/$/, '').replace(/\/v1$/, '/v1beta1')}/publishers/anthropic/models`);
  const seen = new Set<string>();
  for (let hasMore = true; hasMore;) {
    const res = await fetchPinnedDestination(dest, fetchFn, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${options.accessToken}`,
        Accept: 'application/json',
        ...(options.quotaProjectId ? { 'x-goog-user-project': options.quotaProjectId } : {}),
      },
      redirect: 'manual',
      signal: options.signal,
    }, url);
    const json = await readModelList('Google Cloud', res);
    const publisherModels = json['publisherModels'];
    if (publisherModels !== undefined && !Array.isArray(publisherModels)) {
      throw new ProviderHttpError('Google Vertex answers, but not with a list of models', { statusCode: 502 });
    }
    const before = seen.size;
    for (const rawItem of publisherModels ?? []) {
      const item = asRecord(rawItem);
      const name = typeof item?.['name'] === 'string' ? item['name'] : '';
      if (!name) continue;
      const clean = name.replace(/^publishers\/anthropic\/models\//, '').replace(/@.*$/, '');
      if (clean) seen.add(`anthropic-vertex/${clean}`);
    }
    const next = json['nextPageToken'];
    // A page that brings nothing new would come for ever.
    hasMore = typeof next === 'string' && next !== '' && seen.size > before;
    if (hasMore) url.searchParams.set('pageToken', String(next));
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
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: form.toString(),
  });
  if (!res.ok) throw await refusedSignIn('ChatGPT', res, [input.code, input.codeVerifier]);
  const json = await readSignIn('ChatGPT', res);
  if (typeof json['access_token'] !== 'string' || !json['access_token']) throw noSignIn('ChatGPT');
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
      return { status: 'session-dead', reason: 'The sign-in at ChatGPT has run out (HTTP 401). Sign in again under Settings → Providers.' };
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
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
        body: form.toString(),
      });
    } catch (err) {
      return { status: 'unavailable', reason: err instanceof Error ? err.message : String(err) };
    }

    if (res.status === 400 || res.status === 401 || res.status === 403) {
      const { message } = await refusedSignIn('ChatGPT', res, [bundle.accessToken, ...(bundle.refreshToken ? [bundle.refreshToken] : [])]);
      if (this.generation === startGen && this.current?.bundle === bundle) {
        this.current = null;
      }
      return { status: 'session-dead', reason: message };
    }
    if (!res.ok) {
      const { message } = await refusedSignIn('ChatGPT', res, [bundle.accessToken, ...(bundle.refreshToken ? [bundle.refreshToken] : [])]);
      return { status: 'unavailable', reason: message };
    }
    let json: Record<string, unknown>;
    try {
      json = await readSignIn('ChatGPT', res);
    } catch (err) {
      return {
        status: 'unavailable',
        reason: err instanceof Error ? err.message : String(err),
      };
    }
    if (typeof json['access_token'] !== 'string' || !json['access_token']) {
      return { status: 'unavailable', reason: noSignIn('ChatGPT').message };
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
    throw new Error(`Invalid GitHub domain: "${domain}" is not on the internet`);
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
    });
    if (res.ok) {
      const json = await readSignIn('GitHub Copilot', res);
      const tokenVal = json['token'];
      if (typeof tokenVal !== 'string' || !tokenVal) throw noSignIn('GitHub Copilot');
      const rawExpiresAt = json['expires_at'];
      const parsedExp = typeof rawExpiresAt === 'number' && Number.isFinite(rawExpiresAt)
        ? rawExpiresAt
        : typeof rawExpiresAt === 'string' && /^\d+(?:\.\d+)?$/.test(rawExpiresAt.trim())
          ? Number(rawExpiresAt.trim())
          : Math.floor(now / 1000) + 1800;
      const expiresAt = parsedExp < 1e11 ? parsedExp * 1000 : parsedExp;
      if (!Number.isFinite(expiresAt) || expiresAt <= now) {
        throw new ProviderHttpError('GitHub Copilot sent a sign-in that has already run out (HTTP 401). See if the clock of this computer is right.', { statusCode: 401 });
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

    // 403/404 direct-token fallback (e.g., gho_ user OAuth tokens)
    if (COPILOT_DIRECT_TOKEN_STATUSES.has(res.status)) {
      await res.body?.cancel().catch(() => {});
      const acctDest = await resolveSafePublicDestination(endpoints.accountUrl, this.options?.dnsLookupFn, { requireHttps: true });
      const acctRes = await fetchPinnedDestination(acctDest, fetchFn, {
        method: 'GET',
        headers: commonHeaders,
        redirect: 'manual',
      });
      if (!acctRes.ok) throw await refusedSignIn('GitHub Copilot', acctRes, [sourceToken]);
      const acctJson = await readSignIn('GitHub Copilot', acctRes);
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

    throw await refusedSignIn('GitHub Copilot', res, [sourceToken]);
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
  const deviceDest = await resolveSafePublicDestination(`https://${domain}/login/device/code`, options?.dnsLookupFn, {
    requireHttps: true,
    signal: options?.signal,
  });
  const res = await fetchPinnedDestination(deviceDest, fetchFn, {
    method: 'POST',
    redirect: 'error',
    signal: options?.signal,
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
  if (!res.ok) throw await refusedSignIn(domain, res, []);
  const data = await readSignIn(domain, res);
  const deviceCode = typeof data['device_code'] === 'string' ? data['device_code'] : '';
  const userCode = typeof data['user_code'] === 'string' ? data['user_code'] : '';
  const verificationUri = typeof data['verification_uri'] === 'string' ? data['verification_uri'] : '';
  if (!deviceCode || !userCode || !URL.canParse(verificationUri)) throw noSignIn(domain);
  const verifyUrl = new URL(verificationUri);
  if (verifyUrl.origin !== `https://${domain}` || verifyUrl.username !== '' || verifyUrl.password !== '') {
    throw unreadableAnswer(domain, `the address it names for entering the code can't be right (${verifyUrl.host})`);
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
  const tokenDest = await resolveSafePublicDestination(`https://${domain}/login/oauth/access_token`, input.dnsLookupFn, {
    requireHttps: true,
    signal: input.signal,
  });
  const res = await fetchPinnedDestination(tokenDest, fetchFn, {
    method: 'POST',
    redirect: 'error',
    signal: input.signal,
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
  if (!res.ok) throw await refusedSignIn(domain, res, [input.deviceCode]);
  const data = await readSignIn(domain, res);
  if (data['access_token'] !== undefined && typeof data['access_token'] !== 'string') throw noSignIn(domain);
  if (typeof data['access_token'] === 'string' && data['access_token']) {
    return { status: 'authorized', accessToken: data['access_token'], domain };
  }
  const errorCode = typeof data['error'] === 'string' ? data['error'] : undefined;
  const errorDesc = typeof data['error_description'] === 'string' && data['error_description'] ? data['error_description'] : undefined;
  if (errorCode === 'authorization_pending') return { status: 'pending' };
  if (errorCode === 'slow_down') return { status: 'slow_down', extraIntervalSec: 5 };
  if (errorCode === 'access_denied') {
    throw new ProviderHttpError(errorDesc ?? `The sign-in was refused at ${domain}.`, { statusCode: 403 });
  }
  if (errorCode === 'expired_token') {
    throw new ProviderHttpError(errorDesc ?? 'The code has run out. Begin the sign-in again.', { statusCode: 408 });
  }
  throw new ProviderHttpError(refusal(domain, 400, errorDesc ?? errorCode).message, { statusCode: 400 });
}
