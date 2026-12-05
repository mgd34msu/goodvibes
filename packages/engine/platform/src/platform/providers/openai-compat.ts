import { safeEndpointOrigin } from './provider-setup.js';
import { resolveProviderDefaultModel } from './provider-default-model.js';
import { ProviderAttemptDeniedError, revalidateProviderAttempt } from './attempt-guard.js';
import type OpenAI from 'openai';
import { createOpenAIClient } from './optional-openai.js';
import type {
  LLMProvider,
  ChatRequest,
  ChatResponse,
  ChatStopReason,
  ProviderAuthState,
  ProviderEmbeddingRequest,
  ProviderEmbeddingResult,
  ProviderModelSource,
  ProviderRuntimeMetadata,
  ProviderRuntimeMetadataDeps,
} from './interface.js';
import {
  fetchModelIdsFromListing,
  runLiveModelRefresh,
  storedProviderModelIds,
  listingAddress,
  type LiveModelDiscoveryResult,
  type ProviderModelRefreshOptions,
} from './live-model-discovery.js';
import type { ProviderCapability } from './capabilities.js';
import { ProviderError } from '../types/errors.js';
import { processSecretStoreUnreadable } from '../config/secret-store-unreadable.js';
import { withRetry } from '../utils/retry.js';
import { trackDeliveredOutput } from './stream-delivery.js';
import { instrumentedLlmCall } from '../runtime/llm-observability.js';
import {
  toOpenAITools,
  toOpenAIMessages,
} from './tool-formats.js';
import type { OpenAIToolCall } from './tool-formats.js';
import { accumOpenAIToolCall, finalizeOpenAIToolCalls, applyOpenAIChunkUsage, resolveOpenAIToolCallsAndFallback } from './openai-stream-helpers.js';
import type { OpenAIChunkUsage } from './openai-stream-helpers.js';
import { withProviderStopReason } from './provider-stop-reason.js';
import { isOpenAiSpentQuota, openAiRetryAfterMs, parseRateLimitHeaders } from './rate-limit-headers.js';
import { getCacheCapability } from './cache-capability.js';
import type { ProviderCacheCapability } from './cache-capability.js';
import type { CacheHitTracker } from './cache-strategy.js';
import { extractOpenAIStreamTextDelta } from './openai-stream-delta.js';
import { StreamTextAccumulator } from './inline-reasoning.js';
import { logger } from '../utils/logger.js';
import { toProviderError } from '../utils/error-display.js';
import {
  buildChatRequestFingerprint,
  buildOpenAICompatErrorMessage,
  extractOpenAICompatErrorDiagnostic,
} from './openai-compat-diagnostics.js';

import { mapOpenAIStopReason } from './stop-reason-maps.js';
import { resolveEffortForRequest, resolveReasoningEffortSpec } from './reasoning-effort-families.js';
import { computeStablePromptCacheKey } from './prompt-cache-warming.js';
import { buildInlineReasoningEffortMarker, withInlineReasoningEffortMarker } from './inline-reasoning.js';
import { reasoningEffortLevels } from './reasoning-effort.js';
import { reasoningRejectionHint } from './reasoning-rejection-hint.js';

const NOOP_CACHE_HIT_TRACKER: Pick<CacheHitTracker, 'recordTurn'> = {
  recordTurn: () => {},
};

/**
 * The chat-completions `create` signature. Named here because the client is
 * resolved through a promise now and cannot be referenced as `typeof
 * this.client...` in a type position; `OpenAI` is imported type-only, so the
 * specifier is erased and never reaches the module graph.
 */
type OpenAICompatChatCreate = OpenAI['chat']['completions']['create'];

/**
 * Placeholder credential passed to the `openai` package's client constructor
 * when no real API key is configured (local servers such as Ollama, LM
 * Studio, llama.cpp, TGI, and LocalAI ignore the value entirely; discovery
 * registers these providers with `apiKey: ''`). openai's client constructor
 * has thrown "Missing credentials..." on a falsy `apiKey` (empty string
 * included) since 6.4x, previously it only threw on `undefined`, so every
 * unconfigured/anonymous provider broke at registration time once the platform's
 * `openai` dependency resolved past that change. This is the SAME literal
 * already used by the builtin-provider registry's own anonymous fallback
 * (`packages/engine/platform/src/platform/providers/builtin-registry.ts`); kept as a
 * named export so every `new OpenAI(...)` construction site in this codebase
 * uses one grep-able placeholder.
 */
export const OPENAI_CLIENT_LOCAL_PLACEHOLDER_API_KEY = 'gv-local';

/**
 * Returns an apiKey value safe to pass to `new OpenAI(...)`, substituting the
 * shared placeholder when the effective key is empty. Callers must derive
 * `configured`/`isConfigured()` status from the ORIGINAL apiKey (or an
 * explicit override) BEFORE calling this, never from the substituted value.
 */
