/**
 * Unified types for ToS-safe native CLI harness hosting.
 *
 * GoodVibes drives locally installed official vendor CLI harnesses directly
 * over their native stdio/RPC/ACP protocols:
 * - Claude Code via direct `claude` CLI NDJSON stdio (`--print --output-format stream-json --input-format stream-json --permission-prompt-tool stdio`) using the user's own Claude subscription sign-in (never the API-key SDK, never `--bare`)
 * - Codex CLI via `codex app-server` NDJSON JSON-RPC
 * - Antigravity via `agy acp`
 * - Muse Code via `@muse-code/sdk` MSP over `muse serve`
 * - OpenCode via `opencode serve` / `opencode acp`
 * - Generic ACP harnesses
 *
 * Each vendor CLI owns its own authentication, storage, and upstream traffic.
 * Multiple harnesses run concurrently alongside GoodVibes Native, routed per
 * provider so each vendor's models stay strictly on that vendor's harness.
 */

export type HostedHarnessId = 'claude-code' | 'codex' | 'antigravity' | 'muse' | 'opencode' | 'acp';

/**
 * Per-provider or per-session harness selection vocabulary.
 * `'native'` runs GoodVibes's own built-in orchestrator (always the default);
 * any other value routes compatible provider turns through that installed CLI harness.
 */
export const HOSTED_HARNESS_SELECTION_IDS = [
  'native',
  'claude-code',
  'codex',
  'antigravity',
  'muse',
  'opencode',
  'acp',
] as const;

export type HostedHarnessSelectionId = (typeof HOSTED_HARNESS_SELECTION_IDS)[number];

/**
 * Per-provider harness routing map (e.g. `{ openai: 'native', anthropic: 'claude-code', google: 'antigravity', meta: 'muse' }`).
 * Lets multiple vendor CLI subscriptions and GoodVibes Native run concurrently
 * in the same workspace and fleet without ever cross-routing a model to another
 * vendor's harness.
 */
export type ProviderHarnessRoutingMap = Readonly<Record<string, HostedHarnessSelectionId>>;

export type HostedHarnessTransport =
  | 'claude-agent-sdk'
  | 'claude-cli'
  | 'codex-app-server'
  | 'muse-msp'
  | 'opencode-http'
  | 'acp';

export interface HarnessAuthMethodSpec {
  readonly id: string;
  readonly name: string;
  readonly description: string;
}

export type HarnessAuthFlowPhase =
  | 'idle'
  | 'starting'
  | 'waiting'
  | 'verifying'
  | 'succeeded'
  | 'failed'
  | 'cancelled';

export interface HarnessAuthFlowSnapshot {
  readonly flowId: string;
  readonly harnessId: HostedHarnessId;
  readonly profileId: string;
  readonly methodId: string;
  readonly phase: HarnessAuthFlowPhase;
  readonly authorizationUrl?: string | undefined;
  readonly acceptsCode: boolean;
  readonly message?: string | undefined;
  readonly expiresAt?: string | undefined;
}

export interface HarnessAuthAccountInfo {
  readonly email?: string | undefined;
  readonly subscriptionType?: string | undefined;
  readonly planLabel?: string | undefined;
  readonly tokenSource?: string | undefined;
  readonly apiKeySource?: string | undefined;
}

export interface HarnessAuthStatus {
  readonly harnessId: HostedHarnessId;
  readonly profileId: string;
  readonly loggedIn: boolean;
  readonly available: boolean;
  readonly binaryPath?: string | undefined;
  readonly account?: HarnessAuthAccountInfo | undefined;
  readonly authMethods: readonly HarnessAuthMethodSpec[];
  readonly activeFlow?: HarnessAuthFlowSnapshot | undefined;
  readonly message?: string | undefined;
}

export type HarnessUsageWindowKind = 'session' | 'weekly' | 'spend' | 'other';

