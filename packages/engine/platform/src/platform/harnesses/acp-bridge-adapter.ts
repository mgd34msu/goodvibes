/**
 * Unified ACP stdio bridge adapter for Antigravity (`agy acp`), OpenCode
 * (`opencode acp`), `claude-code-acp`, and other ACP-compatible CLI harnesses.
 *
 * Speaks official ACP NDJSON JSON-RPC directly over stdio:
 * - `initialize` with honest `clientInfo: { name: 'GoodVibes', version: VERSION }`
 * - `session/new` with workspace `cwd`, attached MCP servers, and Antigravity
 *   append-only system prompt `_meta` when supported
 * - `session/prompt` / `session/cancel`
 * - `session/update` notifications (`agent_message_chunk`, `tool_call`, `tool_call_update`)
 * - `session/request_permission` server requests bridged to GoodVibes's unified
 *   `HostedHarnessApprovalHandler` (interactive TUI/Agent OR autonomous Fleet).
 */
import { randomUUID } from 'node:crypto';
import {
  MAX_ACP_NDJSON_LINE_CHARS,
  messageChunkText,
  permissionOutcomeFor,
  stopAcpChild,
  wellFormedPermissionOptions,
  type AcpPermissionOptionLike,
} from '../acp/protocol.js';
import { spawnContained, type ContainedProcess } from '../runtime/sandbox/contained-spawn.js';
import { summarizeError } from '../utils/error-display.js';
import { drainStderrTail } from '../utils/stderr-tail.js';
import { VERSION } from '../version.js';
import {
  buildConciseHarnessAppendPrompt,
  isRateLimitOrQuotaError,
  sanitizeHarnessEnvironment,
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
  type HostedHarnessId,
  type HostedHarnessMcpServerSpec,
  type HostedHarnessSession,
  type HostedHarnessSessionSnapshot,
  type HostedHarnessSessionState,
  type HostedHarnessStartOptions,
  type HostedHarnessTurnResult,
} from './types.js';

export type AcpBridgeSpawnFn = (
  cmd: string[],
  opts: { readonly cwd: string; readonly env: Record<string, string> },
) => ReturnType<typeof Bun.spawn> | ContainedProcess;

export interface AcpBridgeAdapterDeps {
  readonly spawn?: AcpBridgeSpawnFn | undefined;
  readonly baseEnv?: Readonly<Record<string, string | undefined>> | undefined;
  readonly handshakeTimeoutMs?: number | undefined;
  readonly now?: (() => number) | undefined;
}

const DEFAULT_HANDSHAKE_TIMEOUT_MS = 15_000;
const PROGRESS_TAIL_CHARS = 400;
const OUTPUT_CAP_CHARS = 64_000;

