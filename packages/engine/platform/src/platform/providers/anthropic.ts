import { revalidateProviderAttempt } from './attempt-guard.js';
import type {
  LLMProvider,
  ChatRequest,
  ChatResponse,
  ChatStopReason,
  ProviderBatchAdapter,
  ProviderBatchCreateInput,
  ProviderBatchCreateResult,
  ProviderBatchPollResult,
  ProviderBatchResult,
  ProviderModelSource,
  ProviderRuntimeMetadata,
  ProviderRuntimeMetadataDeps,
} from './interface.js';
import {
  fetchAnthropicModels,
  runLiveModelRefresh,
  type LiveModelDiscoveryResult,
  type ProviderModelRefreshOptions,
} from './live-model-discovery.js';
import { applyAnthropicReasoning, isAnthropicThinkingEnabled } from './anthropic-stream.js';
import { buildInlineReasoningEffortMarker, withInlineReasoningEffortMarker } from './inline-reasoning.js';
import { resolveEffortForRequest } from './reasoning-effort-families.js';
import { documentedMaxOutput } from './anthropic-output-caps.js';
import { reasoningRejectionHint } from './reasoning-rejection-hint.js';
import { getCacheCapability } from './cache-capability.js';
import { mapAnthropicStopReason } from './stop-reason-maps.js';
import { resolveCacheStrategy } from './cache-strategy.js';
import type { CacheContext, CacheHitTracker, CachePolicyReader } from './cache-strategy.js';
import { ProviderError } from '../types/errors.js';
import { withRetry } from '../utils/retry.js';
import { instrumentedLlmCall } from '../runtime/llm-observability.js';
import {
  toAnthropicTools,
  toAnthropicMessages,
  fromAnthropicContent,
  normalizeAnthropicModel,
} from './tool-formats.js';
import { createAnthropicSSEState, readAnthropicSSEStream, assembleAnthropicContentBlocks, oneHourCacheWriteTokens, withOneHourCacheWrites } from './anthropic-sse-assembler.js';
import { withProviderStopReason } from './provider-stop-reason.js';
import type { AnthropicContentBlock } from './tool-formats.js';
import { summarizeError, toProviderError } from '../utils/error-display.js';
import { instrumentedFetch } from '../utils/fetch-with-timeout.js';
import { checkDestination, DestinationRefusedError, pinnedFetch, type CheckedDestination } from '../runtime/network/destination.js';
import { encodeSafePathSegment } from '../utils/path-segment.js';
import { isRecord, toRecord } from '../utils/record-coerce.js';
import { parseRateLimitHeaders } from './rate-limit-headers.js';
import { trackDeliveredOutput } from './stream-delivery.js';
import { resolveProviderDefaultModel } from './provider-default-model.js';

const ANTHROPIC_API_BASE = 'https://api.anthropic.com/v1';

function isAnthropicApiUrl(url: string): boolean {
  try {
    return new URL(url).origin === new URL(ANTHROPIC_API_BASE).origin;
  } catch {
    return false;
  }
}
const ANTHROPIC_API_VERSION = '2023-06-01';
const MAX_BATCH_RESULTS_REDIRECT_HOPS = 5;
const BATCH_RESULTS_REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);
const MAX_BATCH_RESULTS_BYTES = 64 * 1024 * 1024;
const MAX_ANTHROPIC_JSON_RESPONSE_BYTES = 16 * 1024 * 1024;
const MAX_BATCH_ERROR_BYTES = 64 * 1024;
const ANTHROPIC_BATCH_CONTROL_TIMEOUT_MS = 30_000;
const ANTHROPIC_BATCH_RESULTS_TIMEOUT_MS = 120_000;

async function readBoundedResponseText(
  response: Response,
  maxBytes: number,
  mode: 'throw' | 'truncate',
  label: string,
): Promise<string> {
  if (mode === 'throw' && !response.headers.has('transfer-encoding')) {
    const contentLength = response.headers.get('content-length')?.trim();
    if (contentLength && /^\d+$/.test(contentLength) && Number(contentLength) > maxBytes) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`${label} exceeded the ${maxBytes}-byte limit.`);
    }
  }
  const reader = response.body?.getReader();
  if (!reader) {
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength > maxBytes) {
      if (mode === 'throw') throw new Error(`${label} exceeded the ${maxBytes}-byte limit.`);
      return new TextDecoder().decode(bytes.subarray(0, maxBytes));
    }
    return new TextDecoder().decode(bytes);
  }
  const decoder = new TextDecoder();
  let totalBytes = 0;
  let text = '';
  let completed = false;
  let cancelled = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        completed = true;
        break;
      }
      if (!value || value.byteLength === 0) continue;
      if (totalBytes + value.byteLength > maxBytes) {
        if (mode === 'throw') {
          cancelled = true;
          await reader.cancel(`${label} exceeded limit`).catch(() => undefined);
          throw new Error(`${label} exceeded the ${maxBytes}-byte limit.`);
        }
        const remaining = maxBytes - totalBytes;
        if (remaining > 0) {
          text += decoder.decode(value.subarray(0, remaining), { stream: true });
        }
        cancelled = true;
        await reader.cancel(`${label} truncated at limit`).catch(() => undefined);
        break;
      }
      totalBytes += value.byteLength;
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    return text;
  } finally {
    if (!completed && !cancelled) {
      await reader.cancel().catch(() => undefined);
    }
    reader.releaseLock();
  }
}

