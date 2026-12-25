import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { GOODVIBES_VERSION } from '@goodvibes/contracts/version';
import {
  assertSafeServiceBaseUrl,
  discoverOpenAiModels,
  pinnedHttpRequestAnyAddress,
  readBoundedJsonStrict,
  resolveSafePublicDestination,
  resolveSafeServiceDestination,
  type DnsLookupFn,
  type ResolvedDestination,
} from '@goodvibes/sandbox';
import {
  BUILTIN_PROVIDER_MAP,
  BUILTIN_PROVIDERS,
  SUBSCRIPTION_PROVIDERS,
  type BuiltinProviderSpec,
  type ProviderWithStatus,
} from './provider-catalog.ts';
import {
  assertValidCloudRegion,
  extractChatGptAccountId,
  GitHubCopilotSessionManager,
  type GoogleVertexAuthManager,
  listBedrockModels,
  listVertexAnthropicModels,
  type OpenAiCodexAuthManager,
  resolveBedrockRuntimeBaseUrl,
  resolveVertexBaseUrl,
  resolveVertexProjectId,
  resolveWellKnownAdcPath,
} from './cloud-auth.ts';
import { ConnectionListError, readConnectionModels } from './connection-check.ts';
import { loadCustomProviders } from './connection-file.ts';
import { inputsOfEntry, type ModelInputs } from './model-inputs.ts';
import { ProviderHttpError } from './retry.ts';
import {
  asRecord,
  canReach,
  defaultResolveEndpointAsync,
  isUnresolvedSecretRef,
  lookupCredential,
  lookupCredentialAsync,
  parseLocalEnvEndpoints,
  parseProviderModel,
  qualifyDiscoveredModelId,
  type FetchLike,
  type NativeProviderEndpoint,
} from './wire-shared.ts';

/** Exchange a GitHub OAuth token for a short-lived GitHub Copilot API session token and dynamic endpoint host. */
export async function exchangeCopilotToken(
  githubToken: string,
  fetchImpl: FetchLike = fetch,
  options?: { readonly dnsLookupFn?: DnsLookupFn | undefined; readonly signal?: AbortSignal | undefined },
): Promise<{ readonly token: string; readonly expiresAt: number; readonly apiBaseUrl?: string | undefined }> {
  const manager = new GitHubCopilotSessionManager({
    fetchImpl,
    ...(options?.dnsLookupFn ? { dnsLookupFn: options.dnsLookupFn } : {}),
  });
  const session = await manager.resolveSession(githubToken, options?.signal);
  return {
    token: session.token,
    expiresAt: session.expiresAt,
    apiBaseUrl: session.apiBaseUrl,
  };
}

async function fetchPinnedDiscovery(
  dest: ResolvedDestination,
  fetchImpl: FetchLike,
  init: {
    readonly method?: string | undefined;
    readonly headers?: Record<string, string> | undefined;
    readonly body?: string | undefined;
    readonly signal?: AbortSignal | undefined;
  },
  targetUrl?: URL,
): Promise<Response> {
  const url = targetUrl ?? dest.url;
  if (fetchImpl === fetch && dest.addresses.length > 0) {
    const resp = await pinnedHttpRequestAnyAddress(url, dest.addresses, {
      method: init.method ?? 'GET',
      headers: init.headers,
      body: init.body,
      signal: init.signal,
    });
    if (resp.status >= 300 && resp.status < 400) {
      await resp.body?.cancel().catch(() => {});
      throw new Error(`Unexpected redirect (HTTP ${resp.status}) from ${url.origin}`);
    }
    return resp;
  }
  return fetchImpl(url.toString(), {
    method: init.method ?? 'GET',
    redirect: 'error',
    ...(init.headers !== undefined ? { headers: init.headers } : {}),
    ...(init.body !== undefined ? { body: init.body } : {}),
    ...(init.signal !== undefined ? { signal: init.signal } : {}),
  });
}

/** Poll an RFC 8628 OAuth 2.0 Device Authorization token endpoint once (returns pending, slow_down, or accessToken). */
export async function pollDeviceCodeOAuth(
  input: { readonly tokenUrl: string; readonly clientId: string; readonly deviceCode: string; readonly dnsLookupFn?: DnsLookupFn | undefined },
  fetchImpl: FetchLike = fetch,
  options?: { readonly dnsLookupFn?: DnsLookupFn | undefined; readonly signal?: AbortSignal | undefined },
): Promise<
  | { readonly status: 'authorized'; readonly accessToken: string; readonly tokenType?: string | undefined; readonly scope?: string | undefined }
  | { readonly status: 'pending' | 'slow_down' | 'expired' | 'denied'; readonly error?: string | undefined }
