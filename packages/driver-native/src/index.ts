import { randomUUID } from 'node:crypto';
import { ReasoningEffortSchema, type DriverStatusRecord } from '@goodvibes/contracts';
import {
  inferProviderFamily,
  isNonOwnerTurn,
  type AgentDriver,
  type DriverSessionOptions,
  type DriverTurnCallbacks,
  type DriverTurnResult,
  type DriverUsageLimits,
} from '@goodvibes/driver-core';
import { concludedAnswer, type JudgmentPort } from '@goodvibes/judgment';
import type { ExposureTracker, UntrustedContentLedger } from '@goodvibes/policy';
import { redactLocalText } from '@goodvibes/redaction';
import { type DnsLookupFn } from '@goodvibes/sandbox';
import {
  type CoreToolDefinition,
  type ToolRegistry,
} from '@goodvibes/tools-core';
import { BUILTIN_PROVIDER_MAP, type BuiltinProviderSpec, type ProviderWithStatus } from './provider-catalog.ts';
import {
  computeUsageCostUsd,
  ContextWindowRegistry,
} from './catalog.ts';
import { ModelCatalogService } from './model-catalog-service.ts';
import {
  extractChatGptAccountId,
  GitHubCopilotSessionManager,
  GoogleVertexAuthManager,
  OpenAiCodexAuthManager,
  type CodexTokenBundle,
} from './cloud-auth.ts';
import {
  COMPACTION_HANDOFF_HEADER,
  CompactionManager,
  CompactionQualityError,
  CompactionSnapshotStore,
  estimateConversationTokens,
  extractCumulativeTrackedFiles,
  MessageTooLargeError,
  NothingToCompactError,
  routeCompactionStrategy,
  shouldAutoCompact,
  type CompactableMessage,
  type CompactionStrategy,
  type ContextEditEntry,
  type ContextEditInput,
} from './compaction.ts';
import {
  completionApplicabilityBattery,
  evaluateModelLimits,
  evaluateModelReadiness,
  responseCompletionBattery,
  routeDecisionWithBattery,
  type DecisionRouterResult,
  type DecisionRouterTier,
  type ModelLimitsEvaluation,
  type ModelReadinessCandidate,
  type ModelReadinessEvaluation,
} from './routing-batteries.ts';
import {
  CacheHitTracker,
  computeToolLoadoutDelta,
  formatToolLoadoutDeltaNotice,
  GeminiExplicitCacheManager,
  PromptCacheWarmer,
  type CacheStrategyConfig,
  type PromptCacheWarmingSettings,
  type PromptCacheWarmerUpdate,
} from './prompt-cache.ts';
import {
  CIRCUIT_BREAKER_TRIPPED,
  CONSECUTIVE_ERROR_BREAK,
  ConsecutiveErrorBreaker,
  CONTEXT_REFUSAL_STATUSES,
  extractStatedContextLimit,
  isContextSizeExceededError,
  normalizeHealthProviderKey,
  ProviderHealthTracker,
  ProviderHttpError,
} from './retry.ts';
import { DEFAULT_MAX_PARALLEL_TOOL_CALLS } from './tool-batch.ts';
import { executeToolCallRound } from './tool-round-executor.ts';
import {
  compactConversationHistory,
  deduplicateToolCallIds,
  failToolCallsFromTruncatedMessage,
  hydratePriorHistoryInto,
  isAbortLikeError,
  isCompactionHandoffContent,
  isSyntheticUserMessage,
  isTruncatedStopReason,
  lookupCredentialAsync,
  MAX_COMPLETION_REPAIR_ROUNDS,
  parseLocalEnvEndpoints,
  parseProviderModel,
  providerCostOrFallback,
  raceHookWithAbort,
  resolvePostCompactionTurnBookmark as resolvePostCompactionTurnBookmarkInHistory,
  stripProviderPrefix,
  withResponseObserver,
  type ConversationMessage,
  type FetchLike,
  type NativeDriverSession,
  type NativePriorHistoryMessage,
  type NativeProviderEndpoint,
  type ParsedLlmResponse,
} from './wire-shared.ts';
import {
  bindEndpointPoolCredential,
  CredentialPoolManager,
  ROTATABLE_CREDENTIAL_HTTP_STATUSES,
  rotateEndpointPoolSlot,
  type RotateEndpointPoolSlotResult,
} from './credential-pool.ts';
import { HeaderRateLimitTracker } from './usage-probe.ts';
import { callOpenAiCompatible } from './wire-openai-chat.ts';
import { callOpenAiResponses } from './wire-openai-responses.ts';
import { callAnthropic } from './wire-anthropic.ts';
import { callGemini } from './wire-gemini.ts';
import {
  discoverProviderModelsLive,
  listProvidersWithStatus,
  listProvidersWithStatusAsync,
  loadCustomProviders,
  resolveLiveProviderEndpoint,
  type ProviderDiscoveryContext,
} from './provider-discovery.ts';

export {
  BUILTIN_PROVIDER_MAP,
  BUILTIN_PROVIDERS,
  estimateCostUsd,
  getModelPricing,
  REASONING_BUDGET_TOKENS,
  SUBSCRIPTION_PROVIDERS,
  type BuiltinProviderSpec,
  type ModelPricing,
  type ProviderProtocol,
  type ProviderWithStatus,
} from './provider-catalog.ts';
export * from './catalog.ts';
export * from './model-catalog-service.ts';
export * from './cloud-auth.ts';
export * from './compaction.ts';
export * from './routing-batteries.ts';
export * from './prompt-cache.ts';
export * from './retry.ts';
export * from './tool-batch.ts';
export * from './usage-probe.ts';
export * from './credential-pool.ts';
export {
  compactConversationHistory,
  defaultResolveEndpoint,
  defaultResolveEndpointAsync,
  failToolCallsFromTruncatedMessage,
  isTruncatedStopReason,
  isUnresolvedSecretRef,
  lookupCredential,
  lookupCredentialAsync,
  parseLocalEnvEndpoints,
  parseProviderModel,
  qualifyDiscoveredModelId,
  type FetchLike,
  type LocalEnvEndpointSpec,
  type NativeDriverSession,
  type NativePriorHistoryMessage,
  type NativePriorHistoryToolEntry,
  type NativeProviderEndpoint,
  type NativeProviderKind,
  type ThinkingBlockRecord,
  type TruncatedToolCallResult,
} from './wire-shared.ts';
export { resolveAnthropicReasoningParams } from './wire-anthropic.ts';
export { resolveGeminiThinkingConfig } from './wire-gemini.ts';
export {
  exchangeCopilotToken,
  pollDeviceCodeOAuth,
  startDeviceCodeOAuth,
} from './provider-discovery.ts';

export interface NativeDriverSessionOptions extends Omit<DriverSessionOptions, 'history'> {
  readonly history?: readonly NativePriorHistoryMessage[] | undefined;
}

export interface NativeDriverTurnCallbacks extends DriverTurnCallbacks {
  readonly userMessageId?: string | undefined;
  readonly assistantMessageId?: string | undefined;
  /** The prompt holds the text of attached files: the model gets all of it, or the turn fails and says so. */
  readonly holdsFiles?: boolean | undefined;
}

export interface NativeDriverOptions {
  readonly tools: ToolRegistry;
  readonly exposure?: ExposureTracker | undefined;
  readonly taintLedger?: UntrustedContentLedger | undefined;
  readonly judgmentPort?: JudgmentPort | (() => JudgmentPort | undefined) | undefined;
  readonly resolveEndpoint?: ((model: string) => NativeProviderEndpoint | undefined) | undefined;
  readonly secretResolver?: ((key: string) => string | undefined) | undefined;
  readonly secretResolverAsync?: ((key: string) => Promise<string | undefined>) | undefined;
  readonly secretWriter?: ((key: string, value: string) => void) | undefined;
  readonly secretValuesProvider?: (() => readonly string[]) | undefined;
  /** Optional per-provider multi-credential rotation pool with sticky session affinity. */
  readonly credentialPool?: CredentialPoolManager | undefined;
  /** Require OS sandbox containment fail-closed on tool execution (e.g. from ManagedPolicy). */
  readonly requireOsContainment?: boolean | (() => boolean) | undefined;
  readonly fetchImpl?: FetchLike | undefined;
  /** Optional DNS lookup override (for offline unit tests; never inferred from custom fetchImpl). */
  readonly dnsLookupFn?: DnsLookupFn | undefined;
  readonly promptCacheWarmingBudgetAlertUsd?: number | undefined;
  /** Maximum tool-call rounds per turn (`0` = unlimited, `1..1000`, default `200`), or live getter. */
  readonly maxToolRounds?: number | (() => number | undefined) | undefined;
  readonly maxParallelToolCalls?: number | undefined;
  readonly maxContextChars?: number | undefined;
  readonly maxRetries?: number | undefined;
  readonly retryBaseDelayMs?: number | undefined;
  readonly fallbackModels?: readonly string[] | (() => readonly string[]) | undefined;
  readonly customProvidersPath?: string | undefined;
  readonly compactionSnapshotDir?: string | undefined;
  readonly contextWindowOverridesPath?: string | undefined;
  readonly modelCatalogCacheDir?: string | undefined;
  readonly modelsDevUrl?: string | undefined;
  readonly cacheConfig?: CacheStrategyConfig | undefined;
  readonly promptCacheWarming?: Partial<PromptCacheWarmingSettings> | undefined;
  /**
   * When enabled (default `true`), pin the turn-1 tool-definition prefix once turn 1 completes
   * and emit deterministic append-only `[Tool Loadout Update]` deltas when tools are added or
   * removed mid-session instead of mutating turn-1 cached prefix text.
   */
  readonly preservePrefixCache?: boolean | undefined;
  readonly onToolLoadoutDelta?: ((ctx: {
    readonly sessionId: string;
    readonly toolsAdded: readonly string[];
    readonly toolsRemoved: readonly string[];
  }) => void) | undefined;
  /** Optional tier-to-model mapping used by `decisionRouterBattery` when `judgmentPort` is configured. */
  readonly tierModels?: Partial<Readonly<Record<DecisionRouterTier, string>>> | undefined;
  readonly preferDistillerCompaction?: boolean | undefined;
  /** Optional proactive auto-compaction threshold percentage (`10..95`, or fraction `0.10..0.95`), or live getter. */
  readonly autoCompactThresholdPercent?: number | (() => number | undefined) | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly onPreCompact?: ((ctx: {
    readonly sessionId: string;
    readonly strategy: CompactionStrategy;
    readonly trigger: 'auto' | 'manual' | 'prompt_too_long';
    readonly messageCount: number;
    readonly signal?: AbortSignal | undefined;
  }) => Promise<{ readonly allow: boolean; readonly reason?: string | undefined }> | { readonly allow: boolean; readonly reason?: string | undefined }) | undefined;
  readonly onPostCompact?: ((ctx: {
    readonly sessionId: string;
    readonly strategy: CompactionStrategy;
    readonly trigger: 'auto' | 'manual' | 'prompt_too_long';
    readonly messagesBefore: number;
    readonly messagesAfter: number;
    readonly snapshotId?: string | undefined;
    readonly signal?: AbortSignal | undefined;
  }) => Promise<void> | void) | undefined;
}

export const DEFAULT_MAX_TOOL_ROUNDS = 200;
export const MAX_CONFIGURABLE_TOOL_ROUNDS = 1000;

/**
 * Normalize a configured `maxToolRounds` value:
 * - `0` => `Number.POSITIVE_INFINITY` (unlimited; stopped only by completion, user cancel, or circuit breakers)
 * - positive finite number => integer clamped to `[1, MAX_CONFIGURABLE_TOOL_ROUNDS]` (`1..1000`)
 * - unset / negative / non-numeric => `DEFAULT_MAX_TOOL_ROUNDS` (`200`)
 */
export function normalizeMaxToolRounds(raw: unknown): number {
  let num: number;
  if (typeof raw === 'number') {
    num = raw;
  } else if (typeof raw === 'string' && raw.trim().length > 0) {
    num = Number(raw.trim());
  } else {
    return DEFAULT_MAX_TOOL_ROUNDS;
  }
  if (!Number.isFinite(num) || num < 0) {
    return DEFAULT_MAX_TOOL_ROUNDS;
  }
  if (num === 0) {
    return Number.POSITIVE_INFINITY;
  }
  return Math.max(1, Math.min(MAX_CONFIGURABLE_TOOL_ROUNDS, Math.floor(num)));
}

export function normalizeAutoCompactThresholdPercent(raw: unknown): number | undefined {
  let num: number;
  if (typeof raw === 'number') {
    num = raw;
  } else if (typeof raw === 'string' && raw.trim().length > 0) {
    num = Number(raw.trim());
  } else {
    return undefined;
  }
  if (!Number.isFinite(num) || num <= 0) {
    return undefined;
  }
  // Accept fractional settings (e.g. 0.75 -> 75%) as well as percentage settings (e.g. 75 -> 75%).
  const pct = num < 1 ? num * 100 : num;
  return Math.min(95, Math.max(10, Math.round(pct)));
}

export class NativeAgentDriver implements AgentDriver {
  readonly id = 'native' as const;
  readonly displayName = 'GoodVibes Native';
  readonly capabilities = {
    streaming: true,
    tools: true,
    steer: true,
    rollback: true,
    usageProbe: true,
  } as const;

  readonly providerHealth: ProviderHealthTracker;
  readonly contextWindows: ContextWindowRegistry;
  readonly compactionSnapshots: CompactionSnapshotStore;
  readonly modelCatalog: ModelCatalogService;
  readonly cacheHits = new CacheHitTracker();
  readonly geminiCache: GeminiExplicitCacheManager;
  readonly rateLimitTracker = new HeaderRateLimitTracker();
  readonly credentialPool?: CredentialPoolManager | undefined;
  private readonly vertexAuth: GoogleVertexAuthManager;
  private readonly codexAuth: OpenAiCodexAuthManager;
  private readonly copilotAuth: GitHubCopilotSessionManager;
  private readonly activeWarmers = new Set<PromptCacheWarmer>();
  private readonly activeSessions = new Map<string, NativeDriverSession>();
  private promptCacheWarmingOverrides: Partial<PromptCacheWarmingSettings> = {};
  private promptCacheWarmingBudgetAlertUsd: number | undefined;