export interface HarnessUsageWindow {
  readonly id: string;
  readonly kind: HarnessUsageWindowKind;
  readonly label: string;
  readonly usedPercent: number;
  readonly resetsAt?: string | undefined;
  readonly windowDurationMins?: number | undefined;
}

export type HarnessUsageUnavailableReason = 'unsupported' | 'unauthenticated' | 'probeFailed';

export interface HarnessUsageLimits {
  readonly harnessId: HostedHarnessId;
  readonly profileId: string;
  readonly checkedAt: string;
  readonly windows: readonly HarnessUsageWindow[];
  readonly unavailableReason?: HarnessUsageUnavailableReason | undefined;
  readonly message?: string | undefined;
}

export interface HarnessDiscoveredModel {
  readonly id: string;
  readonly resolvedModel?: string | undefined;
  readonly name: string;
  readonly description?: string | undefined;
  readonly isDefault?: boolean | undefined;
  readonly effortLevels?: readonly string[] | undefined;
  readonly defaultEffort?: string | undefined;
}

export type HostedHarnessSessionState =
  | 'starting'
  | 'idle'
  | 'running'
  | 'awaiting-approval'
  | 'stopped'
  | 'failed';

export type HostedHarnessApprovalMode = 'interactive' | 'autonomous';

export type HostedHarnessPermissionMode =
  | 'ask-me'
  | 'jev-decides'
  | 'yolo'
  | 'plan'
  | 'just-vibes';

export interface DiscoveredHostedHarness {
  readonly id: HostedHarnessId;
  readonly agentId: string;
  readonly title: string;
  readonly transport: HostedHarnessTransport;
  readonly binaryPath: string;
  readonly args: readonly string[];
  readonly available: boolean;
  readonly setupNote?: string | undefined;
}

export type HostedHarnessApprovalKind = 'command' | 'file-change' | 'tool' | 'permissions';

export interface HostedHarnessApprovalRequest {
  readonly requestId: string;
  readonly sessionId: string;
  readonly harnessId: HostedHarnessId;
  readonly kind: HostedHarnessApprovalKind;
  readonly toolName: string;
  readonly summary: string;
  readonly input: Readonly<Record<string, unknown>>;
  readonly cwd: string;
  readonly reason?: string | undefined;
  /** Authoritative ACP protocol `toolCall.kind` (populated solely by the ACP bridge adapter, never from untrusted tool input). */
  readonly acpKind?: string | undefined;
  /** Authoritative ACP protocol `toolCall.locations` (populated solely by the ACP bridge adapter, never shadowed by untrusted tool input). */
  readonly locations?: readonly unknown[] | undefined;
}

export interface HostedHarnessApprovalDecision {
  readonly approved: boolean;
  readonly scope?: 'once' | 'session' | undefined;
  readonly reason?: string | undefined;
  readonly updatedInput?: Readonly<Record<string, unknown>> | undefined;
}

export type HostedHarnessApprovalHandler = (
  request: HostedHarnessApprovalRequest,
  signal: AbortSignal,
) => Promise<HostedHarnessApprovalDecision>;

export type HostedHarnessMcpServerSpec =
  | {
      readonly type: 'stdio';
      readonly command: string;
      readonly args?: readonly string[] | undefined;
      readonly env?: Readonly<Record<string, string>> | undefined;
    }
  | {
      readonly type: 'http' | 'sse';
      readonly url: string;
      readonly headers?: Readonly<Record<string, string>> | undefined;
    };

export type HostedHarnessErrorStage = 'setup' | 'spawn' | 'initialize' | 'session' | 'turn';

