import { documentedMaxOutput } from './anthropic.js';
import { safeEndpointOrigin } from './provider-setup.js';
import { resolveProviderDefaultModel } from './provider-default-model.js';
import { revalidateProviderAttempt } from './attempt-guard.js';
import type {
  LLMProvider,
  ChatRequest,
  ChatResponse,
  ChatStopReason,
  ProviderAuthState,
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
import { applyAnthropicReasoning, isAnthropicThinkingEnabled } from './anthropic-stream.js';
import { buildInlineReasoningEffortMarker, withInlineReasoningEffortMarker } from './inline-reasoning.js';
import { resolveEffortForRequest } from './reasoning-effort-families.js';
import { reasoningRejectionHint } from './reasoning-rejection-hint.js';
import { ProviderError } from '../types/errors.js';
import { processSecretStoreUnreadable } from '../config/secret-store-unreadable.js';
import { withRetry, type RetryConfig } from '../utils/retry.js';
import { cancelResponseBody, readBoundedResponseText } from '../utils/bounded-response.js';
import { instrumentedLlmCall } from '../runtime/llm-observability.js';
import {
  toAnthropicTools,
  toAnthropicMessages,
  type AnthropicContentBlock,
} from './tool-formats.js';
import { toProviderError } from '../utils/error-display.js';
import { createAnthropicSSEState, readAnthropicSSEStream, assembleAnthropicContentBlocks } from './anthropic-sse-assembler.js';
import { withProviderStopReason } from './provider-stop-reason.js';
import { parseRateLimitHeaders } from './rate-limit-headers.js';
import { trackDeliveredOutput } from './stream-delivery.js';
import { instrumentedFetch } from '../utils/fetch-with-timeout.js';

const ANTHROPIC_API_VERSION = '2023-06-01';


export interface AnthropicCompatOptions {
  /** Unique provider identifier, e.g. 'my-anthropic-proxy' */
  name: string;
  /** Base URL for the Anthropic Messages API, e.g. 'https://my-proxy.example.com/v1' */
  baseURL: string;
  /** API key sent as the x-api-key header */
  apiKey: string;
  /**
   * Optional explicit default model (custom provider files or test doubles).
   * Built-in providers omit this so the default resolves programmatically from
   * live discovery and the `models.dev` benchmark catalog.
   */
  defaultModel?: string | undefined;
  /**
   * Models declared for this provider by whoever set it up (a custom provider
   * file, a plugin). Builtins declare none: their list is the backend's
   * listing, else the pinned model catalog.
   */
  models?: readonly string[] | undefined;
  /** Optional extra HTTP headers sent with every request */
  defaultHeaders?: Record<string, string> | undefined;
  /** Optional env vars or secret keys that can satisfy auth for this provider. */
  authEnvVars?: readonly string[] | undefined;
  /** Optional service names that expose service-owned OAuth for this provider. */
  serviceNames?: readonly string[] | undefined;
  /** Optional provider aliases exposed to runtime metadata consumers. */
  aliases?: readonly string[] | undefined;
  /** Optional subscription-provider identity when this provider can use a stored OAuth session. */
  subscriptionProviderId?: string | undefined;
  /** Optional explicit stream protocol label for diagnostics. */
  streamProtocol?: string | undefined;
  /** Optional auth header mode. Default: x-api-key. */
  authHeaderMode?: 'x-api-key' | 'bearer' | undefined;
  /** Inject explicit Anthropic ephemeral cache_control breakpoints on system, tools, and conversation prefix. */
  enablePromptCaching?: boolean | undefined;
  /** Optional anonymous/local access posture. */
  allowAnonymous?: boolean | undefined;
  anonymousConfigured?: boolean | undefined;
  anonymousDetail?: string | undefined;
  /** Operator/provider declaration, independent of the currently configured auth route. */
  setupDescription?: string | undefined;
  /**
   * Optional overrides for the transport-level retry backoff (maxRetries /
   * initialDelayMs / maxDelayMs). Defaults to withRetry's DEFAULT_CONFIG when
   * omitted. Exposed so operators can tune backoff and so tests can drive the
   * retry path with a deterministic zero-delay clock instead of real wall-clock
   * sleeps.
   */
  retryConfig?: Partial<RetryConfig> | undefined;
  /**
   * How this backend's model list is discovered.
   *  - 'anthropic-endpoint' (default): live discovery from the backend's
   *    Anthropic-style GET {baseURL}/models listing; until it answers (and
   *    when it fails with no list on disk) the declared `models`, else the
   *    pinned model catalog's rows for the provider, are the list.
   *  - 'none': the backend has no model-listing API (verified per provider);
   *    the declared `models`, else the pinned catalog's rows, are the list.
   */
  modelListing?: 'anthropic-endpoint' | 'none' | undefined;
  /**
   * Override the model-listing URL (defaults to `${baseURL}/models`). The listing
   * request carries the API key, so it must be an origin the operator trusts with
   * it: it may differ from `baseURL` (a backend whose listing lives on another
   * host), and nothing here checks that.
   */
  modelListingUrl?: string | undefined;
  /** When a declared `models` list was written, e.g. '2026-07-12' (custom providers). */
  modelsAsOf?: string | undefined;
  /** On-disk cache path for live-discovered model lists (TTL cached). */
  modelsCachePath?: string | undefined;
}

function isCacheableAnthropicBlock(block: AnthropicContentBlock | undefined): block is AnthropicContentBlock {
  if (!block) return false;
  if (block.type === 'thinking' || block.type === 'redacted_thinking') return false;
  if (block.type === 'text') return block.text.trim().length > 0;
  if (block.type === 'tool_result') return block.content.trim().length > 0;
  if (block.type === 'image') return block.source.data.length > 0;
  return true;
}

/**
 * Add one `anthropic-beta` feature to the request headers without dropping the
 * operator's own (`defaultHeaders` may already name betas, under any casing).
 */
function mergeBetaHeader(headers: Record<string, string>, beta: string): void {
  const key = Object.keys(headers).find((name) => name.toLowerCase() === 'anthropic-beta');
  const existing = key ? headers[key]!.split(',').map((part) => part.trim()).filter(Boolean) : [];
  if (key) delete headers[key];
  headers['anthropic-beta'] = [...new Set([...existing, beta])].join(',');
}

/**
 * AnthropicCompatProvider, generic provider for endpoints that speak the
 * Anthropic Messages API (SSE streaming variant). Useful for self-hosted
 * proxies, Claude-compatible services, and any backend that follows the
 * Anthropic Messages API spec.
 *
 * Configured via a custom provider JSON file with `"type": "anthropic-compat"`
 * in the configured providers directory.
 */
export class AnthropicCompatProvider implements LLMProvider {
  readonly name: string;
  readonly adapterKind = 'anthropic-compat' as const;
  readonly credentialAuthority = 'resolver' as const;
  readonly modelSource: ProviderModelSource;

  /**
   * Populated synchronously with the configured static list at construction
   * (never empty), then replaced by `refreshModels()` with the backend's
   * live listing when `modelListing` is 'anthropic-endpoint'.
   */
  private _models: string[];
  get models(): string[] {
    return this._models;
  }

  private baseURL: string;
  private apiKey: string;
  private readonly configuredDefaultModel: string | undefined;
  private defaultHeaders: Record<string, string>;
  private readonly authEnvVars: readonly string[];
  private readonly serviceNames: readonly string[];
  private readonly aliases: readonly string[];
  private readonly subscriptionProviderId?: string | undefined;
  private readonly streamProtocol?: string | undefined;
  private readonly authHeaderMode: 'x-api-key' | 'bearer';
  private readonly enablePromptCaching: boolean;
  private readonly allowAnonymous: boolean;
  private readonly anonymousConfigured: boolean;
  private readonly anonymousDetail?: string | undefined;
  private readonly setupDescription?: string | undefined;
  private readonly retryConfig?: Partial<RetryConfig> | undefined;
  private readonly modelListing: 'anthropic-endpoint' | 'none';
  private readonly modelListingUrl: string | undefined;
  private readonly declaredModels: readonly string[];
  private readonly modelsCachePath: string | undefined;

  constructor(opts: AnthropicCompatOptions) {
    this.name = opts.name;
    this._models = [...(opts.models ?? [])];
    this.declaredModels = [...(opts.models ?? [])];
    this.modelListing = opts.modelListing ?? 'anthropic-endpoint';
    this.modelListingUrl = opts.modelListingUrl;
    this.modelsCachePath = opts.modelsCachePath;
    // The list read last, until the fresh read at start answers.
    if (this.modelListing !== 'none') this._models = storedProviderModelIds(this.modelsCachePath) ?? this._models;
    this.modelSource = this.modelListing === 'none'
      ? (this.declaredModels.length > 0 ? { kind: 'dated-static', asOf: opts.modelsAsOf ?? 'declared' } : { kind: 'catalog-backed' })
      : { kind: 'live-discovery' };
    this.baseURL = opts.baseURL.replace(/\/$/, ''); // strip trailing slash
    this.apiKey = opts.apiKey;
    this.configuredDefaultModel = opts.defaultModel?.trim() || undefined;
    this.defaultHeaders = opts.defaultHeaders ?? {};
    this.authEnvVars = opts.authEnvVars ?? [];
    this.serviceNames = opts.serviceNames ?? [];
    this.aliases = opts.aliases ?? [];
    this.subscriptionProviderId = opts.subscriptionProviderId;
    this.streamProtocol = opts.streamProtocol;
    this.authHeaderMode = opts.authHeaderMode ?? 'x-api-key';
    this.enablePromptCaching = opts.enablePromptCaching ?? false;
    this.allowAnonymous = opts.allowAnonymous ?? false;
    this.anonymousConfigured = opts.anonymousConfigured ?? false;
    this.anonymousDetail = opts.anonymousDetail;
    this.setupDescription = opts.setupDescription;
    this.retryConfig = opts.retryConfig;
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

  isConfigured(): boolean {
    return Boolean(this.apiKey) || this.anonymousConfigured;
  }

  describeAuthState(): ProviderAuthState {
    return {
      configured: Boolean(this.apiKey),
      allowAnonymous: this.allowAnonymous,
      anonymousReady: this.anonymousConfigured,
      authEnvVars: this.authEnvVars,
    };
  }

  /**
   * No dead-end 401: an unconfigured provider refuses the request BEFORE it
   * hits the wire, with copy that names the key it needs (mirrors
   * OpenAICompatProvider.assertConfiguredForChat).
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
   * Re-check this backend's live model listing (Anthropic-style GET
   * {baseURL}/models). Always resolves, falls back to the on-disk cache,
   * then to the declared models or the pinned catalog, with the honest
   * failure reason. When the backend has no listing API (`modelListing:
   * 'none'`, verified per provider), no request is made.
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
      force,
    });
    // No listing yet: what was declared for the provider stands, else the pinned catalog's rows.
    this._models = result.models.length > 0 ? [...result.models] : [...this.declaredModels];
    return result;
  }

  private async fetchLiveModelIds(): Promise<string[]> {
    const url = this.modelListingUrl ?? `${this.baseURL}/models`;
    const headers: Record<string, string> = {
      'anthropic-version': ANTHROPIC_API_VERSION,
      ...this.defaultHeaders,
    };
    if (this.apiKey) {
      if (this.authHeaderMode === 'bearer') {
        headers['Authorization'] = `Bearer ${this.apiKey}`;
      } else {
        // Listing endpoints on mixed-surface backends (e.g. a listing that
        // lives on the backend's OpenAI-style surface) may expect bearer
        // auth; send both, servers ignore the header they don't use.
        headers['x-api-key'] = this.apiKey;
        headers['Authorization'] = `Bearer ${this.apiKey}`;
      }
    }
    return fetchModelIdsFromListing(this.name, url, headers);
  }

  async chat(params: ChatRequest): Promise<ChatResponse> {
    const { messages, tools, model, maxTokens, signal, systemPrompt, onRetry, reasoningEffort } = params;
    const { onDelta, canRetry } = trackDeliveredOutput(params.onDelta);
    // A key that is absent because the secret store could not be read is said as such, never "no API key configured".
    if (!this.isConfigured()) {
      const unreadable = await processSecretStoreUnreadable(this.authEnvVars[0] ?? 'GOODVIBES_STORE_READABLE_CHECK', `the "${this.name}" API key`);
      if (unreadable) throw new ProviderError(`${unreadable} The request for model "${model ?? this.defaultModel ?? 'default'}" was not sent.`);
    }
    this.assertConfiguredForChat(model);
    const resolvedModel = this.resolveChatModel(model);

    return (await instrumentedLlmCall(
      () => withRetry(async () => {
      const anthropicMessages = toAnthropicMessages(messages);
      const anthropicTools = tools && tools.length > 0 ? toAnthropicTools(tools) : undefined;
      const body: Record<string, unknown> = {
        model: resolvedModel,
        max_tokens: maxTokens ?? documentedMaxOutput(resolvedModel),
        messages: anthropicMessages,
        stream: true,
      };

      const effortMarker = buildInlineReasoningEffortMarker(
        reasoningEffort,
        params.previousReasoningEffort,
        messages.length >= 2,
      );
      const effectiveDynamicSystem = withInlineReasoningEffortMarker(params.dynamicSystemPrompt, effortMarker);

      if (systemPrompt || effectiveDynamicSystem) {
        if (this.enablePromptCaching) {
          const sysBlocks: Array<Record<string, unknown>> = [];
          if (systemPrompt && systemPrompt.trim().length > 0) {
            sysBlocks.push({ type: 'text', text: systemPrompt, cache_control: { type: 'ephemeral' } });
          } else if (systemPrompt) {
            sysBlocks.push({ type: 'text', text: systemPrompt });
          }
          if (effectiveDynamicSystem) {
            sysBlocks.push({ type: 'text', text: effectiveDynamicSystem });
          }
          body['system'] = sysBlocks;
        } else if (systemPrompt && effectiveDynamicSystem) {
          body['system'] = [
            { type: 'text', text: systemPrompt },
            { type: 'text', text: effectiveDynamicSystem },
          ];
        } else {
          body['system'] = systemPrompt ?? effectiveDynamicSystem;
        }
      }

      if (anthropicTools && anthropicTools.length > 0) {
        if (this.enablePromptCaching) {
          const lastTool = anthropicTools[anthropicTools.length - 1] as unknown as Record<string, unknown>;
          lastTool['cache_control'] = { type: 'ephemeral' };
        }
        body['tools'] = anthropicTools;
        if (params.toolChoice === 'none') body['tool_choice'] = { type: 'none' };
      }

      if (this.enablePromptCaching && anthropicMessages.length >= 2) {
        // Place conversation-prefix breakpoint on the last non-thinking, non-empty block before the
        // newest message (Anthropic returns HTTP 400 on thinking blocks and empty text/content blocks).
        outer: for (let mIdx = anthropicMessages.length - 2; mIdx >= 0; mIdx--) {
          const msg = anthropicMessages[mIdx];
          if (!msg || !Array.isArray(msg.content)) continue;
          for (let bIdx = msg.content.length - 1; bIdx >= 0; bIdx--) {
            const block = msg.content[bIdx];
            if (!isCacheableAnthropicBlock(block)) continue;
            block.cache_control = { type: 'ephemeral' };
            break outer;
          }
        }
      }

      // On budget-based Claude models, mutating top-level `thinking.budget_tokens`
      // mid-conversation invalidates the prompt cache; anchor top-level `thinking`
      // to the conversation baseline when caching is active and rely on the inline
      // effort marker in the uncached trailing system block. Effort-based models
      // (`output_config.effort`) keep the cached prefix stable on top-level changes.
      const requestedResolution = resolveEffortForRequest(reasoningEffort, {
        provider: this.name,
        modelId: resolvedModel,
        ...(params.reasoningEffortSpec ? { spec: params.reasoningEffortSpec } : {}),
      });
      const effectiveTopLevelEffort = (
        effortMarker !== null
        && this.enablePromptCaching
        && requestedResolution.spec.kind === 'budget_tokens'
      )
        ? effortMarker.baselineEffort
        : reasoningEffort;

      const resolvedEffort = applyAnthropicReasoning(
        body,
        {
          provider: this.name,
          model: resolvedModel,
          reasoningEffort: effectiveTopLevelEffort,
          ...(params.reasoningEffortSpec ? { reasoningEffortSpec: params.reasoningEffortSpec } : {}),
        },
        Infinity,
      );

      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        'anthropic-version': ANTHROPIC_API_VERSION,
        ...this.defaultHeaders,
      };
      if (this.apiKey) {
        if (this.authHeaderMode === 'bearer') {
          headers['Authorization'] = `Bearer ${this.apiKey}`;
        } else {
          headers['x-api-key'] = this.apiKey;
        }
      }

      if (isAnthropicThinkingEnabled(body['thinking'])) {
        mergeBetaHeader(headers, 'interleaved-thinking-2025-05-14');
      }

      if (params.beforeAttempt) await revalidateProviderAttempt(params.beforeAttempt);
      let res: Response;
      try {
        res = await instrumentedFetch(`${this.baseURL}/messages`, {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
          redirect: 'manual',
          ...(signal !== undefined ? { signal } : {}),
        } as RequestInit);
      } catch (err: unknown) {
        throw toProviderError(err, {
          provider: this.name,
          operation: 'chat',
          phase: 'request',
        });
      }

      if (!res.ok) {
        const text = await readBoundedResponseText(res, 64 * 1024, `AnthropicCompat(${this.name})`).catch(async () => {
          await cancelResponseBody(res);
          return 'unknown error';
        });
        const retryAfterMs = parseRateLimitHeaders(res.headers)?.retryAfterMs;
        throw new ProviderError(
          `AnthropicCompat(${this.name}) API error ${res.status}: ${text}`
            + reasoningRejectionHint(res.status, text, resolvedEffort.value),
          {
            statusCode: res.status,
            ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
            provider: this.name,
            operation: 'chat',
            phase: 'request',
          },
        );
      }

      const rateLimit = parseRateLimitHeaders(res.headers) ?? undefined;

      // Parse SSE stream
      const state = createAnthropicSSEState();

      const reader = res.body?.getReader();
      if (!reader) {
        throw new ProviderError(`AnthropicCompat(${this.name}) returned no response body.`, {
          statusCode: 502,
          provider: this.name,
          operation: 'chat',
          phase: 'response',
        });
      }

      await readAnthropicSSEStream(reader, state, onDelta, `AnthropicCompat(${this.name})`);

      const { text, toolCalls, reasoningBlocks } = assembleAnthropicContentBlocks(
        state.toolBlocks,
        state.responseText,
        this.name,
        undefined,
        state.thinkingBlocks,
      );

      return {
        content: text,
        toolCalls,
        ...(reasoningBlocks.length > 0 ? { reasoningBlocks } : {}),
        usage: { inputTokens: state.inputTokens, outputTokens: state.outputTokens, cacheReadTokens: state.cacheReadTokens, cacheWriteTokens: state.cacheWriteTokens, ...(state.cacheWriteLongTokens > 0 ? { cacheWriteLongTokens: state.cacheWriteLongTokens } : {}) },
        stopReason: state.stopReason,
        ...withProviderStopReason(state.rawStopReason),
        ...(rateLimit ? { rateLimit } : {}),
      };
    }, { ...this.retryConfig, ...(signal ? { signal } : {}), ...(params.beforeAttempt ? { beforeAttempt: params.beforeAttempt } : {}), ...(params.maxRetries !== undefined ? { maxRetries: params.maxRetries } : {}), canRetry }, onRetry), { provider: this.name, model: resolvedModel })).result;
  }

  async describeRuntime(deps: ProviderRuntimeMetadataDeps): Promise<ProviderRuntimeMetadata> {
    const { buildStandardProviderAuthRoutes, summarizeProviderAuth } = await import('./runtime-metadata.js');
    const authRoutes = await buildStandardProviderAuthRoutes({
      providerId: this.name,
      apiKeyEnvVars: this.authEnvVars,
      secretKeys: this.authEnvVars,
      serviceNames: this.serviceNames,
      ...(this.subscriptionProviderId ? { subscriptionProviderId: this.subscriptionProviderId } : {}),
      allowAnonymous: this.allowAnonymous,
      anonymousConfigured: this.anonymousConfigured,
      anonymousDetail: this.anonymousDetail,
    }, deps);
    const auth = summarizeProviderAuth({
      configured: Boolean(this.apiKey) || this.anonymousConfigured,
      detail: this.apiKey
        ? `API key for ${this.name} is available`
        : this.allowAnonymous
          ? (this.anonymousDetail ?? `${this.name} can be used without a stored API key`)
          : `API key for ${this.name} is not configured`,
    }, authRoutes);
    return {
      setup: {
        ...(this.setupDescription ?? this.anonymousDetail ? { description: this.setupDescription ?? this.anonymousDetail } : {}),
        ...(safeEndpointOrigin(this.baseURL) ? { endpointOrigin: safeEndpointOrigin(this.baseURL)! } : {}),
      },
      auth: {
        mode: this.allowAnonymous && !this.apiKey ? 'anonymous' : 'api-key',
        configured: auth.configured,
        detail: auth.detail,
        ...(this.authEnvVars.length > 0 ? { envVars: this.authEnvVars } : {}),
        routes: authRoutes,
      },
      models: {
        ...(this.defaultModel ? { defaultModel: this.defaultModel } : {}),
        models: this.models,
        ...(this.aliases.length > 0 ? { aliases: this.aliases } : {}),
      },
      usage: {
        streaming: true,
        toolCalling: true,
        parallelTools: true,
        promptCaching: this.enablePromptCaching,
        notes: [
          this.enablePromptCaching
            ? 'Thinking controls and ephemeral prompt-cache breakpoints are enabled through the compat wrapper.'
            : 'Thinking controls are surfaced through the compat wrapper; prompt-cache breakpoints are not sent.',
        ],
      },
      policy: {
        local: false,
        streamProtocol: this.streamProtocol ?? 'anthropic-sse',
        // Per model, not per provider: current generations take
        // output_config.effort, Claude 4.5 and earlier take a thinking budget,
        // and the levels each accepts come from the resolved spec.
        reasoningMode: 'per-model-effort-or-thinking-budget',
      },
    };
  }
}
