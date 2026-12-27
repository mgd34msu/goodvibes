import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { keyNotGiven, readableErrorBody, refusal, type KeyHold, type KeyPlace, type OutsideKey, type ProviderSetting } from '@goodvibes/contracts';
import { GOODVIBES_VERSION } from '@goodvibes/contracts/version';
import {
  assertSafeServiceBaseUrl,
  pinnedHttpRequestAnyAddress,
  readFittingText,
  requestUntilSilent,
  resolveSafePublicDestination,
  resolveSafeServiceDestination,
  type DnsLookupFn,
  type ResolvedDestination,
} from '@goodvibes/sandbox';
import {
  BEDROCK_REGION,
  BUILTIN_PROVIDER_MAP,
  BUILTIN_PROVIDERS,
  SUBSCRIPTION_PROVIDERS,
  VERTEX_PROJECT,
  VERTEX_REGION,
  type BuiltinProviderSpec,
  type ProviderWithStatus,
} from './provider-catalog.ts';
import {
  assertValidCloudRegion,
  assertVertexProject,
  extractChatGptAccountId,
  GitHubCopilotSessionManager,
  type GoogleVertexAuthManager,
  listBedrockModels,
  listVertexAnthropicModels,
  type OpenAiCodexAuthManager,
  projectOfGoogleSignIn,
  resolveBedrockRuntimeBaseUrl,
  resolveVertexBaseUrl,
  resolveWellKnownAdcPath,
} from './cloud-auth.ts';
import { ConnectionListError, readConnectionModels } from './connection-check.ts';
import { loadCustomProviders } from './connection-file.ts';
import { aboutEntry, type ListedAbout } from './model-inputs.ts';
import { sentElsewhere } from './provider-error.ts';
import { readSettings, readSettingsAsync, settingOf } from './provider-settings.ts';
import { ProviderHttpError } from './retry.ts';
import {
  asRecord,
  canReach,
  defaultResolveEndpointAsync,
  isUnresolvedSecretRef,
  kindOf,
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
    readonly signal?: AbortSignal | undefined;
  },
  targetUrl?: URL,
): Promise<Response> {
  const url = targetUrl ?? dest.url;
  if (fetchImpl === fetch && dest.addresses.length > 0) {
    const resp = await pinnedHttpRequestAnyAddress(url, dest.addresses, {
      method: init.method ?? 'GET',
      headers: init.headers,
      signal: init.signal,
    });
    if (resp.status >= 300 && resp.status < 400) {
      await resp.body?.cancel().catch(() => {});
      throw sentElsewhere(url.host, resp, url.href);
    }
    return resp;
  }
  return fetchImpl(url.toString(), {
    method: init.method ?? 'GET',
    redirect: 'error',
    ...(init.headers !== undefined ? { headers: init.headers } : {}),
    ...(init.signal !== undefined ? { signal: init.signal } : {}),
  });
}

export interface ProviderDiscoveryContext {
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly customProvidersPath?: string | undefined;
  readonly resolveEndpoint?: ((model: string) => NativeProviderEndpoint | undefined) | undefined;
  readonly secretResolver?: ((key: string) => string | undefined) | undefined;
  readonly secretResolverAsync?: ((key: string) => Promise<string | undefined>) | undefined;
  /** What is known of a key that another password manager keeps. A list doesn't wait for that one. */
  readonly outsideKey?: ((name: string) => OutsideKey | undefined) | undefined;
  readonly fetchImpl?: FetchLike | undefined;
  readonly dnsLookupFn?: DnsLookupFn | undefined;
  readonly vertexAuth: GoogleVertexAuthManager;
  readonly codexAuth: OpenAiCodexAuthManager;
  readonly copilotAuth: GitHubCopilotSessionManager;
  /** Gets how much each model can read, when the list of the provider says it. */
  readonly onContextWindows?: ((windows: ReadonlyArray<readonly [model: string, tokens: number]>) => void) | undefined;
  /** Gets what else the list of the provider says of each model. */
  readonly onAbout?: ((models: ReadonlyArray<readonly [model: string, about: ListedAbout]>) => void) | undefined;
  /** At which addresses of its server a model answers, as that list said. */
  readonly endpointsOf?: ((model: string) => readonly string[] | undefined) | undefined;
  /** Ends the reading of a list. */
  readonly signal?: AbortSignal | undefined;
}

