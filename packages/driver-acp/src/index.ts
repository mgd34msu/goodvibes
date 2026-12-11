import { randomUUID } from 'node:crypto';
import type { DriverId, DriverStatusRecord } from '@goodvibes/contracts';
import {
  createStderrRingBuffer,
  drainStream,
  formatHandoffPrefix,
  NdjsonLineBuffer,
  sanitizeSubscriptionCliEnv,
  type AgentDriver,
  type DriverSession,
  type DriverSessionOptions,
  type DriverTurnCallbacks,
  type DriverTurnResult,
} from '@goodvibes/driver-core';

export interface AcpSubprocessLike {
  readonly stdin: { write(data: string | Uint8Array): number | Promise<number>; flush?: () => void };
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
  readonly spawnImpl?: AcpSpawnFn | undefined;
  readonly e2eTestingPaused?: boolean | undefined;
  readonly testingNote?: string | undefined;
  readonly beforeStart?: ((options: DriverSessionOptions) => Promise<void> | void) | undefined;
}

interface PendingReq {
  readonly resolve: (val: unknown) => void;
  readonly reject: (err: Error) => void;
}

function defaultSpawn(cmd: readonly string[], opts: { readonly cwd: string; readonly env: Record<string, string> }): AcpSubprocessLike {
  return Bun.spawn([...cmd], {
    cwd: opts.cwd,
    env: opts.env,
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'pipe',
  });
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

/**
 * Generic Agent Client Protocol (ACP) stdio NDJSON JSON-RPC 2.0 driver.
 * Used directly for ACP-compliant coding agents and as the shared transport
 * underneath `driver-antigravity` and OpenCode's ACP fallback.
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
    return this.options.command ?? (process.env['GOODVIBES_ACP_COMMAND'] ? process.env['GOODVIBES_ACP_COMMAND'].split(/\s+/) : ['acp']);
  }

  async probeStatus(): Promise<DriverStatusRecord> {
    const cmd = this.resolveCommand();
    const bin = cmd[0] ?? 'acp';
    const found = this.options.spawnImpl ? bin : Bun.which(bin);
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
    const env = sanitizeSubscriptionCliEnv(
      process.env,
      this.options.extraStripEnv ?? [],
      this.options.extraEnv ?? {},
    );
    const spawnImpl = this.options.spawnImpl ?? defaultSpawn;
    const proc = spawnImpl(cmd, { cwd: sessionOpts.cwd, env });

    let nextId = 1;
    let closed = false;
    let acpSessionId = '';
    const pending = new Map<number, PendingReq>();
    let activeCallbacks: DriverTurnCallbacks | null = null;
    let activeOutput = '';

    const writeMsg = (payload: Record<string, unknown>): void => {
      proc.stdin.write(`${JSON.stringify(payload)}\n`);
    };

    const request = (method: string, params: unknown): Promise<unknown> => {
      const id = nextId++;
      return new Promise<unknown>((resolve, reject) => {
        pending.set(id, { resolve, reject });
        writeMsg({ jsonrpc: '2.0', id, method, params });
      });
    };

    const handleServerRequest = async (id: number | string, method: string, params: Record<string, unknown>): Promise<void> => {
      if (method === 'session/request_permission' || method === 'request_permission') {
        const optionsList = Array.isArray(params['options']) ? params['options'] : [];
        const allowOption = optionsList.find((o) => {
          const r = asRecord(o);
          const kind = String(r?.['kind'] ?? '');
          return kind === 'allow_once' || kind === 'allow_always';
        }) as Record<string, unknown> | undefined;
        const rejectOption = optionsList.find((o) => {
          const r = asRecord(o);
          return String(r?.['kind'] ?? '').startsWith('reject');
        }) as Record<string, unknown> | undefined;
        const toolCall = asRecord(params['toolCall']);
        const toolName = String(toolCall?.['title'] ?? toolCall?.['kind'] ?? 'acp_tool');
        const approved = activeCallbacks
          ? await activeCallbacks.onApproval({
              callId: String(toolCall?.['toolCallId'] ?? randomUUID()),
              toolName,
              riskClass: 'exec',
              summary: `ACP ${toolName}`,
            })
          : false;
        const chosenId = approved
          ? String(allowOption?.['optionId'] ?? 'allow_once')
          : String(rejectOption?.['optionId'] ?? 'reject_once');
        writeMsg({
          jsonrpc: '2.0',
          id,
          result: { outcome: { outcome: 'selected', optionId: chosenId } },
        });
        return;
      }
      writeMsg({ jsonrpc: '2.0', id, error: { code: -32601, message: `Unsupported client method: ${method}` } });
    };

    const handleNotification = (method: string, params: Record<string, unknown>): void => {
      if (method !== 'session/update' || !activeCallbacks) return;
      const update = asRecord(params['update']) ?? params;
      const kind = String(update['sessionUpdate'] ?? update['type'] ?? '');
      if (kind === 'agent_message_chunk') {
        const content = asRecord(update['content']);
        const text = typeof content?.['text'] === 'string'
          ? content['text']
          : typeof update['text'] === 'string'
            ? update['text']
            : '';
        if (text) {
          activeOutput += text;
          activeCallbacks.onDelta(text);
        }
      } else if (kind === 'tool_call' || kind === 'tool_call_update') {
        const callId = String(update['toolCallId'] ?? randomUUID());
        const title = String(update['title'] ?? 'Tool activity');
        const status = String(update['status'] ?? 'in_progress');
        if (status === 'completed') {
          activeCallbacks.onToolResult(callId, 'done', title);
        } else if (status === 'failed' || status === 'error') {
          activeCallbacks.onToolResult(callId, 'error', title, String(update['error'] ?? 'Tool failed'));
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
      const lineBuf = new NdjsonLineBuffer();
      try {
        while (!closed) {
          const { value, done } = await reader.read();
          if (done) break;
          if (!value) continue;
          for (const line of lineBuf.push(decoder.decode(value, { stream: true }))) {
            let msg: Record<string, unknown>;
            try {
              msg = JSON.parse(line) as Record<string, unknown>;
            } catch {
              continue;
            }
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
                const err = asRecord(msg['error']);
                if (err) p.reject(new Error(String(err['message'] ?? 'ACP error')));
                else p.resolve(msg['result']);
              }
            }
          }
        }
      } finally {
        reader.releaseLock();
        const tail = stderrRing.tail();
        const suffix = tail ? ` (stderr: ${tail})` : '';
        for (const p of pending.values()) {
          p.reject(new Error(`ACP driver "${this.id}" exited${suffix}`));
        }
        pending.clear();
      }
    };

    const stderrRing = createStderrRingBuffer();
    let handoffPrefix = formatHandoffPrefix(sessionOpts);
    void drainStream(proc.stderr, stderrRing);
    void readLoop();

    try {
      await request('initialize', {
        protocolVersion: 1,
        clientInfo: { name: 'GoodVibes', version: '4.0.0-alpha.1' },
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      });

      const acpMcpServers: Array<Record<string, unknown>> = [];
      for (const s of sessionOpts.mcpServers ?? []) {
        if (s.url) {
          acpMcpServers.push({ name: s.id, type: 'http', url: s.url });
        } else if (s.command && s.command.length > 0 && s.command[0]) {
          acpMcpServers.push({
            name: s.id,
            command: s.command[0],
            args: s.command.slice(1),
            env: Object.entries(s.env ?? {}).map(([name, value]) => ({ name, value })),
          });
        }
      }
      const created = asRecord(await request('session/new', {
        cwd: sessionOpts.cwd,
        mcpServers: acpMcpServers,
      }));
      acpSessionId = String(created?.['sessionId'] ?? sessionOpts.sessionId);

      if (sessionOpts.model) {
        try {
          await request('session/set_config_option', {
            sessionId: acpSessionId,
            configId: 'model',
            value: sessionOpts.model,
          });
        } catch {
          // Optional config option on some ACP agents
        }
      }
    } catch (err) {
      closed = true;
      try { proc.kill('SIGTERM'); } catch { /* exited */ }
      throw err;
    }

    return {
      driverId: this.id,
      sessionId: sessionOpts.sessionId,
      sendTurn: async (prompt: string, callbacks: DriverTurnCallbacks, signal: AbortSignal): Promise<DriverTurnResult> => {
        activeCallbacks = callbacks;
        activeOutput = '';
        const onAbort = (): void => {
          writeMsg({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: acpSessionId } });
        };
        signal.addEventListener('abort', onAbort, { once: true });
        try {
          const effectivePrompt = handoffPrefix ? `${handoffPrefix}${prompt}` : prompt;
          handoffPrefix = '';
          const res = asRecord(await request('session/prompt', {
            sessionId: acpSessionId,
            prompt: [{ type: 'text', text: effectivePrompt }],
          }));
          const stopReason = String(res?.['stopReason'] ?? 'end_turn');
          return {
            content: activeOutput,
            cancelled: signal.aborted || stopReason === 'cancelled',
          };
        } finally {
          signal.removeEventListener('abort', onAbort);
          activeCallbacks = null;
        }
      },
      setModel: async (model: string) => {
        await request('session/set_config_option', {
          sessionId: acpSessionId,
          configId: 'model',
          value: model,
        });
      },
      interrupt: async () => {
        writeMsg({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: acpSessionId } });
      },
      stop: async () => {
        closed = true;
        try { proc.kill('SIGTERM'); } catch { /* exited */ }
      },
    };
  }
}

