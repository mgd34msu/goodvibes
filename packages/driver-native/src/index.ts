import { randomUUID } from 'node:crypto';
import { endedTooSoon, firstChars, NO_MODEL_YET, noKeyYet, noProviderFor, nothingFitted, PROGRAM_NAMES, programBusy, programClosed, saysKeyNotGiven, saysProviderSetting, toolsFailed, whyNotIdle, wroteNothing, type Cost, type DriverStatusRecord, type KeyHold, type OwnPrice, type PermissionMode, type SecretChanges } from '@goodvibes/contracts';
import {
  doneOrAborted,
  inferProviderFamily,
  isNonOwnerTurn,
  SteerNotPossibleError,
  type AgentDriver,
  type DriverSessionOptions,
  type DriverTurnCallbacks,
  type DriverTurnResult,
  type DriverTurnUsage,
  type DriverUsageLimits,
  type RequestTokens,
} from '@goodvibes/driver-core';
import { concludedAnswer, mapLimit, type JudgmentPort } from '@goodvibes/judgment';
import type { ExposureTracker, UntrustedContentLedger } from '@goodvibes/policy';
import { redactKnownValues } from '@goodvibes/redaction';
import { NoAnswerError, wasConnectionLost, type DnsLookupFn } from '@goodvibes/sandbox';
import {
  nameForModels,
  type CoreToolDefinition,
  type ImageWish,
  type ToolRegistry,
} from '@goodvibes/tools-core';
import {
  BUILTIN_PROVIDER_MAP,
  BUILTIN_PROVIDERS,
  SIGN_IN_PROVIDERS,
  SUBSCRIPTION_PROVIDERS,
  type BuiltinProviderSpec,
  type ProviderWithStatus,
} from './provider-catalog.ts';
import {
  computeUsageCostUsd,
  ContextWindowRegistry,
  costOfRequests,
  userPrices,
  type ResolvePricingOptions,
} from './catalog.ts';
import { canonicalModelSlug, extractBareModelName, ModelCatalogService } from './model-catalog-service.ts';
import {
  extractChatGptAccountId,
  GitHubCopilotSessionManager,
  GoogleVertexAuthManager,
  OpenAiCodexAuthManager,
  type CodexTokenBundle,
} from './cloud-auth.ts';
import {
  CompactionManager,
  CompactionQualityError,
  estimateConversationTokens,
  extractCumulativeTrackedFiles,
  MessageTooLargeError,
  neededMessages,
  routeCompactionStrategy,
  shortenResults,
  shouldAutoCompact,
  type CompactableMessage,
  type CompactionSnapshot,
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
  type CacheStrategyConfig,
} from './prompt-cache.ts';
import { CacheKeepalive, keepingOf, type KeepaliveSettings, type KeptRequest } from './cache-keepalive.ts';
import {
  abortableSleep,
  CONTEXT_REFUSAL_STATUSES,
  delayBeforeRetry,
  extractStatedContextLimit,
  isContextSizeExceededError,
  isTooLongWithoutNumbers,
  normalizeHealthProviderKey,
  ProviderHealthTracker,
  ProviderHttpError,
  statedRoomForAnswer,
  withRetry,
} from './retry.ts';
import { DEFAULT_MAX_PARALLEL_TOOL_CALLS } from './tool-batch.ts';
import { isCallMissing, noteStopped, StoppedByRules, withoutStopped } from './answer-end-reason.ts';
import { providerName } from './provider-error.ts';
import type { KeySources } from './provider-keys.ts';
import { AnswerAhead } from './speculative-answer.ts';
import { ModelFiles, type FileTarget } from './model-files.ts';
import { askLocalServer, type ModelInputs } from './model-inputs.ts';
import { askedLevel } from './thinking-capabilities.ts';
import { callWithModelNames } from './model-tool-names.ts';
import { callWithFittedTools, fittedInContext, tokensOfTools, ToolFits } from './fitted-tools.ts';
import { isOwnServer, LocalContexts, localContextOf } from './local-context.ts';
import { FIND_TOOLS, finderFor, refusesToolsOnDemand, takesToolsOnDemand, toolsInContext, withFinder, withoutFinder } from './tools-on-demand.ts';
import { stepWithTalk, type TalkDuringStep } from './concurrent-answer.ts';
import { executeToolCallRound } from './tool-round-executor.ts';
import { WorkBeside } from './concurrent-work.ts';
import {
  canReach,
  compactConversationHistory,
  deduplicateToolCallIds,
  failToolCallsFromTruncatedMessage,
  isAbortLikeError,
  isTruncatedStopReason,
  isUnresolvedSecretRef,
  localEndpoints,
  lookupCredential,
  lookupCredentialAsync,
  makerOf,
  MAX_COMPLETION_REPAIR_ROUNDS,
  parseProviderModel,
  raceHookWithAbort,
  stripProviderPrefix,
  withResponseObserver,
  type AboutTurn,
  type ConversationMessage,
  type FetchLike,
  type NativeDriverSession,
  type NativeProviderEndpoint,
  type ParsedLlmResponse,
  type UsedSoFar,
  type WireMessage,
} from './wire-shared.ts';
import { HeaderRateLimitTracker } from './usage-probe.ts';
import {
  anotherAnswer,
  answerAs,
  askForForm,
  GO_ON_FROM_CUT,
  GO_ON_FROM_LOST,
  MAX_FORM_REPAIRS,
  WishKeeper,
  type AskedAnswer,
  type AskedReply,
  type LastRequest,
  type ModelCallbacks,
  type ReplyWishes,
} from './reply-constraints.ts';
import { shorter, type WishedFields } from './sampling-options.ts';
import { callOpenAi, forgetRefusals } from './wire-openai.ts';
import { callAnthropic } from './wire-anthropic.ts';
import { callGemini } from './wire-gemini.ts';
import { askForPictures, isNotThere, type MadePictures } from './wire-images.ts';
import {
  assertNotKept,
  connectionKey,
  connectionMark,
  discoverProviderModelsLive,
  KeysAtHand,
  listProvidersWithStatus,
  listProvidersWithStatusAsync,
  resolveLiveProviderEndpoint,
  type ProviderDiscoveryContext,
} from './provider-discovery.ts';
import type { ConnectionNet, ListedModel } from './connection-check.ts';
import { loadCustomProviders } from './connection-file.ts';

export {
  connectionKeyName,
  nameStoredKey,
  putConnection,
  readConnectionFile,
  removeConnection,
  writeConnection,
  type ConnectionChange,
  type ConnectionEntry,
  type UncheckedAddress,
} from './connection-file.ts';
export {
  askConnection,
  checkConnection,
  listedProblem,
  readConnectionModels,
  uncheckedAddress,
  type CheckedConnection,
  type ConnectionNet,
  type ListedModel,
} from './connection-check.ts';
export {
  BUILTIN_PROVIDER_MAP,
  BUILTIN_PROVIDERS,
  REASONING_BUDGET_TOKENS,
  SIGN_IN_PROVIDERS,
  SUBSCRIPTION_PROVIDERS,
  type BuiltinProviderSpec,
  type ProviderProtocol,
  type ProviderWithStatus,
} from './provider-catalog.ts';
export * from './catalog.ts';
export * from './model-catalog-service.ts';
export * from './thinking-capabilities.ts';
export * from './cloud-auth.ts';
export * from './compaction.ts';
export * from './routing-batteries.ts';
export type { KeepaliveSettings } from './cache-keepalive.ts';
export * from './prompt-cache.ts';
export * from './retry.ts';
export * from './tool-batch.ts';
export { boundToolImages } from './tool-round-executor.ts';
export * from './usage-probe.ts';
export {
  compactConversationHistory,
  defaultResolveEndpoint,
  defaultResolveEndpointAsync,
  failToolCallsFromTruncatedMessage,
  isTruncatedStopReason,
  isUnresolvedSecretRef,
  localEndpoints,
  lookupCredential,
  lookupCredentialAsync,
  parseProviderModel,
  qualifyDiscoveredModelId,
  type AboutTurn,
  type ConversationMessage,
  type FetchLike,
  type LocalEndpoint,
  type NativeDriverSession,
  type NativeProviderEndpoint,
  type NativeProviderKind,
  type ThinkingBlockRecord,
  type TruncatedToolCallResult,
} from './wire-shared.ts';
export { AnswerAhead } from './speculative-answer.ts';
export { withoutStopped } from './answer-end-reason.ts';
export { answerFormOf, type AnswerForm } from './structured-output.ts';
export { answerAs, askForForm, MAX_FORM_REPAIRS, WishKeeper, type AskedAnswer, type AskedReply, type ReplyWishes } from './reply-constraints.ts';
export { askedLevel, type AskedLevel } from './thinking-capabilities.ts';
export { resolveAnthropicReasoningParams } from './wire-anthropic.ts';
export { resolveGeminiThinkingConfig } from './wire-gemini.ts';
export {
  exchangeCopilotToken,
  listProvidersWithStatus,
} from './provider-discovery.ts';

export interface NativeDriverSessionOptions extends Omit<DriverSessionOptions, 'history'> {
  /** What the model was given so far, without the instructions. */
  readonly history?: readonly ConversationMessage[] | undefined;
}

export interface NativeDriverTurnCallbacks extends DriverTurnCallbacks, AboutTurn {
  readonly userMessageId?: string | undefined;
  readonly assistantMessageId?: string | undefined;
  /**
   * What the model's conversation got since the last call: before every request after the first, and
   * when the turn has ended in any way. With `shortened` it is the whole conversation, which has just
   * been made shorter: with this summary, or only cut.
   */
  readonly onConversation?: ((messages: readonly ConversationMessage[], shortened?: Shortened) => void) | undefined;
  /** What the program that sent the message asks of the reply beside it. */
  readonly asked?: AskedReply | undefined;
  /** The answer that was begun before the message was over. */
  readonly ahead?: AnswerAhead | undefined;
  /** Gives the id of the message the reply goes on in, or nothing when it goes on where it is. */
  readonly onTakenIn?: (() => string | undefined) | undefined;
  /** The model gave no answer, but calls of the reply go on, and it is asked again as soon as there is something new. Gives the same. */
  readonly onUnanswered?: ((error: unknown) => string | undefined) | undefined;
  /** What it was saying is said, and the work goes on without another call. */
  readonly onSpoken?: (() => void) | undefined;
}

/** What a twin of a session has from it, so that its first request is the same as that of the session would be. */
interface FromSession {
  readonly ahead: AnswerAhead;
  readonly isModelChosen: boolean;
  readonly automaticModel: string | undefined;
  readonly isThinkingRefused: boolean;
  readonly countedPerEstimated: ReadonlyMap<string, number>;
  readonly answerOfProvider: ReadonlyMap<string, number>;
  readonly turnOneCompleted: boolean;
  readonly pinnedWireTools: readonly CoreToolDefinition[] | undefined;
  readonly fits: ToolFits;
  readonly lastToolNames: readonly string[];
  readonly contextEdits: readonly ContextEditEntry[];
  readonly lastAnswering: string | undefined;
  readonly answeredFor: { readonly chosen: string | undefined; readonly models: ReadonlySet<string> };
  readonly notShortened: NotShortened | undefined;
}

/** The chat was not shortened although it is long. That is tried again when it has this many tokens, or for a model with another window. */
interface NotShortened {
  readonly window: number;
  readonly againFrom: number;
}

export interface Shortened {
  readonly summary?: CompactionSnapshot | undefined;
}

export interface NativeDriverOptions extends KeySources {
  readonly tools: ToolRegistry;
  readonly exposure?: ExposureTracker | undefined;
  readonly taintLedger?: UntrustedContentLedger | undefined;
  readonly judgmentPort?: JudgmentPort | (() => JudgmentPort | undefined) | undefined;
  readonly resolveEndpoint?: ((model: string) => NativeProviderEndpoint | undefined) | undefined;
  readonly saveSecrets?: ((changes: SecretChanges) => void) | undefined;
  readonly secretValuesProvider?: (() => readonly string[]) | undefined;
  /** Require OS sandbox containment fail-closed on tool execution (e.g. from ManagedPolicy). */
  readonly requireOsContainment?: boolean | (() => boolean) | undefined;
  /** Whether the user has switched the OS sandbox off for the commands of tools. */
  readonly isSandboxOff?: (() => boolean) | undefined;
  /** The mode a session has now; without it the one it was started with holds. */
  readonly permissionModeOf?: ((sessionId: string) => PermissionMode) | undefined;
  readonly fetchImpl?: FetchLike | undefined;
  /** Optional DNS lookup override (for offline unit tests; never inferred from custom fetchImpl). */
  readonly dnsLookupFn?: DnsLookupFn | undefined;
  /** Maximum tool-call rounds per turn (`0` = unlimited, `1..1000`, default `200`), or live getter. */
  readonly maxToolRounds?: number | (() => number | undefined) | undefined;
  readonly maxParallelToolCalls?: number | undefined;
  readonly maxContextChars?: number | undefined;
  readonly maxRetries?: number | undefined;
  readonly retryBaseDelayMs?: number | undefined;
  readonly fallbackModels?: readonly string[] | (() => readonly string[]) | undefined;
  readonly customProvidersPath?: string | undefined;
  readonly contextWindowOverridesPath?: string | undefined;
  readonly modelCatalogCacheDir?: string | undefined;
  readonly modelsDevUrl?: string | undefined;
  /** What the user says models cost. */
  readonly ownPrices?: (() => readonly OwnPrice[]) | undefined;
  /** What the agent is told with each message about the moment it is sent, such as the time. */
  readonly aboutNow?: ((folder: string, isOwner: boolean) => string) | undefined;
  readonly cacheConfig?: CacheStrategyConfig | undefined;
  /** Whether, and for how long, a conversation is kept at its provider while nothing is sent; for as long as it pays when left out. */
  readonly cacheKeepalive?: (() => KeepaliveSettings) | undefined;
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
  /** The addresses of model servers of one's own that are set beside those in `GOODVIBES_LOCAL_ENDPOINTS`. */
  readonly savedEndpoints?: (() => readonly string[]) | undefined;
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

const NOT_SHORTENED = 'This chat is long enough to be shortened, but the decision model isn\'t sure that the summary keeps all that counts. So it goes on whole, and GoodVibes tries again when it has grown.';

/** How many further answers to one message a provider is asked for at a time. */
const ANSWERS_AT_ONCE = 8;

/** A reply in which so often every tool failed, one round after another, leads nowhere and costs money. */
const MAX_FAILED_TOOL_ROUNDS = 10;

/**
 * Normalize a configured `maxToolRounds` value:
 * - `0` => `Number.POSITIVE_INFINITY` (unlimited; stopped only by completion, user cancel, or tools that go on failing)
 * - positive finite number => that number, as a whole one of at least 1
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
  return Math.max(1, Math.floor(num));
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

/** The model of a session without one while the user is not signed in to any provider. */
const DEFAULT_MODEL = 'openai/gpt-4.1';
/** A password manager that is not locked has answered by then, and the reply needs no line about it. */
const SAYS_THAT_IT_WAITS_AFTER_MS = 2_000;

/** Whether what comes next would go on in the last line of this text. */
const isInLine = (text: string): boolean => /[^\n\t ][\t ]*$/.test(text);

/** What a request used, apart by what it is charged as. */
function billedParts({ inputTokens, outputTokens, cacheReadTokens = 0, cacheWriteTokens = 0, cacheWriteLongTokens }: NonNullable<ParsedLlmResponse['usage']>) {
  return { inputTokens: Math.max(0, inputTokens - cacheReadTokens - cacheWriteTokens), outputTokens, cacheReadTokens, cacheWriteTokens, cacheWriteLongTokens };
}

/** What a conversation always leaves of a model's window for the answer. */
const shortestAnswerRoom = (window: number): number => Math.min(4_096, Math.floor(window / 8));

/** Where a request goes and what it is let in with: another one when any of it changes. */
const accessOf = ({ kind, baseUrl, apiKey, awsSigV4, headers }: NativeProviderEndpoint): string =>
  JSON.stringify([kind, baseUrl, apiKey, awsSigV4, headers]);

export class NativeAgentDriver implements AgentDriver {
  readonly id = 'native' as const;
  readonly displayName = 'GoodVibes Native';
  readonly capabilities = {
    streaming: true,
    tools: true,
    steer: true,
    rollback: false,
    usageProbe: true,
  } as const;

