import type { DecisionRoutingContext } from './decision-router-context.js';
import type { DecisionModelPolicyState } from '@goodvibes/engine/errors';
import type { DecisionRouterRouteInfo } from './decision-router.js';
import type { ToolDefinition, ToolCall } from '../types/tools.js';
import type { ReasoningBlock } from './reasoning-blocks.js';
import type { ProviderCapability } from './capabilities.js';
import type { ProviderAdapterKind } from './adapter-kind.js';
import type { SecretsManager } from '../config/secrets.js';
import type { ServiceRegistry } from '../config/service-registry.js';
import type { SubscriptionManager } from '../config/subscriptions.js';
import { REASONING_EFFORT_BUDGET_TOKENS, type ReasoningEffortSpec } from './reasoning-effort.js';

/**
 * Shared budget token map for the four legacy reasoning effort levels.
 * Values come from the full ladder in `reasoning-effort.ts` so the two tables
 * cannot drift; prefer `budgetTokensForLevel` for new code, which respects the
 * per-model minimum and maximum the catalog publishes.
 */
export const REASONING_BUDGET_MAP: Record<string, number> = {
  instant: REASONING_EFFORT_BUDGET_TOKENS['instant']!,
  low: REASONING_EFFORT_BUDGET_TOKENS['low']!,
  medium: REASONING_EFFORT_BUDGET_TOKENS['medium']!,
  high: REASONING_EFFORT_BUDGET_TOKENS['high']!,
};

/** Runtime metadata emitted by providers for diagnostics and policy surfaces. */
export type ProviderDeclaredAuthRoute =
  | 'api-key'
  | 'secret-ref'
  | 'service-oauth'
  | 'subscription-oauth'
  | 'anonymous'
  | 'none';

export interface ProviderAuthRouteDescriptor {
  readonly route: ProviderDeclaredAuthRoute;
  readonly label: string;
  readonly configured: boolean;
  readonly usable?: boolean | undefined;
  readonly freshness?: 'healthy' | 'expiring' | 'expired' | 'pending' | 'unconfigured' | undefined;
  readonly detail?: string | undefined;
  readonly envVars?: readonly string[] | undefined;
  readonly secretKeys?: readonly string[] | undefined;
  readonly serviceNames?: readonly string[] | undefined;
  readonly providerId?: string | undefined;
  readonly repairHints?: readonly string[] | undefined;
}

export interface ProviderUsageCostMetadata {
  readonly source: 'catalog' | 'provider' | 'none';
  readonly currency?: string | undefined;
  readonly inputPerMillionTokens?: number | undefined;
  readonly outputPerMillionTokens?: number | undefined;
  readonly detail?: string | undefined;
}

export interface ProviderRuntimeMetadata {
  /** Declared instance setup evidence for presentation. Never routing or payment authority. */
  readonly setup?: {
    /** Provider/operator declaration of hosting and access; no credentials. */
    readonly description?: string | undefined;
    /** HTTP(S) origin only, without userinfo, path, query or fragment. */
    readonly endpointOrigin?: string | undefined;
  };
  readonly auth?: {
    readonly mode: 'api-key' | 'oauth' | 'anonymous' | 'none';
    readonly configured: boolean;
    readonly detail?: string | undefined;
    readonly envVars?: readonly string[] | undefined;
    readonly routes?: readonly ProviderAuthRouteDescriptor[] | undefined;
  };
  readonly models?: {
    readonly defaultModel?: string | undefined;
    readonly models: readonly string[];
    readonly embeddingModel?: string | undefined;
    readonly embeddingDimensions?: number | undefined;
    readonly aliases?: readonly string[] | undefined;
    readonly suppressedModelRegistryKeys?: readonly string[] | undefined;
  };
  readonly usage?: {
    readonly streaming: boolean;
    readonly toolCalling: boolean;
    readonly parallelTools: boolean;
    readonly promptCaching?: boolean | undefined;
    readonly batch?: ProviderBatchRuntimeMetadata | undefined;
    readonly cost?: ProviderUsageCostMetadata | undefined;
    readonly notes?: readonly string[] | undefined;
  };
  readonly policy?: {
    readonly local?: boolean | undefined;
    readonly dataRetention?: string | undefined;
    readonly streamProtocol?: string | undefined;
    readonly reasoningMode?: string | undefined;
    /**
     * Reasoning levels this provider's representative model resolved to, for
     * diagnostics only. Which levels apply is per model, not per provider, so
     * the request path resolves them again per request; a provider that sends
     * no reasoning field at all omits this. Never read it to decide what to
     * send, see `resolveEffortForModel`.
     */
    readonly supportedReasoningEfforts?: readonly string[] | undefined;
    readonly cacheStrategy?: string | undefined;
    readonly notes?: readonly string[] | undefined;
  };
  readonly notes?: readonly string[] | undefined;
}

