import { randomUUID } from 'node:crypto';
import type { DriverId, DriverStatusRecord } from '@goodvibes/contracts';
import {
  buildAcpHarnessEnv,
  buildClaudeHarnessEnv,
  createStderrRingBuffer,
  drainStream,
  extractHarnessApprovalTargets,
  formatHandoffPrefix,
  isAntigravityBinaryPath,
  isPausedAntigravityCommand,
  NdjsonLineBuffer,
  redactLocalText,
  resolveHarnessBinary,
  resolveHarnessSandboxBinds,
  type AgentDriver,
  type DriverApprovalRequest,
  type DriverSession,
  type DriverSessionOptions,
  type DriverTurnCallbacks,
  type DriverTurnResult,
} from '@goodvibes/driver-core';
import { spawnContainedProcess, stopChildGracefully, type SpawnSandboxPolicy } from '@goodvibes/sandbox';
import { acpChildEnvironment } from './connection-party.ts';
import { AcpHostError, parseAcpAgentCommandEnv } from './manager.ts';
import { AcpPermissionWire } from './permission-wire.ts';
import {
  ACP_CHILD_FORCED_EXIT_MS,
  ACP_CHILD_GRACE_MS,
  ACP_HANDSHAKE_TIMEOUT_MS,
  ACP_PROTOCOL_VERSION,
  extractAcpPlainText,
  mapAcpKindToRiskClass,
  mapAcpUsage,
  MAX_ACP_NDJSON_LINE_CHARS,
  MAX_ACP_OUTPUT_BYTES,
  messageChunkText,
  permissionOutcomeFor,
  wellFormedPermissionOptions,
  type AcpPermissionResponseResult,
} from './protocol.ts';
import { runnerCeilingRefusal, type AcpRunnerCeilingTask } from './runner-ceiling.ts';

export {
  ACP_CHILD_FORCED_EXIT_MS,
  ACP_CHILD_GRACE_MS,
  ACP_HANDSHAKE_TIMEOUT_MS,
  ACP_PROTOCOL_VERSION,
  extractAcpPlainText,
  mapAcpKindToRiskClass,
  mapAcpUsage,
  mapPermissionOutcome,
  MAX_ACP_NDJSON_LINE_CHARS,
  MAX_ACP_OUTPUT_BYTES,
  messageChunkText,
  PERMISSION_OPTIONS,
  permissionOutcomeFor,
  wellFormedPermissionOptions,
  type AcpPermissionOption,
  type AcpPermissionOptionKind,
  type AcpPermissionResponseResult,
} from './protocol.ts';
export {
  AcpPermissionWire,
  MAX_PENDING_PERMISSION_ASKS,
  type AcpPermissionHandle,
  type AcpPermissionWireOptions,
  type AcpPermissionWriteResult,
  type AcpWireScope,
} from './permission-wire.ts';
export {
  ACP_KIND_TOOLS,
  ACP_PATH_INPUT_KEYS,
  runnerCeilingRefusal,
  type AcpRunnerCeilingTask,
  type AcpToolCallCeilingInput,
} from './runner-ceiling.ts';
export {
  ACP_STARTED_FOR_ENV,
  acpChildEnvironment,
  acpConnectionParty,
} from './connection-party.ts';
export {
  createAcpStdioHost,
  type AcpHostPermissionRequest,
  type AcpHostToolUpdate,
  type AcpHostTurnHandler,
  type AcpPromptOutcome,
  type AcpStdioHostHandle,
} from './agent.ts';
export {
  ACP_HOST_ERROR_STAGES,
  AcpHostError,
  AcpHostService,
  AcpManager,
  getDefaultAcpAgentCommand,
  HOSTED_ACP_STATES,
  parseAcpAgentCommandEnv,
  registerSelfAcpAgentCommand,
  type AcpHostErrorStage,
  type AcpSubagentTaskRequest,
  type HostedAcpSessionEntry,
  type HostedAcpState,
} from './manager.ts';

export interface AcpSubprocessLike {
  readonly pid?: number | undefined;
  readonly stdin: { write(data: string | Uint8Array): unknown; flush?: () => unknown; end?: () => unknown };
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr?: ReadableStream<Uint8Array> | undefined;
  readonly exited: Promise<number>;
  kill(signal?: number | NodeJS.Signals): void;
}

