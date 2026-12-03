export type {
  ChatRequest,
  ChatResponse,
  ContentPart,
  LLMProvider,
  PartialToolCall,
  ProviderAuthRouteDescriptor,
  ProviderAuthState,
  ProviderDeclaredAuthRoute,
  ProviderEmbeddingRequest,
  ProviderEmbeddingResult,
  ProviderMessage,
  ProviderModelSource,
  ProviderRuntimeMetadata,
  ProviderRuntimeMetadataDeps,
  ProviderUsageCostMetadata,
  RegistrableProvider,
  StreamDelta,
} from './interface.js';
export {
  resolveDefaultModelReadiness,
  buildOnboardingModelCopy,
  assertKeylessDefaultPairing,
} from './keyless-default.js';
export type {
  DefaultModelReadiness,
  ModelProviderSource,
  OnboardingModelCopy,
} from './keyless-default.js';
export {
  buildProviderNativeModelDefinition,
  diffModelIds,
  fetchAnthropicModelIds,
  fetchGeminiModelIds,
  fetchOpenAIModelIds,
  formatModelDiscoveryReport,
  getProviderModelsCachePath,
  runLiveModelRefresh,
} from './live-model-discovery.js';
export type { LiveModelDiscoveryResult, LiveModelDiscoverySource, LiveModelRefreshOptions } from './live-model-discovery.js';
export { REASONING_BUDGET_MAP } from './interface.js';
export { BUILTIN_PROVIDER_ENV_KEYS } from './credential-catalog.js';
export { createProviderApi } from './provider-api.js';
export type {
  ProviderApi,
  ProviderApiBenchmarkStore,
  ProviderApiBenchmarkQuery,
  ProviderApiBenchmarkRecord,
  ProviderApiCatalogBenchmarkRecord,
  ProviderApiDependencies,
  ProviderApiFavoriteRecord,
  ProviderApiFavoritesStore,
  ProviderApiFavoriteState,
  ProviderApiFavoritesSnapshot,
  ProviderApiLiveModelRefreshReport,
  ProviderApiModelQuery,
  ProviderApiModelRecord,
  ProviderApiModelReference,
  ProviderApiModelRouting,
  ProviderApiRegistry,
  ProviderApiRuntimeQuery,
  ProviderApiRuntimeQueryResult,
  ProviderApiSyntheticBenchmarkRecord,
  ProviderApiSyntheticRouting,
} from './provider-api.js';
export type {
  ContextWindowOrigin,
  ContextWindowProvenance,
  ModelDefinition,
  ModelTier,
  ProviderRegistryOptions,
  ProviderCatalogOptions,
  RuntimeProviderRegistration,
  TokenLimits,
} from './registry-types.js';
export type { ProviderRuntimeSnapshot, ProviderRuntimeSnapshotOptions, ProviderUsageSnapshot } from './runtime-snapshot.js';
export { ProviderNotFoundError } from './provider-not-found-error.js';
export { CONTEXT_OVERFLOW_RAW_STOP_REASONS, isContextOverflowSignal } from './stop-reason-maps.js';
export { MAX_CONTEXT_WINDOW_OVERRIDE, isValidContextWindowOverride } from './context-window-overrides.js';
export type { LearnedContextWindow } from './context-window-overrides.js';
export { ProviderRegistry } from './registry.js';
export { readProviderHealth } from './provider-health.js';
export type { ProviderStatus, ProviderHealthEntry, CompositeHealthStatus } from './provider-health.js';
export { AnthropicCompatProvider } from './anthropic-compat.js';
export {
  computeStablePromptCacheKey,
  normalizePromptCacheWarmingSettings,
  PromptCacheWarmer,
  MAX_PROMPT_CACHE_WARM_IDLE_MINUTES,
  DEFAULT_PROMPT_CACHE_WARM_IDLE_MINUTES,
  DEFAULT_PROMPT_CACHE_WARM_INTERVAL_MINUTES,
  DEFAULT_PROMPT_CACHE_WARMING_SETTINGS,
  type PromptCacheWarmingSettings,
  type PromptCacheWarmerOptions,
  type PromptCacheWarmAttempt,
  type PromptCacheWarmSkipReason,
} from './prompt-cache-warming.js';
export {
  createDiscoveredProvider,
} from './discovered-factory.js';
export { getDiscoveredTraits } from './discovered-traits.js';
export {
  SERVER_LEVEL_MODEL_ID,
  discoverContextWindows,
} from './context-discovery.js';
export { loadCustomProviders } from './custom-loader.js';
export { LMStudioProvider } from './lm-studio.js';
export { LlamaCppProvider } from './llama-cpp.js';
export {
  LocalContextIngestionService,
  resolveContextWindow,
} from './local-context-ingestion.js';
export {
  FALLBACK_CONTEXT_WINDOW,
  knownFallbackContextWindow,
  readFallbackContextWindow,
} from './context-window-fallback.js';
export {
  LEGACY_GUESSED_CONTEXT_WINDOW,
  applyCatalogContextWindow,
  buildCatalogContextWindowIndex,
  describeContextWindowSource,
  isLocalBaseUrl,
  matchCatalogProviderId,
  needsCatalogContextWindow,
  resolveCatalogContextWindow,
} from './context-window-catalog.js';
export type { CatalogContextWindowIndex, CatalogContextWindowResolution } from './context-window-catalog.js';
// The one pre-catalog fallback-model builder + routability guard, unifying
// what the TUI and the agent each maintained as a near-identical copy.
export {
  buildFallbackModelDefinition,
  ensureConfiguredModelIsRoutable,
} from './fallback-model.js';
export {
  createModelCatalog,
  getCatalogModelDefinitionsFrom,
  getCostFromPricingCatalog,
  hasKeyForProvider,
} from './model-catalog.js';
export type {
  CatalogDiff,
  CatalogModel,
  CatalogModelEntry,
  CatalogProvider,
  ModelCatalog,
  PricingCatalog,
} from './model-catalog.js';
export {
  diffCatalogs,
  filterRelevantChanges,
  formatChangeNotifications,
} from './model-catalog-notifications.js';
export {
  buildSyntheticCanonicalModels,
  nameToSlug,
} from './model-catalog-synthetic.js';
export { OpenAISubscriptionRoute, fetchOpenAISubscriptionModelIds } from './openai-codex.js';
export { OpenAICompatProvider } from './openai-compat.js';
export { OpenAIProvider } from './openai.js';
export { OllamaProvider } from './ollama.js';
export { extractOpenAIStreamTextDelta } from './openai-stream-delta.js';
export type { ProviderApiCatalogRefreshResult } from './provider-api.js';
export { SyntheticProvider } from './synthetic.js';
export type { CanonicalModel } from './synthetic.js';
export {
  extractTextToolCalls,
  fromAnthropicContent,
  fromGeminiParts,
  fromOpenAIToolCalls,
  toAnthropicMessages,
  toAnthropicTools,
  toGeminiContents,
  toGeminiFunctionDeclarations,
  toOpenAIMessages,
  toOpenAITools,
} from './tool-formats.js';
export {
  A_TIER_THRESHOLD,
  BenchmarkStore,
  compositeScore,
  getQualityTier,
  getQualityTierFromScore,
} from './model-benchmarks.js';
export type { BenchmarkEntry, BenchmarkStoreOptions, ModelBenchmarks, QualityTier } from './model-benchmarks.js';
export { CacheHitTracker } from './cache-strategy.js';
export type { CacheBreakpoint, CacheContext, CacheHitMetrics, CacheStrategy } from './cache-strategy.js';
export type { CustomProviderConfig } from './custom-loader.js';
export {
  budgetLevels,
  budgetTokensForLevel,
  describeReasoningWire,
  isAcceptableReasoningEffortSetting,
  parseReasoningOptions,
  readReasoningEffortLevel,
  reasoningEffortLevels,
  reasoningEffortRank,
  reasoningEffortSourceRank,
  reasoningEffortSpecFromLevels,
  resolveEffortForModel,
  snapEffortDown,
  FALLBACK_REASONING_EFFORT_SPEC,
  REASONING_EFFORT_BUDGET_TOKENS,
  REASONING_EFFORT_SEVERITY,
} from './reasoning-effort.js';
export type {
  ModelsDevReasoningOption,
  ReasoningEffortBudgetSpec,
  ReasoningEffortLevelsSpec,
  ReasoningEffortModel,
  ReasoningEffortSource,
  ReasoningEffortSpec,
  ReasoningEffortToggleSpec,
  ReasoningEffortUnavailableSpec,
  ResolvedReasoningEffort,
} from './reasoning-effort.js';
export {
  findFamilyReasoningEffortSpec,
  readFamilyReasoningEffortSpec,
  resolveEffortForRequest,
  resolveReasoningEffortSpec,
  REASONING_EFFORT_FAMILIES_AS_OF,
} from './reasoning-effort-families.js';
export type { ReasoningEffortSpecRequest } from './reasoning-effort-families.js';
export { EFFORT_DESCRIPTIONS } from './effort-levels.js';
export { FavoritesStore } from './favorites.js';
export type { FavoriteEntry, FavoritesData, FavoritesStoreOptions, FavoritesUsageRestriction, UsageEntry } from './favorites.js';
export { ModelLimitsService } from './model-limits.js';
export type { ModelLimitsServiceOptions } from './model-limits.js';
export { findClosestModelIds, resolveModelReference } from './model-id-resolution.js';
export type { ModelIdCandidate, ModelIdResolutionOptions } from './model-id-resolution.js';
export {
  formatProviderModel,
  getModelIdFromProviderModel,
  getProviderIdFromModel,
} from './provider-model.js';
export {
  computeUsageCostUsd,
  computeUsageCostUsdCents,
  resolveModelPricing,
  usageCostSource,
  validateManualModelPrices,
  UNKNOWN_MODEL_PRICING,
} from './model-pricing.js';
export type {
  CacheRatio,
  ManualModelPrice,
  ModelPricingDeps,
  ModelPricingRates,
  ModelPricingSource,
  ProviderServedPricing,
  ResolvedModelPricing,
  UsageCostSource,
  UsageTokenCounts,
} from './model-pricing.js';
export { ProviderCapabilityRegistry, RouteRejectionCode } from './capabilities.js';
export type { ProviderCapability, RequestProfile, RouteExplanation, RouteRejectionDetail } from './capabilities.js';
export { ProviderOptimizer } from './optimizer.js';
export type { FallbackTestResult, FallbackTransition } from './optimizer.js';
export { getTierPromptSupplement, readTierPromptSupplement } from './tier-prompts.js';
export type { TierPromptAudience, TierPromptSupplementOptions } from './tier-prompts.js';
export { getProviderRuntimeSnapshot, getProviderUsageSnapshot, listProviderRuntimeSnapshots } from './runtime-snapshot.js';

