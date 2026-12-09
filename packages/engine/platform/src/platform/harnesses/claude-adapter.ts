/**
 * Direct Claude Code CLI hosted harness adapter (`claude-cli`).
 *
 * Drives the user's locally installed `claude` CLI binary directly over its
 * native bidirectional NDJSON stdio protocol:
 *   `claude --print --output-format stream-json --input-format stream-json
 *           --verbose --include-partial-messages --permission-prompt-tool stdio`
 *
 * Subscription & anti-ban guardrails enforced unconditionally:
 * - Drives the unmodified `claude` CLI binary directly — NEVER uses
 *   `@anthropic-ai/claude-agent-sdk` (API-key SDK) and NEVER passes `--bare`
 *   (which disables OAuth/keychain subscription sign-in).
 * - NEVER reads or extracts `~/.claude/.credentials.json` or Keychain tokens;
 *   the user's own `claude auth login` state owns authentication.
 * - Sanitizes process environment via `sanitizeClaudeHostEnvironment()` so
 *   nested `CLAUDECODE` / session / `ELECTRON_RUN_AS_NODE` / `ANTHROPIC_BASE_URL`
 *   and `ANTHROPIC_API_KEY` variables are stripped, `HOME` is untouched,
 *   `CLAUDE_CONFIG_DIR` is preserved, and `CLAUDE_CODE_ENTRYPOINT` is honestly
 *   set to `'goodvibes'`.
 * - Appends only concise workspace + MCP context via `--append-system-prompt`
 *   without replacing Claude Code's built-in system prompt.
 * - Bridges stdio `control_request` (`can_use_tool`) prompts to GoodVibes's
 *   unified `HostedHarnessApprovalHandler` and writes `control_response` back
 *   to `stdin`.
 * - Respects vendor 429/quota errors with zero aggressive retry loops and
 *   enforces bounded `maxTurns`.
 */
import { randomUUID } from 'node:crypto';
import { MAX_ACP_NDJSON_LINE_CHARS, stopAcpChild } from '../acp/protocol.js';
import { spawnContained, type ContainedProcess } from '../runtime/sandbox/contained-spawn.js';
import { summarizeError } from '../utils/error-display.js';
import { drainStderrTail } from '../utils/stderr-tail.js';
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

export type ClaudeCliSpawnFn = (
  cmd: string[],
  opts: { readonly cwd: string; readonly env: Record<string, string> },
) => ReturnType<typeof Bun.spawn> | ContainedProcess;

