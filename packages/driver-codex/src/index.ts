import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { DriverStatusRecord } from '@goodvibes/contracts';
import {
  assertDriverModelCompatible,
  buildCodexHarnessEnv,
  buildConciseHarnessAppendPrompt,
  createStderrRingBuffer,
  drainStream,
  isRateLimitOrQuotaError,
  NdjsonLineBuffer,
  redactLocalText,
  resolveHarnessBinary,
  resolveHarnessSandboxBinds,
  type AgentDriver,
  type DriverAuthStatus,
  type DriverModelInfo,
  type DriverSession,
  type DriverSessionOptions,
  type DriverTurnCallbacks,
  type DriverTurnResult,
  type DriverUsageLimits,
  type DriverUsageWindow,
} from '@goodvibes/driver-core';
import { spawnContainedProcess, stopChildGracefully, type SpawnSandboxPolicy } from '@goodvibes/sandbox';

export interface CodexSubprocessLike {
  readonly stdin: { write(data: string | Uint8Array): unknown; flush?: () => unknown; end?: () => unknown };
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
  readonly sandboxPolicy?: SpawnSandboxPolicy | undefined;
  readonly handshakeTimeoutMs?: number | undefined;
  readonly spawnImpl?: CodexSpawnFn | undefined;
  readonly env?: Record<string, string | undefined> | undefined;
}

interface PendingReq {
  readonly resolve: (val: unknown) => void;
  readonly reject: (err: Error) => void;
  readonly timer?: ReturnType<typeof setTimeout> | undefined;
}

const CODEX_HANDSHAKE_TIMEOUT_MS = 15_000;
const MAX_CODEX_OUTPUT_BYTES = 64 * 1024;
const MAX_CODEX_NDJSON_LINE_CHARS = 16 * 1024 * 1024;
const DEFAULT_CODEX_MODELS: readonly DriverModelInfo[] = [
  { id: 'openai/gpt-5-codex', displayName: 'GPT-5 Codex', providerId: 'openai' },
  { id: 'openai/gpt-4.1', displayName: 'GPT-4.1', providerId: 'openai' },
];

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

/**
 * Official Codex CLI `app-server` stdio NDJSON JSON-RPC 2.0 driver:
 * - Spawns through `@goodvibes/sandbox`'s `spawnContainedProcess` (OS `bwrap`/Seatbelt containment)
 * - Enforces `approvalPolicy: 'on-request'` on `thread/start` (never bypassing GoodVibes policy)
 * - Handles `item/commandExecution/requestApproval`, `item/fileChange/requestApproval`,
 *   `item/permissions/requestApproval`, and `item/tool/requestUserInput` with `accept` | `acceptForSession` | `decline`
 * - Supports `turn/steer`, `turn/interrupt`, `thread/rollback`, `maxTurns`, bounded 64 KiB output,
 *   16 MiB NDJSON line cap, `stopChildGracefully`, and live `model/list` / `account/read` / `account/rateLimits/read` probes.
 */
export class CodexAgentDriver implements AgentDriver {
  readonly id = 'codex' as const;
  readonly displayName = 'Codex CLI';
  readonly capabilities = {
    streaming: true,
    tools: true,
    steer: true,
    rollback: true,
    usageProbe: true,
  } as const;

  constructor(private readonly options: CodexDriverOptions = {}) {}

  private spawnAppServer(cwd: string, sandboxPolicy?: SpawnSandboxPolicy): CodexSubprocessLike {
    const bin = this.options.binaryPath ?? resolveHarnessBinary('codex', { env: this.options.env }) ?? 'codex';
    const env = buildCodexHarnessEnv(this.options.env ?? process.env);
    if (this.options.spawnImpl) {
      return this.options.spawnImpl([bin, 'app-server'], { cwd, env });
    }
    const binds = resolveHarnessSandboxBinds('codex');
    const handle = spawnContainedProcess([bin, 'app-server'], {
      cwd,
      env,
      sandboxPolicy: sandboxPolicy ?? this.options.sandboxPolicy ?? 'contain',
      boundary: 'host-allowed',
      isolateNetwork: false,
      extraRoBinds: binds.extraRoBinds,
      extraRwBinds: binds.extraRwBinds,
    });
    if (!handle.stdin || !handle.stdout) {
      throw new Error('Codex CLI failed to open stdio pipes');
    }
    return {
      stdin: handle.stdin,
      stdout: handle.stdout,
      stderr: handle.stderr,
      exited: handle.exited,
      kill: (sig) => handle.kill(sig),
    };
  }