> {
  const dnsLookupFn = options?.dnsLookupFn ?? input.dnsLookupFn;
  const tokenDest = await resolveSafePublicDestination(input.tokenUrl.trim(), dnsLookupFn, { requireHttps: true });
  const timeoutSignal = AbortSignal.timeout(15_000);
  const reqSignal = options?.signal ? AbortSignal.any([timeoutSignal, options.signal]) : timeoutSignal;
  const resp = await fetchPinnedDiscovery(tokenDest, fetchImpl, {
    method: 'POST',
    headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: input.clientId,
      device_code: input.deviceCode,
      grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
    }).toString(),
    signal: reqSignal,
  });
  if (!resp.ok && resp.status !== 400) {
    await resp.body?.cancel().catch(() => {});
    throw new Error(`OAuth token poll failed: HTTP ${resp.status}`);
  }
  let rawData: unknown;
  try {
    rawData = await readBoundedJsonStrict(resp, 512 * 1024, 'OAuth token poll');
  } catch {
    throw new Error(`OAuth token poll failed: HTTP ${resp.status}`);
  }
  const data = asRecord(rawData);
  if (!data) {
    throw new ProviderHttpError('OAuth token poll returned a non-object JSON response', { statusCode: 502 });
  }
  if (resp.ok) {
    if (data['access_token'] !== undefined && typeof data['access_token'] !== 'string') {
      throw new ProviderHttpError('OAuth token poll returned a non-string access_token', { statusCode: 502 });
    }
    const accessToken = typeof data['access_token'] === 'string' ? data['access_token'] : '';
    const tokenType = typeof data['token_type'] === 'string' && data['token_type'] ? data['token_type'] : undefined;
    const scope = typeof data['scope'] === 'string' && data['scope'] ? data['scope'] : undefined;
    if (accessToken) {
      return {
        status: 'authorized',
        accessToken,
        ...(tokenType ? { tokenType } : {}),
        ...(scope ? { scope } : {}),
      };
    }
  } else if (typeof data['error'] !== 'string') {
    throw new Error(`OAuth token poll failed: HTTP ${resp.status}`);
  }
  const errorCode = typeof data['error'] === 'string' ? data['error'] : undefined;
  const errorDesc = typeof data['error_description'] === 'string' && data['error_description'] ? data['error_description'] : undefined;
  if (errorCode === 'authorization_pending') return { status: 'pending' };
  if (errorCode === 'slow_down') return { status: 'slow_down' };
  if (errorCode === 'expired_token') return { status: 'expired', error: errorDesc ?? 'Device code expired' };
  return { status: 'denied', error: errorDesc ?? errorCode ?? 'Authorization denied' };
}

/** Initiate an RFC 8628 OAuth 2.0 Device Authorization Grant flow (e.g. GitHub / OpenAI device auth). */
export async function startDeviceCodeOAuth(
  input: { readonly deviceAuthUrl: string; readonly clientId: string; readonly scope?: string | undefined; readonly dnsLookupFn?: DnsLookupFn | undefined },
  fetchImpl: FetchLike = fetch,
  options?: { readonly dnsLookupFn?: DnsLookupFn | undefined; readonly signal?: AbortSignal | undefined },
): Promise<{ readonly deviceCode: string; readonly userCode: string; readonly verificationUri: string; readonly intervalSec: number; readonly expiresInSec: number }> {
  const dnsLookupFn = options?.dnsLookupFn ?? input.dnsLookupFn;
  const authDest = await resolveSafePublicDestination(input.deviceAuthUrl.trim(), dnsLookupFn, { requireHttps: true });
  const timeoutSignal = AbortSignal.timeout(15_000);
  const reqSignal = options?.signal ? AbortSignal.any([timeoutSignal, options.signal]) : timeoutSignal;
  const resp = await fetchPinnedDiscovery(authDest, fetchImpl, {
    method: 'POST',
    headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: input.clientId, ...(input.scope ? { scope: input.scope } : {}) }).toString(),
    signal: reqSignal,
  });
  if (!resp.ok) {
    await resp.body?.cancel().catch(() => {});
    throw new Error(`OAuth device code request failed: HTTP ${resp.status}`);
  }
  const rawData = await readBoundedJsonStrict(resp, 512 * 1024, 'OAuth device code');
  const data = asRecord(rawData);
  if (!data) {
    throw new ProviderHttpError('OAuth device code returned a non-object JSON response', { statusCode: 502 });
  }
  const deviceCode = typeof data['device_code'] === 'string' ? data['device_code'] : '';
  const userCode = typeof data['user_code'] === 'string' ? data['user_code'] : '';
  const verificationUri = typeof data['verification_uri'] === 'string' ? data['verification_uri'] : '';
  if (!deviceCode || !userCode || !verificationUri) {
    throw new Error('OAuth device code response missing required fields');
  }
  const verifyDest = await resolveSafePublicDestination(verificationUri, dnsLookupFn, { requireHttps: true });
  const parsedVerify = verifyDest.url;
  const rawInterval = data['interval'];
  const rawExpiresIn = data['expires_in'];
  return {
    deviceCode,
    userCode,
    verificationUri: parsedVerify.toString(),
    intervalSec: typeof rawInterval === 'number' && Number.isFinite(rawInterval) && rawInterval > 0 ? rawInterval : 5,
    expiresInSec: typeof rawExpiresIn === 'number' && Number.isFinite(rawExpiresIn) && rawExpiresIn > 0 ? rawExpiresIn : 900,
  };
}

export interface ProviderDiscoveryContext {
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly customProvidersPath?: string | undefined;
  readonly resolveEndpoint?: ((model: string) => NativeProviderEndpoint | undefined) | undefined;
  readonly secretResolver?: ((key: string) => string | undefined) | undefined;
  readonly secretResolverAsync?: ((key: string) => Promise<string | undefined>) | undefined;
  readonly fetchImpl?: FetchLike | undefined;
  readonly dnsLookupFn?: DnsLookupFn | undefined;
  readonly vertexAuth: GoogleVertexAuthManager;
  readonly codexAuth: OpenAiCodexAuthManager;
  readonly copilotAuth: GitHubCopilotSessionManager;
  /** Gets how much each model can read, when the list of the provider says it. */
  readonly onContextWindows?: ((windows: ReadonlyArray<readonly [model: string, tokens: number]>) => void) | undefined;
  /** Gets what each model reads beside text, as far as the list of the provider says it. */
  readonly onInputs?: ((models: ReadonlyArray<readonly [model: string, inputs: ModelInputs]>) => void) | undefined;
}

/** How much a model of a subscription can read: often less than the same model reads with an API key. */
function subscriptionWindow(entry: Record<string, unknown>): number | undefined {
  const limits = asRecord(asRecord(entry['capabilities'])?.['limits']);
  return [entry['context_window'], limits?.['max_prompt_tokens'], limits?.['max_context_window_tokens']]
    .find((v): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0);
}

