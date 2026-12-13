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
  extractHarnessApprovalTargets,
  formatHandoffPrefix,
  isRateLimitOrQuotaError,
  NdjsonLineBuffer,
  redactLocalText,
  resolveHarnessBinary,
  resolveHarnessSandboxBinds,
  resolveSafeProbeCwd,
  type AgentDriver,
  type DriverAuthStatus,
  type DriverModelInfo,
  type DriverSession,
  type DriverSessionOptions,
  type DriverTurnCallbacks,
  type DriverTurnResult,
  type DriverTurnUsage,
  type DriverUsageLimits,
  type DriverUsageWindow,
} from '@goodvibes/driver-core';
import { spawnContainedProcess, stopChildGracefully, type SpawnSandboxPolicy } from '@goodvibes/sandbox';

export interface CodexSubprocessLike {
  readonly pid?: number | undefined;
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
  readonly onResolveSync?: ((val: unknown) => void) | undefined;
  readonly onRejectSync?: (() => void) | undefined;
}

const CODEX_HANDSHAKE_TIMEOUT_MS = 15_000;
const MAX_CODEX_OUTPUT_BYTES = 64 * 1024;
const MAX_CODEX_NDJSON_LINE_CHARS = 16 * 1024 * 1024;
const DEFAULT_CODEX_MODELS: readonly DriverModelInfo[] = [
  { id: 'openai/gpt-5-codex', displayName: 'GPT-5 Codex', providerId: 'openai' },
  { id: 'openai/gpt-4.1', displayName: 'GPT-4.1', providerId: 'openai' },
];

