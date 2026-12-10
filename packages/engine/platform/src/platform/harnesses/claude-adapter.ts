/**
 * T3-parity Claude Code hosted harness adapter (`claude-agent-sdk`).
 *
 * Uses `@anthropic-ai/claude-agent-sdk`'s `query()` pointed directly at the
 * user's locally installed `claude` CLI binary via `pathToClaudeCodeExecutable`
 * + `spawnClaudeCodeProcess` (backed by GoodVibes's `spawnContained`),
 * inheriting the user's `claude auth login` subscription (zero API key needed):
 *
 * - Runs on a single persistent streaming `AsyncIterable<SDKUserMessage>` per
 *   session, supporting true multi-turn continuity, native mid-turn steering,
 *   in-session `setModel()`, native `interrupt()`, and `--resume` continuity.
 * - Bridges `canUseTool` callbacks directly to GoodVibes's unified
 *   `HostedHarnessApprovalHandler` (failing closed outside active turns or on
 *   abort/interruption).
 * - Preserves `HOME`/`USERPROFILE`, leaves `CLAUDE_CONFIG_DIR` unset for
 *   default `~/.claude` (protecting macOS Keychain lookup), supports isolated
 *   per-account `CLAUDE_CONFIG_DIR` profiles, strips ambient API keys / OAuth
 *   tokens / cloud redirects / `ANTHROPIC_BASE_URL` / nested host-session vars,
 *   and identifies honestly via `CLAUDE_CODE_ENTRYPOINT='goodvibes'`.
 * - Surfaces live `SDKRateLimitEvent` quota updates and typed `rate_limit` /
 *   `refusal` signals without aggressive retry loops.
 */
import { randomUUID } from 'node:crypto';
import {
  query as claudeSdkQuery,
  type CanUseTool,
  type McpServerConfig,
  type Options as ClaudeSdkOptions,
  type PermissionResult,
  type Query as ClaudeSdkQuery,
  type SDKAssistantMessage,
  type SDKMessage,
  type SDKPartialAssistantMessage,
  type SDKRateLimitEvent,
  type SDKResultMessage,
  type SDKUserMessage,
} from '@anthropic-ai/claude-agent-sdk';
import { summarizeError } from '../utils/error-display.js';
import { formatHarnessCommandValue } from './approval-router.js';
import {
  hasManagedClaudeMcpConfig,
  normalizeClaudeStreamedRateLimit,
  type ClaudeSdkQueryFactory,
} from './claude-capabilities.js';
import {
  createClaudeContainedSpawnBridge,
  type ClaudeContainedSpawnBridgeOptions,
} from './claude-spawn-bridge.js';
import {
  buildConciseHarnessAppendPrompt,
  isRateLimitOrQuotaError,
  sanitizeClaudeHostEnvironment,
} from './env.js';
import { assertProviderCompatibleWithHarness } from './routing.js';
import {
  DEFAULT_AUTONOMOUS_MAX_TURNS,
  DEFAULT_INTERACTIVE_MAX_TURNS,
  type DiscoveredHostedHarness,
  type HostedHarnessApprovalDecision,
  type HostedHarnessApprovalHandler,
  type HostedHarnessApprovalKind,
  type HostedHarnessApprovalRequest,
  type HostedHarnessErrorStage,
  type HostedHarnessEvent,
  type HostedHarnessMcpServerSpec,
  type HostedHarnessPermissionMode,
  type HostedHarnessSession,
  type HostedHarnessSessionSnapshot,
  type HostedHarnessSessionState,
  type HostedHarnessStartOptions,
  type HostedHarnessTurnResult,
} from './types.js';

export type ClaudeCliSpawnFn = NonNullable<ClaudeContainedSpawnBridgeOptions['spawnImpl']>;

export interface ClaudeAdapterDeps {
  /** Injectable spawn seam for deterministic protocol tests through the real SDK. */
  readonly spawn?: ClaudeCliSpawnFn | undefined;
  /** Injectable SDK `query()` factory for high-level unit tests. */
  readonly queryFactory?: ClaudeSdkQueryFactory | undefined;
  readonly initTimeoutMs?: number | undefined;
  readonly baseEnv?: Readonly<Record<string, string | undefined>> | undefined;
  readonly now?: (() => number) | undefined;
}

export interface ClaudeCliMessage {
  readonly type: string;
  readonly subtype?: string | undefined;
  readonly session_id?: string | undefined;
  readonly request_id?: string | undefined;
  readonly request?: Readonly<Record<string, unknown>> | undefined;
  readonly event?: Readonly<Record<string, unknown>> | undefined;
  readonly message?: Readonly<Record<string, unknown>> | undefined;
  readonly rate_limit_info?: Readonly<Record<string, unknown>> | undefined;
  readonly api_error_status?: number | undefined;
  readonly error?: string | undefined;
  readonly stop_reason?: string | undefined;
  readonly terminal_reason?: string | undefined;
  readonly result?: string | undefined;
  readonly is_error?: boolean | undefined;
  readonly total_cost_usd?: number | undefined;
  readonly usage?: Readonly<Record<string, unknown>> | undefined;
  readonly errors?: readonly string[] | undefined;
}

export interface ClaudeCliLaunchSpec {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Record<string, string>;
}

const PROGRESS_TAIL_CHARS = 400;
const OUTPUT_CAP_CHARS = 64_000;
const STDERR_TAIL_CHARS = 2_000;