export type AcpSpawnFn = (
  cmd: readonly string[],
  opts: { readonly cwd: string; readonly env: Record<string, string> },
) => AcpSubprocessLike;

export interface AcpDriverOptions {
  readonly id?: DriverId | undefined;
  readonly displayName?: string | undefined;
  readonly command?: readonly string[] | undefined;
  readonly extraEnv?: Record<string, string> | undefined;
  readonly extraStripEnv?: readonly string[] | undefined;
  readonly buildEnv?: ((baseEnv: NodeJS.ProcessEnv, partyEnv: Record<string, string>) => Record<string, string>) | undefined;
  readonly spawnImpl?: AcpSpawnFn | undefined;
  readonly sandboxPolicy?: SpawnSandboxPolicy | undefined;
  readonly runnerCeiling?: AcpRunnerCeilingTask | undefined;
  readonly handshakeTimeoutMs?: number | undefined;
  readonly e2eTestingPaused?: boolean | undefined;
  readonly testingNote?: string | undefined;
  readonly beforeStart?: ((options: DriverSessionOptions) => Promise<void> | void) | undefined;
}

interface PendingReq {
  readonly resolve: (val: unknown) => void;
  readonly reject: (err: Error) => void;
  readonly timer?: ReturnType<typeof setTimeout> | undefined;
  readonly onSettle?: (() => void) | undefined;
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

/**
 * Full Agent Client Protocol (ACP) stdio NDJSON JSON-RPC 2.0 client driver:
 * - Spawns through `@goodvibes/sandbox`'s `spawnContainedProcess` (OS `bwrap`/Seatbelt containment)
 * - Enforces `AcpPermissionWire` synchronous pre-write fence & deterministic `runnerCeilingRefusal`
 * - Validates permission options strictly via `wellFormedPermissionOptions` + `permissionOutcomeFor`
 * - Supports `initialize` (15s timeout), optional `authenticate`, `session/resume` fallback to `session/new`,
 *   `session/set_config_option` (`model` + `thought_level`) + fallback `session/set_model`,
 *   `agent_thought_chunk`, `tool_call`/`tool_call_update`, bounded 64 KiB output capture,
 *   and `stopChildGracefully` teardown.
 */
export class AcpAgentDriver implements AgentDriver {
  readonly id: DriverId;
  readonly displayName: string;
  readonly e2eTestingPaused?: boolean | undefined;
  readonly testingNote?: string | undefined;
  readonly capabilities = {
    streaming: true,
    tools: true,
    steer: false,
    rollback: false,
    usageProbe: false,
  } as const;

  constructor(private readonly options: AcpDriverOptions = {}) {
    this.id = options.id ?? 'acp';
    this.displayName = options.displayName ?? 'ACP Agent';
    this.e2eTestingPaused = options.e2eTestingPaused;
    this.testingNote = options.testingNote;
  }

  protected resolveCommand(): readonly string[] {
    if (this.options.command && this.options.command.length > 0) {
      return this.options.command;
    }
    const fromEnv = parseAcpAgentCommandEnv(
      process.env['ACP_AGENT_CMD'] ?? process.env['GOODVIBES_ACP_COMMAND'],
    );
    return fromEnv && fromEnv.length > 0 ? fromEnv : ['acp'];
  }

  async probeStatus(): Promise<DriverStatusRecord> {
    const cmd = this.resolveCommand();
    const bin = cmd[0] ?? 'acp';
    const found = this.options.spawnImpl
      ? bin
      : resolveHarnessBinary(bin, { allowPausedAntigravity: false });
    return {
      id: this.id,
      displayName: this.displayName,
      installed: Boolean(found),
      authenticated: Boolean(found),
      ...(found ? { binaryPath: found } : {}),
      ...(this.e2eTestingPaused !== undefined ? { e2eTestingPaused: this.e2eTestingPaused } : {}),
      ...(this.testingNote !== undefined ? { testingNote: this.testingNote } : {}),
      models: [],
      capabilities: this.capabilities,
    };
  }