/** Strip `openai/`, `openai:`, `openai-codex/`, or `openai-codex:` prefix before passing a model ID to Codex app-server. */
export function normalizeCodexModelId(raw: string): string | undefined {
  const cleaned = raw.trim().replace(/^(?:openai-codex|openai)[/:]/i, '').trim();
  return cleaned || undefined;
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function getEnvCaseInsensitive(
  env: Readonly<Record<string, string | undefined>> | undefined,
  key: string,
): string | undefined {
  if (!env) return undefined;
  const direct = Object.hasOwn(env, key) ? env[key] : undefined;
  if (typeof direct === 'string' && direct.trim()) return direct.trim();
  const target = key.toUpperCase();
  for (const [k, v] of Object.entries(env)) {
    if (k.toUpperCase() === target && typeof v === 'string' && v.trim()) {
      return v.trim();
    }
  }
  return undefined;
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
    const binds = resolveHarnessSandboxBinds('codex', { env });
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
      try { handle.kill(); } catch { /* ignore */ }
      throw new Error('Codex CLI failed to open stdio pipes');
    }
    return {
      pid: handle.pid,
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
    let proc: CodexSubprocessLike;
    try {
      proc = this.spawnAppServer(resolveSafeProbeCwd(), this.options.sandboxPolicy ?? 'contain');
    } catch {
      return null;
    }
    const pending = new Map<number, PendingReq>();
    let nextId = 1;
    let closed = false;
    let disconnected = false;
    const readerState: { current: ReadableStreamDefaultReader<Uint8Array> | null } = { current: null };

    const writeMsg = (payload: Record<string, unknown>): { readonly ok: true } | { readonly ok: false; readonly error: Error } => {
      if (closed || disconnected) {
        return { ok: false, error: new Error('Codex probe disconnected') };
      }
      try {
        proc.stdin.write(`${JSON.stringify(payload)}\n`);
        return { ok: true };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err : new Error(String(err)) };
      }
    };
    const req = (m: string, p: unknown): Promise<unknown> => {
      if (closed || disconnected) {
        return Promise.reject(new Error('Codex probe disconnected'));
      }
      const id = nextId++;
      return new Promise<unknown>((resolve, reject) => {
        const timer = setTimeout(() => {
          if (pending.delete(id)) reject(new Error(`Codex probe "${m}" timed out`));
        }, timeoutMs);
        (timer as unknown as { unref?: () => void }).unref?.();
        pending.set(id, { resolve, reject, timer });
        const writeRes = writeMsg({ jsonrpc: '2.0', id, method: m, params: p });
        if (!writeRes.ok && pending.delete(id)) {
          clearTimeout(timer);
          reject(writeRes.error);
        }
      });
    };

    const readOut = async (): Promise<void> => {
      const reader = proc.stdout.getReader();
      readerState.current = reader;
      const decoder = new TextDecoder();
      const lineBuf = new NdjsonLineBuffer(MAX_CODEX_NDJSON_LINE_CHARS);
      const processProbeLine = (line: string): void => {
        let parsed: unknown;
        try { parsed = JSON.parse(line); } catch { return; }
        const msg = asRecord(parsed);
        if (!msg) return;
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
      };
      try {
        while (!closed) {
          const { value, done } = await reader.read();
          if (done) {
            const tail = decoder.decode();
            if (tail) {
              for (const line of lineBuf.push(tail)) processProbeLine(line);
            }
            for (const line of lineBuf.flush()) processProbeLine(line);
            break;
          }
          if (!value) continue;
          for (const line of lineBuf.push(decoder.decode(value, { stream: true }))) {
            processProbeLine(line);
          }
        }
      } catch {
        // stream closed or errored during probe
      } finally {
        disconnected = true;
        if (readerState.current === reader) readerState.current = null;
        reader.releaseLock();
        for (const p of pending.values()) {
          if (p.timer) clearTimeout(p.timer);
          p.reject(new Error('Codex probe disconnected'));
        }
        pending.clear();
      }
    };

    try {
      if (!proc.stdin || !proc.stdout) return null;
      void drainStream(proc.stderr);
      void readOut();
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
      void readerState.current?.cancel().catch(() => {});
      await stopChildGracefully(proc, { graceMs: 250, forcedExitMs: 2_000 });
    }
  }

  async authStatus(): Promise<DriverAuthStatus> {
    const res = await this.runShortAppServerProbe<Record<string, unknown>>('account/read', {});
    if (res) {
      const acc = asRecord(res['account']) ?? res;
      const loggedIn = typeof acc['loggedIn'] === 'boolean'
        ? acc['loggedIn']
        : typeof acc['email'] === 'string' && acc['email'].trim().length > 0;
      return {
        driverId: 'codex',
        loggedIn,
        supported: true,
        ...(typeof acc['email'] === 'string' ? { email: acc['email'] } : {}),
        ...(typeof acc['planType'] === 'string' ? { subscriptionType: acc['planType'] } : {}),
      };
    }
    const home = getEnvCaseInsensitive(this.options.env, 'HOME') || getEnvCaseInsensitive(this.options.env, 'USERPROFILE') || homedir();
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
      const rawUsed = w['usedPercent'] ?? w['used_percent'];
      if (typeof rawUsed !== 'number' || !Number.isFinite(rawUsed)) continue;
      const usedPct = Math.max(0, Math.min(100, Math.round(rawUsed)));
      const rawReset = w['resetsAt'] ?? w['resets_at'];
      let resetsAt: string | undefined;
      if (typeof rawReset === 'string') {
        const trimmed = rawReset.trim();
        if (trimmed) resetsAt = trimmed;
      } else if (typeof rawReset === 'number' && Number.isFinite(rawReset) && rawReset > 0) {
        const ms = rawReset < 1e12 ? rawReset * 1000 : rawReset;
        if (ms <= 8.64e15) {
          try {
            resetsAt = new Date(ms).toISOString();
          } catch {
            resetsAt = undefined;
          }
        }
      }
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
    const home = getEnvCaseInsensitive(this.options.env, 'HOME') || getEnvCaseInsensitive(this.options.env, 'USERPROFILE') || homedir();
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
    let stopping = false;
    let disconnected = false;
    const sessionAbort = new AbortController();
    let threadId = '';
    let activeTurnId: string | undefined;
    let pendingAbortedTurnStarts = 0;
    const abortedTurnIds = new Set<string>();
    const markAbortedTurnId = (id: string | undefined): void => {
      if (!id) return;
      if (abortedTurnIds.size >= 64) {
        const oldest = abortedTurnIds.values().next().value;
        if (oldest !== undefined) abortedTurnIds.delete(oldest);
      }
      abortedTurnIds.add(id);
    };
    let completedTurns = 0;
    const pending = new Map<number, PendingReq>();

    interface ActiveTurn {
      callbacks: DriverTurnCallbacks;
      signal: AbortSignal;
      output: string;
      outputTruncated: boolean;
      usage?: DriverTurnUsage | undefined;
      resolve: (res: DriverTurnResult) => void;
      reject: (err: Error) => void;
    }
    let activeTurn: ActiveTurn | null = null;
    const stderrRing = createStderrRingBuffer();

    const disconnectSuffix = (): string => {
      const tail = stderrRing.tail();
      return tail ? ` (stderr: ${tail})` : '';
    };

    const writeMsg = (payload: Record<string, unknown>): { readonly ok: true } | { readonly ok: false; readonly error: Error } => {
      if (closed || disconnected) {
        return {
          ok: false,
          error: disconnected && !closed && !stopping
            ? new Error(`Codex app-server disconnected${disconnectSuffix()}`)
            : new Error(`Codex session "${sessionOpts.sessionId}" is closed`),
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
      hooks?: {
        readonly onResolveSync?: ((val: unknown) => void) | undefined;
        readonly onRejectSync?: (() => void) | undefined;
        readonly allowWhileStopping?: boolean | undefined;
      },
    ): Promise<unknown> => {
      if (closed || disconnected || (stopping && !hooks?.allowWhileStopping)) {
        hooks?.onRejectSync?.();
        if (disconnected && !closed && !stopping) {
          return Promise.reject(new Error(`Codex app-server disconnected${disconnectSuffix()}`));
        }
        return Promise.reject(new Error(`Codex session "${sessionOpts.sessionId}" is closed`));
      }
      const id = nextId++;
      return new Promise<unknown>((resolve, reject) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        if (timeoutMs && timeoutMs > 0) {
          timer = setTimeout(() => {
            if (pending.delete(id)) {
              hooks?.onRejectSync?.();
              reject(new Error(`Codex request "${method}" timed out after ${timeoutMs}ms`));
            }
          }, timeoutMs);
          (timer as unknown as { unref?: () => void }).unref?.();
        }
        pending.set(id, { resolve, reject, timer, onResolveSync: hooks?.onResolveSync, onRejectSync: hooks?.onRejectSync });
        const writeRes = writeMsg({ jsonrpc: '2.0', id, method, params });
        if (!writeRes.ok && pending.delete(id)) {
          if (timer) clearTimeout(timer);
          hooks?.onRejectSync?.();
          reject(writeRes.error);
        }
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
      const turnRef = activeTurn;
      if (!turnRef || turnRef.signal.aborted || sessionAbort.signal.aborted || closed || stopping) {
        return { approved: false, scope: 'once' };
      }
      const approvalSignal = AbortSignal.any([turnRef.signal, sessionAbort.signal]);
      const reqWithSignal = { ...req, signal: approvalSignal };
      try {
        let outcome: { readonly approved: boolean; readonly scope: 'once' | 'session' | 'workspace' | 'always' };
        if (turnRef.callbacks.onApprovalDetailed) {
          const d = await turnRef.callbacks.onApprovalDetailed(reqWithSignal, approvalSignal);
          outcome = { approved: d.approved, scope: d.scope ?? 'once' };
        } else {
          const approved = await turnRef.callbacks.onApproval(reqWithSignal, approvalSignal);
          outcome = { approved, scope: 'once' };
        }
        // Fence post-await allow against turn abort, turn replacement, or session close
        if (closed || stopping || activeTurn !== turnRef || approvalSignal.aborted) {
          return { approved: false, scope: 'once' };
        }
        return outcome;
      } catch {
        return { approved: false, scope: 'once' };
      }
    };

    const extractParamThreadId = (params: Record<string, unknown>): string | undefined => {
      const threadObj = asRecord(params['thread']);
      const turnObj = asRecord(params['turn']);
      const itemObj = asRecord(params['item']);
      const raw = typeof params['threadId'] === 'string'
        ? params['threadId']
        : typeof threadObj?.['id'] === 'string'
          ? threadObj['id']
          : typeof turnObj?.['threadId'] === 'string'
            ? turnObj['threadId']
            : typeof itemObj?.['threadId'] === 'string'
              ? itemObj['threadId']
              : undefined;
      return raw && raw.trim() ? raw.trim() : undefined;
    };

    const handleServerRequest = async (id: number | string, method: string, params: Record<string, unknown>): Promise<void> => {
      const reqThreadId = extractParamThreadId(params);
      const isForeignThread = Boolean(reqThreadId && threadId && reqThreadId !== threadId);
      const reqTurnObj = asRecord(params['turn']);
      const reqTurnId = typeof reqTurnObj?.['id'] === 'string'
        ? reqTurnObj['id']
        : typeof params['turnId'] === 'string'
          ? params['turnId']
          : undefined;
      const isStaleReqTurn = !activeTurn
        || isForeignThread
        || (pendingAbortedTurnStarts > 0 && !activeTurnId)
        || Boolean(reqTurnId && (abortedTurnIds.has(reqTurnId) || (activeTurnId && reqTurnId !== activeTurnId)));
      if (
        method === 'item/commandExecution/requestApproval'
        || method === 'item/fileChange/requestApproval'
        || method === 'item/permissions/requestApproval'
      ) {
        if (isStaleReqTurn) {
          writeMsg({ jsonrpc: '2.0', id, result: { decision: 'decline' } });
          return;
        }
        const isCmd = method.includes('command');
        const isPerm = method.includes('permissions');
        const toolName = isCmd ? 'exec' : isPerm ? 'permissions' : 'write';
        const baseRiskClass: 'exec' | 'admin' | 'write' = isCmd ? 'exec' : isPerm ? 'admin' : 'write';
        const extracted = extractHarnessApprovalTargets({
          toolName,
          riskClass: baseRiskClass,
          kind: isCmd ? 'command' : isPerm ? 'permissions' : 'file-change',
          rawInput: params,
        });
        const command = extracted.primaryCommand;
        const targetPaths = [...extracted.targetPaths];
        const unverifiableReason = extracted.unverifiableReason;
        const outcome = await evaluateCodexApproval({
          callId: String(params['itemId'] ?? params['approvalId'] ?? randomUUID()),
          toolName,
          riskClass: extracted.commands.length > 0 ? 'exec' : baseRiskClass,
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
        if (isStaleReqTurn) {
          const answers = Object.create(null) as Record<string, { readonly answers: readonly string[] }>;
          for (let i = 0; i < questions.length; i += 1) {
            const qr = asRecord(questions[i]);
            const qId = typeof qr?.['id'] === 'string' && qr['id'].trim() ? qr['id'].trim() : `q_${i}`;
            answers[qId] = { answers: ['no'] };
          }
          writeMsg({ jsonrpc: '2.0', id, result: { answers } });
          return;
        }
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
        const answers = Object.create(null) as Record<string, { readonly answers: readonly string[] }>;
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
      const notifThreadId = extractParamThreadId(params);
      if (notifThreadId && threadId && notifThreadId !== threadId) {
        return;
      }
      if (!activeTurn) return;
      if (pendingAbortedTurnStarts > 0 && !activeTurnId) return;
      const notifTurnObj = asRecord(params['turn']);
      const notifTurnId = typeof notifTurnObj?.['id'] === 'string'
        ? notifTurnObj['id']
        : typeof params['turnId'] === 'string'
          ? params['turnId']
          : undefined;
      if (notifTurnId && (abortedTurnIds.has(notifTurnId) || (activeTurnId && notifTurnId !== activeTurnId))) {
        return;
      }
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
          activeTurn.callbacks.onToolResult(
            callId,
            item['status'] === 'failed' || item['status'] === 'declined' ? 'error' : 'done',
          );
        }
      } else if (method === 'thread/tokenUsage/updated') {
        const tokenUsage = asRecord(params['tokenUsage']);
        const usage = asRecord(tokenUsage?.['last']) ?? asRecord(tokenUsage?.['total']) ?? asRecord(params['usage']) ?? params;
        const inputTokens = typeof usage['inputTokens'] === 'number' ? usage['inputTokens'] : typeof usage['input_tokens'] === 'number' ? usage['input_tokens'] : 0;
        const outputTokens = typeof usage['outputTokens'] === 'number' ? usage['outputTokens'] : typeof usage['output_tokens'] === 'number' ? usage['output_tokens'] : 0;
        const cacheReadTokens = typeof usage['cachedInputTokens'] === 'number'
          ? usage['cachedInputTokens']
          : typeof usage['cached_input_tokens'] === 'number'
            ? usage['cached_input_tokens']
            : undefined;
        const turnUsage: DriverTurnUsage = {
          inputTokens,
          outputTokens,
          ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
        };
        activeTurn.usage = turnUsage;
        activeTurn.callbacks.onUsage?.(turnUsage);
      } else if (method === 'turn/completed') {
        const turnObj = asRecord(params['turn']) ?? params;
        const completedTurnId = typeof turnObj['id'] === 'string'
          ? turnObj['id']
          : typeof params['turnId'] === 'string'
            ? params['turnId']
            : undefined;
        // Ignore stale turn/completed from an earlier aborted turn so Turn 2 is never cancelled!
        if (completedTurnId && activeTurnId && completedTurnId !== activeTurnId) {
          return;
        }
        const turn = activeTurn;
        activeTurn = null;
        activeTurnId = undefined;
        const status = String(turnObj['status'] ?? params['status'] ?? 'completed');
        if (status === 'failed') {
          const rawErr = turnObj['error'] ?? params['error'];
          const errRec = asRecord(rawErr);
          const errStr = typeof rawErr === 'string'
            ? rawErr
            : typeof errRec?.['message'] === 'string'
              ? errRec['message']
              : 'Codex turn failed';
          const prefix = isRateLimitOrQuotaError(errStr) ? 'Codex rate/quota limit reached: ' : '';
          turn.reject(new Error(`${prefix}${errStr}`));
        } else {
          completedTurns += 1;
          turn.resolve({
            content: turn.output,
            cancelled: status === 'interrupted' || status === 'cancelled',
            ...(turn.usage ? { usage: turn.usage } : {}),
          });
        }
      }
    };

    const readLoop = async (): Promise<void> => {
      const reader = proc.stdout.getReader();
      const decoder = new TextDecoder();
      const lineBuf = new NdjsonLineBuffer(MAX_CODEX_NDJSON_LINE_CHARS);
      const processLine = (line: string): void => {
        let parsed: unknown;
        try { parsed = JSON.parse(line); } catch { return; }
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
            if (err) {
              p.onRejectSync?.();
              p.reject(new Error(String(err['message'] ?? 'Codex RPC error')));
            } else {
              p.onResolveSync?.(msg['result']);
              p.resolve(msg['result']);
            }
          }
        }
      };
      try {
        while (!closed) {
          const { value, done } = await reader.read();
          if (done) {
            const tail = decoder.decode();
            if (tail) {
              for (const line of lineBuf.push(tail)) processLine(line);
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
        const suffix = disconnectSuffix();
        for (const p of pending.values()) {
          if (p.timer) clearTimeout(p.timer);
          p.onRejectSync?.();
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

      const forbiddenMcpKeys = new Set(['__proto__', 'constructor', 'prototype']);
      const mcpServersCfg = Object.create(null) as Record<string, unknown>;
      for (const s of sessionOpts.mcpServers ?? []) {
        const id = s.id.trim();
        if (!id || forbiddenMcpKeys.has(id)) continue;
        if (s.command && s.command.length > 0 && s.command[0]) {
          mcpServersCfg[id] = { command: s.command[0], args: s.command.slice(1), ...(s.env ? { env: s.env } : {}) };
        } else if (s.url) {
          mcpServersCfg[id] = { url: s.url, ...(s.headers ? { http_headers: s.headers } : {}) };
        }
      }
      const developerInstructions = buildConciseHarnessAppendPrompt({
        cwd: sessionOpts.cwd,
        mcpServerIds: (sessionOpts.mcpServers ?? []).map((s) => s.id),
      });
      // ALWAYS enforce approvalPolicy: 'on-request' so Codex never bypasses GoodVibes policy
      const normalizedStartModel = sessionOpts.model ? normalizeCodexModelId(sessionOpts.model) : undefined;
      const started = asRecord(await request('thread/start', {
        cwd: sessionOpts.cwd,
        approvalPolicy: 'on-request',
        developerInstructions,
        ...(normalizedStartModel ? { model: normalizedStartModel } : {}),
        ...(Object.keys(mcpServersCfg).length > 0 ? { config: { mcp_servers: mcpServersCfg } } : {}),
      }, handshakeTimeoutMs));
      const threadObj = asRecord(started?.['thread']);
      threadId = String(threadObj?.['id'] ?? started?.['threadId'] ?? sessionOpts.sessionId);
    } catch (err) {
      closed = true;
      await stopChildGracefully(proc, { graceMs: 250, forcedExitMs: 5_000 });
      throw err;
    }

    let activeModel = sessionOpts.model;
    let handoffPrefix = formatHandoffPrefix(sessionOpts);
    let stopPromise: Promise<void> | null = null;
    return {
      driverId: 'codex',
      sessionId: sessionOpts.sessionId,
      sendTurn: async (prompt: string, callbacks: DriverTurnCallbacks, signal: AbortSignal): Promise<DriverTurnResult> => {
        if (closed || stopping || disconnected) {
          throw new Error(
            disconnected && !closed && !stopping
              ? `Codex app-server disconnected${disconnectSuffix()}`
              : `Codex session "${sessionOpts.sessionId}" is already closed`,
          );
        }
        if (activeTurn) {
          throw new Error(`Codex session "${sessionOpts.sessionId}" already has a turn in flight`);
        }
        if (signal.aborted) {
          return { content: '', cancelled: true };
        }
        if (typeof sessionOpts.maxTurns === 'number' && sessionOpts.maxTurns > 0 && completedTurns >= sessionOpts.maxTurns) {
          throw new Error(`Codex session reached maxTurns limit (${sessionOpts.maxTurns})`);
        }
        const promptParts: string[] = [];
        if (handoffPrefix) {
          promptParts.push(handoffPrefix.trimEnd());
          handoffPrefix = '';
        }
        if (callbacks.attachments && callbacks.attachments.length > 0) {
          const attList = callbacks.attachments.map((a) => `- ${a.name} (${a.mimeType}${a.path ? `, path=${a.path}` : ''})`).join('\n');
          promptParts.push(`[Attachments]\n${attList}`);
        }
        promptParts.push(prompt);
        const fullPrompt = promptParts.join('\n\n');

        return new Promise<DriverTurnResult>((resolve, reject) => {
          let abortRequested = false;
          let turnStartSettled = false;
          let countedAbortedStart = false;
          let cancelFallbackTimer: ReturnType<typeof setTimeout> | null = null;
          const cleanup = (): void => {
            signal.removeEventListener('abort', onAbort);
            if (cancelFallbackTimer) {
              clearTimeout(cancelFallbackTimer);
              cancelFallbackTimer = null;
            }
          };
          const myTurn: ActiveTurn = {
            callbacks,
            signal,
            output: '',
            outputTruncated: false,
            resolve: (r) => { cleanup(); resolve(r); },
            reject: (e) => { cleanup(); reject(e); },
          };
          const armCancelFallback = (): void => {
            if (cancelFallbackTimer) return;
            cancelFallbackTimer = setTimeout(() => {
              if (activeTurn === myTurn) {
                markAbortedTurnId(activeTurnId);
                activeTurn = null;
                activeTurnId = undefined;
                myTurn.resolve({ content: myTurn.output, cancelled: true });
              }
            }, 2_000);
            (cancelFallbackTimer as unknown as { unref?: () => void }).unref?.();
          };
          const onAbort = (): void => {
            abortRequested = true;
            if (activeTurn === myTurn && activeTurnId) {
              void request('turn/interrupt', { threadId, turnId: activeTurnId }, 2_000).catch(() => {});
              armCancelFallback();
            } else if (activeTurn === myTurn) {
              if (!turnStartSettled && !countedAbortedStart) {
                countedAbortedStart = true;
                pendingAbortedTurnStarts += 1;
              }
              activeTurn = null;
              myTurn.resolve({ content: myTurn.output, cancelled: true });
            }
          };
          activeTurn = myTurn;
          signal.addEventListener('abort', onAbort, { once: true });
          const clearAbortedStartCounter = (): void => {
            turnStartSettled = true;
            if (countedAbortedStart) {
              countedAbortedStart = false;
              pendingAbortedTurnStarts = Math.max(0, pendingAbortedTurnStarts - 1);
            }
          };
          const normalizedTurnModel = activeModel ? normalizeCodexModelId(activeModel) : undefined;
          void request(
            'turn/start',
            {
              threadId,
              input: [{ type: 'text', text: fullPrompt }],
              ...(normalizedTurnModel ? { model: normalizedTurnModel } : {}),
              ...(sessionOpts.reasoningEffort && sessionOpts.reasoningEffort !== 'none'
                ? { effort: sessionOpts.reasoningEffort === 'max' ? 'high' : sessionOpts.reasoningEffort }
                : {}),
            },
            undefined,
            {
              onResolveSync: (res) => {
                clearAbortedStartCounter();
                const r = asRecord(res);
                const t = asRecord(r?.['turn']);
                const startedTurnId = typeof t?.['id'] === 'string' ? t['id'] : typeof r?.['turnId'] === 'string' ? r['turnId'] : undefined;
                if (activeTurn !== myTurn) {
                  if (abortRequested && startedTurnId) {
                    markAbortedTurnId(startedTurnId);
                    void request('turn/interrupt', { threadId, turnId: startedTurnId }, 2_000).catch(() => {});
                  }
                  return;
                }
                activeTurnId = startedTurnId;
                if (abortRequested && activeTurnId) {
                  markAbortedTurnId(activeTurnId);
                  void request('turn/interrupt', { threadId, turnId: activeTurnId }, 2_000).catch(() => {});
                  armCancelFallback();
                }
              },
              onRejectSync: () => {
                clearAbortedStartCounter();
              },
            },
          ).catch((err: unknown) => {
            if (activeTurn === myTurn) {
              activeTurn = null;
              myTurn.reject(err instanceof Error ? err : new Error(String(err)));
            }
          });
        });
      },
      steer: async (prompt: string) => {
        if (closed || stopping || disconnected) {
          throw new Error(
            disconnected && !closed && !stopping
              ? `Codex app-server disconnected${disconnectSuffix()}`
              : `Codex session "${sessionOpts.sessionId}" is closed`,
          );
        }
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
        if (closed || stopping || disconnected) {
          throw new Error(
            disconnected && !closed && !stopping
              ? `Codex app-server disconnected${disconnectSuffix()}`
              : `Codex session "${sessionOpts.sessionId}" is closed`,
          );
        }
        assertDriverModelCompatible('codex', model);
        const normalizedModel = normalizeCodexModelId(model);
        activeModel = model;
        if (normalizedModel) {
          await request('thread/setModel', { threadId, model: normalizedModel }).catch((err) => {
            if (closed || stopping || disconnected) throw err;
          });
        }
      },
      rollback: async (turns: number) => {
        if (closed || stopping || disconnected) {
          throw new Error(
            disconnected && !closed && !stopping
              ? `Codex app-server disconnected${disconnectSuffix()}`
              : `Codex session "${sessionOpts.sessionId}" is closed`,
          );
        }
        if (activeTurn !== null) {
          throw new Error(`Codex session "${sessionOpts.sessionId}" cannot roll back while a turn is in flight`);
        }
        if (!Number.isFinite(turns)) {
          throw new Error(`Invalid rollback turn count: ${turns}`);
        }
        const count = Math.floor(turns);
        if (count <= 0) return true;
        await request('thread/rollback', { threadId, numTurns: count });
        return true;
      },
      stop: async () => {
        if (stopPromise) return stopPromise;
        stopPromise = (async () => {
          if (closed) return;
          stopping = true;
          sessionAbort.abort();
          await stopChildGracefully(proc, {
            cancel: async () => {
              if (activeTurnId && !disconnected) {
                await request('turn/interrupt', { threadId, turnId: activeTurnId }, 2_000, { allowWhileStopping: true }).catch(() => {});
              }
            },
            graceMs: 250,
            forcedExitMs: 5_000,
          });
          closed = true;
          activeTurnId = undefined;
          for (const p of pending.values()) {
            if (p.timer) clearTimeout(p.timer);
            p.reject(new Error('Codex session stopped'));
          }
          pending.clear();
          if (activeTurn) {
            const turn = activeTurn;
            activeTurn = null;
            turn.reject(new Error('Codex session stopped'));
          }
        })();
        return stopPromise;
      },
    };
  }
}