const CLAUDE_DISABLE_ATTRIBUTION_SETTINGS = {
  attribution: { commit: '', pr: '' },
} as const;
const CLAUDE_DISABLE_ATTRIBUTION_SETTINGS_JSON = JSON.stringify(CLAUDE_DISABLE_ATTRIBUTION_SETTINGS);

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function capTurnOutput(text: string): string {
  if (text.length <= OUTPUT_CAP_CHARS) return text;
  return `${text.slice(0, OUTPUT_CAP_CHARS)}\n[output truncated at ${OUTPUT_CAP_CHARS} characters]`;
}

/**
 * Map GoodVibes's active permission mode onto the Claude Code permission mode
 * (`'plan'` or `'default'`, where `canUseTool` bridges every privileged tool
 * call through GoodVibes's `HostedHarnessApprovalHandler`).
 */
export function mapPermissionModeToClaudeCli(
  mode: HostedHarnessPermissionMode | undefined,
): 'plan' | undefined {
  return mode === 'plan' ? 'plan' : undefined;
}

export function normalizeClaudeModelArg(model: string | undefined): string | undefined {
  const trimmed = model?.trim();
  if (!trimmed || trimmed.startsWith('-') || trimmed.toLowerCase() === 'default') return undefined;
  const colon = trimmed.indexOf(':');
  if (colon > 0) {
    const prefix = trimmed.slice(0, colon).trim().toLowerCase();
    if (prefix === 'anthropic' || prefix === 'claude' || prefix === 'claude-code') {
      const bare = trimmed.slice(colon + 1).trim();
      return bare && !bare.startsWith('-') && bare.toLowerCase() !== 'default' ? bare : undefined;
    }
  }
  return trimmed;
}

/**
 * Map GoodVibes reasoning effort levels onto the valid Claude Code effort
 * vocabulary (`low | medium | high | xhigh | max`), omitting unsupported values.
 */
export function normalizeClaudeEffortArg(
  effort: string | undefined,
): 'low' | 'medium' | 'high' | 'xhigh' | 'max' | undefined {
  const lower = effort?.trim().toLowerCase();
  if (!lower) return undefined;
  switch (lower) {
    case 'minimal':
    case 'instant':
    case 'low':
      return 'low';
    case 'medium':
      return 'medium';
    case 'high':
      return 'high';
    case 'xhigh':
      return 'xhigh';
    case 'max':
      return 'max';
    default:
      return undefined;
  }
}

function formatClaudeSdkMcpServers(
  mcpServers: Readonly<Record<string, HostedHarnessMcpServerSpec>> | undefined,
): Record<string, McpServerConfig> | undefined {
  if (!mcpServers) return undefined;
  const entries = Object.entries(mcpServers);
  if (entries.length === 0) return undefined;
  const out: Record<string, McpServerConfig> = {};
  for (const [name, spec] of entries) {
    if (spec.type === 'stdio') {
      out[name] = {
        type: 'stdio',
        command: spec.command,
        ...(spec.args !== undefined ? { args: [...spec.args] } : {}),
        ...(spec.env !== undefined ? { env: { ...spec.env } } : {}),
      };
    } else if (spec.type === 'http') {
      out[name] = {
        type: 'http',
        url: spec.url,
        ...(spec.headers !== undefined ? { headers: { ...spec.headers } } : {}),
      };
    } else {
      out[name] = {
        type: 'sse',
        url: spec.url,
        ...(spec.headers !== undefined ? { headers: { ...spec.headers } } : {}),
      };
    }
  }
  return out;
}

function formatClaudeMcpConfigJson(
  mcpServers: Readonly<Record<string, HostedHarnessMcpServerSpec>> | undefined,
): string | undefined {
  const formatted = formatClaudeSdkMcpServers(mcpServers);
  if (!formatted) return undefined;
  return JSON.stringify({ mcpServers: formatted });
}

/**
 * Construct ToS-safe Claude CLI launch arguments and sanitized env (used by
 * CLI diagnostic tooling and unit tests verifying non-`--bare` invariants).
 */
export function buildClaudeCliLaunchSpec(input: {
  readonly harness: DiscoveredHostedHarness;
  readonly options: HostedHarnessStartOptions;
  readonly baseEnv?: Readonly<Record<string, string | undefined>> | undefined;
  readonly resume?: string | undefined;
}): ClaudeCliLaunchSpec {
  const env = sanitizeClaudeHostEnvironment(input.baseEnv ?? process.env, {
    ...(input.options.claudeConfigDir !== undefined ? { claudeConfigDir: input.options.claudeConfigDir } : {}),
    ...(input.options.env !== undefined ? { extraEnv: input.options.env } : {}),
  });

  const approvalMode = input.options.approvalMode ?? 'interactive';
  const defaultMaxTurns = approvalMode === 'autonomous'
    ? DEFAULT_AUTONOMOUS_MAX_TURNS
    : DEFAULT_INTERACTIVE_MAX_TURNS;
  const maxTurns = Math.max(1, input.options.maxTurns ?? defaultMaxTurns);

  const args: string[] = [
    '--print',
    '--output-format', 'stream-json',
    '--input-format', 'stream-json',
    '--verbose',
    '--include-partial-messages',
    '--permission-prompt-tool', 'stdio',
    '--max-turns', String(maxTurns),
    '--settings', CLAUDE_DISABLE_ATTRIBUTION_SETTINGS_JSON,
  ];

  const permissionMode = mapPermissionModeToClaudeCli(input.options.permissionMode);
  if (permissionMode !== undefined) {
    args.push('--permission-mode', permissionMode);
  }

  const mcpServerNames = input.options.mcpServers ? Object.keys(input.options.mcpServers) : undefined;
  const append = buildConciseHarnessAppendPrompt({
    cwd: input.options.cwd,
    ...(mcpServerNames !== undefined ? { mcpServerNames } : {}),
    ...(input.options.systemPromptAppend !== undefined ? { extraAppend: input.options.systemPromptAppend } : {}),
  });
  if (append) {
    args.push('--append-system-prompt', append);
  }

  const mcpConfigJson = formatClaudeMcpConfigJson(input.options.mcpServers);
  const allowStrictMcp = !hasManagedClaudeMcpConfig();
  if (mcpConfigJson) {
    args.push('--mcp-config', mcpConfigJson);
    if (allowStrictMcp) {
      args.push('--strict-mcp-config');
    }
  } else if (approvalMode === 'autonomous' && allowStrictMcp) {
    args.push('--strict-mcp-config');
  }

  const normalizedModel = normalizeClaudeModelArg(input.options.model);
  if (normalizedModel) {
    args.push('--model', normalizedModel);
  }

  const normalizedEffort = normalizeClaudeEffortArg(input.options.effort);
  if (normalizedEffort) {
    args.push('--effort', normalizedEffort);
  }

  const trimmedResume = (input.resume ?? input.options.resumeSessionId)?.trim();
  if (trimmedResume && !trimmedResume.startsWith('-')) {
    args.push('--resume', trimmedResume);
  }

  return {
    command: input.harness.binaryPath,
    args,
    cwd: input.options.cwd,
    env,
  };
}