export interface ClaudeAdapterDeps {
  /** Injectable spawn seam for deterministic stdio protocol tests. */
  readonly spawn?: ClaudeCliSpawnFn | undefined;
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
 * Map GoodVibes's active permission mode onto the `claude` CLI `--permission-mode`
 * flag, or `undefined` to leave the CLI in its default prompted mode (where
 * `--permission-prompt-tool stdio` routes every privileged tool call through
 * GoodVibes's `HostedHarnessApprovalHandler`).
 */
export function mapPermissionModeToClaudeCli(
  mode: HostedHarnessPermissionMode | undefined,
): 'plan' | undefined {
  return mode === 'plan' ? 'plan' : undefined;
}

function formatClaudeMcpConfigJson(
  mcpServers: Readonly<Record<string, HostedHarnessMcpServerSpec>> | undefined,
): string | undefined {
  if (!mcpServers) return undefined;
  const entries = Object.entries(mcpServers);
  if (entries.length === 0) return undefined;
  const normalized: Record<string, Record<string, unknown>> = {};
  for (const [name, spec] of entries) {
    if (spec.type === 'stdio') {
      normalized[name] = {
        command: spec.command,
        ...(spec.args !== undefined ? { args: [...spec.args] } : {}),
        ...(spec.env !== undefined ? { env: { ...spec.env } } : {}),
      };
    } else {
      normalized[name] = {
        type: spec.type,
        url: spec.url,
        ...(spec.headers !== undefined ? { headers: { ...spec.headers } } : {}),
      };
    }
  }
  return JSON.stringify({ mcpServers: normalized });
}

/**
 * Construct ToS-safe direct `claude` CLI launch arguments and sanitized env.
 *
 * Always uses `--print --output-format stream-json --input-format stream-json
 * --verbose --include-partial-messages --permission-prompt-tool stdio`, NEVER
 * passes `--bare`, strips `ANTHROPIC_API_KEY` / `ANTHROPIC_BASE_URL` / nested
 * host session vars, and preserves `HOME` + `CLAUDE_CONFIG_DIR` so the user's
 * own Claude subscription sign-in owns authentication.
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
  if (mcpConfigJson) {
    args.push('--mcp-config', mcpConfigJson);
  }

  const trimmedModel = input.options.model?.trim();
  if (trimmedModel && !trimmedModel.startsWith('-')) {
    args.push('--model', trimmedModel);
  }

  const trimmedResume = input.resume?.trim();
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

function extractStreamTextDelta(message: ClaudeCliMessage): string | null {
  if (message.type !== 'stream_event' || !message.event) return null;
  if (message.event['type'] !== 'content_block_delta') return null;
  const delta = asRecord(message.event['delta']);
  if (!delta) return null;
  if (delta['type'] === 'text_delta' && typeof delta['text'] === 'string') {
    return delta['text'];
  }
  return null;
}

function extractAssistantText(message: ClaudeCliMessage): string | null {
  if (message.type !== 'assistant' || !message.message) return null;
  const content = message.message['content'];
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

interface ActiveTurnState {
  readonly turnId: string;
  streamedText: string;
  streamedTruncated: boolean;
  finalText: string;
  rateLimitEmitted: boolean;
  readonly openToolCalls: Map<string, string>;
  readonly abortController: AbortController;
  resolve: (result: HostedHarnessTurnResult) => void;
  reject: (error: Error) => void;
}

export class ClaudeHarnessSession implements HostedHarnessSession {
  readonly id: string;
  readonly harnessId = 'claude-code' as const;
  readonly transport = 'claude-cli' as const;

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

  private child: ReturnType<typeof Bun.spawn> | ContainedProcess | null = null;
  private stdinSink: import('bun').FileSink | null = null;
  private stderrTail: { tail(): string } | null = null;
  private activeTurn: ActiveTurnState | null = null;
  private readonly lifetime = new AbortController();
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
      reason: 'No approval handler configured for Claude Code CLI harness session.',
    }));
    if (options.onEvent) {
      this.listeners.add(options.onEvent);
    }
  }

  async initialize(): Promise<void> {
    const launch = buildClaudeCliLaunchSpec({
      harness: this.harness,
      options: this.options,
      ...(this.deps.baseEnv !== undefined ? { baseEnv: this.deps.baseEnv } : {}),
    });

    const spawnFn: ClaudeCliSpawnFn = this.deps.spawn ?? ((cmd, opts) =>
      spawnContained({
        argv: cmd,
        cwd: opts.cwd,
        env: opts.env,
        stdin: 'pipe',
        stdout: 'pipe',
        stderr: 'pipe',
        origin: 'project',
        sandboxPolicy: 'host',
        containment: {
          boundary: 'host-allowed',
          network: 'on',
          writable: [opts.cwd],
          reason: 'Direct Claude Code CLI stdio harness (user subscription sign-in)',
        },
      }));

    try {
      const cmd = [launch.command, ...launch.args];
      this.child = spawnFn(cmd, { cwd: launch.cwd, env: launch.env });
      const ownedChild = this.child;
      if (!ownedChild.stdin || !ownedChild.stdout) {
        throw new Error('Claude Code CLI stdio pipes were not available');
      }
      this.stdinSink = ownedChild.stdin as import('bun').FileSink;
      this.stderrTail = drainStderrTail(ownedChild.stderr);
      const stdoutDone = this.startStdoutReader(ownedChild.stdout as unknown as ReadableStream<Uint8Array>);
      void ownedChild.exited.then(async (code) => {
        await stdoutDone;
        if (this.child !== ownedChild || this.lifetime.signal.aborted) return;
        const stderr = this.stderrTail?.tail();
        const message = stderr
          ? `Claude Code CLI exited (code ${code}): ${stderr}`
          : `Claude Code CLI exited unexpectedly (code ${code})`;
        this.failSession('turn', message);
      }, async () => {
        await stdoutDone;
        if (this.child === ownedChild && !this.lifetime.signal.aborted) {
          this.failSession('turn', 'Claude Code CLI exited unexpectedly');
        }
      });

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
      this.error = { stage: 'spawn', message };
      this.emit({
        type: 'session.error',
        sessionId: this.id,
        harnessId: this.harnessId,
        at: this.now(),
        stage: 'spawn',
        message,
      });
      await this.terminateChild();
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

  private emit(event: HostedHarnessEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Isolate subscriber errors from harness lifecycle.
      }
    }
  }

  private writeJsonLine(payload: Record<string, unknown>): void {
    if (!this.stdinSink) {
      throw new Error('Claude Code CLI stdin is closed.');
    }
    this.stdinSink.write(`${JSON.stringify(payload)}\n`);
    void Promise.resolve(this.stdinSink.flush?.()).catch(() => {
      // Surface broken-pipe teardown via exited/failSession instead of unhandled rejection.
    });
  }

  private startStdoutReader(stdout: ReadableStream<Uint8Array>): Promise<void> {
    const reader = stdout.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    const processLine = (line: string): void => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        return;
      }
      const msg = asRecord(parsed) as ClaudeCliMessage | null;
      if (!msg || typeof msg.type !== 'string') return;
      this.handleCliMessage(msg);
    };

    return (async () => {
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value || value.byteLength === 0) continue;
          buffer += decoder.decode(value, { stream: true });

          let newlineIndex = buffer.indexOf('\n');
          while (newlineIndex >= 0) {
            const line = buffer.slice(0, newlineIndex);
            buffer = buffer.slice(newlineIndex + 1);
            if (line.length > MAX_ACP_NDJSON_LINE_CHARS) {
              buffer = '';
              this.failSession('turn', `Claude Code CLI emitted an oversized NDJSON frame (> ${MAX_ACP_NDJSON_LINE_CHARS} chars).`);
              return;
            }
            processLine(line);
            newlineIndex = buffer.indexOf('\n');
          }

          if (buffer.length > MAX_ACP_NDJSON_LINE_CHARS) {
            buffer = '';
            this.failSession('turn', `Claude Code CLI emitted an oversized NDJSON frame (> ${MAX_ACP_NDJSON_LINE_CHARS} chars).`);
            return;
          }
        }
        buffer += decoder.decode();
        if (buffer.trim().length > 0 && buffer.length <= MAX_ACP_NDJSON_LINE_CHARS) {
          processLine(buffer);
        }
        if (this.activeTurn && !this.lifetime.signal.aborted) {
          const stderr = this.stderrTail?.tail();
          const detail = stderr
            ? `Claude Code CLI stdout closed before completing the turn: ${stderr}`
            : 'Claude Code CLI stdout closed before completing the turn.';
          this.failSession('turn', detail);
        }
      } catch {
        // Stream closed during teardown.
      } finally {
        try { reader.releaseLock(); } catch { /* ignore */ }
      }
    })();
  }

  private handleCliMessage(message: ClaudeCliMessage): void {
    if (typeof message.session_id === 'string' && message.session_id.trim()) {
      this.threadId = message.session_id.trim();
    }

    if (message.type === 'control_request') {
      void this.handleControlRequest(message);
      return;
    }

    const turn = this.activeTurn;
    if (!turn) return;

    if (message.type === 'stream_event' && message.event?.['type'] === 'content_block_start') {
      const block = asRecord(message.event['content_block']);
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

    if (message.type === 'user' && message.message && typeof message.message === 'object') {
      const content = message.message['content'];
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
      return;
    }

    if (message.type === 'assistant') {
      const content = message.message?.['content'];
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

      // Flush any tool_use blocks that completed without an explicit user tool_result block.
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

      if (message.is_error === true) {
        const errorMessage = (message.errors && message.errors.length > 0)
          ? message.errors.join('; ')
          : (message.result ?? 'Claude Code turn failed.');
        if (isRateLimitOrQuotaError(errorMessage) && !turn.rateLimitEmitted) {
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

      if (typeof message.result === 'string' && message.result.length > 0) {
        turn.finalText = capTurnOutput(message.result);
      }
      const output = turn.streamedText
        ? (turn.streamedTruncated
            ? `${turn.streamedText}\n[output truncated at ${OUTPUT_CAP_CHARS} characters]`
            : turn.streamedText)
        : turn.finalText;
      const stopReason = message.subtype ?? 'end_turn';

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
  }

  private async handleControlRequest(message: ClaudeCliMessage): Promise<void> {
    if (this.lifetime.signal.aborted || this.state === 'stopped' || this.state === 'failed') {
      return;
    }
    const requestId = asString(message.request_id);
    const req = asRecord(message.request);
    if (!requestId || !req) return;

    const subtype = asString(req['subtype']);
    if (subtype !== 'can_use_tool') {
      try {
        this.writeJsonLine({
          type: 'control_response',
          response: {
            subtype: 'error',
            request_id: requestId,
            error: `Unsupported control_request subtype: ${subtype ?? 'unknown'}`,
          },
        });
      } catch {
        // Ignore write failures during teardown.
      }
      return;
    }

    const activeTurn = this.activeTurn;
    if (!activeTurn) {
      // Fail closed on unsolicited tool requests arriving outside an active turn.
      try {
        this.writeJsonLine({
          type: 'control_response',
          response: {
            subtype: 'success',
            request_id: requestId,
            response: {
              behavior: 'deny',
              message: 'Tool call refused: no active turn.',
            },
          },
        });
      } catch {
        // Ignore write failures during teardown.
      }
      return;
    }

    const toolName = asString(req['tool_name']) ?? 'tool';
    const rawInput = asRecord(req['input']) ?? {};
    const toolUseId = asString(req['tool_use_id']) ?? requestId;
    const decisionReason = asString(req['decision_reason']);

    const request: HostedHarnessApprovalRequest = {
      requestId: toolUseId,
      sessionId: this.id,
      harnessId: this.harnessId,
      kind: classifyClaudeToolKind(toolName),
      toolName,
      summary: summarizeClaudeToolRequest(toolName, rawInput),
      input: rawInput,
      cwd: this.options.cwd,
      ...(decisionReason !== undefined ? { reason: decisionReason } : {}),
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

    const signal = AbortSignal.any([this.lifetime.signal, activeTurn.abortController.signal]);

    let decision: HostedHarnessApprovalDecision;
    try {
      decision = await this.approvalHandler(request, signal);
    } catch (error) {
      decision = { approved: false, reason: summarizeError(error) };
    } finally {
      this.pendingApprovals.delete(approvalKey);
      if (this.pendingApprovals.size === 0 && this.state === 'awaiting-approval') {
        this.state = 'running';
      }
    }

    // Never allow a tool call after the turn was interrupted, finished, or swapped.
    if (signal.aborted || this.activeTurn !== activeTurn) {
      decision = { approved: false, reason: 'Turn was interrupted or ended before approval completed.' };
    }

    this.emit({
      type: 'approval.resolved',
      sessionId: this.id,
      harnessId: this.harnessId,
      at: this.now(),
      requestId: toolUseId,
      decision,
    });

    if (this.lifetime.signal.aborted || !this.stdinSink) return;

    const payload = decision.approved
      ? {
          behavior: 'allow',
          updatedInput: decision.updatedInput ? { ...decision.updatedInput } : rawInput,
        }
      : {
          behavior: 'deny',
          message: decision.reason ?? 'Tool call was denied by GoodVibes approval policy.',
        };

    try {
      this.writeJsonLine({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: requestId,
          response: payload,
        },
      });
    } catch {
      // Child closed before response could be written.
    }
  }

  private failSession(stage: HostedHarnessErrorStage, message: string): void {
    const turn = this.activeTurn;
    this.activeTurn = null;
    this.pendingApprovals.clear();
    turn?.abortController.abort();
    this.lifetime.abort();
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
    if (!this.child || !this.stdinSink) {
      throw new Error('Claude Code CLI harness session is not initialized.');
    }
    if (this.state === 'stopped' || this.state === 'failed') {
      throw new Error(`Claude Code CLI harness session is ${this.state}.`);
    }
    if (this.activeTurn) {
      throw new Error('Claude Code CLI harness session already has an active turn.');
    }
    if (this.turnCount >= this.maxTurns) {
      throw new Error(`Claude Code CLI harness session reached its maxTurns cap (${this.maxTurns}).`);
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
        openToolCalls: new Map<string, string>(),
        abortController,
        resolve,
        reject,
      };
      this.activeTurn = turn;
      try {
        this.writeJsonLine({
          type: 'user',
          message: { role: 'user', content: text },
        });
      } catch (error) {
        this.turnCount = Math.max(0, this.turnCount - 1);
        const message = summarizeError(error);
        this.failSession('turn', message);
        reject(error instanceof Error ? error : new Error(message));
      }
    });
  }

  steer(text: string): { readonly queued: true } | { readonly queued: false; readonly reason: string } {
    if (!this.child || this.state === 'starting') {
      return { queued: false, reason: 'Claude Code CLI harness session has not finished starting.' };
    }
    if (this.state === 'stopped' || this.state === 'failed') {
      return { queued: false, reason: `Claude Code CLI harness session is ${this.state}.` };
    }
    if (this.activeTurn) {
      return { queued: false, reason: 'Claude Code CLI harness session already has an active turn.' };
    }
    if (this.turnCount >= this.maxTurns) {
      return { queued: false, reason: `Claude Code CLI harness session reached its maxTurns cap (${this.maxTurns}).` };
    }
    void this.prompt(text).catch(() => {
      // Failure is already recorded on session state and emitted via session.error.
    });
    return { queued: true };
  }

  async interrupt(): Promise<boolean> {
    if (!this.activeTurn) return false;
    this.activeTurn.abortController.abort();
    try {
      this.writeJsonLine({
        type: 'control_request',
        request_id: `gv-int-${randomUUID().slice(0, 8)}`,
        request: { subtype: 'interrupt' },
      });
    } catch (error) {
      this.failSession('turn', summarizeError(error));
    }
    return true;
  }

  private async terminateChild(): Promise<void> {
    const child = this.child;
    const sink = this.stdinSink;
    this.child = null;
    this.stdinSink = null;
    try {
      sink?.end?.();
    } catch {
      // Best-effort stdin close.
    }
    if (child) {
      await stopAcpChild(child as ReturnType<typeof Bun.spawn>).catch(() => {});
    }
  }

  async stop(): Promise<void> {
    if (this.state === 'stopped') return;
    this.state = 'stopped';
    this.completedAt = this.now();
    this.lifetime.abort();
    const pendingTurn = this.activeTurn;
    this.activeTurn = null;
    this.pendingApprovals.clear();
    if (pendingTurn) {
      pendingTurn.abortController.abort();
      try {
        this.writeJsonLine({
          type: 'control_request',
          request_id: `gv-stop-${randomUUID().slice(0, 8)}`,
          request: { subtype: 'interrupt' },
        });
      } catch {
        // Ignore write failures during stop.
      }
      pendingTurn.reject(new Error('Claude Code CLI harness session was stopped.'));
    }
    await this.terminateChild();
    this.emit({
      type: 'session.stopped',
      sessionId: this.id,
      harnessId: this.harnessId,
      at: this.now(),
      reason: 'stopped',
    });
  }
}