  async startSession(sessionOpts: DriverSessionOptions): Promise<DriverSession> {
    await this.options.beforeStart?.(sessionOpts);
    const cmd = this.resolveCommand();
    const partyEnv = sessionOpts.turnInputParty
      ? acpChildEnvironment(sessionOpts.turnInputParty, this.options.extraEnv ?? {})
      : (this.options.extraEnv ?? {});
    const baseEnv = this.options.buildEnv
      ? this.options.buildEnv(process.env, partyEnv)
      : sessionOpts.claudeConfigDir?.trim()
        ? buildClaudeHarnessEnv(process.env, {
            claudeConfigDir: sessionOpts.claudeConfigDir,
            extraOverrides: partyEnv,
          })
        : buildAcpHarnessEnv(process.env, partyEnv);
    if (this.options.extraStripEnv) {
      const stripUpper = new Set(this.options.extraStripEnv.map((k) => k.toUpperCase()));
      for (const k of Object.keys(baseEnv)) {
        if (stripUpper.has(k.toUpperCase())) delete baseEnv[k];
      }
    }
    if (!this.options.spawnImpl && cmd[0] && isPausedAntigravityCommand(cmd[0], baseEnv, sessionOpts.cwd)) {
      throw new AcpHostError(
        'spawn',
        `Refusing to spawn paused Antigravity binary "${cmd[0]}" via ACP until Google clarifies its Terms of Service and Acceptable Use Policy.`,
      );
    }

    let proc: AcpSubprocessLike;
    try {
      if (this.options.spawnImpl) {
        proc = this.options.spawnImpl(cmd, { cwd: sessionOpts.cwd, env: baseEnv });
      } else {
        const binds = resolveHarnessSandboxBinds(this.id, { env: baseEnv, claudeConfigDir: sessionOpts.claudeConfigDir });
        const handle = spawnContainedProcess(cmd, {
          cwd: sessionOpts.cwd,
          env: baseEnv,
          sandboxPolicy: sessionOpts.sandboxPolicy ?? this.options.sandboxPolicy ?? 'contain',
          boundary: 'host-allowed',
          isolateNetwork: false,
          extraRoBinds: binds.extraRoBinds,
          extraRwBinds: binds.extraRwBinds,
        });
        if (!handle.stdin || !handle.stdout) {
          try { handle.kill(); } catch { /* ignore */ }
          throw new Error(`ACP driver "${this.id}" failed to open stdio pipes`);
        }
        proc = {
          pid: handle.pid,
          stdin: handle.stdin,
          stdout: handle.stdout,
          stderr: handle.stderr,
          exited: handle.exited,
          kill: (sig) => handle.kill(sig),
        };
      }
    } catch (err) {
      throw new AcpHostError('spawn', err instanceof Error ? err.message : String(err), err);
    }

    const handshakeTimeoutMs = Math.max(500, this.options.handshakeTimeoutMs ?? ACP_HANDSHAKE_TIMEOUT_MS);
    const permissionWire = new AcpPermissionWire();
    const stderrRing = createStderrRingBuffer();
    let nextId = 1;
    let closed = false;
    let stopping = false;
    let disconnected = false;
    let acpSessionId = '';
    const pending = new Map<number, PendingReq>();
    let activeCallbacks: DriverTurnCallbacks | null = null;
    let activeTurnSignal: AbortSignal | null = null;
    let activeOutput = '';
    let outputTruncated = false;
    let pendingAbortedPrompts = 0;

    const disconnectSuffix = (): string => {
      const tail = stderrRing.tail();
      return tail ? ` (stderr: ${tail})` : '';
    };

    const writeMsg = (payload: Record<string, unknown>): { readonly ok: true } | { readonly ok: false; readonly error: Error } => {
      if (closed || disconnected) {
        return {
          ok: false,
          error: disconnected && !closed && !stopping
            ? new AcpHostError('session', `ACP driver "${this.id}" disconnected${disconnectSuffix()}`)
            : new AcpHostError('session', `ACP session "${sessionOpts.sessionId}" is closed`),
        };
      }
      try {
        proc.stdin.write(`${JSON.stringify(payload)}\n`);
        return { ok: true };
      } catch (err) {
        const writeErr = err instanceof Error ? err : new Error(String(err));
        stderrRing.append(`stdin write failed: ${writeErr.message}`);
        return { ok: false, error: writeErr };
      }
    };

    const request = (
      method: string,
      params: unknown,
      timeoutMs?: number,
      onSettle?: () => void,
      allowWhileStopping?: boolean,
    ): Promise<unknown> => {
      if (closed || disconnected || (stopping && !allowWhileStopping)) {
        onSettle?.();
        if (disconnected && !closed && !stopping) {
          return Promise.reject(new AcpHostError('session', `ACP driver "${this.id}" disconnected${disconnectSuffix()}`));
        }
        return Promise.reject(new AcpHostError('session', `ACP session "${sessionOpts.sessionId}" is closed`));
      }
      const id = nextId++;
      return new Promise<unknown>((resolve, reject) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        if (timeoutMs && timeoutMs > 0) {
          timer = setTimeout(() => {
            if (pending.delete(id)) {
              onSettle?.();
              reject(new Error(`ACP request "${method}" timed out after ${timeoutMs}ms`));
            }
          }, timeoutMs);
          (timer as unknown as { unref?: () => void }).unref?.();
        }
        pending.set(id, { resolve, reject, timer, onSettle });
        const writeRes = writeMsg({ jsonrpc: '2.0', id, method, params });
        if (!writeRes.ok && pending.delete(id)) {
          if (timer) clearTimeout(timer);
          onSettle?.();
          reject(writeRes.error);
        }
      });
    };