  readonly providerHealth: ProviderHealthTracker;
  readonly contextWindows: ContextWindowRegistry;
  readonly modelCatalog: ModelCatalogService;
  /** Asks the server of a connection how its address has to be written, and ends when that is taken over. */
  untilConnectionIsKnown: ((id: string) => Promise<void>) | undefined;
  private readonly modelFiles = new ModelFiles();
  /** Whether a server leaves out the event that ends an answer, by its address and the model. */
  private readonly leftOutEnds = new Map<string, boolean>();
  private readonly localContexts = new LocalContexts();
  /** How often each tool was called since the service started, by the name models get. */
  private readonly toolUse = new Map<string, number>();
  readonly cacheHits = new CacheHitTracker();
  readonly geminiCache: GeminiExplicitCacheManager;
  readonly rateLimitTracker = new HeaderRateLimitTracker();
  private readonly vertexAuth: GoogleVertexAuthManager;
  private readonly codexAuth: OpenAiCodexAuthManager;
  private readonly copilotAuth: GitHubCopilotSessionManager;
  private readonly keepalives = new Set<CacheKeepalive>();
  private readonly activeSessions = new Map<string, NativeDriverSession>();

  constructor(private readonly options: NativeDriverOptions) {
    this.providerHealth = new ProviderHealthTracker({
      secretValuesProvider: () => this.getEffectiveSecretValues(),
    });
    this.geminiCache = new GeminiExplicitCacheManager({
      ...(options.dnsLookupFn ? { dnsLookupFn: options.dnsLookupFn } : {}),
    });
    this.contextWindows = new ContextWindowRegistry({
      persistPath: options.contextWindowOverridesPath,
      listed: (model) => this.modelCatalog.listedLimits(model),
    });
    this.modelCatalog = new ModelCatalogService({
      cacheDir: options.modelCatalogCacheDir,
      modelsDevUrl: options.modelsDevUrl,
      listProviders: () => listProvidersWithStatus(this.discoveryContext()),
      listProvidersAsync: () => listProvidersWithStatusAsync(this.discoveryContext()),
      discoverProviderModels: (pid, signal) => this.discoverProviderModels(pid, signal),
      env: options.env,
      savedEndpoints: options.savedEndpoints,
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
        this.options.saveSecrets?.({
          OPENAI_CODEX_ACCESS_TOKEN: bundle.accessToken,
          OPENAI_CODEX_REFRESH_TOKEN: bundle.refreshToken || undefined,
        });
      },
    });
    this.copilotAuth = new GitHubCopilotSessionManager({
      fetchImpl: options.fetchImpl,
      ...(options.dnsLookupFn ? { dnsLookupFn: options.dnsLookupFn } : {}),
    });
  }

  /** Dispose active sessions and remote Gemini explicit caches. */
  dispose(): void {
    const sessions = [...this.activeSessions.values()];
    this.activeSessions.clear();
    for (const s of sessions) {
      void s.stop().catch(() => {});
    }
    this.modelCatalog.dispose();
    void this.geminiCache.dispose().catch(() => {});
  }

  private directTools(sessionId: string): CoreToolDefinition[] {
    return this.options.tools.list(sessionId).filter((t) => t.exposure !== 'codemode');
  }

  /** Whether a model gets most tools only when it asks for them. */
  private isOnDemand(model: string, endpoint?: NativeProviderEndpoint): boolean {
    const provider = parseProviderModel(model, this.getCustomProviderIds()).provider ?? endpoint?.kind ?? '';
    return takesToolsOnDemand(normalizeHealthProviderKey(provider), model)
      && !(endpoint && (endpoint.isConnection || refusesToolsOnDemand(endpoint.baseUrl, model)));
  }

  /** The tools whose descriptions a model reads in a request with this conversation. `tools` are all there are. */
  private toolsRead(
    tools: readonly CoreToolDefinition[], conversation: readonly ConversationMessage[], fits: ToolFits, model: string, endpoint?: NativeProviderEndpoint,
  ): readonly CoreToolDefinition[] {
    if (this.isOnDemand(model, endpoint)) return toolsInContext(tools, conversation, true);
    const own = withoutFinder(tools);
    const fitted = fits.of(model, this.contextWindows.resolve(model).tokens, own);
    return fitted ? fittedInContext(fitted, own, conversation) : own;
  }

  /** What the descriptions of a session's tools take in a request with this conversation. */
  private toolTokens(sessionId: string, model: string, conversation: readonly ConversationMessage[], fits = new ToolFits(() => this.toolUse)): number {
    const tools = this.directTools(sessionId);
    return tokensOfTools(this.toolsRead(withFinder(tools, () => tools), conversation, fits, model));
  }

  /** For a model on the user's own server, its address with what it takes in of a chat there at once. */
  private async withLocalContext(
    model: string, looked: ReturnType<typeof resolveLiveProviderEndpoint>, fetchImpl: FetchLike, signal: AbortSignal | undefined,
  ): ReturnType<typeof resolveLiveProviderEndpoint> {
    const resolved = await looked;
    if (!resolved || !isOwnServer(resolved.ep)) return resolved;
    const customIds = this.getCustomProviderIds();
    const { tokens, provenance } = this.contextWindows.resolve(model);
    const context = await localContextOf(
      resolved.ep, parseProviderModel(model, customIds).provider ?? resolved.ep.kind, stripProviderPrefix(model, customIds),
      provenance === 'configured_cap' ? tokens : undefined,
      { fetchImpl, dnsLookupFn: this.options.dnsLookupFn, signal },
    );
    if (!context) return resolved;
    this.contextWindows.setRunning(model, context.tokens);
    this.localContexts.found(model, context);
    return context.isSent ? { ...resolved, ep: { ...resolved.ep, contextTokens: context.tokens } } : resolved;
  }

  /** A model of a provider the user is signed in to, for a session without one; `current` while it still will do. */
  automaticModel(current?: string, stop?: AbortSignal): Promise<string | undefined> {
    return this.modelCatalog.automaticModel(current, stop);
  }

  /** How much of its model's window a conversation takes, without a model when none was chosen. `stored` is what a session goes on from that is not open. */
  async contextUse(
    session: { readonly id: string; readonly model?: string | undefined },
    stored: () => Promise<readonly ConversationMessage[]>,
  ): Promise<{ readonly model?: string; readonly contextWindow: number; readonly usedTokens: number; readonly toolTokens: number }> {
    const open = this.activeSessions.get(session.id)?.contextUse?.();
    const isPool = session.model?.toLowerCase().startsWith('multi/') === true;
    const model = (isPool ? open?.model ?? (await this.modelCatalog.resolveSyntheticBackendsAsync(session.model!))[0] : undefined)
      ?? session.model ?? await this.automaticModel(open?.model) ?? open?.model;
    const conversation = open ? [] : await stored();
    const toolTokens = open?.toolTokens ?? this.toolTokens(session.id, model ?? DEFAULT_MODEL, conversation);
    return {
      ...(model === undefined ? {} : { model }),
      contextWindow: this.contextWindows.resolve(model ?? DEFAULT_MODEL).tokens,
      usedTokens: open?.usedTokens ?? toolTokens + estimateConversationTokens(conversation as readonly CompactableMessage[]),
      toolTokens,
    };
  }

  private getEffectiveSecretValues(): readonly string[] {
    return this.options.secretValuesProvider?.() ?? [];
  }

  /** Return live header-derived provider rate-limit usage limits. */
  async probeUsage(options?: { readonly providerId?: string | undefined }): Promise<DriverUsageLimits> {
    return this.rateLimitTracker.toDriverUsageLimits(options?.providerId ? { providerId: options.providerId } : undefined);
  }

  /** What the session has here goes on, and the next one of that id is another. Whoever asks for this stops it. */
  letGoOf(sessionId: string): void {
    this.activeSessions.delete(sessionId);
  }

  /** Stop and evict a live in-memory session by `sessionId`. */
  async evictSession(sessionId: string): Promise<boolean> {
    const existing = this.activeSessions.get(sessionId);
    if (!existing) return false;
    this.activeSessions.delete(sessionId);
    await existing.stop();
    return true;
  }

  private keepaliveSettings(): KeepaliveSettings {
    if (this.options.cacheConfig?.enabled === false) return { isOn: false };
    return this.options.cacheKeepalive?.() ?? { isOn: true };
  }