export type HostedHarnessEvent =
  | {
      readonly type: 'session.started';
      readonly sessionId: string;
      readonly harnessId: HostedHarnessId;
      readonly at: number;
      readonly threadId?: string | undefined;
    }
  | {
      readonly type: 'turn.started';
      readonly sessionId: string;
      readonly harnessId: HostedHarnessId;
      readonly at: number;
      readonly turnId?: string | undefined;
      readonly prompt: string;
    }
  | {
      readonly type: 'text.delta';
      readonly sessionId: string;
      readonly harnessId: HostedHarnessId;
      readonly at: number;
      readonly text: string;
    }
  | {
      readonly type: 'tool.started';
      readonly sessionId: string;
      readonly harnessId: HostedHarnessId;
      readonly at: number;
      readonly toolName: string;
      readonly toolCallId?: string | undefined;
      readonly summary?: string | undefined;
    }
  | {
      readonly type: 'tool.completed';
      readonly sessionId: string;
      readonly harnessId: HostedHarnessId;
      readonly at: number;
      readonly toolName: string;
      readonly toolCallId?: string | undefined;
      readonly ok: boolean;
      readonly summary?: string | undefined;
    }
  | {
      readonly type: 'approval.requested';
      readonly sessionId: string;
      readonly harnessId: HostedHarnessId;
      readonly at: number;
      readonly request: HostedHarnessApprovalRequest;
    }
  | {
      readonly type: 'approval.resolved';
      readonly sessionId: string;
      readonly harnessId: HostedHarnessId;
      readonly at: number;
      readonly requestId: string;
      readonly decision: HostedHarnessApprovalDecision;
    }
  | {
      readonly type: 'usage.updated';
      readonly sessionId: string;
      readonly harnessId: HostedHarnessId;
      readonly at: number;
      readonly inputTokens?: number | undefined;
      readonly outputTokens?: number | undefined;
      readonly cacheReadTokens?: number | undefined;
      readonly costUsd?: number | undefined;
    }
  | {
      readonly type: 'turn.completed';
      readonly sessionId: string;
      readonly harnessId: HostedHarnessId;
      readonly at: number;
      readonly turnId?: string | undefined;
      readonly output: string;
      readonly stopReason?: string | undefined;
    }
  | {
      readonly type: 'rate.limited';
      readonly sessionId: string;
      readonly harnessId: HostedHarnessId;
      readonly at: number;
      readonly message: string;
      readonly retryAfterMs?: number | undefined;
    }
  | {
      readonly type: 'session.error';
      readonly sessionId: string;
      readonly harnessId: HostedHarnessId;
      readonly at: number;
      readonly stage: HostedHarnessErrorStage;
      readonly message: string;
    }
  | {
      readonly type: 'session.stopped';
      readonly sessionId: string;
      readonly harnessId: HostedHarnessId;
      readonly at: number;
      readonly reason?: string | undefined;
    };