export function resolveOpenAIClientApiKey(apiKey: string): string {
  return apiKey.length > 0 ? apiKey : OPENAI_CLIENT_LOCAL_PLACEHOLDER_API_KEY;
}

export interface OpenAICompatOptions {
  name: string;
  baseURL: string;
  apiKey: string;
  /**
   * Optional explicit default model (custom provider files, local servers, or
   * test doubles). Built-in providers omit this so the default resolves
   * programmatically from live discovery and the `models.dev` benchmark catalog.
   */
  defaultModel?: string | undefined;
  /**
   * Models declared for this provider by whoever set it up: a custom provider
   * file, a plugin, a local server's own answer. Builtins declare none: their
   * list is the backend's listing, else the pinned model catalog.
   */
  models?: readonly string[] | undefined;
  embeddingModel?: string | undefined;
  capabilities?: Partial<ProviderCapability> | undefined;
  /** Optional extra HTTP headers sent with every request to this provider. */
  defaultHeaders?: Record<string, string> | undefined;
  /**
   * Which request field carries reasoning depth. Named for the wire shape, not
   * the vendor: `reasoning-effort` is the plain OpenAI-compatible
   * `reasoning_effort` string, `mercury` is the same field plus Mercury-2's
   * reasoning-summary extras, `openrouter` nests it under `reasoning.effort`,
   * and `llamacpp` exposes only an `enable_thinking` toggle. Default: 'none'
   * (send nothing), which is correct for backends that document no control.
   */
  reasoningFormat?: 'mercury' | 'openrouter' | 'llamacpp' | 'reasoning-effort' | 'none' | undefined;
  /** Optional env vars or secret keys that can satisfy API-key auth for this provider. */
  authEnvVars?: readonly string[] | undefined;
  /** Optional service names that expose service-owned OAuth for this provider. */
  serviceNames?: readonly string[] | undefined;
  /** Optional subscription-provider identity when this provider can use a stored OAuth session. */
  subscriptionProviderId?: string | undefined;
  /** Optional provider-owned model suppression registry keys for runtime metadata consumers. */
  suppressedModelRegistryKeys?: readonly string[] | undefined;
  /** Optional provider aliases exposed to runtime metadata consumers. */
  aliases?: readonly string[] | undefined;
  /** Optional explicit stream protocol label for diagnostics. */
  streamProtocol?: string | undefined;
  /** Optional anonymous/local access posture. */
  allowAnonymous?: boolean | undefined;
  anonymousConfigured?: boolean | undefined;
  anonymousDetail?: string | undefined;
  /** Operator/provider declaration, independent of the currently configured auth route. */
  setupDescription?: string | undefined;
  /** Override runtime auth posture when apiKey is an internal transport placeholder. */
  authConfigured?: boolean | undefined;
  /** Shared cache-hit tracker owned by the runtime service graph. */
  cacheHitTracker?: Pick<CacheHitTracker, 'recordTurn'> | undefined;
  /**
   * How this backend's model list is discovered.
   *  - 'openai-endpoint' (default): live discovery from the backend's
   *    OpenAI-style GET {baseURL}/models listing; until it answers (and
   *    when it fails with no list on disk) the declared `models`, else the
   *    pinned model catalog's rows for the provider, are the list.
   *  - 'none': the backend has no model-listing API (verified per provider);
   *    the declared `models`, else the pinned catalog's rows, are the list.
   */
  modelListing?: 'openai-endpoint' | 'none' | undefined;
  /** Override the model-listing URL (defaults to `${baseURL}/models`). */
  modelListingUrl?: string | undefined;
  /**
   * Fully custom live-listing fetcher for backends whose listing is not an
   * OpenAI-style GET (e.g. Fireworks' paginated account-management listing).
   * Takes precedence over `modelListingUrl`.
   */
  fetchLiveModels?: (() => Promise<string[]>) | undefined;
  /** When a declared `models` list was written, e.g. '2026-07-12' (custom providers). */
  modelsAsOf?: string | undefined;
  /** On-disk cache path for live-discovered model lists (TTL cached). */
  modelsCachePath?: string | undefined;
  /**
   * How this backend caches prompts, when the caller knows it from something
   * other than the name (a discovered server's type); otherwise the name's
   * row in the cache capability table.
   */
  cacheCapability?: ProviderCacheCapability | undefined;
  /** Emit a deterministic `prompt_cache_key` (independent of reasoning effort) when systemPrompt is present. */
  enablePromptCacheKey?: boolean | undefined;
  /** Place `dynamicSystemPrompt` as a trailing uncached system message (OpenAI / Copilot OpenAI models). */
  trailingDynamicSystem?: boolean | undefined;
}