export {
  BUDGET_ALERT_USD_CONFIG_KEY,
  BUDGET_ALERT_USD_DEFAULT,
  calcSessionCost,
  computeBudgetBreach,
  describePricingSource,
  isModelPriced,
  MODEL_PRICES_CONFIG_KEY,
  readBudgetAlertUsd,
  resolvePricing,
  resolveSessionCost,
  writeManualModelPrice,
} from './session-cost.js';
export type {
  BudgetAlertConfigAccess,
  SessionPricing,
  ModelPricing,
  PricingResult,
  PricingSourceKind,
} from './session-cost.js';

export { ProviderSetupReadings, classifyProviderSetup, describeProviderSetup, providerSetupFrom, providerSetupState } from './provider-setup.js';
export type { ProviderSetupClass, ProviderSetupClassification, ProviderSetupFacts, ProviderSetupReadOptions } from './provider-setup.js';

export { installCatalogModelFacts, catalogModelsForProvider, catalogModelBenchmarkScore, catalogTextWork, modelPriceTier, MODEL_PRICE_TIER_WORDS } from './model-catalog-facts.js';
export { resolveProviderDefaultModel, rankProviderModels } from './provider-default-model.js';
export type { ProviderDefaultModelOptions } from './provider-default-model.js';
export { recommendModels, MAX_RECOMMENDED } from './model-recommendations.js';
export type { RecommendationCandidate } from './model-recommendations.js';
export type { CatalogTextWork, ModelPriceTier } from './model-catalog-facts.js';
export { ModelPriceChanges, MODEL_PRICE_CHANGES_FILE } from './model-price-changes.js';
export type { ModelPriceChange } from './model-price-changes.js';
export { ModelFamilyReadings, modelFamilyReadings } from './model-family.js';
export type { ModelFamily, ModelFamilyInput } from './model-family.js';