    const handleServerRequest = async (id: number | string, method: string, params: Record<string, unknown>): Promise<void> => {
      if (method === 'session/request_permission' || method === 'request_permission') {
        const reqSessionId = typeof params['sessionId'] === 'string' && params['sessionId'].trim()
          ? params['sessionId'].trim()
          : undefined;
        if (reqSessionId && acpSessionId && reqSessionId !== acpSessionId) {
          writeMsg({ jsonrpc: '2.0', id, result: { outcome: { outcome: 'cancelled' } } });
          return;
        }
        const toolCall = asRecord(params['toolCall']);
        const toolCallId = typeof toolCall?.['toolCallId'] === 'string' && toolCall['toolCallId'].trim()
          ? toolCall['toolCallId'].trim()
          : undefined;
        // Observe synchronously BEFORE any await (AcpPermissionWire single-incarnation handle)
        const permHandle = permissionWire.observeIncoming(id, toolCallId);

        // Capture active turn callbacks & signal SYNCHRONOUSLY BEFORE any await so stale/replaced turns can never authorize late replies
        const expectedCallbacks = activeCallbacks;
        const turnSignal = activeTurnSignal;
        const effectiveSignal = turnSignal ? AbortSignal.any([permHandle.signal, turnSignal]) : permHandle.signal;

        let response: AcpPermissionResponseResult;
        try {
          const optionsList = wellFormedPermissionOptions(params['options']);
          if (pendingAbortedPrompts > 0 || !expectedCallbacks || !optionsList || effectiveSignal.aborted) {
            response = { outcome: { outcome: 'cancelled' } };
          } else {
            const acpKind = typeof toolCall?.['kind'] === 'string' ? toolCall['kind'] : undefined;
            const title = typeof toolCall?.['title'] === 'string' && toolCall['title'].trim()
              ? toolCall['title'].trim()
              : (acpKind ?? 'acp_tool');
            // Pass raw `rawInput` and `locations` UNMODIFIED into `runnerCeilingRefusal` so non-plain
            // rawInput / non-array locations fail closed instead of being silently coerced to undefined.
            const rawInputUnknown = toolCall?.['rawInput'];
            const locationsUnknown = toolCall?.['locations'];

            // 1. Deterministic runner ceiling check (tools + canonicalized writeScope) BEFORE asking owner/Jev
            const ceilingRefusal = this.options.runnerCeiling
              ? runnerCeilingRefusal(this.options.runnerCeiling, {
                kind: acpKind,
                title,
                locations: locationsUnknown as readonly unknown[] | undefined,
                rawInput: rawInputUnknown,
              })
              : null;

            if (ceilingRefusal) {
              response = permissionOutcomeFor(optionsList, { approved: false, scope: 'once' });
            } else if (!expectedCallbacks) {
              response = { outcome: { outcome: 'cancelled' } };
            } else {
              const rawInput = asRecord(rawInputUnknown) ?? undefined;
              const locations = Array.isArray(locationsUnknown) ? locationsUnknown : undefined;
              const callId = toolCallId ?? randomUUID();
              const baseRiskClass = mapAcpKindToRiskClass(acpKind);
              const extracted = extractHarnessApprovalTargets({
                toolName: title,
                riskClass: baseRiskClass,
                acpKind,
                rawInput,
              });
              let unverifiableReason = extracted.unverifiableReason;
              if (rawInputUnknown !== undefined && !rawInput) {
                unverifiableReason = 'ACP toolCall.rawInput is not a plain object';
              }
              const targetPaths: string[] = [...extracted.targetPaths];
              if (locations) {
                for (const loc of locations) {
                  if (typeof loc === 'string' && !targetPaths.includes(loc)) targetPaths.push(loc);
                  else {
                    const lr = asRecord(loc);
                    if (typeof lr?.['path'] === 'string' && !targetPaths.includes(lr['path'])) targetPaths.push(lr['path']);
                    if (typeof lr?.['uri'] === 'string' && !targetPaths.includes(lr['uri'])) targetPaths.push(lr['uri']);
                  }
                }
              }
              const effectiveRiskClass = extracted.commands.length > 0 ? 'exec' : baseRiskClass;
              const approvalReq: DriverApprovalRequest = {
                callId,
                toolName: title,
                riskClass: effectiveRiskClass,
                summary: redactLocalText(`ACP ${title}`),
                kind: (effectiveRiskClass === 'exec' ? 'command' : (acpKind === 'edit' || acpKind === 'delete' || acpKind === 'move') ? 'file-change' : 'tool') as 'command' | 'file-change' | 'tool',
                acpKind,
                command: extracted.primaryCommand,
                ...(targetPaths.length > 0 ? { targetPaths } : {}),
                rawInput,
                ...(unverifiableReason ? { unverifiableReason } : {}),
                signal: effectiveSignal,
              };
              const detailed = expectedCallbacks.onApprovalDetailed
                ? await expectedCallbacks.onApprovalDetailed(approvalReq, effectiveSignal)
                : { approved: await expectedCallbacks.onApproval(approvalReq, effectiveSignal), scope: 'once' as const };
              response = effectiveSignal.aborted || closed || stopping || activeCallbacks !== expectedCallbacks
                ? { outcome: { outcome: 'cancelled' } }
                : permissionOutcomeFor(optionsList, detailed);
            }
          }
        } catch {
          response = { outcome: { outcome: 'cancelled' } };
        }

        permHandle.bindDecision(
          response,
          () => !closed && !stopping && !effectiveSignal.aborted && activeCallbacks === expectedCallbacks,
        );
        permHandle.write(writeMsg, response);
        return;
      }
      writeMsg({ jsonrpc: '2.0', id, error: { code: -32601, message: `Unsupported client method: ${method}` } });
    };

