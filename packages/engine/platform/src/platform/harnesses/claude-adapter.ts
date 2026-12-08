/**
 * Official Claude Code hosted harness adapter via `@anthropic-ai/claude-agent-sdk`.
 *
 * Anti-ban guardrails enforced unconditionally:
 * - Lazy dynamic import of `@anthropic-ai/claude-agent-sdk` (optional package);
 *   when absent, returns a structured setup error naming
 *   `npm install @anthropic-ai/claude-agent-sdk` and NEVER falls back to an
 *   `ANTHROPIC_BASE_URL` proxy.
 * - NEVER reads or extracts `~/.claude/.credentials.json` or Keychain tokens;
 *   the user's own `claude` binary and login state own authentication.
 * - Preserves `systemPrompt: { type: 'preset', preset: 'claude_code', append }`
 *   with a concise workspace + MCP context append only.
 * - Sanitizes process environment via `sanitizeClaudeHostEnvironment()` so
 *   nested `CLAUDECODE` / session / `ELECTRON_RUN_AS_NODE` / `ANTHROPIC_BASE_URL`
 *   variables are stripped, `HOME` is untouched, `CLAUDE_CONFIG_DIR` is preserved,
 *   and `CLAUDE_CODE_ENTRYPOINT` is honestly set to `'goodvibes'`.
 * - Bridges `canUseTool` to GoodVibes's unified `HostedHarnessApprovalHandler`.
 * - Respects vendor 429/quota errors with zero aggressive retry loops and
 *   enforces bounded `maxTurns`.
 */
import { randomUUID } from 'node:crypto';
import { summarizeError } from '../utils/error-display.js';
import { loadOptionalDependency } from '../utils/optional-dependency.js';
import { formatHarnessCommandValue } from './approval-router.js';
import {
  buildConciseHarnessAppendPrompt,
  isRateLimitOrQuotaError,
  sanitizeClaudeHostEnvironment,
} from './env.js';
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

export const CLAUDE_AGENT_SDK_PACKAGE = '@anthropic-ai/claude-agent-sdk';
export const CLAUDE_SDK_INSTALL_HINT = `Install Anthropic's official Agent SDK with \`npm install ${CLAUDE_AGENT_SDK_PACKAGE}\` to host Claude Code safely.`;

export type ClaudeSdkPermissionMode = 'default' | 'acceptEdits' | 'plan' | 'bypassPermissions';

export type ClaudeSdkPermissionResult =
  | { readonly behavior: 'allow'; readonly updatedInput: Record<string, unknown> }
  | { readonly behavior: 'deny'; readonly message: string; readonly interrupt?: boolean | undefined };

export interface ClaudeSdkCanUseToolContext {
  readonly signal: AbortSignal;
  readonly toolUseID?: string | undefined;
  readonly decisionReason?: string | undefined;
}

export type ClaudeSdkCanUseTool = (
  toolName: string,
  input: Record<string, unknown>,
  options: ClaudeSdkCanUseToolContext,
) => Promise<ClaudeSdkPermissionResult>;

export interface ClaudeSdkSystemPromptPreset {
  readonly type: 'preset';
  readonly preset: 'claude_code';
  readonly append?: string | undefined;
}

export interface ClaudeSdkQueryOptions {
  readonly pathToClaudeCodeExecutable: string;
  readonly cwd: string;
  readonly env: Record<string, string>;
  readonly systemPrompt: ClaudeSdkSystemPromptPreset;
  readonly permissionMode: ClaudeSdkPermissionMode;
  readonly canUseTool?: ClaudeSdkCanUseTool | undefined;
  readonly mcpServers?: Readonly<Record<string, HostedHarnessMcpServerSpec>> | undefined;
  readonly includePartialMessages: true;
  readonly maxTurns: number;
  readonly model?: string | undefined;
  readonly resume?: string | undefined;
  readonly abortController?: AbortController | undefined;
}