  /** The settings for it have changed. They hold for the chats that are open, too. */
  keepaliveChanged(): void {
    for (const keepalive of this.keepalives) keepalive.schedule();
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
      savedEndpoints: this.options.savedEndpoints,
      customProvidersPath: this.options.customProvidersPath,
      resolveEndpoint: this.options.resolveEndpoint,
      secretResolver: this.options.secretResolver,
      secretResolverAsync: this.options.secretResolverAsync,
      outsideKey: this.options.outsideKey,
      fetchImpl: this.options.fetchImpl,
      dnsLookupFn: this.options.dnsLookupFn,
      vertexAuth: this.vertexAuth,
      codexAuth: this.codexAuth,
      copilotAuth: this.copilotAuth,
      onContextWindows: (windows) => this.contextWindows.recordProviderReportedWindows(windows),
      onAbout: (models) => this.modelCatalog.inputs.list(models),
      endpointsOf: (model) => this.modelCatalog.inputs.of(model).endpoints,
    };
  }

  /** Load optional user-defined custom providers from `~/.goodvibes/v4/providers.json`. */
  private loadCustomProviders(): BuiltinProviderSpec[] {
    return loadCustomProviders(this.options.customProvidersPath);
  }

  /** The names the keys of the providers are looked up under, and what else they need. */
  keyNames(): readonly string[] {
    const env = this.options.env ?? process.env;
    // The key that was typed in for a connection comes before the one its file entry names.
    const connections = this.loadCustomProviders().filter(({ keySecret }) =>
      !(keySecret && this.options.outsideKey?.(keySecret)) && !lookupCredential(keySecret, env, this.options.secretResolver));
    return [
      ...[...BUILTIN_PROVIDERS, ...connections].flatMap(({ apiKeyEnv, altApiKeyEnv, needsToo = [] }) => [apiKeyEnv, altApiKeyEnv, ...needsToo.map(({ key }) => key)]),
      'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN',
    ].filter((name) => name !== undefined);
  }

  /** Live `/models` discovery for OpenAI-compatible, Anthropic, and Google Gemini provider endpoints. */
  async discoverProviderModels(providerId: string, signal?: AbortSignal): Promise<string[]> {
    return discoverProviderModelsLive({ ...this.discoveryContext(), signal }, providerId);
  }

  /** How an address is asked that is no provider yet. */
  connectionNet(): ConnectionNet {
    return { fetchImpl: this.options.fetchImpl, dnsLookupFn: this.options.dnsLookupFn };
  }

  /** The key of a connection as it is set up, if it has one. Throws why another password manager did not give it. */
  async connectionKey(id: string): Promise<string | undefined> {
    const spec = this.loadCustomProviders().find((p) => p.id === id);
    if (!spec) return undefined;
    const key = await connectionKey(spec, this.options.env ?? process.env, this.options);
    if (!key) assertNotKept(this.options, [spec.keySecret, spec.apiKeyEnv]);
    return key;
  }

  /** Whether a connection has a key, and what keeps it from being used. */
  connectionKeyState(id: string): { readonly isThere: boolean; readonly hold?: KeyHold | undefined } {
    const spec = this.loadCustomProviders().find((p) => p.id === id);
    if (!spec) return { isThere: false };
    const keys = new KeysAtHand(this.options.env ?? process.env, this.options);
    const isThere = keys.find(spec.keySecret, spec.apiKeyEnv) !== undefined;
    return isThere || !keys.held ? { isThere, hold: this.keyHold(id) } : { isThere: true, hold: keys.held.hold };
  }

  /** A key as it was typed in: itself, or what a reference into a password manager leads to. */
  async typedKey(typed: string): Promise<string | undefined> {
    if (!isUnresolvedSecretRef(typed)) return typed;
    const key = await lookupCredentialAsync(typed, {}, this.options.secretResolverAsync, this.options.secretResolver);
    if (!key) assertNotKept(this.options, [typed]);
    return key;
  }

  /** What the provider said of its key when it was last asked, while that still counts. */
  keyHold(providerId: string): KeyHold | undefined {
    const held = this.providerHealth.getProviderStatus(providerId);
    if (held?.status === 'auth_error') return { why: 'refused', until: held.until };
    return held?.status === 'rate_limited' ? { why: 'waiting', until: held.until } : undefined;
  }

  /** The models of a connection that are in the model picker, without its id, and when they were last read. */
  connectionModels(id: string): { readonly models: readonly string[]; readonly readAt: number } | undefined {
    const spec = this.loadCustomProviders().find((p) => p.id === id);
    const saved = spec && this.modelCatalog.connectionList(id, connectionMark(spec));
    return saved && { models: saved.models.map((model) => model.slice(id.length + 1)), readAt: saved.fetchedAt };
  }

  /**
   * Takes over what was just read of a connection, so that its models are there at once, or forgets one that is gone.
   * `problem`: why its list could not be read, for the model picker.
   */
  connectionChanged(id: string, listed: readonly ListedModel[] = [], problem?: string): void {
    this.providerHealth.clearProvider(id);
    forgetRefusals();
    this.modelCatalog.inputs.forget(id);
    const spec = this.loadCustomProviders().find((p) => p.id === id);
    if (!spec || listed.length === 0) {
      this.modelCatalog.forgetList(id, problem);
      return;
    }
    this.modelCatalog.keepList(id, [...new Set(listed.map((model) => `${id}/${model.id}`))], connectionMark(spec));
    this.contextWindows.recordProviderReportedWindows(listed.flatMap(({ id: model, window }) =>
      (window === undefined ? [] : [[`${id}/${model}`, window] as const])));
    this.modelCatalog.inputs.list(listed.flatMap(({ id: model, about }) => (about ? [[`${id}/${model}`, about] as const] : [])));
  }

  /** The ids of the model servers of one's own that are only known by their address. */
  private ownServerIds(): readonly string[] {
    return localEndpoints(this.options.env ?? process.env, this.options.savedEndpoints?.()).map((e) => e.id);
  }

  /** What can stand before the name of a model beside the providers that GoodVibes knows. */
  private getCustomProviderIds(): ReadonlySet<string> {
    return new Set([...this.loadCustomProviders().map((p) => p.id.toLowerCase()), ...this.ownServerIds()]);
  }

  /** Those of them that cost nothing, because they run on a computer of one's own. */
  private getLocalProviderIds(): ReadonlySet<string> {
    return new Set([...this.loadCustomProviders().filter((p) => p.localOnly).map((p) => p.id.toLowerCase()), ...this.ownServerIds()]);
  }

  /** What models cost: as the user says, as their provider says, as the downloaded list says. */
  private prices(): ResolvePricingOptions {
    const list = this.modelCatalog.priceList();
    return {
      userOverrides: userPrices(this.options.ownPrices?.() ?? [], list),
      providerServedPricing: this.modelCatalog.providerPrices(),
      list,
      localProviderIds: this.getLocalProviderIds(),
    };
  }

  costOfRequests(requests: readonly RequestTokens[]): Cost {
    return costOfRequests(requests, this.prices());
  }

  /** What the name of a model says: which provider it is used with, and who pays. */
  usedModel(model: string): { readonly name: string; readonly provider?: string | undefined; readonly isLocal: boolean; readonly isSubscription: boolean } {
    const { provider, bareModel } = parseProviderModel(model, this.getCustomProviderIds());
    const isLocal = provider !== undefined && (BUILTIN_PROVIDER_MAP.get(provider)?.localOnly === true || this.getLocalProviderIds().has(provider));
    return { name: bareModel || model, provider, isLocal, isSubscription: provider !== undefined && SUBSCRIPTION_PROVIDERS.has(provider) };
  }

  /** What a model reads beside text, as far as that is known. */
  private async inputsOf(model: string, endpoint: NativeProviderEndpoint, signal: AbortSignal): Promise<ModelInputs> {
    const known = this.modelCatalog.inputsOf(model);
    const customIds = this.getCustomProviderIds();
    const bare = stripProviderPrefix(model, customIds);
    // All models of these two makers read both in the formats of their own.
    if (endpoint.kind === 'google' || (endpoint.kind === 'anthropic' && /claude/i.test(bare))) {
      return { pictures: known.pictures ?? true, pdfs: known.pdfs ?? true };
    }
    if (known.pictures !== undefined || known.pdfs !== undefined || this.modelCatalog.inputs.isAsked(model)) return known;
    const provider = parseProviderModel(model, customIds).provider ?? endpoint.kind;
    const said = await askLocalServer(endpoint, provider, bare, {
      fetchImpl: this.options.fetchImpl ?? fetch,
      dnsLookupFn: this.options.dnsLookupFn,
      signal,
    });
    if (said) this.modelCatalog.inputs.answered(model, said);
    return said ?? known;
  }

  /** Where the files of a conversation go. `room` is how many tokens it can have there. */
  private fileTarget(model: string, endpoint: NativeProviderEndpoint, room: () => number, signal: AbortSignal): FileTarget {
    return {
      model,
      providerId: normalizeHealthProviderKey(parseProviderModel(model, this.getCustomProviderIds()).provider ?? endpoint.kind),
      kind: endpoint.kind,
      room,
      inputs: () => this.inputsOf(model, endpoint, signal),
      onTooLong: (refusal) => this.learnLimit(model, refusal),
      onPictures: (isTaken) => {
        if (isTaken) this.modelCatalog.inputs.tookPicture(model);
        else this.modelCatalog.inputs.refusedPictures(model);
      },
    };
  }

  /** Keeps how long a request can be, when the provider says it with its refusal. */
  private learnLimit(model: string, refusal: unknown): void {
    const text = refusal instanceof ProviderHttpError
      ? `${refusal.message} ${refusal.body}`
      : (refusal instanceof Error ? refusal.message : String(refusal));
    const statedLimit = extractStatedContextLimit(text);
    if (statedLimit !== null) this.contextWindows.recordContextWindowRejection(model, statedLimit);
  }

  /** What a request cost; `undefined` when that is not known. */
  private usageCost(model: string, usage: NonNullable<ParsedLlmResponse['usage']>, endpoint: NativeProviderEndpoint): number | undefined {
    if (endpoint.localOnly) return undefined;
    return computeUsageCostUsd(model, billedParts(usage), this.prices()) ?? undefined;
  }

  /** Compares requests to a model by their cost: in US dollars, or in tokens of input where nobody knows a price. */
  private costScale(model: string): (usage: NonNullable<ParsedLlmResponse['usage']>) => number {
    const { provider, bareModel } = parseProviderModel(model, this.getCustomProviderIds());
    // A subscription counts them in the same proportion.
    const priced = provider === 'openai-codex' ? `openai/${bareModel}` : model;
    const inDollars = (usage: NonNullable<ParsedLlmResponse['usage']>): number => computeUsageCostUsd(priced, billedParts(usage), this.prices()) ?? 0;
    if (inDollars({ inputTokens: 1_000, outputTokens: 0, cacheReadTokens: 1_000 }) > 0) return inDollars;
    return (usage) => {
      const { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens } = billedParts(usage);
      return inputTokens + 5 * outputTokens + 0.1 * cacheReadTokens + 1.25 * cacheWriteTokens;
    };
  }

  /** The models to ask for pictures, as `provider/model`, the first one first. */
  private async imageModelsFor({ providerId, modelId }: Pick<ImageWish, 'providerId' | 'modelId'>, chatModel: string | undefined): Promise<readonly string[]> {
    const providers = await this.listProvidersAsync();
    const known = new Set(providers.map(({ id }) => id.toLowerCase()));
    const provider = providerId?.trim().toLowerCase();
    const model = modelId?.trim();
    if (model) {
      if (provider) return [model.toLowerCase().startsWith(`${provider}/`) ? model : `${provider}/${model}`];
      if (known.has(parseProviderModel(model, known).provider ?? '')) return [model];
    }
    if (provider) {
      const models = this.modelCatalog.imageModels(provider);
      if (models.length > 0) return models;
      throw new Error(`No model of ${providers.find(({ id }) => id.toLowerCase() === provider)?.displayName ?? `"${provider}"`} is known to make pictures. Name the model too, or leave the provider out.`);
    }
    const ofChat = chatModel === undefined ? undefined : parseProviderModel(chatModel, known).provider;
    // The provider that answers in the chat, then those that are paid for already.
    const rank = (id: string): number => (id === ofChat ? 0 : SUBSCRIPTION_PROVIDERS.has(id) ? 1 : 2);
    const connected = providers.filter(({ configured, isConnection }) => configured && !isConnection).map(({ id }) => id.toLowerCase());
    const models = connected.toSorted((a, b) => rank(a) - rank(b)).flatMap((id) => this.modelCatalog.imageModels(id));
    if (model) {
      const named = models.filter((one) => one.toLowerCase().endsWith(`/${model.toLowerCase()}`));
      return named.length > 0 ? named : [...new Set(models.map((one) => one.slice(0, one.indexOf('/'))))].map((id) => `${id}/${model}`);
    }
    return models;
  }

  /**
   * Has a picture made. Of the providers that are connected, the next one is asked when one doesn't have the model.
   * `chatModel` is the one that answers in the chat: its provider comes first.
   */
  async generateImages(wish: ImageWish, chatModel: string | undefined, signal: AbortSignal): Promise<MadePictures & { readonly model: string }> {
    const models = await this.imageModelsFor(wish, chatModel);
    if (models.length === 0) {
      throw new Error('None of the connected providers makes pictures. The user can connect OpenAI, Google Gemini, OpenRouter or xAI in the settings, or sign in with ChatGPT there.');
    }
    const env = this.options.env ?? process.env;
    const fetchImpl = this.options.fetchImpl ?? fetch;
    const problems: string[] = [];
    for (const model of models) {
      try {
        const endpoint = (await this.resolveLiveEndpoint(model, env, fetchImpl, signal))?.ep;
        if (!endpoint || !canReach(endpoint)) throw new Error(`${endpoint?.name ?? model} has no key.`);
        const made = await withRetry(() => askForPictures({
          endpoint, model: model.slice(model.indexOf('/') + 1), wish, signal, fetchImpl, secretValues: this.getEffectiveSecretValues(),
        }), { signal, maxRetries: this.options.maxRetries ?? 2, initialDelayMs: this.options.retryBaseDelayMs ?? 250 });
        return { ...made, model };
      } catch (err) {
        if (signal.aborted || !isNotThere(err)) throw err;
        problems.push(err instanceof Error ? err.message : String(err));
      }
    }
    throw new Error([...new Set(problems)].join(' '));
  }

  /** Resolve a live endpoint for `model`, transparently exchanging GitHub Copilot OAuth tokens when needed. */
  private async resolveLiveEndpoint(
    model: string,
    env: Readonly<Record<string, string | undefined>>,
    fetchImpl: FetchLike,
    signal?: AbortSignal,
    onWaiting?: DriverTurnCallbacks['onWaiting'],
  ): Promise<{ readonly ep: NativeProviderEndpoint; readonly fromCustomResolver: boolean } | undefined> {
    const resolved = this.withLocalContext(model, resolveLiveProviderEndpoint(this.discoveryContext(), model, env, fetchImpl, signal), fetchImpl, signal);
    if (!signal) return resolved;
    let isWaiting = false;
    const late = onWaiting && setTimeout(() => {
      const by = this.passwordManagerAskedFor(model);
      if (!by || signal.aborted) return;
      isWaiting = true;
      onWaiting(`Waits for ${by} to give the key. Unlock it if it is locked.`);
    }, SAYS_THAT_IT_WAITS_AFTER_MS);
    try {
      // Another password manager can take minutes to give the key, and doesn't hear of a stop.
      await doneOrAborted(resolved, signal);
    } finally {
      clearTimeout(late);
      if (isWaiting) onWaiting?.(undefined);
    }
    if (signal.aborted) {
      resolved.catch(() => {});
      signal.throwIfAborted();
    }
    return resolved;
  }

  /** The password manager that has not answered yet for a key that this model needs. */
  private passwordManagerAskedFor(model: string): string | undefined {
    const providers = this.listProviders();
    const { provider } = parseProviderModel(model, new Set(providers.map(({ id }) => id.toLowerCase())));
    const id = provider ?? inferProviderFamily(model);
    const hold = providers.find((one) => one.id.toLowerCase() === id)?.hold;
    return hold?.why === 'awaited' ? hold.by : undefined;
  }

  /** Every provider and connection with what is set up of it now, and the models it offers first. */
  listProviders(): ProviderWithStatus[] {
    return listProvidersWithStatus(this.discoveryContext()).map(this.withFirstModels);
  }

  /** Async variant of `listProviders()` that resolves external secret refs such as `op://`. */
  async listProvidersAsync(): Promise<ProviderWithStatus[]> {
    return (await listProvidersWithStatusAsync(this.discoveryContext())).map(this.withFirstModels);
  }

  private readonly withFirstModels = (provider: ProviderWithStatus): ProviderWithStatus =>
    (provider.defaultModels.length > 0 ? provider : { ...provider, defaultModels: this.modelCatalog.suggestedModels(provider) });

  async probeStatus(): Promise<DriverStatusRecord> {
    const configured = (await this.listProvidersAsync()).filter((p) => p.configured);
    return {
      id: 'native',
      displayName: this.displayName,
      installed: true,
      authenticated: configured.length > 0 || Boolean(this.options.resolveEndpoint),
      models: configured.flatMap((p) => p.defaultModels),
      capabilities: this.capabilities,
    };
  }

  async startSession(sessionOpts: NativeDriverSessionOptions): Promise<NativeDriverSession> {
    const session = this.openSession(sessionOpts);
    while (true) {
      const priorSession = this.activeSessions.get(sessionOpts.sessionId);
      if (!priorSession) break;
      await priorSession.stop().catch(() => {});
      if (this.activeSessions.get(sessionOpts.sessionId) === priorSession) {
        this.activeSessions.delete(sessionOpts.sessionId);
      }
    }
    this.activeSessions.set(sessionOpts.sessionId, session);
    return session;
  }

  /** @param from the session that this one is a twin of: it only asks for an answer ahead, and does nothing with it */
  private openSession(sessionOpts: NativeDriverSessionOptions, from?: FromSession): NativeDriverSession {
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
    let activeModel = sessionOpts.model ?? DEFAULT_MODEL;
    let currentResolvedModel = activeModel;
    let isModelChosen = from?.isModelChosen ?? sessionOpts.model !== undefined;
    let automaticModel = from?.automaticModel;
    let reasoningEffort = askedLevel(sessionOpts.reasoningEffort);
    const nextMessageId = (): string => `msg_${randomUUID().slice(0, 12)}`;
    const listDirectWireTools = (): CoreToolDefinition[] => this.directTools(sessionOpts.sessionId);
    const finder = finderFor([], listDirectWireTools);
    const history: ConversationMessage[] = [];
    if (sessionOpts.systemPrompt) {
      history.push({ id: 'sys_0', role: 'system', content: sessionOpts.systemPrompt });
    }
    for (const m of sessionOpts.history ?? []) {
      if (m.role === 'system' && sessionOpts.systemPrompt && (m.id === 'sys_0' || m.content === sessionOpts.systemPrompt)) continue;
      history.push({ ...m, id: m.id ?? nextMessageId() });
    }
    /** The provider refused the thinking the conversation has. The next answer says it from then on. */
    let isThinkingRefused = from?.isThinkingRefused ?? false;
    const onThinkingRefused = (): void => { isThinkingRefused = true; };
    const systemTokens = (): number =>
      estimateConversationTokens(history.filter((m) => m.role === 'system') as readonly CompactableMessage[]);
    const fits = from?.fits ?? new ToolFits(() => {
      const used = new Map(this.toolUse);
      // What this chat has used counts most, also after a restart.
      for (const { name } of history.flatMap((m) => m.toolCalls ?? [])) used.set(nameForModels(name), (used.get(nameForModels(name)) ?? 0) + 1_000);
      return used;
    });
    /** What the instructions and the conversation can take beside the tools and an answer. */
    const besideTools = (tokens: number, mdl: string): number =>
      tokens - this.toolTokens(sessionOpts.sessionId, mdl, history, fits) - shortestAnswerRoom(tokens);
    /** For each model, how many tokens its provider counted in the last request for one that was estimated here. */
    const countedPerEstimated = new Map<string, number>(from?.countedPerEstimated);
    /** For each model whose provider makes room for a longest answer when a request names none: how long that is. */
    const answerOfProvider = new Map<string, number>(from?.answerOfProvider);
    const fileTarget = (mdl: string, ep: NativeProviderEndpoint, fileSignal: AbortSignal): FileTarget =>
      this.fileTarget(mdl, ep, () => Math.max(1_000, besideTools(this.contextWindows.resolve(mdl).tokens, mdl) - systemTokens()), fileSignal);
    let currentAbort: AbortController | null = null;
    /** What the reply that runs takes in. */
    let openReply: WorkBeside | undefined;
    let closed = false;
    let turnInFlight = false;
    const preservePrefixCache = this.options.preservePrefixCache ?? true;
    let turnOneCompleted = from?.turnOneCompleted ?? false;
    let pinnedWireTools: CoreToolDefinition[] | undefined = from?.pinnedWireTools && [...from.pinnedWireTools];
    let lastToolNames: string[] = [...from?.lastToolNames ?? []];
    let sessionSpendUsd = sessionOpts.spentUsd ?? 0;
    let notShortened = from?.notShortened;
    const compactionManager = new CompactionManager({
      sessionId: sessionOpts.sessionId,
      contextWindow: () => this.contextWindows.resolve(currentResolvedModel).tokens,
    });
    if (from) compactionManager.restoreContextEdits(from.contextEdits);
    const cumulativeTracked = extractCumulativeTrackedFiles(history as readonly CompactableMessage[]);
    const trackedReadFiles = new Set<string>(cumulativeTracked.read);
    const trackedModifiedFiles = new Set<string>(cumulativeTracked.modified);

    let lastAnswering = from?.lastAnswering;
    /** The models that answered since another one was chosen. Of those that take over for it, each is new only once. */
    const answeredFor = { chosen: from?.answeredFor.chosen, models: new Set<string>(from?.answeredFor.models) };
    /** What was said about thinking levels. It holds for every answer, and is said with the first. */
    const saidOfLevels = new Set<string>();
    /** Sends a request in the format of its provider. */
    const askWire = (
      ep: NativeProviderEndpoint,
      mdl: string,
      messages: readonly WireMessage[],
      allTools: readonly CoreToolDefinition[],
      cbs: ModelCallbacks,
      signal: AbortSignal,
      retries: { readonly maxRetries: number; readonly baseDelayMs: number; readonly canRetry?: (() => boolean) | undefined },
      { longestAnswer, wished, noCacheWrite, isOnlyRead, onNote }: {
        readonly longestAnswer?: number | undefined;
        readonly wished?: WishedFields | undefined;
        readonly noCacheWrite?: boolean | undefined;
        /** The model writes no answer. */
        readonly isOnlyRead?: boolean | undefined;
        readonly onNote?: ((note: string) => void) | undefined;
      },
    ): Promise<ParsedLlmResponse> => {
      const customProviderIds = this.getCustomProviderIds();
      const provId = parseProviderModel(mdl, customProviderIds).provider ?? ep.kind;
      const secrets = this.getEffectiveSecretValues();
      const thinking = this.modelCatalog.thinkingOf(mdl);
      const send = (sent: readonly WireMessage[], tools: readonly CoreToolDefinition[]): Promise<ParsedLlmResponse> => {
        if (ep.kind === 'anthropic') {
          return callAnthropic(ep, mdl, sent, tools, cbs, signal, fetchImpl, reasoningEffort, retries, {
            config: this.options.cacheConfig,
            noCacheWrite,
            isOnlyRead,
            providerId: provId,
            customProviderIds,
            maxOutputTokens: this.modelCatalog.listedLimits(mdl)?.maxOutputTokens,
            thinking,
            maxTokensOverride: longestAnswer,
            wished,
            isWithoutThinking: isThinkingRefused,
            onThinkingRefused,
          }, secrets);
        }
        if (ep.kind === 'google') {
          return callGemini(
            ep, mdl, sent, tools, cbs, signal, fetchImpl, reasoningEffort, retries, noCacheWrite ? undefined : this.geminiCache,
            secrets, customProviderIds, thinking, isOnlyRead ? { longest: 1 } : wished,
          );
        }
        return callOpenAi(ep, mdl, sent, tools, cbs, signal, fetchImpl, reasoningEffort, retries, {
          noCacheWrite,
          cacheConfig: this.options.cacheConfig,
          isOnlyRead,
          sessionId: sessionOpts.sessionId,
          providerId: normalizeHealthProviderKey(provId),
          customProviderIds,
          longestAnswer,
          wished,
          thinking,
          endpoints: this.modelCatalog.inputs.of(mdl).endpoints,
          onNote: (note) => {
            if (!onNote || saidOfLevels.has(note)) return;
            saidOfLevels.add(note);
            onNote(note);
          },
          isWithoutThinking: isThinkingRefused,
          onThinkingRefused,
        }, secrets);
      };
      if (this.isOnDemand(mdl, ep)) return send(messages, allTools);
      const own = withoutFinder(allTools);
      const fitted = fits.of(mdl, this.contextWindows.resolve(mdl).tokens, own);
      return fitted ? callWithFittedTools(fitted, messages, own, send) : send(messages, own);
    };

    const keepalive = from ? undefined : new CacheKeepalive(() => this.keepaliveSettings());
    /** How the provider is made to go on keeping a request it has answered; undefined when that is of no use. */
    const keptRequest = (
      mdl: string,
      ep: NativeProviderEndpoint,
      messages: readonly ConversationMessage[],
      tools: readonly CoreToolDefinition[],
      startedAt: number,
      answered: ParsedLlmResponse['usage'],
    ): KeptRequest | undefined => {
      const provider = normalizeHealthProviderKey(parseProviderModel(mdl, this.getCustomProviderIds()).provider ?? ep.kind);
      const keeping = ep.localOnly || ep.isConnection ? undefined : keepingOf(provider, mdl, startedAt);
      const { inputTokens = 0, cacheReadTokens = 0, cacheWriteTokens = 0 } = answered ?? {};
      if (!keeping || inputTokens < keeping.leastTokens) return undefined;
      // Claude says what it keeps.
      if (ep.kind === 'anthropic' && cacheReadTokens + cacheWriteTokens === 0) return undefined;
      const costOf = this.costScale(mdl);
      const whole = { inputTokens, outputTokens: 0, cacheReadTokens: inputTokens };
      return {
        keeping,
        startedAt,
        readCost: costOf(whole),
        storeCost: costOf({ inputTokens, outputTokens: 0, cacheWriteTokens: inputTokens }),
        readAgain: async (signal) => {
          const budget = this.keepaliveSettings().budgetUsd ?? Infinity;
          if (sessionSpendUsd + (this.usageCost(mdl, whole, ep) ?? 0) >= budget) return undefined;
          // Some keys are good for an hour only, and the user can have taken this one out.
          const now = await this.resolveLiveEndpoint(mdl, env, fetchImpl, signal).catch(() => undefined);
          if (!now || (!canReach(now.ep) && !now.fromCustomResolver)) return undefined;
          const sent = await this.modelFiles.asLastSent(fileTarget(mdl, now.ep, signal), withoutStopped(messages, mdl), signal);
          const count = (said: ParsedLlmResponse['usage']): number => {
            // One that was left before its end doesn't say what it used.
            const isSaid = said !== undefined && said.inputTokens > 0;
            const used = isSaid ? said : whole;
            const costUsd = this.usageCost(mdl, used, now.ep);
            sessionSpendUsd += costUsd ?? 0;
            sessionOpts.onUsageOutsideTurn?.({ ...used, model: mdl, ...(costUsd === undefined ? {} : { costUsd, ...(isSaid ? {} : { costIs: 'estimated' as const }) }) });
            return costOf(used);
          };
          const { usage } = await withResponseObserver({ onHeaders: () => {}, onBrokenOff: ({ said }) => { if (said) count(said); } }, () =>
            callWithModelNames(sent, tools, (wireMessages, wireTools) => askWire(
              now.ep, mdl, wireMessages, wireTools, { onDelta: () => {} }, signal, { maxRetries: 0, baseDelayMs: 0 }, { isOnlyRead: true },
            )));
          return count(usage);
        },
      };
    };

    const aboutNow = (): string | undefined => this.options.aboutNow?.(
      sessionOpts.cwd, !isNonOwnerTurn(sessionOpts.turnInputParty, this.options.env) && !isNonOwnerTurn(sessionOpts.turnInputParty, process.env),
    );
    const session: NativeDriverSession = {
      driverId: 'native',
      sessionId: sessionOpts.sessionId,
      sendTurn: async (prompt: string, callbacks: NativeDriverTurnCallbacks, signal: AbortSignal): Promise<DriverTurnResult> => {
        if (closed) {
          throw new Error(programClosed(PROGRAM_NAMES.native));
        }
        if (turnInFlight) {
          throw new Error(programBusy(PROGRAM_NAMES.native));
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
        const turnUserMessageId =
          typeof callbacks.userMessageId === 'string' && callbacks.userMessageId.trim().length > 0
            ? callbacks.userMessageId.trim()
            : nextMessageId();
        /** The message the reply is being written in. It goes on in another one below what it takes in. */
        let turnAssistantMessageId =
          typeof callbacks.assistantMessageId === 'string' && callbacks.assistantMessageId.trim().length > 0
            ? callbacks.assistantMessageId.trim()
            : nextMessageId();
        const beside = new WorkBeside(localAbort.signal);
        // A program that asked for a reply wants the one to its request.
        const canTalk = !callbacks.asked && !from;
        if (canTalk) openReply = beside;
        let toldUpTo = history.length;
        /** When the conversation was made shorter since it was last told. */
        let shortened: Shortened | undefined;
        const wishes: ReplyWishes = callbacks.asked?.wishes ?? {};
        const keeper = new WishKeeper(wishes);
        const typed = callbacks.userText ?? prompt;
        const now = (from?.ahead ?? callbacks.ahead)?.now ?? aboutNow();
        const told = [now, prompt, wishes.form && `[${wishes.form.note}]`].filter(Boolean).join('\n\n');
        history.push({
          id: turnUserMessageId,
          role: 'user',
          content: told,
          ...(typed === told ? {} : { written: typed }),
          ...(callbacks.attachments && callbacks.attachments.length > 0 ? { attachments: callbacks.attachments } : {}),
        });
        let assistantCommitted = false;
        /** What the model has written of an answer that is not in the conversation yet. */
        let unfinishedText = '';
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
        const addAnswer = (answer: Omit<ConversationMessage, 'role' | 'turnMessageId'>): void => {
          history.push({
            ...answer,
            turnMessageId: turnAssistantMessageId,
            role: 'assistant',
            ...(isThinkingRefused ? { isEarlierThinkingRefused: true } : {}),
          });
          isThinkingRefused = false;
          assistantCommitted = true;
          pendingRepairUserMessageId = undefined;
          unfinishedText = '';
        };
        const tellConversation = (): void => {
          // A prompt for a repair can still be taken back.
          if (pendingRepairUserMessageId || (!shortened && toldUpTo >= history.length)) return;
          const news = shortened ? history.filter((m) => m.id !== 'sys_0') : history.slice(toldUpTo);
          callbacks.onConversation?.(news, shortened);
          shortened = undefined;
          toldUpTo = history.length;
        };
        const afterCompaction = (summary?: CompactionSnapshot): void => {
          shortened = { summary };
          notShortened = undefined;
          fits.forget();
          if (preservePrefixCache && turnOneCompleted) {
            const postCompactTools = listDirectWireTools();
            pinnedWireTools = withFinder(postCompactTools, listDirectWireTools);
            lastToolNames = postCompactTools.map((t) => t.name);
          }
        };
        /** Set as long as the rules of a provider have the last word, with the models that refused the message. */
        let stoppedFor: ReadonlySet<string> | undefined;
        /** The conversation keeps the turn however it ended, so that the next one goes on from it. */
        const keepTurn = (): void => {
          cleanupOrphanedRepairPrompt();
          if (unfinishedText.trim()) addAnswer({ id: turnAssistantMessageId, content: unfinishedText });
          if (stoppedFor) addAnswer({ id: nextMessageId(), content: '', stoppedFor: [...stoppedFor] });
          history.push(...takenIn(true).all);
          tellConversation();
        };
        const takenIn = (isOver: boolean) => {
          const { results, messages, requests } = beside.take(isOver);
          return { requests, all: [...results.map((result) => ({ id: nextMessageId(), ...result })), ...messages] };
        };
        const noteRules = (err: unknown, mdl: string): void => {
          stoppedFor = noteStopped(stoppedFor, err, mdl);
          // What such an answer holds stays on the screen, but the model does not get it again.
          if (err instanceof StoppedByRules) unfinishedText = '';
        };
        try {
        if (signal.aborted) {
          return { content: '', cancelled: true };
        }

        const ahead = from?.ahead ?? callbacks.ahead;
        /** Asks a model, unless that was done for the answer that was begun ahead. */
        const once = <T>(what: string, decide: () => Promise<T>): Promise<T> => (ahead ? ahead.once(what, decide) : decide());
        const resolveJudgmentPort = (): JudgmentPort | undefined => this.resolveJudgmentPort();
        const dynamicFallbacks = typeof this.options.fallbackModels === 'function'
          ? this.options.fallbackModels()
          : (this.options.fallbackModels ?? []);
        const expandCandidate = async (modelRef: string): Promise<string[]> => {
          if (modelRef.trim().toLowerCase().startsWith('multi/')) {
            const backends = await this.modelCatalog.resolveSyntheticBackendsAsync(modelRef);
            if (backends.length > 0) return backends;
          }
          return [this.modelCatalog.wholeId(modelRef)];
        };
        let tierPreferredModel: string | undefined;
        const hasConfiguredTierModels = Boolean(
          this.options.tierModels
          && Object.values(this.options.tierModels).some((m) => typeof m === 'string' && m.trim().length > 0),
        );
        if (hasConfiguredTierModels && resolveJudgmentPort()) {
          const routedDecision = await once('tier', () => this.routeDecisionWithBattery({
            prompt,
            signal: localAbort.signal,
          }));
          const mapped = this.options.tierModels?.[routedDecision.tier];
          if (mapped && mapped.trim().length > 0) {
            tierPreferredModel = mapped.trim();
          }
        }
        if (!isModelChosen) {
          automaticModel = await this.automaticModel(automaticModel, localAbort.signal);
          if (localAbort.signal.aborted) return { content: '', cancelled: true };
          if (!isModelChosen && automaticModel) activeModel = automaticModel;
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
        /** The same for a model at each of its providers. */
        const nameOfModel = (candModel: string): string =>
          canonicalModelSlug(extractBareModelName('', stripProviderPrefix(candModel, this.getCustomProviderIds())));
        // Of one model alone there is nothing to choose.
        const judgeReadiness = new Set(candidateModels.map(nameOfModel)).size > 1 && resolveJudgmentPort() !== undefined;
        const capable = new Map<string, boolean>();
        const buildReadinessCandidate = (candModel: string): ModelReadinessCandidate => ({
          id: candModel,
          contextWindow: this.contextWindows.resolve(candModel).tokens,
          supportsTools: true,
          supportsReasoning: this.modelCatalog.thinkingOf(candModel)?.canThink,
        });
        let resolvedModel = activeModel;
        let endpoint: NativeProviderEndpoint | undefined;
        let firstReadyIncapable: { ep: NativeProviderEndpoint; model: string } | undefined;
        let firstUnhealthyReady: { ep: NativeProviderEndpoint; model: string } | undefined;
        let firstWithoutKey: string | undefined;
        let firstEndpointError: unknown;
        /** Which keys the endpoint in use was made with. */
        let keysSeen = this.providerHealth.changes;
        const noKeyError = (model: string): Error => {
          const customProviders = this.loadCustomProviders();
          const id = parseProviderModel(model, new Set(customProviders.map((p) => p.id.toLowerCase()))).provider || makerOf(model);
          const spec = BUILTIN_PROVIDER_MAP.get(id) ?? customProviders.find((p) => p.id.toLowerCase() === id);
          return new Error(noKeyYet(spec?.displayName ?? id, model, SIGN_IN_PROVIDERS.has(id)));
        };
        for (const cand of candidateModels) {
          let resolved: { readonly ep: NativeProviderEndpoint; readonly fromCustomResolver: boolean } | undefined;
          try {
            resolved = await this.resolveLiveEndpoint(cand, env, fetchImpl, localAbort.signal, callbacks.onWaiting);
          } catch (epErr) {
            if (!firstEndpointError) firstEndpointError = epErr;
            if (localAbort.signal.aborted) {
              firstEndpointError = epErr;
              break;
            }
            continue;
          }
          if (!resolved) continue;
          const { ep, fromCustomResolver } = resolved;
          const candCustomIds = new Set(this.loadCustomProviders().map((p) => p.id.toLowerCase()));
          const candPrefix = parseProviderModel(cand, candCustomIds).provider ?? '';
          const isReady = canReach(ep) || fromCustomResolver;
          if (isReady) {
            const provKey = normalizeHealthProviderKey(candPrefix || ep.kind);
            const heldUnhealthy = this.providerHealth.getProviderStatus(provKey) !== undefined;
            if (!heldUnhealthy) {
              if (judgeReadiness) {
                const name = nameOfModel(cand);
                const isCapable = capable.get(name) ?? (await once(`ready ${name}`, () => this.evaluateModelReadiness({
                  candidateModel: buildReadinessCandidate(cand),
                  taskSummary: firstChars(prompt, 600),
                  signal: localAbort.signal,
                }))).capable;
                capable.set(name, isCapable);
                if (!isCapable) {
                  if (!firstReadyIncapable) firstReadyIncapable = { ep, model: cand };
                  continue;
                }
              }
              endpoint = ep;
              resolvedModel = cand;
              break;
            }
            if (!firstUnhealthyReady) firstUnhealthyReady = { ep, model: cand };
            continue;
          }
          firstWithoutKey ??= cand;
        }
        if (!endpoint && localAbort.signal.aborted && firstEndpointError instanceof Error) {
          throw firstEndpointError;
        }
        if (!endpoint && firstReadyIncapable) {
          endpoint = firstReadyIncapable.ep;
          resolvedModel = firstReadyIncapable.model;
        }
        if (!endpoint && firstUnhealthyReady) {
          endpoint = firstUnhealthyReady.ep;
          resolvedModel = firstUnhealthyReady.model;
        }
        // That no key was entered for another model says nothing about the one that was asked.
        if (!endpoint && firstEndpointError instanceof Error
          && (saysKeyNotGiven(firstEndpointError.message) || saysProviderSetting(firstEndpointError.message))) throw firstEndpointError;
        if (!endpoint && firstWithoutKey !== undefined) {
          if (!isModelChosen && !automaticModel) throw new Error(await this.modelCatalog.whyNoModel() ?? NO_MODEL_YET);
          throw noKeyError(firstWithoutKey);
        }
        if (!endpoint) {
          if (firstEndpointError instanceof Error) throw firstEndpointError;
          throw new Error(this.modelCatalog.whyNoPool(activeModel) ?? noProviderFor(activeModel));
        }
        currentResolvedModel = resolvedModel;
        /** Takes the key and the address that count now. False when they are the same as before, or cannot be read. */
        const renewAccess = async (before: NativeProviderEndpoint): Promise<boolean> => {
          const changes = this.providerHealth.changes;
          const now = await this.resolveLiveEndpoint(resolvedModel, env, fetchImpl, localAbort.signal).catch((err: unknown) => {
            if (isAbortLikeError(err, localAbort.signal)) throw err;
            return undefined;
          });
          if (!now) return false;
          if (!canReach(now.ep) && !now.fromCustomResolver) throw noKeyError(resolvedModel);
          keysSeen = changes;
          endpoint = now.ep;
          return accessOf(now.ep) !== accessOf(before);
        };
        /** What came of a request, unless a key was changed in the meantime: then it was sent with the former one. */
        const noteOutcome = (provider: string, err?: unknown): void => {
          if (this.providerHealth.changes !== keysSeen) return;
          this.providerHealth.recordCallOutcome(provider, err);
          const held = err === undefined ? undefined : this.providerHealth.getProviderStatus(provider);
          if (held) this.rateLimitTracker.refusedUntil(held.provider, held.until);
        };

        let turnUsage: DriverTurnUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 };
        let fullText = '';
        let turnReactiveCompactionCount = 0;
        const MAX_PROACTIVE_COMPACTIONS_PER_TURN = 2;
        let turnProactiveCompactionCount = 0;
        let proactiveCompactionSuppressedThisTurn = false;
        let completionRepairsUsed = 0;
        /** So many answers in a row broke off in their middle. */
        let lostAnswers = 0;
        let pendingRepairContext: string | undefined;
        let needsSemanticRepairSeparator = false;
        let toolsExecutedThisTurn = false;
        let isAskedForWords = false;
        let toolRoundsExecuted = 0;
        let isComplete = false;
        let hitToolRoundLimit = false;
        const rawMaxRounds = typeof this.options.maxToolRounds === 'function'
          ? this.options.maxToolRounds()
          : this.options.maxToolRounds;
        const maxRounds = normalizeMaxToolRounds(rawMaxRounds);
        const failedModelsThisTurn = new Set<string>();
        let failedToolRounds = 0;
        /** Ends the reply when the agent gets nowhere. */
        const noteFailedTools = (): void => {
          failedToolRounds += 1;
          if (failedToolRounds < MAX_FAILED_TOOL_ROUNDS) return;
          const last = history.findLast((m) => m.role === 'tool')?.content.replace(/^Error: /, '').trim().split('\n', 1)[0] ?? '';
          throw new Error(toolsFailed(failedToolRounds, redactKnownValues(firstChars(last, 400), this.getEffectiveSecretValues())));
        };

        const appendFullText = (chunk: string): void => {
          if (!chunk) return;
          if (needsSemanticRepairSeparator) {
            if (isInLine(fullText)) {
              fullText += '\n\n';
            }
            needsSemanticRepairSeparator = false;
          }
          fullText += chunk;
          hasWords ||= chunk.trim() !== '';
        };

        /** The last character of the message the reply is being written in; nothing as long as it has no text. */
        let endOfShown = '';
        const show = (text: string): void => {
          if (!text) return;
          endOfShown = text.slice(-1);
          callbacks.onDelta(text);
        };
        /** Writes in the reply, up to where a program wants it to end. */
        const write = (text: string): string => {
          const out = keeper.pass(text);
          show(out);
          return out;
        };
        /** What was held back because the reply might have ended with it. */
        const writeRest = (): void => {
          const out = keeper.rest();
          show(out);
          unfinishedText += out;
        };
        /** What comes next is a text of its own. */
        const beginAnew = (): void => { if (endOfShown && endOfShown !== '\n') show('\n\n'); };
        /** All the user has asked for in this turn. */
        let request = prompt;
        /** Whether the model has said anything to the newest message. */
        let hasWords = false;
        /** The rounds of tools the reply can still come to. A message the user writes into it is a new request, with as many of its own. */
        let lastRound = maxRounds;
        const noteRoundLimit = async (round: number): Promise<void> => {
          if (beside.hasMessage) lastRound = Math.max(lastRound, round + 2);
          if (round + 1 < lastRound) return;
          hitToolRoundLimit = beside.isDone;
          if (hitToolRoundLimit) return;
          // What goes on beside isn't ended for that, and its result is still read.
          await beside.untilNews();
          lastRound = round + 2;
        };
        /** The model has read what the user wrote into the reply, so what it says now stands below that. */
        const goOnBelow = (): void => {
          const before = turnAssistantMessageId;
          turnAssistantMessageId = callbacks.onTakenIn?.() ?? before;
          if (turnAssistantMessageId !== before) endOfShown = '';
          needsSemanticRepairSeparator = true;
        };
        /** Of the text of an answer in several parts, what stands before the next one. */
        let answerSoFar = '';
        /** The model has nothing more to do or to say for now, but a call still goes on, or the user has just written something. */
        const untilNews = async (round: number, { text, thinkingBlocks }: ParsedLlmResponse): Promise<void> => {
          if (text.trim()) addAnswer({ id: nextMessageId(), content: text, ...(thinkingBlocks?.length ? { thinkingBlocks } : {}) });
          else cleanupOrphanedRepairPrompt();
          needsSemanticRepairSeparator = true;
          answerSoFar = '';
          lastRound = Math.max(lastRound, round + 2);
          callbacks.onSpoken?.();
          await beside.untilNews();
        };
        /** The reason stands below what was said, and the reply goes on below that. */
        const sayUnanswered = (err: unknown): void => {
          const before = turnAssistantMessageId;
          turnAssistantMessageId = callbacks.onUnanswered?.(err) ?? before;
          if (turnAssistantMessageId !== before) endOfShown = '';
        };
        /**
         * A request failed for good. That ends the reply only when nothing goes on beside it and nothing waits for the model.
         * Else the reason is said where the answer would stand, and with the next result or message the model is asked again.
         */
        const goesOnWithout = async (round: number, err: unknown): Promise<boolean> => {
          if (from || localAbort.signal.aborted || beside.isDone) return false;
          cleanupOrphanedRepairPrompt();
          if (unfinishedText.trim()) {
            appendFullText(unfinishedText);
            addAnswer({ id: nextMessageId(), content: unfinishedText });
          }
          unfinishedText = '';
          if (stoppedFor) addAnswer({ id: nextMessageId(), content: '', stoppedFor: [...stoppedFor] });
          stoppedFor = undefined;
          tellConversation();
          needsSemanticRepairSeparator = true;
          answerSoFar = '';
          failedToolRounds = 0;
          failedModelsThisTurn.clear();
          lastRound = Math.max(lastRound, round + 2);
          sayUnanswered(err);
          await beside.untilNews();
          return true;
        };
        let formRepairsUsed = 0;
        let lastRequest: LastRequest & { readonly tools: readonly CoreToolDefinition[] } | undefined;
        let answer: AskedAnswer | undefined;

        /** Ends a reply that could go on, in the reply itself. */
        const sayWhyItStops = (why: string): string => {
          const notice = `[This reply stops here: ${why} Write "continue" to go on.]`;
          needsSemanticRepairSeparator = false;
          const chunk = endOfShown && !fullText.endsWith('\n\n') ? `${endOfShown === '\n' ? '\n' : '\n\n'}${notice}` : notice;
          appendFullText(chunk);
          show(chunk);
          answer = answerAs(keeper, fullText, answerSoFar || fullText, true);
          return notice;
        };

        const usageByModel = new Map<string, DriverTurnUsage>();
        let isPriceMissing = false;
        let isEstimated = false;
        const addUsage = (before: DriverTurnUsage, usage: NonNullable<ParsedLlmResponse['usage']>, cost: number | undefined): DriverTurnUsage => {
          const sum = (known: number | undefined, more: number | undefined): number | undefined =>
            (more === undefined ? known : (known ?? 0) + more);
          return {
            inputTokens: before.inputTokens + usage.inputTokens,
            outputTokens: before.outputTokens + usage.outputTokens,
            cacheReadTokens: (before.cacheReadTokens ?? 0) + (usage.cacheReadTokens ?? 0),
            cacheWriteTokens: sum(before.cacheWriteTokens, usage.cacheWriteTokens),
            thinkingTokens: sum(before.thinkingTokens, usage.thinkingTokens),
            costUsd: sum(before.costUsd, cost),
          };
        };
        const countUsage = (usage: NonNullable<ParsedLlmResponse['usage']>, model: string, usedEndpoint: NativeProviderEndpoint): void => {
          const cost = this.usageCost(model, usage, usedEndpoint);
          if (cost !== undefined) sessionSpendUsd += cost;
          else if (!usedEndpoint.localOnly && !this.usedModel(model).isSubscription) isPriceMissing = true;
          usageByModel.set(model, { ...addUsage(usageByModel.get(model) ?? { inputTokens: 0, outputTokens: 0 }, usage, cost), model });
          const all = addUsage(turnUsage, usage, cost);
          const costIs = isPriceMissing ? 'incomplete' : isEstimated ? 'estimated' : undefined;
          turnUsage = {
            ...all,
            ...(costIs && all.costUsd !== undefined ? { costIs } : {}),
            // The reply is named after the model that wrote it, not after the one that was asked first. Nobody else knows one that was chosen by itself.
            ...(model !== activeModel || !isModelChosen ? { model } : {}),
            byModel: [...usageByModel.values()],
          };
        };
        /** Providers charge for a request that was stopped or broke off too. What they had not said by then is worked out from the length of what came. */
        const countBrokenOff = (
          { said, uncounted }: UsedSoFar,
          model: string,
          usedEndpoint: NativeProviderEndpoint,
          inputOfRequest: () => number,
          countsWithoutAnswer = false,
        ): void => {
          const known = said && said.inputTokens + said.outputTokens > 0 ? said : undefined;
          if (!known && uncounted === 0 && !countsWithoutAnswer) return;
          if (!known || uncounted > 0) isEstimated = true;
          const usage = known ?? { inputTokens: inputOfRequest(), outputTokens: 0 };
          countUsage({ ...usage, outputTokens: Math.max(usage.outputTokens, Math.ceil(uncounted / 4)) }, model, usedEndpoint);
          reportUsage();
        };
        const reportUsage = (): void => {
          try {
            callbacks.onUsage?.(turnUsage);
          } catch {
            /* isolate observer callback errors */
          }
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
          countUsage(usage, modelForCost, endpointForCost);
          this.contextWindows.recordAcceptedInputTokens(modelForCost, usage.inputTokens);
          compactionManager.recordReportedUsage(usage.inputTokens, wireMsgCount, mutationSeq);
          const hitSample = {
            inputTokens: roundFreshInput,
            cacheReadTokens: roundCacheRead,
            cacheWriteTokens: roundCacheWrite,
            cacheWriteLongTokens: roundCacheWriteLong,
          };
          this.cacheHits.recordTurn(hitSample);
          reportUsage();
        };

        const providerIdFor = (mdl: string, ep: NativeProviderEndpoint): string =>
          normalizeHealthProviderKey(parseProviderModel(mdl, this.getCustomProviderIds()).provider ?? ep.kind);

        let lastRoundLiveTools: readonly CoreToolDefinition[] | undefined;
        const resolveWireToolsAndEmitDelta = (): readonly CoreToolDefinition[] => {
          const liveTools = listDirectWireTools();
          lastRoundLiveTools = liveTools;
          if (!preservePrefixCache || !turnOneCompleted || !pinnedWireTools) {
            return withFinder(liveTools, listDirectWireTools);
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
              written: '',
              content: formatToolLoadoutDeltaNotice(delta, liveTools, fits.hasToLookUp(resolvedModel) ? 'look up'
                : pinnedNames.has(FIND_TOOLS) && this.isOnDemand(resolvedModel) ? 'load' : undefined),
            });
            lastToolNames = liveNames;
            try {
              if (!from) this.options.onToolLoadoutDelta?.({
                sessionId: sessionOpts.sessionId,
                toolsAdded: delta.toolsAdded,
                toolsRemoved: delta.toolsRemoved,
              });
            } catch {
              // Isolate observer callback errors
            }
          }
          // A server can describe a tool anew. While nothing changed, the request stays the same to the letter.
          const live = new Map(liveTools.map((t) => [t.name, t]));
          pinnedWireTools = pinnedWireTools.map((pinned) => live.get(pinned.name) ?? pinned);
          return pinnedWireTools;
        };

        const modelBefore = callbacks.lastModel ?? lastAnswering;
        if (answeredFor.chosen !== activeModel) {
          answeredFor.chosen = activeModel;
          answeredFor.models.clear();
        }
        const isNewModel = (mdl: string): boolean =>
          modelBefore !== undefined && mdl !== modelBefore && !answeredFor.models.has(mdl)
            && !(activeModel === modelBefore && expandedActive.includes(mdl));
        const saidNotes = new Set<string>();
        const sayNote = (note: string): void => {
          if (saidNotes.has(note)) return;
          saidNotes.add(note);
          callbacks.onNote?.(note);
        };

        /** Whether a server that ended an answer without saying so ends the others like this, too. When that is not known it is sent a short message. */
        const leavesOutEnd = async (ep: NativeProviderEndpoint, mdl: string, signal: AbortSignal): Promise<boolean> => {
          const server = `${ep.baseUrl} ${mdl}`;
          if (this.leftOutEnds.get(server)) return true;
          let isLeftOut = false;
          let hasThought = false;
          try {
            const { usage } = await invokeWithEndpoint(
              { ...ep, leavesOutEnd: () => Promise.resolve(isLeftOut = true) },
              mdl,
              [{ role: 'user', content: 'Answer with "ok".' }],
              [],
              { onDelta: () => {}, onThinkingDelta: () => { hasThought = true; } },
              { noCacheWrite: true, canRetry: () => false, signal, wished: { longest: 16 } },
            );
            if (usage) countUsage(usage, mdl, ep);
            reportUsage();
          } catch (error) {
            if (isAbortLikeError(error, signal)) throw error;
            // A refusal says nothing about how its answers end.
            if (error instanceof ProviderHttpError && error.statusCode < 500) return this.leftOutEnds.get(server) === undefined;
            // It had no more than thoughts when its short answer was over.
            isLeftOut = hasThought && error instanceof ProviderHttpError;
          }
          this.leftOutEnds.set(server, isLeftOut);
          return isLeftOut;
        };

        const invokeWithEndpoint = async (
          ep: NativeProviderEndpoint,
          mdl: string,
          conversation: readonly ConversationMessage[],
          toolList: readonly CoreToolDefinition[],
          cbs: ModelCallbacks,
          extra?: {
            readonly noCacheWrite?: boolean | undefined;
            readonly canRetry?: (() => boolean) | undefined;
            readonly signal?: AbortSignal | undefined;
            readonly wished?: WishedFields | undefined;
          },
        ): Promise<ParsedLlmResponse> => {
          const messages = withoutStopped(conversation, mdl);
          const normProvId = providerIdFor(mdl, ep);
          const effectiveRetryOpts = extra?.canRetry ? { ...retryOpts, canRetry: extra.canRetry } : retryOpts;
          const callSignal = extra?.signal ?? localAbort.signal;
          const to: NativeProviderEndpoint = ep.leavesOutEnd ? ep : { ...ep, leavesOutEnd: () => leavesOutEnd(ep, mdl, callSignal) };
          const window = this.contextWindows.resolve(mdl);
          const isWindowKnown = window.provenance !== 'fallback' && window.provenance !== 'accepted_floor';
          const asked = extra?.wished;
          const wished = asked?.longest === undefined ? asked : { ...asked, longest: shorter(asked.longest, this.modelCatalog.listedLimits(mdl)?.maxOutputTokens) };
          /**
           * Some providers refuse a request that is longer than the window together with its longest answer. The
           * Anthropic format wants one named; in the others it is named only for a provider or a program that does so.
           */
          const usualAnswer = ep.kind === 'anthropic' ? Infinity : answerOfProvider.get(mdl) ?? wished?.longest;
          const estimate = (): number => estimateConversationTokens(messages as readonly CompactableMessage[])
            + tokensOfTools(this.toolsRead(toolList, messages, fits, mdl, ep));
          const estimatedTokens = usualAnswer === undefined ? 0 : estimate();
          // A provider counts a little differently from one message to the next.
          const roomLeft = Math.floor(window.tokens - estimatedTokens * (countedPerEstimated.get(mdl) ?? 1) * 1.02);
          const shortestRoom = shortestAnswerRoom(window.tokens);
          const roomForAnswer = isWindowKnown && usualAnswer !== undefined && roomLeft < usualAnswer ? Math.max(shortestRoom, roomLeft) : undefined;
          const runWireCall = async (msgs: readonly WireMessage[], wireTools: readonly CoreToolDefinition[]): Promise<ParsedLlmResponse> => {
            const ask = (longestAnswer: number | undefined): Promise<ParsedLlmResponse> =>
              askWire(to, mdl, msgs, wireTools, cbs, callSignal, effectiveRetryOpts, { longestAnswer, wished, noCacheWrite: extra?.noCacheWrite, onNote: sayNote });
            const response = await ask(roomForAnswer).catch(async (refusal: unknown) => {
              const stated = ep.kind === 'google' ? undefined : statedRoomForAnswer(refusal);
              // Without numbers the answer can be the reason only when the request names a long one.
              const room = stated?.room ?? (ep.kind === 'anthropic' && isTooLongWithoutNumbers(refusal) && roomLeft > shortestRoom ? shortestRoom : 0);
              if (room < shortestRoom || extra?.canRetry?.() === false) throw refusal;
              this.learnLimit(mdl, refusal);
              const shorter = await ask(room).catch((err: unknown) => {
                // A provider that does not take this either means the conversation.
                throw err instanceof ProviderHttpError && CONTEXT_REFUSAL_STATUSES.has(err.statusCode) ? refusal : err;
              });
              if (stated && ep.kind !== 'anthropic' && !wished?.longest) answerOfProvider.set(mdl, stated.answer);
              return shorter;
            });
            if (response.finishReason) this.leftOutEnds.set(`${ep.baseUrl} ${mdl}`, false);
            if (response.usage?.inputTokens && (ep.kind === 'anthropic' || answerOfProvider.has(mdl))) {
              countedPerEstimated.set(mdl, response.usage.inputTokens / (estimatedTokens || estimate()));
            }
            return response;
          };
          let notesOnFiles: readonly string[] = [];
          const inputOfRequest = (): number => Math.round(estimate() * (countedPerEstimated.get(mdl) ?? 1));
          const answer = withResponseObserver({
            onHeaders: (headers, status) => {
              const limits = this.rateLimitTracker.recordResponseHeaders(normProvId, headers, status);
              if (limits) {
                try { callbacks.onUsageLimitsUpdate?.(limits); } catch { /* isolate observer errors */ }
              }
              if (status < 200 || status >= 300) return;
              lastAnswering = mdl;
              answeredFor.models.add(mdl);
              // What another form of the files would have left out is not said.
              for (const note of [...notesOnFiles, ...this.localContexts.newsOf(mdl)]) sayNote(note);
            },
            onPiece: callbacks.onSignOfLife,
            onCallBegun: cbs.onCallBegun,
            onBrokenOff: (used) => countBrokenOff(used, mdl, ep, inputOfRequest),
          }, () => this.modelFiles.send({ ...fileTarget(mdl, ep, callSignal), isNew: isNewModel(mdl) }, messages, (msgs, notes) => {
            notesOnFiles = notes;
            return callWithModelNames(msgs, toolList, runWireCall);
          }, callSignal));
          return from ? answer.catch((err: unknown) => {
            // A request that was sent ahead is one more than there would have been, also when nothing had come of it yet
            const isOneMore = from.ahead.wasAsked && usageByModel.size === 0 && isAbortLikeError(err, localAbort.signal);
            if (isOneMore) countBrokenOff({ uncounted: 0 }, mdl, ep, inputOfRequest, true);
            throw err;
          }) : answer;
        };

        /** What the instructions and the conversation can take; `undefined` when that is not known. */
        const limitFor = (mdl: string): number | undefined => {
          const { tokens, provenance } = this.contextWindows.resolve(mdl);
          return provenance === 'fallback' || provenance === 'accepted_floor' ? undefined : besideTools(tokens, mdl);
        };
        /** What the conversation can take of that. */
        const roomFor = (mdl: string): number | undefined => {
          const room = (limitFor(mdl) ?? 0) - systemTokens();
          return room > 0 ? room : undefined;
        };
        /** The size of the newest message among those the model has yet to read, when the user wrote it. */
        const newestMessageTokens = (needed: readonly CompactableMessage[]): number =>
          estimateConversationTokens(needed.filter((m) => m.role === 'user' && m.written !== ''));

        for (let round = 0; round < lastRound; round += 1) {
          try {
            let roundContextOverflowRetried = false;
            const activeRepairContext = pendingRepairContext;
            pendingRepairContext = undefined;

            if (localAbort.signal.aborted) {
              return {
                content: fullText,
                cancelled: true,
                usage: turnUsage,
              };
            }
            const { requests: written, all: news } = takenIn(false);
            if (written.some((message) => message.takenIn === 'to-answer')) {
              goOnBelow();
              hasWords = false;
              isAskedForWords = false;
            }
            if (written.length > 0) {
              request = [request, ...written.map((message) => message.written)].filter(Boolean).join('\n\n');
              lastRound = round + maxRounds;
              failedToolRounds = 0;
              completionRepairsUsed = 0;
              answerSoFar = '';
            }
            history.push(...news);
            if (this.providerHealth.changes !== keysSeen) await renewAccess(endpoint);
            // Now it is known how much the files take.
            await this.modelFiles.decide(fileTarget(resolvedModel, endpoint, localAbort.signal), history, localAbort.signal);
            // Proactive CompactionManager check against learned/catalog context window
            const resolvedWindow = this.contextWindows.resolve(resolvedModel).tokens;
            let isLeftToProvider = false;
            const needed = neededMessages(history as readonly CompactableMessage[]);
            const neededTokens = estimateConversationTokens(needed);
            const room = neededTokens * 2 > resolvedWindow ? roomFor(resolvedModel) : undefined;
            if (room !== undefined && neededTokens > room) {
              // Tokens are only estimated here: near the limit a provider says better by itself what is too long
              // for the model, while some local models cut it off in silence.
              const isSure = endpoint.localOnly === true || endpoint.kind === 'ollama' || neededTokens > room * 1.5;
              const messageTokens = newestMessageTokens(needed);
              if (messageTokens > room) {
                if (isSure) throw new MessageTooLargeError(resolvedModel, messageTokens, room);
                isLeftToProvider = true;
              } else if (isSure) {
                const shorter = shortenResults(needed, room) as readonly ConversationMessage[];
                for (const [i, m] of shorter.entries()) history[history.indexOf(needed[i] as ConversationMessage)] = m;
              }
            }
            if (round > 0) tellConversation();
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
              && !isLeftToProvider
              && turnProactiveCompactionCount < MAX_PROACTIVE_COMPACTIONS_PER_TURN
              && (autoDecision.shouldCompact || charBudgetExceeded)
              && !(notShortened?.window === resolvedWindow && currentEstimatedTokens < notShortened.againFrom)
            ) {
              const conversation = projectedForCharCheck.filter((m) => m.role !== 'system');
              const routed = routeCompactionStrategy({
                contextWindow: resolvedWindow,
                messageCount: conversation.length,
                isTooLong: estimateConversationTokens(conversation as readonly CompactableMessage[]) > (roomFor(resolvedModel) ?? Infinity),
              });
              if (routed) {
                // The conversation is made shorter by its turn
                if (from) return { content: '', cancelled: true };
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
                      return {
                        content: fullText,
                        cancelled: true,
                        usage: turnUsage,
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
                  let hasAskedForSummary = false;
                  try {
                    const outcome = await compactionManager.run({
                      messages: withoutStopped(history, resolvedModel) as readonly CompactableMessage[],
                      strategy: routed.strategy,
                      trigger: routed.trigger,
                      preferDistiller: this.options.preferDistillerCompaction,
                      judgmentPort: resolveJudgmentPort(),
                      trackedModifiedFiles: [...trackedModifiedFiles],
                      trackedReadFiles: [...trackedReadFiles],
                      signal: localAbort.signal,
                      maxTokens: limitFor(resolvedModel),
                      callDistiller: this.options.preferDistillerCompaction
                        ? async (distillReq) => {
                            hasAskedForSummary = true;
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
                                ...(distillReq.signal ? { signal: distillReq.signal } : {}),
                              },
                            );
                            if (dRes.usage) {
                              countUsage(dRes.usage, resolvedModel, endpoint!);
                              reportUsage();
                            }
                            return dRes.text;
                          }
                        : undefined,
                    });
                    if (localAbort.signal.aborted) {
                      compactionManager.restoreContextEdits(preCompactContextEdits);
                      return {
                        content: fullText,
                        cancelled: true,
                        usage: turnUsage,
                      };
                    }
                    turnProactiveCompactionCount += 1;
                    // Undoing the summary leaves what came before it.
                    tellConversation();
                    history.splice(0, history.length, ...(outcome.messages as ConversationMessage[]));
                    afterCompaction(outcome.snapshot);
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
                          snapshotId: outcome.snapshot.snapshotId,
                          signal: localAbort.signal,
                        })).catch(() => {}),
                        localAbort.signal,
                      );
                      if (localAbort.signal.aborted) {
                        return {
                          content: fullText,
                          cancelled: true,
                          usage: turnUsage,
                        };
                      }
                    }
                  } catch (compactErr) {
                    if (localAbort.signal.aborted || isAbortLikeError(compactErr, localAbort.signal)) {
                      return {
                        content: fullText,
                        cancelled: true,
                        usage: turnUsage,
                      };
                    }
                    // Fallback mechanical trim on PROJECTED history (preserving context_edit omissions/rewrites)
                    // only when explicit maxContextChars is exceeded and NOT a semantic quality floor rejection
                    if (explicitMaxChars !== undefined && charBudgetExceeded && !(compactErr instanceof CompactionQualityError)) {
                      turnProactiveCompactionCount += 1;
                      const projectedBeforeFallback = compactionManager.projectMessages(history);
                      const fallbackCompacted = compactConversationHistory(projectedBeforeFallback, explicitMaxChars);
                      tellConversation();
                      history.splice(0, history.length, ...fallbackCompacted);
                      compactionManager.clearContextEdits();
                      compactionManager.invalidateCachedUsage('compaction');
                      afterCompaction();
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
                          return {
                            content: fullText,
                            cancelled: true,
                            usage: turnUsage,
                          };
                        }
                      }
                    } else {
                      proactiveCompactionSuppressedThisTurn = true;
                      const isNotGoodEnough = compactErr instanceof CompactionQualityError;
                      if (isNotGoodEnough && !notShortened) sayNote(NOT_SHORTENED);
                      // The same would come of it with every message, and each time at the cost of another summary.
                      if (isNotGoodEnough || hasAskedForSummary) {
                        notShortened = { window: resolvedWindow, againFrom: (currentEstimatedTokens + resolvedWindow) / 2 };
                      }
                    }
                  }
                }
              }
            }

            const tools = resolveWireToolsAndEmitDelta();
            const wireHistory = compactionManager.projectMessages(history);
            let activeWireMessageCount = wireHistory.length;
            let preCallMutationSeq = compactionManager.getMutationSeq();
            let deliveredOutput = false;
            let emittedSemanticSepThisRound = false;
            const llmCallbacks: ModelCallbacks = {
              onDelta: (delta: string) => {
                if (!delta) return;
                if (needsSemanticRepairSeparator && !emittedSemanticSepThisRound) {
                  // Only before the first word: with nothing above it in its message, none is needed.
                  emittedSemanticSepThisRound = true;
                  if (isInLine(fullText) && endOfShown) write('\n\n');
                }
                deliveredOutput = true;
                unfinishedText += write(delta);
              },
              onThinkingDelta: callbacks.onThinkingDelta
                ? (delta: string) => {
                    if (delta) deliveredOutput = true;
                    callbacks.onThinkingDelta?.(delta);
                  }
                : undefined,
            };
            const askModel = async (
              ep: NativeProviderEndpoint,
              mdl: string,
              messages: readonly ConversationMessage[],
              told: ModelCallbacks = llmCallbacks,
              askSignal = localAbort.signal,
            ): Promise<ParsedLlmResponse> => {
              if (callbacks.asked) {
                const isApart = needsSemanticRepairSeparator && isInLine(fullText);
                lastRequest = { messages, tools, left: keeper.left, all: isApart ? `${fullText}\n\n` : fullText, last: answerSoFar };
              }
              // The conversation goes on in the same list.
              const asked = [...messages];
              const startedAt = Date.now();
              keepalive?.pause();
              const answered = await keeper.ask(askSignal, told, (callSignal, cbs, wished) =>
                invokeWithEndpoint(ep, mdl, messages, tools, cbs, { canRetry: () => !deliveredOutput, signal: callSignal, wished }));
              keepalive?.keep(keptRequest(mdl, ep, asked, [...tools], startedAt, answered.usage));
              return answered;
            };

            let res: ParsedLlmResponse;
            let recoveredUsageAccounted = false;
            const askFirst = (told?: ModelCallbacks, askSignal?: AbortSignal): Promise<ParsedLlmResponse> => {
              const ask = () => askModel(endpoint!, resolvedModel, wireHistory, told, askSignal);
              return callbacks.ahead && round === 0 ? callbacks.ahead.during(ask) : ask();
            };
            /** The same request once more, with what the user has just written after it. */
            const answerBeside = async (more: readonly ConversationMessage[], onDelta: (delta: string) => void, askSignal: AbortSignal): Promise<void> => {
              let hasBegun = false;
              const model = resolvedModel;
              const usedEndpoint = endpoint!;
              const { usage } = await invokeWithEndpoint(usedEndpoint, model, [...wireHistory, ...more], tools, {
                onDelta: (delta) => {
                  hasBegun ||= delta !== '';
                  onDelta(delta);
                },
              }, { canRetry: () => !hasBegun, signal: askSignal });
              if (!usage) return;
              countUsage(usage, model, usedEndpoint);
              reportUsage();
            };
            const talk: TalkDuringStep = {
              beside,
              signal: localAbort.signal,
              ask: answerBeside,
              onRead: () => {
                goOnBelow();
                beginAnew();
              },
              write: show,
              onAnswered: (text) => {
                needsSemanticRepairSeparator = true;
                appendFullText(text);
                needsSemanticRepairSeparator = true;
                emittedSemanticSepThisRound = false;
                callbacks.onSpoken?.();
              },
              onBrokenOff: (text, err) => {
                needsSemanticRepairSeparator = true;
                appendFullText(text);
                needsSemanticRepairSeparator = true;
                emittedSemanticSepThisRound = false;
                sayUnanswered(err);
              },
            };
            try {
              if (keeper.left === 0) {
                // The text before the work took all the program allows.
                keeper.end = 'length';
                res = { text: '', toolCalls: [] };
              } else {
                /** What waits for the end of an answer has come, too. */
                const hasCome = (tell: (delta: string) => void) => (delta: string): void => {
                  if (delta) deliveredOutput = true;
                  tell(delta);
                };
                const step = await (canTalk ? stepWithTalk(talk, llmCallbacks, (told, stepSignal) => askFirst({
                  ...told,
                  onDelta: hasCome(told.onDelta),
                  onThinkingDelta: told.onThinkingDelta && hasCome(told.onThinkingDelta),
                }, stepSignal)) : askFirst());
                noteOutcome(providerIdFor(resolvedModel, endpoint));
                if (!step) {
                  // It was given up, or cut off for what the user wrote. What it had said stands.
                  appendFullText(unfinishedText);
                  if (unfinishedText.trim()) addAnswer({ id: nextMessageId(), content: unfinishedText });
                  needsSemanticRepairSeparator = true;
                  continue;
                }
                res = step;
              }
              if (from) {
                // Everything else is for its turn
                if (res.usage) countUsage(res.usage, resolvedModel, endpoint);
                reportUsage();
                return { content: '', cancelled: true, usage: turnUsage };
              }
            } catch (primaryErr) {
              if (from || isAbortLikeError(primaryErr, localAbort.signal)) {
                throw primaryErr;
              }
              const resolvedProvider = parseProviderModel(resolvedModel, this.getCustomProviderIds()).provider;
              const primaryProv = normalizeHealthProviderKey(resolvedProvider ?? endpoint.kind);
              // The first answer begins anew when it breaks off. After that the reply has done something, so it goes on from where it stopped.
              const lostDelay = deliveredOutput && round > 0 && round + 1 < lastRound && lostAnswers < retryOpts.maxRetries
                ? delayBeforeRetry(primaryErr, lostAnswers, { initialDelayMs: retryOpts.baseDelayMs })
                : undefined;
              if (lostDelay !== undefined) {
                lostAnswers += 1;
                pendingRepairContext = activeRepairContext;
                noteOutcome(primaryProv, primaryErr);
                if (unfinishedText.trim()) {
                  appendFullText(unfinishedText);
                  answerSoFar += unfinishedText;
                  addAnswer({ id: nextMessageId(), content: unfinishedText });
                  const goOnId = nextMessageId();
                  history.push({ id: goOnId, turnMessageId: turnAssistantMessageId, role: 'user', written: '', content: GO_ON_FROM_LOST });
                  pendingRepairUserMessageId = goOnId;
                }
                unfinishedText = '';
                await abortableSleep(lostDelay, localAbort.signal);
                continue;
              }
              let recoveredFromPrimary: ParsedLlmResponse | undefined;
              let effectivePrimaryErr: unknown = primaryErr;

              // The server is there now, and was sent this where its address and format had only been guessed.
              if (!deliveredOutput && (primaryErr instanceof ProviderHttpError || wasConnectionLost(primaryErr))
                && this.loadCustomProviders().some(({ id, isUnanswered }) => isUnanswered && id === resolvedProvider)) {
                await doneOrAborted(this.untilConnectionIsKnown?.(resolvedProvider!) ?? Promise.resolve(), localAbort.signal);
                localAbort.signal.throwIfAborted();
              }
              const hasNewKeys = this.providerHealth.changes !== keysSeen;
              const madeKeys = this.options.resolveEndpoint?.(resolvedModel) ? undefined
                : resolvedProvider === 'anthropic-vertex' ? this.vertexAuth
                : resolvedProvider === 'github-copilot' ? this.copilotAuth
                : undefined;
              // 1a. OpenAI Codex 401/403 post-rejection token refresh backstop (single retry)
              if (
                !deliveredOutput
                && !hasNewKeys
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
                    try {
                      recoveredFromPrimary = await askModel(endpoint, resolvedModel, wireHistory);
                      noteOutcome(primaryProv);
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
                // 1b. A key that was changed while the request ran, and one that is made from a sign-in and is no longer good: once more
                !deliveredOutput
                && (hasNewKeys || (madeKeys && primaryErr instanceof ProviderHttpError && primaryErr.statusCode === 401))
              ) {
                if (!hasNewKeys) madeKeys?.invalidate();
                try {
                  if (await renewAccess(endpoint)) {
                    recoveredFromPrimary = await askModel(endpoint, resolvedModel, wireHistory);
                    noteOutcome(primaryProv);
                  }
                } catch (retryErr) {
                  effectivePrimaryErr = retryErr;
                }
                if (localAbort.signal.aborted && !isAbortLikeError(effectivePrimaryErr)) {
                  effectivePrimaryErr = localAbort.signal.reason instanceof Error
                    ? localAbort.signal.reason
                    : Object.assign(new Error('Request aborted'), { name: 'AbortError' });
                }
              }

              // 2. Reactive HTTP 400/413/422 context-length error learning + atomic compaction retry (only mutate history after retry succeeds)
              let refusedTokens = estimateConversationTokens(wireHistory as readonly CompactableMessage[]);
              let isContextLimitFailure = isContextSizeExceededError(effectivePrimaryErr);
              if (
                !isContextLimitFailure
                && !recoveredFromPrimary
                && !deliveredOutput
                && !localAbort.signal.aborted
                && effectivePrimaryErr instanceof ProviderHttpError
                && !(effectivePrimaryErr instanceof StoppedByRules)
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
                this.learnLimit(resolvedModel, effectivePrimaryErr);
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
                        return {
                          content: fullText,
                          cancelled: true,
                          usage: turnUsage,
                        };
                      }
                      if (!racedPre.value.allow) reactiveAllowed = false;
                    } catch {
                      reactiveAllowed = false;
                    }
                  }
                  if (reactiveAllowed) {
                    const messagesBefore = history.length;
                    const retryEndpoint = endpoint;
                    let retryResponse: ParsedLlmResponse | undefined;
                    const makeShorter = () => compactionManager.run({
                      messages: withoutStopped(history, resolvedModel) as readonly CompactableMessage[],
                      strategy: 'reactive',
                      trigger: 'prompt_too_long',
                      judgmentPort: resolveJudgmentPort(),
                      trackedModifiedFiles: [...trackedModifiedFiles],
                      trackedReadFiles: [...trackedReadFiles],
                      signal: localAbort.signal,
                      // Whatever the model is said to take: it is less than what was just refused.
                      maxTokens: Math.min(limitFor(resolvedModel) ?? Infinity, Math.floor(refusedTokens * 0.9)),
                      beforeCommit: async (compacted) => {
                        refusedTokens = estimateConversationTokens(compacted);
                        retryResponse = await askModel(retryEndpoint, resolvedModel, compacted as ConversationMessage[]);
                      },
                    });
                    const reactiveOutcome = await makeShorter().catch((err: unknown) => {
                      if (deliveredOutput || !isContextSizeExceededError(err)) throw err;
                      this.learnLimit(resolvedModel, err);
                      return makeShorter();
                    });
                    const compactedMessages = reactiveOutcome.messages as ConversationMessage[];
                    recoveredFromPrimary = retryResponse;
                    tellConversation();
                    history.splice(0, history.length, ...compactedMessages);
                    activeWireMessageCount = compactedMessages.length;
                    preCallMutationSeq = compactionManager.getMutationSeq();
                    afterCompaction(reactiveOutcome.snapshot);
                    noteOutcome(primaryProv);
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
                          snapshotId: reactiveOutcome.snapshot.snapshotId,
                          signal: localAbort.signal,
                        })).catch(() => {}),
                        localAbort.signal,
                      );
                      if (localAbort.signal.aborted) {
                        if (retryResponse && retryResponse.text.length > 0) {
                          appendFullText(retryResponse.text);
                          addAnswer({
                            id: turnAssistantMessageId,
                            content: retryResponse.text,
                            ...(retryResponse.thinkingBlocks && retryResponse.thinkingBlocks.length > 0
                              ? { thinkingBlocks: retryResponse.thinkingBlocks }
                              : {}),
                          });
                        }
                        return {
                          content: fullText,
                          cancelled: true,
                          usage: turnUsage,
                        };
                      }
                    }
                  }
                } catch (reactiveErr) {
                  if (isAbortLikeError(reactiveErr, localAbort.signal)) {
                    throw reactiveErr;
                  }
                  if (reactiveErr instanceof ProviderHttpError) {
                    effectivePrimaryErr = reactiveErr;
                  }
                }
              }

              if (recoveredFromPrimary) {
                res = recoveredFromPrimary;
              } else {
                if (isAbortLikeError(effectivePrimaryErr, localAbort.signal)) {
                  throw effectivePrimaryErr;
                }
                noteOutcome(primaryProv, effectivePrimaryErr);
                noteRules(effectivePrimaryErr, resolvedModel);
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
                  keysSeen = this.providerHealth.changes;
                  try {
                    fbResolved = await this.resolveLiveEndpoint(fbModel, env, fetchImpl, localAbort.signal, callbacks.onWaiting);
                  } catch (fbEpErr) {
                    if (isAbortLikeError(fbEpErr, localAbort.signal)) {
                      throw fbEpErr;
                    }
                  }
                  if (localAbort.signal.aborted) {
                    throw (localAbort.signal.reason instanceof Error
                      ? localAbort.signal.reason
                      : Object.assign(new Error('Request aborted'), { name: 'AbortError' }));
                  }
                  if (!fbResolved) {
                    failedModelsThisTurn.add(fbModel);
                    fallbackErrors.push(`${fbModel}: unconfigured`);
                    continue;
                  }
                  const { ep: fbEp, fromCustomResolver: fbFromCustomResolver } = fbResolved;
                  if (!canReach(fbEp) && !fbFromCustomResolver) {
                    failedModelsThisTurn.add(fbModel);
                    fallbackErrors.push(`${fbModel}: missing credentials`);
                    continue;
                  }
                  const fbProv = providerIdFor(fbModel, fbEp);
                  try {
                    recovered = await askModel(fbEp, fbModel, wireHistory);
                  } catch (fbErr) {
                    if (isAbortLikeError(fbErr, localAbort.signal)) {
                      throw fbErr;
                    }
                    failedModelsThisTurn.add(fbModel);
                    noteOutcome(fbProv, fbErr);
                    noteRules(fbErr, fbModel);
                    const safeFbMsg = redactKnownValues(
                      fbErr instanceof Error ? fbErr.message : String(fbErr),
                      this.getEffectiveSecretValues(),
                    );
                    fallbackErrors.push(`${fbModel}: ${safeFbMsg}`);
                    continue;
                  }
                  endpoint = fbEp;
                  resolvedModel = fbModel;
                  currentResolvedModel = fbModel;
                  noteOutcome(fbProv);
                  break;
                }
                if (!recovered) {
                  if (localAbort.signal.aborted) {
                    throw (localAbort.signal.reason instanceof Error
                      ? localAbort.signal.reason
                      : Object.assign(new Error('Request aborted'), { name: 'AbortError' }));
                  }
                  const messageTokens = isContextLimitFailure ? newestMessageTokens(needed) : 0;
                  if (messageTokens > (refusedTokens + this.toolTokens(sessionOpts.sessionId, currentResolvedModel, history, fits)) / 2) {
                    const tooLarge = new MessageTooLargeError(currentResolvedModel, messageTokens, roomFor(currentResolvedModel));
                    if (fallbackErrors.length > 0) tooLarge.message += ` (fallbacks failed: ${fallbackErrors.join('; ')})`;
                    throw tooLarge;
                  }
                  const extraSecrets = this.getEffectiveSecretValues();
                  const safePrimaryMsg = redactKnownValues(
                    effectivePrimaryErr instanceof Error ? effectivePrimaryErr.message : String(effectivePrimaryErr),
                    extraSecrets,
                  );
                  if (fallbackErrors.length > 0) {
                    throw new Error(`${safePrimaryMsg} (fallbacks failed: ${fallbackErrors.join('; ')})`);
                  }
                  if (effectivePrimaryErr instanceof Error) {
                    if (safePrimaryMsg !== effectivePrimaryErr.message) {
                      if (effectivePrimaryErr instanceof ProviderHttpError) {
                        throw new ProviderHttpError(safePrimaryMsg, {
                          statusCode: effectivePrimaryErr.statusCode,
                          body: redactKnownValues(effectivePrimaryErr.body, extraSecrets),
                          ...(effectivePrimaryErr.retryAfterMs !== undefined ? { retryAfterMs: effectivePrimaryErr.retryAfterMs } : {}),
                          ...(effectivePrimaryErr.errorCode !== undefined ? { errorCode: effectivePrimaryErr.errorCode } : {}),
                        });
                      }
                      const redactedErr = new Error(safePrimaryMsg);
                      redactedErr.name = effectivePrimaryErr.name;
                      if (effectivePrimaryErr instanceof NoAnswerError) {
                        // The address in its sentence may be one kept as a secret.
                        const { code } = effectivePrimaryErr;
                        Object.assign(redactedErr, { code }, 'retryable' in effectivePrimaryErr ? { retryable: effectivePrimaryErr.retryable } : {});
                      }
                      throw redactedErr;
                    }
                  }
                  throw effectivePrimaryErr;
                }
                res = recovered;
              }
            }

            stoppedFor = undefined;
            lostAnswers = 0;

            if (res.usage && !recoveredUsageAccounted) {
              accountRoundUsage(res.usage, resolvedModel, activeWireMessageCount, preCallMutationSeq);
            }

            if (keeper.isToRepeat) {
              // Once in a reply at most, and none of its rounds.
              pendingRepairContext = activeRepairContext;
              round -= 1;
              continue;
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

            if (!from) for (const { name } of roundToolCalls) this.toolUse.set(nameForModels(name), (this.toolUse.get(nameForModels(name)) ?? 0) + 1);

            // Response-completion repair loop: handle truncated output (max_tokens/length), malformed tool JSON, or semantic completion defects
            const truncated = isTruncatedStopReason(res.finishReason);
            // The next answer goes on from one that was cut off, also in a text that may be the end.
            if (!truncated || res.toolCalls.length > 0 || keeper.end) writeRest();

            if (keeper.end) {
              const text = unfinishedText;
              fullText = keeper.written;
              answer = answerAs(keeper, fullText, answerSoFar + text, false);
              if (text.trim()) {
                addAnswer({
                  id: turnAssistantMessageId,
                  content: text,
                  ...(res.thinkingBlocks && res.thinkingBlocks.length > 0 ? { thinkingBlocks: res.thinkingBlocks } : {}),
                });
              } else {
                cleanupOrphanedRepairPrompt();
                addAnswer({ id: turnAssistantMessageId, content: '' });
              }
              sayNote(keeper.why);
              isComplete = true;
              break;
            }
            const hasMalformedToolJson = roundToolCalls.some((tc) => tc.malformedArgs === true);

            // Never execute any tool call from a length/max_tokens-truncated assistant response (avoid salvaged partial JSON args).
            // Record explicit `isError: true` error tool results for every truncated call and let the turn loop continue cleanly.
            if (truncated && roundToolCalls.length > 0) {
              toolRoundsExecuted += 1;
              appendFullText(res.text);
              needsSemanticRepairSeparator = true;
              addAnswer({
                id: nextMessageId(),
                content: res.text,
                ...(res.thinkingBlocks && res.thinkingBlocks.length > 0 ? { thinkingBlocks: res.thinkingBlocks } : {}),
                toolCalls: roundToolCalls.map((tc) => ({
                  id: tc.id,
                  name: tc.name,
                  arguments: JSON.stringify(tc.args),
                  ...(tc.thoughtSignature ? { thoughtSignature: tc.thoughtSignature } : {}),
                })),
              });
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
                noteFailedTools();
                await noteRoundLimit(round);
              }
              continue;
            }

            if (
              completionRepairsUsed < MAX_COMPLETION_REPAIR_ROUNDS
              && round + 1 < lastRound
              && ((truncated && res.toolCalls.length === 0) || hasMalformedToolJson || isCallMissing(res))
            ) {
              completionRepairsUsed += 1;
              pendingRepairContext = `repair-round-${completionRepairsUsed}`;
              if (hasMalformedToolJson || isCallMissing(res)) {
                // Preserve already-streamed preamble text in DriverTurnResult.content so persisted transcript matches streamed UI
                appendFullText(res.text);
                if (res.text.length > 0) {
                  needsSemanticRepairSeparator = true;
                }
                addAnswer({
                  id: nextMessageId(),
                  content: res.text || '[Tool call omitted due to malformed JSON arguments]',
                  ...(res.thinkingBlocks && res.thinkingBlocks.length > 0 ? { thinkingBlocks: res.thinkingBlocks } : {}),
                });
                const malformedRepairId = nextMessageId();
                history.push({
                  id: malformedRepairId,
                  turnMessageId: turnAssistantMessageId,
                  role: 'user',
                  written: '',
                  content: hasMalformedToolJson
                    ? '[Completion Repair] One or more tool call arguments contained invalid JSON. Re-emit the intended tool call(s) with strictly valid JSON arguments without repeating earlier prose.'
                    : '[Completion Repair] Your tool call could not be read and was not made. Make it once more, with the name of a tool you have and strictly valid JSON arguments, without repeating earlier prose.',
                });
                pendingRepairUserMessageId = malformedRepairId;
                continue;
              }
              appendFullText(res.text);
              answerSoFar += res.text;
              const thinkingOnlyExhaustion = res.text.length === 0;
              addAnswer({
                id: nextMessageId(),
                content: thinkingOnlyExhaustion
                  ? '[Response exhausted token limit during reasoning before producing visible output]'
                  : res.text,
                ...(res.thinkingBlocks && res.thinkingBlocks.length > 0 ? { thinkingBlocks: res.thinkingBlocks } : {}),
              });
              const truncatedRepairId = nextMessageId();
              history.push({
                id: truncatedRepairId,
                turnMessageId: turnAssistantMessageId,
                role: 'user',
                written: '',
                content: thinkingOnlyExhaustion
                  ? '[Completion Repair] Your previous response exhausted the token limit during reasoning without producing visible output. Provide a concise, complete answer now.'
                  : GO_ON_FROM_CUT,
              });
              pendingRepairUserMessageId = truncatedRepairId;
              continue;
            }

            writeRest();
            appendFullText(res.text);

            if (res.toolCalls.length === 0) {
              const who = providerName(endpoint);
              if (!localAbort.signal.aborted) {
                if (isCallMissing(res)) throw new Error(endedTooSoon(who, `it could not read how the model called a tool (${res.finishReason}).`));
                if (!beside.isDone) {
                  await untilNews(round, res);
                  continue;
                }
                if (truncated && !fullText.trim()) throw new Error(nothingFitted(who));
                if (!hasWords && !isAskedForWords && round + 1 < lastRound) {
                  // Models end like this when they take their work for done, most often after a tool, and rarely write more when only asked again.
                  isAskedForWords = true;
                  pendingRepairContext = 'asked-for-words';
                  const askForWordsId = nextMessageId();
                  history.push({
                    id: askForWordsId,
                    turnMessageId: turnAssistantMessageId,
                    role: 'user',
                    written: '',
                    content: '[Completion Repair] Your answer is finished, but there is no text in it. Write it now for the user, from what you have found and done. Do not repeat calls that were already made.',
                  });
                  pendingRepairUserMessageId = askForWordsId;
                  continue;
                }
                // What the tools did stands in the reply also without a word.
                if (!fullText.trim() && !toolsExecutedThisTurn) throw new Error(wroteNothing(who));
              }
              answerSoFar += res.text;
              answer = answerAs(keeper, fullText, answerSoFar, truncated);
              /** Whether the program allows another word. */
              const hasRoom = keeper.left !== 0;
              if (answer.wrong !== undefined && hasRoom && formRepairsUsed < MAX_FORM_REPAIRS && round + 1 < lastRound &&!localAbort.signal.aborted) {
                formRepairsUsed += 1;
                pendingRepairContext = `form-repair-${formRepairsUsed}`;
                needsSemanticRepairSeparator = true;
                answerSoFar = '';
                if (res.text.trim()) {
                  addAnswer({
                    id: nextMessageId(),
                    content: res.text,
                    ...(res.thinkingBlocks && res.thinkingBlocks.length > 0 ? { thinkingBlocks: res.thinkingBlocks } : {}),
                  });
                }
                const formRepairId = nextMessageId();
                history.push({ id: formRepairId, turnMessageId: turnAssistantMessageId, role: 'user', written: '', content: askForForm(answer.wrong) });
                pendingRepairUserMessageId = formRepairId;
                continue;
              }
              const written = res.text.trim() ? res.text : fullText;
              // Semantic response-completion verification when a decision model port is configured
              const judgmentPort = resolveJudgmentPort();
              if (
                judgmentPort
                && hasRoom
                && completionRepairsUsed < MAX_COMPLETION_REPAIR_ROUNDS
                && round + 1 < lastRound
                && written.trim().length > 0
                && !localAbort.signal.aborted
              ) {
                try {
                  const promptForReview = firstChars(request, 4_000);
                  let checkNeeded = toolsExecutedThisTurn;
                  if (!checkNeeded) {
                    const app = await completionApplicabilityBattery.run(
                      judgmentPort,
                      { request: promptForReview },
                      { signal: localAbort.signal },
                    );
                    const cr = app.readings.completion_required;
                    checkNeeded = concludedAnswer(cr) === 'yes';
                  }
                  if (checkNeeded) {
                    const recentTranscript = history
                      .slice(Math.max(0, history.findIndex((m) => m.id === turnUserMessageId)))
                      .filter((m) => m.role !== 'system')
                      .slice(-12)
                      .map((m) => ({
                        role: m.role,
                        ...(m.toolName ? { toolName: m.toolName } : {}),
                        content: firstChars(m.content, 600),
                      }));
                    const review = await responseCompletionBattery.run(
                      judgmentPort,
                      {
                        request: promptForReview,
                        transcript: recentTranscript,
                        tools: tools.map((t) => t.name),
                        response: firstChars(written, 8_000),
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
                      answerSoFar = '';
                      addAnswer({
                        id: nextMessageId(),
                        content: res.text,
                        ...(res.thinkingBlocks && res.thinkingBlocks.length > 0 ? { thinkingBlocks: res.thinkingBlocks } : {}),
                      });
                      const semanticRepairId = nextMessageId();
                      history.push({
                        id: semanticRepairId,
                        turnMessageId: turnAssistantMessageId,
                        role: 'user',
                        written: '',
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

              // While the answer was looked at, the user can have written something.
              if (!localAbort.signal.aborted && !beside.close()) {
                await untilNews(round, res);
                continue;
              }
              if (res.text.trim()) {
                addAnswer({
                  id: turnAssistantMessageId,
                  content: res.text,
                  ...(res.thinkingBlocks && res.thinkingBlocks.length > 0 ? { thinkingBlocks: res.thinkingBlocks } : {}),
                });
              } else {
                // Providers refuse a text of blanks, and thinking with nothing behind it.
                cleanupOrphanedRepairPrompt();
                addAnswer({ id: turnAssistantMessageId, content: '' });
              }
              if (!localAbort.signal.aborted) {
                if (truncated) sayWhyItStops('it reached the longest length of an answer.');
              }
              isComplete = true;
              break;
            }

            addAnswer({
              id: nextMessageId(),
              content: res.text,
              ...(res.thinkingBlocks && res.thinkingBlocks.length > 0 ? { thinkingBlocks: res.thinkingBlocks } : {}),
              toolCalls: roundToolCalls.map((tc) => ({
                id: tc.id,
                name: tc.name,
                arguments: JSON.stringify(tc.args),
                ...(tc.thoughtSignature ? { thoughtSignature: tc.thoughtSignature } : {}),
              })),
            });
            toolsExecutedThisTurn = true;
            toolRoundsExecuted += 1;
            answerSoFar = '';
            // What it says after its tools is a text of its own, also for whoever reads the reply as one.
            needsSemanticRepairSeparator = true;

            const isReadOnlySession = (): boolean =>
              (this.options.permissionModeOf?.(sessionOpts.sessionId) ?? sessionOpts.permissionMode) === 'plan'
              || isNonOwnerTurn(sessionOpts.turnInputParty, this.options.env)
              || isNonOwnerTurn(sessionOpts.turnInputParty, process.env);
            const toolRoundOutcome = await executeToolCallRound({
              toolCalls: roundToolCalls, tools: this.options.tools, finder, pinnedWireTools,
              sessionId: sessionOpts.sessionId, cwd: sessionOpts.cwd,
              additionalWorkspaceRoots: sessionOpts.additionalWorkspaceRoots,
              readOnlyWorkspaceRoots: sessionOpts.readOnlyWorkspaceRoots,
              isReadOnlySession, workingCopiesDir: sessionOpts.workingCopiesDir,
              maxParallelToolCalls, activeRepairContext, signal: localAbort.signal, callbacks,
              exposure: this.options.exposure, taintLedger: this.options.taintLedger,
              judgmentPort: this.options.judgmentPort,
              requireOsContainment: this.options.requireOsContainment, isSandboxOff: this.options.isSandboxOff, history,
              turnMessageId: turnAssistantMessageId, trackedReadFiles, trackedModifiedFiles,
              beside: canTalk ? beside : undefined,
            });

            // Guard against infinite all-failed tool loops (matching main:core/turn-loop.ts)
            if (!localAbort.signal.aborted && toolRoundOutcome.preparedCount > 0) {
              if (toolRoundOutcome.anyToolOk) {
                failedToolRounds = 0;
              } else {
                noteFailedTools();
              }
            }
            if (!localAbort.signal.aborted) await noteRoundLimit(round);
          } catch (err) {
            if (!await goesOnWithout(round, err)) throw err;
          }
        }
          if (hitToolRoundLimit && !localAbort.signal.aborted) {
            addAnswer({
              id: turnAssistantMessageId,
              content: sayWhyItStops(`it used tools ${maxRounds === 1 ? 'once' : `${maxRounds} times one after another`}, as often as the setting "Tool rounds in a reply" allows.`),
            });
          }
          if (preservePrefixCache && !turnOneCompleted && assistantCommitted && !localAbort.signal.aborted) {
            turnOneCompleted = true;
            const baselineTools = lastRoundLiveTools ?? listDirectWireTools();
            pinnedWireTools = withFinder(baselineTools, listDirectWireTools);
            lastToolNames = baselineTools.map((t) => t.name);
          }
          if (callbacks.asked && answer && lastRequest) {
            const from = lastRequest;
            const usedEndpoint = endpoint;
            const others = await mapLimit(Array.from({ length: (wishes.answers ?? 1) - 1 }), ANSWERS_AT_ONCE, async () => {
              try {
                return await anotherAnswer(wishes, from, localAbort.signal, async (messages, callSignal, cbs, wished) => {
                  const other = await invokeWithEndpoint(usedEndpoint, resolvedModel, messages, from.tools, cbs, { signal: callSignal, wished });
                  if (other.usage) countUsage(other.usage, resolvedModel, usedEndpoint);
                  reportUsage();
                  return other;
                });
              } catch {
                // The program gets the ones that came.
                return undefined;
              }
            });
            if (!localAbort.signal.aborted) callbacks.asked.onAnswers([answer, ...others.filter((other) => other !== undefined)]);
          }
          return {
            content: fullText,
            cancelled: localAbort.signal.aborted,
            isComplete,
            usage: turnUsage,
            hitToolRoundLimit,
            toolRoundsExecuted,
          };
        } finally {
          await beside.end();
          keepTurn();
        }
        } finally {
          signal.removeEventListener('abort', onOuterAbort);
          if (currentAbort === localAbort) currentAbort = null;
          openReply = undefined;
          turnInFlight = false;
          if (closed || sessionOpts.isGoneOnWith?.() === false) keepalive?.forget();
          else keepalive?.goOn();
        }
      },
      ...(from ? {} : {
        steer: async (prompt, attachments, _isTyped, _options, message): Promise<void> => {
          if (!openReply?.isOpen()) throw new SteerNotPossibleError(`${PROGRAM_NAMES.native} is not writing a reply that this could join.`);
          message?.onAccepted();
          openReply.put({
            id: message?.messageId ?? nextMessageId(),
            content: prompt,
            written: message?.written ?? prompt,
            attachments,
            endsText: message?.endsText,
            isNews: message?.isNews,
            isOwn: message?.isOwn,
          });
        },
        answerAhead: async (prompt: string, about: AboutTurn): Promise<AnswerAhead> => {
          if (closed) throw new Error(programClosed(PROGRAM_NAMES.native));
          if (turnInFlight) throw new Error(programBusy(PROGRAM_NAMES.native));
          const answer = new AnswerAhead(({ costUsd = 0 }) => { sessionSpendUsd += costUsd; }, aboutNow());
          const twin = this.openSession({ ...sessionOpts, model: activeModel, reasoningEffort, history }, {
            ahead: answer, isModelChosen, automaticModel, isThinkingRefused, countedPerEstimated, answerOfProvider, turnOneCompleted,
            pinnedWireTools, fits, lastToolNames, contextEdits: compactionManager.getContextEdits(), lastAnswering, answeredFor, notShortened,
          });
          answer.run((signal, onUsage) => twin.sendTurn(prompt, {
            ...about,
            onUsage,
            onDelta: () => {},
            onToolCall: () => {},
            onToolResult: () => {},
            onApproval: async () => false,
          }, signal).finally(() => twin.stop()));
          await answer.isOnItsWay;
          return answer;
        },
      }),
      interrupt: async () => {
        currentAbort?.abort();
      },
      setModel: async (model: string) => {
        if (closed) {
          throw new Error(programClosed(PROGRAM_NAMES.native));
        }
        if (model !== activeModel) keepalive?.forget();
        activeModel = model;
        isModelChosen = true;
        if (!turnInFlight) {
          currentResolvedModel = model;
        }
      },
      setReasoningEffort(effort: string | undefined): void {
        if (closed) {
          throw new Error(programClosed(PROGRAM_NAMES.native));
        }
        const level = askedLevel(effort);
        if (level !== reasoningEffort) keepalive?.forget();
        reasoningEffort = level;
      },
      addContextEdit(edit: ContextEditInput): ContextEditEntry {
        if (closed) {
          throw new Error(programClosed(PROGRAM_NAMES.native));
        }
        if (turnInFlight) {
          throw new Error(whyNotIdle({ status: 'running' }));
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
            throw new Error('The instructions for the model can\'t be left out or changed here.');
          }
        }
        keepalive?.forget();
        return compactionManager.recordContextEdit(edit);
      },
      removeContextEdit(editId: string): void {
        if (turnInFlight) {
          throw new Error(whyNotIdle({ status: 'running' }));
        }
        keepalive?.forget();
        compactionManager.removeContextEdit(editId);
      },
      getContextEdits(): readonly ContextEditEntry[] {
        return compactionManager.getContextEdits();
      },
      contextUse: () => {
        const { tokens, source } = compactionManager.getEffectiveTokens(history as readonly CompactableMessage[]);
        const toolTokens = this.toolTokens(sessionOpts.sessionId, currentResolvedModel, history, fits);
        return {
          ...(isModelChosen || currentResolvedModel !== DEFAULT_MODEL ? { model: currentResolvedModel } : {}),
          usedTokens: source === 'reported' ? tokens : tokens + toolTokens,
          toolTokens,
        };
      },
      getHistoryMessageIds(): readonly { readonly index: number; readonly id: string; readonly role: ConversationMessage['role']; readonly turnMessageId?: string | undefined }[] {
        return history.map((m, index) => ({
          index,
          id: m.id ?? '',
          role: m.role,
          ...(m.turnMessageId !== undefined ? { turnMessageId: m.turnMessageId } : {}),
        }));
      },
      stop: async () => {
        closed = true;
        if (this.activeSessions.get(sessionOpts.sessionId) === session) {
          this.activeSessions.delete(sessionOpts.sessionId);
        }
        if (keepalive) {
          keepalive.forget();
          this.keepalives.delete(keepalive);
        }
        compactionManager.dispose();
        currentAbort?.abort();
      },
    };
    if (keepalive) this.keepalives.add(keepalive);
    return session;
  }
}