    const handleNotification = (method: string, params: Record<string, unknown>): void => {
      if (pendingAbortedPrompts > 0 || method !== 'session/update' || !activeCallbacks) return;
      const notifSessionId = typeof params['sessionId'] === 'string' && params['sessionId'].trim()
        ? params['sessionId'].trim()
        : undefined;
      if (notifSessionId && acpSessionId && notifSessionId !== acpSessionId) return;
      const update = asRecord(params['update']) ?? params;
      const kind = String(update['sessionUpdate'] ?? update['type'] ?? '');
      if (kind === 'agent_message_chunk') {
        const text = messageChunkText(update);
        if (text) {
          if (activeOutput.length + text.length <= MAX_ACP_OUTPUT_BYTES) {
            activeOutput += text;
          } else if (!outputTruncated) {
            const rem = Math.max(0, MAX_ACP_OUTPUT_BYTES - activeOutput.length);
            if (rem > 0) activeOutput += text.slice(0, rem);
            outputTruncated = true;
          }
          activeCallbacks.onDelta(text);
        }
      } else if (kind === 'agent_thought_chunk') {
        const thought = messageChunkText(update);
        if (thought) {
          activeCallbacks.onThinkingDelta?.(thought);
        }
      } else if (kind === 'tool_call' || kind === 'tool_call_update') {
        const callId = String(update['toolCallId'] ?? randomUUID());
        const rawTitle = typeof update['title'] === 'string' && update['title'].trim()
          ? update['title'].trim()
          : 'Tool activity';
        const title = redactLocalText(rawTitle).slice(0, 200);
        const status = String(update['status'] ?? 'in_progress').trim().toLowerCase();
        const extractedDetail = extractAcpPlainText(update['error'])
          || extractAcpPlainText(update['content'])
          || extractAcpPlainText(update['rawOutput']);
        const detailText = extractedDetail ? redactLocalText(extractedDetail).slice(0, 200) : undefined;
        if (status === 'completed') {
          activeCallbacks.onToolResult(callId, 'done', detailText ?? title);
        } else if (status === 'failed' || status === 'error') {
          activeCallbacks.onToolResult(callId, 'error', detailText ?? title, detailText ?? 'Tool failed');
        } else if (status === 'cancelled' || status === 'canceled' || status === 'declined' || status === 'aborted') {
          activeCallbacks.onToolResult(callId, 'cancelled', detailText ?? title);
        } else {
          activeCallbacks.onToolCall({
            callId,
            toolName: String(update['kind'] ?? 'tool'),
            label: title,
            status: 'running',
            startedAt: Date.now(),
          });
        }
      }
    };

