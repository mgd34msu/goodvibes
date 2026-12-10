/**
 * @goodvibes/engine/platform/platform/harnesses
 *
 * ToS-safe native CLI harness hosting layer.
 * Drives locally installed official vendor CLIs directly:
 * - Claude Code (`claude` CLI direct NDJSON stdio — user subscription login)
 * - Codex CLI (`codex app-server` NDJSON JSON-RPC)
 * - Antigravity (`agy acp`)
 * - OpenCode (`opencode serve` / `opencode acp`)
 * - Generic ACP harnesses
 *
 * Supports concurrent per-provider routing (e.g. OpenAI in GoodVibes Native,
 * Claude in Claude Code CLI, Gemini in Antigravity CLI at the same time) with
 * hard cross-provider compatibility guards so no vendor's models are ever
 * routed through another vendor's CLI harness.
 */

export type {
  DiscoveredHostedHarness,
  HarnessAuthAccountInfo,
  HarnessAuthFlowPhase,
  HarnessAuthFlowSnapshot,
  HarnessAuthMethodSpec,
  HarnessAuthStatus,
  HarnessDiscoveredModel,
  HarnessUsageLimits,
  HarnessUsageUnavailableReason,
  HarnessUsageWindow,
  HarnessUsageWindowKind,
  HostedDiscoveryIo,
  HostedHarnessApprovalDecision,
  HostedHarnessApprovalHandler,
  HostedHarnessApprovalKind,
  HostedHarnessApprovalMode,
  HostedHarnessApprovalRequest,
  HostedHarnessErrorStage,
  HostedHarnessEvent,
  HostedHarnessId,
  HostedHarnessMcpServerSpec,
  HostedHarnessPermissionMode,
  HostedHarnessSelectionId,
  HostedHarnessSession,
  HostedHarnessSessionSnapshot,
  HostedHarnessSessionState,
  HostedHarnessStartOptions,
  HostedHarnessTransport,
  HostedHarnessTurnResult,
  ProviderHarnessRoutingMap,
} from './types.js';
export {
  DEFAULT_AUTONOMOUS_MAX_TURNS,
  DEFAULT_INTERACTIVE_MAX_TURNS,
  HOSTED_HARNESS_SELECTION_IDS,
  MAX_HARNESS_APPEND_PROMPT_CHARS,
} from './types.js';

export {
  ANTIGRAVITY_HARNESS_PAUSED,
  ANTIGRAVITY_PAUSED_MESSAGE,
  CrossProviderHarnessMismatchError,
  HostedHarnessPausedError,
  assertProviderCompatibleWithHarness,
  canonicalizeHarnessProviderId,
  compatibleHarnessesForProvider,
  extractProviderFromModelRef,
  isAntigravityBinaryPath,
  isHarnessPaused,
  isProviderCompatibleWithHarness,
  lookupProviderHarness,
  normalizeMuseModelSlug,
  resolveHarnessForProvider,
  validateProviderHarnessesConfig,
  type ResolveHarnessForProviderInput,
} from './routing.js';

export {
  CLAUDE_CODE_ENTRYPOINT_VALUE,
  CLAUDE_HOST_SESSION_ENV_VARS,
  CLAUDE_SESSION_HARDENING_ENV_VARS,
  FORBIDDEN_ANTIGRAVITY_ENV_VARS,
  FORBIDDEN_CLAUDE_COMPACTION_OVERRIDE_ENV_VARS,
  FORBIDDEN_CLAUDE_PROXY_ENV_VARS,
  FORBIDDEN_CLAUDE_SUBSCRIPTION_AUTH_ENV_VARS,
  FORBIDDEN_MUSE_ENV_VARS,
  buildAntigravityUsageEnvironment,
  buildConciseHarnessAppendPrompt,
  isRateLimitOrQuotaError,
  sanitizeAntigravityHostEnvironment,
  sanitizeClaudeHostEnvironment,
  sanitizeHarnessEnvironment,
  sanitizeMuseHostEnvironment,
  type SanitizeAntigravityEnvOptions,
  type SanitizeClaudeEnvOptions,
  type SanitizeHarnessEnvOptions,
} from './env.js';

export {
  createHostedHarnessApprovalHandler,
  type HostedHarnessApprovalRouterOptions,
  type HostedHarnessJevOutcome,
} from './approval-router.js';

export {
  KNOWN_HOSTED_HARNESSES,
  discoverHostedHarnesses,
  resolveHostedHarness,
} from './discovery.js';

export {
  ClaudeHarnessSession,
  buildClaudeCliLaunchSpec,
  mapPermissionModeToClaudeCli,
  type ClaudeAdapterDeps,
  type ClaudeCliLaunchSpec,
  type ClaudeCliMessage,
  type ClaudeCliSpawnFn,
} from './claude-adapter.js';