function classifyClaudeToolKind(toolName: string): HostedHarnessApprovalKind {
  const lower = toolName.trim().toLowerCase();
  if (
    lower === 'bash'
    || lower === 'shell'
    || lower === 'exec'
    || lower === 'powershell'
    || lower === 'pwsh'
    || lower === 'terminal'
    || lower.includes('command')
  ) {
    return 'command';
  }
  if (lower === 'edit' || lower === 'write' || lower === 'multiedit' || lower === 'notebookedit') {
    return 'file-change';
  }
  return 'tool';
}

function summarizeClaudeToolRequest(toolName: string, input: Readonly<Record<string, unknown>>): string {
  const command = formatHarnessCommandValue(input['command'])
    ?? formatHarnessCommandValue(input['cmd'])
    ?? formatHarnessCommandValue(input['argv']);
  if (command !== undefined) {
    return `${toolName}: ${command.trim().slice(0, 160)}`;
  }
  const filePath = input['file_path'] ?? input['path'];
  if (typeof filePath === 'string' && filePath.trim()) {
    return `${toolName}: ${filePath.trim()}`;
  }
  return `Tool request: ${toolName}`;
}

function extractStreamTextDelta(message: SDKPartialAssistantMessage): string | null {
  const event = asRecord(message.event);
  if (!event || event['type'] !== 'content_block_delta') return null;
  const delta = asRecord(event['delta']);
  if (!delta) return null;
  if (delta['type'] === 'text_delta' && typeof delta['text'] === 'string') {
    return delta['text'];
  }
  return null;
}

function extractAssistantText(message: SDKAssistantMessage): string | null {
  const content = (message.message as { readonly content?: unknown } | undefined)?.content;
  if (!Array.isArray(content)) return null;
  let out = '';
  for (const block of content) {
    const rec = asRecord(block);
    if (!rec) continue;
    if (rec['type'] === 'text' && typeof rec['text'] === 'string') {
      out += rec['text'];
    }
  }
  return out || null;
}

/** Bounded async queue feeding `SDKUserMessage` turns & mid-turn steers into one persistent SDK `query()`. */
class AsyncMessageQueue<T> implements AsyncIterable<T> {
  private readonly items: T[] = [];
  private readonly waiters: Array<(result: IteratorResult<T>) => void> = [];
  private closed = false;

  push(item: T): boolean {
    if (this.closed) return false;
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter({ value: item, done: false });
      return true;
    }
    this.items.push(item);
    return true;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    while (this.waiters.length > 0) {
      const waiter = this.waiters.shift();
      waiter?.({ value: undefined as unknown as T, done: true });
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: (): Promise<IteratorResult<T>> => {
        if (this.items.length > 0) {
          return Promise.resolve({ value: this.items.shift()!, done: false });
        }
        if (this.closed) {
          return Promise.resolve({ value: undefined as unknown as T, done: true });
        }
        return new Promise<IteratorResult<T>>((resolve) => {
          this.waiters.push(resolve);
        });
      },
    };
  }
}

interface ActiveTurnState {
  readonly turnId: string;
  streamedText: string;
  streamedTruncated: boolean;
  finalText: string;
  rateLimitEmitted: boolean;
  lastStopReason: string | undefined;
  lastAssistantError: string | undefined;
  readonly openToolCalls: Map<string, string>;
  readonly abortController: AbortController;
  resolve: (result: HostedHarnessTurnResult) => void;
  reject: (error: Error) => void;
}

export class ClaudeHarnessSession implements HostedHarnessSession {
  readonly id: string;
  readonly harnessId = 'claude-code' as const;
  readonly transport = 'claude-agent-sdk' as const;

  private state: HostedHarnessSessionState = 'starting';
  private readonly startedAt: number;
  private completedAt: number | undefined;
  private progress: string | undefined;
  private progressAt: number | undefined;
  private turnCount = 0;
  private threadId: string | undefined;
  private activeModel: string | undefined;
  private readonly pendingApprovals = new Map<string, HostedHarnessApprovalRequest>();
  private approvalSeq = 0;
  private error: { readonly stage: HostedHarnessErrorStage; readonly message: string } | undefined;

