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
  CrossProviderHarnessMismatchError,
  assertProviderCompatibleWithHarness,
  canonicalizeHarnessProviderId,
  compatibleHarnessesForProvider,
  extractProviderFromModelRef,
  isProviderCompatibleWithHarness,
  lookupProviderHarness,
  resolveHarnessForProvider,
  validateProviderHarnessesConfig,
  type ResolveHarnessForProviderInput,
} from './routing.js';

export {
  CLAUDE_CODE_ENTRYPOINT_VALUE,
  CLAUDE_HOST_SESSION_ENV_VARS,
  FORBIDDEN_CLAUDE_PROXY_ENV_VARS,
  FORBIDDEN_CLAUDE_SUBSCRIPTION_AUTH_ENV_VARS,
  buildConciseHarnessAppendPrompt,
  isRateLimitOrQuotaError,
  sanitizeClaudeHostEnvironment,
  sanitizeHarnessEnvironment,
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
  CodexAppServerSession,
  type CodexAdapterDeps,
  type CodexSpawnFn,
} from './codex-adapter.js';

export {
  AcpBridgeHarnessSession,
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
  HostedHarnessCapacityError,
  HostedHarnessManager,
  HostedHarnessNotFoundError,
  type HostedHarnessManagerDeps,
} from './manager.js';