/** GitHub Copilot has models of several makers, each in the format of its maker. Its list names where they answer. */
function isInAnthropicFormat(bareModel: string, endpoints: readonly string[] | undefined): boolean {
  if (!endpoints?.length) return /^claude-/i.test(bareModel);
  return endpoints.includes('/v1/messages') && !endpoints.includes('/responses');
}

/** How much a model of a subscription can read: often less than the same model reads with an API key. */
function subscriptionWindow(entry: Record<string, unknown>): number | undefined {
  const limits = asRecord(asRecord(entry['capabilities'])?.['limits']);
  return [entry['context_window'], limits?.['max_prompt_tokens'], limits?.['max_context_window_tokens']]
    .find((v): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0);
}

/** For when none of these gave a key: throws why, if another password manager keeps one of them. */
export function assertNotKept(
  { outsideKey }: Pick<ProviderDiscoveryContext, 'outsideKey'>,
  names: readonly (string | undefined)[],
  inWords: (by: string, problem: string) => string = (_, problem) => problem,
): void {
  for (const name of names) {
    const kept = name === undefined ? undefined : outsideKey?.(name);
    if (kept && kept.value === undefined) throw new Error(inWords(kept.by, kept.problem ?? `${kept.by} did not answer.`));
  }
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
  const key = await connectionKey(spec, env, ctx);
  if (!key) assertNotKept(ctx, [spec.keySecret, spec.apiKeyEnv]);
  try {
    const listed = await readConnectionModels(
      { address: spec.defaultBaseUrl, format: spec.protocol, key },
      { fetchImpl: ctx.fetchImpl, dnsLookupFn: ctx.dnsLookupFn, signal: ctx.signal },
    );
    const models = listed.map((model) => ({ ...model, id: `${spec.id}/${model.id}` }));
    ctx.onContextWindows?.(models.flatMap(({ id, window }) => (window === undefined ? [] : [[id, window] as const])));
    ctx.onAbout?.(models.flatMap(({ id, about }) => (about ? [[id, about] as const] : [])));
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

/** The service has no model list at all, as opposed to one that could not be read just now. */
export class NoModelListError extends Error {
  constructor(message = 'This service has no model list.') {
    super(message);
    this.name = 'NoModelListError';
  }
}

/** The entries of a subscription's model list. Anything but a list says why there is none. */
async function readSubscriptionModels(resp: Response): Promise<Record<string, unknown>[]> {
  const text = await readFittingText(resp, 'The list of models');
  if (!resp.ok) {
    if (resp.status === 404 || resp.status === 405 || resp.status === 501) throw new NoModelListError();
    const said = readableErrorBody(text);
    if (resp.status === 401 || resp.status === 403) {
      throw new Error(`The service refused the sign-in${said ? `: ${said}` : ` (HTTP ${resp.status}).`}`);
    }
    throw refusal('The service', resp.status, said);
  }
  let body: Record<string, unknown> | null = null;
  try { body = asRecord(JSON.parse(text)); } catch { /* A page, or nothing at all. */ }
  if (!body) throw new Error('The service answers, but not with a list of models.');
  const entries = Array.isArray(body['models']) ? body['models'] : Array.isArray(body['data']) ? body['data'] : [];
  return entries.flatMap((entry) => {
    const model = asRecord(entry);
    return model ? [model] : [];
  });
}

/** Live `/models` list of a provider. Throws with the reason when there is none. */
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
    const settings = await readSettingsAsync(spec, env, ctx);
    // Amazon's other keys and the sign-in at Google on this computer do without it.
    if (!apiKey && spec.id !== 'amazon-bedrock' && !(spec.id === 'anthropic-vertex' && hasGoogleSignIn(env))) {
      assertNotKept(ctx, [spec.apiKeyEnv, spec.altApiKeyEnv]);
    }
    // Its keys and list are those of the AWS account, not of the address that the models are used at.
    if (spec.id === 'amazon-bedrock') {
      const region = settingOf(settings, BEDROCK_REGION) ?? '';
      const bearerToken = await lookupCredentialAsync('AWS_BEARER_TOKEN_BEDROCK', env, ctx.secretResolverAsync, ctx.secretResolver);
      const accessKeyId = await lookupCredentialAsync('AWS_ACCESS_KEY_ID', env, ctx.secretResolverAsync, ctx.secretResolver);
      const secretAccessKey = await lookupCredentialAsync('AWS_SECRET_ACCESS_KEY', env, ctx.secretResolverAsync, ctx.secretResolver);
      const sessionToken = await lookupCredentialAsync('AWS_SESSION_TOKEN', env, ctx.secretResolverAsync, ctx.secretResolver);
      if (!bearerToken && !(accessKeyId && secretAccessKey)) {
        assertNotKept(ctx, [spec.apiKeyEnv, ...AWS_KEYS]);
        throw new Error(NO_KEY);
      }
      const listed = await listBedrockModels({
        region,
        idPrefix: spec.id,
        bearerToken,
        awsCredentials: accessKeyId && secretAccessKey ? { accessKeyId, secretAccessKey, sessionToken } : undefined,
        fetchImpl: ctx.fetchImpl,
        dnsLookupFn: ctx.dnsLookupFn,
        signal: ctx.signal,
      });
      return someOf(listed.map((m) => m.id));
    }
    // Amazon Bedrock Mantle uses its own OpenAI-compatible runtime/gateway base URL
    // (`BEDROCK_MANTLE_BASE_URL` / `AWS_BEDROCK_MANTLE_BASE_URL` or regional Mantle URL) and MUST NOT
    // send `BEDROCK_MANTLE_API_KEY` to the public AWS Bedrock control plane.
    if (spec.id === 'amazon-bedrock-mantle') {
      const region = settingOf(settings, BEDROCK_REGION) ?? '';
      const override = env['BEDROCK_MANTLE_BASE_URL']?.trim() || env['AWS_BEDROCK_MANTLE_BASE_URL']?.trim();
      if (!apiKey && !override) throw new Error(NO_KEY);
      return listModelsAt(ctx, spec, resolveBedrockRuntimeBaseUrl(region, true, override), apiKey);
    }
    // Anthropic on Google Vertex live publisher model discovery via ADC/OAuth
    if (spec.id === 'anthropic-vertex') {
      const { accessToken, projectId, quotaProjectId } = await ctx.vertexAuth.getAccessToken(apiKey, ctx.signal, settingOf(settings, VERTEX_PROJECT));
      // The list comes without a project too, but no reply does.
      const project = assertVertexProject(projectId);
      const listFor = (payer: string | undefined): Promise<string[]> => listVertexAnthropicModels({
        region: settingOf(settings, VERTEX_REGION) ?? '',
        accessToken,
        quotaProjectId: payer,
        baseUrlOverride: env['ANTHROPIC_VERTEX_BASE_URL'],
        fetchImpl: ctx.fetchImpl,
        dnsLookupFn: ctx.dnsLookupFn,
        signal: ctx.signal,
      });
      try {
        return someOf(await listFor(quotaProjectId));
      } catch (error) {
        // A token that was typed doesn't tell whose it is. That of a person needs a project that pays for the list.
        if (quotaProjectId || !(error instanceof ProviderHttpError) || error.statusCode !== 403) throw error;
        return someOf(await listFor(project));
      }
    }
    return listModelsAt(ctx, spec, rawBaseUrl, apiKey);
  }

const NO_KEY = 'It has no key yet.';

const AWS_KEYS = ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY'] as const;

/** Whether this computer is signed in at Google Cloud. */
const hasGoogleSignIn = (env: Readonly<Record<string, string | undefined>>): boolean => {
  const named = env['GOOGLE_APPLICATION_CREDENTIALS']?.trim();
  return Boolean(named && existsSync(named)) || existsSync(resolveWellKnownAdcPath(env));
};

function someOf(models: string[]): string[] {
  if (models.length === 0) throw new NoModelListError();
  return models;
}

/** The list at the address of a provider that is used with an API key. */
async function listModelsAt(ctx: ProviderDiscoveryContext, spec: BuiltinProviderSpec, address: string, key: string | undefined): Promise<string[]> {
  try {
    const listed = await readConnectionModels(
      { address: assertSafeServiceBaseUrl(address, `The address of ${spec.displayName}`), format: spec.protocol, key },
      { fetchImpl: ctx.fetchImpl, dnsLookupFn: ctx.dnsLookupFn, signal: ctx.signal },
    );
    const models = listed
      .filter(({ id }) => spec.protocol !== 'gemini' || !id.startsWith('embedding'))
      .map(({ id, about }) => ({ id: qualifyDiscoveredModelId(spec.id, id), about }));
    ctx.onAbout?.(models.flatMap(({ id, about }) => (about ? [[id, about] as const] : [])));
    return someOf(models.map(({ id }) => id));
  } catch (error) {
    throw error instanceof ConnectionListError && error.hasNoList ? new NoModelListError(error.message) : error;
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
  if (!key) {
    assertNotKept(ctx, [spec.apiKeyEnv, spec.altApiKeyEnv]);
    throw new Error('Not signed in.');
  }

  let entries: Record<string, unknown>[];
  if (spec.id === 'github-copilot') {
    // The session exchange also names the host of the account (GitHub Enterprise, proxies).
    const session = await ctx.copilotAuth.resolveSession(key, ctx.signal);
    const dest = await resolveSafePublicDestination(session.apiBaseUrl, ctx.dnsLookupFn, { requireHttps: true, signal: ctx.signal });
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
      signal: ctx.signal,
    });
    if (spec.id === 'openai-codex') {
      const refreshToken = await lookupCredentialAsync('OPENAI_CODEX_REFRESH_TOKEN', env, ctx.secretResolverAsync, ctx.secretResolver);
      const fresh = await ctx.codexAuth.resolveFreshToken({ accessToken: key, ...(refreshToken ? { refreshToken } : {}) }, ctx.signal);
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
    return id ? [{ id: qualifyDiscoveredModelId(spec.id, id.trim()), window: subscriptionWindow(m), about: aboutEntry(m) }] : [];
  });
  if (listed.length === 0) throw new Error('The service listed no models for this account.');
  ctx.onAbout?.(listed.flatMap(({ id, about }) => (about ? [[id, about] as const] : [])));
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
  return readSubscriptionModels(await requestUntilSilent('The service', (signal) => fetchPinnedDiscovery(dest, ctx.fetchImpl ?? fetch, {
    method: 'GET',
    headers: { accept: 'application/json', ...headers },
    signal,
  }, new URL(`${base}${path}`)), ctx.signal));
}