interface AnthropicResponseBody {
  content: AnthropicContentBlock[];
  stop_reason: string;
  usage: { input_tokens: number; output_tokens: number };
}


const NOOP_CACHE_HIT_TRACKER: Pick<CacheHitTracker, 'getHitRate' | 'recordTurn'> = {
  getHitRate: () => 0,
  recordTurn: () => {},
};

export { documentedMaxOutput } from './anthropic-output-caps.js';

export interface BuiltAnthropicRequest {
  readonly body: Record<string, unknown>;
  readonly resolvedModel: string;
  readonly strategy: { readonly breakpoints: readonly { readonly position: string; readonly ttl: string }[] };
  readonly breakpointsPlaced: number;
  readonly resolvedEffort: ReturnType<typeof applyAnthropicReasoning>;
}

/**
 * Pure request-body builder for Anthropic Messages API calls.
 * Places BP1 `cache_control` strictly on the static `systemPrompt` block (index 0)
 * and appends `dynamicSystemPrompt` (plus any inline mid-conversation thinking-effort
 * marker) as an uncached trailing system block so per-turn memory updates and
 * mid-conversation effort toggles never invalidate BP1.
 */
export function buildAnthropicChatRequestBody(
  providerName: string,
  params: Pick<
    ChatRequest,
    | 'messages'
    | 'tools'
    | 'toolChoice'
    | 'model'
    | 'maxTokens'
    | 'systemPrompt'
    | 'dynamicSystemPrompt'
    | 'reasoningEffort'
    | 'previousReasoningEffort'
    | 'reasoningEffortSpec'
    | 'noCacheWrite'
  >,
  options: {
    readonly clampMaxTokens: (model: string, requested: number) => number;
    readonly recentCacheHitRate?: number | undefined;
    readonly cachePolicy?: CachePolicyReader | undefined;
  },
): BuiltAnthropicRequest {
  const { messages, tools, model, maxTokens, systemPrompt, dynamicSystemPrompt, reasoningEffort } = params;
  const resolvedModel = normalizeAnthropicModel(model);
  const anthropicMessages = toAnthropicMessages(messages);
  const anthropicTools = (tools && tools.length > 0) ? toAnthropicTools(tools) : null;

  const effortMarker = buildInlineReasoningEffortMarker(
    reasoningEffort,
    params.previousReasoningEffort,
    messages.length >= 2,
  );
  const effectiveDynamicSystem = withInlineReasoningEffortMarker(dynamicSystemPrompt, effortMarker);

  const body: Record<string, unknown> = {
    model: resolvedModel,
    max_tokens: options.clampMaxTokens(resolvedModel, maxTokens ?? Number.POSITIVE_INFINITY),
    stream: true,
  };

  const systemBlocks: Array<Record<string, unknown>> = [];
  if (systemPrompt) {
    systemBlocks.push({ type: 'text', text: systemPrompt });
  }
  if (effectiveDynamicSystem) {
    systemBlocks.push({ type: 'text', text: effectiveDynamicSystem });
  }
  if (systemBlocks.length > 0) {
    body['system'] = systemBlocks;
  }

  if (anthropicTools && anthropicTools.length > 0) {
    body['tools'] = anthropicTools;
    if (params.toolChoice === 'none') body['tool_choice'] = { type: 'none' };
  }

  // Multi-breakpoint prompt caching (up to 4 breakpoints).
  // Size BP1 against the STATIC systemPrompt + tools prefix only.
  const cacheContext: CacheContext = {
    providerName: 'anthropic',
    systemPromptTokens: Math.ceil((systemPrompt?.length ?? 0) / 4),
    toolCount: tools?.length ?? 0,
    toolTokens: Math.ceil(JSON.stringify(tools ?? []).length / 4),
    conversationTurns: Math.floor(messages.length / 2),
    // Token estimates use length/4 as an approximation (actual tokenization varies by content).
    conversationTokens: Math.ceil(
      messages.reduce((sum, m) =>
        sum + (typeof m.content === 'string' ? m.content.length : JSON.stringify(m.content).length), 0) / 4,
    ),
    recentCacheHitRate: options.recentCacheHitRate || undefined,
  };

  const strategy = params.noCacheWrite
    ? { breakpoints: [] }
    : resolveCacheStrategy(cacheContext, options.cachePolicy);
  let breakpointsPlaced = 0;

  if (strategy.breakpoints.length > 0) {
    // BP1: Static system prompt + tools. A cache breakpoint covers everything
    // before it, and the request prefix is tools -> static system -> dynamic system
    // -> messages. Placing BP1 on systemBlocks[0] (the static block) covers tools
    // + static system while leaving trailing dynamicSystemPrompt uncached.
    const bp1 = strategy.breakpoints.find(b => b.position === 'system_and_tools');
    if (bp1) {
      const bp1Control = bp1.ttl !== '5m'
        ? { type: 'ephemeral', ttl: bp1.ttl }
        : { type: 'ephemeral' };
      const sysBlocks = systemPrompt ? body['system'] as Array<Record<string, unknown>> : undefined;
      if (sysBlocks?.length) {
        sysBlocks[0]!['cache_control'] = bp1Control;
        breakpointsPlaced++;
      } else if (anthropicTools && anthropicTools.length > 0) {
        toRecord(anthropicTools[anthropicTools.length - 1])['cache_control'] = bp1Control;
        breakpointsPlaced++;
      }
    }

    // BP2: Conversation history prefix, last assistant message before the final user message.
    // Anthropic forbids cache_control on thinking / redacted_thinking blocks; walk back to a cacheable block.
    const bp2 = strategy.breakpoints.find(b => b.position === 'conversation_prefix');
    let bp2MessageIdx = -1;
    if (bp2 && anthropicMessages.length >= 3) {
      for (let i = anthropicMessages.length - 2; i >= 0; i--) {
        const msg = anthropicMessages[i]!;
        if (msg.role === 'assistant') {
          let cacheable: typeof msg.content[number] | undefined;
          for (let j = msg.content.length - 1; j >= 0; j--) {
            const candidate = msg.content[j]!;
            if (candidate.type !== 'thinking' && candidate.type !== 'redacted_thinking') {
              cacheable = candidate;
              break;
            }
          }
          if (cacheable) {
            cacheable.cache_control = { type: 'ephemeral' };
            bp2MessageIdx = i;
            breakpointsPlaced++;
          }
          break;
        }
      }
    }

    // BP3: Largest tool result in conversation history.
    // Skip messages within 2 indices of BP2 to avoid wasting breakpoints on overlapping prefix regions.
    const bp3 = strategy.breakpoints.find(b => b.position === 'last_tool_result');
    if (bp3) {
      let largestIdx = -1;
      let largestBlockIdx = -1;
      let largestSize = 0;
      for (let i = 0; i < anthropicMessages.length - 1; i++) {
        if (bp2MessageIdx >= 0 && Math.abs(i - bp2MessageIdx) <= 2) continue;
        const msg = anthropicMessages[i]!;
        if (msg.role !== 'user') continue;
        if (msg.content.some((block) => block.cache_control != null)) continue;
        for (let j = 0; j < msg.content.length; j++) {
          const block = msg.content[j]!;
          if (block.type === 'tool_result' && block.content.length > largestSize) {
            largestSize = block.content.length;
            largestIdx = i;
            largestBlockIdx = j;
          }
        }
      }
      if (largestIdx >= 0 && largestBlockIdx >= 0 && largestSize > 500) {
        anthropicMessages[largestIdx]!.content[largestBlockIdx]!.cache_control = { type: 'ephemeral' };
        breakpointsPlaced++;
      }
    }
  }

  body['messages'] = anthropicMessages;

  // On budget-based Claude models, mutating top-level `thinking.budget_tokens`
  // mid-conversation invalidates the prompt cache; anchor top-level `thinking`
  // to the conversation baseline when caching is active and rely on the inline
  // effort marker in the uncached trailing system block. Effort-based models
  // (`output_config.effort`) keep the cached prefix stable on top-level changes.
  const requestedResolution = resolveEffortForRequest(reasoningEffort, {
    provider: providerName,
    modelId: resolvedModel,
    ...(params.reasoningEffortSpec ? { spec: params.reasoningEffortSpec } : {}),
  });
  const effectiveTopLevelEffort = (
    effortMarker !== null
    && strategy.breakpoints.length > 0
    && requestedResolution.spec.kind === 'budget_tokens'
  )
    ? effortMarker.baselineEffort
    : reasoningEffort;

  const resolvedEffort = applyAnthropicReasoning(
    body,
    {
      provider: providerName,
      model: resolvedModel,
      reasoningEffort: effectiveTopLevelEffort,
      ...(params.reasoningEffortSpec ? { reasoningEffortSpec: params.reasoningEffortSpec } : {}),
    },
    options.clampMaxTokens(resolvedModel, Infinity),
  );

  return { body, resolvedModel, strategy, breakpointsPlaced, resolvedEffort };
}