/**
 * OpenAICompatProvider, generic OpenAI-compatible provider.
 * Configured for InceptionLabs Mercury-2 with reasoning_effort and
 * reasoning_summary extensions, but usable with any OAI-compatible API.
 */
/** What decides the shape of a compat chat request: the provider's name, reasoning wire format and cache capability. */
export interface CompatChatRequestShape {
  readonly name: string;
  readonly reasoningFormat: NonNullable<OpenAICompatOptions['reasoningFormat']>;
  readonly cacheCapability: ProviderCacheCapability;
  readonly enablePromptCacheKey?: boolean | undefined;
  readonly trailingDynamicSystem?: boolean | undefined;
}

/**
 * The chat-completions body (without `stream`/`stream_options`) and per-request
 * headers for one compat request. The streamed path and llama.cpp's buffered
 * fallback both build from it, so the reasoning switch and the cache header are
 * the same on either path.
 */
export function buildCompatChatRequest(
  shape: CompatChatRequestShape,
  params: Pick<ChatRequest, 'messages' | 'tools' | 'toolChoice' | 'maxTokens' | 'systemPrompt' | 'dynamicSystemPrompt' | 'reasoningEffort' | 'previousReasoningEffort' | 'reasoningEffortSpec' | 'reasoningSummary'>,
  model: string,
): { readonly body: Record<string, unknown>; readonly headers: Record<string, string>; readonly effortValue: string | undefined } {
  const tools = params.tools && params.tools.length > 0 ? toOpenAITools(params.tools) : undefined;
  // The requested level is first mapped onto what this exact model accepts, so
  // a level it does not offer snaps down instead of earning a provider-side 400.
  const resolved = resolveEffortForRequest(params.reasoningEffort, {
    provider: shape.name, modelId: model,
    ...(params.reasoningEffortSpec ? { spec: params.reasoningEffortSpec } : {}),
  });
  const effortValue: string | undefined = resolved.value;
  // A `fallback`-sourced spec means neither the live catalog nor the curated
  // family table recognises this model as reasoning-capable; omitting
  // `reasoning_effort` avoids 400 rejections on non-reasoning models behind
  // Copilot and other OpenAI-compatible gateways (matching openai.ts).
  const sendReasoningEffort = resolved.spec.source !== 'fallback' ? effortValue : undefined;
  const effortMarker = buildInlineReasoningEffortMarker(
    params.reasoningEffort,
    params.previousReasoningEffort,
    params.messages.length >= 2,
  );
  const effectiveDynamicSystem = withInlineReasoningEffortMarker(params.dynamicSystemPrompt, effortMarker);
  const body: Record<string, unknown> = {
    model,
    messages: toOpenAIMessages(
      params.messages,
      params.systemPrompt,
      effectiveDynamicSystem,
      shape.trailingDynamicSystem ? { trailingDynamicSystem: true } : undefined,
    ),
    ...(tools ? { tools } : {}),
    ...(tools && params.toolChoice === 'none' ? { tool_choice: 'none' } : {}),
    ...(params.maxTokens ? { max_tokens: params.maxTokens } : {}),
  };
  let sentEffortValue: string | undefined;
  if (sendReasoningEffort && (shape.reasoningFormat === 'mercury' || shape.reasoningFormat === 'reasoning-effort')) {
    body['reasoning_effort'] = sendReasoningEffort;
    sentEffortValue = sendReasoningEffort;
  } else if (effortValue && shape.reasoningFormat === 'openrouter') {
    body['reasoning'] = { effort: effortValue };
    sentEffortValue = effortValue;
  } else if (shape.reasoningFormat === 'llamacpp') {
    // llama.cpp auto-enables thinking for capable models; explicitly control it
    body['enable_thinking'] = effortValue !== undefined && effortValue !== 'instant' && effortValue !== 'none';
    sentEffortValue = effortValue;
  }
  if (params.reasoningSummary && shape.reasoningFormat === 'mercury') {
    body['reasoning_summary'] = true;
    // Wait for the full reasoning summary before streaming text
    body['reasoning_summary_wait'] = true;
  }
  if (shape.enablePromptCacheKey && params.systemPrompt) {
    body['prompt_cache_key'] = computeStablePromptCacheKey(shape.name, model, params.systemPrompt);
  }
  const headers: Record<string, string> = {};
  if (shape.cacheCapability.type === 'automatic' && shape.cacheCapability.sessionAffinityHeader) {
    headers[shape.cacheCapability.sessionAffinityHeader] = 'true';
  }
  return { body, headers, effortValue: sentEffortValue };
}

export class OpenAICompatProvider implements LLMProvider {
  readonly name: string;
  readonly adapterKind = 'openai-compat' as const;
  readonly credentialAuthority = 'resolver' as const;
  readonly capabilities?: Partial<ProviderCapability> | undefined;
  readonly modelSource: ProviderModelSource;