export interface HostedHarnessStartOptions {
  readonly harness: HostedHarnessId | DiscoveredHostedHarness;
  readonly cwd: string;
  readonly title?: string | undefined;
  readonly prompt?: string | undefined;
  readonly model?: string | undefined;
  /** Bounded turn cap enforced on delegated and interactive runs. */
  readonly maxTurns?: number | undefined;
  /** 'interactive' uses active GoodVibes permission mode; 'autonomous' is for Fleet workers. */
  readonly approvalMode?: HostedHarnessApprovalMode | undefined;
  readonly permissionMode?: HostedHarnessPermissionMode | undefined;
  readonly approvalHandler?: HostedHarnessApprovalHandler | undefined;
  /**
   * Optional additional hard policy-deny check composed ahead of the manager's
   * default approval router (used e.g. to enforce read-only or tool-scoped
   * worker ceilings without bypassing `PermissionManager` / `never-run` checks).
   */
  readonly checkPolicyDeny?: ((request: HostedHarnessApprovalRequest) => string | undefined) | undefined;
  /** Concise workspace + GoodVibes MCP append context; never replaces vendor system prompt. */
  readonly systemPromptAppend?: string | undefined;
  /** Optional GoodVibes local MCP servers to attach to the hosted harness. */
  readonly mcpServers?: Readonly<Record<string, HostedHarnessMcpServerSpec>> | undefined;
  /** Optional explicit CLAUDE_CONFIG_DIR (never mutates HOME; omitted when equal to default ~/.claude). */
  readonly claudeConfigDir?: string | undefined;
  /** Optional explicit isolated `--gemini-dir` profile folder for Antigravity (`agy acp`). */
  readonly geminiDir?: string | undefined;
  /** Optional logical profile ID for multi-account isolation (`'default'` uses standard terminal login). */
  readonly profileId?: string | undefined;
  /** Optional native session ID to resume across restarts (`--resume` / ACP `session/resume`). */
  readonly resumeSessionId?: string | undefined;
  /** Optional reasoning/effort level forwarded to Claude (`--effort`) or Antigravity (`thought_level`). */
  readonly effort?: string | undefined;
  /** Optional live subscription quota update callback (populated from Claude SDK `rate_limit_event`). */
  readonly onUsageLimitsUpdate?: ((limits: HarnessUsageLimits) => void) | undefined;
  /** Optional explicit transport override (e.g. `'acp'` to use `opencode acp` instead of `opencode serve`). */
  readonly transport?: HostedHarnessTransport | undefined;
  /** Optional explicit binary path override. */
  readonly binaryPath?: string | undefined;
  /** Optional extra environment variables (anti-ban guardrails still apply). */
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  /**
   * When started on behalf of an already-admitted `AgentManager` agent (e.g. a
   * contract unit or fleet subagent), skip duplicate fleet-slot admission and
   * link ownership back to that agent id so `ProcessRegistry` does not emit a
   * duplicate row alongside the `agent:<id>` node.
   */
  readonly skipFleetAdmission?: boolean | undefined;
  readonly ownerAgentId?: string | undefined;
  readonly onEvent?: ((event: HostedHarnessEvent) => void) | undefined;
}

export interface HostedHarnessTurnResult {
  readonly output: string;
  readonly stopReason?: string | undefined;
  readonly turnId?: string | undefined;
}

export interface HostedHarnessSessionSnapshot {
  readonly id: string;
  readonly harnessId: HostedHarnessId;
  readonly transport: HostedHarnessTransport;
  readonly title: string;
  readonly binaryPath: string;
  readonly cwd: string;
  readonly state: HostedHarnessSessionState;
  readonly approvalMode: HostedHarnessApprovalMode;
  readonly startedAt: number;
  readonly completedAt?: number | undefined;
  readonly progress?: string | undefined;
  readonly progressAt?: number | undefined;
  readonly turnCount: number;
  readonly maxTurns?: number | undefined;
  readonly model?: string | undefined;
  readonly threadId?: string | undefined;
  readonly ownerAgentId?: string | undefined;
  readonly pendingApproval?: HostedHarnessApprovalRequest | undefined;
  readonly error?: { readonly stage: HostedHarnessErrorStage; readonly message: string } | undefined;
}

export interface HostedHarnessSession {
  readonly id: string;
  readonly harnessId: HostedHarnessId;
  readonly transport: HostedHarnessTransport;
  snapshot(): HostedHarnessSessionSnapshot;
  prompt(text: string): Promise<HostedHarnessTurnResult>;
  steer(text: string): { readonly queued: true } | { readonly queued: false; readonly reason: string };
  setModel?(model: string): Promise<void>;
  interrupt(): Promise<boolean>;
  stop(): Promise<void>;
  subscribe(listener: (event: HostedHarnessEvent) => void): () => void;
}

export interface HostedDiscoveryIo {
  readonly fileExists: (path: string) => boolean;
  readonly envPath: () => string;
  readonly home: () => string;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
}

export const DEFAULT_AUTONOMOUS_MAX_TURNS = 25;
export const DEFAULT_INTERACTIVE_MAX_TURNS = 100;
export const MAX_HARNESS_APPEND_PROMPT_CHARS = 1200;