  private async runShortAppServerProbe<T>(
    method: string,
    params: Record<string, unknown>,
    timeoutMs = 8_000,
  ): Promise<T | null> {
    const bin = this.options.binaryPath ?? resolveHarnessBinary('codex', { env: this.options.env });
    if (!bin && !this.options.spawnImpl) return null;
    const proc = this.spawnAppServer(process.cwd(), 'host');
    const pending = new Map<number, PendingReq>();
    let nextId = 1;
    let closed = false;

    const writeMsg = (payload: Record<string, unknown>): void => {
      if (!closed) proc.stdin.write(`${JSON.stringify(payload)}\n`);
    };
    const req = (m: string, p: unknown): Promise<unknown> => {
      const id = nextId++;
      return new Promise<unknown>((resolve, reject) => {
        const timer = setTimeout(() => {
          if (pending.delete(id)) reject(new Error(`Codex probe "${m}" timed out`));
        }, timeoutMs);
        (timer as unknown as { unref?: () => void }).unref?.();
        pending.set(id, { resolve, reject, timer });
        writeMsg({ jsonrpc: '2.0', id, method: m, params: p });
      });
    };

    const readOut = async (): Promise<void> => {
      const reader = proc.stdout.getReader();
      const decoder = new TextDecoder();
      const lineBuf = new NdjsonLineBuffer(MAX_CODEX_NDJSON_LINE_CHARS);
      try {
        while (!closed) {
          const { value, done } = await reader.read();
          if (done) break;
          if (!value) continue;
          for (const line of lineBuf.push(decoder.decode(value, { stream: true }))) {
            let msg: Record<string, unknown>;
            try { msg = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
            const id = msg['id'];
            if (typeof id === 'number') {
              const p = pending.get(id);
              if (p) {
                pending.delete(id);
                if (p.timer) clearTimeout(p.timer);
                const err = asRecord(msg['error']);
                if (err) p.reject(new Error(String(err['message'] ?? 'Codex probe RPC error')));
                else p.resolve(msg['result']);
              }
            }
          }
        }
      } catch {
        // stream closed or errored during probe
      } finally {
        reader.releaseLock();
        for (const p of pending.values()) {
          if (p.timer) clearTimeout(p.timer);
          p.reject(new Error('Codex probe disconnected'));
        }
        pending.clear();
      }
    };
    void drainStream(proc.stderr);
    void readOut();

    try {
      await req('initialize', {
        clientInfo: { name: 'GoodVibes', version: '4.0.0-alpha.1' },
        capabilities: { experimentalApi: true },
      });
      writeMsg({ jsonrpc: '2.0', method: 'initialized', params: {} });
      return (await req(method, params)) as T;
    } catch {
      return null;
    } finally {
      closed = true;
      await stopChildGracefully(proc, { graceMs: 250, forcedExitMs: 2_000 });
    }
  }

  async authStatus(): Promise<DriverAuthStatus> {
    const res = await this.runShortAppServerProbe<Record<string, unknown>>('account/read', {});
    if (res) {
      const acc = asRecord(res['account']) ?? res;
      const loggedIn = acc['loggedIn'] === true || typeof acc['email'] === 'string' || typeof acc['planType'] === 'string';
      return {
        driverId: 'codex',
        loggedIn,
        supported: true,
        ...(typeof acc['email'] === 'string' ? { email: acc['email'] } : {}),
        ...(typeof acc['planType'] === 'string' ? { subscriptionType: acc['planType'] } : {}),
      };
    }
    const home = homedir();
    const present = Boolean(home && (existsSync(join(home, '.codex', 'auth.json')) || existsSync(join(home, '.codex', 'config.toml'))));
    return { driverId: 'codex', loggedIn: present, supported: false };
  }

  async probeModels(): Promise<readonly DriverModelInfo[]> {
    const res = await this.runShortAppServerProbe<Record<string, unknown>>('model/list', {});
    const list = Array.isArray(res?.['data']) ? res['data'] : Array.isArray(res?.['models']) ? res['models'] : [];
    const out: DriverModelInfo[] = [];
    for (const item of list) {
      const r = asRecord(item);
      const rawId = typeof r?.['id'] === 'string' ? r['id'].trim() : typeof r?.['model'] === 'string' ? r['model'].trim() : '';
      if (!rawId) continue;
      const id = rawId.includes('/') ? rawId : `openai/${rawId}`;
      const displayName = typeof r?.['displayName'] === 'string' ? r['displayName'] : id;
      out.push({ id, displayName, providerId: 'openai' });
    }
    return out.length > 0 ? out : DEFAULT_CODEX_MODELS;
  }

  async probeUsage(): Promise<DriverUsageLimits> {
    const res = await this.runShortAppServerProbe<Record<string, unknown>>('account/rateLimits/read', {});
    if (!res) {
      return {
        driverId: 'codex',
        available: false,
        summary: 'Codex rate limits unavailable from app-server',
        windows: [],
      };
    }
    const limits = asRecord(res['rateLimits']) ?? res;
    const windows: DriverUsageWindow[] = [];
    for (const [key, label] of [['primary', 'session'], ['secondary', 'weekly']] as const) {
      const w = asRecord(limits[key]);
      if (!w) continue;
      const usedPct = typeof w['usedPercent'] === 'number'
        ? Math.round(w['usedPercent'])
        : typeof w['used_percent'] === 'number'
          ? Math.round(w['used_percent'])
          : null;
      if (usedPct === null) continue;
      const resetsAt = typeof w['resetsAt'] === 'string'
        ? w['resetsAt']
        : typeof w['resetsAt'] === 'number'
          ? new Date(w['resetsAt'] * (w['resetsAt'] < 1e12 ? 1000 : 1)).toISOString()
          : undefined;
      windows.push({ label, usedPct, ...(resetsAt ? { resetsAt } : {}) });
    }
    return {
      driverId: 'codex',
      available: windows.length > 0,
      summary: windows.length > 0 ? windows.map((w) => `${w.label}: ${w.usedPct}%`).join(' · ') : 'No Codex rate-limit windows reported',
      windows,
    };
  }

  async probeStatus(): Promise<DriverStatusRecord> {
    const bin = this.options.binaryPath ?? 'codex';
    const found = this.options.spawnImpl ? bin : resolveHarnessBinary(bin, { env: this.options.env });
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
      models: DEFAULT_CODEX_MODELS.map((m) => m.id),
      capabilities: this.capabilities,
    };
  }