  /**
   * Populated synchronously with the configured static list at construction
   * (never empty), then replaced by `refreshModels()` with the backend's
   * live listing when `modelListing` is 'openai-endpoint'. See `modelSource`.
   */
  private _models: string[];
  get models(): string[] {
    return this._models;
  }

  /**
   * The `openai` client, resolved on first use rather than at construction.
   * `openai` is an optionalDependency; a static import plus a constructor-time
   * `new OpenAI(...)` put the specifier on the module graph of every graph
   * that registers providers, the daemon's included, and an absent optional
   * package then removed the process instead of one provider. See
   * utils/optional-dependency.ts. Both methods that use the client already run
   * inside an async request path, so no public signature changes.
   */
  private openaiClient: Promise<OpenAI> | undefined;
  private readonly configuredDefaultModel: string | undefined;
  private readonly configuredEmbeddingModel: string | undefined;
  private readonly configured: boolean;
  private reasoningFormat: NonNullable<OpenAICompatOptions['reasoningFormat']>;
  /** How this backend caches prompts; the capability registry reports it as this provider's caching. */
  readonly cacheCapability: ProviderCacheCapability;
  private readonly authEnvVars: readonly string[];
  private readonly serviceNames: readonly string[];
  private readonly subscriptionProviderId?: string | undefined;
  private readonly suppressedModelRegistryKeys: readonly string[];
  private readonly aliases: readonly string[];
  private readonly streamProtocol?: string | undefined;
  private readonly allowAnonymous: boolean;
  private readonly anonymousConfigured: boolean;
  private readonly anonymousDetail?: string | undefined;
  private readonly setupDescription?: string | undefined;
  private readonly cacheHitTracker: Pick<CacheHitTracker, 'recordTurn'>;
  private readonly baseURL: string;
  private readonly endpointHost: string;
  private readonly apiKey: string;
  private readonly defaultHeaders: Record<string, string>;
  /**
   * The caller's `defaultHeaders` exactly as given, including a deliberate
   * empty object. `defaultHeaders` above normalises `undefined` to `{}` for
   * per-request header merging; the client construction below keeps the
   * original distinction it had when it ran in the constructor.
   */
  private readonly clientDefaultHeaders: Record<string, string> | undefined;
  private readonly modelListing: 'openai-endpoint' | 'none';
  private readonly modelListingUrl: string | undefined;
  private readonly customFetchLiveModels: (() => Promise<string[]>) | undefined;
  private readonly declaredModels: readonly string[];
  private readonly modelsCachePath: string | undefined;
  private readonly enablePromptCacheKey: boolean;
  private readonly trailingDynamicSystem: boolean;

  constructor(opts: OpenAICompatOptions) {
    this.name = opts.name;
    this._models = [...(opts.models ?? [])];
    this.declaredModels = [...(opts.models ?? [])];
    this.apiKey = opts.apiKey;
    this.defaultHeaders = opts.defaultHeaders ?? {};
    this.clientDefaultHeaders = opts.defaultHeaders;
    this.modelListing = opts.modelListing ?? 'openai-endpoint';
    this.modelListingUrl = opts.modelListingUrl;
    this.customFetchLiveModels = opts.fetchLiveModels;
    this.modelsCachePath = opts.modelsCachePath;
    // The list read last, until the fresh read at start answers.
    if (this.modelListing !== 'none') this._models = storedProviderModelIds(this.modelsCachePath) ?? this._models;
    this.modelSource = this.modelListing === 'none'
      ? (this.declaredModels.length > 0 ? { kind: 'dated-static', asOf: opts.modelsAsOf ?? 'declared' } : { kind: 'catalog-backed' })
      : { kind: 'live-discovery' };
    this.capabilities = opts.capabilities;
    this.configuredDefaultModel = opts.defaultModel?.trim() || undefined;
    this.configuredEmbeddingModel = opts.embeddingModel?.trim() || undefined;
    this.configured = opts.authConfigured ?? Boolean(opts.apiKey);
    this.reasoningFormat = opts.reasoningFormat ?? 'none';
    this.cacheCapability = opts.cacheCapability ?? getCacheCapability(opts.name);
    this.enablePromptCacheKey = opts.enablePromptCacheKey ?? false;
    this.trailingDynamicSystem = opts.trailingDynamicSystem ?? false;
    this.authEnvVars = opts.authEnvVars ?? [];
    this.serviceNames = opts.serviceNames ?? [];
    this.subscriptionProviderId = opts.subscriptionProviderId;
    this.suppressedModelRegistryKeys = opts.suppressedModelRegistryKeys ?? [];
    this.aliases = opts.aliases ?? [];
    this.streamProtocol = opts.streamProtocol;
    this.allowAnonymous = opts.allowAnonymous ?? false;
    this.anonymousConfigured = opts.anonymousConfigured ?? false;
    this.anonymousDetail = opts.anonymousDetail;
    this.setupDescription = opts.setupDescription;
    this.cacheHitTracker = opts.cacheHitTracker ?? NOOP_CACHE_HIT_TRACKER;
    this.baseURL = opts.baseURL;
    this.endpointHost = (() => {
      try {
        return new URL(opts.baseURL).host;
      } catch {
        return opts.baseURL;
      }
    })();
  }