    const readLoop = async (): Promise<void> => {
      const reader = proc.stdout.getReader();
      const decoder = new TextDecoder();
      const lineBuf = new NdjsonLineBuffer(MAX_ACP_NDJSON_LINE_CHARS);
      const processLine = (line: string): void => {
        let parsed: unknown;
        try {
          parsed = JSON.parse(line);
        } catch {
          return;
        }
        const msg = asRecord(parsed);
        if (!msg) return;
        const id = msg['id'];
        const method = typeof msg['method'] === 'string' ? msg['method'] : undefined;
        if (method && (typeof id === 'number' || typeof id === 'string')) {
          void handleServerRequest(id, method, asRecord(msg['params']) ?? {});
        } else if (method) {
          handleNotification(method, asRecord(msg['params']) ?? {});
        } else if (typeof id === 'number') {
          const p = pending.get(id);
          if (p) {
            pending.delete(id);
            if (p.timer) clearTimeout(p.timer);
            const err = asRecord(msg['error']);
            p.onSettle?.();
            if (err) p.reject(new Error(String(err['message'] ?? 'ACP error')));
            else p.resolve(msg['result']);
          }
        }
      };
      try {
        while (!closed) {
          const { value, done } = await reader.read();
          if (done) {
            const tailText = decoder.decode();
            if (tailText) {
              for (const line of lineBuf.push(tailText)) processLine(line);
            }
            for (const line of lineBuf.flush()) processLine(line);
            break;
          }
          if (!value) continue;
          for (const line of lineBuf.push(decoder.decode(value, { stream: true }))) {
            processLine(line);
          }
        }
      } catch (err) {
        stderrRing.append(err instanceof Error ? err.message : String(err));
      } finally {
        disconnected = true;
        reader.releaseLock();
        permissionWire.dispose('ACP process stdout closed');
        const suffix = disconnectSuffix();
        for (const p of pending.values()) {
          if (p.timer) clearTimeout(p.timer);
          p.onSettle?.();
          p.reject(new Error(`ACP driver "${this.id}" exited${suffix}`));
        }
        pending.clear();
      }
    };

    let handoffPrefix = formatHandoffPrefix(sessionOpts);
    void drainStream(proc.stderr, stderrRing);
    void readLoop();

    const cleanupOnStartupError = async (): Promise<void> => {
      closed = true;
      permissionWire.dispose('ACP startup failed');
      await stopChildGracefully(proc, { graceMs: ACP_CHILD_GRACE_MS, forcedExitMs: ACP_CHILD_FORCED_EXIT_MS });
    };

    let initResult: Record<string, unknown> | null = null;
    try {
      initResult = asRecord(await request('initialize', {
        protocolVersion: ACP_PROTOCOL_VERSION,
        clientInfo: { name: 'GoodVibes', version: '4.0.0-alpha.1' },
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      }, handshakeTimeoutMs));

      // Authenticate if agent advertises `oauth-personal` auth method (propagate auth errors)
      const authMethods = Array.isArray(initResult?.['authMethods']) ? initResult['authMethods'] : [];
      if (authMethods.length > 0) {
        const oauthMethod = authMethods
          .map((m) => asRecord(m))
          .find((m) => m?.['id'] === 'oauth-personal');
        if (oauthMethod) {
          await request('authenticate', { methodId: 'oauth-personal' }, handshakeTimeoutMs);
        }
      }
    } catch (err) {
      await cleanupOnStartupError();
      throw new AcpHostError('initialize', err instanceof Error ? err.message : String(err), err);
    }