  private inputQueue: AsyncMessageQueue<SDKUserMessage> | null = null;
  private activeQuery: ClaudeSdkQuery | null = null;
  private pumpPromise: Promise<void> | null = null;
  private stderrTail = '';
  private activeTurn: ActiveTurnState | null = null;
  private readonly lifetime = new AbortController();
  private readonly listeners = new Set<(event: HostedHarnessEvent) => void>();
  private readonly now: () => number;
  private readonly maxTurns: number;
  private readonly profileId: string;
  private readonly approvalHandler: HostedHarnessApprovalHandler;

  constructor(
    private readonly harness: DiscoveredHostedHarness,
    private readonly options: HostedHarnessStartOptions,
    private readonly deps: ClaudeAdapterDeps = {},
  ) {
    this.id = `harness-claude-${randomUUID().slice(0, 10)}`;
    this.now = deps.now ?? Date.now;
    this.startedAt = this.now();
    this.profileId = options.profileId?.trim() || 'default';
    this.activeModel = normalizeClaudeModelArg(options.model);
    const approvalMode = options.approvalMode ?? 'interactive';
    this.maxTurns = Math.max(
      1,
      options.maxTurns ?? (approvalMode === 'autonomous' ? DEFAULT_AUTONOMOUS_MAX_TURNS : DEFAULT_INTERACTIVE_MAX_TURNS),
    );
    this.approvalHandler = options.approvalHandler ?? (async () => ({
      approved: false,
      reason: 'No approval handler configured for Claude Code harness session.',
    }));
    if (options.onEvent) {
      this.listeners.add(options.onEvent);
    }
  }

  async initialize(): Promise<void> {
    if (this.activeQuery) return;
    assertProviderCompatibleWithHarness('claude-code', undefined, this.options.model);
    const env = sanitizeClaudeHostEnvironment(this.deps.baseEnv ?? process.env, {
      ...(this.options.claudeConfigDir !== undefined ? { claudeConfigDir: this.options.claudeConfigDir } : {}),
      ...(this.options.env !== undefined ? { extraEnv: this.options.env } : {}),
    });

    const approvalMode = this.options.approvalMode ?? 'interactive';
    const mcpServerNames = this.options.mcpServers ? Object.keys(this.options.mcpServers) : undefined;
    const append = buildConciseHarnessAppendPrompt({
      cwd: this.options.cwd,
      ...(mcpServerNames !== undefined ? { mcpServerNames } : {}),
      ...(this.options.systemPromptAppend !== undefined ? { extraAppend: this.options.systemPromptAppend } : {}),
    });
    const mcpServers = formatClaudeSdkMcpServers(this.options.mcpServers);
    const normalizedModel = normalizeClaudeModelArg(this.options.model);
    const normalizedEffort = normalizeClaudeEffortArg(this.options.effort);
    const permissionMode = mapPermissionModeToClaudeCli(this.options.permissionMode);
    const trimmedResume = this.options.resumeSessionId?.trim();

    const canUseTool: CanUseTool = async (toolName, toolInput, sdkOpts): Promise<PermissionResult> => {
      return await this.handleCanUseTool(toolName, toolInput, {
        toolUseID: sdkOpts.toolUseID,
        signal: sdkOpts.signal,
        ...(sdkOpts.decisionReason !== undefined ? { decisionReason: sdkOpts.decisionReason } : {}),
      });
    };

    const spawnClaudeCodeProcess = createClaudeContainedSpawnBridge({
      cwd: this.options.cwd,
      onStderr: (chunk) => {
        this.stderrTail = (this.stderrTail + chunk).slice(-STDERR_TAIL_CHARS);
      },
      ...(this.deps.spawn !== undefined ? { spawnImpl: this.deps.spawn } : {}),
    });

    const sdkOptions: ClaudeSdkOptions = {
      pathToClaudeCodeExecutable: this.harness.binaryPath,
      spawnClaudeCodeProcess,
      abortController: this.lifetime,
      cwd: this.options.cwd,
      env,
      includePartialMessages: true,
      maxTurns: this.maxTurns,
      permissionMode: permissionMode ?? 'default',
      canUseTool,
      systemPrompt: append
        ? { type: 'preset', preset: 'claude_code', append }
        : { type: 'preset', preset: 'claude_code' },
      settings: CLAUDE_DISABLE_ATTRIBUTION_SETTINGS,
      ...(mcpServers !== undefined
        ? (hasManagedClaudeMcpConfig() ? { mcpServers } : { mcpServers, strictMcpConfig: true })
        : approvalMode === 'autonomous'
          ? (hasManagedClaudeMcpConfig() ? { mcpServers: {} } : { mcpServers: {}, strictMcpConfig: true })
          : {}),
      ...(normalizedModel !== undefined ? { model: normalizedModel } : {}),
      ...(normalizedEffort !== undefined ? { effort: normalizedEffort } : {}),
      ...(trimmedResume && !trimmedResume.startsWith('-') ? { resume: trimmedResume } : {}),
    };

    try {
      const queue = new AsyncMessageQueue<SDKUserMessage>();
      this.inputQueue = queue;
      const factory: ClaudeSdkQueryFactory = this.deps.queryFactory ?? ((params) => claudeSdkQuery(params));
      const sdkQuery = factory({ prompt: queue, options: sdkOptions });
      this.activeQuery = sdkQuery;

      // Start consuming SDK frames immediately so control & init events flow without deadlock.
      this.pumpPromise = this.runMessagePump(sdkQuery);

      // Best-effort await SDK initializationResult with a bounded timeout so hung binaries never wedge Fleet slots.
      if (typeof sdkQuery.initializationResult === 'function') {
        const initTimeoutMs = this.deps.initTimeoutMs ?? 30_000;
        let initTimer: ReturnType<typeof setTimeout> | null = null;
        try {
          await Promise.race([
            sdkQuery.initializationResult(),
            new Promise<never>((_, reject) => {
              initTimer = setTimeout(() => {
                reject(new Error(`Claude Code initialization timed out after ${initTimeoutMs}ms`));
              }, initTimeoutMs);
              (initTimer as unknown as { unref?: () => void }).unref?.();
            }),
          ]);
        } finally {
          if (initTimer) clearTimeout(initTimer);
        }
      }

      if (this.state === 'starting') {
        this.state = 'idle';
        this.emit({
          type: 'session.started',
          sessionId: this.id,
          harnessId: this.harnessId,
          at: this.now(),
          ...(this.threadId !== undefined ? { threadId: this.threadId } : {}),
        });
      }
    } catch (error) {
      const detail = this.stderrTail.trim()
        ? `${summarizeError(error)} (${this.stderrTail.trim()})`
        : summarizeError(error);
      this.failSession('initialize', detail);
      throw new Error(detail);
    }
  }