  constructor(private readonly options: NativeDriverOptions) {
    this.credentialPool = options.credentialPool;
    this.providerHealth = new ProviderHealthTracker({
      secretValuesProvider: () => this.getEffectiveSecretValues(),
    });
    this.promptCacheWarmingBudgetAlertUsd = options.promptCacheWarmingBudgetAlertUsd;
    this.geminiCache = new GeminiExplicitCacheManager({
      ...(options.dnsLookupFn ? { dnsLookupFn: options.dnsLookupFn } : {}),
    });
    if (this.credentialPool) {
      this.credentialPool.addRotationListener((_sid, providerId, _oldSlot, _newSlot, oldSecret) => {
        if (providerId === 'google' || providerId === 'gemini') {
          if (oldSecret) this.geminiCache.invalidateByApiKey(oldSecret);
          else this.geminiCache.clear();
        }
      });
    }
    this.contextWindows = new ContextWindowRegistry({
      persistPath: options.contextWindowOverridesPath,
    });
    this.compactionSnapshots = new CompactionSnapshotStore({
      snapshotDir: options.compactionSnapshotDir,
      secretValuesProvider: () => this.getEffectiveSecretValues(),
    });
    this.modelCatalog = new ModelCatalogService({
      cacheDir: options.modelCatalogCacheDir,
      modelsDevUrl: options.modelsDevUrl,
      listProviders: () => this.listProviders(),
      listProvidersAsync: () => this.listProvidersAsync(),
      discoverProviderModels: (pid) => this.discoverProviderModels(pid),
      env: options.env,
      ...(options.secretResolver ? { secretResolver: options.secretResolver } : {}),
      ...(options.secretResolverAsync ? { secretResolverAsync: options.secretResolverAsync } : {}),
      fetchImpl: options.fetchImpl,
      ...(options.dnsLookupFn ? { dnsLookupFn: options.dnsLookupFn } : {}),
    });
    this.vertexAuth = new GoogleVertexAuthManager({
      env: options.env,
      fetchImpl: options.fetchImpl,
      ...(options.dnsLookupFn ? { dnsLookupFn: options.dnsLookupFn } : {}),
    });
    this.codexAuth = new OpenAiCodexAuthManager({
      fetchImpl: options.fetchImpl,
      ...(options.dnsLookupFn ? { dnsLookupFn: options.dnsLookupFn } : {}),
      onTokensUpdated: (bundle: CodexTokenBundle) => {
        this.options.secretWriter?.('OPENAI_CODEX_ACCESS_TOKEN', bundle.accessToken);
        if (bundle.refreshToken) {
          this.options.secretWriter?.('OPENAI_CODEX_REFRESH_TOKEN', bundle.refreshToken);
        }
      },
    });
    this.copilotAuth = new GitHubCopilotSessionManager({
      fetchImpl: options.fetchImpl,
      ...(options.dnsLookupFn ? { dnsLookupFn: options.dnsLookupFn } : {}),
    });
  }

  /** Dispose active sessions and background timers (cache warmers, remote Gemini explicit caches). */
  dispose(): void {
    const sessions = [...this.activeSessions.values()];
    this.activeSessions.clear();
    for (const s of sessions) {
      void s.stop().catch(() => {});
    }
    for (const warmer of this.activeWarmers) {
      warmer.dispose();
    }
    this.activeWarmers.clear();
    void this.geminiCache.dispose().catch(() => {});
  }

  getActiveCacheWarmers(): readonly PromptCacheWarmer[] { return [...this.activeWarmers]; }

  private getEffectiveSecretValues(): readonly string[] {
    const base = this.options.secretValuesProvider?.() ?? [];
    const pool = this.credentialPool?.getAllPoolSecretValues() ?? [];
    return pool.length > 0 ? [...base, ...pool] : base;
  }

  /** Return live header-derived provider rate-limit usage limits. */
  async probeUsage(options?: { readonly profileId?: string | undefined; readonly providerId?: string | undefined }): Promise<DriverUsageLimits> {
    return this.rateLimitTracker.toDriverUsageLimits(options?.providerId ? { providerId: options.providerId } : undefined);
  }

  /** Stop and evict a live in-memory session by `sessionId`. */
  async evictSession(sessionId: string): Promise<boolean> {
    const existing = this.activeSessions.get(sessionId);
    this.credentialPool?.clearSessionAffinity(sessionId);
    if (!existing) return false;
    this.activeSessions.delete(sessionId);
    await existing.stop();
    return true;
  }

  /** Replace a live session's history and invalidate CompactionManager/context edits. */
  resetSessionHistory(sessionId: string, priorMessages: readonly NativePriorHistoryMessage[] = []): boolean {
    const existing = this.activeSessions.get(sessionId);
    if (!existing?.replaceHistory) return false;
    existing.replaceHistory(priorMessages);
    return true;
  }

  /** Alias for `resetSessionHistory` on branch switch / post-restart resume. */
  rebuildSessionHistory(sessionId: string, priorMessages: readonly NativePriorHistoryMessage[] = []): boolean {
    return this.resetSessionHistory(sessionId, priorMessages);
  }

  /** Clear active in-memory context edits on a live session (e.g. after checkpoint restore). */
  clearContextEdits(sessionId: string): boolean {
    const existing = this.activeSessions.get(sessionId);
    if (!existing?.clearContextEdits) return false;
    existing.clearContextEdits();
    return true;
  }

  private getEffectivePromptCacheWarming(): Partial<PromptCacheWarmingSettings> {
    return {
      ...(this.options.promptCacheWarming ?? {}),
      ...this.promptCacheWarmingOverrides,
    };
  }

  /**
   * Live-update prompt-cache warming settings (including `enabled`, `intervalMinutes`,
   * `maxIdleWindowMinutes`, and `budgetAlertUsd`) across all existing live sessions AND
   * future sessions without requiring session recreation or daemon restart.
   */
  updatePromptCacheSettings(next: PromptCacheWarmerUpdate): void {
    if (next.enabled !== undefined) {
      this.promptCacheWarmingOverrides = { ...this.promptCacheWarmingOverrides, enabled: next.enabled };
    }
    if (next.maxIdleWindowMinutes !== undefined) {
      this.promptCacheWarmingOverrides = { ...this.promptCacheWarmingOverrides, maxIdleWindowMinutes: next.maxIdleWindowMinutes };
    }
    if (next.intervalMinutes !== undefined) {
      this.promptCacheWarmingOverrides = { ...this.promptCacheWarmingOverrides, intervalMinutes: next.intervalMinutes };
    }
    if ('budgetAlertUsd' in next) {
      this.promptCacheWarmingBudgetAlertUsd =
        typeof next.budgetAlertUsd === 'number' && Number.isFinite(next.budgetAlertUsd) && next.budgetAlertUsd > 0
          ? next.budgetAlertUsd
          : undefined;
    }
    for (const warmer of this.activeWarmers) {
      warmer.updateSettings(next);
    }
  }

  private resolveJudgmentPort(): JudgmentPort | undefined {
    return typeof this.options.judgmentPort === 'function'
      ? this.options.judgmentPort()
      : this.options.judgmentPort;
  }

  /**
   * Evaluate whether a candidate model is capable for a task using `modelReadinessBattery`
   * when `judgmentPort` is configured (fails safe open when absent).
   */
  async evaluateModelReadiness(input: {
    readonly candidateModel: ModelReadinessCandidate;
    readonly taskSummary: string;
    readonly signal?: AbortSignal | undefined;
  }): Promise<ModelReadinessEvaluation> {
    return evaluateModelReadiness({
      candidateModel: input.candidateModel,
      taskSummary: input.taskSummary,
      judgmentPort: this.resolveJudgmentPort(),
      secretValuesProvider: () => this.getEffectiveSecretValues(),
      signal: input.signal,
    });
  }

  /**
   * Route an incoming prompt to a reasoning/model tier (`fast` | `standard` | `deep`)
   * using `decisionRouterBattery` when `judgmentPort` is configured (fails safe to `defaultTier ?? 'standard'`).
   */
  async routeDecisionWithBattery(input: {
    readonly prompt: string;
    readonly defaultTier?: DecisionRouterTier | undefined;
    readonly signal?: AbortSignal | undefined;
  }): Promise<DecisionRouterResult> {
    return routeDecisionWithBattery({
      prompt: input.prompt,
      defaultTier: input.defaultTier,
      judgmentPort: this.resolveJudgmentPort(),
      secretValuesProvider: () => this.getEffectiveSecretValues(),
      signal: input.signal,
    });
  }

  /**
   * Classify a provider error response using `modelLimitsBattery` when `judgmentPort` is configured
   * (falls back deterministically when absent or unavailable).
   */
  async evaluateModelLimits(input: {
    readonly status: number;
    readonly body: string;
    readonly signal?: AbortSignal | undefined;
  }): Promise<ModelLimitsEvaluation> {
    return evaluateModelLimits({
      status: input.status,
      body: input.body,
      judgmentPort: this.resolveJudgmentPort(),
      secretValuesProvider: () => this.getEffectiveSecretValues(),
      signal: input.signal,
    });
  }


  private discoveryContext(): ProviderDiscoveryContext {
    return {
      env: this.options.env,
      customProvidersPath: this.options.customProvidersPath,
      resolveEndpoint: this.options.resolveEndpoint,
      secretResolver: this.options.secretResolver,
      secretResolverAsync: this.options.secretResolverAsync,
      fetchImpl: this.options.fetchImpl,
      dnsLookupFn: this.options.dnsLookupFn,
      vertexAuth: this.vertexAuth,
      codexAuth: this.codexAuth,
      copilotAuth: this.copilotAuth,
    };
  }

  /** Load optional user-defined custom providers from `~/.goodvibes/v4/providers.json`. */
  private loadCustomProviders(): BuiltinProviderSpec[] {
    return loadCustomProviders(this.options.customProvidersPath);
  }

  /** Live `/models` discovery for OpenAI-compatible, Anthropic, and Google Gemini provider endpoints. */
  async discoverProviderModels(providerId: string): Promise<string[]> {
    return discoverProviderModelsLive(this.discoveryContext(), providerId);
  }

  /** Return lowercased IDs of configured custom providers (including GOODVIBES_LOCAL_ENDPOINTS) for prefix parsing. */
  private getCustomProviderIds(): ReadonlySet<string> {
    const env = this.options.env ?? process.env;
    return new Set([
      ...this.loadCustomProviders().map((p) => p.id.toLowerCase()),
      ...parseLocalEnvEndpoints(env).map((e) => e.id),
    ]);
  }

  /** Return lowercased IDs of local-only custom providers and GOODVIBES_LOCAL_ENDPOINTS for unpriced billing. */
  private getLocalProviderIds(): ReadonlySet<string> {
    const env = this.options.env ?? process.env;
    return new Set([
      ...this.loadCustomProviders().filter((p) => p.localOnly).map((p) => p.id.toLowerCase()),
      ...parseLocalEnvEndpoints(env).map((e) => e.id),
    ]);
  }

  /** Resolve a live endpoint for `model`, transparently exchanging GitHub Copilot OAuth tokens when needed. */
  private async resolveLiveEndpoint(
    model: string,
    env: Readonly<Record<string, string | undefined>>,
    fetchImpl: FetchLike,
    signal?: AbortSignal,
  ): Promise<{ readonly ep: NativeProviderEndpoint; readonly fromCustomResolver: boolean } | undefined> {
    return resolveLiveProviderEndpoint(this.discoveryContext(), model, env, fetchImpl, signal);
  }

  /** Return all built-in + custom providers with live configured status (secret store + env + cloud ADC/SigV4). */
  listProviders(): ProviderWithStatus[] {
    return listProvidersWithStatus(this.discoveryContext());
  }

  /** Async variant of `listProviders()` that resolves external secret refs such as `op://`. */
  async listProvidersAsync(): Promise<ProviderWithStatus[]> {
    return listProvidersWithStatusAsync(this.discoveryContext());
  }

  async probeStatus(): Promise<DriverStatusRecord> {
    const configured = (await this.listProvidersAsync()).filter((p) => p.configured);
    return {
      id: 'native',
      displayName: this.displayName,
      installed: true,
      authenticated: configured.length > 0 || Boolean(this.options.resolveEndpoint),
      models: configured.length > 0
        ? configured.flatMap((p) => p.defaultModels)
        : ['openai/gpt-5.4', 'openai/gpt-4.1', 'anthropic/claude-sonnet-4-6', 'google/gemini-2.5-pro'],
      capabilities: this.capabilities,
    };
  }