  /**
   * Programmatic default model for this provider: uses an explicit
   * `opts.defaultModel` when given (and still offered when live models exist),
   * otherwise resolves dynamically to the highest benchmark-ranked text model
   * from `models.dev` (restricted to live-discovered models when present).
   */
  get defaultModel(): string | undefined {
    if (this.configuredDefaultModel) {
      if (this._models.length === 0 || this._models.includes(this.configuredDefaultModel)) {
        return this.configuredDefaultModel;
      }
      return resolveProviderDefaultModel(this.name, { availableModels: this._models }) ?? this.configuredDefaultModel;
    }
    return resolveProviderDefaultModel(this.name, { availableModels: this._models });
  }

  private resolveChatModel(requested: string | undefined): string {
    const resolved = requested?.trim() || this.defaultModel;
    if (resolved) return resolved;
    throw new ProviderError(
      `Provider "${this.name}" has no default model available yet (no model was specified and neither live discovery nor the models.dev catalog lists any models for it). Specify a model or refresh model lists.`,
      { category: 'config', provider: this.name, operation: 'chat', phase: 'request' },
    );
  }

  /** The `openai` client for this provider, built once on first use. */
  private client(): Promise<OpenAI> {
    this.openaiClient ??= createOpenAIClient({
      apiKey: resolveOpenAIClientApiKey(this.apiKey),
      baseURL: this.baseURL,
      ...(this.clientDefaultHeaders ? { defaultHeaders: this.clientDefaultHeaders } : {}),
    });
    return this.openaiClient;
  }

  isConfigured(): boolean {
    return this.configured || this.anonymousConfigured;
  }

  describeAuthState(): ProviderAuthState {
    return {
      configured: this.configured,
      allowAnonymous: this.allowAnonymous,
      anonymousReady: this.anonymousConfigured,
      authEnvVars: this.authEnvVars,
    };
  }

  /**
   * No dead-end 401: an unconfigured provider refuses the request BEFORE it
   * hits the wire, with copy that names the key it needs. A key written to
   * env/secrets re-registers the provider (credentialAuthority 'resolver'),
   * so this state is never stale across a key being added.
   */
  private assertConfiguredForChat(model: string | undefined): void {
    if (this.isConfigured()) return;
    const keyHint = this.authEnvVars.length > 0
      ? `set ${this.authEnvVars.join(' or ')}, or store a key for "${this.name}"`
      : `configure credentials for "${this.name}"`;
    throw new ProviderError(
      `Provider "${this.name}" has no API key configured, the request for model "${model ?? this.defaultModel ?? 'default'}" was not sent. To use this provider, ${keyHint}.`,
    );
  }

  /**
   * Re-check this backend's live model listing. Called at boot (background,
   * respects the on-disk TTL cache) and on-demand for a picker-open re-check
   * or an explicit user refresh (`force: true`). Always resolves, falls back
   * to the on-disk cache, then to the declared models or the pinned catalog,
   * and reports the honest failure reason. When the backend has no listing
   * API (`modelListing: 'none'`, verified per provider), no request is made.
   */
  async refreshModels(force = false, options: ProviderModelRefreshOptions = {}): Promise<LiveModelDiscoveryResult> {
    const result = await runLiveModelRefresh({
      providerName: this.name,
      address: listingAddress(this.modelListingUrl ?? this.baseURL),
      recordTo: options.recordTo,
      borrowFrom: options.borrowFrom,
      cachePath: this.modelsCachePath,
      isConfigured: this.modelListing !== 'none' && this.isConfigured(),
      fetchLive: () => this.fetchLiveModelIds(),
      skipUnavailableLocal: options.skipUnavailableLocal === true && !this.configured && this.allowAnonymous
        && ['127.0.0.1', '[::1]', 'localhost'].includes(new URL(this.baseURL).hostname),
      force,
    });
    // No listing yet: what was declared for the provider stands, else the pinned catalog's rows.
    this._models = result.models.length > 0 ? [...result.models] : [...this.declaredModels];
    return result;
  }

  private async fetchLiveModelIds(): Promise<string[] | { models: string[]; unclassifiedModels: string[] }> {
    if (this.customFetchLiveModels) return this.customFetchLiveModels();
    const url = this.modelListingUrl ?? `${this.baseURL.replace(/\/$/, '')}/models`;
    const headers: Record<string, string> = { ...this.defaultHeaders };
    if (this.apiKey && this.apiKey !== OPENAI_CLIENT_LOCAL_PLACEHOLDER_API_KEY) {
      headers['Authorization'] = `Bearer ${this.apiKey}`;
    }
    const unclassifiedModels: string[] = [];
    const models = await fetchModelIdsFromListing(this.name, url, headers, {
      filterNonChat: true, onUnclassifiedModel: id => { unclassifiedModels.push(id); },
    });
    return { models, unclassifiedModels };
  }