export interface ProviderRuntimeMetadataDeps {
  readonly secretsManager: Pick<SecretsManager, 'listDetailed' | 'get'> & {
    /** The read that throws on a store this process cannot read; absent on a fake (the store is then taken as read). */
    readonly getStored?: ((key: string) => Promise<unknown>) | undefined;
    /** One answer per listing: the words for a secret store this computer could not read, or null (snapshotRuntimeMetadataDeps). */
    readonly storeUnreadable?: (() => Promise<string | null>) | undefined;
  };
  readonly serviceRegistry: Pick<ServiceRegistry, 'getAll' | 'inspect'>;
  readonly subscriptionManager: Pick<SubscriptionManager, 'get' | 'getPending'>;
}

/** Shared embedding request shape used by providers and provider-backed adapters. */
export interface ProviderEmbeddingRequest {
  readonly text: string;
  readonly dimensions: number;
  readonly usage: 'record' | 'query' | 'doctor';
  readonly model?: string | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly metadata?: Record<string, unknown> | undefined;
}

/** Shared embedding response shape used by providers and provider-backed adapters. */
export interface ProviderEmbeddingResult {
  readonly vector: Float32Array | readonly number[];
  readonly dimensions: number;
  readonly modelId?: string | undefined;
  readonly metadata?: Record<string, unknown> | undefined;
}

export interface ProviderBatchRuntimeMetadata {
  readonly supported: boolean;
  readonly discount?: string | undefined;
  readonly completionWindow?: string | undefined;
  readonly endpoints?: readonly string[] | undefined;
  readonly maxRequestsPerProviderBatch?: number | undefined;
  readonly maxInputBytes?: number | undefined;
  readonly notes?: readonly string[] | undefined;
}

export type ProviderBatchStatus =
  | 'queued'
  | 'submitted'
  | 'running'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'expired';

export interface ProviderBatchChatRequest {
  readonly customId: string;
  readonly params: Omit<ChatRequest, 'signal' | 'onDelta' | 'onRetry' | 'beforeAttempt'>;
}

export interface ProviderBatchCreateInput {
  readonly requests: readonly ProviderBatchChatRequest[];
  readonly metadata?: Record<string, string> | undefined;
  readonly completionWindow?: '24h' | undefined;
}

export interface ProviderBatchCreateResult {
  readonly providerBatchId: string;
  readonly status: ProviderBatchStatus;
  readonly raw?: unknown | undefined;
}

export interface ProviderBatchPollResult extends ProviderBatchCreateResult {
  readonly resultAvailable: boolean;
}

export interface ProviderBatchResult {
  readonly customId: string;
  readonly status: 'succeeded' | 'failed' | 'cancelled' | 'expired';
  readonly response?: ChatResponse | undefined;
  readonly error?: {
    readonly message: string;
    readonly code?: string | undefined;
    readonly raw?: unknown | undefined;
  };
  readonly raw?: unknown | undefined;
}

