import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { DriverStatusRecord, RiskClass } from '@goodvibes/contracts';
import {
  assertDriverModelCompatible,
  buildCodexHarnessEnv,
  buildConciseHarnessAppendPrompt,
  buildNonOwnerPartyEnv,
  createStderrRingBuffer,
  drainStream,
  evaluateReadOnlyWorkspaceRootDeny,
  extractHarnessApprovalTargets,
  formatHandoffPrefix,
  hasHarnessWritePayload,
  inferProviderFamily,
  isNonOwnerTurn,
  isRateLimitOrQuotaError,
  NdjsonLineBuffer,
  partitionWorkspaceBinds,
  redactLocalText,
  resolveEffectiveHarnessRiskClass,
  resolveEffectiveTurnInputParty,
  resolveHarnessBinary,
  resolveHarnessSandboxBinds,
  resolveSafeProbeCwd,
  sanitizeMcpServers,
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
import { codexItemLabel, codexItemOutcome, codexItemOutput } from './tool-display.ts';
import { unrefTimer } from '@goodvibes/contracts';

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
  /** Enforce fail-closed OS containment (`boundary: 'required'` and upgrading `'host'` -> `'contain'`). */
  readonly requireOsContainment?: boolean | (() => boolean) | undefined;
  readonly handshakeTimeoutMs?: number | undefined;
  readonly spawnImpl?: CodexSpawnFn | undefined;
  readonly spawnContainedImpl?: typeof spawnContainedProcess | undefined;
  readonly onContainmentFallback?: ((warning: string) => void) | undefined;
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
const CODEX_RPC_TIMEOUT_MS = 30_000;
const CODEX_HARD_CANCEL_EVICT_MS = 5_000;
const MAX_CODEX_OUTPUT_BYTES = 4 * 1024 * 1024;
const MAX_CODEX_NDJSON_LINE_CHARS = 16 * 1024 * 1024;
const MAX_CODEX_ERROR_CHARS = 512;

function sanitizeDriverErrorText(raw: unknown): string {
  const str = raw instanceof Error ? raw.message : String(raw ?? '');
  const redacted = redactLocalText(str).trim();
  return redacted.length <= MAX_CODEX_ERROR_CHARS ? redacted : `${redacted.slice(0, MAX_CODEX_ERROR_CHARS - 3)}...`;
}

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

  private spawnAppServer(
    cwd: string,
    sandboxPolicy?: SpawnSandboxPolicy,
    turnInputParty?: DriverSessionOptions['turnInputParty'],
    workspaceBinds?: {
      readonly roRoots: readonly string[];
      readonly rwRoots: readonly string[];
      readonly primaryReadOnly?: boolean | undefined;
    },
    onFallbackWarning?: (warning: string) => void,
  ): CodexSubprocessLike {
    const bin = this.options.binaryPath ?? resolveHarnessBinary('codex', { env: this.options.env }) ?? 'codex';
    const sourceEnv = this.options.env ?? process.env;
    const effectiveParty = resolveEffectiveTurnInputParty(turnInputParty, sourceEnv);
    const partyEnv = buildNonOwnerPartyEnv(effectiveParty, sourceEnv);
    const env = buildCodexHarnessEnv(sourceEnv, partyEnv);
    if (this.options.spawnImpl) {
      return this.options.spawnImpl([bin, 'app-server'], { cwd, env });
    }
    const requireOsContainment =
      typeof this.options.requireOsContainment === 'function'
        ? this.options.requireOsContainment()
        : this.options.requireOsContainment === true;
    const requestedSandboxPolicy = sandboxPolicy ?? this.options.sandboxPolicy ?? 'contain';
    const effectiveSandboxPolicy: SpawnSandboxPolicy =
      requireOsContainment && requestedSandboxPolicy === 'host' ? 'contain' : requestedSandboxPolicy;
    const binds = resolveHarnessSandboxBinds('codex', { env });
    const mergedRoBinds = workspaceBinds && workspaceBinds.roRoots.length > 0
      ? [...new Set([...binds.extraRoBinds, ...workspaceBinds.roRoots])]
      : binds.extraRoBinds;
    const mergedRwBinds = workspaceBinds && workspaceBinds.rwRoots.length > 0
      ? [...new Set([...binds.extraRwBinds, ...workspaceBinds.rwRoots])]
      : binds.extraRwBinds;
    const spawnContained = this.options.spawnContainedImpl ?? spawnContainedProcess;
    let fallbackNotified = false;
    const notifyFallback = (warning: string): void => {
      if (fallbackNotified) return;
      fallbackNotified = true;
      onFallbackWarning?.(warning);
      if (this.options.onContainmentFallback) {
        this.options.onContainmentFallback(warning);
      } else {
        console.warn(`[goodvibes:codex] ${warning}`);
      }
    };
    const handle = spawnContained([bin, 'app-server'], {
      cwd,
      env,
      sandboxPolicy: effectiveSandboxPolicy,
      boundary: requireOsContainment ? 'required' : 'host-allowed',
      isolateNetwork: false,
      ...(workspaceBinds?.primaryReadOnly ? { readOnlyCwd: true } : {}),
      extraRoBinds: mergedRoBinds,
      extraRwBinds: mergedRwBinds,
      onContainmentFallback: notifyFallback,
    });
    if (handle.containmentStatus === 'unavailable' && handle.containmentWarning) {
      notifyFallback(handle.containmentWarning);
    }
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
    const probeAbort = new AbortController();
    const readerState: { current: ReadableStreamDefaultReader<Uint8Array> | null } = { current: null };
    let readerCancelPromise: Promise<void> | null = null;
    const cancelProbeReaderOnce = (): Promise<void> => {
      if (readerState.current && !readerCancelPromise) {
        readerCancelPromise = readerState.current.cancel().catch(() => {});
      }
      return readerCancelPromise ?? Promise.resolve();
    };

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
        unrefTimer(timer);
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
            if (err) p.reject(new Error(sanitizeDriverErrorText(err['message'] ?? 'Codex probe RPC error')));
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
        await (readerCancelPromise ?? reader.cancel().catch(() => {}));
        if (readerState.current === reader) readerState.current = null;
        reader.releaseLock();
        for (const p of pending.values()) {
          if (p.timer) clearTimeout(p.timer);
          p.reject(new Error('Codex probe disconnected'));
        }
        pending.clear();
      }
    };

    let readOutPromise: Promise<void> = Promise.resolve();
    try {
      if (!proc.stdin || !proc.stdout) return null;
      void drainStream(proc.stderr, undefined, probeAbort.signal);
      readOutPromise = readOut();
      await req('initialize', {
        clientInfo: { name: 'GoodVibes', version: '4.2.6' },
        capabilities: { experimentalApi: true },
      });
      writeMsg({ jsonrpc: '2.0', method: 'initialized', params: {} });
      return (await req(method, params)) as T;
    } catch {
      return null;
    } finally {
      closed = true;
      probeAbort.abort();
      await cancelProbeReaderOnce();
      await readOutPromise.catch(() => {});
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
      if (inferProviderFamily(id) !== 'openai') continue;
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
    const sourceEnv = this.options.env ?? process.env;
    const effectiveParty = resolveEffectiveTurnInputParty(sessionOpts.turnInputParty, sourceEnv);
    const isNonOwnerSession = isNonOwnerTurn(effectiveParty, sourceEnv);
    const isPlanMode = sessionOpts.permissionMode === 'plan';
    const isReadOnlySession = isPlanMode || isNonOwnerSession;
    const workspaceBinds = partitionWorkspaceBinds(
      sessionOpts.cwd,
      sessionOpts.additionalWorkspaceRoots,
      sessionOpts.readOnlyWorkspaceRoots,
      isReadOnlySession,
    );
    let pendingContainmentWarning: string | undefined;
    const proc = this.spawnAppServer(
      sessionOpts.cwd,
      sessionOpts.sandboxPolicy,
      effectiveParty,
      workspaceBinds,
      (warning) => { pendingContainmentWarning = warning; },
    );
    const handshakeTimeoutMs = Math.max(500, this.options.handshakeTimeoutMs ?? CODEX_HANDSHAKE_TIMEOUT_MS);

    let nextId = 1;
    let closed = false;
    let stopping = false;
    let disconnected = false;
    const sessionAbort = new AbortController();
    const streamAbort = new AbortController();
    let threadId = '';
    let activeTurnId: string | undefined;
    let pendingAbortedTurnStarts = 0;
    let pendingUntrackedAborts = 0;
    const abortedTurnIds = new Set<string>();
    const activeAbortedTurnIds = new Set<string>();
    const hardCancelTimersByTurnId = new Map<string, ReturnType<typeof setTimeout>>();
    const pendingStartHardCancelTimers = new Set<ReturnType<typeof setTimeout>>();
    const untrackedHardCancelTimers: ReturnType<typeof setTimeout>[] = [];
    const clearAllHardCancelTimers = (): void => {
      for (const t of hardCancelTimersByTurnId.values()) clearTimeout(t);
      hardCancelTimersByTurnId.clear();
      for (const t of pendingStartHardCancelTimers) clearTimeout(t);
      pendingStartHardCancelTimers.clear();
      while (untrackedHardCancelTimers.length > 0) {
        const t = untrackedHardCancelTimers.pop();
        if (t) clearTimeout(t);
      }
    };
    const clearHardCancelForTurnId = (id: string): void => {
      const t = hardCancelTimersByTurnId.get(id);
      if (t) {
        clearTimeout(t);
        hardCancelTimersByTurnId.delete(id);
      }
    };
    const clearOldestUntrackedHardCancel = (): void => {
      const t = untrackedHardCancelTimers.shift();
      if (t) clearTimeout(t);
    };
    const markAbortedTurnId = (id: string | undefined): void => {
      if (!id) {
        pendingUntrackedAborts += 1;
        return;
      }
      if (abortedTurnIds.size >= 64) {
        const oldest = abortedTurnIds.values().next().value;
        if (oldest !== undefined) abortedTurnIds.delete(oldest);
      }
      abortedTurnIds.add(id);
      if (activeAbortedTurnIds.size >= 64) {
        const oldestActive = activeAbortedTurnIds.values().next().value;
        if (oldestActive !== undefined) {
          activeAbortedTurnIds.delete(oldestActive);
          clearHardCancelForTurnId(oldestActive);
        }
      }
      activeAbortedTurnIds.add(id);
    };
    const effectiveApprovalPolicy: 'on-request' | 'untrusted' =
      isReadOnlySession || sessionOpts.permissionMode === 'ask' ? 'untrusted' : 'on-request';
    let completedTurns = 0;
    let activeTurnInterruptFn: (() => Promise<void>) | null = null;
    const pending = new Map<number, PendingReq>();

    interface ActiveTurn {
      callbacks: DriverTurnCallbacks;
      signal: AbortSignal;
      turnAbort: AbortController;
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

    const evictWedgedChild = (reason: string, leakedRpcId?: number): void => {
      clearAllHardCancelTimers();
      pendingAbortedTurnStarts = 0;
      pendingUntrackedAborts = 0;
      activeAbortedTurnIds.clear();
      if (leakedRpcId !== undefined) {
        const leaked = pending.get(leakedRpcId);
        if (leaked) {
          pending.delete(leakedRpcId);
          if (leaked.timer) clearTimeout(leaked.timer);
          leaked.onRejectSync?.();
          leaked.reject(new Error(reason));
        }
      }
      disconnected = true;
      sessionAbort.abort();
      streamAbort.abort();
      for (const p of pending.values()) {
        if (p.timer) clearTimeout(p.timer);
        p.onRejectSync?.();
        p.reject(new Error(reason));
      }
      pending.clear();
      if (activeTurn) {
        const turn = activeTurn;
        activeTurn = null;
        activeTurnId = undefined;
        turn.reject(new Error(reason));
      }
      if (!closed && !stopping) {
        void stopChildGracefully(proc, { graceMs: 250, forcedExitMs: 5_000 }).catch(() => {});
      }
    };

    const request = (
      method: string,
      params: unknown,
      timeoutMs: number = CODEX_RPC_TIMEOUT_MS,
      hooks?: {
        readonly onResolveSync?: ((val: unknown) => void) | undefined;
        readonly onRejectSync?: (() => void) | undefined;
        readonly allowWhileStopping?: boolean | undefined;
        readonly onAssignedId?: ((rpcId: number) => void) | undefined;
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
      hooks?.onAssignedId?.(id);
      return new Promise<unknown>((resolve, reject) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        if (timeoutMs && timeoutMs > 0) {
          timer = setTimeout(() => {
            if (pending.delete(id)) {
              hooks?.onRejectSync?.();
              reject(new Error(`Codex request "${method}" timed out after ${timeoutMs}ms`));
            }
          }, timeoutMs);
          unrefTimer(timer);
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
      if (
        !turnRef
        || turnRef.signal.aborted
        || turnRef.turnAbort.signal.aborted
        || sessionAbort.signal.aborted
        || closed
        || stopping
      ) {
        return { approved: false, scope: 'once' };
      }
      const approvalSignal = AbortSignal.any([turnRef.signal, turnRef.turnAbort.signal, sessionAbort.signal]);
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
      const hasUnsettledAbortedTurn =
        pendingAbortedTurnStarts > 0 || activeAbortedTurnIds.size > 0 || pendingUntrackedAborts > 0;
      const isStaleReqTurn = !activeTurn
        || isForeignThread
        || (hasUnsettledAbortedTurn && !reqTurnId)
        || (pendingAbortedTurnStarts > 0 && !activeTurnId)
        || Boolean(reqTurnId && (abortedTurnIds.has(reqTurnId) || (activeTurnId && reqTurnId !== activeTurnId)));
      if (
        method === 'item/commandExecution/requestApproval'
        || method === 'item/fileChange/requestApproval'
        || method === 'item/permissions/requestApproval'
      ) {
        const isCmd = method.includes('command');
        const isPerm = method.includes('permissions');
        const toolName = isCmd ? 'exec' : isPerm ? 'permissions' : 'write';
        const baseRiskClass: 'exec' | 'admin' | 'write' = isCmd ? 'exec' : isPerm ? 'admin' : 'write';
        const carriesWritePayload = hasHarnessWritePayload(params);
        const effectiveRiskClass: RiskClass = resolveEffectiveHarnessRiskClass(
          baseRiskClass,
          isCmd,
          carriesWritePayload,
        );
        if (isStaleReqTurn || isNonOwnerSession || (isPlanMode && effectiveRiskClass !== 'exec')) {
          writeMsg({ jsonrpc: '2.0', id, result: { decision: 'decline' } });
          return;
        }
        const approvalKind: 'command' | 'file-change' | 'permissions' =
          isPerm ? 'permissions' : effectiveRiskClass === 'write' ? 'file-change' : 'command';
        const extracted = extractHarnessApprovalTargets({
          toolName,
          riskClass: effectiveRiskClass,
          kind: approvalKind,
          rawInput: params,
        });
        const command = extracted.primaryCommand;
        const targetPaths = [...extracted.targetPaths];
        const unverifiableReason = extracted.unverifiableReason;
        const effectiveRawInput = (extracted.normalizedRawInput as Record<string, unknown> | undefined) ?? params;
        const roDenyReason = evaluateReadOnlyWorkspaceRootDeny({
          readOnlyWorkspaceRoots: sessionOpts.readOnlyWorkspaceRoots,
          workspaceRoot: sessionOpts.cwd,
          toolName,
          riskClass: effectiveRiskClass,
          kind: approvalKind,
          targetPaths,
          rawInput: effectiveRawInput,
          carriesWritePayload,
        });
        if (roDenyReason || (isPlanMode && Boolean(unverifiableReason))) {
          writeMsg({ jsonrpc: '2.0', id, result: { decision: 'decline' } });
          return;
        }
        const outcome = await evaluateCodexApproval({
          callId: String(params['itemId'] ?? params['approvalId'] ?? randomUUID()),
          toolName,
          // Never downgrade 'write' or 'admin' down to 'exec', and always elevate write-bearing payloads to 'write'.
          riskClass: effectiveRiskClass,
          kind: approvalKind,
          summary: command ? `Codex command: ${redactLocalText(command).slice(0, 80)}` : `Codex ${method}`,
          command,
          ...(targetPaths.length > 0 ? { targetPaths } : {}),
          rawInput: effectiveRawInput,
          ...(unverifiableReason ? { unverifiableReason } : {}),
        });
        // Always reply single-use `'accept'` (never `'acceptForSession'`) so GoodVibes PolicyGate
        // evaluates hard rails on every subsequent Codex call.
        const decision = outcome.approved ? 'accept' : 'decline';
        writeMsg({ jsonrpc: '2.0', id, result: { decision } });
        return;
      }

      if (method === 'item/tool/requestUserInput') {
        const questions = Array.isArray(params['questions']) ? params['questions'] : [];
        if (isStaleReqTurn || isNonOwnerSession || isPlanMode) {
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
        const toolName = String(params['toolName'] ?? 'codex_user_input');
        const extracted = extractHarnessApprovalTargets({
          toolName,
          riskClass: 'write',
          kind: 'tool',
          rawInput: params,
        });
        const command = extracted.primaryCommand;
        const targetPaths = [...extracted.targetPaths];
        const unverifiableReason = extracted.unverifiableReason;
        const effectiveRawInput = (extracted.normalizedRawInput as Record<string, unknown> | undefined) ?? params;
        const userInputKind: 'command' | 'file-change' | 'tool' =
          extracted.commands.length > 0 ? 'command' : targetPaths.length > 0 ? 'file-change' : 'tool';
        const roDenyReason = evaluateReadOnlyWorkspaceRootDeny({
          readOnlyWorkspaceRoots: sessionOpts.readOnlyWorkspaceRoots,
          workspaceRoot: sessionOpts.cwd,
          toolName,
          riskClass: 'write',
          kind: userInputKind,
          targetPaths,
          rawInput: effectiveRawInput,
          carriesWritePayload: hasHarnessWritePayload(params),
        });
        if (roDenyReason) {
          const answers = Object.create(null) as Record<string, { readonly answers: readonly string[] }>;
          for (let i = 0; i < questions.length; i += 1) {
            const qr = asRecord(questions[i]);
            const qId = typeof qr?.['id'] === 'string' && qr['id'].trim() ? qr['id'].trim() : `q_${i}`;
            answers[qId] = { answers: ['no'] };
          }
          writeMsg({ jsonrpc: '2.0', id, result: { answers } });
          return;
        }
        // Preserve 'write' riskClass (never downgrade to 'exec' where benign read-only commands could fast-path).
        const outcome = await evaluateCodexApproval({
          callId: String(params['itemId'] ?? randomUUID()),
          toolName,
          riskClass: 'write',
          kind: userInputKind,
          summary: redactLocalText(
            qTexts.join('; ') || (command ? `Codex user input: ${command}` : 'Codex tool requested confirmation'),
          ).slice(0, 120),
          ...(command ? { command } : {}),
          ...(targetPaths.length > 0 ? { targetPaths } : {}),
          rawInput: effectiveRawInput,
          ...(unverifiableReason ? { unverifiableReason } : {}),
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

    const safeInvokeCallback = (fn: () => void): void => {
      try {
        fn();
      } catch {
        /* isolate observer callback errors from Codex transport loop */
      }
    };

    const handleNotification = (method: string, params: Record<string, unknown>): void => {
      const notifThreadId = extractParamThreadId(params);
      if (notifThreadId && threadId && notifThreadId !== threadId) {
        return;
      }
      const notifTurnObj = asRecord(params['turn']);
      const notifTurnId = typeof notifTurnObj?.['id'] === 'string'
        ? notifTurnObj['id']
        : typeof params['turnId'] === 'string'
          ? params['turnId']
          : undefined;
      if (method === 'turn/completed') {
        if (notifTurnId) {
          if (activeAbortedTurnIds.delete(notifTurnId)) {
            clearHardCancelForTurnId(notifTurnId);
            return;
          }
        } else if (pendingUntrackedAborts > 0) {
          // Consume the stale untagged `turn/completed` from an aborted untagged turn BEFORE
          // the `!activeTurn` or `hasUnsettledAbortedTurn` guards so the session never deadlocks!
          pendingUntrackedAborts = Math.max(0, pendingUntrackedAborts - 1);
          clearOldestUntrackedHardCancel();
          return;
        }
      }
      if (!activeTurn) return;
      if (pendingAbortedTurnStarts > 0 && !activeTurnId) return;
      const hasUnsettledAbortedTurn =
        pendingAbortedTurnStarts > 0 || activeAbortedTurnIds.size > 0 || pendingUntrackedAborts > 0;
      if (hasUnsettledAbortedTurn && !notifTurnId) {
        return;
      }
      if (notifTurnId && (abortedTurnIds.has(notifTurnId) || (activeTurnId && notifTurnId !== activeTurnId))) {
        return;
      }
      if (method === 'item/agentMessage/delta') {
        const delta = typeof params['delta'] === 'string' ? params['delta'] : '';
        if (delta) {
          const turnRef = activeTurn;
          if (turnRef.output.length + delta.length <= MAX_CODEX_OUTPUT_BYTES) {
            turnRef.output += delta;
          } else if (!turnRef.outputTruncated) {
            const rem = Math.max(0, MAX_CODEX_OUTPUT_BYTES - turnRef.output.length);
            if (rem > 0) turnRef.output += delta.slice(0, rem);
            turnRef.outputTruncated = true;
          }
          safeInvokeCallback(() => {
            turnRef.callbacks.onDelta(delta);
          });
        }
      } else if (method === 'item/started') {
        const item = asRecord(params['item']) ?? params;
        const callId = String(item['id'] ?? randomUUID());
        const type = String(item['type'] ?? 'tool');
        if (type !== 'agentMessage') {
          const turnRef = activeTurn;
          safeInvokeCallback(() => {
            turnRef.callbacks.onToolCall({
              callId,
              toolName: type,
              label: redactLocalText(codexItemLabel(item, sessionOpts.cwd)),
              status: 'running',
              startedAt: Date.now(),
            });
          });
        }
      } else if (method === 'item/completed') {
        const item = asRecord(params['item']) ?? params;
        const callId = String(item['id'] ?? '');
        const type = String(item['type'] ?? 'tool');
        if (callId && type !== 'agentMessage') {
          const turnRef = activeTurn;
          const status = item['status'] === 'failed' || item['status'] === 'declined' ? 'error' : 'done';
          const { detail, error } = codexItemOutcome(item);
          safeInvokeCallback(() => {
            turnRef.callbacks.onToolResult(callId, status, detail, error && redactLocalText(error), codexItemOutput(item, sessionOpts.cwd));
          });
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
        const turnRef = activeTurn;
        turnRef.usage = turnUsage;
        safeInvokeCallback(() => {
          turnRef.callbacks.onUsage?.(turnUsage);
        });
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
          const rawErrStr = typeof rawErr === 'string'
            ? rawErr
            : typeof errRec?.['message'] === 'string'
              ? errRec['message']
              : 'Codex turn failed';
          const errStr = sanitizeDriverErrorText(rawErrStr);
          const prefix = isRateLimitOrQuotaError(rawErrStr) ? 'Codex rate/quota limit reached: ' : '';
          turn.reject(new Error(`${prefix}${errStr}`));
        } else {
          const isCancelled = status === 'interrupted' || status === 'cancelled';
          if (!isCancelled) completedTurns += 1;
          turn.resolve({
            content: turn.output,
            cancelled: isCancelled,
            ...(turn.usage ? { usage: turn.usage } : {}),
          });
        }
      }
    };

    const readLoop = async (): Promise<void> => {
      const reader = proc.stdout.getReader();
      const decoder = new TextDecoder();
      const lineBuf = new NdjsonLineBuffer(MAX_CODEX_NDJSON_LINE_CHARS);
      let cancelPromise: Promise<void> | null = null;
      const cancelReaderOnce = (): Promise<void> => {
        if (!cancelPromise) cancelPromise = reader.cancel().catch(() => {});
        return cancelPromise;
      };
      const onStreamAbort = (): void => {
        void cancelReaderOnce();
      };
      if (streamAbort.signal.aborted) {
        await cancelReaderOnce();
        reader.releaseLock();
        return;
      }
      streamAbort.signal.addEventListener('abort', onStreamAbort, { once: true });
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
              p.reject(new Error(sanitizeDriverErrorText(err['message'] ?? 'Codex RPC error')));
            } else {
              p.onResolveSync?.(msg['result']);
              p.resolve(msg['result']);
            }
          }
        }
      };
      try {
        while (!closed && !streamAbort.signal.aborted) {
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
        if (!streamAbort.signal.aborted && !closed && !stopping) {
          stderrRing.append(err instanceof Error ? err.message : String(err));
        }
      } finally {
        streamAbort.signal.removeEventListener('abort', onStreamAbort);
        clearAllHardCancelTimers();
        disconnected = true;
        await cancelReaderOnce();
        reader.releaseLock();
        sessionAbort.abort();
        streamAbort.abort();
        if (!closed && !stopping) {
          void stopChildGracefully(proc, { graceMs: 250, forcedExitMs: 5_000 }).catch(() => {});
        }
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

    void drainStream(proc.stderr, stderrRing, streamAbort.signal);
    void readLoop();

    try {
      await request('initialize', {
        clientInfo: { name: 'GoodVibes', version: '4.2.6' },
        capabilities: { experimentalApi: true },
      }, handshakeTimeoutMs);
      writeMsg({ jsonrpc: '2.0', method: 'initialized', params: {} });

      const mcpServersCfg = Object.create(null) as Record<string, unknown>;
      if (!isReadOnlySession) {
        for (const s of sanitizeMcpServers(sessionOpts.mcpServers)) {
          if (s.command && s.command.length > 0 && s.command[0]) {
            mcpServersCfg[s.id] = {
              command: s.command[0],
              args: s.command.slice(1),
              ...(s.env && Object.keys(s.env).length > 0 ? { env: s.env } : {}),
            };
          } else if (s.url) {
            mcpServersCfg[s.id] = {
              url: s.url,
              ...(s.headers && Object.keys(s.headers).length > 0 ? { http_headers: s.headers } : {}),
            };
          }
        }
      }
      const developerInstructions = buildConciseHarnessAppendPrompt({
        cwd: sessionOpts.cwd,
        mcpServerIds: Object.keys(mcpServersCfg),
        ...(isReadOnlySession ? { extraNote: 'Read-only session: inspect files only; do not modify files or run mutating commands.' } : {}),
      });
      // ALWAYS enforce sandbox: 'read-only' + explicit approvalPolicy so ambient ~/.codex/config.toml
      // (`workspace-write` / `danger-full-access`) can NEVER auto-execute writes/commands past GoodVibes policy.
      const normalizedStartModel = sessionOpts.model ? normalizeCodexModelId(sessionOpts.model) : undefined;
      const started = asRecord(await request('thread/start', {
        cwd: sessionOpts.cwd,
        sandbox: 'read-only',
        approvalPolicy: effectiveApprovalPolicy,
        developerInstructions,
        ...(normalizedStartModel ? { model: normalizedStartModel } : {}),
        ...(Object.keys(mcpServersCfg).length > 0 ? { config: { mcp_servers: mcpServersCfg } } : {}),
      }, handshakeTimeoutMs));
      const threadObj = asRecord(started?.['thread']);
      threadId = String(threadObj?.['id'] ?? started?.['threadId'] ?? sessionOpts.sessionId);
    } catch (err) {
      closed = true;
      sessionAbort.abort();
      streamAbort.abort();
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
        if (pendingContainmentWarning) {
          const warnText = pendingContainmentWarning;
          pendingContainmentWarning = undefined;
          const warnCallId = `sandbox-warning-codex-${Date.now()}`;
          const warnTs = Date.now();
          callbacks.onToolCall({
            callId: warnCallId,
            toolName: 'sandbox_warning',
            status: 'done',
            label: 'Unconfined launch (codex): running without OS sandbox',
            detail: warnText,
            startedAt: warnTs,
            finishedAt: warnTs,
          });
          callbacks.onToolResult(warnCallId, 'done', warnText);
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
          let turnStartRpcId: number | undefined;
          let trackedAsUntrackedAbort = false;
          let hardCancelTimer: ReturnType<typeof setTimeout> | null = null;
          let hardCancelTimerBucket: 'pending-start' | 'untracked' | 'turn-id' | null = null;
          let hardCancelTimerTurnId: string | undefined;
          let cancelFallbackTimer: ReturnType<typeof setTimeout> | null = null;
          const turnAbort = new AbortController();
          const removeHardCancelTimerFromBucket = (timer: ReturnType<typeof setTimeout>): void => {
            pendingStartHardCancelTimers.delete(timer);
            const idx = untrackedHardCancelTimers.indexOf(timer);
            if (idx !== -1) untrackedHardCancelTimers.splice(idx, 1);
            if (hardCancelTimerTurnId && hardCancelTimersByTurnId.get(hardCancelTimerTurnId) === timer) {
              hardCancelTimersByTurnId.delete(hardCancelTimerTurnId);
            }
          };
          const armHardCancelEviction = (
            bucket: 'pending-start' | 'untracked' | 'turn-id',
            detachedTurnId?: string,
          ): void => {
            if (hardCancelTimer) return;
            const timer = setTimeout(() => {
              hardCancelTimer = null;
              hardCancelTimerBucket = null;
              removeHardCancelTimerFromBucket(timer);
              // Bound hung-cancel teardown (matching MuseAgentDriver/AcpAgentDriver): if Codex ignores
              // turn/interrupt and never emits turn/completed within 5s, evict the wedged child so
              // subsequent untagged turns and approvals are NEVER permanently blackholed.
              evictWedgedChild('Codex app-server hung after turn/interrupt', turnStartRpcId);
            }, CODEX_HARD_CANCEL_EVICT_MS);
            unrefTimer(timer);
            hardCancelTimer = timer;
            hardCancelTimerBucket = bucket;
            hardCancelTimerTurnId = detachedTurnId;
            if (bucket === 'turn-id' && detachedTurnId) {
              const prev = hardCancelTimersByTurnId.get(detachedTurnId);
              if (prev) clearTimeout(prev);
              hardCancelTimersByTurnId.set(detachedTurnId, timer);
            } else if (bucket === 'pending-start') {
              pendingStartHardCancelTimers.add(timer);
            } else {
              untrackedHardCancelTimers.push(timer);
            }
          };
          const triggerInterrupt = async (): Promise<void> => {
            abortRequested = true;
            turnAbort.abort();
            if (activeTurn === myTurn && activeTurnId) {
              armCancelFallback();
              await request('turn/interrupt', { threadId, turnId: activeTurnId }, 2_000).catch(() => {});
            } else if (activeTurn === myTurn) {
              if (!turnStartSettled) {
                if (!countedAbortedStart) {
                  countedAbortedStart = true;
                  pendingAbortedTurnStarts += 1;
                }
                armHardCancelEviction('pending-start');
              } else {
                // `turn/start` already settled without a `turnId`: track this in-flight untagged
                // abort so its late deltas/approvals/`turn/completed` are drained instead of bleeding
                // into the next turn, arm bounded hard-cancel eviction, and best-effort interrupt.
                trackedAsUntrackedAbort = true;
                markAbortedTurnId(undefined);
                armHardCancelEviction('untracked');
                void request('turn/interrupt', { threadId }, 2_000).catch(() => {});
              }
              activeTurn = null;
              myTurn.resolve({ content: myTurn.output, cancelled: true });
            }
          };
          const cleanup = (): void => {
            signal.removeEventListener('abort', onAbort);
            if (activeTurnInterruptFn === triggerInterrupt) {
              activeTurnInterruptFn = null;
            }
            turnAbort.abort();
            if (cancelFallbackTimer) {
              clearTimeout(cancelFallbackTimer);
              cancelFallbackTimer = null;
            }
          };
          const myTurn: ActiveTurn = {
            callbacks,
            signal,
            turnAbort,
            output: '',
            outputTruncated: false,
            resolve: (r) => { cleanup(); resolve(r); },
            reject: (e) => { cleanup(); reject(e); },
          };
          const armCancelFallback = (): void => {
            if (cancelFallbackTimer) return;
            cancelFallbackTimer = setTimeout(() => {
              if (activeTurn === myTurn) {
                const detachedTurnId = activeTurnId;
                if (detachedTurnId) {
                  markAbortedTurnId(detachedTurnId);
                  armHardCancelEviction('turn-id', detachedTurnId);
                } else if (!turnStartSettled) {
                  if (!countedAbortedStart) {
                    countedAbortedStart = true;
                    pendingAbortedTurnStarts += 1;
                  }
                  armHardCancelEviction('pending-start');
                } else {
                  trackedAsUntrackedAbort = true;
                  markAbortedTurnId(undefined);
                  armHardCancelEviction('untracked');
                }
                activeTurn = null;
                activeTurnId = undefined;
                myTurn.resolve({ content: myTurn.output, cancelled: true });
              }
            }, 2_000);
            unrefTimer(cancelFallbackTimer);
          };
          const onAbort = (): void => {
            void triggerInterrupt();
          };
          activeTurn = myTurn;
          activeTurnInterruptFn = triggerInterrupt;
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
            CODEX_RPC_TIMEOUT_MS,
            {
              onAssignedId: (rpcId) => {
                turnStartRpcId = rpcId;
              },
              onResolveSync: (res) => {
                clearAbortedStartCounter();
                const r = asRecord(res);
                const t = asRecord(r?.['turn']);
                const startedTurnId = typeof t?.['id'] === 'string' ? t['id'] : typeof r?.['turnId'] === 'string' ? r['turnId'] : undefined;
                if (activeTurn !== myTurn) {
                  if (abortRequested) {
                    if (startedTurnId) {
                      if (trackedAsUntrackedAbort) {
                        trackedAsUntrackedAbort = false;
                        pendingUntrackedAborts = Math.max(0, pendingUntrackedAborts - 1);
                      }
                      if (hardCancelTimer) {
                        removeHardCancelTimerFromBucket(hardCancelTimer);
                        hardCancelTimerBucket = 'turn-id';
                        hardCancelTimerTurnId = startedTurnId;
                        const prev = hardCancelTimersByTurnId.get(startedTurnId);
                        if (prev && prev !== hardCancelTimer) clearTimeout(prev);
                        hardCancelTimersByTurnId.set(startedTurnId, hardCancelTimer);
                      } else {
                        armHardCancelEviction('turn-id', startedTurnId);
                      }
                      markAbortedTurnId(startedTurnId);
                      void request('turn/interrupt', { threadId, turnId: startedTurnId }, 2_000).catch(() => {});
                    } else {
                      if (!trackedAsUntrackedAbort) {
                        trackedAsUntrackedAbort = true;
                        markAbortedTurnId(undefined);
                      }
                      if (hardCancelTimer) {
                        if (hardCancelTimerBucket !== 'untracked') {
                          removeHardCancelTimerFromBucket(hardCancelTimer);
                          hardCancelTimerBucket = 'untracked';
                          hardCancelTimerTurnId = undefined;
                          untrackedHardCancelTimers.push(hardCancelTimer);
                        }
                      } else {
                        armHardCancelEviction('untracked');
                      }
                      void request('turn/interrupt', { threadId }, 2_000).catch(() => {});
                    }
                  }
                  return;
                }
                activeTurnId = startedTurnId;
                if (abortRequested && activeTurnId) {
                  // Do NOT mark `activeTurnId` in `abortedTurnIds` while `myTurn` is still activeTurn:
                  // doing so would self-drop `turn/completed`. `armCancelFallback` marks it if 2s elapses.
                  void request('turn/interrupt', { threadId, turnId: activeTurnId }, 2_000).catch(() => {});
                  armCancelFallback();
                }
              },
              onRejectSync: () => {
                clearAbortedStartCounter();
                if (abortRequested && activeTurn !== myTurn) {
                  if (trackedAsUntrackedAbort) {
                    trackedAsUntrackedAbort = false;
                    pendingUntrackedAborts = Math.max(0, pendingUntrackedAborts - 1);
                  }
                  if (hardCancelTimer) {
                    clearTimeout(hardCancelTimer);
                    removeHardCancelTimerFromBucket(hardCancelTimer);
                    hardCancelTimer = null;
                    hardCancelTimerBucket = null;
                    hardCancelTimerTurnId = undefined;
                  }
                }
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
        if (pendingAbortedTurnStarts > 0 || activeAbortedTurnIds.size > 0 || pendingUntrackedAborts > 0) {
          throw new Error(`Cannot steer Codex session "${sessionOpts.sessionId}" while aborted turn is draining`);
        }
        if (!activeTurn || !activeTurnId) {
          throw new Error(`Cannot steer Codex session "${sessionOpts.sessionId}": no active turn in flight`);
        }
        await request(
          'turn/steer',
          {
            threadId,
            expectedTurnId: activeTurnId,
            input: [{ type: 'text', text: prompt }],
          },
          CODEX_RPC_TIMEOUT_MS,
        );
      },
      interrupt: async () => {
        if (activeTurnInterruptFn) {
          await activeTurnInterruptFn();
        } else if (activeTurnId) {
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
          await request('thread/setModel', { threadId, model: normalizedModel }, handshakeTimeoutMs).catch((err) => {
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
        if (pendingAbortedTurnStarts > 0 || activeAbortedTurnIds.size > 0 || pendingUntrackedAborts > 0) {
          throw new Error(`Codex session "${sessionOpts.sessionId}" cannot roll back while an aborted turn is draining`);
        }
        if (!Number.isFinite(turns)) {
          throw new Error(`Invalid rollback turn count: ${turns}`);
        }
        const count = Math.floor(turns);
        if (count <= 0) return true;
        await request('thread/rollback', { threadId, numTurns: count }, CODEX_RPC_TIMEOUT_MS);
        completedTurns = Math.max(0, completedTurns - count);
        return true;
      },
      stop: async () => {
        if (stopPromise) return stopPromise;
        stopPromise = (async () => {
          if (closed) return;
          stopping = true;
          clearAllHardCancelTimers();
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
          streamAbort.abort();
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