/** The key of a connection: the one that was typed in, or else the one its file entry names. */
export async function connectionKey(
  spec: BuiltinProviderSpec,
  env: Readonly<Record<string, string | undefined>>,
  ctx: Pick<ProviderDiscoveryContext, 'secretResolver' | 'secretResolverAsync'>,
): Promise<string | undefined> {
  return (await lookupCredentialAsync(spec.keySecret, env, ctx.secretResolverAsync, ctx.secretResolver))
    ?? lookupCredentialAsync(spec.apiKeyEnv, env, ctx.secretResolverAsync, ctx.secretResolver);
}

/** The models a connection lists and the ones that were typed in. Throws when there is a list that can't be read. */
async function discoverConnectionModels(
  ctx: ProviderDiscoveryContext,
  spec: BuiltinProviderSpec,
  env: Readonly<Record<string, string | undefined>>,
): Promise<string[]> {
  try {
    const listed = await readConnectionModels(
      { address: spec.defaultBaseUrl, format: spec.protocol, key: await connectionKey(spec, env, ctx) },
      { fetchImpl: ctx.fetchImpl, dnsLookupFn: ctx.dnsLookupFn },
    );
    const models = listed.map(({ id, window }) => ({ id: `${spec.id}/${id}`, window }));
    ctx.onContextWindows?.(models.flatMap(({ id, window }) => (window === undefined ? [] : [[id, window] as const])));
    return [...new Set([...models.map(({ id }) => id), ...spec.defaultModels])];
  } catch (error) {
    if (error instanceof ConnectionListError && error.hasNoList && spec.defaultModels.length > 0) return [...spec.defaultModels];
    throw error;
  }
}

/** Tells the list of a connection from the one it had with another address or with other names typed in. */
export function connectionMark(spec: Pick<BuiltinProviderSpec, 'defaultBaseUrl' | 'protocol' | 'defaultModels'>): string {
  return createHash('sha256').update(JSON.stringify([spec.defaultBaseUrl, spec.protocol, spec.defaultModels])).digest('hex').slice(0, 24);
}

/** The service of a subscription has no model list at all, as opposed to one that could not be read just now. */
export class NoModelListError extends Error {
  constructor() {
    super('This service has no model list.');
    this.name = 'NoModelListError';
  }
}

const MAX_SUBSCRIPTION_MODELS = 500;

/** The entries of a subscription's model list. Anything but a list says why there is none. */
async function readSubscriptionModels(resp: Response, label: string): Promise<Record<string, unknown>[]> {
  if (!resp.ok) {
    await resp.body?.cancel().catch(() => {});
    if (resp.status === 404 || resp.status === 405 || resp.status === 501) throw new NoModelListError();
    if (resp.status === 401 || resp.status === 403) {
      throw new Error(`The service refused the sign-in (HTTP ${resp.status}).`);
    }
    throw new Error(`The service answered with HTTP ${resp.status}.`);
  }
  const body = asRecord(await readBoundedJsonStrict(resp, 4 * 1024 * 1024, label));
  const entries = Array.isArray(body?.['models']) ? body['models'] : Array.isArray(body?.['data']) ? body['data'] : [];
  return entries.flatMap((entry) => {
    const model = asRecord(entry);
    return model ? [model] : [];
  });
}