  /** Switch the active model on a live Claude Code session (T3 in-session model switch). */
  async setModel(model: string | undefined): Promise<void> {
    if (this.state === 'stopped' || this.state === 'failed') {
      throw new Error(`Claude Code harness session is ${this.state}.`);
    }
    if (!this.activeQuery || typeof this.activeQuery.setModel !== 'function') return;
    if (model !== undefined) {
      assertProviderCompatibleWithHarness('claude-code', undefined, model);
    }
    const normalized = normalizeClaudeModelArg(model);
    await this.activeQuery.setModel(normalized);
    this.activeModel = normalized;
  }

  snapshot(): HostedHarnessSessionSnapshot {
    const pendingApproval = this.pendingApprovals.values().next().value;
    const title = this.options.title ?? `${this.harness.title}: ${this.options.cwd}`;
    const reportedModel = this.activeModel ?? this.options.model;
    return {
      id: this.id,
      harnessId: this.harnessId,
      transport: this.transport,
      title,
      binaryPath: this.harness.binaryPath,
      cwd: this.options.cwd,
      state: this.state,
      approvalMode: this.options.approvalMode ?? 'interactive',
      startedAt: this.startedAt,
      ...(this.completedAt !== undefined ? { completedAt: this.completedAt } : {}),
      ...(this.progress !== undefined ? { progress: this.progress } : {}),
      ...(this.progressAt !== undefined ? { progressAt: this.progressAt } : {}),
      turnCount: this.turnCount,
      maxTurns: this.maxTurns,
      ...(reportedModel !== undefined ? { model: reportedModel } : {}),
      ...(this.threadId !== undefined ? { threadId: this.threadId } : {}),
      ...(pendingApproval !== undefined ? { pendingApproval } : {}),
      ...(this.error !== undefined ? { error: this.error } : {}),
    };
  }

  subscribe(listener: (event: HostedHarnessEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(event: HostedHarnessEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Isolate subscriber errors.
      }
    }
  }

  private async runMessagePump(sdkQuery: ClaudeSdkQuery): Promise<void> {
    try {
      for await (const message of sdkQuery) {
        if (this.activeQuery !== sdkQuery) break;
        this.handleSdkMessage(message);
      }
      if (this.activeQuery === sdkQuery && !this.lifetime.signal.aborted && this.state !== 'stopped') {
        const stderr = this.stderrTail.trim();
        const detail = this.activeTurn
          ? (stderr
              ? `Claude Code stream ended before completing the turn: ${stderr}`
              : 'Claude Code stream ended before completing the turn.')
          : (stderr
              ? `Claude Code process exited unexpectedly while idle: ${stderr}`
              : 'Claude Code process exited unexpectedly while idle.');
        this.failSession(this.activeTurn ? 'turn' : 'session', detail);
      }
    } catch (error) {
      if (this.activeQuery !== sdkQuery || this.lifetime.signal.aborted || this.state === 'stopped') {
        return;
      }
      const stderr = this.stderrTail.trim();
      const baseMsg = summarizeError(error);
      const detail = stderr && !baseMsg.includes(stderr) ? `${baseMsg}: ${stderr}` : baseMsg;
      this.failSession('turn', detail);
    }
  }