export interface ProviderBatchAdapter {
  readonly kind: 'provider-batch';
  readonly endpoints: readonly string[];
  createChatBatch(input: ProviderBatchCreateInput): Promise<ProviderBatchCreateResult>;
  retrieveBatch(providerBatchId: string): Promise<ProviderBatchPollResult>;
  cancelBatch?(providerBatchId: string): Promise<ProviderBatchPollResult>;
  getResults(providerBatchId: string): Promise<readonly ProviderBatchResult[]>;
}

/**
 * Declares where a provider's model list comes from, so a caller can tell a
 * live-refreshed list from a hand-maintained, dated one and both from one the
 * shared catalog supplies. `ProviderRegistry.register()` takes only a provider
 * that declares one ({@link RegistrableProvider}):
 *
 * - `live-discovery` , the provider fetches its own model list from a live
 *   API (its `models` array may start empty and populate asynchronously;
 *   see `live-model-discovery.ts` for the shared fetch/cache/diff helpers).
 * - `dated-static`   , the provider's `models` array is its own definition,
 *   not a maker's catalog: a virtual provider's single model (the Decision
 *   Router's `auto`). No maker's model list is ever written down in source.
 * - `catalog-backed` , the provider's own `models` array is intentionally
 *   secondary; its real selectable models come from the shared, independently
 *   refreshed model catalog (e.g. the synthetic failover provider).
 */
export type ProviderModelSource =
  | { readonly kind: 'live-discovery' }
  | { readonly kind: 'dated-static'; readonly asOf: string }
  | { readonly kind: 'catalog-backed' };

/** Contract all LLM providers must implement. */
export interface LLMProvider {
  readonly name: string;
  /**
   * Which adapter this provider runs on (adapter-kind.ts). ProviderRegistry
   * records it at registration so a lookup by provider id reads it. Omitted
   * by providers that pick a wire per model.
   */
  readonly adapterKind?: ProviderAdapterKind | undefined;
  readonly models: string[];
  readonly batch?: ProviderBatchAdapter | undefined;
  /**
   * Optional self-declared capability overrides for this provider instance.
   * When present, these take precedence over the built-in `PROVIDER_DEFAULTS`
   * table in `capabilities.ts` but are overridden by the per-model tables (`MODEL_REASONING_FALLBACKS`,
   * live facts and `MODEL_QUIRKS`) in `capabilities.ts`.
   *
   * @remarks Useful for custom / dynamically-discovered providers that know
   * their own capabilities and want to participate in explainable routing.
   */
  readonly capabilities?: Partial<ProviderCapability> | undefined;
  /**
   * Where this provider's model list comes from. Required by the type
   * `ProviderRegistry.register()` accepts ({@link RegistrableProvider});
   * optional here for a plugin provider registered through
   * `registerRuntimeProvider`, whose explicit `models` list is its source.
   */
  readonly modelSource?: ProviderModelSource | undefined;
  /**
   * How this provider's credentials are obtained, the registration-time
   * contract behind the one request-time credential resolver (env -> secrets
   * store -> subscription accounts):
   *   - 'resolver'    , API key flows from the shared resolver chain; a key
   *                      written to the secrets store re-registers the
   *                      provider live (no restart anywhere).
   *   - 'anonymous'   , local/keyless endpoints (ollama, lm-studio, ...).
   *   - 'subscription', OAuth subscription tokens resolved per request.
   *   - 'oauth'       , service-OAuth flows outside the subscription store.
   * The registry REFUSES a provider that declares none, on every way in: an
   * auth path the resolver cannot see would let status say green while chat 401s.
   */
  readonly credentialAuthority?: 'resolver' | 'anonymous' | 'subscription' | 'oauth' | undefined;
  chat(params: ChatRequest): Promise<ChatResponse>;
  /**
   * Optional pre-flight route resolution for virtual providers (e.g. DecisionRouterProvider
   * or programmable virtual models registered via `registerVirtualModel`). Runs before normal
   * context preflight so the concrete target model's context limits and pricing apply.
   */
  prepareRoute?(input: import('./decision-router.js').DecisionRouterPrepareInput): Promise<import('./decision-router.js').PreparedDecisionRoute | undefined>;
  embed?(request: ProviderEmbeddingRequest): Promise<ProviderEmbeddingResult>;
  describeRuntime?(deps: ProviderRuntimeMetadataDeps): ProviderRuntimeMetadata | Promise<ProviderRuntimeMetadata>;
  /**
   * Returns true if this provider has a valid API key or other credentials
   * configured. When false, any chat() call will fail with an auth error.
   *
   * Optional, providers that don't implement this are assumed configured.
   */
  isConfigured?(): boolean;
  /**
   * The provider's registration-time auth state, exposed synchronously so
   * keyless-readiness derivations (onboarding copy, default-model pairing
   * checks, see keyless-default.ts) read the SAME state that decides
   * {@link isConfigured} instead of restating it. Optional, providers that
   * don't implement it are treated per {@link isConfigured} alone.
   */
  describeAuthState?(): ProviderAuthState;
  /**
   * Release what this provider holds outside the process (Gemini's server-side
   * cache resources). The registry calls it when it replaces the provider and
   * at shutdown; optional, most providers hold nothing.
   */
  dispose?(): Promise<void>;
}