/** Tells apart whose list a provider gave, by the sign-in or the key, the address and the region, without keeping any of them. */
function accountOf(
  { id, baseUrlEnv }: BuiltinProviderSpec,
  key: string | undefined,
  env: Readonly<Record<string, string | undefined>>,
  settings: readonly ProviderSetting[],
): { readonly account?: string } {
  if (!key) return {};
  // A ChatGPT token is renewed every few days; the account inside it stays the same.
  const who = (id === 'openai-codex' ? extractChatGptAccountId(key) : undefined) ?? key;
  const address = baseUrlEnv && Object.hasOwn(env, baseUrlEnv) ? env[baseUrlEnv]?.trim() : undefined;
  const chosen = settings.flatMap(({ key: name, value, from }) => (value === undefined || from === 'usual' ? [] : [`${name}=${value}`]));
  return { account: createHash('sha256').update([id, who, ...(address ? [address] : []), ...chosen].join('\n')).digest('hex').slice(0, 24) };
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
      const key = await connectionKey(custom, env, ctx);
      if (!key) assertNotKept(ctx, [custom.keySecret, custom.apiKeyEnv], (by, problem) => keyNotGiven(custom.displayName, model, by, problem));
      const apiKey = key ?? (custom.localOnly ? 'local' : undefined);
      ep = {
        kind: kindOf(custom, custom.defaultBaseUrl),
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
        const who = ep.name ?? provider ?? 'its provider';
        const inWords = (by: string, problem: string): string => keyNotGiven(who, model, by, problem);
        let resolvedApiKey = ep.apiKey;
        if (resolvedApiKey && isUnresolvedSecretRef(resolvedApiKey)) {
          resolvedApiKey = await lookupCredentialAsync(resolvedApiKey, env, ctx.secretResolverAsync, ctx.secretResolver);
          if (!resolvedApiKey) assertNotKept(ctx, [ep.apiKey], inWords);
        }
        let resolvedHeaders = ep.headers;
        if (resolvedHeaders) {
          let changed = false;
          const nextHeaders: Record<string, string> = {};
          for (const [hk, hv] of Object.entries(resolvedHeaders)) {
            if (isUnresolvedSecretRef(hv)) {
              const deref = await lookupCredentialAsync(hv, env, ctx.secretResolverAsync, ctx.secretResolver);
              if (deref === undefined) assertNotKept(ctx, [hv], inWords);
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
    const builtin = customResolved || !provider ? undefined : BUILTIN_PROVIDER_MAP.get(provider);
    const settings = builtin ? await readSettingsAsync(builtin, env, ctx) : [];
    const bedrockRegion = settingOf(settings, BEDROCK_REGION) ?? '';
    if (ep && !customResolved && isBedrock) {
      const isMantle = provider === 'amazon-bedrock-mantle';
      const region = assertValidCloudRegion(bedrockRegion);
      const override = isMantle
        ? (env['BEDROCK_MANTLE_BASE_URL']?.trim() || env['AWS_BEDROCK_MANTLE_BASE_URL']?.trim())
        : (env['BEDROCK_BASE_URL']?.trim() || env['AWS_BEDROCK_BASE_URL']?.trim());
      ep = { ...ep, baseUrl: resolveBedrockRuntimeBaseUrl(region, isMantle, override) };
    }
    const providerSpec = provider ? (BUILTIN_PROVIDER_MAP.get(provider) ?? custom) : undefined;
    const isSpecLocal = Boolean(providerSpec?.localOnly) || Boolean(provider && localEnvEndpoints.some((e) => e.id === provider));
    if (ep) {
      const name = ep.name ?? providerSpec?.displayName ?? localEnvEndpoints.find((e) => e.id === provider)?.displayName ?? provider;
      ep = { ...ep, ...(name === undefined ? {} : { name }), ...(isSpecLocal ? { localOnly: true } : {}) };
    }
    const bedrockAccessKeyId = !customResolved && isBedrock
      ? await lookupCredentialAsync('AWS_ACCESS_KEY_ID', env, ctx.secretResolverAsync, ctx.secretResolver)
      : undefined;
    const bedrockSecretAccessKey = !customResolved && isBedrock
      ? await lookupCredentialAsync('AWS_SECRET_ACCESS_KEY', env, ctx.secretResolverAsync, ctx.secretResolver)
      : undefined;
    const hasBedrockSigV4 = Boolean(bedrockAccessKeyId && bedrockSecretAccessKey);
    if (ep && !ep.apiKey && !customResolved && !custom && !hasBedrockSigV4 && !(provider === 'anthropic-vertex' && hasGoogleSignIn(env))) {
      // Without a provider in its name, the kind is the ID of the provider: `claude-sonnet-4-6` is asked at Anthropic.
      const spec = builtin ?? (provider ? undefined : BUILTIN_PROVIDER_MAP.get(ep.kind));
      if (spec) {
        assertNotKept(ctx, [spec.apiKeyEnv, spec.altApiKeyEnv, ...(isBedrock ? AWS_KEYS : [])], (by, problem) => keyNotGiven(spec.displayName, model, by, problem));
      }
    }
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
          signal,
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
      const region = assertValidCloudRegion(bedrockRegion);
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
      const region = assertValidCloudRegion(ep.vertexRegion ?? settingOf(settings, VERTEX_REGION) ?? '');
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
        { ...(ctx.dnsLookupFn ? { dnsLookupFn: ctx.dnsLookupFn } : {}), signal },
      );
      const vertexBase = `${vertexDest.url.origin}${vertexDest.url.pathname.replace(/\/$/, '')}`;
      const token = await ctx.vertexAuth.getAccessToken(ep.apiKey, signal, ep.vertexProjectId ?? settingOf(settings, VERTEX_PROJECT));
      const { projectId } = token;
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
        signal,
      });
      const dynamicBase = `${dynamicDest.url.origin}${dynamicDest.url.pathname.replace(/\/$/, '')}`;
      const isAnthropic = isInAnthropicFormat(parsed.bareModel, ctx.endpointsOf?.(`${provider}/${parsed.bareModel}`));
      return {
        ep: {
          ...ep,
          kind: isAnthropic ? 'anthropic' : ep.kind,
          baseUrl: dynamicBase,
          apiKey: session.token,
          ...(dynamicDest.addresses.length > 0 ? { resolvedAddresses: dynamicDest.addresses } : {}),
          headers: {
            ...ep.headers,
            'Editor-Version': `GoodVibes/${GOODVIBES_VERSION}`,
            'Editor-Plugin-Version': 'copilot-chat/0.26.0',
            'Openai-Intent': 'conversation-edits',
            'X-Initiator': 'user',
            ...(isAnthropic ? { authorization: `Bearer ${session.token}` } : {}),
          },
        },
        fromCustomResolver: false,
      };
    }
    return ep ? { ep, fromCustomResolver } : undefined;
  }