  async chat(params: ChatRequest): Promise<ChatResponse> {
    const { model, signal, onRetry } = params;
    const { onDelta, canRetry } = trackDeliveredOutput(params.onDelta);
    // A key that is absent because the secret store could not be read is said as such, never "no API key configured".
    if (!this.isConfigured()) {
      const unreadable = await processSecretStoreUnreadable(this.authEnvVars[0] ?? 'GOODVIBES_STORE_READABLE_CHECK', `the "${this.name}" API key`);
      if (unreadable) throw new ProviderError(`${unreadable} The request for model "${model ?? this.defaultModel ?? 'default'}" was not sent.`);
    }
    this.assertConfiguredForChat(model);
    const resolvedModel = this.resolveChatModel(model);

    return (await instrumentedLlmCall(() => withRetry(async () => {
      // Keeps returned reasoning out of the answer, in both shapes it arrives
      // in, see the module doc in providers/inline-reasoning.ts for why.
      const streamText = new StreamTextAccumulator();
      let streamedText: { content: string; reasoning: string } = { content: '', reasoning: '' };
      let responseText = '';
      let inputTokens = 0;
      let outputTokens = 0;
      let cacheReadTokens = 0;
      let rawStopReason: string | undefined;
      let stopReason: ChatStopReason = 'unknown';
      let sawUsage = false;
      let reasoningSummaryText: string | undefined;
      let rateLimit: ChatResponse['rateLimit'];
      let rawToolCalls: OpenAIToolCall[] = [];
      const selectedModel = resolvedModel;
      const requestFingerprint = buildChatRequestFingerprint(params, selectedModel);

      const { body: requestBody, headers: requestHeaders, effortValue } = buildCompatChatRequest(
        { name: this.name, reasoningFormat: this.reasoningFormat, cacheCapability: this.cacheCapability, enablePromptCacheKey: this.enablePromptCacheKey, trailingDynamicSystem: this.trailingDynamicSystem },
        params,
        selectedModel,
      );

      let streamOpened = false;
      logger.debug('OpenAICompatProvider.chat request', {
        provider: this.name,
        endpointHost: this.endpointHost,
        endpoint: this.baseURL,
        request: requestFingerprint,
      });

      try {
        // .withResponse() surfaces the raw HTTP Response alongside the stream so
        // rate-limit headers are readable on the SUCCESS path (not only 429s).
        const client = await this.client();
        if (params.beforeAttempt) await revalidateProviderAttempt(params.beforeAttempt);
        const created = await client.chat.completions.create(
          {
            ...requestBody,
            stream: true,
            stream_options: { include_usage: true },
          } as unknown as Parameters<OpenAICompatChatCreate>[0],
          // withRetry is the one retry owner; the SDK's own retries would multiply the requests it reports.
          {
            ...(signal !== undefined ? { signal } : {}),
            maxRetries: 0,
            ...(Object.keys(requestHeaders).length > 0 ? { headers: requestHeaders } : {}),
          } as Parameters<OpenAICompatChatCreate>[1],
        ).withResponse() as unknown as {
          data: AsyncIterable<import('openai/resources/chat/completions.js').ChatCompletionChunk> & { controller: AbortController };
          response: Response;
        };
        const stream = created.data;
        rateLimit = parseRateLimitHeaders(created.response.headers) ?? undefined;
        streamOpened = true;
        logger.debug('OpenAICompatProvider.chat stream opened', {
          provider: this.name,
          endpointHost: this.endpointHost,
          model: selectedModel,
          messageCount: requestFingerprint.messageCount,
          toolCount: requestFingerprint.toolCount,
        });

        const accToolCalls: Map<number, { id: string; name: string; args: string }> = new Map();

        for await (const chunk of stream) {
          const raw = chunk as typeof chunk & {
            usage?: { prompt_tokens?: number; completion_tokens?: number };
            reasoning_summary?: string | undefined;
          };

          const delta = raw.choices[0]?.delta;
          streamText.push(extractOpenAIStreamTextDelta(raw, { allowReasoning: true }), onDelta);

          // Mercury-2: reasoning_summary may appear on any chunk, capture and emit
          if (raw.reasoning_summary) {
            reasoningSummaryText = raw.reasoning_summary;
          }

          // Accumulate streaming tool_calls deltas
          if (delta?.tool_calls) {
            for (const tc of delta.tool_calls) {
              accumOpenAIToolCall(accToolCalls, tc, onDelta);
            }
          }

          const finishReason = raw.choices[0]?.finish_reason;
          if (finishReason) {
            rawStopReason = finishReason;
            stopReason = mapOpenAIStopReason(finishReason);
          }

          if (raw.usage) sawUsage = true;
          ({ inputTokens, outputTokens, cacheReadTokens } = applyOpenAIChunkUsage(
            raw.usage as OpenAIChunkUsage | undefined,
            { inputTokens, outputTokens, cacheReadTokens },
          ));
        }

        streamedText = streamText.finish(onDelta);
        responseText = streamedText.content;
        rawToolCalls = finalizeOpenAIToolCalls(accToolCalls);
      } catch (err: unknown) {
        if (err instanceof ProviderAttemptDeniedError) throw err;
        const diagnostic = extractOpenAICompatErrorDiagnostic(err);
        const effortHint = reasoningRejectionHint(diagnostic.status ?? 0, `${diagnostic.detail ?? ''} ${diagnostic.rawMessage}`, effortValue);
        const phase = streamOpened ? 'stream' : 'request';
        const message = buildOpenAICompatErrorMessage(this.name, phase, diagnostic) + effortHint;
        logger.error('OpenAICompatProvider.chat failed', {
          provider: this.name,
          endpointHost: this.endpointHost,
          endpoint: this.baseURL,
          phase,
          requestAccepted: streamOpened,
          request: requestFingerprint,
          status: diagnostic.status,
          code: diagnostic.code,
          type: diagnostic.type,
          requestId: diagnostic.requestId,
          detail: diagnostic.detail,
          rawMessage: diagnostic.rawMessage,
        });
        const retryAfterMs = openAiRetryAfterMs(err);
        throw new ProviderError(message, {
          statusCode: diagnostic.status,
          ...(diagnostic.status === 429 && isOpenAiSpentQuota(err) ? { category: 'billing' as const } : {}),
          ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
          provider: this.name,
          operation: 'chat',
          phase,
          requestId: diagnostic.requestId,
          providerCode: diagnostic.code,
          providerType: diagnostic.type,
          detail: diagnostic.detail,
          rawMessage: diagnostic.rawMessage,
        });
      }

      // A completion closes with a finish reason, or at least the usage chunk
      // `include_usage` asks for; a stream that ends with neither was cut (a
      // gateway timeout, a local server unloading its model), and its text is a
      // truncated answer. Retryable only while nothing was shown (canRetry).
      if (rawStopReason === undefined && !sawUsage) {
        throw new ProviderError(`${this.name} stream ended without a finish reason; the answer may be truncated.`, {
          statusCode: 502,
          provider: this.name,
          operation: 'chat',
          phase: 'stream',
        });
      }

      // Some models (e.g. kimi-k2-thinking via ollama-cloud) emit tool calls as
      // raw text tokens instead of the OpenAI function-calling wire format.
      // Fall back to text extraction when no structured tool calls were found.
      const resolved = resolveOpenAIToolCallsAndFallback(rawToolCalls, responseText, stopReason, rawStopReason);
      const toolCalls = resolved.toolCalls;
      responseText = resolved.responseText;
      stopReason = resolved.stopReason;
      rawStopReason = resolved.rawStopReason;

      // The floor: classifying reasoning as reasoning must never EMPTY a reply
      // (see inline-reasoning.ts). Skipped on a tool-call turn, where empty
      // content is normal and means the work is in the calls.
      // The response says so (`textSource`), and the committed answer is
      // labelled as reasoning on every screen and channel it reaches.
      let textSource: 'reasoning' | undefined;
      if (toolCalls.length === 0 && !responseText.trim() && streamedText.reasoning.trim()) {
        responseText = streamedText.reasoning.trim();
        textSource = 'reasoning';
      }

      const response: ChatResponse = {
        content: responseText,
        ...(textSource ? { textSource } : {}),
        toolCalls,
        usage: {
          inputTokens,
          outputTokens,
          ...(cacheReadTokens > 0 ? { cacheReadTokens } : {}),
        },
        stopReason,
        ...withProviderStopReason(rawStopReason),
        ...(rateLimit ? { rateLimit } : {}),
      };

      if (reasoningSummaryText) {
        response.reasoningSummary = reasoningSummaryText;
      }

      this.cacheHitTracker.recordTurn({
        inputTokens,
        cacheReadTokens,
      });

      return response;
    }, { ...(signal ? { signal } : {}), ...(params.beforeAttempt ? { beforeAttempt: params.beforeAttempt } : {}), ...(params.maxRetries !== undefined ? { maxRetries: params.maxRetries } : {}), canRetry }, onRetry), { provider: this.name, model: resolvedModel })).result;
  }