/** A provider `ProviderRegistry.register()` accepts: one that says where its model list comes from. */
export type RegistrableProvider = LLMProvider & { readonly modelSource: ProviderModelSource };

/**
 * A provider's registration-time auth state, the single source keyless-UX
 * derivations read (see keyless-default.ts). `anonymousReady` means the
 * provider genuinely works RIGHT NOW without a stored credential; a "no API
 * key needed" promise may only ever be generated from that field.
 */
export interface ProviderAuthState {
  /** An explicit credential (API key / auth token) is present. */
  readonly configured: boolean;
  /** The provider may in principle operate without a stored credential. */
  readonly allowAnonymous: boolean;
  /** The provider genuinely works right now without a stored credential. */
  readonly anonymousReady: boolean;
  /** Env vars the provider accepts a key from (for honest ask-for-key copy). */
  readonly authEnvVars: readonly string[];
}

/** Incremental tool call data received during streaming. */
export interface PartialToolCall {
  index: number;
  id?: string | undefined;
  name?: string | undefined;
  arguments?: string | undefined;  // Partial JSON string
}

/** A single streaming delta from the provider. */
export interface StreamDelta {
  content?: string;           // Text content delta
  toolCalls?: PartialToolCall[];  // Incremental tool call data
  reasoning?: string;         // Reasoning/thinking delta
}

/** Content part for multimodal messages. */
export type ContentPart =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mediaType: string };

