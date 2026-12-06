/**
 * Official Codex CLI hosted harness adapter via `codex app-server` stdio NDJSON
 * JSON-RPC (T3 Code protocol model).
 *
 * Anti-ban guardrails:
 * - User's own `codex login` owns authentication completely; GoodVibes never
 *   reads `~/.codex/auth.json` or injects proxy base URLs.
 * - Identifies honestly in `initialize` with
 *   `clientInfo: { name: 'GoodVibes', version: VERSION }`.
 * - Routes server-initiated approval requests
 *   (`item/commandExecution/requestApproval`, `item/fileChange/requestApproval`,
 *   `item/permissions/requestApproval`, `item/tool/requestUserInput`) through
 *   GoodVibes's unified `HostedHarnessApprovalHandler`.
 * - Streams `item/agentMessage/delta`, tool/item lifecycle, usage updates, and
 *   `turn/completed`, and enforces bounded `maxTurns` without aggressive retry
 *   loops on vendor 429/quota errors.
 */
import { randomUUID } from 'node:crypto';
import { MAX_ACP_NDJSON_LINE_CHARS, stopAcpChild } from '../acp/protocol.js';
import { spawnContained, type ContainedProcess } from '../runtime/sandbox/contained-spawn.js';
import { summarizeError } from '../utils/error-display.js';
import { drainStderrTail } from '../utils/stderr-tail.js';
import { VERSION } from '../version.js';
import { formatHarnessCommandValue } from './approval-router.js';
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
  type HostedHarnessSession,
  type HostedHarnessSessionSnapshot,
  type HostedHarnessSessionState,
  type HostedHarnessStartOptions,
  type HostedHarnessTurnResult,
} from './types.js';

export type CodexSpawnFn = (
  cmd: string[],
  opts: { readonly cwd: string; readonly env: Record<string, string> },
) => ReturnType<typeof Bun.spawn> | ContainedProcess;

export interface CodexAdapterDeps {
  /** Injectable spawn seam for deterministic stdio protocol tests. */
  readonly spawn?: CodexSpawnFn | undefined;
  readonly baseEnv?: Readonly<Record<string, string | undefined>> | undefined;
  readonly handshakeTimeoutMs?: number | undefined;
  readonly now?: (() => number) | undefined;
}

const DEFAULT_HANDSHAKE_TIMEOUT_MS = 15_000;
const DEFAULT_STOP_INTERRUPT_TIMEOUT_MS = 2_000;
const PROGRESS_TAIL_CHARS = 400;
const OUTPUT_CAP_CHARS = 64_000;

interface PendingRpcRequest {
  readonly method: string;
  readonly resolve: (result: unknown) => void;
  readonly reject: (error: Error) => void;
}