/**
 * AnthropicProvider, calls the Anthropic Messages API directly via fetch.
 * System message is a top-level field (not a message). Tool results are
 * `tool_result` content blocks inside `user` messages.
 * Supports SSE streaming when onDelta is provided.
 */
export class AnthropicProvider implements LLMProvider {
  readonly name = 'anthropic';
  readonly adapterKind = 'anthropic' as const;
  readonly credentialAuthority = 'resolver' as const;
  readonly modelSource: ProviderModelSource = { kind: 'live-discovery' };
  readonly batch: ProviderBatchAdapter;

  /**
   * Empty until the provider lists its models (the pinned model catalog's
   * rows are the list until then), then replaced by `refreshModels()` with the live
   * /v1/models result. See `modelSource`.
   */
  private _models: string[] = [];
  get models(): string[] {
    return this._models;
  }

  /**
   * Per-model max output tokens as the PROVIDER reports them, rebuilt by
   * `refreshModels()` from the listing GET /v1/models returned, whether that
   * listing is live, cached on disk or lent by a host registry.
   *
   * Empty until a listing with limits is read, which is why the documented
   * rows still have to be correct, but once populated it is authoritative, so
   * a model released after this build shipped is capped at its real limit
   * rather than by a row.
   */
  private _liveMaxOutput = new Map<string, number>();