  private handleSdkMessage(message: SDKMessage): void {
    const rawSessionId = (message as { readonly session_id?: unknown }).session_id;
    if (typeof rawSessionId === 'string' && rawSessionId.trim()) {
      this.threadId = rawSessionId.trim();
    }

    if (message.type === 'rate_limit_event') {
      this.handleRateLimitEvent(message);
      return;
    }

    const turn = this.activeTurn;
    if (!turn) return;

    if (message.type === 'stream_event') {
      const event = asRecord(message.event);
      if (event?.['type'] === 'content_block_start') {
        const block = asRecord(event['content_block']);
        if (block && block['type'] === 'tool_use') {
          const toolName = asString(block['name']) ?? 'tool';
          const toolCallId = asString(block['id']);
          const inputObj = asRecord(block['input']);
          const summary = inputObj ? summarizeClaudeToolRequest(toolName, inputObj) : toolName;
          if (toolCallId) {
            turn.openToolCalls.set(toolCallId, toolName);
          }
          this.emit({
            type: 'tool.started',
            sessionId: this.id,
            harnessId: this.harnessId,
            at: this.now(),
            toolName,
            ...(toolCallId !== undefined ? { toolCallId } : {}),
            summary,
          });
          return;
        }
      }
      const delta = extractStreamTextDelta(message);
      if (delta) {
        if (!turn.streamedTruncated) {
          const room = OUTPUT_CAP_CHARS - turn.streamedText.length;
          if (room <= 0) {
            turn.streamedTruncated = true;
          } else if (delta.length <= room) {
            turn.streamedText += delta;
          } else {
            turn.streamedText += delta.slice(0, room);
            turn.streamedTruncated = true;
          }
        }
        this.progress = ((this.progress ?? '') + delta).slice(-PROGRESS_TAIL_CHARS);
        this.progressAt = this.now();
        this.emit({
          type: 'text.delta',
          sessionId: this.id,
          harnessId: this.harnessId,
          at: this.now(),
          text: delta,
        });
      }
      return;
    }

    if (message.type === 'user') {
      const msgObj = asRecord(message.message);
      const content = msgObj?.['content'];
      if (Array.isArray(content)) {
        for (const rawBlock of content) {
          const block = asRecord(rawBlock);
          if (!block || block['type'] !== 'tool_result') continue;
          const toolCallId = asString(block['tool_use_id']);
          const toolName = (toolCallId ? turn.openToolCalls.get(toolCallId) : undefined) ?? 'tool';
          if (toolCallId) turn.openToolCalls.delete(toolCallId);
          const isErr = block['is_error'] === true;
          this.emit({
            type: 'tool.completed',
            sessionId: this.id,
            harnessId: this.harnessId,
            at: this.now(),
            toolName,
            ...(toolCallId !== undefined ? { toolCallId } : {}),
            ok: !isErr,
          });
        }
      }
      return;
    }

    if (message.type === 'assistant') {
      const msgRec = asRecord(message.message);
      const assistantStopReason = asString(msgRec?.['stop_reason']);
      if (assistantStopReason) {
        turn.lastStopReason = assistantStopReason;
      }
      // Reset on every assistant step so an earlier transient error never leaks onto later steps.
      turn.lastAssistantError = asString(message.error) ?? asString(msgRec?.['error']);
      const content = msgRec?.['content'];
      if (Array.isArray(content)) {
        for (const rawBlock of content) {
          const block = asRecord(rawBlock);
          if (!block || block['type'] !== 'tool_use') continue;
          const toolName = asString(block['name']) ?? 'tool';
          const toolCallId = asString(block['id']);
          if (toolCallId && !turn.openToolCalls.has(toolCallId)) {
            const inputObj = asRecord(block['input']);
            const summary = inputObj ? summarizeClaudeToolRequest(toolName, inputObj) : toolName;
            turn.openToolCalls.set(toolCallId, toolName);
            this.emit({
              type: 'tool.started',
              sessionId: this.id,
              harnessId: this.harnessId,
              at: this.now(),
              toolName,
              toolCallId,
              summary,
            });
          }
        }
      }
      const assistantText = extractAssistantText(message);
      if (assistantText && !turn.streamedText) {
        turn.finalText = capTurnOutput(assistantText);
        this.progress = assistantText.slice(-PROGRESS_TAIL_CHARS);
        this.progressAt = this.now();
      }
      return;
    }

    if (message.type === 'result') {
      this.handleResultMessage(message, turn);
    }
  }

  private handleRateLimitEvent(message: SDKRateLimitEvent): void {
    const info = message.rate_limit_info;
    const normalizedLimits = normalizeClaudeStreamedRateLimit(info, this.profileId, new Date(this.now()).toISOString());
    if (normalizedLimits) {
      try {
        this.options.onUsageLimitsUpdate?.(normalizedLimits);
      } catch {
        // Isolate callback errors.
      }
    }
    if (info.status === 'rejected' && !this.activeTurn?.rateLimitEmitted) {
      const rawResetsAt = info.resetsAt;
      const resetsAtMs = typeof rawResetsAt === 'number' && Number.isFinite(rawResetsAt) && rawResetsAt > 0
        ? (rawResetsAt >= 1e12 ? rawResetsAt : rawResetsAt * 1000)
        : undefined;
      const retryAfterMs = resetsAtMs !== undefined
        ? Math.max(0, Math.round(resetsAtMs - this.now()))
        : undefined;
      const detail = info.rateLimitType
        ? `Claude Code subscription rate limit (${info.rateLimitType}: rejected)`
        : 'Claude Code subscription rate limit (rejected)';
      if (this.activeTurn) {
        this.activeTurn.rateLimitEmitted = true;
      }
      this.emit({
        type: 'rate.limited',
        sessionId: this.id,
        harnessId: this.harnessId,
        at: this.now(),
        message: detail,
        ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      });
    }
  }