interface FoundKey {
  readonly key: string;
  readonly keyPlace: KeyPlace;
}

const placeOf = (env: Readonly<Record<string, string | undefined>>, name: string): KeyPlace =>
  ({ name, isVariable: Boolean(Object.hasOwn(env, name) && env[name]?.trim()) });

const foundKey = (env: Readonly<Record<string, string | undefined>>, name: string | undefined, key: string | undefined): FoundKey | undefined =>
  (name && key ? { key, keyPlace: placeOf(env, name) } : undefined);

/** Reads what a provider needs without waiting for another password manager, and keeps what that one says of it. */
export class KeysAtHand {
  isKeptOutside = false;
  held: { readonly name: string; readonly hold: KeyHold } | undefined;

  constructor(
    private readonly env: Readonly<Record<string, string | undefined>>,
    private readonly ctx: Pick<ProviderDiscoveryContext, 'secretResolver' | 'outsideKey'>,
  ) {}

  get isAwaited(): boolean {
    return this.held?.hold.why === 'awaited';
  }

  readonly read = (name: string): string | undefined => {
    const kept = this.ctx.outsideKey?.(name);
    if (!kept) return this.ctx.secretResolver?.(name);
    this.isKeptOutside = true;
    const { by, value, problem } = kept;
    if (value !== undefined) return value;
    if (problem === undefined && !this.isAwaited) this.held = { name, hold: { why: 'awaited', by } };
    else if (problem !== undefined) this.held ??= { name, hold: { why: 'not-given', by, problem } };
    return undefined;
  };