  private readonly apiKey: string;
  private readonly cacheHitTracker: Pick<CacheHitTracker, 'getHitRate' | 'recordTurn'>;
  private readonly modelsCachePath: string | undefined;
  /**
   * Where `cache.enabled` and `cache.stableTtl` are read from, per request.
   *
   * Read at request time rather than captured at construction, for the reason
   * `cache.monitorHitRate` and `cache.hitRateWarningThreshold` are: a config
   * change applies to the next turn, not the next restart. Absent when an
   * embedder constructs this provider with nothing but a key, which leaves the
   * shipped defaults in force.
   */
  private readonly cachePolicy: CachePolicyReader | undefined;

  constructor(
    apiKey: string,
    cacheHitTracker: Pick<CacheHitTracker, 'getHitRate' | 'recordTurn'> = NOOP_CACHE_HIT_TRACKER,
    modelsCachePath?: string,
    cachePolicy?: CachePolicyReader,
  ) {
    this.apiKey = apiKey;
    this.cacheHitTracker = cacheHitTracker;
    this.modelsCachePath = modelsCachePath;
    this.cachePolicy = cachePolicy;
    this.batch = {
      kind: 'provider-batch',
      endpoints: ['/v1/messages/batches'],
      createChatBatch: (input) => this.createChatBatch(input),
      retrieveBatch: (providerBatchId) => this.retrieveBatch(providerBatchId),
      cancelBatch: (providerBatchId) => this.cancelBatch(providerBatchId),
      getResults: (providerBatchId) => this.getBatchResults(providerBatchId),
    };
  }