interface ActiveTurnState {
  readonly turnId?: string | undefined;
  output: string;
  outputTruncated: boolean;
  resolve: (result: HostedHarnessTurnResult) => void;
  reject: (error: Error) => void;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function mapCodexDecision(decision: HostedHarnessApprovalDecision): string {
  if (!decision.approved) return 'decline';
  return decision.scope === 'session' ? 'acceptForSession' : 'accept';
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

function describeCodexApprovalRequest(
  method: string,
  params: Record<string, unknown>,
  sessionId: string,
  cwd: string,
): HostedHarnessApprovalRequest {
  const requestId = asString(params['approvalId'])
    ?? asString(params['itemId'])
    ?? `codex-req-${randomUUID().slice(0, 8)}`;

  if (method === 'item/commandExecution/requestApproval') {
    const command = formatHarnessCommandValue(params['command'])
      ?? formatHarnessCommandValue(params['argv'])
      ?? formatHarnessCommandValue(params['cmd'])
      ?? 'shell command';
    const reason = asString(params['reason']);
    return {
      requestId,
      sessionId,
      harnessId: 'codex',
      kind: 'command',
      toolName: 'exec',
      summary: `Run command: ${command}`,
      input: params,
      cwd,
      ...(reason !== undefined ? { reason } : {}),
    };
  }

  if (method === 'item/fileChange/requestApproval') {
    const grantRoot = asString(params['grantRoot']);
    const reason = asString(params['reason']);
    return {
      requestId,
      sessionId,
      harnessId: 'codex',
      kind: 'file-change',
      toolName: 'file_change',
      summary: grantRoot ? `Edit files under ${grantRoot}` : 'Apply file changes',
      input: params,
      cwd,
      ...(reason !== undefined ? { reason } : {}),
    };
  }

  const kind: HostedHarnessApprovalKind = method === 'item/permissions/requestApproval'
    ? 'permissions'
    : 'tool';
  const reason = asString(params['reason']);
  return {
    requestId,
    sessionId,
    harnessId: 'codex',
    kind,
    toolName: method,
    summary: reason ?? `Codex request: ${method}`,
    input: params,
    cwd,
    ...(reason !== undefined ? { reason } : {}),
  };
}

export class CodexAppServerSession implements HostedHarnessSession {
  readonly id: string;
  readonly harnessId = 'codex' as const;
  readonly transport = 'codex-app-server' as const;

  private state: HostedHarnessSessionState = 'starting';
  private readonly startedAt: number;
  private completedAt: number | undefined;
  private progress: string | undefined;
  private progressAt: number | undefined;
  private turnCount = 0;
  private threadId: string | undefined;
  private activeTurnId: string | undefined;
  private readonly pendingApprovals = new Map<string, HostedHarnessApprovalRequest>();
  private approvalSeq = 0;
  private error: { readonly stage: HostedHarnessErrorStage; readonly message: string } | undefined;

  private child: ReturnType<typeof Bun.spawn> | ContainedProcess | null = null;
  private stdinSink: import('bun').FileSink | null = null;
  private stderrTail: { tail(): string } | null = null;
  private nextRequestId = 1;
  private readonly pendingRequests = new Map<number, PendingRpcRequest>();
  private activeTurn: ActiveTurnState | null = null;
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
    private readonly deps: CodexAdapterDeps = {},
  ) {
    this.id = `harness-codex-${randomUUID().slice(0, 10)}`;
    this.now = deps.now ?? Date.now;
    this.startedAt = this.now();
    const approvalMode = options.approvalMode ?? 'interactive';
    this.maxTurns = Math.max(
      1,
      options.maxTurns ?? (approvalMode === 'autonomous' ? DEFAULT_AUTONOMOUS_MAX_TURNS : DEFAULT_INTERACTIVE_MAX_TURNS),
    );
    this.approvalHandler = options.approvalHandler ?? (async () => ({
      approved: false,
      reason: 'No approval handler configured for Codex CLI harness session.',
    }));
    if (options.onEvent) {
      this.listeners.add(options.onEvent);
    }
  }

  async initialize(): Promise<void> {
    const timeoutMs = this.deps.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;
    const env = sanitizeHarnessEnvironment('codex', this.deps.baseEnv ?? process.env, {
      ...(this.options.env !== undefined ? { extraEnv: this.options.env } : {}),
    });
    const spawnFn: CodexSpawnFn = this.deps.spawn ?? ((cmd, opts) =>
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
          reason: 'Official Codex CLI app-server stdio JSON-RPC harness',
        },
      }));

    let stage: HostedHarnessErrorStage = 'spawn';
    try {
      const cmd = [this.harness.binaryPath, ...(this.harness.args.length > 0 ? this.harness.args : ['app-server'])];
      this.child = spawnFn(cmd, { cwd: this.options.cwd, env });
      const ownedChild = this.child;
      if (!ownedChild.stdin || !ownedChild.stdout) {
        throw new Error('codex app-server stdio pipes were not available');
      }
      this.stdinSink = ownedChild.stdin as import('bun').FileSink;
      this.stderrTail = drainStderrTail(ownedChild.stderr);
      this.startStdoutReader(ownedChild.stdout as unknown as ReadableStream<Uint8Array>);
      void ownedChild.exited.then((code) => {
        if (this.child !== ownedChild || this.lifetime.signal.aborted) return;
        const stderr = this.stderrTail?.tail();
        const message = stderr
          ? `codex app-server exited (code ${code}): ${stderr}`
          : `codex app-server exited unexpectedly (code ${code})`;
        this.failSession('turn', message);
      }, () => {
        if (this.child === ownedChild && !this.lifetime.signal.aborted) {
          this.failSession('turn', 'codex app-server exited unexpectedly');
        }
      });

      stage = 'initialize';
      await withHandshakeTimeout(
        this.sendRequest('initialize', {
          clientInfo: { name: 'GoodVibes', version: VERSION },
          capabilities: { experimentalApi: true },
        }),
        timeoutMs,
        'codex app-server initialize',
      );
      this.sendNotification('initialized', {});

      stage = 'session';
      const mcpServerNames = this.options.mcpServers ? Object.keys(this.options.mcpServers) : undefined;
      const mcpServerConfigs = this.options.mcpServers && Object.keys(this.options.mcpServers).length > 0
        ? Object.fromEntries(
            Object.entries(this.options.mcpServers).map(([name, spec]) => [
              name,
              spec.type === 'stdio'
                ? {
                    command: spec.command,
                    ...(spec.args !== undefined ? { args: [...spec.args] } : {}),
                    ...(spec.env !== undefined ? { env: { ...spec.env } } : {}),
                  }
                : {
                    url: spec.url,
                    ...(spec.headers !== undefined ? { http_headers: { ...spec.headers } } : {}),
                  },
            ]),
          )
        : undefined;
      const developerInstructions = buildConciseHarnessAppendPrompt({
        cwd: this.options.cwd,
        ...(mcpServerNames !== undefined ? { mcpServerNames } : {}),
        ...(this.options.systemPromptAppend !== undefined ? { extraAppend: this.options.systemPromptAppend } : {}),
      });
      const threadResult = await withHandshakeTimeout(
        this.sendRequest('thread/start', {
          cwd: this.options.cwd,
          ...(this.options.model !== undefined ? { model: this.options.model } : {}),
          approvalPolicy: 'on-request',
          ...(developerInstructions ? { developerInstructions } : {}),
          ...(mcpServerConfigs ? { config: { mcp_servers: mcpServerConfigs } } : {}),
        }),
        timeoutMs,
        'codex app-server thread/start',
      );
      const threadRecord = asRecord(threadResult);
      const threadObj = asRecord(threadRecord?.['thread']);
      this.threadId = asString(threadObj?.['id']) ?? asString(threadRecord?.['threadId']) ?? `thread-${this.id}`;
      this.state = 'idle';
      this.emit({
        type: 'session.started',
        sessionId: this.id,
        harnessId: this.harnessId,
        at: this.now(),
        threadId: this.threadId,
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
    if (this.activeTurn) {
      const turn = this.activeTurn;
      this.activeTurn = null;
      this.activeTurnId = undefined;
      turn.reject(err);
    }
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
      throw new Error('codex app-server stdin is closed');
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
        `codex app-server NDJSON message exceeded maximum line length of ${MAX_ACP_NDJSON_LINE_CHARS} characters`,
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
        // Stream ended or child terminated; exit handler handles state.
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

    // 1. Response to a client-initiated JSON-RPC request
    if (hasId && !method) {
      const id = typeof msg['id'] === 'number' ? msg['id'] : Number(msg['id']);
      const pending = this.pendingRequests.get(id);
      if (!pending) return;
      this.pendingRequests.delete(id);
      const errObj = asRecord(msg['error']);
      if (errObj) {
        const message = asString(errObj['message']) ?? `codex app-server error on ${pending.method}`;
        pending.reject(new Error(message));
      } else {
        pending.resolve(msg['result']);
      }
      return;
    }

    // 2. Server-initiated JSON-RPC request (approvals / user input)
    if (hasId && method) {
      const id = msg['id'] as number | string;
      const params = asRecord(msg['params']) ?? {};
      void this.handleServerRequest(id, method, params);
      return;
    }

    // 3. Server-initiated JSON-RPC notification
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
    const isApprovalMethod = method === 'item/commandExecution/requestApproval'
      || method === 'item/fileChange/requestApproval'
      || method === 'item/permissions/requestApproval'
      || method === 'item/tool/requestUserInput';

    if (!isApprovalMethod) {
      try {
        this.sendErrorResponse(id, -32601, `Unsupported server request method: ${method}`);
      } catch {
        // Child stdin already closed.
      }
      return;
    }

    const request = describeCodexApprovalRequest(method, params, this.id, this.options.cwd);
    const approvalKey = `${request.requestId}:${++this.approvalSeq}`;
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
      requestId: request.requestId,
      decision,
    });

    if (this.lifetime.signal.aborted) return;

    try {
      if (method === 'item/tool/requestUserInput') {
        const questions = Array.isArray(params['questions']) ? params['questions'] : [];
        const answers: Record<string, { readonly answers: readonly string[] }> = {};
        for (const q of questions) {
          const rec = asRecord(q);
          const qId = asString(rec?.['id']);
          if (qId) {
            answers[qId] = { answers: [decision.approved ? 'yes' : 'no'] };
          }
        }
        this.sendResponse(id, { answers });
        return;
      }
      this.sendResponse(id, { decision: mapCodexDecision(decision) });
    } catch {
      // Child already closed.
    }
  }

  private handleNotification(method: string, params: Record<string, unknown>): void {
    if (method === 'item/agentMessage/delta') {
      const delta = asString(params['delta']);
      if (!delta) return;
      if (this.activeTurn && !this.activeTurn.outputTruncated) {
        const room = OUTPUT_CAP_CHARS - this.activeTurn.output.length;
        if (room <= 0) {
          this.activeTurn.outputTruncated = true;
        } else if (delta.length <= room) {
          this.activeTurn.output += delta;
        } else {
          this.activeTurn.output += delta.slice(0, room);
          this.activeTurn.outputTruncated = true;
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

    if (method === 'item/started') {
      const item = asRecord(params['item']);
      const itemType = asString(item?.['type']);
      if (!item || !itemType || itemType === 'agentMessage') return;
      const toolCallId = asString(item['id']);
      const summary = asString(item['command']) ?? asString(item['title']) ?? itemType;
      this.emit({
        type: 'tool.started',
        sessionId: this.id,
        harnessId: this.harnessId,
        at: this.now(),
        toolName: itemType,
        ...(toolCallId !== undefined ? { toolCallId } : {}),
        summary,
      });
      return;
    }

    if (method === 'item/completed') {
      const item = asRecord(params['item']);
      const itemType = asString(item?.['type']);
      if (!item || !itemType || itemType === 'agentMessage') return;
      const toolCallId = asString(item['id']);
      const status = asString(item['status']);
      this.emit({
        type: 'tool.completed',
        sessionId: this.id,
        harnessId: this.harnessId,
        at: this.now(),
        toolName: itemType,
        ...(toolCallId !== undefined ? { toolCallId } : {}),
        ok: status !== 'failed' && status !== 'declined',
      });
      return;
    }

    if (method === 'thread/tokenUsage/updated') {
      const usage = asRecord(params['tokenUsage']) ?? asRecord(params['usage']) ?? params;
      const last = asRecord(usage['last']) ?? usage;
      const inputTokens = asNumber(last['inputTokens'] ?? last['input_tokens']);
      const outputTokens = asNumber(last['outputTokens'] ?? last['output_tokens']);
      const cacheReadTokens = asNumber(last['cachedInputTokens'] ?? last['cache_read_tokens']);
      this.emit({
        type: 'usage.updated',
        sessionId: this.id,
        harnessId: this.harnessId,
        at: this.now(),
        ...(inputTokens !== undefined ? { inputTokens } : {}),
        ...(outputTokens !== undefined ? { outputTokens } : {}),
        ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
      });
      return;
    }

    if (method === 'turn/completed') {
      const turnRecord = asRecord(params['turn']) ?? params;
      const turnId = asString(turnRecord['id']) ?? asString(params['turnId']) ?? this.activeTurnId;
      const status = asString(turnRecord['status']) ?? 'completed';
      const errObj = asRecord(turnRecord['error']) ?? asRecord(params['error']);
      const errMessage = asString(errObj?.['message']) ?? asString(params['message']);

      const active = this.activeTurn;
      this.activeTurn = null;
      this.activeTurnId = undefined;
      this.clearTurnAbort(false);
      if (this.state !== 'stopped' && this.state !== 'failed') {
        this.state = 'idle';
      }

      if (status === 'failed' || errMessage) {
        const message = errMessage ?? 'Codex turn failed.';
        if (isRateLimitOrQuotaError(message)) {
          this.emit({
            type: 'rate.limited',
            sessionId: this.id,
            harnessId: this.harnessId,
            at: this.now(),
            message,
          });
        }
        this.emit({
          type: 'session.error',
          sessionId: this.id,
          harnessId: this.harnessId,
          at: this.now(),
          stage: 'turn',
          message,
        });
        active?.reject(new Error(message));
        return;
      }

      const rawOutput = active?.output ?? '';
      const output = active?.outputTruncated
        ? `${rawOutput}\n[output truncated at ${OUTPUT_CAP_CHARS} characters]`
        : rawOutput;
      this.emit({
        type: 'turn.completed',
        sessionId: this.id,
        harnessId: this.harnessId,
        at: this.now(),
        ...(turnId !== undefined ? { turnId } : {}),
        output,
        stopReason: status,
      });
      active?.resolve({
        output,
        stopReason: status,
        ...(turnId !== undefined ? { turnId } : {}),
      });
    }
  }

  async prompt(text: string): Promise<HostedHarnessTurnResult> {
    if (!this.threadId || !this.child) {
      throw new Error('Codex CLI harness session is not initialized.');
    }
    if (this.state === 'stopped' || this.state === 'failed') {
      throw new Error(`Codex CLI harness session is ${this.state}.`);
    }
    if (this.activeTurn) {
      throw new Error('Codex CLI harness session already has an active turn.');
    }
    if (this.turnCount >= this.maxTurns) {
      throw new Error(`Codex CLI harness session reached its maxTurns cap (${this.maxTurns}).`);
    }

    this.turnCount += 1;
    this.state = 'running';
    this.beginTurnAbort();

    let resolveTurn!: (result: HostedHarnessTurnResult) => void;
    let rejectTurn!: (error: Error) => void;
    const turnPromise = new Promise<HostedHarnessTurnResult>((resolve, reject) => {
      resolveTurn = resolve;
      rejectTurn = reject;
    });
    turnPromise.catch(() => {});
    this.activeTurn = {
      output: '',
      outputTruncated: false,
      resolve: resolveTurn,
      reject: rejectTurn,
    };

    try {
      const startResult = await this.sendRequest('turn/start', {
        threadId: this.threadId,
        cwd: this.options.cwd,
        input: [{ type: 'text', text }],
        ...(this.options.model !== undefined ? { model: this.options.model } : {}),
      });
      const rec = asRecord(startResult);
      const turnObj = asRecord(rec?.['turn']);
      const turnId = asString(turnObj?.['id']) ?? asString(rec?.['turnId']) ?? `codex-turn-${this.turnCount}`;
      this.activeTurnId = turnId;
      this.emit({
        type: 'turn.started',
        sessionId: this.id,
        harnessId: this.harnessId,
        at: this.now(),
        turnId,
        prompt: text,
      });
      return await turnPromise;
    } catch (error) {
      if (this.activeTurn) {
        this.activeTurn = null;
        this.activeTurnId = undefined;
      }
      this.clearTurnAbort(false);
      if (this.isLive()) {
        this.state = 'idle';
      }
      throw error;
    }
  }

  steer(text: string): { readonly queued: true } | { readonly queued: false; readonly reason: string } {
    if (this.state === 'stopped' || this.state === 'failed') {
      return { queued: false, reason: `Codex CLI harness session is ${this.state}.` };
    }
    if (this.activeTurn) {
      return { queued: false, reason: 'Codex CLI harness session already has an active turn.' };
    }
    if (this.turnCount >= this.maxTurns) {
      return { queued: false, reason: `Codex CLI harness session reached its maxTurns cap (${this.maxTurns}).` };
    }
    void this.prompt(text).catch(() => {
      // Recorded and emitted by prompt/turn handler.
    });
    return { queued: true };
  }

  async interrupt(): Promise<boolean> {
    if (!this.threadId || !this.activeTurnId || !this.child) return false;
    this.turnAbort?.abort();
    try {
      await this.sendRequest('turn/interrupt', {
        threadId: this.threadId,
        turnId: this.activeTurnId,
      });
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
    if (this.threadId && this.activeTurnId && this.stdinSink) {
      const interruptTimeoutMs = Math.min(
        this.deps.handshakeTimeoutMs ?? DEFAULT_STOP_INTERRUPT_TIMEOUT_MS,
        DEFAULT_STOP_INTERRUPT_TIMEOUT_MS,
      );
      try {
        await withHandshakeTimeout(
          this.sendRequest('turn/interrupt', {
            threadId: this.threadId,
            turnId: this.activeTurnId,
          }),
          interruptTimeoutMs,
          'codex app-server turn/interrupt',
        );
      } catch {
        // Best-effort interrupt before teardown (ignore timeout/error).
      }
    }
    const stoppedErr = new Error('Codex CLI harness session stopped.');
    for (const pending of this.pendingRequests.values()) {
      pending.reject(stoppedErr);
    }
    this.pendingRequests.clear();
    if (this.activeTurn) {
      const turn = this.activeTurn;
      this.activeTurn = null;
      this.activeTurnId = undefined;
      turn.reject(stoppedErr);
    }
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