export {
  createClaudeContainedSpawnBridge,
  type ClaudeContainedSpawnBridgeOptions,
} from './claude-spawn-bridge.js';

export {
  CLAUDE_AUTH_METHODS,
  ClaudeAuthFlowManager,
  checkClaudeAuthStatus,
  claudeSignInUrl,
  ensureClaudeProfileDir,
  logoutClaudeAuth,
  resolveClaudeProfileDir,
  type ClaudeAuthCommandRunner,
  type ClaudeAuthFlowManagerDeps,
  type ClaudeAuthStatusCheckResult,
} from './claude-auth.js';

export {
  normalizeClaudeStreamedRateLimit,
  normalizeClaudeUsageResponse,
  probeClaudeCapabilities,
  type ClaudeCapabilitiesProbeResult,
  type ClaudeSdkQueryFactory,
} from './claude-capabilities.js';

export {
  ANTIGRAVITY_ACP_APP_DATA_DIR,
  ANTIGRAVITY_LEGACY_TOKEN_FILENAME,
  ANTIGRAVITY_OAUTH_TOKEN_FILENAME,
  buildAntigravityAcpArgs,
  buildAntigravityProfilePaths,
  prepareAntigravityProfile,
  resolveAntigravityProfileDir,
  type AntigravityProfilePaths,
  type PrepareAntigravityProfileOptions,
} from './antigravity-profile.js';

export {
  ANTIGRAVITY_AUTH_METHODS,
  ANTIGRAVITY_CODE_REDIRECT_URI,
  AntigravityAuthFlowManager,
  checkAntigravityAuthStatus,
  logoutAntigravityAuth,
  parseAntigravityAuthorizationUrl,
  validateAntigravityLoginResponse,
  type AntigravityAuthCheckOptions,
  type AntigravityAuthFlowManagerDeps,
  type AntigravityAuthSpawnFn,
  type ParsedAntigravityAuthorizationUrl,
  type StartAntigravityAuthOptions,
} from './antigravity-auth.js';

export {
  ANTIGRAVITY_USAGE_MIN_VERSION,
  parseAntigravityUsageJson,
  probeAntigravityModels,
  probeAntigravityUsageLimits,
  supportsAntigravityUsageCommand,
  type AntigravityProbeSpawnFn,
  type ProbeAntigravityModelsOptions,
  type ProbeAntigravityUsageOptions,
} from './antigravity-usage.js';

export {
  HostedHarnessProviderService,
  isManagedAuthHarnessId,
  type HostedHarnessProviderServiceDeps,
  type ManagedAuthHarnessId,
} from './provider-service.js';

export {
  CodexAppServerSession,
  type CodexAdapterDeps,
  type CodexSpawnFn,
} from './codex-adapter.js';

export {
  ANTIGRAVITY_HANDSHAKE_TIMEOUT_MS,
  AcpBridgeHarnessSession,
  MIN_ANTIGRAVITY_ACP_VERSION,
  isAntigravityGeminiModel,
  isAntigravityVersionSupported,
  normalizeAntigravityModelSlug,
  parseAntigravityCliVersion,
  type AcpBridgeAdapterDeps,
  type AcpBridgeSpawnFn,
} from './acp-bridge-adapter.js';

export {
  OPENCODE_SERVER_USERNAME,
  OpenCodeHarnessSession,
  createOpenCodeHarnessAdapter,
  type OpenCodeAdapterDeps,
  type OpenCodeChildProcess,
  type OpenCodeFetchFn,
  type OpenCodeSpawnFn,
} from './opencode-adapter.js';

export {
  MuseHarnessSession,
  mapPermissionModeToMuse,
  selectMuseApprovalChoice,
  type MuseAdapterDeps,
} from './muse-adapter.js';

export {
  MUSE_LATEST_DATE_MS,
  MUSE_REASONING_EFFORTS,
  buildMuseServeArgs,
  checkMuseStatus,
  createMuseSdkHost,
  isMuseUsageLimitFailure,
  museUsageLimitResetAt,
  museUsageToLimits,
  normalizeMuseReasoningEffort,
  parseMuseModelListResult,
  parseMuseSubscriptionUsage,
  parseMuseVersion,
  probeMuseModels,
  type MuseHostLike,
  type MuseMspSpawnFn,
  type MuseReasoningEffort,
  type MuseStatusCheckResult,
  type MuseSubscriptionUsagePayload,
  type MuseVersionRunResult,
  type MuseVersionRunner,
  type ProbeMuseModelsOptions,
} from './muse-capabilities.js';

export {
  HostedHarnessCapacityError,
  HostedHarnessManager,
  HostedHarnessNotFoundError,
  type HostedHarnessManagerDeps,
} from './manager.js';