  async startSession(sessionOpts: NativeDriverSessionOptions): Promise<NativeDriverSession> {
    const env = this.options.env ?? process.env;
    const fetchImpl = this.options.fetchImpl ?? fetch;
    const rawMaxParallel = this.options.maxParallelToolCalls;
    const maxParallelToolCalls = rawMaxParallel !== undefined && Number.isFinite(rawMaxParallel)
      ? Math.max(1, Math.min(64, Math.floor(rawMaxParallel)))
      : DEFAULT_MAX_PARALLEL_TOOL_CALLS;
    const explicitMaxChars = this.options.maxContextChars;
    const retryOpts = {
      maxRetries: this.options.maxRetries ?? 2,
      baseDelayMs: this.options.retryBaseDelayMs ?? 250,
    };
    let activeModel = sessionOpts.model ?? 'openai/gpt-4.1';
    let currentResolvedModel = activeModel;
    let reasoningEffort = ReasoningEffortSchema.safeParse(sessionOpts.reasoningEffort).data;
    const nextMessageId = (): string => `msg_${randomUUID().slice(0, 12)}`;
    const listDirectWireTools = (): CoreToolDefinition[] =>
      this.options.tools.list().filter((t) => t.exposure !== 'codemode');
    const history: ConversationMessage[] = [];
    if (sessionOpts.systemPrompt) {
      history.push({ id: 'sys_0', role: 'system', content: sessionOpts.systemPrompt });
    }
    const initialPriorHistory = sessionOpts.systemPrompt
      ? (sessionOpts.history ?? []).filter(
          (m) => !(m.role === 'system' && (m.id === 'sys_0' || m.content === sessionOpts.systemPrompt)),
        )
      : (sessionOpts.history ?? []);
    hydratePriorHistoryInto(history, initialPriorHistory);
    const turnBookmarks: number[] = [];
    const turnToolSnapshots: Array<{
      readonly turnOneCompleted: boolean;
      readonly lastToolNames: readonly string[];
      readonly pinnedCount: number;
    }> = [];
    const seedHydratedTurnBookmarks = (): void => {
      turnBookmarks.length = 0;
      turnToolSnapshots.length = 0;
      for (let i = 0; i < history.length; i += 1) {
        const m = history[i]!;
        if (m.role === 'user' && !isSyntheticUserMessage(m)) {
          turnBookmarks.push(i);
          turnToolSnapshots.push({
            turnOneCompleted: false,
            lastToolNames: [],
            pinnedCount: 0,
          });
        }
      }
    };
    seedHydratedTurnBookmarks();
    const steerQueue: string[] = [];
    let currentAbort: AbortController | null = null;
    let closed = false;
    let turnInFlight = false;
    const preservePrefixCache = this.options.preservePrefixCache ?? true;
    let turnOneCompleted = false;
    let pinnedWireTools: CoreToolDefinition[] | undefined;
    let lastToolNames: string[] = [];
    const errorBreaker = new ConsecutiveErrorBreaker();
    const sessionCacheHits = new CacheHitTracker();
    let sessionSpendUsd = 0;
    const effectiveSecretsProvider = (): readonly string[] => this.getEffectiveSecretValues();
    const bindPoolCredential = (mdl: string, rawEp: NativeProviderEndpoint, customIds: ReadonlySet<string>) =>
      bindEndpointPoolCredential(
        this.credentialPool,
        sessionOpts.sessionId,
        normalizeHealthProviderKey(parseProviderModel(mdl, customIds).provider ?? rawEp.kind),
        rawEp,
      );
    const compactionManager = new CompactionManager({
      sessionId: sessionOpts.sessionId,
      contextWindow: () => this.contextWindows.resolve(currentResolvedModel).tokens,
      snapshotStore: this.compactionSnapshots,
      secretValuesProvider: effectiveSecretsProvider,
    });
    const cumulativeTracked = extractCumulativeTrackedFiles(history as readonly CompactableMessage[]);
    const trackedReadFiles = new Set<string>(cumulativeTracked.read);
    const trackedModifiedFiles = new Set<string>(cumulativeTracked.modified);

    let lastWarmEndpoint: { ep: NativeProviderEndpoint; model: string } | null = null;
    // Always instantiate the lightweight PromptCacheWarmer (allocates zero timers when `enabled: false`)
    // so toggling `promptCache.warming.enabled` from false -> true or updating `budgetAlertUsd` activates
    // live warming on already-running sessions immediately.
    const cacheWarmer = new PromptCacheWarmer({
      settings: this.getEffectivePromptCacheWarming(),
      shouldWarm: () => {
        if (this.options.cacheConfig?.enabled === false) return 'skipped';
        if (closed || turnInFlight || currentAbort !== null) return 'in-flight';
        if (reasoningEffort && reasoningEffort !== 'none') return 'unreplayable-thinking';
        const projected = compactionManager.projectMessages(history);
        if (!lastWarmEndpoint || lastWarmEndpoint.ep.kind !== 'anthropic' || !projected.some((m) => m.role !== 'system')) return 'skipped';
        const tailMsg = projected[projected.length - 1];
        if (tailMsg?.role === 'assistant' && tailMsg.toolCalls && tailMsg.toolCalls.length > 0) return 'skipped';
        return null;
      },
      getCacheableTokens: () => compactionManager.getEffectiveTokens(history as readonly CompactableMessage[]).tokens,
      getEstimatedPingCostUsd: () => {
        if (!lastWarmEndpoint || lastWarmEndpoint.ep.localOnly) return 0;
        const tokens = compactionManager.getEffectiveTokens(history as readonly CompactableMessage[]).tokens;
        return computeUsageCostUsd(
          lastWarmEndpoint.model,
          { inputTokens: 0, outputTokens: 1, cacheReadTokens: tokens },
          { localProviderIds: this.getLocalProviderIds() },
        ) ?? 0;
      },
      getEstimatedSavingsUsd: () => {
        if (!lastWarmEndpoint || lastWarmEndpoint.ep.localOnly) return 0;
        const tokens = compactionManager.getEffectiveTokens(history as readonly CompactableMessage[]).tokens;
        const pricingOpts = { localProviderIds: this.getLocalProviderIds() };
        const writeCost = computeUsageCostUsd(lastWarmEndpoint.model, { inputTokens: 0, outputTokens: 0, cacheWriteTokens: tokens }, pricingOpts) ?? 0;
        const readCost = computeUsageCostUsd(lastWarmEndpoint.model, { inputTokens: 0, outputTokens: 0, cacheReadTokens: tokens }, pricingOpts) ?? 0;
        return Math.max(0, writeCost - readCost);
      },
      getSessionSpendUsd: () => sessionSpendUsd,
      budgetAlertUsd: this.promptCacheWarmingBudgetAlertUsd,
      ping: async (warmSignal) => {
        if (this.options.cacheConfig?.enabled === false) return { cacheHit: false };
        const initial = lastWarmEndpoint;
        if (!initial) return { cacheHit: false };
        const mdl = initial.model;
        // Re-resolve endpoint live so short-lived Vertex/Copilot tokens stay fresh during idle warming.
        // Fail closed (never fall back to stale `initial.ep` or post to an unauthenticated endpoint
        // after credentials are deleted/revoked).
        const resolvedFresh = await this.resolveLiveEndpoint(mdl, env, fetchImpl, warmSignal).catch(() => undefined);
        const warmCustomIds = this.getCustomProviderIds();
        const boundWarm = resolvedFresh ? bindPoolCredential(mdl, resolvedFresh.ep, warmCustomIds) : undefined;
        const freshEp = boundWarm?.ep;
        const warmSlotId = boundWarm?.slotId;
        if (!freshEp || warmSignal.aborted || closed || turnInFlight || currentAbort !== null || lastWarmEndpoint !== initial) {
          return { cacheHit: false };
        }
        const isWarmEndpointReady =
          Boolean(freshEp.apiKey) || Boolean(freshEp.awsSigV4) || Boolean(freshEp.localOnly) || Boolean(resolvedFresh?.fromCustomResolver);
        if (!isWarmEndpointReady) return { cacheHit: false };
        const ep = freshEp;
        if (ep.kind !== 'anthropic') return { cacheHit: false };
        lastWarmEndpoint = { ep: freshEp, model: mdl };
        const projectedWarmHistory = compactionManager.projectMessages(history);
        if (!projectedWarmHistory.some((m) => m.role !== 'system')) return { cacheHit: false };
        const tailMsg = projectedWarmHistory[projectedWarmHistory.length - 1];
        if (tailMsg?.role === 'assistant' && tailMsg.toolCalls && tailMsg.toolCalls.length > 0) return { cacheHit: false };
        const warmMessages: ConversationMessage[] = tailMsg?.role === 'assistant'
          ? [...projectedWarmHistory, { role: 'user', content: '[cache-keepalive]' }]
          : [...projectedWarmHistory];
        const warmProv = parseProviderModel(mdl, warmCustomIds).provider ?? ep.kind;
        const warmProvKey = normalizeHealthProviderKey(warmProv);
        try {
          const warmRes = await callAnthropic(
            ep,
            mdl,
            warmMessages,
            pinnedWireTools ?? listDirectWireTools(),
            { onDelta: () => {} },
            warmSignal,
            fetchImpl,
            undefined,
            { maxRetries: 0, baseDelayMs: 50 },
            { config: this.options.cacheConfig, providerId: warmProv, maxTokensOverride: 1, customProviderIds: warmCustomIds },
            this.getEffectiveSecretValues(),
          );
          if (warmSlotId) this.credentialPool?.recordSuccess(warmProvKey, warmSlotId);
          if (warmRes.usage?.costUsd !== undefined) {
            sessionSpendUsd += warmRes.usage.costUsd;
          }
          return { cacheHit: (warmRes.usage?.cacheReadTokens ?? 0) > 0 };
        } catch (warmErr) {
          if (warmSlotId && warmErr instanceof ProviderHttpError && ROTATABLE_CREDENTIAL_HTTP_STATUSES.has(warmErr.statusCode)) {
            this.credentialPool?.rotateOnFailure({ sessionId: sessionOpts.sessionId, providerId: warmProvKey, failedSlotId: warmSlotId, statusCode: warmErr.statusCode, retryAfterMs: warmErr.retryAfterMs, errorMessage: warmErr.message });
          }
          return { cacheHit: false };
        }
      },
    });

    const session: NativeDriverSession = {
      driverId: 'native',
      sessionId: sessionOpts.sessionId,
      sendTurn: async (prompt: string, callbacks: NativeDriverTurnCallbacks, signal: AbortSignal): Promise<DriverTurnResult> => {
        if (closed) {
          throw new Error(`Native session "${sessionOpts.sessionId}" is already closed`);
        }
        if (turnInFlight) {
          throw new Error(`Native session "${sessionOpts.sessionId}" already has a turn in flight`);
        }
        if (errorBreaker.isTripped()) {
          throw new Error(`${CIRCUIT_BREAKER_TRIPPED}: consecutive provider error limit (${errorBreaker.consecutiveErrors}) reached`);
        }
        if (signal.aborted) {
          return { content: '', cancelled: true };
        }
        turnInFlight = true;
        const localAbort = new AbortController();
        currentAbort = localAbort;
        const onOuterAbort = (): void => localAbort.abort();
        if (signal.aborted) {
          localAbort.abort();
        } else {
          signal.addEventListener('abort', onOuterAbort, { once: true });
        }
        try {
        cacheWarmer?.pause();

        let userTurnBookmark = history.length;
        let preFoldRollbackSnapshot:
          | {
              readonly historyPrefix: ConversationMessage[];
              readonly contextEdits: readonly ContextEditEntry[];
              readonly turnBookmarks: number[];
              readonly turnToolSnapshots: Array<{
                readonly turnOneCompleted: boolean;
                readonly lastToolNames: string[];
                readonly pinnedCount: number;
              }>;
              readonly restoreToolSnap?: {
                readonly turnOneCompleted: boolean;
                readonly lastToolNames: string[];
                readonly pinnedCount: number;
              } | undefined;
              readonly pinnedWireTools?: CoreToolDefinition[] | undefined;
            }
          | undefined;
        const turnUserMessageId =
          typeof callbacks.userMessageId === 'string' && callbacks.userMessageId.trim().length > 0
            ? callbacks.userMessageId.trim()
            : nextMessageId();
        const isCompactionHandoff = (content: string): boolean => isCompactionHandoffContent(content, COMPACTION_HANDOFF_HEADER);
        const resolvePostCompactionTurnBookmark = (): { readonly index: number; readonly foldedIntoHandoff: boolean } =>
          resolvePostCompactionTurnBookmarkInHistory(history, turnUserMessageId, prompt, COMPACTION_HANDOFF_HEADER);
        const resetBookmarksAfterCompaction = (
          preCompactState?: {
            readonly history: readonly ConversationMessage[];
            readonly contextEdits: readonly ContextEditEntry[];
            readonly userTurnBookmark: number;
            readonly turnBookmarks: readonly number[];
            readonly turnToolSnapshots: ReadonlyArray<{
              readonly turnOneCompleted: boolean;
              readonly lastToolNames: readonly string[];
              readonly pinnedCount: number;
            }>;
          },
        ): void => {
          const preCompactPinnedCopy = pinnedWireTools ? [...pinnedWireTools] : undefined;
          turnBookmarks.length = 0;
          turnToolSnapshots.length = 0;
          if (preservePrefixCache && turnOneCompleted) {
            const postCompactTools = listDirectWireTools();
            pinnedWireTools = [...postCompactTools];
            lastToolNames = postCompactTools.map((t) => t.name);
          }
          const resolved = resolvePostCompactionTurnBookmark();
          if (
            resolved.foldedIntoHandoff
            && !assistantCommitted
            && !preFoldRollbackSnapshot
            && preCompactState
            && preCompactState.userTurnBookmark >= 0
          ) {
            const restoreToolSnap = preCompactState.turnToolSnapshots[preCompactState.turnToolSnapshots.length - 1];
            preFoldRollbackSnapshot = {
              historyPrefix: preCompactState.history.slice(0, preCompactState.userTurnBookmark),
              contextEdits: [...preCompactState.contextEdits],
              turnBookmarks: preCompactState.turnBookmarks.slice(0, -1),
              turnToolSnapshots: preCompactState.turnToolSnapshots.slice(0, -1).map((s) => ({
                turnOneCompleted: s.turnOneCompleted,
                lastToolNames: [...s.lastToolNames],
                pinnedCount: s.pinnedCount,
              })),
              ...(restoreToolSnap
                ? {
                    restoreToolSnap: {
                      turnOneCompleted: restoreToolSnap.turnOneCompleted,
                      lastToolNames: [...restoreToolSnap.lastToolNames],
                      pinnedCount: restoreToolSnap.pinnedCount,
                    },
                  }
                : {}),
              ...(preCompactPinnedCopy !== undefined ? { pinnedWireTools: preCompactPinnedCopy } : {}),
            };
          }
          userTurnBookmark = resolved.index;
          const priorScanEnd = userTurnBookmark >= 0 ? userTurnBookmark : history.length;
          for (let i = 0; i < priorScanEnd; i += 1) {
            const m = history[i]!;
            if (m.role !== 'user' || isCompactionHandoff(m.content) || isSyntheticUserMessage(m)) continue;
            turnBookmarks.push(i);
            turnToolSnapshots.push({
              turnOneCompleted,
              lastToolNames: [...lastToolNames],
              pinnedCount: pinnedWireTools?.length ?? 0,
            });
          }
          if (userTurnBookmark >= 0 && history[userTurnBookmark]?.role === 'user') {
            turnBookmarks.push(userTurnBookmark);
            turnToolSnapshots.push({
              turnOneCompleted,
              lastToolNames: [...lastToolNames],
              pinnedCount: pinnedWireTools?.length ?? 0,
            });
          }
        };
        turnBookmarks.push(userTurnBookmark);
        turnToolSnapshots.push({
          turnOneCompleted,
          lastToolNames: [...lastToolNames],
          pinnedCount: pinnedWireTools?.length ?? 0,
        });
        const turnAssistantMessageId =
          typeof callbacks.assistantMessageId === 'string' && callbacks.assistantMessageId.trim().length > 0
            ? callbacks.assistantMessageId.trim()
            : nextMessageId();
        history.push({
          id: turnUserMessageId,
          role: 'user',
          content: prompt,
          ...(callbacks.attachments && callbacks.attachments.length > 0 ? { attachments: callbacks.attachments } : {}),
        });
        let assistantCommitted = false;
        const tooLargeWithFiles = (): MessageTooLargeError => {
          const { tokens: limit, provenance } = this.contextWindows.resolve(currentResolvedModel);
          const needed = estimateConversationTokens(history.filter((m) => m.role === 'system' || m.id === turnUserMessageId));
          const isGuess = provenance === 'fallback' || provenance === 'accepted_floor';
          return new MessageTooLargeError(currentResolvedModel, needed, isGuess ? undefined : limit);
        };
        /** Shortening the conversation must not take anything from files the model has not answered yet. */
        const assertFilesAreWhole = (compacted: readonly CompactableMessage[]): void => {
          if (!callbacks.holdsFiles || assistantCommitted) return;
          if (compacted.find((m) => m.id === turnUserMessageId)?.content !== prompt) throw tooLargeWithFiles();
        };
        let pendingRepairUserMessageId: string | undefined;
        const cleanupOrphanedRepairPrompt = (): void => {
          if (!pendingRepairUserMessageId) return;
          const repairId = pendingRepairUserMessageId;
          pendingRepairUserMessageId = undefined;
          const idx = history.findIndex((m) => m.role === 'user' && m.id === repairId);
          if (idx >= 0) {
            history.splice(idx, 1);
            compactionManager.invalidateCachedUsage('rollback');
          }
        };
        const rollbackPendingUserTurn = (): void => {
          cleanupOrphanedRepairPrompt();
          if (assistantCommitted) return;
          if (preFoldRollbackSnapshot) {
            const snap = preFoldRollbackSnapshot;
            preFoldRollbackSnapshot = undefined;
            history.splice(0, history.length, ...snap.historyPrefix);
            compactionManager.restoreContextEdits(snap.contextEdits);
            turnBookmarks.splice(0, turnBookmarks.length, ...snap.turnBookmarks);
            turnToolSnapshots.splice(0, turnToolSnapshots.length, ...snap.turnToolSnapshots);
            if (snap.restoreToolSnap) {
              turnOneCompleted = snap.restoreToolSnap.turnOneCompleted;
              lastToolNames = [...snap.restoreToolSnap.lastToolNames];
              if (!turnOneCompleted) {
                pinnedWireTools = undefined;
              } else if (snap.pinnedWireTools !== undefined) {
                pinnedWireTools = snap.pinnedWireTools.slice(0, snap.restoreToolSnap.pinnedCount);
              } else if (pinnedWireTools && pinnedWireTools.length > snap.restoreToolSnap.pinnedCount) {
                pinnedWireTools.splice(snap.restoreToolSnap.pinnedCount);
              }
            }
            userTurnBookmark = -1;
            compactionManager.invalidateCachedUsage('rollback');
            return;
          }
          if (
            userTurnBookmark >= 0
            && turnBookmarks.length > 0
            && turnBookmarks[turnBookmarks.length - 1] === userTurnBookmark
          ) {
            history.splice(userTurnBookmark);
            turnBookmarks.pop();
            const prevToolSnap = turnToolSnapshots.pop();
            if (prevToolSnap) {
              turnOneCompleted = prevToolSnap.turnOneCompleted;
              lastToolNames = [...prevToolSnap.lastToolNames];
              if (!turnOneCompleted) {
                pinnedWireTools = undefined;
              } else if (pinnedWireTools && pinnedWireTools.length > prevToolSnap.pinnedCount) {
                pinnedWireTools.splice(prevToolSnap.pinnedCount);
              }
            }
            compactionManager.invalidateCachedUsage('rollback');
          }
        };
        try {

        const resolveJudgmentPort = (): JudgmentPort | undefined => this.resolveJudgmentPort();
        const dynamicFallbacks = typeof this.options.fallbackModels === 'function'
          ? this.options.fallbackModels()
          : (this.options.fallbackModels ?? []);
        const expandCandidate = async (modelRef: string): Promise<string[]> => {
          if (modelRef.trim().toLowerCase().startsWith('multi/')) {
            const backends = await this.modelCatalog.resolveSyntheticBackendsAsync(modelRef);
            if (backends.length > 0) return backends;
          }
          return [modelRef];
        };
        let tierPreferredModel: string | undefined;
        const hasConfiguredTierModels = Boolean(
          this.options.tierModels
          && Object.values(this.options.tierModels).some((m) => typeof m === 'string' && m.trim().length > 0),
        );
        if (hasConfiguredTierModels && resolveJudgmentPort()) {
          const routedDecision = await this.routeDecisionWithBattery({
            prompt,
            signal: localAbort.signal,
          });
          const mapped = this.options.tierModels?.[routedDecision.tier];
          if (mapped && mapped.trim().length > 0) {
            tierPreferredModel = mapped.trim();
          }
        }
        const expandedTier = tierPreferredModel ? await expandCandidate(tierPreferredModel) : [];
        const expandedActive = await expandCandidate(activeModel);
        const expandedFallbacks: string[] = [];
        for (const m of dynamicFallbacks) {
          expandedFallbacks.push(...(await expandCandidate(m)));
        }
        const candidateModels = Array.from(
          new Set([
            ...expandedTier,
            ...expandedActive,
            ...expandedFallbacks,
          ]),
        );
        const judgeReadiness = candidateModels.length > 1 && resolveJudgmentPort() !== undefined;
        const buildReadinessCandidate = (candModel: string): ModelReadinessCandidate => {
          const bare = stripProviderPrefix(candModel, this.getCustomProviderIds());
          const supportsReasoning = /^(?:o[134](?:-|$)|gpt-5|deepseek-reasoner|claude-(?:3-7|sonnet-4|opus-4|haiku-4)|gemini-2\.5|gemini-3|qwq|.*-r1\b)/i.test(bare);
          return {
            id: candModel,
            contextWindow: this.contextWindows.resolve(candModel).tokens,
            supportsTools: true,
            supportsReasoning,
          };
        };
        let resolvedModel = activeModel;
        let endpoint: NativeProviderEndpoint | undefined;
        let activePoolSlotId: string | undefined;
        let firstReadyIncapable: { ep: NativeProviderEndpoint; model: string; slotId?: string | undefined } | undefined;
        let firstUnhealthyReady: { ep: NativeProviderEndpoint; model: string; slotId?: string | undefined } | undefined;
        let firstUnauthenticated: { ep: NativeProviderEndpoint; model: string; spec?: BuiltinProviderSpec | undefined } | undefined;
        let firstEndpointError: unknown;
        for (const cand of candidateModels) {
          let resolved: { readonly ep: NativeProviderEndpoint; readonly fromCustomResolver: boolean } | undefined;
          try {
            resolved = await this.resolveLiveEndpoint(cand, env, fetchImpl, localAbort.signal);
          } catch (epErr) {
            if (!firstEndpointError) firstEndpointError = epErr;
            if (localAbort.signal.aborted) {
              firstEndpointError = epErr;
              break;
            }
            continue;
          }
          if (!resolved) continue;
          const { ep: rawEp, fromCustomResolver } = resolved;
          const candCustomProviders = this.loadCustomProviders();
          const candCustomIds = new Set(candCustomProviders.map((p) => p.id.toLowerCase()));
          const { ep, slotId: candSlotId } = bindPoolCredential(cand, rawEp, candCustomIds);
          const candPrefix = parseProviderModel(cand, candCustomIds).provider ?? '';
          const spec = BUILTIN_PROVIDER_MAP.get(candPrefix) ?? candCustomProviders.find((p) => p.id.toLowerCase() === candPrefix);
          const isReady = Boolean(ep.apiKey) || Boolean(ep.awsSigV4) || fromCustomResolver || Boolean(spec?.localOnly) || ep.kind === 'ollama';
          if (isReady) {
            const provKey = normalizeHealthProviderKey(candPrefix || ep.kind);
            const heldUnhealthy = this.providerHealth.getProviderStatus(provKey) !== undefined;
            if (!heldUnhealthy) {
              if (judgeReadiness) {
                const readiness = await this.evaluateModelReadiness({
                  candidateModel: buildReadinessCandidate(cand),
                  taskSummary: redactLocalText(prompt, this.getEffectiveSecretValues()).slice(0, 600),
                  signal: localAbort.signal,
                });
                if (!readiness.capable) {
                  if (!firstReadyIncapable) firstReadyIncapable = { ep, model: cand, slotId: candSlotId };
                  continue;
                }
              }
              endpoint = ep;
              resolvedModel = cand;
              activePoolSlotId = candSlotId;
              break;
            }
            if (!firstUnhealthyReady) firstUnhealthyReady = { ep, model: cand, slotId: candSlotId };
            continue;
          }
          if (!firstUnauthenticated) firstUnauthenticated = { ep, model: cand, spec };
        }
        if (!endpoint && localAbort.signal.aborted && firstEndpointError instanceof Error) {
          rollbackPendingUserTurn();
          throw firstEndpointError;
        }
        if (!endpoint && firstReadyIncapable) {
          endpoint = firstReadyIncapable.ep;
          resolvedModel = firstReadyIncapable.model;
          activePoolSlotId = firstReadyIncapable.slotId;
        }
        if (!endpoint && firstUnhealthyReady) {
          endpoint = firstUnhealthyReady.ep;
          resolvedModel = firstUnhealthyReady.model;
          activePoolSlotId = firstUnhealthyReady.slotId;
        }
        if (!endpoint && firstUnauthenticated) {
          rollbackPendingUserTurn();
          const kindDefaultEnv = firstUnauthenticated.ep.kind === 'anthropic'
            ? 'ANTHROPIC_API_KEY'
            : firstUnauthenticated.ep.kind === 'google'
              ? 'GEMINI_API_KEY'
              : 'OPENAI_API_KEY';
          const missingKey = firstUnauthenticated.spec?.apiKeyEnv ?? kindDefaultEnv;
          const providerName = firstUnauthenticated.spec?.displayName ?? firstUnauthenticated.ep.kind;
          throw new Error(
            `${providerName} credentials not configured for "${firstUnauthenticated.model}". Set ${missingKey} via Settings → Providers or \`goodvibes secrets set ${missingKey} <value>\` (or switch to a local ollama/* model or an authenticated CLI harness).`,
          );
        }
        if (!endpoint) {
          rollbackPendingUserTurn();
          if (firstEndpointError instanceof Error) throw firstEndpointError;
          throw new Error(`No provider endpoint configured for model "${activeModel}"`);
        }
        currentResolvedModel = resolvedModel;
        lastWarmEndpoint = { ep: endpoint, model: resolvedModel };

        let totalInput = 0;
        let totalOutput = 0;
        let totalCacheRead = 0;
        let totalCostUsd = 0;
        let hasKnownCost = false;
        let fullText = '';
        let turnReactiveCompactionCount = 0;
        const MAX_PROACTIVE_COMPACTIONS_PER_TURN = 2;
        let turnProactiveCompactionCount = 0;
        let proactiveCompactionSuppressedThisTurn = false;
        let completionRepairsUsed = 0;
        let pendingRepairContext: string | undefined;
        let needsSemanticRepairSeparator = false;
        let toolsExecutedThisTurn = false;
        let toolRoundsExecuted = 0;
        let hitToolRoundLimit = false;
        const rawMaxRounds = typeof this.options.maxToolRounds === 'function'
          ? this.options.maxToolRounds()
          : this.options.maxToolRounds;
        const maxRounds = normalizeMaxToolRounds(rawMaxRounds);
        const failedModelsThisTurn = new Set<string>();
        const toolErrorBreaker = new ConsecutiveErrorBreaker();

        const appendFullText = (chunk: string): void => {
          if (!chunk) return;
          if (needsSemanticRepairSeparator) {
            if (fullText.length > 0 && !/\s$/.test(fullText)) {
              fullText += '\n\n';
            }
            needsSemanticRepairSeparator = false;
          }
          fullText += chunk;
        };

        const accountRoundUsage = (
          usage: NonNullable<ParsedLlmResponse['usage']>,
          modelForCost: string,
          wireMsgCount: number,
          mutationSeq: number,
          endpointForCost: NativeProviderEndpoint = endpoint!,
        ): void => {
          const roundCacheRead = usage.cacheReadTokens ?? 0;
          const roundCacheWrite = usage.cacheWriteTokens ?? 0;
          const roundCacheWriteLong = usage.cacheWriteLongTokens ?? 0;
          const roundFreshInput = Math.max(0, usage.inputTokens - roundCacheRead - roundCacheWrite);
          const roundCost = usage.costUsd ?? (
            endpointForCost.localOnly
              ? undefined
              : providerCostOrFallback(modelForCost, {
                  inputTokens: roundFreshInput,
                  outputTokens: usage.outputTokens,
                  cacheReadTokens: roundCacheRead,
                  cacheWriteTokens: roundCacheWrite,
                  cacheWriteLongTokens: roundCacheWriteLong,
                }, { localProviderIds: this.getLocalProviderIds() })
          );
          totalInput += usage.inputTokens;
          totalOutput += usage.outputTokens;
          totalCacheRead += roundCacheRead;
          if (roundCost !== undefined) {
            totalCostUsd += roundCost;
            sessionSpendUsd += roundCost;
            hasKnownCost = true;
          }
          this.contextWindows.recordAcceptedInputTokens(modelForCost, usage.inputTokens);
          compactionManager.recordReportedUsage(usage.inputTokens, wireMsgCount, mutationSeq);
          const hitSample = {
            inputTokens: roundFreshInput,
            cacheReadTokens: roundCacheRead,
            cacheWriteTokens: roundCacheWrite,
            cacheWriteLongTokens: roundCacheWriteLong,
          };
          sessionCacheHits.recordTurn(hitSample);
          this.cacheHits.recordTurn(hitSample);
          try {
            callbacks.onUsage?.({
              inputTokens: totalInput,
              outputTokens: totalOutput,
              cacheReadTokens: totalCacheRead,
              ...(hasKnownCost ? { costUsd: totalCostUsd } : {}),
            });
          } catch {
            /* isolate observer callback errors */
          }
        };

        const providerIdFor = (mdl: string, ep: NativeProviderEndpoint): string =>
          normalizeHealthProviderKey(parseProviderModel(mdl, this.getCustomProviderIds()).provider ?? ep.kind);

        let lastRoundLiveTools: readonly CoreToolDefinition[] | undefined;
        const resolveWireToolsAndEmitDelta = (): readonly CoreToolDefinition[] => {
          const liveTools = listDirectWireTools();
          lastRoundLiveTools = liveTools;
          if (!preservePrefixCache || !turnOneCompleted || !pinnedWireTools) {
            return liveTools;
          }
          const liveNames = liveTools.map((t) => t.name);
          const delta = computeToolLoadoutDelta(lastToolNames, liveNames);
          if (delta.changed) {
            const pinnedNames = new Set(pinnedWireTools.map((t) => t.name));
            const addedDefs = liveTools
              .filter((t) => !pinnedNames.has(t.name))
              .sort((a, b) => a.name.localeCompare(b.name));
            if (addedDefs.length > 0) {
              pinnedWireTools.push(...addedDefs);
            }
            history.push({
              id: nextMessageId(),
              role: 'user',
              content: formatToolLoadoutDeltaNotice(delta, liveTools),
            });
            lastToolNames = liveNames;
            try {
              this.options.onToolLoadoutDelta?.({
                sessionId: sessionOpts.sessionId,
                toolsAdded: delta.toolsAdded,
                toolsRemoved: delta.toolsRemoved,
              });
            } catch {
              // Isolate observer callback errors
            }
          }
          return [...pinnedWireTools];
        };

        const invokeWithEndpoint = async (
          ep: NativeProviderEndpoint,
          mdl: string,
          msgs: readonly ConversationMessage[],
          toolList: readonly CoreToolDefinition[],
          cbs: { readonly onDelta: (delta: string) => void; readonly onThinkingDelta?: ((d: string) => void) | undefined },
          extra?: {
            readonly noCacheWrite?: boolean | undefined;
            readonly canRetry?: (() => boolean) | undefined;
            readonly signal?: AbortSignal | undefined;
            readonly slotId?: string | undefined;
          },
        ): Promise<ParsedLlmResponse> => {
          const customProviderIds = this.getCustomProviderIds();
          const provId = parseProviderModel(mdl, customProviderIds).provider ?? ep.kind;
          const normProvId = normalizeHealthProviderKey(provId);
          const extraSecrets = this.getEffectiveSecretValues();
          const canRotateSlot = Boolean(
            extra?.slotId && this.credentialPool?.hasAlternateHealthySlot(normProvId, extra.slotId),
          );
          const baseRetry = canRotateSlot ? { ...retryOpts, maxRetries: 0 } : retryOpts;
          const effectiveRetryOpts = extra?.canRetry ? { ...baseRetry, canRetry: extra.canRetry } : baseRetry;
          const callSignal = extra?.signal ?? localAbort.signal;
          const epWithSession: NativeProviderEndpoint = ep.kind === 'openai-responses'
            ? { ...ep, headers: { ...(ep.headers ?? {}), session_id: sessionOpts.sessionId } }
            : ep;
          const runWireCall = (): Promise<ParsedLlmResponse> => {
            if (epWithSession.kind === 'anthropic') {
              return callAnthropic(
                epWithSession,
                mdl,
                msgs,
                toolList,
                cbs,
                callSignal,
                fetchImpl,
                reasoningEffort,
                effectiveRetryOpts,
                {
                  config: this.options.cacheConfig,
                  recentCacheHitRate: sessionCacheHits.getMetrics().turnsRecorded > 0 ? sessionCacheHits.getHitRate() : undefined,
                  noCacheWrite: extra?.noCacheWrite,
                  providerId: provId,
                  customProviderIds,
                },
                extraSecrets,
              );
            }
            if (epWithSession.kind === 'google') {
              return callGemini(
                epWithSession,
                mdl,
                msgs,
                toolList,
                cbs,
                callSignal,
                fetchImpl,
                reasoningEffort,
                effectiveRetryOpts,
                extra?.noCacheWrite ? undefined : this.geminiCache,
                extraSecrets,
                customProviderIds,
              );
            }
            if (epWithSession.kind === 'openai-responses') {
              return callOpenAiResponses(
                epWithSession,
                mdl,
                msgs,
                toolList,
                cbs,
                callSignal,
                fetchImpl,
                reasoningEffort,
                effectiveRetryOpts,
                { noCacheWrite: extra?.noCacheWrite, customProviderIds },
                extraSecrets,
              );
            }
            return callOpenAiCompatible(
              epWithSession,
              mdl,
              msgs,
              toolList,
              cbs,
              callSignal,
              fetchImpl,
              reasoningEffort,
              effectiveRetryOpts,
              { noCacheWrite: extra?.noCacheWrite, sessionId: sessionOpts.sessionId, providerId: provId, customProviderIds },
              extraSecrets,
            );
          };
          return withResponseObserver({
            onHeaders: (headers, status) => {
              const limits = this.rateLimitTracker.recordResponseHeaders(normProvId, headers, status, extra?.slotId);
              if (limits) {
                try { callbacks.onUsageLimitsUpdate?.(limits); } catch { /* isolate observer errors */ }
              }
            },
            onPiece: callbacks.onSignOfLife,
          }, runWireCall);
        };

        const extractPoolHttpFailure = (err: unknown) =>
          err instanceof ProviderHttpError
            ? { statusCode: err.statusCode, retryAfterMs: err.retryAfterMs, message: err.message }
            : null;

        for (let round = 0; round < maxRounds; round += 1) {
            let roundContextOverflowRetried = false;
            const activeRepairContext = pendingRepairContext;
            pendingRepairContext = undefined;

            if (localAbort.signal.aborted) {
              rollbackPendingUserTurn();
              return {
                content: fullText,
                cancelled: true,
                usage: {
                  inputTokens: totalInput,
                  outputTokens: totalOutput,
                  cacheReadTokens: totalCacheRead,
                  ...(hasKnownCost ? { costUsd: totalCostUsd } : {}),
                },
              };
            }
            if (steerQueue.length > 0) {
              const steerText = steerQueue.splice(0, steerQueue.length).join('\n');
              history.push({
                id: nextMessageId(),
                turnMessageId: turnAssistantMessageId,
                role: 'user',
                content: `[Steer]: ${steerText}`,
              });
            }

            // Proactive CompactionManager check against learned/catalog context window
            const resolvedWindow = this.contextWindows.resolve(resolvedModel).tokens;
            const currentEstimatedTokens = compactionManager.getEffectiveTokens(history as readonly CompactableMessage[]).tokens;
            const rawAutoCompactThreshold = typeof this.options.autoCompactThresholdPercent === 'function'
              ? this.options.autoCompactThresholdPercent()
              : this.options.autoCompactThresholdPercent;
            const autoCompactThresholdPercent = normalizeAutoCompactThresholdPercent(rawAutoCompactThreshold);
            const autoDecision = shouldAutoCompact({
              currentTokens: currentEstimatedTokens,
              contextWindow: resolvedWindow,
              ...(autoCompactThresholdPercent !== undefined ? { thresholdPercent: autoCompactThresholdPercent } : {}),
            });
            const projectedForCharCheck = compactionManager.projectMessages(history);
            const charBudgetExceeded = explicitMaxChars !== undefined
              && projectedForCharCheck.reduce((sum, m) => sum + m.content.length, 0) > explicitMaxChars;
            if (
              !proactiveCompactionSuppressedThisTurn
              && turnProactiveCompactionCount < MAX_PROACTIVE_COMPACTIONS_PER_TURN
              && (autoDecision.shouldCompact || charBudgetExceeded)
            ) {
              const nonSystemCount = history.filter((m) => m.role !== 'system').length;
              const routed = routeCompactionStrategy({
                contextWindow: resolvedWindow,
                messageCount: nonSystemCount,
              });
              if (routed) {
                let compactionAllowed = true;
                if (this.options.onPreCompact) {
                  try {
                    const racedPre = await raceHookWithAbort(
                      Promise.resolve(this.options.onPreCompact({
                        sessionId: sessionOpts.sessionId,
                        strategy: routed.strategy,
                        trigger: routed.trigger,
                        messageCount: history.length,
                        signal: localAbort.signal,
                      })),
                      localAbort.signal,
                    );
                    if (racedPre.aborted || localAbort.signal.aborted) {
                      rollbackPendingUserTurn();
                      return {
                        content: fullText,
                        cancelled: true,
                        usage: {
                          inputTokens: totalInput,
                          outputTokens: totalOutput,
                          cacheReadTokens: totalCacheRead,
                          ...(hasKnownCost ? { costUsd: totalCostUsd } : {}),
                        },
                      };
                    }
                    if (!racedPre.value.allow) compactionAllowed = false;
                  } catch {
                    compactionAllowed = false;
                  }
                }
                if (!compactionAllowed) {
                  proactiveCompactionSuppressedThisTurn = true;
                } else {
                  const messagesBefore = history.length;
                  const preCompactContextEdits = compactionManager.getContextEdits();
                  try {
                    const outcome = await compactionManager.run({
                      messages: history as readonly CompactableMessage[],
                      strategy: routed.strategy,
                      trigger: routed.trigger,
                      preferDistiller: this.options.preferDistillerCompaction,
                      judgmentPort: resolveJudgmentPort(),
                      trackedModifiedFiles: [...trackedModifiedFiles],
                      trackedReadFiles: [...trackedReadFiles],
                      signal: localAbort.signal,
                      beforeCommit: async (compacted) => assertFilesAreWhole(compacted),
                      callDistiller: this.options.preferDistillerCompaction
                        ? async (distillReq) => {
                            const dRes = await invokeWithEndpoint(
                              endpoint!,
                              resolvedModel,
                              [
                                { role: 'system', content: distillReq.systemPrompt },
                                { role: 'user', content: distillReq.transcript },
                              ],
                              [],
                              { onDelta: () => {} },
                              {
                                noCacheWrite: true,
                                slotId: activePoolSlotId,
                                ...(distillReq.signal ? { signal: distillReq.signal } : {}),
                              },
                            );
                            if (dRes.usage) {
                              const dCacheRead = dRes.usage.cacheReadTokens ?? 0;
                              const dCacheWrite = dRes.usage.cacheWriteTokens ?? 0;
                              const dCacheWriteLong = dRes.usage.cacheWriteLongTokens ?? 0;
                              const dFreshInput = Math.max(0, dRes.usage.inputTokens - dCacheRead - dCacheWrite);
                              const dCost = dRes.usage.costUsd ?? (
                                endpoint!.localOnly
                                  ? undefined
                                  : providerCostOrFallback(resolvedModel, {
                                      inputTokens: dFreshInput,
                                      outputTokens: dRes.usage.outputTokens,
                                      cacheReadTokens: dCacheRead,
                                      cacheWriteTokens: dCacheWrite,
                                      cacheWriteLongTokens: dCacheWriteLong,
                                    }, { localProviderIds: this.getLocalProviderIds() })
                              );
                              totalInput += dRes.usage.inputTokens;
                              totalOutput += dRes.usage.outputTokens;
                              totalCacheRead += dCacheRead;
                              if (dCost !== undefined) {
                                totalCostUsd += dCost;
                                sessionSpendUsd += dCost;
                                hasKnownCost = true;
                              }
                              try {
                                callbacks.onUsage?.({
                                  inputTokens: totalInput,
                                  outputTokens: totalOutput,
                                  cacheReadTokens: totalCacheRead,
                                  ...(hasKnownCost ? { costUsd: totalCostUsd } : {}),
                                });
                              } catch {
                                /* isolate observer callback errors */
                              }
                            }
                            return dRes.text;
                          }
                        : undefined,
                    });
                    if (localAbort.signal.aborted) {
                      compactionManager.restoreContextEdits(preCompactContextEdits);
                      rollbackPendingUserTurn();
                      return {
                        content: fullText,
                        cancelled: true,
                        usage: {
                          inputTokens: totalInput,
                          outputTokens: totalOutput,
                          cacheReadTokens: totalCacheRead,
                          ...(hasKnownCost ? { costUsd: totalCostUsd } : {}),
                        },
                      };
                    }
                    turnProactiveCompactionCount += 1;
                    const preCompactState = !assistantCommitted
                      ? {
                          history: [...history],
                          contextEdits: [...preCompactContextEdits],
                          userTurnBookmark,
                          turnBookmarks: [...turnBookmarks],
                          turnToolSnapshots: [...turnToolSnapshots],
                        }
                      : undefined;
                    history.splice(0, history.length, ...(outcome.messages as ConversationMessage[]));
                    resetBookmarksAfterCompaction(preCompactState);
                    // If post-compaction tokens STILL exceed the proactive threshold, suppress further
                    // proactive compaction this turn so tool rounds don't thrash the handoff repeatedly.
                    const postCompactTokens = compactionManager.getEffectiveTokens(history as readonly CompactableMessage[]).tokens;
                    if (
                      shouldAutoCompact({
                        currentTokens: postCompactTokens,
                        contextWindow: resolvedWindow,
                        ...(autoCompactThresholdPercent !== undefined ? { thresholdPercent: autoCompactThresholdPercent } : {}),
                      }).shouldCompact
                    ) {
                      proactiveCompactionSuppressedThisTurn = true;
                    }
                    if (this.options.onPostCompact) {
                      await raceHookWithAbort(
                        Promise.resolve(this.options.onPostCompact({
                          sessionId: sessionOpts.sessionId,
                          strategy: routed.strategy,
                          trigger: routed.trigger,
                          messagesBefore,
                          messagesAfter: history.length,
                          ...(outcome.snapshot?.snapshotId ? { snapshotId: outcome.snapshot.snapshotId } : {}),
                          signal: localAbort.signal,
                        })).catch(() => {}),
                        localAbort.signal,
                      );
                      if (localAbort.signal.aborted) {
                        rollbackPendingUserTurn();
                        return {
                          content: fullText,
                          cancelled: true,
                          usage: {
                            inputTokens: totalInput,
                            outputTokens: totalOutput,
                            cacheReadTokens: totalCacheRead,
                            ...(hasKnownCost ? { costUsd: totalCostUsd } : {}),
                          },
                        };
                      }
                    }
                  } catch (compactErr) {
                    if (localAbort.signal.aborted || isAbortLikeError(compactErr, localAbort.signal)) {
                      rollbackPendingUserTurn();
                      return {
                        content: fullText,
                        cancelled: true,
                        usage: {
                          inputTokens: totalInput,
                          outputTokens: totalOutput,
                          cacheReadTokens: totalCacheRead,
                          ...(hasKnownCost ? { costUsd: totalCostUsd } : {}),
                        },
                      };
                    }
                    // Fallback mechanical trim on PROJECTED history (preserving context_edit omissions/rewrites)
                    // only when explicit maxContextChars is exceeded and NOT a semantic quality floor rejection
                    if (explicitMaxChars !== undefined && charBudgetExceeded && !(compactErr instanceof CompactionQualityError)) {
                      turnProactiveCompactionCount += 1;
                      const fallbackContextEdits = compactionManager.getContextEdits();
                      const preCompactState = !assistantCommitted
                        ? {
                            history: [...history],
                            contextEdits: fallbackContextEdits.length > 0 ? [...fallbackContextEdits] : [...preCompactContextEdits],
                            userTurnBookmark,
                            turnBookmarks: [...turnBookmarks],
                            turnToolSnapshots: [...turnToolSnapshots],
                          }
                        : undefined;
                      const projectedBeforeFallback = compactionManager.projectMessages(history);
                      const fallbackCompacted = compactConversationHistory(projectedBeforeFallback, explicitMaxChars);
                      history.splice(0, history.length, ...fallbackCompacted);
                      compactionManager.clearContextEdits();
                      compactionManager.invalidateCachedUsage('compaction');
                      resetBookmarksAfterCompaction(preCompactState);
                      if (this.options.onPostCompact) {
                        await raceHookWithAbort(
                          Promise.resolve(this.options.onPostCompact({
                            sessionId: sessionOpts.sessionId,
                            strategy: routed.strategy,
                            trigger: routed.trigger,
                            messagesBefore,
                            messagesAfter: history.length,
                            signal: localAbort.signal,
                          })).catch(() => {}),
                          localAbort.signal,
                        );
                        if (localAbort.signal.aborted) {
                          rollbackPendingUserTurn();
                          return {
                            content: fullText,
                            cancelled: true,
                            usage: {
                              inputTokens: totalInput,
                              outputTokens: totalOutput,
                              cacheReadTokens: totalCacheRead,
                              ...(hasKnownCost ? { costUsd: totalCostUsd } : {}),
                            },
                          };
                        }
                      }
                    } else if (compactErr instanceof NothingToCompactError || compactErr instanceof CompactionQualityError) {
                      proactiveCompactionSuppressedThisTurn = true;
                    } else {
                      proactiveCompactionSuppressedThisTurn = true;
                    }
                  }
                }
              }
            }

            if (callbacks.holdsFiles && !assistantCommitted) {
              // Some local models cut off in silence what they cannot take.
              const tooLarge = tooLargeWithFiles();
              if (tooLarge.isCertain) throw tooLarge;
            }
            const tools = resolveWireToolsAndEmitDelta();
            const wireHistory = compactionManager.projectMessages(history);
            let activeWireMessageCount = wireHistory.length;
            let preCallMutationSeq = compactionManager.getMutationSeq();
            let deliveredOutput = false;
            let emittedSemanticSepThisRound = false;
            const llmCallbacks = {
              onDelta: (delta: string) => {
                if (delta) {
                  if (needsSemanticRepairSeparator && !emittedSemanticSepThisRound && fullText.length > 0 && !/\s$/.test(fullText)) {
                    emittedSemanticSepThisRound = true;
                    callbacks.onDelta('\n\n');
                  }
                  deliveredOutput = true;
                }
                callbacks.onDelta(delta);
              },
              onThinkingDelta: callbacks.onThinkingDelta
                ? (delta: string) => {
                    if (delta) deliveredOutput = true;
                    callbacks.onThinkingDelta?.(delta);
                  }
                : undefined,
            };

            let res: ParsedLlmResponse;
            let recoveredUsageAccounted = false;
            try {
              res = await invokeWithEndpoint(endpoint, resolvedModel, wireHistory, tools, llmCallbacks, {
                canRetry: () => !deliveredOutput,
                slotId: activePoolSlotId,
              });
              const okProv = providerIdFor(resolvedModel, endpoint);
              if (activePoolSlotId) this.credentialPool?.recordSuccess(okProv, activePoolSlotId);
              this.providerHealth.recordCallOutcome(okProv);
              errorBreaker.recordSuccess();
            } catch (primaryErr) {
              if (isAbortLikeError(primaryErr, localAbort.signal)) {
                rollbackPendingUserTurn();
                throw primaryErr;
              }
              const resolvedProvider = parseProviderModel(resolvedModel, this.getCustomProviderIds()).provider;
              const primaryProv = normalizeHealthProviderKey(resolvedProvider ?? endpoint.kind);
              let recoveredFromPrimary: ParsedLlmResponse | undefined;
              let effectivePrimaryErr: unknown = primaryErr;

              // 0. Per-provider credential pool instant rotation on HTTP 429/401/403 BEFORE fallbackModels
              const primaryRot: RotateEndpointPoolSlotResult<NativeProviderEndpoint, ParsedLlmResponse> = await rotateEndpointPoolSlot({
                pool: this.credentialPool, sessionId: sessionOpts.sessionId, providerId: primaryProv,
                slotId: activePoolSlotId, initialEp: endpoint, initialErr: effectivePrimaryErr,
                signal: localAbort.signal, isOutputDelivered: () => deliveredOutput, extractHttpFailure: extractPoolHttpFailure,
                invokeEndpoint: (ep, slotId) => invokeWithEndpoint(ep, resolvedModel, wireHistory, tools, llmCallbacks, { canRetry: () => !deliveredOutput, slotId }),
              });
              endpoint = primaryRot.ep;
              activePoolSlotId = primaryRot.slotId;
              if (primaryRot.recovered) {
                lastWarmEndpoint = { ep: endpoint, model: resolvedModel };
                recoveredFromPrimary = primaryRot.recovered;
                this.providerHealth.recordCallOutcome(primaryProv);
                errorBreaker.recordSuccess();
              } else {
                effectivePrimaryErr = primaryRot.err;
              }
              if (localAbort.signal.aborted && !isAbortLikeError(effectivePrimaryErr)) {
                effectivePrimaryErr = localAbort.signal.reason instanceof Error
                  ? localAbort.signal.reason
                  : Object.assign(new Error('Request aborted'), { name: 'AbortError' });
              }

              // 1a. OpenAI Codex 401/403 post-rejection token refresh backstop (single retry)
              if (
                !recoveredFromPrimary
                && !deliveredOutput
                && !this.options.resolveEndpoint?.(resolvedModel)
                && resolvedProvider === 'openai-codex'
                && primaryErr instanceof ProviderHttpError
                && (primaryErr.statusCode === 401 || primaryErr.statusCode === 403)
                && endpoint.apiKey
              ) {
                const refreshToken = await lookupCredentialAsync(
                  'OPENAI_CODEX_REFRESH_TOKEN',
                  env,
                  this.options.secretResolverAsync,
                  this.options.secretResolver,
                );
                try {
                  const refreshed = await this.codexAuth.refreshAfterRejection(
                    endpoint.apiKey,
                    {
                      accessToken: endpoint.apiKey,
                      ...(refreshToken ? { refreshToken } : {}),
                    },
                    localAbort.signal,
                  );
                  if (refreshed.status === 'refreshed') {
                    const accountId = extractChatGptAccountId(refreshed.bundle.accessToken);
                    endpoint = {
                      ...endpoint,
                      apiKey: refreshed.bundle.accessToken,
                      headers: {
                        ...(endpoint.headers ?? {}),
                        ...(accountId ? { 'chatgpt-account-id': accountId } : {}),
                      },
                    };
                    lastWarmEndpoint = { ep: endpoint, model: resolvedModel };
                    try {
                      recoveredFromPrimary = await invokeWithEndpoint(endpoint, resolvedModel, wireHistory, tools, llmCallbacks, {
                        canRetry: () => !deliveredOutput,
                      });
                      this.providerHealth.recordCallOutcome(primaryProv);
                      errorBreaker.recordSuccess();
                    } catch (retryErr) {
                      effectivePrimaryErr = retryErr;
                    }
                  } else if (refreshed.status === 'session-dead') {
                    effectivePrimaryErr = new ProviderHttpError(refreshed.reason, { statusCode: 401 });
                  }
                } catch (refreshErr) {
                  effectivePrimaryErr = refreshErr;
                }
                if (localAbort.signal.aborted && !isAbortLikeError(effectivePrimaryErr)) {
                  effectivePrimaryErr = localAbort.signal.reason instanceof Error
                    ? localAbort.signal.reason
                    : Object.assign(new Error('Request aborted'), { name: 'AbortError' });
                }
              } else if (
                // 1b. Anthropic Vertex 401 token invalidation + single refresh retry
                !recoveredFromPrimary
                && !deliveredOutput
                && !this.options.resolveEndpoint?.(resolvedModel)
                && resolvedProvider === 'anthropic-vertex'
                && primaryErr instanceof ProviderHttpError
                && primaryErr.statusCode === 401
              ) {
                this.vertexAuth.invalidate();
                let refreshedEp: NativeProviderEndpoint | undefined;
                try {
                  refreshedEp = (await this.resolveLiveEndpoint(resolvedModel, env, fetchImpl, localAbort.signal))?.ep;
                } catch (refreshErr) {
                  if (isAbortLikeError(refreshErr, localAbort.signal)) {
                    effectivePrimaryErr = refreshErr;
                  }
                }
                if (!localAbort.signal.aborted && refreshedEp?.apiKey && refreshedEp.apiKey !== endpoint.apiKey) {
                  endpoint = refreshedEp;
                  lastWarmEndpoint = { ep: endpoint, model: resolvedModel };
                  try {
                    recoveredFromPrimary = await invokeWithEndpoint(endpoint, resolvedModel, wireHistory, tools, llmCallbacks, {
                      canRetry: () => !deliveredOutput,
                    });
                    this.providerHealth.recordCallOutcome(primaryProv);
                    errorBreaker.recordSuccess();
                  } catch (retryErr) {
                    effectivePrimaryErr = retryErr;
                  }
                }
                if (localAbort.signal.aborted && !isAbortLikeError(effectivePrimaryErr)) {
                  effectivePrimaryErr = localAbort.signal.reason instanceof Error
                    ? localAbort.signal.reason
                    : Object.assign(new Error('Request aborted'), { name: 'AbortError' });
                }
              } else if (
                // 1c. GitHub Copilot 401 session token invalidation + single refresh retry
                !recoveredFromPrimary
                && !deliveredOutput
                && !this.options.resolveEndpoint?.(resolvedModel)
                && resolvedProvider === 'github-copilot'
                && primaryErr instanceof ProviderHttpError
                && primaryErr.statusCode === 401
              ) {
                this.copilotAuth.invalidate();
                let refreshedEp: NativeProviderEndpoint | undefined;
                try {
                  refreshedEp = (await this.resolveLiveEndpoint(resolvedModel, env, fetchImpl, localAbort.signal))?.ep;
                } catch (refreshErr) {
                  if (isAbortLikeError(refreshErr, localAbort.signal)) {
                    effectivePrimaryErr = refreshErr;
                  }
                }
                if (!localAbort.signal.aborted && refreshedEp?.apiKey && refreshedEp.apiKey !== endpoint.apiKey) {
                  endpoint = refreshedEp;
                  lastWarmEndpoint = { ep: endpoint, model: resolvedModel };
                  try {
                    recoveredFromPrimary = await invokeWithEndpoint(endpoint, resolvedModel, wireHistory, tools, llmCallbacks, {
                      canRetry: () => !deliveredOutput,
                    });
                    this.providerHealth.recordCallOutcome(primaryProv);
                    errorBreaker.recordSuccess();
                  } catch (retryErr) {
                    effectivePrimaryErr = retryErr;
                  }
                }
                if (localAbort.signal.aborted && !isAbortLikeError(effectivePrimaryErr)) {
                  effectivePrimaryErr = localAbort.signal.reason instanceof Error
                    ? localAbort.signal.reason
                    : Object.assign(new Error('Request aborted'), { name: 'AbortError' });
                }
              }

              // 2. Reactive HTTP 400/413/422 context-length error learning + atomic compaction retry (only mutate history after retry succeeds)
              let isContextLimitFailure = isContextSizeExceededError(effectivePrimaryErr);
              if (
                !isContextLimitFailure
                && !recoveredFromPrimary
                && !deliveredOutput
                && !localAbort.signal.aborted
                && effectivePrimaryErr instanceof ProviderHttpError
                && CONTEXT_REFUSAL_STATUSES.has(effectivePrimaryErr.statusCode)
                && resolveJudgmentPort() !== undefined
              ) {
                const limitEval = await this.evaluateModelLimits({
                  status: effectivePrimaryErr.statusCode,
                  body: effectivePrimaryErr.body || effectivePrimaryErr.message,
                  signal: localAbort.signal,
                });
                if (limitEval.failureKind === 'context_limit') {
                  isContextLimitFailure = true;
                }
              }
              if (
                !recoveredFromPrimary
                && !deliveredOutput
                && !localAbort.signal.aborted
                && isContextLimitFailure
                && !roundContextOverflowRetried
                && turnReactiveCompactionCount < 3
              ) {
                roundContextOverflowRetried = true;
                turnReactiveCompactionCount += 1;
                const errText = effectivePrimaryErr instanceof ProviderHttpError
                  ? `${effectivePrimaryErr.message} ${effectivePrimaryErr.body}`
                  : (effectivePrimaryErr instanceof Error ? effectivePrimaryErr.message : String(effectivePrimaryErr));
                const statedLimit = extractStatedContextLimit(errText);
                if (statedLimit !== null) {
                  this.contextWindows.recordContextWindowRejection(resolvedModel, statedLimit);
                }
                try {
                  let reactiveAllowed = true;
                  if (this.options.onPreCompact) {
                    try {
                      const racedPre = await raceHookWithAbort(
                        Promise.resolve(this.options.onPreCompact({
                          sessionId: sessionOpts.sessionId,
                          strategy: 'reactive',
                          trigger: 'prompt_too_long',
                          messageCount: history.length,
                          signal: localAbort.signal,
                        })),
                        localAbort.signal,
                      );
                      if (racedPre.aborted || localAbort.signal.aborted) {
                        rollbackPendingUserTurn();
                        return {
                          content: fullText,
                          cancelled: true,
                          usage: {
                            inputTokens: totalInput,
                            outputTokens: totalOutput,
                            cacheReadTokens: totalCacheRead,
                            ...(hasKnownCost ? { costUsd: totalCostUsd } : {}),
                          },
                        };
                      }
                      if (!racedPre.value.allow) reactiveAllowed = false;
                    } catch {
                      reactiveAllowed = false;
                    }
                  }
                  if (reactiveAllowed) {
                    const messagesBefore = history.length;
                    const preReactiveContextEdits = compactionManager.getContextEdits();
                    const retryEndpoint = endpoint;
                    let retryResponse: ParsedLlmResponse | undefined;
                    const reactiveOutcome = await compactionManager.run({
                      messages: history as readonly CompactableMessage[],
                      strategy: 'reactive',
                      trigger: 'prompt_too_long',
                      judgmentPort: resolveJudgmentPort(),
                      trackedModifiedFiles: [...trackedModifiedFiles],
                      trackedReadFiles: [...trackedReadFiles],
                      signal: localAbort.signal,
                      beforeCommit: async (compacted) => {
                        assertFilesAreWhole(compacted);
                        retryResponse = await invokeWithEndpoint(
                          retryEndpoint,
                          resolvedModel,
                          compacted as ConversationMessage[],
                          tools,
                          llmCallbacks,
                          {
                            canRetry: () => !deliveredOutput,
                            slotId: activePoolSlotId,
                          },
                        );
                      },
                    });
                    const compactedMessages = reactiveOutcome.messages as ConversationMessage[];
                    const preCompactState = !assistantCommitted
                      ? {
                          history: [...history],
                          contextEdits: [...preReactiveContextEdits],
                          userTurnBookmark,
                          turnBookmarks: [...turnBookmarks],
                          turnToolSnapshots: [...turnToolSnapshots],
                        }
                      : undefined;
                    recoveredFromPrimary = retryResponse;
                    history.splice(0, history.length, ...compactedMessages);
                    activeWireMessageCount = compactedMessages.length;
                    preCallMutationSeq = compactionManager.getMutationSeq();
                    resetBookmarksAfterCompaction(preCompactState);
                    this.providerHealth.recordCallOutcome(primaryProv);
                    errorBreaker.recordSuccess();
                    if (retryResponse?.usage) {
                      accountRoundUsage(retryResponse.usage, resolvedModel, activeWireMessageCount, preCallMutationSeq);
                      recoveredUsageAccounted = true;
                    }
                    if (this.options.onPostCompact) {
                      await raceHookWithAbort(
                        Promise.resolve(this.options.onPostCompact({
                          sessionId: sessionOpts.sessionId,
                          strategy: 'reactive',
                          trigger: 'prompt_too_long',
                          messagesBefore,
                          messagesAfter: history.length,
                          ...(reactiveOutcome.snapshot?.snapshotId ? { snapshotId: reactiveOutcome.snapshot.snapshotId } : {}),
                          signal: localAbort.signal,
                        })).catch(() => {}),
                        localAbort.signal,
                      );
                      if (localAbort.signal.aborted) {
                        if (retryResponse && retryResponse.text.length > 0) {
                          appendFullText(retryResponse.text);
                          history.push({
                            id: turnAssistantMessageId,
                            turnMessageId: turnAssistantMessageId,
                            role: 'assistant',
                            content: retryResponse.text,
                            ...(retryResponse.thinkingBlocks && retryResponse.thinkingBlocks.length > 0
                              ? { thinkingBlocks: retryResponse.thinkingBlocks }
                              : {}),
                          });
                          assistantCommitted = true;
                          pendingRepairUserMessageId = undefined;
                        } else {
                          rollbackPendingUserTurn();
                        }
                        return {
                          content: fullText,
                          cancelled: true,
                          usage: {
                            inputTokens: totalInput,
                            outputTokens: totalOutput,
                            cacheReadTokens: totalCacheRead,
                            ...(hasKnownCost ? { costUsd: totalCostUsd } : {}),
                          },
                        };
                      }
                    }
                  }
                } catch (reactiveErr) {
                  if (isAbortLikeError(reactiveErr, localAbort.signal)) {
                    rollbackPendingUserTurn();
                    throw reactiveErr;
                  }
                  if (reactiveErr instanceof ProviderHttpError || reactiveErr instanceof MessageTooLargeError) {
                    effectivePrimaryErr = reactiveErr;
                  }
                }
              }

              if (recoveredFromPrimary) {
                res = recoveredFromPrimary;
              } else {
                if (isAbortLikeError(effectivePrimaryErr, localAbort.signal)) {
                  rollbackPendingUserTurn();
                  throw effectivePrimaryErr;
                }
                this.providerHealth.recordCallOutcome(primaryProv, effectivePrimaryErr);
                failedModelsThisTurn.add(resolvedModel);
                const pendingFallbacks = deliveredOutput
                  ? []
                  : candidateModels.filter((m) => m !== resolvedModel && !failedModelsThisTurn.has(m));
                const pickNextFallback = (): string | undefined => {
                  if (pendingFallbacks.length === 0) return undefined;
                  const customIds = this.getCustomProviderIds();
                  const healthyIdx = pendingFallbacks.findIndex((cand) => {
                    const rawProv = parseProviderModel(cand, customIds).provider ?? inferProviderFamily(cand);
                    const candProv = rawProv ? normalizeHealthProviderKey(rawProv) : undefined;
                    return candProv ? this.providerHealth.getProviderStatus(candProv) === undefined : true;
                  });
                  const idx = healthyIdx >= 0 ? healthyIdx : 0;
                  return pendingFallbacks.splice(idx, 1)[0];
                };
                let recovered: ParsedLlmResponse | undefined;
                const fallbackErrors: string[] = [];
                for (let fbModel = pickNextFallback(); fbModel !== undefined; fbModel = pickNextFallback()) {
                  if (localAbort.signal.aborted || deliveredOutput) break;
                  let fbResolved: { readonly ep: NativeProviderEndpoint; readonly fromCustomResolver: boolean } | undefined;
                  try {
                    fbResolved = await this.resolveLiveEndpoint(fbModel, env, fetchImpl, localAbort.signal);
                  } catch (fbEpErr) {
                    if (isAbortLikeError(fbEpErr, localAbort.signal)) {
                      rollbackPendingUserTurn();
                      throw fbEpErr;
                    }
                  }
                  if (localAbort.signal.aborted) {
                    rollbackPendingUserTurn();
                    throw (localAbort.signal.reason instanceof Error
                      ? localAbort.signal.reason
                      : Object.assign(new Error('Request aborted'), { name: 'AbortError' }));
                  }
                  if (!fbResolved) {
                    failedModelsThisTurn.add(fbModel);
                    fallbackErrors.push(`${fbModel}: unconfigured`);
                    continue;
                  }
                  const { ep: rawFbEp, fromCustomResolver: fbFromCustomResolver } = fbResolved;
                  const fbCustomProviders = this.loadCustomProviders();
                  const fbCustomIds = new Set(fbCustomProviders.map((p) => p.id.toLowerCase()));
                  const { ep: fbEp, slotId: fbSlotId } = bindPoolCredential(fbModel, rawFbEp, fbCustomIds);
                  const fbPrefix = parseProviderModel(fbModel, fbCustomIds).provider ?? '';
                  const fbSpec = BUILTIN_PROVIDER_MAP.get(fbPrefix) ?? fbCustomProviders.find((p) => p.id.toLowerCase() === fbPrefix);
                  const fbReady = Boolean(fbEp.apiKey) || Boolean(fbEp.awsSigV4) || fbFromCustomResolver || Boolean(fbSpec?.localOnly) || fbEp.kind === 'ollama';
                  if (!fbReady) {
                    failedModelsThisTurn.add(fbModel);
                    fallbackErrors.push(`${fbModel}: missing credentials`);
                    continue;
                  }
                  const fbProv = providerIdFor(fbModel, fbEp);
                  let activeFbEp = fbEp;
                  let activeFbSlotId = fbSlotId;
                  try {
                    recovered = await invokeWithEndpoint(activeFbEp, fbModel, wireHistory, tools, llmCallbacks, {
                      canRetry: () => !deliveredOutput,
                      slotId: activeFbSlotId,
                    });
                    if (activeFbSlotId) this.credentialPool?.recordSuccess(fbProv, activeFbSlotId);
                  } catch (fbInitialErr) {
                    const fbRot = isAbortLikeError(fbInitialErr, localAbort.signal)
                      ? { ep: activeFbEp, slotId: activeFbSlotId, err: fbInitialErr }
                      : await rotateEndpointPoolSlot({
                          pool: this.credentialPool, sessionId: sessionOpts.sessionId, providerId: fbProv,
                          slotId: activeFbSlotId, initialEp: activeFbEp, initialErr: fbInitialErr,
                          signal: localAbort.signal, isOutputDelivered: () => deliveredOutput, extractHttpFailure: extractPoolHttpFailure,
                          invokeEndpoint: (ep, slotId) => invokeWithEndpoint(ep, fbModel, wireHistory, tools, llmCallbacks, { canRetry: () => !deliveredOutput, slotId }),
                        });
                    activeFbEp = fbRot.ep;
                    activeFbSlotId = fbRot.slotId;
                    if (fbRot.recovered) {
                      recovered = fbRot.recovered;
                    } else {
                      if (isAbortLikeError(fbRot.err, localAbort.signal)) {
                        rollbackPendingUserTurn();
                        throw fbRot.err;
                      }
                      failedModelsThisTurn.add(fbModel);
                      this.providerHealth.recordCallOutcome(fbProv, fbRot.err);
                      const safeFbMsg = redactLocalText(
                        fbRot.err instanceof Error ? fbRot.err.message : String(fbRot.err),
                        this.getEffectiveSecretValues(),
                      );
                      fallbackErrors.push(`${fbModel}: ${safeFbMsg}`);
                      continue;
                    }
                  }
                  endpoint = activeFbEp;
                  activePoolSlotId = activeFbSlotId;
                  resolvedModel = fbModel;
                  currentResolvedModel = fbModel;
                  lastWarmEndpoint = { ep: activeFbEp, model: fbModel };
                  this.providerHealth.recordCallOutcome(fbProv);
                  errorBreaker.recordSuccess();
                  break;
                }
                if (!recovered) {
                  if (localAbort.signal.aborted) {
                    rollbackPendingUserTurn();
                    throw (localAbort.signal.reason instanceof Error
                      ? localAbort.signal.reason
                      : Object.assign(new Error('Request aborted'), { name: 'AbortError' }));
                  }
                  rollbackPendingUserTurn();
                  const breakerState = errorBreaker.recordAllFailed();
                  if (breakerState === 'break') {
                    throw new Error(`${CIRCUIT_BREAKER_TRIPPED}: consecutive provider error limit (${errorBreaker.consecutiveErrors}) reached`);
                  }
                  if (breakerState === 'warn') {
                    const remaining = CONSECUTIVE_ERROR_BREAK - errorBreaker.consecutiveErrors;
                    callbacks.onThinkingDelta?.(`[Provider warning: ${errorBreaker.consecutiveErrors} consecutive failures; ${remaining} more will trip the circuit breaker]`);
                  }
                  const extraSecrets = this.getEffectiveSecretValues();
                  if (fallbackErrors.length > 0) {
                    const baseMsg = redactLocalText(
                      effectivePrimaryErr instanceof Error ? effectivePrimaryErr.message : String(effectivePrimaryErr),
                      extraSecrets,
                    );
                    throw new Error(`${baseMsg} (fallbacks failed: ${fallbackErrors.join('; ')})`);
                  }
                  if (effectivePrimaryErr instanceof Error) {
                    const safePrimaryMsg = redactLocalText(effectivePrimaryErr.message, extraSecrets);
                    if (safePrimaryMsg !== effectivePrimaryErr.message) {
                      if (effectivePrimaryErr instanceof ProviderHttpError) {
                        throw new ProviderHttpError(safePrimaryMsg, {
                          statusCode: effectivePrimaryErr.statusCode,
                          body: redactLocalText(effectivePrimaryErr.body, extraSecrets),
                          ...(effectivePrimaryErr.retryAfterMs !== undefined ? { retryAfterMs: effectivePrimaryErr.retryAfterMs } : {}),
                          ...(effectivePrimaryErr.errorCode !== undefined ? { errorCode: effectivePrimaryErr.errorCode } : {}),
                        });
                      }
                      const redactedErr = new Error(safePrimaryMsg);
                      redactedErr.name = effectivePrimaryErr.name;
                      throw redactedErr;
                    }
                  }
                  throw effectivePrimaryErr;
                }
                res = recovered;
              }
            }

            if (res.usage && !recoveredUsageAccounted) {
              accountRoundUsage(res.usage, resolvedModel, activeWireMessageCount, preCallMutationSeq);
            }

            // Ensure tool call IDs are globally unique across all prior rounds in history
            // (local runtimes often reuse `call_0` on every round, which breaks Anthropic/Bedrock/Responses fallback).
            const existingToolCallIds = new Set<string>();
            for (const m of history) {
              if (m.role === 'assistant' && m.toolCalls) {
                for (const tc of m.toolCalls) {
                  if (tc.id) existingToolCallIds.add(tc.id);
                }
              } else if (m.role === 'tool' && m.toolCallId) {
                existingToolCallIds.add(m.toolCallId);
              }
            }
            const roundToolCalls = res.toolCalls.length > 0
              ? deduplicateToolCallIds(res.toolCalls, existingToolCallIds)
              : res.toolCalls;

            // Response-completion repair loop: handle truncated output (max_tokens/length), malformed tool JSON, or semantic completion defects
            const truncated = isTruncatedStopReason(res.finishReason);
            const hasMalformedToolJson = roundToolCalls.some((tc) => tc.malformedArgs === true);

            // Never execute any tool call from a length/max_tokens-truncated assistant response (avoid salvaged partial JSON args).
            // Record explicit `isError: true` error tool results for every truncated call and let the turn loop continue cleanly.
            if (truncated && roundToolCalls.length > 0) {
              toolRoundsExecuted += 1;
              appendFullText(res.text);
              history.push({
                id: nextMessageId(),
                turnMessageId: turnAssistantMessageId,
                role: 'assistant',
                content: res.text,
                ...(res.thinkingBlocks && res.thinkingBlocks.length > 0 ? { thinkingBlocks: res.thinkingBlocks } : {}),
                toolCalls: roundToolCalls.map((tc) => ({
                  id: tc.id,
                  name: tc.name,
                  arguments: JSON.stringify(tc.args),
                  ...(tc.thoughtSignature ? { thoughtSignature: tc.thoughtSignature } : {}),
                })),
              });
              assistantCommitted = true;
              pendingRepairUserMessageId = undefined;
              const truncatedResults = failToolCallsFromTruncatedMessage(roundToolCalls, res.finishReason ?? 'length');
              for (const errResult of truncatedResults) {
                // Always push paired tool result into history even if UI/hook callbacks throw or reject
                history.push({ ...errResult, turnMessageId: turnAssistantMessageId });
                try {
                  callbacks.onToolCall({
                    callId: errResult.toolCallId,
                    toolName: errResult.toolName,
                    label: `Truncated ${errResult.toolName} call rejected`,
                    status: 'error',
                    error: errResult.content,
                    startedAt: Date.now(),
                  });
                } catch {
                  // Best-effort UI notification
                }
                try {
                  const maybePromise = callbacks.onToolResult(errResult.toolCallId, 'error', undefined, errResult.content);
                  if (maybePromise && typeof (maybePromise as PromiseLike<unknown>).then === 'function') {
                    void Promise.resolve(maybePromise).catch(() => {});
                  }
                } catch {
                  // Best-effort UI notification
                }
              }
              if (!localAbort.signal.aborted) {
                const toolBreakerState = toolErrorBreaker.recordAllFailed();
                if (toolBreakerState === 'warn') {
                  const rem = CONSECUTIVE_ERROR_BREAK - toolErrorBreaker.consecutiveErrors;
                  callbacks.onThinkingDelta?.(`[Tool warning: ${toolErrorBreaker.consecutiveErrors} consecutive all-failed tool rounds; ${rem} more will stop the turn]`);
                } else if (toolBreakerState === 'break') {
                  throw new Error(`${CIRCUIT_BREAKER_TRIPPED}: ${toolErrorBreaker.consecutiveErrors} consecutive tool rounds failed`);
                }
                if (round + 1 >= maxRounds) {
                  hitToolRoundLimit = true;
                }
              }
              continue;
            }

            if (
              completionRepairsUsed < MAX_COMPLETION_REPAIR_ROUNDS
              && round + 1 < maxRounds
              && ((truncated && res.toolCalls.length === 0) || hasMalformedToolJson)
            ) {
              completionRepairsUsed += 1;
              pendingRepairContext = `repair-round-${completionRepairsUsed}`;
              if (hasMalformedToolJson) {
                // Preserve already-streamed preamble text in DriverTurnResult.content so persisted transcript matches streamed UI
                appendFullText(res.text);
                if (res.text.length > 0) {
                  needsSemanticRepairSeparator = true;
                }
                history.push({
                  id: nextMessageId(),
                  turnMessageId: turnAssistantMessageId,
                  role: 'assistant',
                  content: res.text || '[Tool call omitted due to malformed JSON arguments]',
                  ...(res.thinkingBlocks && res.thinkingBlocks.length > 0 ? { thinkingBlocks: res.thinkingBlocks } : {}),
                });
                assistantCommitted = true;
                const malformedRepairId = nextMessageId();
                history.push({
                  id: malformedRepairId,
                  turnMessageId: turnAssistantMessageId,
                  role: 'user',
                  content: '[Completion Repair] One or more tool call arguments contained invalid JSON. Re-emit the intended tool call(s) with strictly valid JSON arguments without repeating earlier prose.',
                });
                pendingRepairUserMessageId = malformedRepairId;
                continue;
              }
              appendFullText(res.text);
              const thinkingOnlyExhaustion = res.text.length === 0;
              history.push({
                id: nextMessageId(),
                turnMessageId: turnAssistantMessageId,
                role: 'assistant',
                content: thinkingOnlyExhaustion
                  ? '[Response exhausted token limit during reasoning before producing visible output]'
                  : res.text,
                ...(res.thinkingBlocks && res.thinkingBlocks.length > 0 ? { thinkingBlocks: res.thinkingBlocks } : {}),
              });
              assistantCommitted = true;
              const truncatedRepairId = nextMessageId();
              history.push({
                id: truncatedRepairId,
                turnMessageId: turnAssistantMessageId,
                role: 'user',
                content: thinkingOnlyExhaustion
                  ? '[Completion Repair] Your previous response exhausted the token limit during reasoning without producing visible output. Provide a concise, complete answer now.'
                  : '[Completion Repair] Your previous response was truncated at the token limit. Continue seamlessly from exactly where you stopped without repeating earlier text.',
              });
              pendingRepairUserMessageId = truncatedRepairId;
              continue;
            }

            appendFullText(res.text);

            if (res.toolCalls.length === 0) {
              // Semantic response-completion verification when a decision model port is configured
              const judgmentPort = resolveJudgmentPort();
              if (
                judgmentPort
                && completionRepairsUsed < MAX_COMPLETION_REPAIR_ROUNDS
                && round + 1 < maxRounds
                && res.text.trim().length > 0
                && !localAbort.signal.aborted
              ) {
                try {
                  const extraSecrets = this.getEffectiveSecretValues();
                  const safePromptForReview = redactLocalText(prompt, extraSecrets).slice(0, 4_000);
                  let checkNeeded = toolsExecutedThisTurn;
                  if (!checkNeeded) {
                    const app = await completionApplicabilityBattery.run(
                      judgmentPort,
                      { request: safePromptForReview },
                      { signal: localAbort.signal },
                    );
                    const cr = app.readings.completion_required;
                    checkNeeded = concludedAnswer(cr) === 'yes';
                  }
                  if (checkNeeded) {
                    const transcriptStart = userTurnBookmark >= 0 && userTurnBookmark < history.length
                      ? userTurnBookmark
                      : Math.max(0, history.findIndex((m) => m.role !== 'system'));
                    const recentTranscript = history
                      .slice(transcriptStart)
                      .filter((m) => m.role !== 'system')
                      .slice(-12)
                      .map((m) => ({
                        role: m.role,
                        ...(m.toolName ? { toolName: m.toolName } : {}),
                        content: redactLocalText(m.content, extraSecrets).slice(0, 600),
                      }));
                    const review = await responseCompletionBattery.run(
                      judgmentPort,
                      {
                        request: safePromptForReview,
                        transcript: recentTranscript,
                        tools: tools.map((t) => t.name),
                        response: redactLocalText(res.text, extraSecrets).slice(0, 8_000),
                      },
                      { signal: localAbort.signal },
                    );
                    const defects = (
                      ['false_blocker', 'unfinished', 'unsupported', 'unanswered', 'unnecessary_permission'] as const
                    ).filter((k) => {
                      const r = review.readings[k];
                      return concludedAnswer(r) === 'yes';
                    });
                    if (defects.length > 0) {
                      completionRepairsUsed += 1;
                      pendingRepairContext = `semantic-repair-${completionRepairsUsed}`;
                      needsSemanticRepairSeparator = true;
                      history.push({
                        id: nextMessageId(),
                        turnMessageId: turnAssistantMessageId,
                        role: 'assistant',
                        content: res.text,
                        ...(res.thinkingBlocks && res.thinkingBlocks.length > 0 ? { thinkingBlocks: res.thinkingBlocks } : {}),
                      });
                      assistantCommitted = true;
                      const semanticRepairId = nextMessageId();
                      history.push({
                        id: semanticRepairId,
                        turnMessageId: turnAssistantMessageId,
                        role: 'user',
                        content: `[Completion Repair] Response verification flagged: ${defects.join(', ')}. Address these gaps directly using available tools and primary evidence.`,
                      });
                      pendingRepairUserMessageId = semanticRepairId;
                      continue;
                    }
                  }
                } catch {
                  // Fail open if decision model is unavailable during semantic completion review
                }
              }

              const willContinueForSteer = !localAbort.signal.aborted && steerQueue.length > 0 && round + 1 < maxRounds;
              history.push({
                id: willContinueForSteer ? nextMessageId() : turnAssistantMessageId,
                turnMessageId: turnAssistantMessageId,
                role: 'assistant',
                content: res.text,
                ...(res.thinkingBlocks && res.thinkingBlocks.length > 0 ? { thinkingBlocks: res.thinkingBlocks } : {}),
              });
              assistantCommitted = true;
              pendingRepairUserMessageId = undefined;
              if (willContinueForSteer) continue;
              if (!localAbort.signal.aborted) {
                cacheWarmer?.touch();
              }
              break;
            }

            history.push({
              id: nextMessageId(),
              turnMessageId: turnAssistantMessageId,
              role: 'assistant',
              content: res.text,
              ...(res.thinkingBlocks && res.thinkingBlocks.length > 0 ? { thinkingBlocks: res.thinkingBlocks } : {}),
              toolCalls: roundToolCalls.map((tc) => ({
                id: tc.id,
                name: tc.name,
                arguments: JSON.stringify(tc.args),
                ...(tc.thoughtSignature ? { thoughtSignature: tc.thoughtSignature } : {}),
              })),
            });
            assistantCommitted = true;
            pendingRepairUserMessageId = undefined;
            toolsExecutedThisTurn = true;
            toolRoundsExecuted += 1;

            const isReadOnlySession = sessionOpts.permissionMode === 'plan' || isNonOwnerTurn(sessionOpts.turnInputParty, this.options.env) || isNonOwnerTurn(sessionOpts.turnInputParty, process.env);
            const toolRoundOutcome = await executeToolCallRound({
              toolCalls: roundToolCalls, tools: this.options.tools, pinnedWireTools,
              sessionId: sessionOpts.sessionId, cwd: sessionOpts.cwd,
              additionalWorkspaceRoots: sessionOpts.additionalWorkspaceRoots,
              readOnlyWorkspaceRoots: sessionOpts.readOnlyWorkspaceRoots,
              ...(isReadOnlySession ? { isReadOnlySession: true } : {}),
              maxParallelToolCalls, activeRepairContext, signal: localAbort.signal, callbacks,
              exposure: this.options.exposure, taintLedger: this.options.taintLedger,
              judgmentPort: this.options.judgmentPort, secretValuesProvider: effectiveSecretsProvider,
              requireOsContainment: this.options.requireOsContainment, history,
              turnMessageId: turnAssistantMessageId, trackedReadFiles, trackedModifiedFiles,
            });

            // Guard against infinite all-failed tool loops (matching main:core/turn-loop.ts)
            if (!localAbort.signal.aborted && toolRoundOutcome.preparedCount > 0) {
              if (toolRoundOutcome.anyToolOk) {
                toolErrorBreaker.recordSuccess();
              } else {
                const toolBreakerState = toolErrorBreaker.recordAllFailed();
                if (toolBreakerState === 'warn') {
                  const rem = CONSECUTIVE_ERROR_BREAK - toolErrorBreaker.consecutiveErrors;
                  callbacks.onThinkingDelta?.(`[Tool warning: ${toolErrorBreaker.consecutiveErrors} consecutive all-failed tool rounds; ${rem} more will stop the turn]`);
                } else if (toolBreakerState === 'break') {
                  throw new Error(`${CIRCUIT_BREAKER_TRIPPED}: ${toolErrorBreaker.consecutiveErrors} consecutive tool rounds failed`);
                }
              }
            }
            if (!localAbort.signal.aborted && round + 1 >= maxRounds) {
              hitToolRoundLimit = true;
            }
          }
          if (hitToolRoundLimit && !localAbort.signal.aborted) {
            const limitNotice = `[Reached the tool-call round limit (${maxRounds} rounds) before completing the task. Reply "continue" to keep going, or adjust \`agent.maxToolRounds\` in Settings (0 = unlimited).]`;
            needsSemanticRepairSeparator = false;
            const noticeChunk = fullText.length > 0 && !fullText.endsWith('\n\n')
              ? (fullText.endsWith('\n') ? `\n${limitNotice}` : `\n\n${limitNotice}`)
              : limitNotice;
            appendFullText(noticeChunk);
            callbacks.onDelta(noticeChunk);
            history.push({
              id: turnAssistantMessageId,
              turnMessageId: turnAssistantMessageId,
              role: 'assistant',
              content: limitNotice,
            });
            assistantCommitted = true;
          }
          if (preservePrefixCache && !turnOneCompleted && assistantCommitted && !localAbort.signal.aborted) {
            turnOneCompleted = true;
            const baselineTools = lastRoundLiveTools ?? listDirectWireTools();
            pinnedWireTools = [...baselineTools];
            lastToolNames = baselineTools.map((t) => t.name);
          }
          return {
            content: fullText,
            cancelled: localAbort.signal.aborted,
            usage: {
              inputTokens: totalInput,
              outputTokens: totalOutput,
              cacheReadTokens: totalCacheRead,
              ...(hasKnownCost ? { costUsd: totalCostUsd } : {}),
            },
            hitToolRoundLimit,
            toolRoundsExecuted,
          };
        } catch (turnErr) {
          rollbackPendingUserTurn();
          throw turnErr;
        } finally {
          cleanupOrphanedRepairPrompt();
        }
        } finally {
          signal.removeEventListener('abort', onOuterAbort);
          if (currentAbort === localAbort) currentAbort = null;
          steerQueue.length = 0;
          turnInFlight = false;
        }
      },
      steer: async (prompt: string) => {
        if (closed) {
          throw new Error(`Native session "${sessionOpts.sessionId}" is already closed`);
        }
        const trimmed = prompt.trim();
        if (!trimmed) {
          throw new Error('Steer message cannot be empty');
        }
        steerQueue.push(trimmed);
      },
      interrupt: async () => {
        currentAbort?.abort();
      },
      setModel: async (model: string) => {
        if (closed) {
          throw new Error(`Native session "${sessionOpts.sessionId}" is already closed`);
        }
        activeModel = model;
        if (!turnInFlight) {
          currentResolvedModel = model;
        }
        errorBreaker.reset();
        lastWarmEndpoint = null;
        cacheWarmer?.pause();
      },
      setReasoningEffort(effort: string | undefined): void {
        if (closed) {
          throw new Error(`Native session "${sessionOpts.sessionId}" is already closed`);
        }
        reasoningEffort = ReasoningEffortSchema.safeParse(effort).data;
        if (reasoningEffort && reasoningEffort !== 'none') {
          cacheWarmer?.pause();
        }
      },
      addContextEdit(edit: ContextEditInput): ContextEditEntry {
        if (closed) {
          throw new Error(`Native session "${sessionOpts.sessionId}" is already closed`);
        }
        if (turnInFlight) {
          throw new Error(`Native session "${sessionOpts.sessionId}" cannot edit context while a turn is in flight`);
        }
        if (edit.targetMessageId !== undefined) {
          const targetsSystem =
            edit.targetMessageId === 'sys_0'
            || history.some(
              (m) =>
                m.role === 'system'
                && (m.id === edit.targetMessageId || m.turnMessageId === edit.targetMessageId),
            );
          if (targetsSystem) {
            throw new Error(`Cannot omit or rewrite system message "${edit.targetMessageId}"`);
          }
        }
        cacheWarmer?.pause();
        return compactionManager.recordContextEdit(edit);
      },
      getContextEdits(): readonly ContextEditEntry[] {
        return compactionManager.getContextEdits();
      },
      clearContextEdits(): void {
        if (closed) {
          throw new Error(`Native session "${sessionOpts.sessionId}" is already closed`);
        }
        if (turnInFlight) {
          throw new Error(`Native session "${sessionOpts.sessionId}" cannot clear context edits while a turn is in flight`);
        }
        compactionManager.clearContextEdits();
        cacheWarmer?.pause();
      },
      replaceHistory(messages: readonly NativePriorHistoryMessage[]): void {
        if (closed) {
          throw new Error(`Native session "${sessionOpts.sessionId}" is already closed`);
        }
        if (turnInFlight) {
          throw new Error(`Native session "${sessionOpts.sessionId}" cannot replace history while a turn is in flight`);
        }
        const leadingSystem = history.filter((m) => m.role === 'system' && m.id === 'sys_0');
        history.length = 0;
        for (const sysMsg of leadingSystem) {
          history.push(sysMsg);
        }
        const filteredMessages = leadingSystem.length > 0
          ? messages.filter((m) => m.role !== 'system')
          : (() => {
              let seenSystem = false;
              return messages.filter((m) => {
                if (m.role !== 'system') return true;
                if (seenSystem) return false;
                seenSystem = true;
                return true;
              });
            })();
        hydratePriorHistoryInto(history, filteredMessages);
        seedHydratedTurnBookmarks();
        turnOneCompleted = false;
        pinnedWireTools = undefined;
        lastToolNames = [];
        steerQueue.length = 0;
        trackedReadFiles.clear();
        trackedModifiedFiles.clear();
        const recomputed = extractCumulativeTrackedFiles(history as readonly CompactableMessage[]);
        for (const f of recomputed.read) trackedReadFiles.add(f);
        for (const f of recomputed.modified) trackedModifiedFiles.add(f);
        errorBreaker.reset();
        compactionManager.clearContextEdits();
        compactionManager.invalidateCachedUsage('compaction');
        cacheWarmer?.pause();
      },
      getHistoryMessageIds(): readonly { readonly index: number; readonly id: string; readonly role: ConversationMessage['role']; readonly turnMessageId?: string | undefined }[] {
        return history.map((m, index) => ({
          index,
          id: m.id ?? '',
          role: m.role,
          ...(m.turnMessageId !== undefined ? { turnMessageId: m.turnMessageId } : {}),
        }));
      },
      rollback: async (turns: number) => {
        if (closed) {
          throw new Error(`Native session "${sessionOpts.sessionId}" is already closed`);
        }
        if (turnInFlight) {
          throw new Error(`Native session "${sessionOpts.sessionId}" cannot roll back while a turn is in flight`);
        }
        if (!Number.isFinite(turns)) {
          throw new Error(`Invalid rollback turn count: ${turns}`);
        }
        const requested = Math.floor(turns);
        if (requested <= 0) return true;
        if (requested > turnBookmarks.length) {
          return false;
        }
        const cutIdx = turnBookmarks[turnBookmarks.length - requested];
        if (cutIdx === undefined) return false;
        history.splice(cutIdx);
        turnBookmarks.splice(turnBookmarks.length - requested);
        const restoredSnap = turnToolSnapshots[turnToolSnapshots.length - requested];
        turnToolSnapshots.splice(turnToolSnapshots.length - requested);
        if (restoredSnap) {
          turnOneCompleted = restoredSnap.turnOneCompleted;
          lastToolNames = [...restoredSnap.lastToolNames];
          if (!turnOneCompleted) {
            pinnedWireTools = undefined;
          } else if (pinnedWireTools && pinnedWireTools.length > restoredSnap.pinnedCount) {
            pinnedWireTools.splice(restoredSnap.pinnedCount);
          }
        }
        steerQueue.length = 0;
        trackedReadFiles.clear();
        trackedModifiedFiles.clear();
        const recomputed = extractCumulativeTrackedFiles(history as readonly CompactableMessage[]);
        for (const f of recomputed.read) trackedReadFiles.add(f);
        for (const f of recomputed.modified) trackedModifiedFiles.add(f);
        errorBreaker.reset();
        compactionManager.clearContextEdits();
        compactionManager.invalidateCachedUsage('rollback');
        cacheWarmer?.pause();
        return true;
      },
      stop: async () => {
        closed = true;
        steerQueue.length = 0;
        this.credentialPool?.clearSessionAffinity(sessionOpts.sessionId);
        if (this.activeSessions.get(sessionOpts.sessionId) === session) {
          this.activeSessions.delete(sessionOpts.sessionId);
        }
        if (cacheWarmer) {
          cacheWarmer.dispose();
          this.activeWarmers.delete(cacheWarmer);
        }
        compactionManager.dispose();
        currentAbort?.abort();
      },
    };
    while (true) {
      const priorSession = this.activeSessions.get(sessionOpts.sessionId);
      if (!priorSession) break;
      await priorSession.stop().catch(() => {});
      if (this.activeSessions.get(sessionOpts.sessionId) === priorSession) {
        this.activeSessions.delete(sessionOpts.sessionId);
      }
    }
    this.activeWarmers.add(cacheWarmer);
    this.activeSessions.set(sessionOpts.sessionId, session);
    return session;
  }
}