  private handleResultMessage(message: SDKResultMessage, turn: ActiveTurnState): void {
    const usage = asRecord(message.usage);
    if (usage || message.total_cost_usd !== undefined) {
      const inputTokens = typeof usage?.['input_tokens'] === 'number' ? usage['input_tokens'] : undefined;
      const outputTokens = typeof usage?.['output_tokens'] === 'number' ? usage['output_tokens'] : undefined;
      const cacheReadTokens = typeof usage?.['cache_read_input_tokens'] === 'number' ? usage['cache_read_input_tokens'] : undefined;
      this.emit({
        type: 'usage.updated',
        sessionId: this.id,
        harnessId: this.harnessId,
        at: this.now(),
        ...(inputTokens !== undefined ? { inputTokens } : {}),
        ...(outputTokens !== undefined ? { outputTokens } : {}),
        ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
        ...(message.total_cost_usd !== undefined ? { costUsd: message.total_cost_usd } : {}),
      });
    }

    for (const [toolCallId, toolName] of turn.openToolCalls) {
      this.emit({
        type: 'tool.completed',
        sessionId: this.id,
        harnessId: this.harnessId,
        at: this.now(),
        toolName,
        toolCallId,
        ok: message.is_error !== true,
      });
    }
    turn.openToolCalls.clear();

    const rawResultRec = message as unknown as Record<string, unknown>;
    const apiErrorStatus = typeof rawResultRec['api_error_status'] === 'number' ? rawResultRec['api_error_status'] : undefined;
    const rawErrorCode = asString(rawResultRec['error']);
    const isTypedRateLimit = apiErrorStatus === 429
      || rawErrorCode === 'rate_limit'
      || turn.lastAssistantError === 'rate_limit';

    if (message.is_error === true || isTypedRateLimit) {
      const errorsArr = Array.isArray(rawResultRec['errors'])
        ? rawResultRec['errors'].filter((e): e is string => typeof e === 'string' && e.length > 0)
        : [];
      const resultText = typeof rawResultRec['result'] === 'string' ? rawResultRec['result'] : '';
      const errorMessage = errorsArr.length > 0
        ? errorsArr.join('; ')
        : (resultText.trim().length > 0
            ? resultText
            : (isTypedRateLimit ? 'Claude Code subscription rate limit reached.' : 'Claude Code turn failed.'));
      if ((isTypedRateLimit || isRateLimitOrQuotaError(errorMessage)) && !turn.rateLimitEmitted) {
        turn.rateLimitEmitted = true;
        this.emit({
          type: 'rate.limited',
          sessionId: this.id,
          harnessId: this.harnessId,
          at: this.now(),
          message: errorMessage,
        });
      }
      turn.abortController.abort();
      this.activeTurn = null;
      this.pendingApprovals.clear();
      if (this.state !== 'stopped') {
        this.state = 'idle';
        this.error = { stage: 'turn', message: errorMessage };
        this.emit({
          type: 'session.error',
          sessionId: this.id,
          harnessId: this.harnessId,
          at: this.now(),
          stage: 'turn',
          message: errorMessage,
        });
      }
      turn.reject(new Error(errorMessage));
      return;
    }

    const successResultText = typeof rawResultRec['result'] === 'string' ? rawResultRec['result'] : '';
    if (successResultText.length > 0) {
      turn.finalText = capTurnOutput(successResultText);
    }
    const output = turn.streamedText
      ? (turn.streamedTruncated
          ? `${turn.streamedText}\n[output truncated at ${OUTPUT_CAP_CHARS} characters]`
          : turn.streamedText)
      : turn.finalText;
    const reportedStopReason = asString(message.stop_reason) ?? turn.lastStopReason;
    const terminalReason = asString(rawResultRec['terminal_reason']);
    const stopReason = reportedStopReason === 'refusal'
      ? 'refusal'
      : (terminalReason ?? message.subtype ?? 'end_turn');

    turn.abortController.abort();
    this.activeTurn = null;
    this.pendingApprovals.clear();
    if (this.state !== 'stopped') {
      this.state = 'idle';
    }
    this.emit({
      type: 'turn.completed',
      sessionId: this.id,
      harnessId: this.harnessId,
      at: this.now(),
      turnId: turn.turnId,
      output,
      stopReason,
    });
    turn.resolve({ output, turnId: turn.turnId, stopReason });
  }

  private async handleCanUseTool(
    toolName: string,
    rawInput: Record<string, unknown>,
    opts: {
      readonly toolUseID: string;
      readonly signal: AbortSignal;
      readonly decisionReason?: string | undefined;
    },
  ): Promise<PermissionResult> {
    if (this.lifetime.signal.aborted || this.state === 'stopped' || this.state === 'failed') {
      return { behavior: 'deny', message: 'Claude Code session is no longer active.' };
    }
    const activeTurn = this.activeTurn;
    if (!activeTurn) {
      return { behavior: 'deny', message: 'Tool call refused: no active turn.' };
    }

    const requestId = opts.toolUseID || `claude-tool-${++this.approvalSeq}`;
    const request: HostedHarnessApprovalRequest = {
      requestId,
      sessionId: this.id,
      harnessId: this.harnessId,
      kind: classifyClaudeToolKind(toolName),
      toolName,
      summary: summarizeClaudeToolRequest(toolName, rawInput),
      input: rawInput,
      cwd: this.options.cwd,
      ...(opts.decisionReason !== undefined ? { reason: opts.decisionReason } : {}),
    };

    const approvalKey = `${requestId}:${++this.approvalSeq}`;
    this.pendingApprovals.set(approvalKey, request);
    if (this.state === 'running') {
      this.state = 'awaiting-approval';
    }
    this.emit({
      type: 'approval.requested',
      sessionId: this.id,
      harnessId: this.harnessId,
      at: this.now(),
      request,
    });

    const combinedSignal = AbortSignal.any([
      this.lifetime.signal,
      activeTurn.abortController.signal,
      opts.signal,
    ]);

    let decision: HostedHarnessApprovalDecision;
    try {
      decision = await this.approvalHandler(request, combinedSignal);
    } catch (error) {
      decision = { approved: false, reason: summarizeError(error) };
    } finally {
      this.pendingApprovals.delete(approvalKey);
      if (this.pendingApprovals.size === 0 && this.state === 'awaiting-approval') {
        this.state = 'running';
      }
    }

    if (combinedSignal.aborted || this.activeTurn !== activeTurn) {
      decision = { approved: false, reason: 'Turn was interrupted or ended before approval completed.' };
    }

    this.emit({
      type: 'approval.resolved',
      sessionId: this.id,
      harnessId: this.harnessId,
      at: this.now(),
      requestId,
      decision,
    });

    if (decision.approved) {
      return {
        behavior: 'allow',
        updatedInput: decision.updatedInput ? { ...decision.updatedInput } : rawInput,
        toolUseID: opts.toolUseID,
      };
    }
    return {
      behavior: 'deny',
      message: decision.reason ?? 'Tool call was denied by GoodVibes approval policy.',
      toolUseID: opts.toolUseID,
    };
  }