/** Live `/models` list of a provider. A subscription without one throws; with an API key the built-in names stand in. */
export async function discoverProviderModelsLive(
  ctx: ProviderDiscoveryContext,
  providerId: string,
): Promise<string[]> {
    const env = ctx.env ?? process.env;
    const spec = BUILTIN_PROVIDER_MAP.get(providerId.toLowerCase())
      ?? loadCustomProviders(ctx.customProvidersPath).find((p) => p.id === providerId.toLowerCase());
    if (!spec) return [];
    if (spec.isConnection) return discoverConnectionModels(ctx, spec, env);
    if (SUBSCRIPTION_PROVIDERS.has(spec.id)) return discoverSubscriptionModels(ctx, spec, env);
    const rawBaseUrl = (spec.baseUrlEnv && Object.hasOwn(env, spec.baseUrlEnv) ? env[spec.baseUrlEnv]?.trim() : undefined) || spec.defaultBaseUrl;
    const apiKey =
      (await lookupCredentialAsync(spec.apiKeyEnv, env, ctx.secretResolverAsync, ctx.secretResolver))
      ?? (await lookupCredentialAsync(spec.altApiKeyEnv, env, ctx.secretResolverAsync, ctx.secretResolver));
    const fetchImpl = ctx.fetchImpl ?? fetch;
    try {
      // Amazon Bedrock control-plane model & inference-profile discovery (SigV4 or Bearer)
      if (spec.id === 'amazon-bedrock') {
        const region = env['AWS_REGION']?.trim() || env['AWS_DEFAULT_REGION']?.trim() || 'us-east-1';
        const bearerToken = await lookupCredentialAsync('AWS_BEARER_TOKEN_BEDROCK', env, ctx.secretResolverAsync, ctx.secretResolver);
        const accessKeyId = await lookupCredentialAsync('AWS_ACCESS_KEY_ID', env, ctx.secretResolverAsync, ctx.secretResolver);
        const secretAccessKey = await lookupCredentialAsync('AWS_SECRET_ACCESS_KEY', env, ctx.secretResolverAsync, ctx.secretResolver);
        const sessionToken = await lookupCredentialAsync('AWS_SESSION_TOKEN', env, ctx.secretResolverAsync, ctx.secretResolver);
        if (bearerToken || (accessKeyId && secretAccessKey)) {
          const listed = await listBedrockModels({
            region,
            idPrefix: spec.id,
            bearerToken,
            awsCredentials: accessKeyId && secretAccessKey ? { accessKeyId, secretAccessKey, sessionToken } : undefined,
            fetchImpl,
            ...(ctx.dnsLookupFn ? { dnsLookupFn: ctx.dnsLookupFn } : {}),
          });
          if (listed.length > 0) return listed.map((m) => m.id);
        }
        return [...spec.defaultModels];
      }
      // Amazon Bedrock Mantle uses its own OpenAI-compatible runtime/gateway base URL
      // (`BEDROCK_MANTLE_BASE_URL` / `AWS_BEDROCK_MANTLE_BASE_URL` or regional Mantle URL) and MUST NOT
      // send `BEDROCK_MANTLE_API_KEY` to the public AWS Bedrock control plane.
      if (spec.id === 'amazon-bedrock-mantle') {
        const region = assertValidCloudRegion(
          env['AWS_REGION']?.trim() || env['AWS_DEFAULT_REGION']?.trim() || 'us-east-1',
          'AWS region',
        );
        const override = env['BEDROCK_MANTLE_BASE_URL']?.trim() || env['AWS_BEDROCK_MANTLE_BASE_URL']?.trim();
        const mantleUrl = resolveBedrockRuntimeBaseUrl(region, true, override);
        const bearerToken =
          (await lookupCredentialAsync('BEDROCK_MANTLE_API_KEY', env, ctx.secretResolverAsync, ctx.secretResolver))
          ?? (await lookupCredentialAsync('AWS_BEARER_TOKEN_BEDROCK', env, ctx.secretResolverAsync, ctx.secretResolver));
        if (!bearerToken && !override) {
          return [...spec.defaultModels];
        }
        const mantleDest = await resolveSafeServiceDestination(mantleUrl, 'Provider "amazon-bedrock-mantle" baseUrl', {
          ...(ctx.dnsLookupFn ? { dnsLookupFn: ctx.dnsLookupFn } : {}),
        });
        const mantleBase = `${mantleDest.url.origin}${mantleDest.url.pathname.replace(/\/$/, '')}`;
        const resp = await fetchPinnedDiscovery(
          mantleDest,
          fetchImpl,
          {
            method: 'GET',
            headers: {
              accept: 'application/json',
              ...(bearerToken ? { authorization: `Bearer ${bearerToken}` } : {}),
            },
            signal: AbortSignal.timeout(8_000),
          },
          new URL(`${mantleBase}/models`),
        );
        if (!resp.ok) {
          await resp.body?.cancel().catch(() => {});
          return [...spec.defaultModels];
        }
        const rawData = await readBoundedJsonStrict(resp, 512 * 1024, 'Bedrock Mantle models');
        const dataRec = asRecord(rawData);
        const entries = Array.isArray(dataRec?.['data']) ? dataRec['data'] : [];
        const ids: string[] = [];
        for (const item of entries) {
          const m = asRecord(item);
          const rawId = typeof m?.['id'] === 'string' ? m['id'].trim() : '';
          if (!rawId) continue;
          ids.push(qualifyDiscoveredModelId(spec.id, rawId));
          if (ids.length >= 100) break;
        }
        return ids.length > 0 ? ids : [...spec.defaultModels];
      }
      // Anthropic on Google Vertex live publisher model discovery via ADC/OAuth
      if (spec.id === 'anthropic-vertex') {
        const region = env['GOOGLE_CLOUD_LOCATION']?.trim() || env['CLOUD_ML_REGION']?.trim() || 'global';
        const token = await ctx.vertexAuth.getAccessToken(apiKey);
        const listed = await listVertexAnthropicModels({
          region,
          accessToken: token.accessToken,
          ...(token.quotaProjectId ? { quotaProjectId: token.quotaProjectId } : {}),
          baseUrlOverride: env['ANTHROPIC_VERTEX_BASE_URL'],
          fetchImpl,
          ...(ctx.dnsLookupFn ? { dnsLookupFn: ctx.dnsLookupFn } : {}),
        });
        return listed.length > 0 ? listed : [...spec.defaultModels];
      }
      const baseDest = await resolveSafeServiceDestination(rawBaseUrl, `Provider "${spec.id}" baseUrl`, {
        ...(ctx.dnsLookupFn ? { dnsLookupFn: ctx.dnsLookupFn } : {}),
      });
      const safeBase = `${baseDest.url.origin}${baseDest.url.pathname.replace(/\/$/, '')}`;
      if (spec.protocol === 'anthropic') {
        const anthBase = safeBase.replace(/\/$/, '');
        const v1Base = /\/v1$/i.test(anthBase) ? anthBase : `${anthBase}/v1`;
        const resp = await fetchPinnedDiscovery(baseDest, fetchImpl, {
          method: 'GET',
          headers: {
            accept: 'application/json',
            'anthropic-version': '2023-06-01',
            ...(apiKey ? { 'x-api-key': apiKey } : {}),
          },
          signal: AbortSignal.timeout(8_000),
        }, new URL(`${v1Base}/models`));
        if (!resp.ok) {
          await resp.body?.cancel().catch(() => {});
          return [...spec.defaultModels];
        }
        const rawData = await readBoundedJsonStrict(resp, 512 * 1024, 'Anthropic models');
        const dataRec = asRecord(rawData);
        const entries = Array.isArray(dataRec?.['data']) ? dataRec['data'] : [];
        const ids: string[] = [];
        const said: Array<readonly [string, ModelInputs]> = [];
        for (const item of entries) {
          const m = asRecord(item);
          if (!m) continue;
          const rawId = typeof m['id'] === 'string' ? m['id'].trim() : '';
          if (!rawId) continue;
          const id = qualifyDiscoveredModelId(spec.id, rawId);
          ids.push(id);
          said.push([id, inputsOfEntry(m)]);
          if (ids.length >= 100) break;
        }
        ctx.onInputs?.(said);
        return ids.length > 0 ? ids : [...spec.defaultModels];
      }
      if (spec.protocol === 'gemini') {
        const resp = await fetchPinnedDiscovery(baseDest, fetchImpl, {
          method: 'GET',
          headers: {
            accept: 'application/json',
            ...(apiKey ? { 'x-goog-api-key': apiKey } : {}),
          },
          signal: AbortSignal.timeout(8_000),
        }, new URL(`${safeBase}/models`));
        if (!resp.ok) {
          await resp.body?.cancel().catch(() => {});
          return [...spec.defaultModels];
        }
        const rawData = await readBoundedJsonStrict(resp, 512 * 1024, 'Gemini models');
        const dataRec = asRecord(rawData);
        const entries = Array.isArray(dataRec?.['models']) ? dataRec['models'] : [];
        const ids: string[] = [];
        for (const item of entries) {
          const m = asRecord(item);
          if (!m) continue;
          const rawId = typeof m['name'] === 'string' ? m['name'].replace(/^models\//, '').trim() : '';
          if (!rawId || rawId.startsWith('embedding')) continue;
          ids.push(qualifyDiscoveredModelId(spec.id, rawId));
          if (ids.length >= 100) break;
        }
        return ids.length > 0 ? ids : [...spec.defaultModels];
      }
      const said: Array<readonly [string, ModelInputs]> = [];
      const discovered = await discoverOpenAiModels(safeBase, {
        apiKey,
        timeoutMs: 8_000,
        maxModels: 500,
        fetchImpl,
        ...(ctx.dnsLookupFn ? { dnsLookupFn: ctx.dnsLookupFn } : {}),
        onEntry: (id, entry) => said.push([qualifyDiscoveredModelId(spec.id, id), inputsOfEntry(entry)]),
      });
      ctx.onInputs?.(said);
      const ids = discovered.map((id) => qualifyDiscoveredModelId(spec.id, id));
      return ids.length > 0 ? ids : [...spec.defaultModels];
    } catch {
      return [...spec.defaultModels];
    }
  }

/** The models the service of a subscription lists for the signed-in account; throws with the reason when there is no list. */
async function discoverSubscriptionModels(
  ctx: ProviderDiscoveryContext,
  spec: BuiltinProviderSpec,
  env: Readonly<Record<string, string | undefined>>,
): Promise<string[]> {
  const key =
    (await lookupCredentialAsync(spec.apiKeyEnv, env, ctx.secretResolverAsync, ctx.secretResolver))
    ?? (await lookupCredentialAsync(spec.altApiKeyEnv, env, ctx.secretResolverAsync, ctx.secretResolver));
  if (!key) throw new Error('Not signed in.');

  let entries: Record<string, unknown>[];
  if (spec.id === 'github-copilot') {
    // The session exchange also names the host of the account (GitHub Enterprise, proxies).
    const session = await ctx.copilotAuth.resolveSession(key);
    const dest = await resolveSafePublicDestination(session.apiBaseUrl, ctx.dnsLookupFn, { requireHttps: true });
    const listed = await fetchSubscriptionModels(ctx, dest, '/models', {
      'Editor-Version': `GoodVibes/${GOODVIBES_VERSION}`,
      'Editor-Plugin-Version': 'copilot-chat/0.26.0',
      authorization: `Bearer ${session.token}`,
    });
    entries = listed.filter((m) => {
      const type = asRecord(m['capabilities'])?.['type'];
      return (typeof type !== 'string' || !type || type === 'chat')
        && m['model_picker_enabled'] !== false
        && asRecord(m['policy'])?.['state'] !== 'disabled';
    });
  } else {
    const rawBaseUrl = (spec.baseUrlEnv && Object.hasOwn(env, spec.baseUrlEnv) ? env[spec.baseUrlEnv]?.trim() : undefined) || spec.defaultBaseUrl;
    const dest = await resolveSafeServiceDestination(rawBaseUrl, `Provider "${spec.id}" baseUrl`, {
      ...(ctx.dnsLookupFn ? { dnsLookupFn: ctx.dnsLookupFn } : {}),
    });
    if (spec.id === 'openai-codex') {
      const refreshToken = await lookupCredentialAsync('OPENAI_CODEX_REFRESH_TOKEN', env, ctx.secretResolverAsync, ctx.secretResolver);
      const fresh = await ctx.codexAuth.resolveFreshToken({ accessToken: key, ...(refreshToken ? { refreshToken } : {}) });
      const accountId = extractChatGptAccountId(fresh.accessToken);
      const listed = await fetchSubscriptionModels(ctx, dest, `/models?client_version=${GOODVIBES_VERSION}`, {
        authorization: `Bearer ${fresh.accessToken}`,
        originator: 'goodvibes',
        'OpenAI-Beta': 'responses=experimental',
        'User-Agent': `goodvibes/${GOODVIBES_VERSION}`,
        ...(accountId ? { 'chatgpt-account-id': accountId } : {}),
      });
      entries = listed.filter((m) => m['visibility'] !== 'hide' && m['visibility'] !== 'hidden');
    } else {
      entries = await fetchSubscriptionModels(ctx, dest, '/models', { authorization: `Bearer ${key}` });
    }
  }

  const listed = entries.flatMap((m) => {
    const id = [m['slug'], m['id']].find((v): v is string => typeof v === 'string' && v.trim().length > 0);
    return id ? [{ id: qualifyDiscoveredModelId(spec.id, id.trim()), window: subscriptionWindow(m), inputs: inputsOfEntry(m) }] : [];
  }).slice(0, MAX_SUBSCRIPTION_MODELS);
  if (listed.length === 0) throw new Error('The service listed no models for this account.');
  ctx.onInputs?.(listed.map(({ id, inputs }) => [id, inputs]));
  ctx.onContextWindows?.(listed.flatMap(({ id, window }) => (window === undefined ? [] : [[id, window] as const])));
  return listed.map((m) => m.id);
}

async function fetchSubscriptionModels(
  ctx: ProviderDiscoveryContext,
  dest: ResolvedDestination,
  path: string,
  headers: Record<string, string>,
): Promise<Record<string, unknown>[]> {
  const base = `${dest.url.origin}${dest.url.pathname.replace(/\/$/, '')}`;
  const resp = await fetchPinnedDiscovery(dest, ctx.fetchImpl ?? fetch, {
    method: 'GET',
    headers: { accept: 'application/json', ...headers },
    signal: AbortSignal.timeout(8_000),
  }, new URL(`${base}${path}`));
  return readSubscriptionModels(resp, 'Subscription models');
}

/** Tells the accounts of a subscription apart without keeping the sign-in itself. */
function subscriptionAccount(providerId: string, key: string | undefined): { readonly account?: string } {
  if (!key || !SUBSCRIPTION_PROVIDERS.has(providerId)) return {};
  // A ChatGPT token is renewed every few days; the account inside it stays the same.
  const who = (providerId === 'openai-codex' ? extractChatGptAccountId(key) : undefined) ?? key;
  return { account: createHash('sha256').update(`${providerId}\n${who}`).digest('hex').slice(0, 24) };
}

/** Resolve a live endpoint for `model`, transparently exchanging cloud/OAuth tokens when needed. */
export async function resolveLiveProviderEndpoint(
  ctx: ProviderDiscoveryContext,
  model: string,
  env: Readonly<Record<string, string | undefined>>,
  _fetchImpl: FetchLike,
  signal?: AbortSignal,
): Promise<{ readonly ep: NativeProviderEndpoint; readonly fromCustomResolver: boolean } | undefined> {
    const customProviders = loadCustomProviders(ctx.customProvidersPath);
    const localEnvEndpoints = parseLocalEnvEndpoints(env);
    const customProviderIds = new Set([
      ...customProviders.map((p) => p.id.toLowerCase()),
      ...localEnvEndpoints.map((e) => e.id),
    ]);
    const parsed = parseProviderModel(model, customProviderIds);
    const provider = parsed.provider;
    const custom = provider && !BUILTIN_PROVIDER_MAP.has(provider)
      ? customProviders.find((p) => p.id.toLowerCase() === provider)
      : undefined;
    let ep: NativeProviderEndpoint | undefined;
    let fromCustomResolver = false;
    let customResolved: NativeProviderEndpoint | undefined;
    if (custom) {
      // Operator-configured custom providers (`providers.json`) ALWAYS take precedence
      // over third-party plugin providers (`ctx.resolveEndpoint`).
      const apiKey = (await connectionKey(custom, env, ctx)) ?? (custom.localOnly ? 'local' : undefined);
      ep = {
        kind: custom.protocol === 'anthropic' ? 'anthropic' : custom.protocol === 'gemini' ? 'google' : 'custom',
        baseUrl: custom.defaultBaseUrl,
        apiKey,
        isConnection: true,
        ...(custom.localOnly ? { localOnly: true } : {}),
        ...(apiKey === undefined && !custom.apiKeyEnv ? { isKeyless: true } : {}),
      };
    } else {
      customResolved = ctx.resolveEndpoint?.(model);
      fromCustomResolver = customResolved !== undefined;
      ep = customResolved;
      if (ep) {
        let resolvedApiKey = ep.apiKey;
        if (resolvedApiKey && isUnresolvedSecretRef(resolvedApiKey)) {
          resolvedApiKey = await lookupCredentialAsync(resolvedApiKey, env, ctx.secretResolverAsync, ctx.secretResolver);
        }
        let resolvedHeaders = ep.headers;
        if (resolvedHeaders) {
          let changed = false;
          const nextHeaders: Record<string, string> = {};
          for (const [hk, hv] of Object.entries(resolvedHeaders)) {
            if (isUnresolvedSecretRef(hv)) {
              const deref = await lookupCredentialAsync(hv, env, ctx.secretResolverAsync, ctx.secretResolver);
              changed = true;
              if (deref !== undefined) {
                nextHeaders[hk] = deref;
              }
            } else {
              nextHeaders[hk] = hv;
            }
          }
          if (changed) {
            resolvedHeaders = nextHeaders;
          }
        }
        if (resolvedApiKey !== ep.apiKey || resolvedHeaders !== ep.headers) {
          ep = {
            ...ep,
            apiKey: resolvedApiKey,
            ...(resolvedHeaders !== undefined ? { headers: resolvedHeaders } : {}),
          };
        }
      }
    }
    if (!ep) {
      ep = await defaultResolveEndpointAsync(model, env, ctx.secretResolverAsync, ctx.secretResolver);
    }

    // Derive region-specific Amazon Bedrock runtime base URL when not overridden via custom resolveEndpoint
    const isBedrock = provider === 'amazon-bedrock' || provider === 'amazon-bedrock-mantle';
    if (ep && !customResolved && isBedrock) {
      const isMantle = provider === 'amazon-bedrock-mantle';
      const region = assertValidCloudRegion(env['AWS_REGION']?.trim() || env['AWS_DEFAULT_REGION']?.trim() || 'us-east-1', 'AWS region');
      const override = isMantle
        ? (env['BEDROCK_MANTLE_BASE_URL']?.trim() || env['AWS_BEDROCK_MANTLE_BASE_URL']?.trim())
        : (env['BEDROCK_BASE_URL']?.trim() || env['AWS_BEDROCK_BASE_URL']?.trim());
      ep = { ...ep, baseUrl: resolveBedrockRuntimeBaseUrl(region, isMantle, override) };
    }
    const providerSpec = provider ? (BUILTIN_PROVIDER_MAP.get(provider) ?? custom) : undefined;
    const isSpecLocal = Boolean(providerSpec?.localOnly) || Boolean(provider && localEnvEndpoints.some((e) => e.id === provider));
    if (ep && isSpecLocal && !ep.localOnly) {
      ep = { ...ep, localOnly: true };
    }
    const bedrockAccessKeyId = !customResolved && isBedrock
      ? await lookupCredentialAsync('AWS_ACCESS_KEY_ID', env, ctx.secretResolverAsync, ctx.secretResolver)
      : undefined;
    const bedrockSecretAccessKey = !customResolved && isBedrock
      ? await lookupCredentialAsync('AWS_SECRET_ACCESS_KEY', env, ctx.secretResolverAsync, ctx.secretResolver)
      : undefined;
    const hasBedrockSigV4 = Boolean(bedrockAccessKeyId && bedrockSecretAccessKey);
    // Defer DNS/SSRF base URL resolution when the provider derives its real regional/GHE host below
    // (every anthropic-vertex and authenticated github-copilot branch unconditionally validates its derived URL).
    const deferBaseUrlValidation = !customResolved && (
      provider === 'anthropic-vertex'
      || (provider === 'github-copilot' && Boolean(ep?.apiKey))
    );
    if (ep && !deferBaseUrlValidation) {
      const willConnect = canReach(ep) || hasBedrockSigV4 || fromCustomResolver;
      if (willConnect) {
        const dest = await resolveSafeServiceDestination(ep.baseUrl, `Provider endpoint for "${model}"`, {
          ...(ctx.dnsLookupFn ? { dnsLookupFn: ctx.dnsLookupFn } : {}),
        });
        const safeBase = `${dest.url.origin}${dest.url.pathname.replace(/\/$/, '')}`;
        ep = {
          ...ep,
          baseUrl: safeBase,
          ...(dest.addresses.length > 0 ? { resolvedAddresses: dest.addresses } : {}),
        };
      } else {
        const safeBase = assertSafeServiceBaseUrl(ep.baseUrl, `Provider endpoint for "${model}"`);
        ep = { ...ep, baseUrl: safeBase };
      }
    }

    // Amazon Bedrock AWS SigV4 fallback when AWS_BEARER_TOKEN_BEDROCK is absent and no custom resolveEndpoint was provided
    if (ep && !customResolved && isBedrock && !ep.apiKey && !ep.awsSigV4) {
      const isMantle = provider === 'amazon-bedrock-mantle';
      const accessKeyId = bedrockAccessKeyId;
      const secretAccessKey = bedrockSecretAccessKey;
      const sessionToken = await lookupCredentialAsync('AWS_SESSION_TOKEN', env, ctx.secretResolverAsync, ctx.secretResolver);
      const region = assertValidCloudRegion(env['AWS_REGION']?.trim() || env['AWS_DEFAULT_REGION']?.trim() || 'us-east-1', 'AWS region');
      if (accessKeyId && secretAccessKey) {
        return {
          ep: {
            ...ep,
            apiKey: 'sigv4',
            awsSigV4: {
              accessKeyId,
              secretAccessKey,
              sessionToken,
              region,
              service: isMantle ? 'bedrock-mantle' : 'bedrock',
            },
          },
          fromCustomResolver: false,
        };
      }
    }

    // Anthropic on Google Vertex: resolve OAuth access token from ADC (authorized_user / service_account)
    if (ep && !customResolved && provider === 'anthropic-vertex') {
      const region = assertValidCloudRegion(
        ep.vertexRegion ?? (env['GOOGLE_CLOUD_LOCATION']?.trim() || env['CLOUD_ML_REGION']?.trim() || 'global'),
        'Vertex region',
      );
      const rawVertexBase = resolveVertexBaseUrl(region, env['ANTHROPIC_VERTEX_BASE_URL']);
      const hasAdcConfig = Boolean(env['GOOGLE_APPLICATION_CREDENTIALS']?.trim())
        || existsSync(resolveWellKnownAdcPath(env));
      if (!ep.apiKey && !hasAdcConfig) {
        const syntaxSafeBase = assertSafeServiceBaseUrl(rawVertexBase, 'Vertex AI base URL');
        return { ep: { ...ep, baseUrl: syntaxSafeBase, vertexRegion: region }, fromCustomResolver: false };
      }
      const vertexDest = await resolveSafeServiceDestination(
        rawVertexBase,
        'Vertex AI base URL',
        { ...(ctx.dnsLookupFn ? { dnsLookupFn: ctx.dnsLookupFn } : {}) },
      );
      const vertexBase = `${vertexDest.url.origin}${vertexDest.url.pathname.replace(/\/$/, '')}`;
      const token = await ctx.vertexAuth.getAccessToken(ep.apiKey, signal);
      const projectId = ep.vertexProjectId ?? token.projectId ?? resolveVertexProjectId(env);
      const quotaProjectId = ep.vertexQuotaProjectId ?? token.quotaProjectId;
      return {
        ep: {
          ...ep,
          baseUrl: vertexBase,
          apiKey: token.accessToken,
          ...(vertexDest.addresses.length > 0 ? { resolvedAddresses: vertexDest.addresses } : {}),
          ...(projectId ? { vertexProjectId: projectId } : {}),
          ...(quotaProjectId ? { vertexQuotaProjectId: quotaProjectId } : {}),
          vertexRegion: region,
        },
        fromCustomResolver: false,
      };
    }

    // OpenAI ChatGPT / Codex OAuth subscription silent refresh + JWT chatgpt-account-id header
    if (ep && !customResolved && provider === 'openai-codex' && ep.apiKey) {
      const refreshToken = await lookupCredentialAsync('OPENAI_CODEX_REFRESH_TOKEN', env, ctx.secretResolverAsync, ctx.secretResolver);
      const fresh = await ctx.codexAuth.resolveFreshToken(
        {
          accessToken: ep.apiKey,
          ...(refreshToken ? { refreshToken } : {}),
        },
        signal,
      );
      const accountId = extractChatGptAccountId(fresh.accessToken);
      return {
        ep: {
          ...ep,
          apiKey: fresh.accessToken,
          headers: {
            ...ep.headers,
            originator: 'goodvibes',
            'OpenAI-Beta': 'responses=experimental',
            'User-Agent': `goodvibes/${GOODVIBES_VERSION}`,
            ...(accountId ? { 'chatgpt-account-id': accountId } : {}),
          },
        },
        fromCustomResolver: false,
      };
    }

    // GitHub Copilot multi-domain session exchange + proxy-ep allowlist + 403/404 direct fallback
    if (ep && !customResolved && provider === 'github-copilot' && ep.apiKey) {
      const session = await ctx.copilotAuth.resolveSession(ep.apiKey, signal);
      const dynamicDest = await resolveSafePublicDestination(session.apiBaseUrl, ctx.dnsLookupFn, {
        requireHttps: true,
      });
      const dynamicBase = `${dynamicDest.url.origin}${dynamicDest.url.pathname.replace(/\/$/, '')}`;
      const isCopilotClaude = /^claude-/i.test(parsed.bareModel);
      return {
        ep: {
          ...ep,
          kind: isCopilotClaude ? 'anthropic' : ep.kind,
          baseUrl: dynamicBase,
          apiKey: session.token,
          ...(dynamicDest.addresses.length > 0 ? { resolvedAddresses: dynamicDest.addresses } : {}),
          headers: {
            ...ep.headers,
            'Editor-Version': `GoodVibes/${GOODVIBES_VERSION}`,
            'Editor-Plugin-Version': 'copilot-chat/0.26.0',
            'Openai-Intent': 'conversation-edits',
            'X-Initiator': 'user',
            ...(isCopilotClaude ? { authorization: `Bearer ${session.token}` } : {}),
          },
        },
        fromCustomResolver: false,
      };
    }
    return ep ? { ep, fromCustomResolver } : undefined;
  }

/** Return all built-in + custom providers with live configured status (secret store + env + cloud ADC/SigV4). */
export function listProvidersWithStatus(
  ctx: Pick<ProviderDiscoveryContext, 'env' | 'secretResolver' | 'customProvidersPath'>,
): ProviderWithStatus[] {
    const env = ctx.env ?? process.env;
    const hasAwsSigV4 = Boolean(
      lookupCredential('AWS_ACCESS_KEY_ID', env, ctx.secretResolver)
      && lookupCredential('AWS_SECRET_ACCESS_KEY', env, ctx.secretResolver),
    );
    const hasGoogleAdc = Boolean(
      (env['GOOGLE_APPLICATION_CREDENTIALS']?.trim() && existsSync(env['GOOGLE_APPLICATION_CREDENTIALS'].trim()))
      || existsSync(resolveWellKnownAdcPath(env)),
    );
    const formatProvider = (p: BuiltinProviderSpec): ProviderWithStatus => {
      const key = lookupCredential(p.apiKeyEnv, env, ctx.secretResolver)
        || lookupCredential(p.altApiKeyEnv, env, ctx.secretResolver);
      const hasKey = Boolean(
        key
        || (p.localOnly && p.baseUrlEnv && Object.hasOwn(env, p.baseUrlEnv) && env[p.baseUrlEnv])
        || ((p.id === 'amazon-bedrock' || p.id === 'amazon-bedrock-mantle') && hasAwsSigV4)
        || (p.id === 'anthropic-vertex' && hasGoogleAdc),
      );
      return { ...p, configured: hasKey, ...subscriptionAccount(p.id, key) };
    };
    return [
      ...BUILTIN_PROVIDERS.map(formatProvider),
      ...loadCustomProviders(ctx.customProvidersPath).map((p) => connectionStatus(
        p,
        Boolean(lookupCredential(p.keySecret, env, ctx.secretResolver) ?? lookupCredential(p.apiKeyEnv, env, ctx.secretResolver)),
      )),
    ];
  }

/** A connection waits for a key only where its file entry names one that isn't set. */
function connectionStatus(spec: BuiltinProviderSpec, hasKey: boolean): ProviderWithStatus {
  return { ...spec, configured: hasKey || spec.localOnly === true || !spec.apiKeyEnv, account: connectionMark(spec) };
}

/** Async provider status discovery honoring async external secret resolvers such as 1Password `op://`. */
export async function listProvidersWithStatusAsync(
  ctx: Pick<ProviderDiscoveryContext, 'env' | 'secretResolver' | 'secretResolverAsync' | 'customProvidersPath'>,
): Promise<ProviderWithStatus[]> {
  if (!ctx.secretResolverAsync) {
    return listProvidersWithStatus(ctx);
  }
  const env = ctx.env ?? process.env;
  const [awsKeyId, awsSecretKey] = await Promise.all([
    lookupCredentialAsync('AWS_ACCESS_KEY_ID', env, ctx.secretResolverAsync, ctx.secretResolver),
    lookupCredentialAsync('AWS_SECRET_ACCESS_KEY', env, ctx.secretResolverAsync, ctx.secretResolver),
  ]);
  const hasAwsSigV4 = Boolean(awsKeyId && awsSecretKey);
  const hasGoogleAdc = Boolean(
    (env['GOOGLE_APPLICATION_CREDENTIALS']?.trim() && existsSync(env['GOOGLE_APPLICATION_CREDENTIALS'].trim()))
    || existsSync(resolveWellKnownAdcPath(env)),
  );
  const formatProvider = async (p: BuiltinProviderSpec): Promise<ProviderWithStatus> => {
    const primaryKey = await lookupCredentialAsync(p.apiKeyEnv, env, ctx.secretResolverAsync, ctx.secretResolver);
    const altKey = primaryKey
      ? primaryKey
      : await lookupCredentialAsync(p.altApiKeyEnv, env, ctx.secretResolverAsync, ctx.secretResolver);
    const hasKey = Boolean(
      altKey
      || (p.localOnly && p.baseUrlEnv && Object.hasOwn(env, p.baseUrlEnv) && env[p.baseUrlEnv])
      || ((p.id === 'amazon-bedrock' || p.id === 'amazon-bedrock-mantle') && hasAwsSigV4)
      || (p.id === 'anthropic-vertex' && hasGoogleAdc),
    );
    return { ...p, configured: hasKey, ...subscriptionAccount(p.id, altKey) };
  };
  return Promise.all([
    ...BUILTIN_PROVIDERS.map(formatProvider),
    ...loadCustomProviders(ctx.customProvidersPath).map(async (p) => connectionStatus(p, Boolean(await connectionKey(p, env, ctx)))),
  ]);
}