export { DecisionRouterProvider, prepareDecisionRouterTurn, describeDecisionRoute } from './decision-router.js';
export type { DecisionRouterRouteInfo, PreparedDecisionRoute, DecisionRouterProviderOptions } from './decision-router.js';
export type { DecisionRoutingContext } from './decision-router-context.js';

export { callWithFailover, chooseFailover, createTurnFailover, describeFailoverCost, failoverTargetOf, readFallbackOrder } from './failover.js';
export type { CallFailoverRegistry, CallWithFailoverOptions, FailoverChoice, FailoverRegistry, FailoverRequest, FailoverTarget, TurnFailoverModel, TurnFailoverOptions } from './failover.js';
export { OPENAI_SIGN_IN_ROUTE_LABELS } from './openai.js';
export type { OpenAISignInRoute } from './openai.js';
export { admitsCandidate, admittedCandidates } from './route-constraint.js';
export type { RouteCandidate, RouteConstraint } from './route-constraint.js';
export {
  anthropicReasoningBlocks,
  cloneReasoningBlocks,
  extractGeminiToolSignatures,
  geminiThoughtBlocks,
  openAIResponsesReasoningBlocks,
  readReasoningBlock,
  readReasoningBlocks,
  sameReasoningBlocks,
} from './reasoning-blocks.js';
export type {
  AnthropicRedactedThinkingBlock,
  AnthropicThinkingBlock,
  GeminiThoughtBlock,
  GenericReasoningBlock,
  OpenAIResponsesReasoningBlock,
  ReasoningBlock,
  ReasoningBlockOrigin,
} from './reasoning-blocks.js';
export { VirtualModelProvider } from './virtual-models.js';
export type {
  VirtualModelDefinition,
  VirtualModelProviderHost,
  VirtualModelRouteContext,
  VirtualModelRouteDecision,
} from './virtual-models.js';
export {
  filterModelsByPool,
  formatModelPoolPromptBlock,
  summarizeModelPool,
  validateModelPoolSelection,
} from './model-pool.js';
export type {
  ModelPoolCandidateSummary,
  ModelPoolSummaryDeps,
  PoolSelectionValidation,
} from './model-pool.js';
export {
  DEFAULT_COPILOT_OAUTH_CLIENT_ID,
  normalizeGitHubDomain,
  pollCopilotDeviceToken,
  startCopilotDeviceFlow,
} from './github-copilot-device-auth.js';
export type {
  CopilotDeviceFlowChallenge,
  CopilotDeviceFlowPollOptions,
  CopilotDeviceFlowStartOptions,
  CopilotDeviceTokenResult,
} from './github-copilot-device-auth.js';
export {
  OPENROUTER_PUBLIC_MODELS_URL,
  OPENROUTER_USER_MODELS_URL,
  fetchOpenRouterUserModelIds,
} from './openrouter-user-models.js';
export type {
  OpenRouterUserModelsOptions,
  OpenRouterUserModelsResult,
} from './openrouter-user-models.js';