export interface ClaudeSdkMessage {
  readonly type: string;
  readonly subtype?: string | undefined;
  readonly session_id?: string | undefined;
  readonly event?: Readonly<Record<string, unknown>> | undefined;
  readonly message?: Readonly<Record<string, unknown>> | undefined;
  readonly result?: string | undefined;
  readonly is_error?: boolean | undefined;
  readonly total_cost_usd?: number | undefined;
  readonly usage?: Readonly<Record<string, unknown>> | undefined;
  readonly errors?: readonly string[] | undefined;
}

export interface ClaudeSdkQueryHandle extends AsyncIterable<ClaudeSdkMessage> {
  interrupt?: (() => Promise<void>) | undefined;
  close?: (() => void) | undefined;
}

export interface ClaudeAgentSdkModule {
  readonly query: (input: {
    readonly prompt: string;
    readonly options: ClaudeSdkQueryOptions;
  }) => ClaudeSdkQueryHandle;
}

export interface ClaudeAdapterDeps {
  /** Injectable SDK loader for deterministic testing (defaults to lazy dynamic import). */
  readonly loadSdk?: (() => Promise<ClaudeAgentSdkModule>) | undefined;
  readonly baseEnv?: Readonly<Record<string, string | undefined>> | undefined;
  readonly now?: (() => number) | undefined;
}

export class ClaudeSdkUnavailableError extends Error {
  override readonly name = 'ClaudeSdkUnavailableError';
  readonly packageName = CLAUDE_AGENT_SDK_PACKAGE;
  readonly installCommand = `npm install ${CLAUDE_AGENT_SDK_PACKAGE}`;
}

function isClaudeAgentSdkModule(candidate: unknown): candidate is ClaudeAgentSdkModule {
  if (!candidate || typeof candidate !== 'object') return false;
  return typeof (candidate as { query?: unknown }).query === 'function';
}

/**
 * Lazy-load `@anthropic-ai/claude-agent-sdk` via a static module specifier so
 * compiled binaries bundle it out of the box without adding it to the startup
 * graph. Throws `ClaudeSdkUnavailableError` naming
 * `npm install @anthropic-ai/claude-agent-sdk` if the package is unavailable.
 */
export async function loadClaudeAgentSdk(
  importer?: () => Promise<unknown>,
): Promise<ClaudeAgentSdkModule> {
  let loadedModule: unknown;
  if (importer) {
    try {
      loadedModule = await importer();
    } catch (error) {
      const detail = summarizeError(error);
      throw new ClaudeSdkUnavailableError(
        `${CLAUDE_AGENT_SDK_PACKAGE} is not installed (${detail}). ${CLAUDE_SDK_INSTALL_HINT}`,
      );
    }
  } else {
    const loaded = await loadOptionalDependency<unknown>(
      CLAUDE_AGENT_SDK_PACKAGE,
      () => import('@anthropic-ai/claude-agent-sdk'),
    );
    if (!loaded.available) {
      const detail = loaded.reason ? ` (${loaded.reason})` : '';
      throw new ClaudeSdkUnavailableError(
        `${CLAUDE_AGENT_SDK_PACKAGE} is not installed${detail}. ${CLAUDE_SDK_INSTALL_HINT}`,
      );
    }
    loadedModule = loaded.module;
  }
  if (!isClaudeAgentSdkModule(loadedModule)) {
    throw new ClaudeSdkUnavailableError(
      `${CLAUDE_AGENT_SDK_PACKAGE} loaded but did not export a valid query() function. ${CLAUDE_SDK_INSTALL_HINT}`,
    );
  }
  return loadedModule;
}

/** Map GoodVibes's active permission mode onto the Claude Agent SDK permissionMode. */
export function mapPermissionModeToClaudeSdk(
  mode: HostedHarnessPermissionMode | undefined,
): ClaudeSdkPermissionMode {
  switch (mode) {
    case 'plan':
      return 'plan';
    case 'ask-me':
    case 'jev-decides':
    case 'yolo':
    case 'just-vibes':
    default:
      // Keep `default` so every privileged tool invocation passes through our
      // `canUseTool` bridge and respects GoodVibes's live mode + policy denials.
      return 'default';
  }
}