interface PendingRpcRequest {
  readonly method: string;
  readonly resolve: (result: unknown) => void;
  readonly reject: (error: Error) => void;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function withHandshakeTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`${label} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    (timer as unknown as { unref?: () => void }).unref?.();
    promise.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error: unknown) => { clearTimeout(timer); reject(error); },
    );
  });
}

function formatAcpMcpServers(
  mcpServers: Readonly<Record<string, HostedHarnessMcpServerSpec>> | undefined,
): Array<Record<string, unknown>> {
  if (!mcpServers) return [];
  const list: Array<Record<string, unknown>> = [];
  for (const [name, spec] of Object.entries(mcpServers)) {
    if (spec.type === 'stdio') {
      list.push({
        name,
        command: spec.command,
        args: [...(spec.args ?? [])],
        env: Object.entries(spec.env ?? {}).map(([k, v]) => ({ name: k, value: v })),
      });
    } else {
      list.push({
        type: spec.type,
        name,
        url: spec.url,
        headers: Object.entries(spec.headers ?? {}).map(([k, v]) => ({ name: k, value: v })),
      });
    }
  }
  return list;
}

export class AcpBridgeHarnessSession implements HostedHarnessSession {
  readonly id: string;
  readonly harnessId: HostedHarnessId;
  readonly transport = 'acp' as const;

  private state: HostedHarnessSessionState = 'starting';
  private readonly startedAt: number;
  private completedAt: number | undefined;
  private progress: string | undefined;
  private progressAt: number | undefined;
  private turnCount = 0;
  private acpSessionId: string | undefined;
  private readonly pendingApprovals = new Map<string, HostedHarnessApprovalRequest>();
  private approvalSeq = 0;
  private error: { readonly stage: HostedHarnessErrorStage; readonly message: string } | undefined;

  private child: ReturnType<typeof Bun.spawn> | ContainedProcess | null = null;
  private stdinSink: import('bun').FileSink | null = null;
  private stderrTail: { tail(): string } | null = null;
  private nextRequestId = 1;
  private readonly pendingRequests = new Map<number, PendingRpcRequest>();
  private activeTurnOutput: string | null = null;
  private activeTurnOutputTruncated = false;
  private turnAbort: AbortController | null = null;
  private turnAbortCleanup: (() => void) | null = null;
  private readonly lifetime = new AbortController();
  private readonly listeners = new Set<(event: HostedHarnessEvent) => void>();
  private readonly now: () => number;
  private readonly maxTurns: number;
  private readonly approvalHandler: HostedHarnessApprovalHandler;

  constructor(
    private readonly harness: DiscoveredHostedHarness,
    private readonly options: HostedHarnessStartOptions,
    private readonly deps: AcpBridgeAdapterDeps = {},
  ) {
    this.harnessId = harness.id;
    this.id = `harness-${harness.id}-${randomUUID().slice(0, 10)}`;
    this.now = deps.now ?? Date.now;
    this.startedAt = this.now();
    const approvalMode = options.approvalMode ?? 'interactive';
    this.maxTurns = Math.max(
      1,
      options.maxTurns ?? (approvalMode === 'autonomous' ? DEFAULT_AUTONOMOUS_MAX_TURNS : DEFAULT_INTERACTIVE_MAX_TURNS),
    );
    this.approvalHandler = options.approvalHandler ?? (async () => ({
      approved: false,
      reason: `No approval handler configured for ${harness.title} ACP harness session.`,
    }));
    if (options.onEvent) {
      this.listeners.add(options.onEvent);
    }
  }

  async initialize(): Promise<void> {
    const timeoutMs = this.deps.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;
    const env = sanitizeHarnessEnvironment(this.harnessId, this.deps.baseEnv ?? process.env, {
      ...(this.options.claudeConfigDir !== undefined ? { claudeConfigDir: this.options.claudeConfigDir } : {}),
      ...(this.options.env !== undefined ? { extraEnv: this.options.env } : {}),
    });
    const spawnFn: AcpBridgeSpawnFn = this.deps.spawn ?? ((cmd, opts) =>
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
          reason: `Official ${this.harness.title} ACP stdio CLI harness`,
        },
      }));

    let stage: HostedHarnessErrorStage = 'spawn';
    try {
      const cmd = [this.harness.binaryPath, ...this.harness.args];
      this.child = spawnFn(cmd, { cwd: this.options.cwd, env });
      const ownedChild = this.child;
      if (!ownedChild.stdin || !ownedChild.stdout) {
        throw new Error(`${this.harness.title} ACP stdio pipes were not available`);
      }
      this.stdinSink = ownedChild.stdin as import('bun').FileSink;
      this.stderrTail = drainStderrTail(ownedChild.stderr);
      this.startStdoutReader(ownedChild.stdout as unknown as ReadableStream<Uint8Array>);
      void ownedChild.exited.then((code) => {
        if (this.child !== ownedChild || this.lifetime.signal.aborted) return;
        const stderr = this.stderrTail?.tail();
        const message = stderr
          ? `${this.harness.title} ACP process exited (code ${code}): ${stderr}`
          : `${this.harness.title} ACP process exited unexpectedly (code ${code})`;
        this.failSession('turn', message);
      }, () => {
        if (this.child === ownedChild && !this.lifetime.signal.aborted) {
          this.failSession('turn', `${this.harness.title} ACP process exited unexpectedly`);
        }
      });

      stage = 'initialize';
      const initResult = await withHandshakeTimeout(
        this.sendRequest('initialize', {
          protocolVersion: 1,
          clientInfo: { name: 'GoodVibes', version: VERSION },
          clientCapabilities: {},
        }),
        timeoutMs,
        `${this.harness.title} ACP initialize`,
      );

      stage = 'session';
      const mcpServerNames = this.options.mcpServers ? Object.keys(this.options.mcpServers) : undefined;
      const append = buildConciseHarnessAppendPrompt({
        cwd: this.options.cwd,
        ...(mcpServerNames !== undefined ? { mcpServerNames } : {}),
        ...(this.options.systemPromptAppend !== undefined ? { extraAppend: this.options.systemPromptAppend } : {}),
      });
      const initRec = asRecord(initResult);
      const caps = asRecord(initRec?.['agentCapabilities']);
      const capMeta = asRecord(caps?.['_meta']);
      const agyExt = asRecord(capMeta?.['antigravity']);
      const agyPromptExt = asRecord(agyExt?.['systemPrompt']);
      const supportsAgyAppend = agyPromptExt?.['append'] === true;

      const sessionResult = await withHandshakeTimeout(
        this.sendRequest('session/new', {
          cwd: this.options.cwd,
          mcpServers: formatAcpMcpServers(this.options.mcpServers),
          ...(supportsAgyAppend && append
            ? { _meta: { antigravity: { systemPrompt: { append } } } }
            : {}),
        }),
        timeoutMs,
        `${this.harness.title} ACP session/new`,
      );
      const sessionRec = asRecord(sessionResult);
      const sessionId = asString(sessionRec?.['sessionId']);
      if (!sessionId) {
        throw new Error(`${this.harness.title} ACP session/new returned no sessionId`);
      }
      this.acpSessionId = sessionId;
      this.state = 'idle';
      this.emit({
        type: 'session.started',
        sessionId: this.id,
        harnessId: this.harnessId,
        at: this.now(),
        threadId: sessionId,
      });
    } catch (error) {
      const message = summarizeError(error);
      this.failSession(stage, message);
      await this.drainChild();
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
      ...(this.acpSessionId !== undefined ? { threadId: this.acpSessionId } : {}),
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

  private isLive(): boolean {
    return this.state !== 'stopped' && this.state !== 'failed';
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

  private beginTurnAbort(): void {
    this.clearTurnAbort(false);
    const controller = new AbortController();
    if (this.lifetime.signal.aborted) {
      controller.abort();
      this.turnAbort = controller;
      this.turnAbortCleanup = null;
      return;
    }
    const onLifetimeAbort = (): void => controller.abort();
    this.lifetime.signal.addEventListener('abort', onLifetimeAbort, { once: true });
    this.turnAbort = controller;
    this.turnAbortCleanup = () => {
      this.lifetime.signal.removeEventListener('abort', onLifetimeAbort);
    };
  }

  private clearTurnAbort(abort: boolean): void {
    if (abort) {
      this.turnAbort?.abort();
    }
    this.turnAbortCleanup?.();
    this.turnAbortCleanup = null;
    this.turnAbort = null;
  }

  private failSession(stage: HostedHarnessErrorStage, message: string): void {
    if (this.state === 'stopped' || this.state === 'failed') return;
    this.state = 'failed';
    this.completedAt = this.now();
    this.error = { stage, message };
    this.pendingApprovals.clear();
    this.clearTurnAbort(true);
    this.lifetime.abort();
    const err = new Error(message);
    for (const pending of this.pendingRequests.values()) {
      pending.reject(err);
    }
    this.pendingRequests.clear();
    this.activeTurnOutput = null;
    this.activeTurnOutputTruncated = false;
    this.emit({
      type: 'session.error',
      sessionId: this.id,
      harnessId: this.harnessId,
      at: this.now(),
      stage,
      message,
    });
  }

  private writeJsonLine(payload: Record<string, unknown>): void {
    if (!this.stdinSink) {
      throw new Error(`${this.harness.title} ACP stdin is closed`);
    }
    this.stdinSink.write(`${JSON.stringify(payload)}\n`);
  }

  private sendRequest(method: string, params: Record<string, unknown>): Promise<unknown> {
    const id = this.nextRequestId++;
    return new Promise<unknown>((resolve, reject) => {
      this.pendingRequests.set(id, { method, resolve, reject });
      try {
        this.writeJsonLine({ jsonrpc: '2.0', id, method, params });
      } catch (error) {
        this.pendingRequests.delete(id);
        reject(error instanceof Error ? error : new Error(summarizeError(error)));
      }
    });
  }

  private sendNotification(method: string, params: Record<string, unknown>): void {
    this.writeJsonLine({ jsonrpc: '2.0', method, params });
  }

  private sendResponse(id: number | string, result: unknown): void {
    this.writeJsonLine({ jsonrpc: '2.0', id, result });
  }

  private sendErrorResponse(id: number | string, code: number, message: string): void {
    this.writeJsonLine({ jsonrpc: '2.0', id, error: { code, message } });
  }

  private startStdoutReader(stdout: ReadableStream<Uint8Array>): void {
    const reader = stdout.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    const failOverflow = (): void => {
      buffer = '';
      this.failSession(
        'turn',
        `${this.harness.title} ACP NDJSON message exceeded maximum line length of ${MAX_ACP_NDJSON_LINE_CHARS} characters`,
      );
      void this.drainChild().catch(() => {});
    };
    void (async () => {
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value) continue;
          const chunkText = decoder.decode(value, { stream: true });
          let start = 0;
          let nl = chunkText.indexOf('\n');
          if (nl < 0) {
            if (buffer.length + chunkText.length > MAX_ACP_NDJSON_LINE_CHARS) {
              failOverflow();
              return;
            }
            buffer += chunkText;
            continue;
          }
          const head = chunkText.slice(0, nl);
          if (buffer.length + head.length > MAX_ACP_NDJSON_LINE_CHARS) {
            failOverflow();
            return;
          }
          const firstLine = (buffer + head).trim();
          buffer = '';
          if (firstLine) this.handleIncomingLine(firstLine);
          start = nl + 1;
          while ((nl = chunkText.indexOf('\n', start)) >= 0) {
            const seg = chunkText.slice(start, nl);
            if (seg.length > MAX_ACP_NDJSON_LINE_CHARS) {
              failOverflow();
              return;
            }
            const trimmed = seg.trim();
            if (trimmed) this.handleIncomingLine(trimmed);
            start = nl + 1;
          }
          const tail = chunkText.slice(start);
          if (tail.length > MAX_ACP_NDJSON_LINE_CHARS) {
            failOverflow();
            return;
          }
          buffer = tail;
        }
        const tailDecode = decoder.decode();
        if (buffer.length + tailDecode.length > MAX_ACP_NDJSON_LINE_CHARS) {
          failOverflow();
          return;
        }
        const remaining = (buffer + tailDecode).trim();
        if (remaining) {
          this.handleIncomingLine(remaining);
        }
      } catch {
        // Stream ended or child terminated.
      } finally {
        reader.releaseLock();
      }
    })();
  }

  private handleIncomingLine(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return;
    }
    const msg = asRecord(parsed);
    if (!msg) return;

    const method = asString(msg['method']);
    const hasId = typeof msg['id'] === 'number' || typeof msg['id'] === 'string';

    if (hasId && !method) {
      const id = typeof msg['id'] === 'number' ? msg['id'] : Number(msg['id']);
      const pending = this.pendingRequests.get(id);
      if (!pending) return;
      this.pendingRequests.delete(id);
      const errObj = asRecord(msg['error']);
      if (errObj) {
        const message = asString(errObj['message']) ?? `${this.harness.title} ACP error on ${pending.method}`;
        pending.reject(new Error(message));
      } else {
        pending.resolve(msg['result']);
      }
      return;
    }

    if (hasId && method) {
      const id = msg['id'] as number | string;
      const params = asRecord(msg['params']) ?? {};
      void this.handleServerRequest(id, method, params);
      return;
    }

    if (method) {
      const params = asRecord(msg['params']) ?? {};
      this.handleNotification(method, params);
    }
  }

  private async handleServerRequest(
    id: number | string,
    method: string,
    params: Record<string, unknown>,
  ): Promise<void> {
    if (method !== 'session/request_permission') {
      try {
        this.sendErrorResponse(id, -32601, `Unsupported ACP client method: ${method}`);
      } catch {
        // Child closed.
      }
      return;
    }

    const toolCall = asRecord(params['toolCall']);
    const rawOptions = params['options'];
    const options: readonly AcpPermissionOptionLike[] | null = wellFormedPermissionOptions(rawOptions)
      ? rawOptions as readonly AcpPermissionOptionLike[]
      : null;

    if (!toolCall || !options) {
      try {
        this.sendResponse(id, { outcome: { outcome: 'cancelled' } });
      } catch {
        // Child closed.
      }
      return;
    }

    const requestId = asString(toolCall['toolCallId']) ?? `acp-perm-${randomUUID().slice(0, 8)}`;
    const toolName = asString(toolCall['title']) ?? asString(toolCall['kind']) ?? 'acp_tool';
    const rawInput = asRecord(toolCall['rawInput']) ?? {};
    const locations = Array.isArray(toolCall['locations']) ? toolCall['locations'] : undefined;
    const rawAcpKind = asString(toolCall['kind']);
    const normalizedKind = rawAcpKind?.trim().toLowerCase();
    const acpKind = normalizedKind && normalizedKind.length > 0 ? normalizedKind : undefined;
    const input: Record<string, unknown> = {
      ...rawInput,
      ...(locations !== undefined && rawInput['locations'] === undefined ? { locations } : {}),
    };
    const approvalKind: HostedHarnessApprovalKind = acpKind === 'execute'
      ? 'command'
      : acpKind === 'edit' || acpKind === 'delete' || acpKind === 'move'
        ? 'file-change'
        : 'tool';
    const request: HostedHarnessApprovalRequest = {
      requestId,
      sessionId: this.id,
      harnessId: this.harnessId,
      kind: approvalKind,
      toolName,
      summary: `${this.harness.title}: ${toolName}`,
      input,
      cwd: this.options.cwd,
      ...(acpKind !== undefined ? { acpKind } : {}),
      ...(locations !== undefined ? { locations } : {}),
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

    const approvalSignal = this.turnAbort?.signal ?? this.lifetime.signal;
    let decision: HostedHarnessApprovalDecision;
    try {
      decision = await this.approvalHandler(request, approvalSignal);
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

    if (this.lifetime.signal.aborted) return;

    try {
      const response = permissionOutcomeFor(options, {
        approved: decision.approved,
        remember: decision.scope === 'session',
      });
      this.sendResponse(id, response);
    } catch {
      // Child closed.
    }
  }

  private handleNotification(method: string, params: Record<string, unknown>): void {
    if (method !== 'session/update') return;
    const update = asRecord(params['update']);
    if (!update) return;

    const text = messageChunkText(update as { sessionUpdate?: unknown; content?: unknown });
    if (text) {
      if (this.activeTurnOutput !== null && !this.activeTurnOutputTruncated) {
        const room = OUTPUT_CAP_CHARS - this.activeTurnOutput.length;
        if (room <= 0) {
          this.activeTurnOutputTruncated = true;
        } else if (text.length <= room) {
          this.activeTurnOutput += text;
        } else {
          this.activeTurnOutput += text.slice(0, room);
          this.activeTurnOutputTruncated = true;
        }
      }
      this.progress = ((this.progress ?? '') + text).slice(-PROGRESS_TAIL_CHARS);
      this.progressAt = this.now();
      this.emit({
        type: 'text.delta',
        sessionId: this.id,
        harnessId: this.harnessId,
        at: this.now(),
        text,
      });
      return;
    }

    const updateKind = asString(update['sessionUpdate']);
    if (updateKind === 'tool_call') {
      const toolName = asString(update['title']) ?? asString(update['kind']) ?? 'tool';
      const toolCallId = asString(update['toolCallId']);
      this.emit({
        type: 'tool.started',
        sessionId: this.id,
        harnessId: this.harnessId,
        at: this.now(),
        toolName,
        ...(toolCallId !== undefined ? { toolCallId } : {}),
      });
      return;
    }

    if (updateKind === 'tool_call_update') {
      const status = asString(update['status']);
      if (status === 'completed' || status === 'failed') {
        const toolName = asString(update['title']) ?? 'tool';
        const toolCallId = asString(update['toolCallId']);
        this.emit({
          type: 'tool.completed',
          sessionId: this.id,
          harnessId: this.harnessId,
          at: this.now(),
          toolName,
          ...(toolCallId !== undefined ? { toolCallId } : {}),
          ok: status === 'completed',
        });
      }
    }
  }

  async prompt(text: string): Promise<HostedHarnessTurnResult> {
    if (!this.acpSessionId || !this.child) {
      throw new Error(`${this.harness.title} ACP harness session is not initialized.`);
    }
    if (this.state === 'stopped' || this.state === 'failed') {
      throw new Error(`${this.harness.title} ACP harness session is ${this.state}.`);
    }
    if (this.activeTurnOutput !== null) {
      throw new Error(`${this.harness.title} ACP harness session already has an active turn.`);
    }
    if (this.turnCount >= this.maxTurns) {
      throw new Error(`${this.harness.title} ACP harness session reached its maxTurns cap (${this.maxTurns}).`);
    }

    this.turnCount += 1;
    const turnId = `acp-turn-${this.turnCount}`;
    this.activeTurnOutput = '';
    this.activeTurnOutputTruncated = false;
    this.beginTurnAbort();
    this.state = 'running';
    this.emit({
      type: 'turn.started',
      sessionId: this.id,
      harnessId: this.harnessId,
      at: this.now(),
      turnId,
      prompt: text,
    });

    try {
      const raw = await this.sendRequest('session/prompt', {
        sessionId: this.acpSessionId,
        prompt: [{ type: 'text', text }],
      });
      const rec = asRecord(raw);
      const stopReason = asString(rec?.['stopReason']) ?? 'end_turn';
      const rawOutput = this.activeTurnOutput ?? '';
      const output = this.activeTurnOutputTruncated
        ? `${rawOutput}\n[output truncated at ${OUTPUT_CAP_CHARS} characters]`
        : rawOutput;
      this.activeTurnOutput = null;
      this.activeTurnOutputTruncated = false;
      this.clearTurnAbort(false);
      if (this.isLive()) {
        this.state = 'idle';
      }
      this.emit({
        type: 'turn.completed',
        sessionId: this.id,
        harnessId: this.harnessId,
        at: this.now(),
        turnId,
        output,
        stopReason,
      });
      return { output, stopReason, turnId };
    } catch (error) {
      this.activeTurnOutput = null;
      this.activeTurnOutputTruncated = false;
      this.clearTurnAbort(false);
      const message = summarizeError(error);
      if (isRateLimitOrQuotaError(message)) {
        this.emit({
          type: 'rate.limited',
          sessionId: this.id,
          harnessId: this.harnessId,
          at: this.now(),
          message,
        });
      }
      if (this.isLive()) {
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
    }
  }

  steer(text: string): { readonly queued: true } | { readonly queued: false; readonly reason: string } {
    if (this.state === 'stopped' || this.state === 'failed') {
      return { queued: false, reason: `${this.harness.title} ACP harness session is ${this.state}.` };
    }
    if (this.activeTurnOutput !== null) {
      return { queued: false, reason: `${this.harness.title} ACP harness session already has an active turn.` };
    }
    if (this.turnCount >= this.maxTurns) {
      return { queued: false, reason: `${this.harness.title} ACP harness session reached its maxTurns cap (${this.maxTurns}).` };
    }
    void this.prompt(text).catch(() => {
      // Failure recorded and emitted by prompt().
    });
    return { queued: true };
  }

  async interrupt(): Promise<boolean> {
    if (!this.acpSessionId || !this.stdinSink || this.activeTurnOutput === null) return false;
    this.turnAbort?.abort();
    try {
      this.sendNotification('session/cancel', { sessionId: this.acpSessionId });
      return true;
    } catch {
      return false;
    }
  }

  private async drainChild(): Promise<void> {
    const owned = this.child;
    this.child = null;
    this.stdinSink = null;
    if (owned) {
      await stopAcpChild(owned);
    }
  }

  async stop(): Promise<void> {
    if (this.state === 'stopped') return;
    this.state = 'stopped';
    this.completedAt = this.now();
    this.pendingApprovals.clear();
    this.clearTurnAbort(true);
    this.lifetime.abort();
    if (this.acpSessionId && this.stdinSink) {
      try {
        this.sendNotification('session/cancel', { sessionId: this.acpSessionId });
      } catch {
        // Best-effort cancel before drain.
      }
    }
    const stoppedErr = new Error(`${this.harness.title} ACP harness session stopped.`);
    for (const pending of this.pendingRequests.values()) {
      pending.reject(stoppedErr);
    }
    this.pendingRequests.clear();
    this.activeTurnOutput = null;
    this.activeTurnOutputTruncated = false;
    await this.drainChild();
    this.emit({
      type: 'session.stopped',
      sessionId: this.id,
      harnessId: this.harnessId,
      at: this.now(),
      reason: 'stopped',
    });
  }
}