  /** The first of these that is there. A reply waits for one that is on its way before it takes the next. */
  find(...names: readonly (string | undefined)[]): FoundKey | undefined {
    for (const name of names) {
      const found = foundKey(this.env, name, lookupCredential(name, this.env, this.read));
      if (found || this.isAwaited) return found;
    }
    return undefined;
  }
}

/** `hasAccess`: with the key that was found, or with the sign-in of this computer, which can name the project itself. */
function withStatus(
  { needsToo, ...spec }: BuiltinProviderSpec,
  { key, keyPlace }: Partial<FoundKey>,
  hasAccess: boolean,
  env: Readonly<Record<string, string | undefined>>,
  read: readonly ProviderSetting[],
  keys?: KeysAtHand,
): ProviderWithStatus {
  const signedInTo = spec.id === 'anthropic-vertex' && hasAccess && !key && settingOf(read, VERTEX_PROJECT) === undefined
    ? projectOfGoogleSignIn(env)
    : undefined;
  const settings = signedInTo === undefined
    ? read
    : read.map((setting): ProviderSetting => (setting.key === VERTEX_PROJECT ? { ...setting, value: signedInTo, from: 'sign-in' } : setting));
  const held = keys?.held;
  const configured = keys?.isAwaited || (hasAccess && settings.every(({ value }) => value !== undefined));
  const place = keyPlace ?? (held && (held.name === spec.apiKeyEnv || held.name === spec.altApiKeyEnv) ? placeOf(env, held.name) : undefined);
  return {
    ...spec,
    configured,
    ...(needsToo ? { settings, access: key ? 'key' : hasAccess ? 'sign-in' : undefined } : {}),
    ...(place ? { keyPlace: place } : {}),
    ...accountOf(spec, key, env, settings),
    ...(keys?.isKeptOutside ? { isKeptOutside: true } : {}),
    ...(held && (keys.isAwaited || !configured) ? { hold: held.hold } : {}),
  };
}