  async startSession(sessionOpts: DriverSessionOptions): Promise<DriverSession> {
    assertDriverModelCompatible('codex', sessionOpts.model);
    const proc = this.spawnAppServer(sessionOpts.cwd, sessionOpts.sandboxPolicy);
    const handshakeTimeoutMs = Math.max(500, this.options.handshakeTimeoutMs ?? CODEX_HANDSHAKE_TIMEOUT_MS);

    let nextId = 1;
    let closed = false;
    let threadId = '';
    let activeTurnId: string | undefined;
    let completedTurns = 0;
    const pending = new Map<number, PendingReq>();

    interface ActiveTurn {
      callbacks: DriverTurnCallbacks;
      output: string;
      outputTruncated: boolean;
      resolve: (res: DriverTurnResult) => void;
      reject: (err: Error) => void;
    }
    let activeTurn: ActiveTurn | null = null;
    const stderrRing = createStderrRingBuffer();

    const writeMsg = (payload: Record<string, unknown>): void => {
      if (closed) return;
      proc.stdin.write(`${JSON.stringify(payload)}\n`);
    };

    const request = (method: string, params: unknown, timeoutMs?: number): Promise<unknown> => {
      const id = nextId++;
      return new Promise<unknown>((resolve, reject) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        if (timeoutMs && timeoutMs > 0) {
          timer = setTimeout(() => {
            if (pending.delete(id)) {
              reject(new Error(`Codex request "${method}" timed out after ${timeoutMs}ms`));
            }
          }, timeoutMs);
          (timer as unknown as { unref?: () => void }).unref?.();
        }
        pending.set(id, { resolve, reject, timer });
        writeMsg({ jsonrpc: '2.0', id, method, params });
      });
    };

