/**
 * @goodvibes/engine/platform/platform/harnesses
 *
 * ToS-safe native CLI harness hosting layer (T3 Code official-protocol model).
 * Unifies Claude Code (`@anthropic-ai/claude-agent-sdk`), Codex CLI
 * (`codex app-server` NDJSON JSON-RPC), Antigravity (`agy acp`), OpenCode
 * (`opencode acp`), and generic ACP harnesses under one discovery, approval,
 * and lifecycle manager for interactive TUI/Agent/WebUI surfaces and Fleet.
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
} from './types.js';
export {
  DEFAULT_AUTONOMOUS_MAX_TURNS,
  DEFAULT_INTERACTIVE_MAX_TURNS,
  HOSTED_HARNESS_SELECTION_IDS,
  MAX_HARNESS_APPEND_PROMPT_CHARS,
} from './types.js';

export {
  CLAUDE_CODE_ENTRYPOINT_VALUE,
  CLAUDE_HOST_SESSION_ENV_VARS,
  FORBIDDEN_CLAUDE_PROXY_ENV_VARS,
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
  CLAUDE_AGENT_SDK_PACKAGE,
  CLAUDE_SDK_INSTALL_HINT,
  ClaudeHarnessSession,
  ClaudeSdkUnavailableError,
  buildClaudeQueryOptions,
  loadClaudeAgentSdk,
  mapPermissionModeToClaudeSdk,
  type ClaudeAdapterDeps,
  type ClaudeAgentSdkModule,
  type ClaudeSdkCanUseTool,
  type ClaudeSdkCanUseToolContext,
  type ClaudeSdkMessage,
  type ClaudeSdkPermissionMode,
  type ClaudeSdkPermissionResult,
  type ClaudeSdkQueryHandle,
  type ClaudeSdkQueryOptions,
  type ClaudeSdkSystemPromptPreset,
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