export interface ChatRequest {
  /** Host-owned routing hints; used only by the explicitly selected Decision Router. */
  routingContext?: DecisionRoutingContext | undefined;
  messages: ProviderMessage[];
  tools?: ToolDefinition[] | undefined;
  /**
   * `none`: the model must answer in text and call no tool. The definitions
   * stay in `tools` (a history with tool calls needs them on most providers);
   * this only forbids new calls. Omitted: the model may call tools.
   */
  toolChoice?: 'none' | undefined;
  model: string;
  maxTokens?: number | undefined;
  signal?: AbortSignal | undefined;
  systemPrompt?: string | undefined;
  /**
   * Optional per-turn dynamic system suffix (e.g. turn-ranked memory, live
   * capability summary, active occasion reminder). Split-system providers send
   * this after the cached static `systemPrompt` without cache breakpoints and
   * exclude it from `computeStablePromptCacheKey`; single-string providers
   * append it at the tail of the system prompt.
   */
  dynamicSystemPrompt?: string | undefined;
  /**
   * Requested reasoning depth. Which levels a model really accepts is
   * per-model, not a fixed union, see `reasoning-effort.ts`. Adapters resolve
   * this against the model's own options before it reaches the wire, so a
   * level the model does not offer snaps down rather than earning a 400.
   */
  reasoningEffort?: string | undefined;
  /**
   * Baseline reasoning effort established on an earlier turn of the same
   * conversation. When present and different from `reasoningEffort`, adapters
   * emit an inline mid-conversation thinking-effort marker so the top-level
   * cached prompt prefix remains stable.
   */
  previousReasoningEffort?: string | undefined;
  /**
   * The resolved options for this exact model, when the caller already has
   * them (it holds the `ModelDefinition`). Adapters fall back to resolving
   * from the model id alone when this is absent, so passing it is an accuracy
   * improvement, live catalog data instead of the curated family table,
   * rather than a requirement.
   */
  reasoningEffortSpec?: ReasoningEffortSpec | undefined;
  /** Mercury-2 specific: whether to include a reasoning summary in the response. */
  reasoningSummary?: boolean | undefined;
  /** Disable prompt-cache write breakpoints for one-shot utility calls (e.g. compaction summaries). */
  noCacheWrite?: boolean | undefined;
  /** Side-effect-free live host fence before retry admission and again after asynchronous setup immediately before SDK/fetch dispatch. May run more than once per attempt. Guarded SDK calls disable nested SDK retries; shared retries revalidate. Never serialized. */
  beforeAttempt?: (() => void | Promise<void>) | undefined;
  /** Called per-chunk during streaming when streaming is enabled. */
  onDelta?: ((delta: StreamDelta) => void) | undefined;
  /**
   * Called before each same-provider retry of a retryable transport error
   * (e.g. a dropped connection mid-stream). Informational only, the
   * provider's own retry loop (`withRetry`) resubmits the request itself;
   * this callback exists so callers can surface retry progress (bus events,
   * UI) without re-triggering the resubmission themselves.
   */
  onRetry?: ((attempt: number, maxAttempts: number, delayMs: number, error: Error) => void) | undefined;
  /**
   * Retries the adapter may make of a retryable failure; omitted, it uses its
   * own default. A caller that owns retrying (the failover provider, which
   * rotates to another backend instead) passes 0 so only one layer retries.
   */
  maxRetries?: number | undefined;
}

/**
 * Normalized stop-reason vocabulary for `ChatResponse`.
 * Every provider's raw finish reason maps to exactly one canonical value.
 */
export type ChatStopReason =
  | 'completed'        // Natural end of generation (was 'end')
  | 'max_tokens'       // Output token limit reached
  | 'tool_call'        // Model requested tool invocation (was 'tool_use')
  | 'stop_sequence'    // Matched an explicit stop sequence
  | 'content_filter'   // Provider content filter triggered
  | 'context_overflow' // Provider reports the model's context window filled up
  | 'error'            // Generation aborted due to error
  | 'unknown';         // Default for unmapped provider values

/** One bounded provider-reported identity field from the successful attempt. */
export type ProviderResponseIdentityField =
  | { readonly status: 'missing' }
  | { readonly status: 'observed'; readonly value: string }
  | { readonly status: 'rejected'; readonly reasons: readonly ('invalid' | 'conflicting')[] };

/**
 * Response provenance, not independent model/hosting attestation or routing authority.
 * Covers only the successful adapter attempt, not failed attempts or a whole run.
 */
export interface ProviderResponseIdentity {
  /** The actual adapter request, kept separate from provider-reported evidence. */
  readonly requested: {
    readonly provider: string;
    readonly adapterKind: ProviderAdapterKind;
    readonly model: string;
  };
  readonly source: 'provider-reported';
  /** At least one SSE data chunk failed JSON parsing; consistency across that gap is unknown. */
  readonly hasUnparsedDataChunks: boolean;
  /** Provider's modelVersion, never filled from the requested model. */
  readonly modelVersion: ProviderResponseIdentityField;
  /** Opaque response correlation identifier; not evidence of model identity. */
  readonly responseId: ProviderResponseIdentityField;
}

/** The sign-in that answered a request, and the one tried first when it failed. */
export interface ProviderSignInRouteReport {
  readonly route: string;
  readonly label: string;
  /** `reason` is a fixed sentence with the HTTP status and code (`signInFailureReason`), never the provider's own words. */
  readonly movedFrom?: { readonly route: string; readonly label: string; readonly reason: string } | undefined;
}