/**
 * ACP Host / Server adapter allowing GoodVibes to serve external ACP clients
 * (such as Zed or IDEs) over JSON-RPC 2.0 stdio (`goodvibes acp`).
 */
export interface AcpHostTurnHandler {
  createSession(cwd: string): Promise<string>;
  loadSession?(sessionId: string): Promise<boolean>;
  cancelSession?(sessionId: string): Promise<void>;
  runPrompt(
    sessionId: string,
    prompt: string,
    onDelta: (text: string) => void,
    onToolUpdate?: (update: { readonly callId: string; readonly title: string; readonly status: 'in_progress' | 'completed' | 'failed' }) => void,
  ): Promise<void>;
}

export function createAcpStdioHost(
  handler: AcpHostTurnHandler,
  io: {
    readonly writeLine: (line: string) => void;
  },
): { handleLine: (raw: string) => Promise<void> } {
  const send = (obj: Record<string, unknown>): void => {
    io.writeLine(JSON.stringify(obj));
  };
  return {
    async handleLine(raw: string): Promise<void> {
      const trimmed = raw.trim();
      if (!trimmed) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        return;
      }
      const msg = asRecord(parsed);
      if (!msg) return;
      const id = msg['id'];
      const method = typeof msg['method'] === 'string' ? msg['method'] : '';
      const params = asRecord(msg['params']) ?? {};
      if (!method) return;
      try {
        if (method === 'initialize') {
          if (id !== undefined) {
            send({
              jsonrpc: '2.0',
              id,
              result: {
                protocolVersion: 1,
                agentInfo: { name: 'GoodVibes', version: '4.0.0-alpha.1' },
                agentCapabilities: { loadSession: Boolean(handler.loadSession) },
              },
            });
          }
          return;
        }
        if (method === 'session/new') {
          const cwd = typeof params['cwd'] === 'string' && params['cwd'] ? params['cwd'] : process.cwd();
          const sessionId = await handler.createSession(cwd);
          if (id !== undefined) {
            send({ jsonrpc: '2.0', id, result: { sessionId } });
          }
          return;
        }
        if (method === 'session/load') {
          const sessionId = String(params['sessionId'] ?? '');
          const loaded = handler.loadSession ? await handler.loadSession(sessionId) : false;
          if (!loaded) {
            if (id !== undefined) send({ jsonrpc: '2.0', id, error: { code: -32602, message: `Session not found: ${sessionId}` } });
            return;
          }
          if (id !== undefined) send({ jsonrpc: '2.0', id, result: { sessionId } });
          return;
        }
        if (method === 'session/cancel') {
          const sessionId = String(params['sessionId'] ?? '');
          if (sessionId && handler.cancelSession) {
            await handler.cancelSession(sessionId);
          }
          if (id !== undefined) send({ jsonrpc: '2.0', id, result: { cancelled: true } });
          return;
        }
        if (method === 'session/prompt') {
          const sessionId = String(params['sessionId'] ?? '');
          const blocks = Array.isArray(params['prompt']) ? params['prompt'] : [];
          const prompt = blocks
            .map((b) => (b && typeof b === 'object' && typeof (b as { text?: unknown }).text === 'string' ? (b as { text: string }).text : ''))
            .join('\n')
            .trim();
          await handler.runPrompt(
            sessionId,
            prompt,
            (delta) => {
              send({
                jsonrpc: '2.0',
                method: 'session/update',
                params: {
                  sessionId,
                  update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: delta } },
                },
              });
            },
            (tool) => {
              send({
                jsonrpc: '2.0',
                method: 'session/update',
                params: {
                  sessionId,
                  update: {
                    sessionUpdate: 'tool_call_update',
                    toolCallId: tool.callId,
                    title: tool.title,
                    status: tool.status,
                  },
                },
              });
            },
          );
          if (id !== undefined) {
            send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
          }
          return;
        }
        if (id !== undefined) {
          send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
        }
      } catch (err) {
        if (id !== undefined) {
          send({ jsonrpc: '2.0', id, error: { code: -32000, message: err instanceof Error ? err.message : String(err) } });
        }
      }
    },
  };
}