  private failSession(stage: HostedHarnessErrorStage, message: string): void {
    const turn = this.activeTurn;
    this.activeTurn = null;
    this.pendingApprovals.clear();
    turn?.abortController.abort();
    this.lifetime.abort();
    this.inputQueue?.close();
    const queryToClose = this.activeQuery;
    this.activeQuery = null;
    if (queryToClose) {
      try { queryToClose.close(); } catch { /* ignore teardown errors */ }
    }
    if (turn && isRateLimitOrQuotaError(message) && !turn.rateLimitEmitted) {
      turn.rateLimitEmitted = true;
      this.emit({
        type: 'rate.limited',
        sessionId: this.id,
        harnessId: this.harnessId,
        at: this.now(),
        message,
      });
    }
    if (this.state !== 'stopped' && this.state !== 'failed') {
      this.state = 'failed';
      this.completedAt = this.now();
      this.error = { stage, message };
      this.emit({
        type: 'session.error',
        sessionId: this.id,
        harnessId: this.harnessId,
        at: this.now(),
        stage,
        message,
      });
    }
    turn?.reject(new Error(message));
  }

  async prompt(text: string): Promise<HostedHarnessTurnResult> {
    if (!this.activeQuery || !this.inputQueue) {
      throw new Error('Claude Code harness session is not initialized.');
    }
    if (this.state === 'stopped' || this.state === 'failed') {
      throw new Error(`Claude Code harness session is ${this.state}.`);
    }
    if (this.activeTurn) {
      throw new Error('Claude Code harness session already has an active turn.');
    }
    if (this.turnCount >= this.maxTurns) {
      throw new Error(`Claude Code harness session reached its maxTurns cap (${this.maxTurns}).`);
    }

    this.turnCount += 1;
    const turnId = `claude-turn-${this.turnCount}`;
    const abortController = new AbortController();
    this.state = 'running';
    this.emit({
      type: 'turn.started',
      sessionId: this.id,
      harnessId: this.harnessId,
      at: this.now(),
      turnId,
      prompt: text,
    });

    return await new Promise<HostedHarnessTurnResult>((resolve, reject) => {
      const turn: ActiveTurnState = {
        turnId,
        streamedText: '',
        streamedTruncated: false,
        finalText: '',
        rateLimitEmitted: false,
        lastStopReason: undefined,
        lastAssistantError: undefined,
        openToolCalls: new Map<string, string>(),
        abortController,
        resolve,
        reject,
      };
      this.activeTurn = turn;
      const pushed = this.inputQueue?.push({
        type: 'user',
        session_id: this.threadId ?? '',
        parent_tool_use_id: null,
        message: { role: 'user', content: text },
      });
      if (!pushed) {
        this.turnCount = Math.max(0, this.turnCount - 1);
        const msg = 'Claude Code input stream is closed.';
        this.failSession('turn', msg);
        reject(new Error(msg));
      }
    });
  }

  /**
   * Native mid-turn steering (T3/Claude SDK streaming input) when a turn is
   * running, or starts a fresh turn when idle.
   */
  steer(text: string): { readonly queued: true } | { readonly queued: false; readonly reason: string } {
    if (this.state === 'starting' || this.state === 'stopped' || this.state === 'failed') {
      return { queued: false, reason: `Claude Code harness session is ${this.state}.` };
    }
    if (this.activeTurn) {
      const pushed = this.inputQueue?.push({
        type: 'user',
        session_id: this.threadId ?? '',
        parent_tool_use_id: null,
        priority: 'next',
        message: { role: 'user', content: text },
      });
      return pushed
        ? { queued: true }
        : { queued: false, reason: 'Claude Code input stream is closed.' };
    }
    if (this.turnCount >= this.maxTurns) {
      return { queued: false, reason: `Claude Code harness session reached its maxTurns cap (${this.maxTurns}).` };
    }
    void this.prompt(text).catch(() => {
      // Failure recorded and emitted by prompt().
    });
    return { queued: true };
  }

  async interrupt(): Promise<boolean> {
    if (!this.activeTurn || !this.activeQuery) return false;
    this.activeTurn.abortController.abort();
    try {
      await this.activeQuery.interrupt();
      return true;
    } catch {
      return false;
    }
  }

  async stop(): Promise<void> {
    if (this.state === 'stopped') return;
    this.state = 'stopped';
    this.completedAt = this.now();
    this.pendingApprovals.clear();
    const turn = this.activeTurn;
    this.activeTurn = null;
    turn?.abortController.abort();
    this.inputQueue?.close();
    this.lifetime.abort();
    const q = this.activeQuery;
    this.activeQuery = null;
    const pump = this.pumpPromise;
    this.pumpPromise = null;
    if (q) {
      try {
        q.close();
      } catch {
        // Ignore close errors during shutdown.
      }
    }
    if (pump) {
      await pump.catch(() => {});
    }
    turn?.reject(new Error('Claude Code harness session stopped.'));
    this.emit({
      type: 'session.stopped',
      sessionId: this.id,
      harnessId: this.harnessId,
      at: this.now(),
      reason: 'stopped',
    });
  }
}