/** Return all built-in + custom providers with live configured status (secret store + env + cloud ADC/SigV4). */
export function listProvidersWithStatus(
  ctx: Pick<ProviderDiscoveryContext, 'env' | 'secretResolver' | 'outsideKey' | 'customProvidersPath'>,
): ProviderWithStatus[] {
    const env = ctx.env ?? process.env;
    const isSignedInAtGoogle = hasGoogleSignIn(env);
    const formatProvider = (p: BuiltinProviderSpec): ProviderWithStatus => {
      const keys = new KeysAtHand(env, ctx);
      const found = keys.find(p.apiKeyEnv, p.altApiKeyEnv);
      const hasKey = Boolean(
        found
        || (p.localOnly && p.baseUrlEnv && Object.hasOwn(env, p.baseUrlEnv) && env[p.baseUrlEnv])
        || ((p.id === 'amazon-bedrock' || p.id === 'amazon-bedrock-mantle') && !keys.isAwaited && AWS_KEYS.every((name) => keys.find(name)))
        || (p.id === 'anthropic-vertex' && isSignedInAtGoogle),
      );
      return withStatus(p, found ?? {}, hasKey, env, readSettings(p, env, keys.read), keys);
    };
    return [
      ...BUILTIN_PROVIDERS.map(formatProvider),
      ...loadCustomProviders(ctx.customProvidersPath).map((p) => {
        const keys = new KeysAtHand(env, ctx);
        return connectionStatus(p, keys.find(p.keySecret, p.apiKeyEnv) !== undefined, keys);
      }),
    ];
  }

