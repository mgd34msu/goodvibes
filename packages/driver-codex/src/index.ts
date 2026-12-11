import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { DriverStatusRecord } from '@goodvibes/contracts';
import {
  assertDriverModelCompatible,
  createStderrRingBuffer,
  drainStream,
  NdjsonLineBuffer,
  redactLocalText,
  sanitizeSubscriptionCliEnv,
  type AgentDriver,
  type DriverSession,
  type DriverSessionOptions,
  type DriverTurnCallbacks,
  type DriverTurnResult,
} from '@goodvibes/driver-core';

export interface CodexSubprocessLike {
  readonly stdin: { write(data: string | Uint8Array): number | Promise<number> };
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr?: ReadableStream<Uint8Array> | undefined;
  readonly exited: Promise<number>;
  kill(signal?: number | NodeJS.Signals): void;
}

export type CodexSpawnFn = (
  cmd: readonly string[],
  opts: { readonly cwd: string; readonly env: Record<string, string> },
) => CodexSubprocessLike;

export interface CodexDriverOptions {
  readonly binaryPath?: string | undefined;
  readonly spawnImpl?: CodexSpawnFn | undefined;
  readonly env?: Record<string, string | undefined> | undefined;
}

interface PendingReq {
  readonly resolve: (val: unknown) => void;
  readonly reject: (err: Error) => void;
}