  async embed(request: ProviderEmbeddingRequest): Promise<ProviderEmbeddingResult> {
    const embeddingModel = request.model ?? this.configuredEmbeddingModel ?? this.defaultModel;
    if (!embeddingModel) {
      throw new ProviderError(
        `Provider "${this.name}" has no embedding model configured or resolved yet. Specify a model or configure an embedding model.`,
        { category: 'config', provider: this.name, operation: 'embed', phase: 'request' },
      );
    }
    let response;
    try {
      response = await (await this.client()).embeddings.create(
        {
          model: embeddingModel,
          input: request.text,
          ...(request.dimensions ? { dimensions: request.dimensions } : {}),
        },
        request.signal ? { signal: request.signal } : undefined,
      );
    } catch (error: unknown) {
      throw toProviderError(error, {
        provider: this.name,
        operation: 'embed',
        phase: 'request',
      });
    }
    const embedding = response.data[0]?.embedding ?? [];
    return {
      vector: Float32Array.from(embedding),
      dimensions: embedding.length,
      modelId: response.model,
      metadata: {
        usage: request.usage,
        provider: this.name,
      },
    };
  }

  async describeRuntime(deps: ProviderRuntimeMetadataDeps): Promise<ProviderRuntimeMetadata> {
    const { buildStandardProviderAuthRoutes, summarizeProviderAuth } = await import('./runtime-metadata.js');
    // A keyless local gateway (LiteLLM, SGLang, a proxy) is set up only once a server
    // there has answered with its models: the catalog says it may run without a key,
    // not that one is running. Until then its status says so instead of "signed in".
    const anonymousAnswered = this.anonymousConfigured && this._models.length > 0;
    const origin = safeEndpointOrigin(this.baseURL);
    const anonymousDetail = anonymousAnswered || !this.anonymousConfigured
      ? this.anonymousDetail
      : `No server has answered${origin ? ` at ${origin}` : ''} with any models yet. Start it, or set its address.`;
    const authRoutes = await buildStandardProviderAuthRoutes({
      providerId: this.name,
      apiKeyEnvVars: this.authEnvVars,
      secretKeys: this.authEnvVars,
      serviceNames: this.serviceNames,
      ...(this.subscriptionProviderId ? { subscriptionProviderId: this.subscriptionProviderId } : {}),
      allowAnonymous: this.allowAnonymous,
      anonymousConfigured: anonymousAnswered,
      anonymousDetail,
    }, deps);
    const auth = summarizeProviderAuth({
      configured: this.configured || anonymousAnswered,
      detail: this.configured
        ? `${this.name} API key available`
        : this.allowAnonymous
          ? (anonymousDetail ?? `${this.name} can be used without a stored API key`)
          : `API key for ${this.name} is not configured`,
    }, authRoutes);
    const defaultModel = this.defaultModel;
    const embeddingModel = this.configuredEmbeddingModel ?? defaultModel;
    return {
      setup: {
        ...(this.setupDescription ?? this.anonymousDetail ? { description: this.setupDescription ?? this.anonymousDetail } : {}),
        ...(safeEndpointOrigin(this.baseURL) ? { endpointOrigin: safeEndpointOrigin(this.baseURL)! } : {}),
      },
      auth: {
        mode: this.allowAnonymous && !this.configured ? 'anonymous' : 'api-key',
        configured: auth.configured,
        detail: auth.detail,
        ...(this.authEnvVars.length > 0 ? { envVars: this.authEnvVars } : {}),
        routes: authRoutes,
      },
      models: {
        ...(defaultModel ? { defaultModel } : {}),
        models: this.models,
        ...(embeddingModel ? { embeddingModel } : {}),
        ...(this.aliases.length > 0 ? { aliases: this.aliases } : {}),
        ...(this.suppressedModelRegistryKeys.length > 0
          ? { suppressedModelRegistryKeys: this.suppressedModelRegistryKeys }
          : {}),
      },
      usage: {
        streaming: true,
        toolCalling: this.capabilities?.toolCalling ?? true,
        parallelTools: this.capabilities?.parallelTools ?? false,
        promptCaching: this.cacheCapability.type !== 'none',
        notes: this.reasoningFormat !== 'none'
          ? ['Provider supports reasoning-aware request routing.']
          : undefined,
      },
      policy: {
        local: false,
        streamProtocol: this.streamProtocol ?? 'openai-chat-completions',
        reasoningMode: this.reasoningFormat === 'none' ? 'provider-default' : this.reasoningFormat,
        // Omitted when this backend sends no reasoning field at all; otherwise
        // the default model's resolved levels, which is what a request for that
        // model would actually be mapped onto.
        ...(this.reasoningFormat === 'none' || !defaultModel
          ? {}
          : {
              supportedReasoningEfforts: reasoningEffortLevels(
                resolveReasoningEffortSpec({ provider: this.name, modelId: defaultModel }),
              ),
            }),
        cacheStrategy: this.cacheCapability.type,
      },
    };
  }
}