/** A connection waits for a key only where its file entry names one that isn't set, or another password manager keeps it. */
function connectionStatus(spec: BuiltinProviderSpec, hasKey: boolean, keys?: KeysAtHand): ProviderWithStatus {
  const held = hasKey ? undefined : keys?.held;
  return {
    ...spec,
    configured: held ? held.hold.why === 'awaited' : hasKey || spec.localOnly === true || !spec.apiKeyEnv,
    account: connectionMark(spec),
    ...(held ? { hold: held.hold } : {}),
  };
}

/** Async provider status discovery honoring async external secret resolvers such as 1Password `op://`. */
export async function listProvidersWithStatusAsync(
  ctx: Pick<ProviderDiscoveryContext, 'env' | 'secretResolver' | 'secretResolverAsync' | 'outsideKey' | 'customProvidersPath'>,
): Promise<ProviderWithStatus[]> {
  // Then nothing in the list has to be waited for.
  if (!ctx.secretResolverAsync || ctx.outsideKey) {
    return listProvidersWithStatus(ctx);
  }
  const env = ctx.env ?? process.env;
  const [awsKeyId, awsSecretKey] = await Promise.all([
    lookupCredentialAsync('AWS_ACCESS_KEY_ID', env, ctx.secretResolverAsync, ctx.secretResolver),
    lookupCredentialAsync('AWS_SECRET_ACCESS_KEY', env, ctx.secretResolverAsync, ctx.secretResolver),
  ]);
  const hasAwsSigV4 = Boolean(awsKeyId && awsSecretKey);
  const isSignedInAtGoogle = hasGoogleSignIn(env);
  const formatProvider = async (p: BuiltinProviderSpec): Promise<ProviderWithStatus> => {
    const found = foundKey(env, p.apiKeyEnv, await lookupCredentialAsync(p.apiKeyEnv, env, ctx.secretResolverAsync, ctx.secretResolver))
      ?? foundKey(env, p.altApiKeyEnv, await lookupCredentialAsync(p.altApiKeyEnv, env, ctx.secretResolverAsync, ctx.secretResolver));
    const hasKey = Boolean(
      found
      || (p.localOnly && p.baseUrlEnv && Object.hasOwn(env, p.baseUrlEnv) && env[p.baseUrlEnv])
      || ((p.id === 'amazon-bedrock' || p.id === 'amazon-bedrock-mantle') && hasAwsSigV4)
      || (p.id === 'anthropic-vertex' && isSignedInAtGoogle),
    );
    return withStatus(p, found ?? {}, hasKey, env, await readSettingsAsync(p, env, ctx));
  };
  return Promise.all([
    ...BUILTIN_PROVIDERS.map(formatProvider),
    ...loadCustomProviders(ctx.customProvidersPath).map(async (p) => connectionStatus(p, Boolean(await connectionKey(p, env, ctx)))),
  ]);
}