    try {
      const acpMcpServers: Array<Record<string, unknown>> = [];
      for (const s of sessionOpts.mcpServers ?? []) {
        if (s.url) {
          acpMcpServers.push({
            name: s.id,
            type: 'http',
            url: s.url,
            headers: Object.entries(s.headers ?? {}).map(([name, value]) => ({ name, value })),
          });
        } else if (s.command && s.command.length > 0 && s.command[0]) {
          acpMcpServers.push({
            name: s.id,
            command: s.command[0],
            args: s.command.slice(1),
            env: Object.entries(s.env ?? {}).map(([name, value]) => ({ name, value })),
          });
        }
      }

      // Attempt session/resume when resumeSessionId is supplied; fall back cleanly to session/new
      let sessionCreated: Record<string, unknown> | null = null;
      if (sessionOpts.resumeSessionId) {
        try {
          sessionCreated = asRecord(await request('session/resume', {
            sessionId: sessionOpts.resumeSessionId,
            cwd: sessionOpts.cwd,
            mcpServers: acpMcpServers,
          }, handshakeTimeoutMs));
        } catch (err) {
          if (closed || stopping || disconnected) throw err;
          sessionCreated = null;
        }
      }
      if (!sessionCreated) {
        sessionCreated = asRecord(await request('session/new', {
          cwd: sessionOpts.cwd,
          mcpServers: acpMcpServers,
        }, handshakeTimeoutMs));
      }
      acpSessionId = String(sessionCreated?.['sessionId'] ?? sessionOpts.resumeSessionId ?? sessionOpts.sessionId);

      if (sessionOpts.model) {
        try {
          await request('session/set_config_option', {
            sessionId: acpSessionId,
            configId: 'model',
            value: sessionOpts.model,
          }, handshakeTimeoutMs);
        } catch (err) {
          if (closed || stopping || disconnected) throw err;
          await request('session/set_model', {
            sessionId: acpSessionId,
            modelId: sessionOpts.model,
          }, handshakeTimeoutMs).catch((fallbackErr) => {
            if (closed || stopping || disconnected) throw fallbackErr;
          });
        }
      }

      if (sessionOpts.reasoningEffort && sessionOpts.reasoningEffort !== 'none') {
        await request('session/set_config_option', {
          sessionId: acpSessionId,
          configId: 'thought_level',
          value: sessionOpts.reasoningEffort,
        }, handshakeTimeoutMs).catch((err) => {
          if (closed || stopping || disconnected) throw err;
        });
      }

      if (disconnected) {
        throw new Error(`ACP driver "${this.id}" disconnected during startup${disconnectSuffix()}`);
      }
    } catch (err) {
      await cleanupOnStartupError();
      throw new AcpHostError('session', err instanceof Error ? err.message : String(err), err);
    }

    let turnInFlight = false;
    let turnsCompleted = 0;
    let stopPromise: Promise<void> | null = null;