    const evaluateCodexApproval = async (req: {
      readonly callId: string;
      readonly toolName: string;
      readonly riskClass: 'read' | 'write' | 'exec' | 'network' | 'admin';
      readonly kind: 'command' | 'file-change' | 'permissions' | 'tool';
      readonly summary: string;
      readonly command?: string | undefined;
      readonly targetPaths?: readonly string[] | undefined;
      readonly rawInput: Record<string, unknown>;
      readonly unverifiableReason?: string | undefined;
    }): Promise<{ readonly approved: boolean; readonly scope: 'once' | 'session' | 'workspace' | 'always' }> => {
      if (!activeTurn) return { approved: false, scope: 'once' };
      try {
        if (activeTurn.callbacks.onApprovalDetailed) {
          const d = await activeTurn.callbacks.onApprovalDetailed(req);
          return { approved: d.approved, scope: d.scope ?? 'once' };
        }
        const approved = await activeTurn.callbacks.onApproval(req);
        return { approved, scope: 'once' };
      } catch {
        return { approved: false, scope: 'once' };
      }
    };

    const handleServerRequest = async (id: number | string, method: string, params: Record<string, unknown>): Promise<void> => {
      if (
        method === 'item/commandExecution/requestApproval'
        || method === 'item/fileChange/requestApproval'
        || method === 'item/permissions/requestApproval'
      ) {
        let command: string | undefined;
        let unverifiableReason: string | undefined;
        for (const key of ['command', 'cmd', 'script'] as const) {
          if (key in params && params[key] !== undefined) {
            const val = params[key];
            if (typeof val === 'string') {
              if (val.trim()) {
                command = command ?? val.trim();
              } else {
                unverifiableReason = unverifiableReason ?? `Codex "${key}" string is empty or whitespace`;
              }
            } else if ((key === 'command' || key === 'cmd') && Array.isArray(val)) {
              if (val.length > 0 && val.every((x) => typeof x === 'string' && x.trim().length > 0)) {
                command = command ?? (val as string[]).join(' ');
              } else {
                unverifiableReason = unverifiableReason ?? `Codex "${key}" array is empty or contains non-string elements`;
              }
            } else {
              unverifiableReason = unverifiableReason ?? `Codex "${key}" payload is not a string or argv array`;
            }
          }
        }
        if ('commands' in params && params['commands'] !== undefined) {
          const cmds = params['commands'];
          if (Array.isArray(cmds) && cmds.length > 0 && cmds.every((x) => typeof x === 'string' && x.trim().length > 0)) {
            command = command ?? (cmds as string[]).join(' && ');
          } else {
            unverifiableReason = unverifiableReason ?? 'Codex commands array is empty or contains non-string elements';
          }
        }
        const targetPaths: string[] = [];
        if (typeof params['path'] === 'string') targetPaths.push(params['path']);
        if (typeof params['filePath'] === 'string') targetPaths.push(params['filePath']);
        if (Array.isArray(params['paths'])) {
          for (const p of params['paths']) if (typeof p === 'string') targetPaths.push(p);
        }
        const isCmd = method.includes('command');
        const isPerm = method.includes('permissions');
        const toolName = isCmd ? 'exec' : isPerm ? 'permissions' : 'write';
        const outcome = await evaluateCodexApproval({
          callId: String(params['itemId'] ?? params['approvalId'] ?? randomUUID()),
          toolName,
          riskClass: isCmd ? 'exec' : isPerm ? 'admin' : 'write',
          kind: isCmd ? 'command' : isPerm ? 'permissions' : 'file-change',
          summary: command ? `Codex command: ${redactLocalText(command).slice(0, 80)}` : `Codex ${method}`,
          command,
          ...(targetPaths.length > 0 ? { targetPaths } : {}),
          rawInput: params,
          ...(unverifiableReason ? { unverifiableReason } : {}),
        });
        const decision = !outcome.approved
          ? 'decline'
          : outcome.scope !== 'once'
            ? 'acceptForSession'
            : 'accept';
        writeMsg({ jsonrpc: '2.0', id, result: { decision } });
        return;
      }

      if (method === 'item/tool/requestUserInput') {
        const questions = Array.isArray(params['questions']) ? params['questions'] : [];
        const qTexts = questions
          .map((q) => {
            const qr = asRecord(q);
            return typeof qr?.['question'] === 'string' ? qr['question'] : typeof qr?.['header'] === 'string' ? qr['header'] : '';
          })
          .filter(Boolean);
        const outcome = await evaluateCodexApproval({
          callId: String(params['itemId'] ?? randomUUID()),
          toolName: String(params['toolName'] ?? 'codex_user_input'),
          riskClass: 'write',
          kind: 'tool',
          summary: redactLocalText(qTexts.join('; ') || 'Codex tool requested confirmation').slice(0, 120),
          rawInput: params,
        });
        const answers: Record<string, { readonly answers: readonly string[] }> = {};
        for (let i = 0; i < questions.length; i += 1) {
          const qr = asRecord(questions[i]);
          const qId = typeof qr?.['id'] === 'string' && qr['id'].trim() ? qr['id'].trim() : `q_${i}`;
          answers[qId] = { answers: [outcome.approved ? 'yes' : 'no'] };
        }
        writeMsg({ jsonrpc: '2.0', id, result: { answers } });
        return;
      }

      writeMsg({ jsonrpc: '2.0', id, error: { code: -32601, message: `Unsupported method: ${method}` } });
    };