function classifyClaudeToolKind(toolName: string): HostedHarnessApprovalKind {
  const lower = toolName.trim().toLowerCase();
  if (lower === 'bash' || lower === 'shell' || lower === 'exec' || lower.includes('command')) {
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

/**
 * Construct ToS-safe `@anthropic-ai/claude-agent-sdk` `query()` options.
 * Always preserves `{ type: 'preset', preset: 'claude_code' }`, strips
 * forbidden host/proxy env vars, identifies as `CLAUDE_CODE_ENTRYPOINT=goodvibes`,
 * and bounds `maxTurns`.
 */
export function buildClaudeQueryOptions(input: {
  readonly harness: DiscoveredHostedHarness;
  readonly options: HostedHarnessStartOptions;
  readonly baseEnv?: Readonly<Record<string, string | undefined>> | undefined;
  readonly canUseTool?: ClaudeSdkCanUseTool | undefined;
  readonly resume?: string | undefined;
  readonly abortController?: AbortController | undefined;
}): ClaudeSdkQueryOptions {
  const approvalMode = input.options.approvalMode ?? 'interactive';
  const defaultMaxTurns = approvalMode === 'autonomous'
    ? DEFAULT_AUTONOMOUS_MAX_TURNS
    : DEFAULT_INTERACTIVE_MAX_TURNS;
  const maxTurns = Math.max(1, input.options.maxTurns ?? defaultMaxTurns);
  const env = sanitizeClaudeHostEnvironment(input.baseEnv ?? process.env, {
    ...(input.options.claudeConfigDir !== undefined ? { claudeConfigDir: input.options.claudeConfigDir } : {}),
    ...(input.options.env !== undefined ? { extraEnv: input.options.env } : {}),
  });
  const mcpServerNames = input.options.mcpServers ? Object.keys(input.options.mcpServers) : undefined;
  const append = buildConciseHarnessAppendPrompt({
    cwd: input.options.cwd,
    ...(mcpServerNames !== undefined ? { mcpServerNames } : {}),
    ...(input.options.systemPromptAppend !== undefined ? { extraAppend: input.options.systemPromptAppend } : {}),
  });

  return {
    pathToClaudeCodeExecutable: input.harness.binaryPath,
    cwd: input.options.cwd,
    env,
    systemPrompt: {
      type: 'preset',
      preset: 'claude_code',
      ...(append ? { append } : {}),
    },
    permissionMode: mapPermissionModeToClaudeSdk(input.options.permissionMode),
    ...(input.canUseTool !== undefined ? { canUseTool: input.canUseTool } : {}),
    ...(input.options.mcpServers !== undefined ? { mcpServers: input.options.mcpServers } : {}),
    includePartialMessages: true,
    maxTurns,
    ...(input.options.model !== undefined ? { model: input.options.model } : {}),
    ...(input.resume !== undefined ? { resume: input.resume } : {}),
    ...(input.abortController !== undefined ? { abortController: input.abortController } : {}),
  };
}

const PROGRESS_TAIL_CHARS = 400;
const OUTPUT_CAP_CHARS = 64_000;

function capTurnOutput(text: string): string {
  if (text.length <= OUTPUT_CAP_CHARS) return text;
  return `${text.slice(0, OUTPUT_CAP_CHARS)}\n[output truncated at ${OUTPUT_CAP_CHARS} characters]`;
}

function extractStreamTextDelta(message: ClaudeSdkMessage): string | null {
  if (message.type !== 'stream_event' || !message.event) return null;
  const eventType = message.event['type'];
  if (eventType !== 'content_block_delta') return null;
  const delta = message.event['delta'];
  if (!delta || typeof delta !== 'object') return null;
  const record = delta as Record<string, unknown>;
  if (record['type'] === 'text_delta' && typeof record['text'] === 'string') {
    return record['text'];
  }
  return null;
}

function extractAssistantText(message: ClaudeSdkMessage): string | null {
  if (message.type !== 'assistant' || !message.message) return null;
  const content = message.message['content'];
  if (!Array.isArray(content)) return null;
  let out = '';
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    const rec = block as Record<string, unknown>;
    if (rec['type'] === 'text' && typeof rec['text'] === 'string') {
      out += rec['text'];
    }
  }
  return out || null;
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
  private readonly pendingApprovals = new Map<string, HostedHarnessApprovalRequest>();
  private approvalSeq = 0;
  private error: { readonly stage: HostedHarnessErrorStage; readonly message: string } | undefined;
  private sdk: ClaudeAgentSdkModule | null = null;
  private activeQuery: ClaudeSdkQueryHandle | null = null;
  private activeTurnAbort: AbortController | null = null;
  private readonly listeners = new Set<(event: HostedHarnessEvent) => void>();
  private readonly now: () => number;
  private readonly maxTurns: number;
  private readonly approvalHandler: HostedHarnessApprovalHandler;

  constructor(
    private readonly harness: DiscoveredHostedHarness,
    private readonly options: HostedHarnessStartOptions,
    private readonly deps: ClaudeAdapterDeps = {},
  ) {
    this.id = `harness-claude-${randomUUID().slice(0, 10)}`;
    this.now = deps.now ?? Date.now;
    this.startedAt = this.now();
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
    try {
      const loader = this.deps.loadSdk ?? loadClaudeAgentSdk;
      this.sdk = await loader();
      this.state = 'idle';
      this.emit({
        type: 'session.started',
        sessionId: this.id,
        harnessId: this.harnessId,
        at: this.now(),
      });
    } catch (error) {
      const message = summarizeError(error);
      this.state = 'failed';
      this.completedAt = this.now();
      this.error = { stage: 'setup', message };
      this.emit({
        type: 'session.error',
        sessionId: this.id,
        harnessId: this.harnessId,
        at: this.now(),
        stage: 'setup',
        message,
      });
      throw error;
    }
  }

  snapshot(): HostedHarnessSessionSnapshot {
    const pendingApproval = this.pendingApprovals.values().next().value;
    const title = this.options.title ?? `${this.harness.title}: ${this.options.cwd}`;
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
      ...(this.options.model !== undefined ? { model: this.options.model } : {}),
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

  private isStopped(): boolean {
    return this.state === 'stopped';
  }

  private emit(event: HostedHarnessEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Isolate subscriber errors from harness lifecycle.
      }
    }
  }

  private createCanUseTool(): ClaudeSdkCanUseTool {
    return async (
      toolName: string,
      toolInput: Record<string, unknown>,
      callbackOptions: ClaudeSdkCanUseToolContext,
    ): Promise<ClaudeSdkPermissionResult> => {
      const requestId = callbackOptions.toolUseID ?? `claude-perm-${randomUUID().slice(0, 8)}`;
      const request: HostedHarnessApprovalRequest = {
        requestId,
        sessionId: this.id,
        harnessId: this.harnessId,
        kind: classifyClaudeToolKind(toolName),
        toolName,
        summary: summarizeClaudeToolRequest(toolName, toolInput),
        input: toolInput,
        cwd: this.options.cwd,
        ...(callbackOptions.decisionReason !== undefined ? { reason: callbackOptions.decisionReason } : {}),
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

      let decision: HostedHarnessApprovalDecision;
      try {
        decision = await this.approvalHandler(request, callbackOptions.signal);
      } catch (error) {
        decision = { approved: false, reason: summarizeError(error) };
      } finally {
        this.pendingApprovals.delete(approvalKey);
        if (this.pendingApprovals.size === 0 && this.state === 'awaiting-approval') {
          this.state = 'running';
        }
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
          updatedInput: decision.updatedInput ? { ...decision.updatedInput } : toolInput,
        };
      }
      return {
        behavior: 'deny',
        message: decision.reason ?? 'Tool call was denied by GoodVibes approval policy.',
      };
    };
  }

  async prompt(text: string): Promise<HostedHarnessTurnResult> {
    if (!this.sdk) {
      throw new Error('Claude Code harness session is not initialized.');
    }
    if (this.state === 'stopped' || this.state === 'failed') {
      throw new Error(`Claude Code harness session is ${this.state}.`);
    }
    if (this.activeQuery) {
      throw new Error('Claude Code harness session already has an active turn.');
    }
    if (this.turnCount >= this.maxTurns) {
      throw new Error(`Claude Code harness session reached its maxTurns cap (${this.maxTurns}).`);
    }

    this.turnCount += 1;
    const remainingTurns = Math.max(1, this.maxTurns - this.turnCount + 1);
    const turnId = `claude-turn-${this.turnCount}`;
    const abortController = new AbortController();
    this.activeTurnAbort = abortController;
    this.state = 'running';
    this.emit({
      type: 'turn.started',
      sessionId: this.id,
      harnessId: this.harnessId,
      at: this.now(),
      turnId,
      prompt: text,
    });

    const queryOptions = buildClaudeQueryOptions({
      harness: this.harness,
      options: { ...this.options, maxTurns: remainingTurns },
      ...(this.deps.baseEnv !== undefined ? { baseEnv: this.deps.baseEnv } : {}),
      canUseTool: this.createCanUseTool(),
      ...(this.threadId !== undefined ? { resume: this.threadId } : {}),
      abortController,
    });

    let streamedText = '';
    let streamedTruncated = false;
    let finalText = '';
    let stopReason: string | undefined;
    let rateLimitEmitted = false;
    const openToolCalls = new Map<string, string>();

    const queryHandle = this.sdk.query({ prompt: text, options: queryOptions });
    this.activeQuery = queryHandle;

    try {
      for await (const message of queryHandle) {
        if (typeof message.session_id === 'string' && message.session_id.trim()) {
          this.threadId = message.session_id.trim();
        }

        if (message.type === 'stream_event' && message.event?.['type'] === 'content_block_start') {
          const block = message.event['content_block'];
          if (block && typeof block === 'object' && (block as { type?: unknown }).type === 'tool_use') {
            const toolName = typeof (block as { name?: unknown }).name === 'string'
              ? (block as { name: string }).name
              : 'tool';
            const toolCallId = typeof (block as { id?: unknown }).id === 'string'
              ? (block as { id: string }).id
              : undefined;
            const inputObj = (block as { input?: unknown }).input;
            const summary = inputObj && typeof inputObj === 'object' && !Array.isArray(inputObj)
              ? summarizeClaudeToolRequest(toolName, inputObj as Readonly<Record<string, unknown>>)
              : toolName;
            if (toolCallId) {
              openToolCalls.set(toolCallId, toolName);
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
            continue;
          }
        }

        if (message.type === 'user' && message.message && typeof message.message === 'object') {
          const content = (message.message as { content?: unknown }).content;
          if (Array.isArray(content)) {
            for (const block of content) {
              if (block && typeof block === 'object' && (block as { type?: unknown }).type === 'tool_result') {
                const toolCallId = typeof (block as { tool_use_id?: unknown }).tool_use_id === 'string'
                  ? (block as { tool_use_id: string }).tool_use_id
                  : undefined;
                const toolName = (toolCallId ? openToolCalls.get(toolCallId) : undefined) ?? 'tool';
                if (toolCallId) openToolCalls.delete(toolCallId);
                const isErr = (block as { is_error?: unknown }).is_error === true;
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
          }
        }

        const delta = extractStreamTextDelta(message);
        if (delta) {
          if (!streamedTruncated) {
            const room = OUTPUT_CAP_CHARS - streamedText.length;
            if (room <= 0) {
              streamedTruncated = true;
            } else if (delta.length <= room) {
              streamedText += delta;
            } else {
              streamedText += delta.slice(0, room);
              streamedTruncated = true;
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
          continue;
        }

        if (message.type === 'assistant') {
          const assistantText = extractAssistantText(message);
          if (assistantText && !streamedText) {
            finalText = capTurnOutput(assistantText);
            this.progress = assistantText.slice(-PROGRESS_TAIL_CHARS);
            this.progressAt = this.now();
          }
          continue;
        }

        if (message.type === 'result') {
          if (message.usage || message.total_cost_usd !== undefined) {
            const inputTokens = typeof message.usage?.['input_tokens'] === 'number'
              ? message.usage['input_tokens']
              : undefined;
            const outputTokens = typeof message.usage?.['output_tokens'] === 'number'
              ? message.usage['output_tokens']
              : undefined;
            const cacheReadTokens = typeof message.usage?.['cache_read_input_tokens'] === 'number'
              ? message.usage['cache_read_input_tokens']
              : undefined;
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

          if (message.is_error === true) {
            const errorMessage = (message.errors && message.errors.length > 0)
              ? message.errors.join('; ')
              : (message.result ?? 'Claude Code turn failed.');
            if (isRateLimitOrQuotaError(errorMessage) && !rateLimitEmitted) {
              rateLimitEmitted = true;
              this.emit({
                type: 'rate.limited',
                sessionId: this.id,
                harnessId: this.harnessId,
                at: this.now(),
                message: errorMessage,
              });
            }
            throw new Error(errorMessage);
          }

          if (typeof message.result === 'string' && message.result.length > 0) {
            finalText = capTurnOutput(message.result);
          }
          stopReason = message.subtype ?? 'end_turn';
        }
      }

      // Flush any tool_use blocks that completed without an explicit user tool_result block.
      for (const [toolCallId, toolName] of openToolCalls) {
        this.emit({
          type: 'tool.completed',
          sessionId: this.id,
          harnessId: this.harnessId,
          at: this.now(),
          toolName,
          toolCallId,
          ok: true,
        });
      }
      openToolCalls.clear();

      const output = streamedText
        ? (streamedTruncated ? `${streamedText}\n[output truncated at ${OUTPUT_CAP_CHARS} characters]` : streamedText)
        : finalText;
      if (!this.isStopped()) {
        this.state = 'idle';
      }
      this.emit({
        type: 'turn.completed',
        sessionId: this.id,
        harnessId: this.harnessId,
        at: this.now(),
        turnId,
        output,
        ...(stopReason !== undefined ? { stopReason } : {}),
      });
      return { output, turnId, ...(stopReason !== undefined ? { stopReason } : {}) };
    } catch (error) {
      const message = summarizeError(error);
      if (isRateLimitOrQuotaError(message) && !rateLimitEmitted) {
        rateLimitEmitted = true;
        this.emit({
          type: 'rate.limited',
          sessionId: this.id,
          harnessId: this.harnessId,
          at: this.now(),
          message,
        });
      }
      if (!this.isStopped()) {
        this.state = 'idle';
        this.error = { stage: 'turn', message };
        this.emit({
          type: 'session.error',
          sessionId: this.id,
          harnessId: this.harnessId,
          at: this.now(),
          stage: 'turn',
          message,
        });
      }
      throw error;
    } finally {
      this.activeQuery = null;
      this.activeTurnAbort = null;
      this.pendingApprovals.clear();
    }
  }

  steer(text: string): { readonly queued: true } | { readonly queued: false; readonly reason: string } {
    if (!this.sdk || this.state === 'starting') {
      return { queued: false, reason: 'Claude Code harness session has not finished starting.' };
    }
    if (this.state === 'stopped' || this.state === 'failed') {
      return { queued: false, reason: `Claude Code harness session is ${this.state}.` };
    }
    if (this.activeQuery) {
      return { queued: false, reason: 'Claude Code harness session already has an active turn.' };
    }
    if (this.turnCount >= this.maxTurns) {
      return { queued: false, reason: `Claude Code harness session reached its maxTurns cap (${this.maxTurns}).` };
    }
    void this.prompt(text).catch(() => {
      // Failure is already recorded on session state and emitted via session.error.
    });
    return { queued: true };
  }

  async interrupt(): Promise<boolean> {
    if (!this.activeQuery && !this.activeTurnAbort) return false;
    try {
      await this.activeQuery?.interrupt?.();
    } catch {
      // Fall back to abort controller below.
    }
    this.activeTurnAbort?.abort();
    return true;
  }

  async stop(): Promise<void> {
    if (this.state === 'stopped') return;
    this.state = 'stopped';
    this.completedAt = this.now();
    this.pendingApprovals.clear();
    try {
      await this.activeQuery?.interrupt?.();
    } catch {
      // Best-effort interrupt during stop.
    }
    this.activeTurnAbort?.abort();
    try {
      this.activeQuery?.close?.();
    } catch {
      // Best-effort close.
    }
    this.activeQuery = null;
    this.activeTurnAbort = null;
    this.emit({
      type: 'session.stopped',
      sessionId: this.id,
      harnessId: this.harnessId,
      at: this.now(),
      reason: 'stopped',
    });
  }
}