    return {
      driverId: this.id,
      sessionId: sessionOpts.sessionId,
      sendTurn: async (prompt: string, callbacks: DriverTurnCallbacks, signal: AbortSignal): Promise<DriverTurnResult> => {
        if (closed || stopping || disconnected) {
          throw new AcpHostError(
            'prompt',
            disconnected && !closed && !stopping
              ? `ACP driver "${this.id}" disconnected${disconnectSuffix()}`
              : `ACP session "${sessionOpts.sessionId}" is already closed`,
          );
        }
        if (turnInFlight) {
          throw new AcpHostError('prompt', `ACP session "${sessionOpts.sessionId}" already has a turn in flight`);
        }
        if (sessionOpts.maxTurns !== undefined && turnsCompleted >= sessionOpts.maxTurns) {
          throw new AcpHostError('prompt', `ACP session "${sessionOpts.sessionId}" reached maxTurns (${sessionOpts.maxTurns})`);
        }
        if (signal.aborted) {
          return { content: '', cancelled: true };
        }
        turnInFlight = true;
        activeCallbacks = callbacks;
        activeTurnSignal = signal;
        activeOutput = '';
        outputTruncated = false;
        let cancelFallbackTimer: ReturnType<typeof setTimeout> | null = null;
        let promptSettled = false;
        let countedAbortedPrompt = false;
        let turnSettled = false;
        let resolveCancelFallback!: (res: DriverTurnResult) => void;
        const cancelFallbackPromise = new Promise<DriverTurnResult>((r) => { resolveCancelFallback = r; });
        const onAbort = (): void => {
          permissionWire.cancelAllPending('ACP turn aborted');
          writeMsg({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: acpSessionId } });
          if (!cancelFallbackTimer) {
            cancelFallbackTimer = setTimeout(() => {
              if (!promptSettled && !countedAbortedPrompt) {
                countedAbortedPrompt = true;
                pendingAbortedPrompts += 1;
              }
              turnSettled = true;
              resolveCancelFallback({ content: activeOutput, cancelled: true });
            }, 2_000);
            (cancelFallbackTimer as unknown as { unref?: () => void }).unref?.();
          }
        };
        signal.addEventListener('abort', onAbort, { once: true });
        try {
          const effectivePrompt = handoffPrefix ? `${handoffPrefix}${prompt}` : prompt;
          handoffPrefix = '';
          const promptPromise = request(
            'session/prompt',
            {
              sessionId: acpSessionId,
              prompt: [{ type: 'text', text: effectivePrompt }],
            },
            undefined,
            () => {
              promptSettled = true;
              if (countedAbortedPrompt) {
                countedAbortedPrompt = false;
                pendingAbortedPrompts = Math.max(0, pendingAbortedPrompts - 1);
              }
            },
          ).then((rawRes) => {
            const res = asRecord(rawRes);
            const stopReason = String(res?.['stopReason'] ?? 'end_turn');
            const usage = mapAcpUsage(res?.['usage']);
            if (usage && !turnSettled && !signal.aborted) callbacks.onUsage?.(usage);
            turnSettled = true;
            return {
              content: activeOutput,
              cancelled: signal.aborted || stopReason === 'cancelled',
              ...(usage ? { usage } : {}),
            } as DriverTurnResult;
          });
          // Prevent unhandled rejection if `cancelFallbackPromise` wins the race and child disconnects later
          promptPromise.catch(() => {});
          const result = await Promise.race([promptPromise, cancelFallbackPromise]);
          turnsCompleted += 1;
          return result;
        } finally {
          if (cancelFallbackTimer) {
            clearTimeout(cancelFallbackTimer);
            cancelFallbackTimer = null;
          }
          signal.removeEventListener('abort', onAbort);
          activeCallbacks = null;
          activeTurnSignal = null;
          turnInFlight = false;
        }
      },
      setModel: async (model: string) => {
        if (closed || stopping || disconnected) {
          throw new AcpHostError(
            'session',
            disconnected && !closed && !stopping
              ? `ACP driver "${this.id}" disconnected${disconnectSuffix()}`
              : `ACP session "${sessionOpts.sessionId}" is closed`,
          );
        }
        try {
          await request('session/set_config_option', {
            sessionId: acpSessionId,
            configId: 'model',
            value: model,
          }, handshakeTimeoutMs);
        } catch (err) {
          if (closed || stopping || disconnected) throw err;
          await request('session/set_model', {
            sessionId: acpSessionId,
            modelId: model,
          }, handshakeTimeoutMs);
        }
      },
      interrupt: async () => {
        writeMsg({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: acpSessionId } });
      },
      stop: async () => {
        if (stopPromise) return stopPromise;
        stopPromise = (async () => {
          if (closed) return;
          stopping = true;
          const sid = acpSessionId;
          permissionWire.dispose('ACP session stopped');
          await stopChildGracefully(proc, {
            cancel: async () => {
              if (sid && !disconnected) {
                try {
                  await request('session/close', { sessionId: sid }, ACP_CHILD_GRACE_MS, undefined, true);
                } catch {
                  writeMsg({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: sid } });
                }
              }
            },
            graceMs: ACP_CHILD_GRACE_MS,
            forcedExitMs: ACP_CHILD_FORCED_EXIT_MS,
          });
          closed = true;
          for (const p of pending.values()) {
            if (p.timer) clearTimeout(p.timer);
            p.reject(new AcpHostError('session', `ACP session "${sessionOpts.sessionId}" stopped`));
          }
          pending.clear();
        })();
        return stopPromise;
      },
    };
  }
}