    const handleNotification = (method: string, params: Record<string, unknown>): void => {
      if (!activeTurn) return;
      if (method === 'item/agentMessage/delta') {
        const delta = typeof params['delta'] === 'string' ? params['delta'] : '';
        if (delta) {
          if (activeTurn.output.length + delta.length <= MAX_CODEX_OUTPUT_BYTES) {
            activeTurn.output += delta;
          } else if (!activeTurn.outputTruncated) {
            const rem = Math.max(0, MAX_CODEX_OUTPUT_BYTES - activeTurn.output.length);
            if (rem > 0) activeTurn.output += delta.slice(0, rem);
            activeTurn.outputTruncated = true;
          }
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
        completedTurns += 1;
        const status = String(params['status'] ?? 'completed');
        if (status === 'failed') {
          const errStr = String(params['error'] ?? 'Codex turn failed');
          const prefix = isRateLimitOrQuotaError(errStr) ? 'Codex rate/quota limit reached: ' : '';
          turn.reject(new Error(`${prefix}${errStr}`));
        } else {
          turn.resolve({ content: turn.output, cancelled: status === 'interrupted' || status === 'cancelled' });
        }
      }
    };

    const readLoop = async (): Promise<void> => {
      const reader = proc.stdout.getReader();
      const decoder = new TextDecoder();
      const lineBuf = new NdjsonLineBuffer(MAX_CODEX_NDJSON_LINE_CHARS);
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
                if (p.timer) clearTimeout(p.timer);
                const err = asRecord(msg['error']);
                if (err) p.reject(new Error(String(err['message'] ?? 'Codex RPC error')));
                else p.resolve(msg['result']);
              }
            }
          }
        }
      } catch (err) {
        stderrRing.append(err instanceof Error ? err.message : String(err));
      } finally {
        reader.releaseLock();
        const tail = stderrRing.tail();
        const suffix = tail ? ` (stderr: ${tail})` : '';
        for (const p of pending.values()) {
          if (p.timer) clearTimeout(p.timer);
          p.reject(new Error(`Codex app-server disconnected${suffix}`));
        }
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
        capabilities: { experimentalApi: true },
      }, handshakeTimeoutMs);
      writeMsg({ jsonrpc: '2.0', method: 'initialized', params: {} });

      const mcpServersCfg: Record<string, unknown> = {};
      for (const s of sessionOpts.mcpServers ?? []) {
        if (s.command && s.command.length > 0 && s.command[0]) {
          mcpServersCfg[s.id] = { command: s.command[0], args: s.command.slice(1), ...(s.env ? { env: s.env } : {}) };
        } else if (s.url) {
          mcpServersCfg[s.id] = { url: s.url, ...(s.headers ? { http_headers: s.headers } : {}) };
        }
      }
      const developerInstructions = buildConciseHarnessAppendPrompt({
        cwd: sessionOpts.cwd,
        mcpServerIds: (sessionOpts.mcpServers ?? []).map((s) => s.id),
      });
      // ALWAYS enforce approvalPolicy: 'on-request' so Codex never bypasses GoodVibes policy
      const started = asRecord(await request('thread/start', {
        cwd: sessionOpts.cwd,
        approvalPolicy: 'on-request',
        developerInstructions,
        ...(sessionOpts.model ? { model: sessionOpts.model.replace(/^openai\//i, '') } : {}),
        ...(Object.keys(mcpServersCfg).length > 0 ? { config: { mcp_servers: mcpServersCfg } } : {}),
      }, handshakeTimeoutMs));
      const threadObj = asRecord(started?.['thread']);
      threadId = String(threadObj?.['id'] ?? started?.['threadId'] ?? sessionOpts.sessionId);
    } catch (err) {
      closed = true;
      await stopChildGracefully(proc, { graceMs: 250, forcedExitMs: 5_000 });
      throw err;
    }

    let sentFirstTurn = false;
    return {
      driverId: 'codex',
      sessionId: sessionOpts.sessionId,
      sendTurn: async (prompt: string, callbacks: DriverTurnCallbacks, signal: AbortSignal): Promise<DriverTurnResult> => {
        if (signal.aborted) {
          return { content: '', cancelled: true };
        }
        if (typeof sessionOpts.maxTurns === 'number' && sessionOpts.maxTurns > 0 && completedTurns >= sessionOpts.maxTurns) {
          throw new Error(`Codex session reached maxTurns limit (${sessionOpts.maxTurns})`);
        }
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
          let cancelFallbackTimer: ReturnType<typeof setTimeout> | null = null;
          const cleanup = (): void => {
            signal.removeEventListener('abort', onAbort);
            if (cancelFallbackTimer) {
              clearTimeout(cancelFallbackTimer);
              cancelFallbackTimer = null;
            }
          };
          const armCancelFallback = (): void => {
            if (cancelFallbackTimer) return;
            cancelFallbackTimer = setTimeout(() => {
              if (activeTurn) {
                const t = activeTurn;
                activeTurn = null;
                activeTurnId = undefined;
                t.resolve({ content: t.output, cancelled: true });
              }
            }, 2_000);
            (cancelFallbackTimer as unknown as { unref?: () => void }).unref?.();
          };
          const onAbort = (): void => {
            abortRequested = true;
            if (activeTurnId) {
              void request('turn/interrupt', { threadId, turnId: activeTurnId }, 2_000).catch(() => {});
              armCancelFallback();
            } else if (activeTurn) {
              const t = activeTurn;
              activeTurn = null;
              t.resolve({ content: t.output, cancelled: true });
            }
          };
          activeTurn = {
            callbacks,
            output: '',
            outputTruncated: false,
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
              void request('turn/interrupt', { threadId, turnId: activeTurnId }, 2_000).catch(() => {});
              armCancelFallback();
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
          await request('turn/interrupt', { threadId, turnId: activeTurnId }, 2_000);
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
        if (closed) return;
        await stopChildGracefully(proc, {
          cancel: async () => {
            if (activeTurnId) {
              await request('turn/interrupt', { threadId, turnId: activeTurnId }, 2_000).catch(() => {});
            }
          },
          graceMs: 250,
          forcedExitMs: 5_000,
        });
        closed = true;
      },
    };
  }
}