  async chat(params: ChatRequest): Promise<ChatResponse> {
    const { signal, onRetry } = params;
    const { onDelta, canRetry } = trackDeliveredOutput(params.onDelta);

    return (await instrumentedLlmCall(() => withRetry(async () => {
      const { body, resolvedModel, strategy, breakpointsPlaced, resolvedEffort } = buildAnthropicChatRequestBody(
        this.name,
        params,
        {
          clampMaxTokens: (m, requested) => this.clampMaxTokens(m, requested),
          recentCacheHitRate: this.cacheHitTracker.getHitRate() || undefined,
          cachePolicy: this.cachePolicy,
        },
      );

      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        'anthropic-version': ANTHROPIC_API_VERSION,
        'x-api-key': this.apiKey,
      };
      // Build beta headers: thinking and/or extended TTL prompt caching.
      const betaFeatures: string[] = [];
      if (isAnthropicThinkingEnabled(body['thinking'])) {
        betaFeatures.push('interleaved-thinking-2025-05-14');
      }
      // Extended TTL (e.g. '1h') requires the prompt-caching beta header.
      const hasExtendedTtl = strategy.breakpoints.some(bp => bp.ttl !== '5m');
      if (hasExtendedTtl) {
        betaFeatures.push('prompt-caching-2025-04-14');
      }
      if (betaFeatures.length > 0) {
        headers['anthropic-beta'] = betaFeatures.join(',');
      }

      if (params.beforeAttempt) await revalidateProviderAttempt(params.beforeAttempt);
      let res: Response;
      try {
        res = await instrumentedFetch(`${ANTHROPIC_API_BASE}/messages`, {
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
        const text = await readBoundedResponseText(res, MAX_BATCH_ERROR_BYTES, 'truncate', 'Anthropic error response').catch(() => 'unknown error');
        const effortHint = reasoningRejectionHint(res.status, text, resolvedEffort.value);
        const retryAfterMs = parseRateLimitHeaders(res.headers)?.retryAfterMs;
        throw new ProviderError(`${formatAnthropicErrorText(res.status, text)}${effortHint}`, {
          statusCode: res.status,
          provider: this.name,
          operation: 'chat',
          phase: 'request',
          ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
        });
      }

      // Rate-limit snapshot from THIS response's headers (populated on success,
      // not just 429) so the runtime can warn before a limit is hit.
      const rateLimit = parseRateLimitHeaders(res.headers) ?? undefined;

      // Parse SSE stream
      const state = createAnthropicSSEState();

      const reader = res.body?.getReader();
      if (!reader) {
        throw new ProviderError('Anthropic chat returned no response body.', {
          statusCode: 502,
          provider: this.name,
          operation: 'chat',
          phase: 'response',
        });
      }

      await readAnthropicSSEStream(reader, state, onDelta, 'Anthropic');

      const { text, toolCalls, reasoningBlocks } = assembleAnthropicContentBlocks(
        state.toolBlocks,
        state.responseText,
        this.name,
        undefined,
        state.thinkingBlocks,
      );

      // Record cache metrics for strategy adaptation.
      this.cacheHitTracker.recordTurn({ inputTokens: state.inputTokens, cacheReadTokens: state.cacheReadTokens, cacheWriteTokens: state.cacheWriteTokens });

      const cap = getCacheCapability('anthropic');
      // Exclude write tokens from the denominator: writes are a one-time cost and inflate the
      // apparent miss rate on the first request. Read rate = reads / (billed input + reads).
      const hitRateDenom = state.inputTokens + state.cacheReadTokens;
      const hitRate = hitRateDenom > 0 ? state.cacheReadTokens / hitRateDenom : undefined;

      return {
        content: text,
        toolCalls,
        ...(reasoningBlocks.length > 0 ? { reasoningBlocks } : {}),
        usage: { inputTokens: state.inputTokens, outputTokens: state.outputTokens, cacheReadTokens: state.cacheReadTokens, cacheWriteTokens: state.cacheWriteTokens, ...(state.cacheWriteLongTokens > 0 ? { cacheWriteLongTokens: state.cacheWriteLongTokens } : {}) },
        stopReason: state.stopReason,
        ...withProviderStopReason(state.rawStopReason),
        cacheMetrics: {
          strategy: cap.type === 'explicit' ? `explicit-${cap.maxBreakpoints}bp` : cap.type,
          breakpointsPlaced,
          hitRate,
        },
        ...(rateLimit ? { rateLimit } : {}),
      };
    }, { ...(signal ? { signal } : {}), ...(params.beforeAttempt ? { beforeAttempt: params.beforeAttempt } : {}), ...(params.maxRetries !== undefined ? { maxRetries: params.maxRetries } : {}), canRetry }, onRetry), { provider: 'anthropic', model: params.model })).result;
  }

  async describeRuntime(deps: ProviderRuntimeMetadataDeps): Promise<ProviderRuntimeMetadata> {
    const { buildStandardProviderAuthRoutes, summarizeProviderAuth } = await import('./runtime-metadata.js');
    const authRoutes = await buildStandardProviderAuthRoutes({
      providerId: 'anthropic',
      apiKeyEnvVars: ['ANTHROPIC_API_KEY', 'CLAUDE_API_KEY'],
      serviceNames: ['anthropic'],
    }, deps);
    const auth = summarizeProviderAuth({
      configured: this.isConfigured(),
      detail: this.isConfigured() ? 'Anthropic API key available' : 'Anthropic API key is not configured',
    }, authRoutes);
    const defaultModel = resolveProviderDefaultModel(this.name, { availableModels: this.models });
    return {
      auth: {
        mode: 'api-key',
        configured: auth.configured,
        detail: auth.detail,
        envVars: ['ANTHROPIC_API_KEY', 'CLAUDE_API_KEY'],
        routes: authRoutes,
      },
      models: {
        ...(defaultModel ? { defaultModel } : {}),
        models: this.models,
      },
      usage: {
        streaming: true,
        toolCalling: true,
        parallelTools: true,
        promptCaching: true,
        batch: {
          supported: true,
          discount: 'Provider-side Message Batches pricing is discounted versus live API pricing where Anthropic offers the discount.',
          completionWindow: '24h',
          endpoints: ['/v1/messages/batches'],
          maxRequestsPerProviderBatch: 100_000,
          maxInputBytes: 256 * 1024 * 1024,
          notes: ['Batch requests are asynchronous and non-streaming. Results are correlated by custom_id.'],
        },
        notes: ['Anthropic prompt caching and thinking budgets are handled natively.'],
      },
      policy: {
        local: false,
        streamProtocol: 'anthropic-sse',
        // Per model, not per provider: current generations take
        // output_config.effort, Claude 4.5 and earlier take a thinking budget,
        // and the levels each accepts come from the resolved spec.
        reasoningMode: 'per-model-effort-or-thinking-budget',
        cacheStrategy: 'anthropic-prompt-cache',
      },
    };
  }

  isConfigured(): boolean {
    return this.apiKey.trim().length > 0;
  }

  /**
   * Re-check Anthropic's live model list. Called at boot (background,
   * respects the on-disk TTL cache) and on-demand for a picker-open
   * re-check or an explicit user refresh (`force: true`, bypasses the TTL
   * cache). Always resolves, falls back to the on-disk cache, then to the
   * pinned model catalog, and reports the honest reason when live discovery
   * fails rather than silently keeping stale data with no explanation.
   */
  async refreshModels(force = false, options: ProviderModelRefreshOptions = {}): Promise<LiveModelDiscoveryResult> {
    const result = await runLiveModelRefresh({
      providerName: this.name,
      address: 'https://api.anthropic.com',
      recordTo: options.recordTo,
      borrowFrom: options.borrowFrom,
      cachePath: this.modelsCachePath,
      isConfigured: this.isConfigured(),
      // The same /v1/models call that lists the ids also reports each model's
      // token limits; they travel with the listing (and its cache file), so a
      // cached or lent listing gives the same caps as a live one.
      fetchLive: async () => {
        const models = await fetchAnthropicModels(this.apiKey);
        const maxOutputTokens: Record<string, number> = {};
        for (const model of models) {
          if (model.maxOutputTokens !== undefined) maxOutputTokens[model.id] = model.maxOutputTokens;
        }
        return { models: models.map((model) => model.id), maxOutputTokens };
      },
      force,
    });
    this._models = [...result.models];
    // A listing that carries no limits (the pinned catalog, or a cache file an older release wrote)
    // leaves the caps already known in place.
    if (result.maxOutputTokens) this._liveMaxOutput = new Map(Object.entries(result.maxOutputTokens));
    return result;
  }

  /**
   * Clamp a requested max_tokens to what this model actually allows.
   *
   * Live endpoint limit first, then the repository output limit, then the
   * documented table, then the smallest documented cap. The caller's request
   * already carries the catalog's output limit, which the min keeps.
   */
  private clampMaxTokens(model: string, requested: number): number {
    return Math.min(requested, this._liveMaxOutput.get(model) ?? documentedMaxOutput(model));
  }

  private async createChatBatch(input: ProviderBatchCreateInput): Promise<ProviderBatchCreateResult> {
    const res = await instrumentedFetch(`${ANTHROPIC_API_BASE}/messages/batches`, {
      method: 'POST',
      headers: this.batchHeaders(),
      body: JSON.stringify({
        requests: input.requests.map((request) => ({
          custom_id: request.customId,
          params: this.toAnthropicBatchMessageParams(request.params),
        })),
      }),
      redirect: 'manual',
      signal: AbortSignal.timeout(ANTHROPIC_BATCH_CONTROL_TIMEOUT_MS),
    });
    const body = await this.readJsonResponse(res, 'create batch');
    return {
      providerBatchId: String(body['id'] ?? ''),
      status: this.mapAnthropicBatchStatus(body),
      raw: body,
    };
  }

  private async retrieveBatch(providerBatchId: string): Promise<ProviderBatchPollResult> {
    const res = await instrumentedFetch(`${ANTHROPIC_API_BASE}/messages/batches/${encodeSafePathSegment(providerBatchId, 'Anthropic batch id')}`, {
      method: 'GET',
      headers: this.batchHeaders(),
      redirect: 'manual',
      signal: AbortSignal.timeout(ANTHROPIC_BATCH_CONTROL_TIMEOUT_MS),
    });
    const body = await this.readJsonResponse(res, 'retrieve batch');
    return {
      providerBatchId: String(body['id'] ?? providerBatchId),
      status: this.mapAnthropicBatchStatus(body),
      resultAvailable: typeof body['results_url'] === 'string' && body['results_url'].length > 0,
      raw: body,
    };
  }

  private async cancelBatch(providerBatchId: string): Promise<ProviderBatchPollResult> {
    const res = await instrumentedFetch(`${ANTHROPIC_API_BASE}/messages/batches/${encodeSafePathSegment(providerBatchId, 'Anthropic batch id')}/cancel`, {
      method: 'POST',
      headers: this.batchHeaders(),
      redirect: 'manual',
      signal: AbortSignal.timeout(ANTHROPIC_BATCH_CONTROL_TIMEOUT_MS),
    });
    const body = await this.readJsonResponse(res, 'cancel batch');
    return {
      providerBatchId: String(body['id'] ?? providerBatchId),
      status: this.mapAnthropicBatchStatus(body),
      resultAvailable: typeof body['results_url'] === 'string' && body['results_url'].length > 0,
      raw: body,
    };
  }

  private async getBatchResults(providerBatchId: string): Promise<readonly ProviderBatchResult[]> {
    const retrieveRes = await instrumentedFetch(`${ANTHROPIC_API_BASE}/messages/batches/${encodeSafePathSegment(providerBatchId, 'Anthropic batch id')}`, {
      method: 'GET',
      headers: this.batchHeaders(),
      redirect: 'manual',
      signal: AbortSignal.timeout(ANTHROPIC_BATCH_CONTROL_TIMEOUT_MS),
    });
    const batch = await this.readJsonResponse(retrieveRes, 'retrieve batch results');
    const resultsUrl = typeof batch['results_url'] === 'string' ? batch['results_url'] : '';
    if (!resultsUrl) return [];
    // The results request carries the API key: only ever send it to the API's own origin.
    if (!isAnthropicApiUrl(resultsUrl)) {
      throw new ProviderError('Anthropic batch results_url points outside the Anthropic API; it was not fetched and the API key was not sent.', {
        statusCode: 502,
        guidance: 'Fetch the results again later; if the batch keeps naming another host, ask Anthropic support about the batch.',
        provider: this.name,
        operation: 'batch.results',
        phase: 'response',
      });
    }
    const resultsSignal = AbortSignal.timeout(ANTHROPIC_BATCH_RESULTS_TIMEOUT_MS);
    let currentUrl = resultsUrl;
    let sendApiKey = true;
    let checkedOffOrigin: CheckedDestination | undefined;
    let resultsRes: Response | undefined;
    for (let hop = 0; hop <= MAX_BATCH_RESULTS_REDIRECT_HOPS; hop += 1) {
      const headers: Record<string, string> = sendApiKey && isAnthropicApiUrl(currentUrl)
        ? this.batchHeaders({ accept: 'application/jsonl' })
        : { Accept: 'application/jsonl' };
      const res = checkedOffOrigin
        ? await pinnedFetch(checkedOffOrigin.url.href, {
          method: 'GET',
          headers,
          redirect: 'manual',
          signal: resultsSignal,
        }, checkedOffOrigin.addresses)
        : await instrumentedFetch(currentUrl, {
          method: 'GET',
          headers,
          redirect: 'manual',
          signal: resultsSignal,
        });
      if (!BATCH_RESULTS_REDIRECT_STATUSES.has(res.status)) {
        resultsRes = res;
        break;
      }
      const location = res.headers.get('location');
      if (!location) {
        resultsRes = res;
        break;
      }
      await res.body?.cancel().catch(() => undefined);
      if (hop === MAX_BATCH_RESULTS_REDIRECT_HOPS) {
        throw new ProviderError('Anthropic batch results_url exceeded the redirect limit.', {
          statusCode: 502,
          provider: this.name,
          operation: 'batch.results',
          phase: 'response',
        });
      }
      let nextParsed: URL;
      try {
        nextParsed = new URL(location, currentUrl);
      } catch {
        throw new ProviderError('Anthropic batch results_url returned an invalid redirect location.', {
          statusCode: 502,
          provider: this.name,
          operation: 'batch.results',
          phase: 'response',
        });
      }
      if (nextParsed.protocol !== 'https:') {
        throw new ProviderError(`Anthropic batch results_url refused non-HTTPS redirect (${nextParsed.protocol}).`, {
          statusCode: 502,
          provider: this.name,
          operation: 'batch.results',
          phase: 'response',
        });
      }
      if (!isAnthropicApiUrl(nextParsed.href)) {
        try {
          checkedOffOrigin = await checkDestination(nextParsed.href, 'artifact-fetch', { signal: resultsSignal });
        } catch (error: unknown) {
          const detail = error instanceof DestinationRefusedError ? error.message : summarizeError(error);
          throw new ProviderError(`Anthropic batch results_url refused redirect destination: ${detail}`, {
            statusCode: 502,
            provider: this.name,
            operation: 'batch.results',
            phase: 'response',
          });
        }
      } else {
        checkedOffOrigin = undefined;
      }
      sendApiKey = sendApiKey && isAnthropicApiUrl(nextParsed.href);
      currentUrl = nextParsed.href;
    }
    if (!resultsRes) {
      throw new ProviderError('Anthropic batch results_url did not yield a response.', {
        statusCode: 502,
        provider: this.name,
        operation: 'batch.results',
        phase: 'response',
      });
    }
    if (!resultsRes.ok) {
      const text = await readBoundedResponseText(resultsRes, MAX_BATCH_ERROR_BYTES, 'truncate', 'Anthropic batch error').catch(() => 'unknown error');
      throw new ProviderError(formatAnthropicErrorText(resultsRes.status, text), {
        statusCode: resultsRes.status,
        provider: this.name,
        operation: 'batch.results',
        phase: 'request',
      });
    }
    let text: string;
    try {
      text = await readBoundedResponseText(resultsRes, MAX_BATCH_RESULTS_BYTES, 'throw', 'Anthropic batch results');
    } catch (error: unknown) {
      throw new ProviderError(summarizeError(error), {
        statusCode: 502,
        provider: this.name,
        operation: 'batch.results',
        phase: 'response',
      });
    }
    const lines = text.split('\n').map((line) => line.trim()).filter(Boolean);
    const results: ProviderBatchResult[] = [];
    for (const line of lines) {
      try {
        results.push(this.parseAnthropicBatchResult(JSON.parse(line) as Record<string, unknown>));
      } catch (error: unknown) {
        results.push({
          customId: `unparseable:${crypto.randomUUID()}`,
          status: 'failed',
          error: { message: `Unable to parse Anthropic batch result line: ${summarizeError(error)}` },
          raw: line,
        });
      }
    }
    return results;
  }

  private batchHeaders(extra?: { accept?: string }): Record<string, string> {
    return {
      'Content-Type': 'application/json',
      'anthropic-version': ANTHROPIC_API_VERSION,
      'x-api-key': this.apiKey,
      ...(extra?.accept ? { Accept: extra.accept } : {}),
    };
  }

  private toAnthropicBatchMessageParams(params: Omit<ChatRequest, 'signal' | 'onDelta'>): Record<string, unknown> {
    const resolvedModel = normalizeAnthropicModel(params.model);
    const body: Record<string, unknown> = {
      model: resolvedModel,
      max_tokens: this.clampMaxTokens(resolvedModel, params.maxTokens ?? Number.POSITIVE_INFINITY),
      messages: toAnthropicMessages(params.messages),
    };
    const trimmedDynamic = params.dynamicSystemPrompt?.trim() || undefined;
    const systemBlocks: Array<Record<string, unknown>> = [];
    if (params.systemPrompt) systemBlocks.push({ type: 'text', text: params.systemPrompt });
    if (trimmedDynamic) systemBlocks.push({ type: 'text', text: trimmedDynamic });
    if (systemBlocks.length > 0) {
      body['system'] = systemBlocks;
    }
    if (params.tools && params.tools.length > 0) {
      body['tools'] = toAnthropicTools(params.tools);
    }
    applyAnthropicReasoning(
      body,
      { provider: this.name, model: resolvedModel, reasoningEffort: params.reasoningEffort, ...(params.reasoningEffortSpec ? { reasoningEffortSpec: params.reasoningEffortSpec } : {}) },
      this.clampMaxTokens(resolvedModel, Infinity),
    );
    return body;
  }

  private mapAnthropicBatchStatus(body: Record<string, unknown>): ProviderBatchPollResult['status'] {
    const status = typeof body['processing_status'] === 'string' ? body['processing_status'] : '';
    if (status === 'ended') return 'completed';
    // Still running: requests that finished before the cancel are collected once it ends,
    // so a consumer that stops polling at a terminal status must not see one yet.
    if (status === 'canceling') return 'running';
    if (status === 'in_progress') return 'running';
    const archivedAt = body['archived_at'];
    if (archivedAt != null) return 'cancelled';
    return 'submitted';
  }

  private async readJsonResponse(res: Response, operation: string): Promise<Record<string, unknown>> {
    if (!res.ok) {
      const text = await readBoundedResponseText(res, MAX_BATCH_ERROR_BYTES, 'truncate', `Anthropic batch ${operation} error`).catch(() => 'unknown error');
      throw new ProviderError(formatAnthropicErrorText(res.status, text), {
        statusCode: res.status,
        provider: this.name,
        operation: `batch.${operation}`,
        phase: 'request',
      });
    }
    let text: string;
    try {
      text = await readBoundedResponseText(res, MAX_ANTHROPIC_JSON_RESPONSE_BYTES, 'throw', `Anthropic batch ${operation} response`);
    } catch (err) {
      throw new ProviderError(
        err instanceof Error ? err.message : `Anthropic batch ${operation} response exceeded size limit.`,
        {
          statusCode: 502,
          provider: this.name,
          operation: `batch.${operation}`,
          phase: 'response',
        },
      );
    }
    try {
      return JSON.parse(text) as Record<string, unknown>;
    } catch {
      throw new ProviderError(`Anthropic batch ${operation} returned invalid JSON.`, {
        statusCode: 502,
        provider: this.name,
        operation: `batch.${operation}`,
        phase: 'response',
      });
    }
  }

  private parseAnthropicBatchResult(parsed: Record<string, unknown>): ProviderBatchResult {
    const customId = typeof parsed['custom_id'] === 'string' ? parsed['custom_id'] : `unknown:${crypto.randomUUID()}`;
    const result = toRecord(parsed['result']);
    const type = typeof result['type'] === 'string' ? result['type'] : '';
    if (type === 'succeeded') {
      const message = toRecord(result['message']);
      return {
        customId,
        status: 'succeeded',
        response: this.anthropicBatchMessageToChatResponse(message),
        raw: parsed,
      };
    }
    const status = type === 'canceled' ? 'cancelled' : type === 'expired' ? 'expired' : 'failed';
    // A canceled or expired request carries no `error` object at all.
    const error: Record<string, unknown> = isRecord(result['error']) ? result['error'] : {};
    return {
      customId,
      status,
      error: {
        message: typeof error['message'] === 'string' ? error['message'] : `Anthropic batch request ${type || 'failed'}`,
        ...(typeof error['type'] === 'string' ? { code: error['type'] } : {}),
        raw: result,
      },
      raw: parsed,
    };
  }

  private anthropicBatchMessageToChatResponse(message: Record<string, unknown>): ChatResponse {
    const content = Array.isArray(message['content'])
      ? message['content'] as AnthropicContentBlock[]
      : [];
    const { text, toolCalls } = fromAnthropicContent(content);
    const usage = toRecord(message['usage']);
    const rawStopReason = typeof message['stop_reason'] === 'string' ? message['stop_reason'] : undefined;
    return {
      content: text,
      toolCalls,
      usage: {
        inputTokens: typeof usage['input_tokens'] === 'number' ? usage['input_tokens'] : 0,
        outputTokens: typeof usage['output_tokens'] === 'number' ? usage['output_tokens'] : 0,
        ...(typeof usage['cache_read_input_tokens'] === 'number' ? { cacheReadTokens: usage['cache_read_input_tokens'] } : {}),
        ...(typeof usage['cache_creation_input_tokens'] === 'number' ? { cacheWriteTokens: usage['cache_creation_input_tokens'] } : {}),
        ...withOneHourCacheWrites(oneHourCacheWriteTokens(usage)),
      },
      stopReason: rawStopReason ? mapAnthropicStopReason(rawStopReason) : (text ? 'completed' : 'unknown'),
      ...(rawStopReason ? { providerStopReason: rawStopReason } : {}),
    };
  }
}

function formatAnthropicErrorText(status: number, text: string): string {
  try {
    const parsed = JSON.parse(text) as { error?: unknown; type?: unknown; request_id?: unknown };
    const details = (() => {
      if (parsed.error && typeof parsed.error === 'object') return JSON.stringify(parsed.error);
      if (typeof parsed.error === 'string') return parsed.error;
      return JSON.stringify(parsed);
    })();
    const requestId = typeof parsed.request_id === 'string' ? ` (request_id=${parsed.request_id})` : '';
    return `Anthropic API error ${status}: ${details}${requestId}`;
  } catch {
    return `Anthropic API error ${status}: ${text}`;
  }
}