function defaultSpawn(cmd: readonly string[], opts: { readonly cwd: string; readonly env: Record<string, string> }): CodexSubprocessLike {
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
 * Official Codex CLI `app-server` stdio NDJSON JSON-RPC 2.0 driver.
 * Inherits `codex login` cleanly without reading `~/.codex/auth.json` or
 * injecting proxy base URLs; bridges approval requests and supports
 * `turn/steer`, `turn/interrupt`, and `thread/rollback`.
 */
export class CodexAgentDriver implements AgentDriver {
  readonly id = 'codex' as const;
  readonly displayName = 'Codex CLI';
  readonly capabilities = {
    streaming: true,
    tools: true,
    steer: true,
    rollback: true,
    usageProbe: false,
  } as const;

  constructor(private readonly options: CodexDriverOptions = {}) {}

  async probeStatus(): Promise<DriverStatusRecord> {
    const bin = this.options.binaryPath ?? 'codex';
    const found = this.options.spawnImpl ? bin : Bun.which(bin);
    const home = homedir();
    const hasAuthPresence = Boolean(
      this.options.spawnImpl
      || (home && (existsSync(join(home, '.codex', 'auth.json')) || existsSync(join(home, '.codex', 'config.toml')))),
    );
    return {
      id: 'codex',
      displayName: this.displayName,
      installed: Boolean(found),
      authenticated: Boolean(found) && hasAuthPresence,
      ...(found ? { binaryPath: found } : {}),
      models: ['openai/gpt-5-codex', 'openai/gpt-4.1'],
      capabilities: this.capabilities,
    };
  }

  async startSession(sessionOpts: DriverSessionOptions): Promise<DriverSession> {
    assertDriverModelCompatible('codex', sessionOpts.model);
    const bin = this.options.binaryPath ?? 'codex';
    const env = sanitizeSubscriptionCliEnv(this.options.env ?? process.env);
    const spawnImpl = this.options.spawnImpl ?? defaultSpawn;
    const proc = spawnImpl([bin, 'app-server'], { cwd: sessionOpts.cwd, env });

    let nextId = 1;
    let closed = false;
    let threadId = '';
    let activeTurnId: string | undefined;
    const pending = new Map<number, PendingReq>();

    interface ActiveTurn {
      callbacks: DriverTurnCallbacks;
      output: string;
      resolve: (res: DriverTurnResult) => void;
      reject: (err: Error) => void;
    }
    let activeTurn: ActiveTurn | null = null;
    const stderrRing = createStderrRingBuffer();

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
      if (
        method === 'item/commandExecution/requestApproval'
        || method === 'item/fileChange/requestApproval'
        || method === 'item/permissions/requestApproval'
      ) {
        const command = typeof params['command'] === 'string' ? params['command'] : undefined;
        const toolName = method.includes('command') ? 'exec' : 'write';
        const approved = activeTurn
          ? await activeTurn.callbacks.onApproval({
              callId: String(params['itemId'] ?? params['approvalId'] ?? randomUUID()),
              toolName,
              riskClass: toolName === 'exec' ? 'exec' : 'write',
              summary: command ? `Codex command: ${redactLocalText(command).slice(0, 80)}` : `Codex ${method}`,
              command,
            })
          : false;
        writeMsg({ jsonrpc: '2.0', id, result: { decision: approved ? 'accept' : 'decline' } });
        return;
      }
      writeMsg({ jsonrpc: '2.0', id, error: { code: -32601, message: `Unsupported method: ${method}` } });
    };

    const handleNotification = (method: string, params: Record<string, unknown>): void => {
      if (!activeTurn) return;
      if (method === 'item/agentMessage/delta') {
        const delta = typeof params['delta'] === 'string' ? params['delta'] : '';
        if (delta) {
          activeTurn.output += delta;
          activeTurn.callbacks.onDelta(delta);
        }
      } else if (method === 'item/started') {
        const item = asRecord(params['item']) ?? params;
        const callId = String(item['id'] ?? randomUUID());
        const type = String(item['type'] ?? 'tool');
        if (type !== 'agentMessage') {
          activeTurn.callbacks.onToolCall({
            callId,
            toolName: type,
            label: redactLocalText(String(item['command'] ?? item['title'] ?? `Codex ${type}`)),
            status: 'running',
            startedAt: Date.now(),
          });
        }
      } else if (method === 'item/completed') {
        const item = asRecord(params['item']) ?? params;
        const callId = String(item['id'] ?? '');
        const type = String(item['type'] ?? 'tool');
        if (callId && type !== 'agentMessage') {
          activeTurn.callbacks.onToolResult(callId, item['status'] === 'failed' ? 'error' : 'done');
        }
      } else if (method === 'thread/tokenUsage/updated') {
        const usage = asRecord(params['usage']) ?? params;
        const inputTokens = typeof usage['inputTokens'] === 'number' ? usage['inputTokens'] : typeof usage['input_tokens'] === 'number' ? usage['input_tokens'] : 0;
        const outputTokens = typeof usage['outputTokens'] === 'number' ? usage['outputTokens'] : typeof usage['output_tokens'] === 'number' ? usage['output_tokens'] : 0;
        activeTurn.callbacks.onUsage?.({ inputTokens, outputTokens });
      } else if (method === 'turn/completed') {
        const turn = activeTurn;
        activeTurn = null;
        activeTurnId = undefined;
        const status = String(params['status'] ?? 'completed');
        if (status === 'failed') {
          turn.reject(new Error(String(params['error'] ?? 'Codex turn failed')));
        } else {
          turn.resolve({ content: turn.output, cancelled: status === 'interrupted' || status === 'cancelled' });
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
            try { msg = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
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
                if (err) p.reject(new Error(String(err['message'] ?? 'Codex RPC error')));
                else p.resolve(msg['result']);
              }
            }
          }
        }
      } finally {
        reader.releaseLock();
        const tail = stderrRing.tail();
        const suffix = tail ? ` (stderr: ${tail})` : '';
        for (const p of pending.values()) p.reject(new Error(`Codex app-server disconnected${suffix}`));
        pending.clear();
        if (activeTurn) {
          const turn = activeTurn;
          activeTurn = null;
          turn.reject(new Error(`Codex app-server exited before turn completed${suffix}`));
        }
      }
    };

    void drainStream(proc.stderr, stderrRing);
    void readLoop();

    try {
      await request('initialize', {
        clientInfo: { name: 'GoodVibes', version: '4.0.0-alpha.1' },
      });
      writeMsg({ jsonrpc: '2.0', method: 'initialized', params: {} });

      const mcpServersCfg: Record<string, unknown> = {};
      for (const s of sessionOpts.mcpServers ?? []) {
        if (s.command && s.command.length > 0 && s.command[0]) {
          mcpServersCfg[s.id] = { command: s.command[0], args: s.command.slice(1), ...(s.env ? { env: s.env } : {}) };
        } else if (s.url) {
          mcpServersCfg[s.id] = { url: s.url };
        }
      }
      const started = asRecord(await request('thread/start', {
        cwd: sessionOpts.cwd,
        ...(sessionOpts.model ? { model: sessionOpts.model.replace(/^openai\//i, '') } : {}),
        ...(Object.keys(mcpServersCfg).length > 0 ? { config: { mcp_servers: mcpServersCfg } } : {}),
      }));
      const threadObj = asRecord(started?.['thread']);
      threadId = String(threadObj?.['id'] ?? started?.['threadId'] ?? sessionOpts.sessionId);
    } catch (err) {
      closed = true;
      try { proc.kill('SIGTERM'); } catch { /* exited */ }
      throw err;
    }

    let sentFirstTurn = false;
    return {
      driverId: 'codex',
      sessionId: sessionOpts.sessionId,
      sendTurn: async (prompt: string, callbacks: DriverTurnCallbacks, signal: AbortSignal): Promise<DriverTurnResult> => {
        const promptParts: string[] = [];
        if (!sentFirstTurn) {
          sentFirstTurn = true;
          if (sessionOpts.systemPrompt) promptParts.push(`[System context]\n${sessionOpts.systemPrompt}`);
          if (sessionOpts.history && sessionOpts.history.length > 0) {
            const hist = sessionOpts.history.slice(-20).map((m) => `${m.role}: ${m.content}`).join('\n');
            promptParts.push(`[Prior conversation]\n${hist}`);
          }
        }
        if (callbacks.attachments && callbacks.attachments.length > 0) {
          const attList = callbacks.attachments.map((a) => `- ${a.name} (${a.mimeType}${a.path ? `, path=${a.path}` : ''})`).join('\n');
          promptParts.push(`[Attachments]\n${attList}`);
        }
        promptParts.push(prompt);
        const fullPrompt = promptParts.join('\n\n');

        return new Promise<DriverTurnResult>((resolve, reject) => {
          let abortRequested = false;
          const cleanup = (): void => { signal.removeEventListener('abort', onAbort); };
          const onAbort = (): void => {
            abortRequested = true;
            if (activeTurnId) {
              void request('turn/interrupt', { threadId, turnId: activeTurnId }).catch(() => {});
            } else if (activeTurn) {
              const t = activeTurn;
              activeTurn = null;
              t.resolve({ content: t.output, cancelled: true });
            }
          };
          activeTurn = {
            callbacks,
            output: '',
            resolve: (r) => { cleanup(); resolve(r); },
            reject: (e) => { cleanup(); reject(e); },
          };
          signal.addEventListener('abort', onAbort, { once: true });
          void request('turn/start', {
            threadId,
            input: [{ type: 'text', text: fullPrompt }],
            ...(sessionOpts.reasoningEffort && sessionOpts.reasoningEffort !== 'none'
              ? { effort: sessionOpts.reasoningEffort === 'max' ? 'high' : sessionOpts.reasoningEffort }
              : {}),
          }).then((res) => {
            const r = asRecord(res);
            const t = asRecord(r?.['turn']);
            activeTurnId = typeof t?.['id'] === 'string' ? t['id'] : typeof r?.['turnId'] === 'string' ? r['turnId'] : undefined;
            if (abortRequested && activeTurnId) {
              void request('turn/interrupt', { threadId, turnId: activeTurnId }).catch(() => {});
            }
          }).catch((err: unknown) => {
            if (activeTurn) {
              const t = activeTurn;
              activeTurn = null;
              t.reject(err instanceof Error ? err : new Error(String(err)));
            }
          });
        });
      },
      steer: async (prompt: string) => {
        if (activeTurnId) {
          await request('turn/steer', {
            threadId,
            expectedTurnId: activeTurnId,
            input: [{ type: 'text', text: prompt }],
          });
        }
      },
      interrupt: async () => {
        if (activeTurnId) {
          await request('turn/interrupt', { threadId, turnId: activeTurnId });
        }
      },
      setModel: async (model: string) => {
        assertDriverModelCompatible('codex', model);
        await request('thread/setModel', { threadId, model: model.replace(/^openai\//i, '') }).catch(() => {});
      },
      rollback: async (turns: number) => {
        await request('thread/rollback', { threadId, numTurns: turns });
        return true;
      },
      stop: async () => {
        closed = true;
        try { proc.kill('SIGTERM'); } catch { /* exited */ }
      },
    };
  }
}