export interface ChatResponse {
  /** Host provenance when independent decision-model checking was disabled or unavailable. */
  decisionPolicy?: DecisionModelPolicyState;
  /** Actual selected answer route, distinct from provider-reported identity. */
  decisionRoute?: DecisionRouterRouteInfo | undefined;
  /** Optional bounded response provenance. Absence means the adapter did not capture it. */
  responseIdentity?: ProviderResponseIdentity | undefined;
  /**
   * Which of the provider's sign-ins answered (a provider with more than one,
   * such as OpenAI's subscription and API key), and the one it moved from
   * when the first failed for a reason of its own. The caller tells the person.
   */
  signInRoute?: ProviderSignInRouteReport | undefined;
  content: string;
  /**
   * `reasoning` when the model wrote nothing outside its reasoning and
   * `content` is that reasoning (the never-empty floor, inline-reasoning.ts).
   * The committed answer is labelled as reasoning wherever it is shown or
   * delivered (`committedAnswerText`). Absent for an ordinary answer.
   */
  textSource?: 'reasoning' | undefined;
  toolCalls: ToolCall[];
  /**
   * Token counts, with one meaning for every provider: `inputTokens` is the
   * fresh (uncached) input only, disjoint from `cacheReadTokens` and
   * `cacheWriteTokens`, so the whole prompt is their sum. A provider whose wire
   * count includes cached tokens subtracts them in its adapter.
   */
  usage: {
    inputTokens: number;       // Fresh input tokens, not read from or written to a prompt cache
    outputTokens: number;
    cacheReadTokens?: number;  // Input tokens read from the prompt cache
    cacheWriteTokens?: number; // Input tokens written to the prompt cache
    /** The part of cacheWriteTokens written with a one-hour lifetime, billed at a higher rate. */
    cacheWriteLongTokens?: number;
  };
  /** Normalized stop reason, use this for cross-provider comparisons. */
  stopReason: ChatStopReason;
  /**
   * Raw stop reason string emitted by the underlying provider, preserved for
   * consumers that need provider-specific detail (e.g. analytics, debugging).
   */
  providerStopReason?: string | undefined;
  /** Mercury-2 specific: condensed chain-of-thought, if requested. */
  reasoningSummary?: string | undefined;
  /** Structured provider reasoning blocks & opaque signatures (Anthropic thinking/redacted_thinking, OpenAI Responses reasoning, Gemini thought signatures). */
  reasoningBlocks?: readonly ReasoningBlock[] | undefined;
  /**
   * Cache metrics for this response.
   * @remarks Currently only populated by the Anthropic provider. Other providers return `undefined`.
   */
  cacheMetrics?: {
    strategy: string;           // e.g. 'explicit-4bp', 'automatic', 'implicit', 'none'
    breakpointsPlaced: number;
    hitRate?: number | undefined;  // Computed from this response's usage
  };
  /**
   * Rate-limit / quota snapshot parsed from THIS response's headers (populated on
   * every response, not just 429s), when the provider carried recognized headers.
   * Undefined when no rate-limit header was present. Fields are only set when a
   * header genuinely carried them, never a fabricated "full quota". See
   * rate-limit-headers.ts. Downstream, the runtime records this into the
   * QuotaWindowTracker so consumers can render remaining quota before a limit.
   */
  rateLimit?: {
    limit?: number | undefined;
    remaining?: number | undefined;
    resetAt?: number | undefined;
    retryAfterMs?: number | undefined;
  } | undefined;
}

export type ProviderMessage =
  | { role: 'user'; content: string | ContentPart[] }
  | { role: 'assistant'; content: string; toolCalls?: ToolCall[]; reasoningBlocks?: readonly ReasoningBlock[] | undefined }
  | { role: 'tool'; callId: string; content: string; name?: string | undefined };
