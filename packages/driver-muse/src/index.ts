import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { DriverStatusRecord, RiskClass } from '@goodvibes/contracts';
import {
  assertDriverModelCompatible,
  buildMuseHarnessEnv,
  buildNonOwnerPartyEnv,
  createStderrRingBuffer,
  drainStream,
  evaluateReadOnlyWorkspaceRootDeny,
  extractHarnessApprovalTargets,
  formatHandoffPrefix,
  hasHarnessWritePayload,
  isNonOwnerTurn,
  NdjsonLineBuffer,
  partitionWorkspaceBinds,
  redactLocalText,
  resolveEffectiveHarnessRiskClass,
  resolveEffectiveTurnInputParty,
  resolveHarnessBinary,
  resolveHarnessSandboxBinds,
  type AgentDriver,
  type DriverModelInfo,
  type DriverSession,
  type DriverSessionOptions,
  type DriverTurnCallbacks,
  type DriverTurnResult,
  type DriverTurnUsage,
  type DriverUsageLimits,
} from '@goodvibes/driver-core';
import { spawnContainedProcess, stopChildGracefully, type SpawnSandboxPolicy } from '@goodvibes/sandbox';
import {
  checkMuseStatus,
  isMuseUsageLimitFailure,
  museUsageLimitResetAt,
  museUsageToLimits,
  probeMuseModels,
  type MuseCommandRunner,
} from './capabilities.ts';
import {
  buildMuseMcpServersConfig,
  buildMuseServeArgs,
  DEFAULT_MUSE_MODELS,
  executeMuseRollback,
  extractMuseApprovalId,
  getEnvCaseInsensitive,
  sanitizeMuseErrorText as sanitizeDriverErrorText,
} from './session-helpers.ts';
import { unrefTimer } from '@goodvibes/contracts';

export { buildMuseServeArgs } from './session-helpers.ts';

export {
  checkMuseStatus,
  isMuseUsageLimitFailure,
  MUSE_LATEST_DATE_MS,
  museUsageLimitResetAt,
  museUsageToLimits,
  parseMuseVersion,
  probeMuseModels,
  type MuseCommandRunner,
  type MuseProbeSpawnFn,
  type MuseStatusCheck,
} from './capabilities.ts';

export interface MuseSubprocessLike {
  readonly pid?: number | undefined;
  readonly stdin: { write(data: string | Uint8Array): unknown; flush?: () => unknown; end?: () => unknown };
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr?: ReadableStream<Uint8Array> | undefined;
  readonly exited: Promise<number>;
  kill(signal?: number | NodeJS.Signals): void;
}

export type MuseSpawnFn = (
  cmd: readonly string[],
  opts: { readonly cwd: string; readonly env: Record<string, string> },
) => MuseSubprocessLike;

export interface MuseDriverOptions {
  readonly binaryPath?: string | undefined;
  readonly sandboxPolicy?: SpawnSandboxPolicy | undefined;
  /** Enforce fail-closed OS containment (`boundary: 'required'` and upgrading `'host'` -> `'contain'`). */
  readonly requireOsContainment?: boolean | (() => boolean) | undefined;
  readonly spawnImpl?: MuseSpawnFn | undefined;
  readonly spawnContainedImpl?: typeof spawnContainedProcess | undefined;
  readonly onContainmentFallback?: ((warning: string) => void) | undefined;
  readonly statusRunImpl?: MuseCommandRunner | undefined;
  readonly env?: Record<string, string | undefined> | undefined;
}

interface PendingReq {
  readonly resolve: (val: unknown) => void;
  readonly reject: (err: Error) => void;
  readonly timer?: ReturnType<typeof setTimeout> | undefined;
  readonly onResolveSync?: ((val: unknown) => void) | undefined;
  readonly onRejectSync?: (() => void) | undefined;
}

const MAX_MUSE_OUTPUT_BYTES = 4 * 1024 * 1024;
const MAX_MUSE_ITEM_PREFIX_BYTES = 64 * 1024;
const MAX_MUSE_NDJSON_LINE_CHARS = 16 * 1024 * 1024;
const MAX_MUSE_TRACKED_ITEMS = 256;

/** Strip `meta/` or `meta:` prefix before passing a model ID to Muse Code MSP. */
export function normalizeMuseModelId(raw: string): string | undefined {
  const cleaned = raw.trim().replace(/^meta[/:]/i, '').trim();
  return cleaned || undefined;
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

/**
 * Meta Muse Code CLI driver (`muse serve --trust-workspace`) over MSP stdio
 * NDJSON JSON-RPC 2.0:
 * - Spawns through `@goodvibes/sandbox`'s `spawnContainedProcess` (OS `bwrap`/Seatbelt containment)
 * - Enforces `permissionProfile: ':ask-me'`, `approvalMode: 'promptUnmatched'`, and `disableSandbox: false`
 * - Supports `session/resume` with `sessionNotFound` fallback to `session/start`
 * - Bridges `approval/requested` (matching `availableChoices` `choiceId` when provided) + `approval/resolved`
 * - Tracks `session/tokenUsage`, `item/started`/`item/updated`/`item/completed` revisions, `usage/changed`,
 *   and 429 reset timestamps (`museUsageLimitResetAt`).
 */
export class MuseAgentDriver implements AgentDriver {
  readonly id = 'muse' as const;
  readonly displayName = 'Muse Code CLI';
  readonly capabilities = {
    streaming: true,
    tools: true,
    steer: true,
    rollback: true,
    usageProbe: true,
  } as const;

  private lastUsage: DriverUsageLimits = {
    driverId: 'muse',
    available: false,
    summary: 'Quota updates arrive from Muse session events',
    windows: [],
  };

  constructor(private readonly options: MuseDriverOptions = {}) {}

  async probeStatus(): Promise<DriverStatusRecord> {
    if (this.options.statusRunImpl) {
      const checked = await checkMuseStatus({
        binaryPath: this.options.binaryPath,
        env: this.options.env,
        requireOsContainment: this.options.requireOsContainment,
        runImpl: this.options.statusRunImpl,
      });
      const home = getEnvCaseInsensitive(this.options.env, 'HOME') || getEnvCaseInsensitive(this.options.env, 'USERPROFILE') || homedir();
      const hasAuthPresence = Boolean(
        this.options.spawnImpl
        || (home && (existsSync(join(home, '.muse', 'auth.json')) || existsSync(join(home, '.config', 'muse')))),
      );
      return {
        id: 'muse',
        displayName: this.displayName,
        installed: checked.installed && !checked.incompleteInstall,
        authenticated: checked.installed && !checked.incompleteInstall && hasAuthPresence,
        ...(checked.version ? { version: checked.version } : {}),
        ...(checked.binaryPath ? { binaryPath: checked.binaryPath } : {}),
        models: DEFAULT_MUSE_MODELS.map((m) => m.id),
        capabilities: this.capabilities,
      };
    }
    const bin = this.options.binaryPath ?? 'muse';
    const found = this.options.spawnImpl ? bin : resolveHarnessBinary(bin, { env: this.options.env });
    const home = getEnvCaseInsensitive(this.options.env, 'HOME') || getEnvCaseInsensitive(this.options.env, 'USERPROFILE') || homedir();
    const hasAuthPresence = Boolean(
      this.options.spawnImpl
      || (home && (existsSync(join(home, '.muse', 'auth.json')) || existsSync(join(home, '.config', 'muse')))),
    );
    return {
      id: 'muse',
      displayName: this.displayName,
      installed: Boolean(found),
      authenticated: Boolean(found) && hasAuthPresence,
      ...(found ? { binaryPath: found } : {}),
      models: DEFAULT_MUSE_MODELS.map((m) => m.id),
      capabilities: this.capabilities,
    };
  }

  async probeModels(): Promise<readonly DriverModelInfo[]> {
    const probed = await probeMuseModels({
      binaryPath: this.options.binaryPath,
      env: this.options.env,
      sandboxPolicy: this.options.sandboxPolicy,
      requireOsContainment: this.options.requireOsContainment,
      spawnImpl: this.options.spawnImpl,
      spawnContainedImpl: this.options.spawnContainedImpl,
    });
    return probed.length > 0 ? probed : DEFAULT_MUSE_MODELS;
  }

  async probeUsage(): Promise<DriverUsageLimits> {
    return this.lastUsage;
  }

  async startSession(sessionOpts: DriverSessionOptions): Promise<DriverSession> {
    assertDriverModelCompatible('muse', sessionOpts.model);
    const bin = this.options.binaryPath ?? resolveHarnessBinary('muse', { env: this.options.env }) ?? 'muse';
    const sourceEnv = this.options.env ?? process.env;
    const effectiveParty = resolveEffectiveTurnInputParty(sessionOpts.turnInputParty, sourceEnv);
    const partyEnv = buildNonOwnerPartyEnv(effectiveParty, sourceEnv);
    const env = buildMuseHarnessEnv(sourceEnv, partyEnv);
    const isNonOwnerSession = isNonOwnerTurn(effectiveParty, env);
    const isReadOnlySession =
      sessionOpts.permissionMode === 'plan' || isNonOwnerSession;
    const workspaceBinds = partitionWorkspaceBinds(
      sessionOpts.cwd,
      sessionOpts.additionalWorkspaceRoots,
      sessionOpts.readOnlyWorkspaceRoots,
      isReadOnlySession,
    );
    const extraWorkspaceRoots = workspaceBinds.allAdditionalRoots;
    const allWorkspaceRoots = [sessionOpts.cwd, ...extraWorkspaceRoots];
    const museServeArgs = buildMuseServeArgs(bin, isReadOnlySession, extraWorkspaceRoots);

    let proc: MuseSubprocessLike;
    let pendingContainmentWarning: string | undefined;
    if (this.options.spawnImpl) {
      proc = this.options.spawnImpl(museServeArgs, { cwd: sessionOpts.cwd, env });
    } else {
      const requireOsContainment =
        typeof this.options.requireOsContainment === 'function'
          ? this.options.requireOsContainment()
          : this.options.requireOsContainment === true;
      const requestedSandboxPolicy = sessionOpts.sandboxPolicy ?? this.options.sandboxPolicy ?? 'contain';
      const effectiveSandboxPolicy: SpawnSandboxPolicy =
        requireOsContainment && requestedSandboxPolicy === 'host' ? 'contain' : requestedSandboxPolicy;
      const binds = resolveHarnessSandboxBinds('muse', { env });
      const mergedRoBinds = workspaceBinds.roRoots.length > 0
        ? [...new Set([...binds.extraRoBinds, ...workspaceBinds.roRoots])]
        : binds.extraRoBinds;
      const mergedRwBinds = workspaceBinds.rwRoots.length > 0
        ? [...new Set([...binds.extraRwBinds, ...workspaceBinds.rwRoots])]
        : binds.extraRwBinds;
      const spawnContained = this.options.spawnContainedImpl ?? spawnContainedProcess;
      let fallbackNotified = false;
      const notifyFallback = (warning: string): void => {
        if (fallbackNotified) return;
        fallbackNotified = true;
        pendingContainmentWarning = warning;
        if (this.options.onContainmentFallback) {
          this.options.onContainmentFallback(warning);
        } else {
          console.warn(`[goodvibes:muse] ${warning}`);
        }
      };
      const handle = spawnContained(museServeArgs, {
        cwd: sessionOpts.cwd,
        env,
        sandboxPolicy: effectiveSandboxPolicy,
        boundary: requireOsContainment ? 'required' : 'host-allowed',
        isolateNetwork: false,
        ...(workspaceBinds.primaryReadOnly ? { readOnlyCwd: true } : {}),
        extraRoBinds: mergedRoBinds,
        extraRwBinds: mergedRwBinds,
        onContainmentFallback: notifyFallback,
      });
      if (handle.containmentStatus === 'unavailable' && handle.containmentWarning) {
        notifyFallback(handle.containmentWarning);
      }
      if (!handle.stdin || !handle.stdout) {
        try { handle.kill(); } catch { /* ignore */ }
        throw new Error('Muse Code CLI failed to open stdio pipes');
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

    let nextId = 1;
    let closed = false;
    let stopping = false;
    let disconnected = false;
    const sessionAbort = new AbortController();
    const streamAbort = new AbortController();
    let museSessionId = '';
    let pendingAbortedTurnStarts = 0;
    let untrackedAbortedTurns = 0;
    const itemAgentTexts = new Map<string, string>();
    const itemEmittedLen = new Map<string, number>();
    const itemKinds = new Map<string, string>();
    let sawUnkeyedItemDelta = false;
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
        untrackedAbortedTurns += 1;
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
    const pending = new Map<number, PendingReq>();
    const inflightApprovals = new Map<string, AbortController>();
    const itemRevisions = new Map<string, number>();

    const setBoundedMap = <V>(map: Map<string, V>, key: string, value: V): void => {
      if (map.size >= MAX_MUSE_TRACKED_ITEMS && !map.has(key)) {
        const oldest = map.keys().next().value;
        if (oldest !== undefined) map.delete(oldest);
      }
      map.set(key, value);
    };

    const clearTurnTracking = (): void => {
      itemAgentTexts.clear();
      itemEmittedLen.clear();
      itemKinds.clear();
      itemRevisions.clear();
      sawUnkeyedItemDelta = false;
    };

    const recordItemDelta = (key: string, delta: string): void => {
      const prevLen = itemEmittedLen.get(key) ?? 0;
      setBoundedMap(itemEmittedLen, key, prevLen + delta.length);
      const prevText = itemAgentTexts.get(key) ?? '';
      if (prevText.length < MAX_MUSE_ITEM_PREFIX_BYTES) {
        const rem = MAX_MUSE_ITEM_PREFIX_BYTES - prevText.length;
        setBoundedMap(itemAgentTexts, key, `${prevText}${delta.slice(0, rem)}`);
      }
    };

    const recordItemFullText = (key: string, text: string): void => {
      setBoundedMap(itemEmittedLen, key, text.length);
      setBoundedMap(
        itemAgentTexts,
        key,
        text.length <= MAX_MUSE_ITEM_PREFIX_BYTES ? text : text.slice(0, MAX_MUSE_ITEM_PREFIX_BYTES),
      );
    };

    const extractParamSessionId = (params: Record<string, unknown>): string | undefined => {
      const sessionObj = asRecord(params['session']);
      const raw = typeof params['sessionId'] === 'string'
        ? params['sessionId']
        : typeof sessionObj?.['sessionId'] === 'string'
          ? sessionObj['sessionId']
          : typeof sessionObj?.['id'] === 'string'
            ? sessionObj['id']
            : undefined;
      return raw && raw.trim() ? raw.trim() : undefined;
    };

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
    let activeTurnInterruptFn: (() => void) | null = null;
    const stderrRing = createStderrRingBuffer();
    let handoffPrefix = formatHandoffPrefix(sessionOpts);

    const disconnectSuffix = (): string => {
      const tail = stderrRing.tail();
      return tail ? ` (stderr: ${tail})` : '';
    };

    const writeMsg = (payload: Record<string, unknown>): { readonly ok: true } | { readonly ok: false; readonly error: Error } => {
      if (closed || disconnected) {
        return {
          ok: false,
          error: disconnected && !closed && !stopping
            ? new Error(`Muse CLI disconnected${disconnectSuffix()}`)
            : new Error(`Muse session "${sessionOpts.sessionId}" is closed`),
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
      untrackedAbortedTurns = 0;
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
      for (const ac of inflightApprovals.values()) {
        try { ac.abort('disconnected'); } catch { /* ignore */ }
      }
      inflightApprovals.clear();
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
        clearTurnTracking();
        turn.reject(new Error(reason));
      }
      if (!closed && !stopping) {
        void stopChildGracefully(proc, { graceMs: 250, forcedExitMs: 5_000 }).catch(() => {});
      }
    };

    const request = (
      method: string,
      params: unknown,
      timeoutMs = 15_000,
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
          return Promise.reject(new Error(`Muse CLI disconnected${disconnectSuffix()}`));
        }
        return Promise.reject(new Error(`Muse session "${sessionOpts.sessionId}" is closed`));
      }
      const id = nextId++;
      hooks?.onAssignedId?.(id);
      return new Promise<unknown>((resolve, reject) => {
        const timer = setTimeout(() => {
          if (pending.delete(id)) {
            hooks?.onRejectSync?.();
            reject(new Error(`Muse request "${method}" timed out after ${timeoutMs}ms`));
          }
        }, timeoutMs);
        unrefTimer(timer);
        pending.set(id, { resolve, reject, timer, onResolveSync: hooks?.onResolveSync, onRejectSync: hooks?.onRejectSync });
        const writeRes = writeMsg({ jsonrpc: '2.0', id, method, params });
        if (!writeRes.ok && pending.delete(id)) {
          clearTimeout(timer);
          hooks?.onRejectSync?.();
          reject(writeRes.error);
        }
      });
    };

    const evaluateMuseApproval = async (params: Record<string, unknown>): Promise<{
      readonly aborted: boolean;
      readonly skipNotificationDecide: boolean;
      readonly approvalId: string;
      readonly decision: 'allow' | 'deny';
      readonly mspDecision: 'approved' | 'denied';
      readonly choiceId?: string | undefined;
      readonly requirementId?: unknown;
    }> => {
      const approvalId = extractMuseApprovalId(params) ?? randomUUID();
      const subjectObj = asRecord(params['subject']);
      const toolName = String(params['toolName'] ?? subjectObj?.['kind'] ?? params['kind'] ?? 'muse_action');
      const lowerTool = toolName.toLowerCase();
      const isMcpTool =
        lowerTool.startsWith('mcp__')
        || lowerTool.startsWith('mcp:')
        || lowerTool.startsWith('mcp/');
      const baseShellTool =
        !isMcpTool
        && /^(?:exec|execute|bash|shell|sh|command|terminal|run_command|execute_command|command[_-]?exec(?:ution)?)$/.test(lowerTool);
      const extracted = extractHarnessApprovalTargets({
        toolName,
        riskClass: baseShellTool ? 'exec' : 'write',
        kind: baseShellTool ? 'command' : 'tool',
        rawInput: params,
      });
      const command = extracted.primaryCommand;
      const unverifiableReason = extracted.unverifiableReason;
      const isShellTool = baseShellTool || extracted.commands.length > 0;
      const carriesWritePayload = hasHarnessWritePayload(params);
      const effectiveRiskClass: RiskClass = resolveEffectiveHarnessRiskClass(
        baseShellTool ? 'exec' : 'write',
        isShellTool,
        carriesWritePayload,
      );
      const targetPaths = [...extracted.targetPaths];
      const prior = inflightApprovals.get(approvalId);
      if (prior) prior.abort('superseded');
      const approvalAbort = new AbortController();
      inflightApprovals.set(approvalId, approvalAbort);

      const turnRef = activeTurn;
      const reqTurnObj = asRecord(params['turn']);
      const reqTurnId = typeof reqTurnObj?.['id'] === 'string'
        ? reqTurnObj['id']
        : typeof params['turnId'] === 'string'
          ? params['turnId']
          : undefined;
      const hasUnsettledAbortedTurn =
        pendingAbortedTurnStarts > 0 || activeAbortedTurnIds.size > 0 || untrackedAbortedTurns > 0;
      const isStaleReqTurn = !turnRef
        || (hasUnsettledAbortedTurn && !reqTurnId)
        || (pendingAbortedTurnStarts > 0 && !activeTurnId)
        || Boolean(reqTurnId && (abortedTurnIds.has(reqTurnId) || (activeTurnId && reqTurnId !== activeTurnId)));
      const effectiveSignal = turnRef
        ? AbortSignal.any([approvalAbort.signal, turnRef.signal, turnRef.turnAbort.signal, sessionAbort.signal])
        : AbortSignal.any([approvalAbort.signal, sessionAbort.signal]);

      const approvalKind: 'command' | 'file-change' | 'tool' =
        effectiveRiskClass === 'exec' ? 'command' : (targetPaths.length > 0 || carriesWritePayload) ? 'file-change' : 'tool';
      const roDenyReason = evaluateReadOnlyWorkspaceRootDeny({
        readOnlyWorkspaceRoots: sessionOpts.readOnlyWorkspaceRoots, workspaceRoot: sessionOpts.cwd,
        toolName, riskClass: effectiveRiskClass, kind: approvalKind, targetPaths,
        rawInput: extracted.normalizedRawInput ?? params, carriesWritePayload,
      });
      let approved = false;
      try {
        if (!isReadOnlySession && !roDenyReason && !isStaleReqTurn && turnRef && !effectiveSignal.aborted && !closed && !stopping && !disconnected) {
          const req = {
            callId: approvalId,
            toolName,
            // Preserve 'write' riskClass for non-shell tools AND elevate write-bearing shell payloads to 'write'.
            riskClass: effectiveRiskClass,
            kind: approvalKind,
            summary: command
              ? `Muse: ${redactLocalText(command).slice(0, 80)}`
              : `Muse ${redactLocalText(toolName).slice(0, 120)}`,
            command,
            ...(targetPaths.length > 0 ? { targetPaths } : {}),
            rawInput: extracted.normalizedRawInput ?? params,
            ...(unverifiableReason ? { unverifiableReason } : {}),
            signal: effectiveSignal,
          };
          if (turnRef.callbacks.onApprovalDetailed) {
            const detailed = await turnRef.callbacks.onApprovalDetailed(req, effectiveSignal);
            approved = detailed.approved;
          } else {
            approved = await turnRef.callbacks.onApproval(req, effectiveSignal);
          }
        }
      } catch {
        approved = false;
      } finally {
        if (inflightApprovals.get(approvalId) === approvalAbort) {
          inflightApprovals.delete(approvalId);
        }
      }

      // Fence post-await allow against approval cancellation, turn abort, turn replacement, or session close
      const wasAborted = approvalAbort.signal.aborted;
      const abortReason = wasAborted ? approvalAbort.signal.reason : undefined;
      const skipNotificationDecide = abortReason === 'approval-resolved' || abortReason === 'superseded';
      if (
        wasAborted
        || closed
        || stopping
        || disconnected
        || !turnRef
        || activeTurn !== turnRef
        || turnRef.signal.aborted
        || turnRef.turnAbort.signal.aborted
      ) {
        approved = false;
      }

      // Always reply single-use one-shot allow to Muse CLI (never `approvedForSession` /
      // `allow_always` / `approvedPolicyAmendment` / persistent scopes) so GoodVibes PolicyGate
      // evaluates hard rails on every subsequent call.
      const availableChoices = Array.isArray(params['availableChoices']) ? params['availableChoices'] : [];
      let choiceId: string | undefined;
      if (availableChoices.length > 0) {
        const denyKinds = ['denied', 'deniedpolicyamendment', 'abort', 'deny', 'reject_once', 'reject'];
        const allowedOneShotScopes = new Set(['', 'once', 'turn', 'single']);
        const desiredOneShotKinds = ['approved', 'allow_once', 'allow'];
        const isOneShotScope = (s: string): boolean => s === 'once' || s === 'turn' || s === 'single';
        const selectChoice = (isApproved: boolean): string | undefined => {
          const desiredKinds = isApproved ? desiredOneShotKinds : denyKinds;
          let best: { choiceId: string; kindIdx: number; sRank: number } | undefined;
          for (const c of availableChoices) {
            const cr = asRecord(c);
            const cid = typeof cr?.['choiceId'] === 'string' ? cr['choiceId'].trim() : '';
            if (!cid) continue;
            const rawScope = cr?.['scope'];
            if (isApproved && rawScope !== undefined && rawScope !== null && typeof rawScope !== 'string') continue;
            const explicitScope = typeof rawScope === 'string' ? rawScope.trim().toLowerCase() : '';
            if (isApproved && !allowedOneShotScopes.has(explicitScope)) continue;
            const k = String(cr?.['decision'] ?? cr?.['kind'] ?? cid).toLowerCase();
            const kindIdx = desiredKinds.indexOf(k);
            if (kindIdx === -1) continue;
            const sRank = !isApproved ? 0 : isOneShotScope(explicitScope) ? 0 : 1;
            if (!best || sRank < best.sRank || (sRank === best.sRank && kindIdx < best.kindIdx)) {
              best = { choiceId: cid, kindIdx, sRank };
            }
          }
          return best?.choiceId;
        };

        choiceId = selectChoice(approved);
        if (approved && !choiceId) {
          // Fail closed when availableChoices has no safe single-use once-allow choice
          approved = false;
          choiceId = selectChoice(false);
        }
      }
      const requirementId = params['currentRequirementId'] !== undefined
        ? params['currentRequirementId']
        : params['requirementId'];
      return {
        aborted: wasAborted,
        skipNotificationDecide,
        approvalId,
        decision: approved ? 'allow' : 'deny',
        mspDecision: approved ? 'approved' : 'denied',
        ...(choiceId ? { choiceId } : {}),
        ...(requirementId !== undefined ? { requirementId } : {}),
      };
    };

    const selectMuseDenyChoiceId = (params: Record<string, unknown>): string | undefined => {
      const availableChoices = Array.isArray(params['availableChoices']) ? params['availableChoices'] : [];
      const denyKinds = ['denied', 'deniedpolicyamendment', 'abort', 'deny', 'reject_once', 'reject'];
      let best: { choiceId: string; kindIdx: number } | undefined;
      for (const c of availableChoices) {
        const cr = asRecord(c);
        const cid = typeof cr?.['choiceId'] === 'string' ? cr['choiceId'].trim() : '';
        if (!cid) continue;
        const k = String(cr?.['decision'] ?? cr?.['kind'] ?? cid).toLowerCase();
        const kindIdx = denyKinds.indexOf(k);
        if (kindIdx === -1) continue;
        if (!best || kindIdx < best.kindIdx) {
          best = { choiceId: cid, kindIdx };
        }
      }
      return best?.choiceId;
    };

    const handleServerRequest = async (id: number | string, method: string, params: Record<string, unknown>): Promise<void> => {
      const reqSessionId = extractParamSessionId(params);
      if (method === 'approval/requested') {
        if (reqSessionId && museSessionId && reqSessionId !== museSessionId) {
          const denyChoiceId = selectMuseDenyChoiceId(params);
          const requirementId = params['currentRequirementId'] !== undefined
            ? params['currentRequirementId']
            : params['requirementId'];
          writeMsg({
            jsonrpc: '2.0',
            id,
            result: {
              decision: denyChoiceId ? 'denied' : 'deny',
              ...(denyChoiceId ? { choiceId: denyChoiceId } : {}),
              ...(requirementId !== undefined ? { requirementId } : {}),
            },
          });
          return;
        }
        const evaluated = await evaluateMuseApproval(params);
        if (closed || disconnected) return;
        writeMsg({
          jsonrpc: '2.0',
          id,
          result: {
            decision: evaluated.choiceId ? evaluated.mspDecision : evaluated.decision,
            ...(evaluated.choiceId ? { choiceId: evaluated.choiceId } : {}),
            ...(evaluated.requirementId !== undefined ? { requirementId: evaluated.requirementId } : {}),
          },
        });
        return;
      }
      writeMsg({ jsonrpc: '2.0', id, error: { code: -32601, message: `Unsupported method: ${method}` } });
    };

    const handleNotification = (method: string, params: Record<string, unknown>): void => {
      if (method === 'usage/changed') {
        const normalized = museUsageToLimits(params);
        if (normalized.available) {
          this.lastUsage = normalized;
          activeTurn?.callbacks.onUsageLimitsUpdate?.(normalized);
        }
        return;
      }
      const notifSessionId = extractParamSessionId(params);
      if (notifSessionId && museSessionId && notifSessionId !== museSessionId) {
        return;
      }
      if (method === 'view/gap') {
        const gapErr = new Error('Muse delivery gap requires session recovery');
        clearAllHardCancelTimers();
        disconnected = true;
        sessionAbort.abort();
        streamAbort.abort();
        for (const ac of inflightApprovals.values()) {
          try { ac.abort(); } catch { /* ignore */ }
        }
        inflightApprovals.clear();
        for (const p of pending.values()) {
          if (p.timer) clearTimeout(p.timer);
          p.onRejectSync?.();
          p.reject(gapErr);
        }
        pending.clear();
        if (activeTurn) {
          const turn = activeTurn;
          activeTurn = null;
          activeTurnId = undefined;
          clearTurnTracking();
          turn.reject(gapErr);
        }
        if (!closed && !stopping) {
          void stopChildGracefully(proc, { graceMs: 250, forcedExitMs: 5_000 }).catch(() => {});
        }
        return;
      }
      if (method === 'approval/requested' || method === 'approval/updated') {
        // Real Muse MSP emits `approval/requested` / `approval/updated` as notifications and expects `approval/decide` RPC
        void evaluateMuseApproval(params).then((evaluated) => {
          if (evaluated.skipNotificationDecide || closed || disconnected) return;
          void request('approval/decide', {
            sessionId: museSessionId,
            approvalId: evaluated.approvalId,
            decision: evaluated.mspDecision,
            ...(evaluated.choiceId ? { choiceId: evaluated.choiceId } : {}),
            ...(evaluated.requirementId !== undefined ? { requirementId: evaluated.requirementId } : {}),
          }, 10_000).catch(() => {});
        });
        return;
      }
      if (method === 'approval/resolved') {
        const approvalId = extractMuseApprovalId(params);
        if (approvalId) {
          const ac = inflightApprovals.get(approvalId);
          ac?.abort('approval-resolved');
          inflightApprovals.delete(approvalId);
        }
        return;
      }
      const notifTurnObj = asRecord(params['turn']);
      const notifItemObj = asRecord(params['item']);
      const notifTurnId = typeof notifTurnObj?.['id'] === 'string'
        ? notifTurnObj['id']
        : typeof params['turnId'] === 'string'
          ? params['turnId']
          : typeof notifItemObj?.['turnId'] === 'string'
            ? notifItemObj['turnId']
            : undefined;
      if (method === 'turn/completed') {
        if (notifTurnId && activeAbortedTurnIds.has(notifTurnId)) {
          activeAbortedTurnIds.delete(notifTurnId);
          clearHardCancelForTurnId(notifTurnId);
          return;
        }
        if (!notifTurnId && untrackedAbortedTurns > 0) {
          // Consume the untracked aborted turn's completion BEFORE the stale-notification gate
          // so subsequent turns are never permanently deadlocked when Muse omits `turnId`.
          untrackedAbortedTurns = Math.max(0, untrackedAbortedTurns - 1);
          clearOldestUntrackedHardCancel();
          return;
        }
      }
      if (!activeTurn) return;
      if (pendingAbortedTurnStarts > 0 && !activeTurnId) return;
      const hasUnsettledAbortedTurn =
        pendingAbortedTurnStarts > 0 || activeAbortedTurnIds.size > 0 || untrackedAbortedTurns > 0;
      if (hasUnsettledAbortedTurn && !notifTurnId) {
        return;
      }
      if (notifTurnId && (abortedTurnIds.has(notifTurnId) || (activeTurnId && notifTurnId !== activeTurnId))) {
        return;
      }

      const safeInvokeCallback = (fn: () => void): void => {
        try {
          fn();
        } catch {
          /* isolate observer callback errors from Muse transport loop */
        }
      };

      const appendMuseDelta = (chunk: string): void => {
        if (!chunk || !activeTurn) return;
        const turnRef = activeTurn;
        if (turnRef.output.length + chunk.length <= MAX_MUSE_OUTPUT_BYTES) {
          turnRef.output += chunk;
        } else if (!turnRef.outputTruncated) {
          const rem = Math.max(0, MAX_MUSE_OUTPUT_BYTES - turnRef.output.length);
          if (rem > 0) turnRef.output += chunk.slice(0, rem);
          turnRef.outputTruncated = true;
        }
        safeInvokeCallback(() => {
          turnRef.callbacks.onDelta(chunk);
        });
      };

      const emitMuseUsageObj = (raw: Record<string, unknown> | null): void => {
        if (!raw || !activeTurn) return;
        const inputTokens = typeof raw['inputTokens'] === 'number'
          ? raw['inputTokens']
          : typeof raw['input_tokens'] === 'number'
            ? raw['input_tokens']
            : 0;
        const outputTokens = typeof raw['outputTokens'] === 'number'
          ? raw['outputTokens']
          : typeof raw['output_tokens'] === 'number'
            ? raw['output_tokens']
            : 0;
        const cacheReadTokens = typeof raw['cacheReadTokens'] === 'number'
          ? raw['cacheReadTokens']
          : typeof raw['cachedTokens'] === 'number'
            ? raw['cachedTokens']
            : typeof raw['cache_read_tokens'] === 'number'
              ? raw['cache_read_tokens']
              : undefined;
        if (inputTokens > 0 || outputTokens > 0 || cacheReadTokens !== undefined) {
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
        }
      };

      if (method === 'session/tokenUsage') {
        emitMuseUsageObj(asRecord(params['usage']) ?? params);
        return;
      }

      if (method === 'item/delta') {
        const field = typeof params['field'] === 'string' ? params['field'] : undefined;
        if (field && field !== 'text' && field !== 'content') return;
        const delta = typeof params['delta'] === 'string' ? params['delta'] : typeof params['text'] === 'string' ? params['text'] : '';
        if (delta) {
          const rawDeltaId = params['itemId'] ?? params['id'] ?? notifItemObj?.['itemId'] ?? notifItemObj?.['id'];
          const hasDeltaId = typeof rawDeltaId === 'string' && rawDeltaId.trim().length > 0;
          const deltaKey = hasDeltaId ? rawDeltaId.trim() : '__agent__';
          const trackedKind = hasDeltaId ? itemKinds.get(deltaKey) : undefined;
          if (trackedKind === 'reasoning' || trackedKind === 'thinking') {
            recordItemDelta(deltaKey, delta);
            const turnRef = activeTurn;
            safeInvokeCallback(() => {
              turnRef.callbacks.onThinkingDelta?.(delta);
            });
            return;
          }
          if (trackedKind !== undefined && trackedKind !== 'message' && trackedKind !== 'agentMessage') {
            return;
          }
          recordItemDelta(deltaKey, delta);
          if (!hasDeltaId) sawUnkeyedItemDelta = true;
          appendMuseDelta(delta);
        }
      } else if (method === 'item/started' || method === 'item/updated' || method === 'item/completed') {
        const item = notifItemObj ?? params;
        const callId = String(item['itemId'] ?? item['id'] ?? item['callId'] ?? '').trim();
        const rev = typeof item['revision'] === 'number' ? item['revision'] : undefined;
        if (callId && rev !== undefined) {
          const prevRev = itemRevisions.get(callId) ?? -1;
          if (rev < prevRev) return;
          setBoundedMap(itemRevisions, callId, rev);
        }
        const explicitKind = typeof item['kind'] === 'string'
          ? item['kind']
          : typeof item['type'] === 'string'
            ? item['type']
            : undefined;
        const kind = explicitKind ?? (callId ? itemKinds.get(callId) : undefined) ?? 'tool';
        if (callId && kind) setBoundedMap(itemKinds, callId, kind);
        if (kind === 'userMessage' || kind === 'reminderChild') return;
        if (kind === 'reasoning' || kind === 'thinking') {
          const text = typeof item['text'] === 'string' ? item['text'] : '';
          if (text) {
            const msgKey = callId || '__reasoning__';
            const prevText = itemAgentTexts.get(msgKey) ?? '';
            const prevLen = itemEmittedLen.get(msgKey) ?? prevText.length;
            const turnRef = activeTurn;
            if (prevLen === 0) {
              safeInvokeCallback(() => {
                turnRef.callbacks.onThinkingDelta?.(text);
              });
              recordItemFullText(msgKey, text);
            } else if (text.startsWith(prevText) && text.length > prevLen) {
              const suffix = text.slice(prevLen);
              safeInvokeCallback(() => {
                turnRef.callbacks.onThinkingDelta?.(suffix);
              });
              recordItemFullText(msgKey, text);
            }
          }
          return;
        }
        if (kind === 'message' || kind === 'agentMessage') {
          const text = typeof item['text'] === 'string' ? item['text'] : '';
          if (text) {
            const msgKey = callId || '__agent__';
            let prevText = itemAgentTexts.get(msgKey) ?? '';
            let prevLen = itemEmittedLen.get(msgKey) ?? prevText.length;
            let matchedUnkeyed = false;
            if (prevLen === 0 && sawUnkeyedItemDelta) {
              const unkeyedText = itemAgentTexts.get('__agent__') ?? '';
              const unkeyedLen = itemEmittedLen.get('__agent__') ?? unkeyedText.length;
              if (unkeyedLen > 0 && unkeyedText && text.startsWith(unkeyedText) && text.length >= unkeyedLen) {
                prevText = unkeyedText;
                prevLen = unkeyedLen;
                matchedUnkeyed = true;
              } else if (unkeyedLen > 0 && unkeyedText && text.length <= unkeyedLen && unkeyedText.endsWith(text)) {
                recordItemFullText(msgKey, text);
                return;
              }
            }
            if (prevLen === 0) {
              appendMuseDelta(text);
              recordItemFullText(msgKey, text);
            } else if (text.startsWith(prevText)) {
              if (text.length > prevLen) {
                appendMuseDelta(text.slice(prevLen));
                recordItemFullText(msgKey, text);
                if (matchedUnkeyed) {
                  recordItemFullText('__agent__', text);
                }
              } else if (text.length === prevLen) {
                recordItemFullText(msgKey, text);
              }
            }
          }
          return;
        }
        if (kind !== 'toolCall' && kind !== 'commandExecution' && kind !== 'subagent' && kind !== 'tool') {
          return;
        }
        if (method === 'item/started') {
          const toolName = String(item['toolName'] ?? item['tool'] ?? item['name'] ?? kind);
          const labelSource = item['label'] ?? item['title'] ?? item['commandText'] ?? item['objective'] ?? `Muse ${toolName}`;
          const turnRef = activeTurn;
          safeInvokeCallback(() => {
            turnRef.callbacks.onToolCall({
              callId: callId || randomUUID(),
              toolName,
              label: redactLocalText(String(labelSource)),
              status: 'running',
              startedAt: Date.now(),
            });
          });
        } else if (method === 'item/completed' && callId) {
          const failed = item['status'] === 'failed' || item['status'] === 'declined' || item['status'] === 'error' || item['isError'] === true;
          const detailRaw = item['detail'] ?? item['output'] ?? item['error'];
          const detail = typeof detailRaw === 'string' ? redactLocalText(detailRaw).slice(0, 200) : undefined;
          const turnRef = activeTurn;
          safeInvokeCallback(() => {
            turnRef.callbacks.onToolResult(
              callId,
              failed ? 'error' : 'done',
              detail,
              failed ? (detail ?? 'Tool error') : undefined,
              typeof detailRaw === 'string' ? { kind: 'text', text: detailRaw } : undefined,
            );
          });
        }
      } else if (method === 'item/toolCall') {
        const callId = String(params['callId'] ?? params['id'] ?? randomUUID());
        const toolName = String(params['toolName'] ?? params['name'] ?? 'muse_tool');
        const turnRef = activeTurn;
        safeInvokeCallback(() => {
          turnRef.callbacks.onToolCall({
            callId,
            toolName,
            label: redactLocalText(String(params['label'] ?? `Muse ${toolName}`)),
            status: 'running',
            startedAt: Date.now(),
          });
        });
      } else if (method === 'item/toolResult') {
        const callId = String(params['callId'] ?? params['id'] ?? '');
        if (callId) {
          const isErr = params['isError'] === true || params['status'] === 'error';
          const detail = typeof params['detail'] === 'string' ? redactLocalText(params['detail']).slice(0, 200) : undefined;
          const errText = isErr
            ? (typeof params['error'] === 'string' ? redactLocalText(params['error']).slice(0, 200) : (detail ?? 'Tool error'))
            : undefined;
          const turnRef = activeTurn;
          safeInvokeCallback(() => {
            turnRef.callbacks.onToolResult(
              callId,
              isErr ? 'error' : 'done',
              detail,
              errText,
              typeof params['detail'] === 'string' ? { kind: 'text', text: params['detail'] } : undefined,
            );
          });
        }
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
        emitMuseUsageObj(asRecord(params['usage']) ?? asRecord(turnObj['usage']));
        for (const ac of inflightApprovals.values()) {
          try { ac.abort(); } catch { /* ignore */ }
        }
        inflightApprovals.clear();
        const turn = activeTurn;
        activeTurn = null;
        activeTurnId = undefined;
        clearTurnTracking();
        const status = String(params['terminal'] ?? turnObj['terminal'] ?? params['status'] ?? turnObj['status'] ?? 'completed').toLowerCase();
        if (status === 'failed' || status === 'error') {
          const rawErr = params['error'] ?? turnObj['error'];
          const errObj = asRecord(rawErr);
          const quotaObj = asRecord(errObj?.['quota']);
          const rawQuotaResetMs = quotaObj?.['resetsAtMs'];
          const quotaResetMs = typeof rawQuotaResetMs === 'number' && Number.isFinite(rawQuotaResetMs) && rawQuotaResetMs > 0
            ? Math.min(rawQuotaResetMs < 1e12 ? rawQuotaResetMs * 1000 : rawQuotaResetMs, 8.64e15)
            : undefined;
          const rawErrText = typeof rawErr === 'string'
            ? rawErr
            : typeof errObj?.['message'] === 'string'
              ? errObj['message']
              : typeof params['reason'] === 'string'
                ? params['reason']
                : 'Muse turn failed';
          const errText = sanitizeDriverErrorText(rawErrText);
          if (isMuseUsageLimitFailure(rawErrText) || quotaResetMs !== undefined) {
            const resetAt = quotaResetMs ?? museUsageLimitResetAt(this.lastUsage);
            let resetIso: string | undefined;
            if (typeof resetAt === 'number' && Number.isFinite(resetAt) && resetAt > 0 && resetAt <= 8.64e15) {
              try {
                resetIso = new Date(resetAt).toISOString();
              } catch {
                resetIso = undefined;
              }
            }
            const resetHint = resetIso ? ` (resets at ${resetIso})` : '';
            turn.reject(new Error(`Muse quota limit reached${resetHint}: ${errText}`));
          } else {
            turn.reject(new Error(errText));
          }
        } else {
          turn.resolve({
            content: turn.output,
            cancelled: status === 'interrupted' || status === 'cancelled' || status === 'aborted',
            ...(turn.usage ? { usage: turn.usage } : {}),
          });
        }
      }
    };

    const readLoop = async (): Promise<void> => {
      const reader = proc.stdout.getReader();
      const decoder = new TextDecoder();
      const lineBuf = new NdjsonLineBuffer(MAX_MUSE_NDJSON_LINE_CHARS);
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
              p.reject(new Error(sanitizeDriverErrorText(err['message'] ?? 'Muse RPC error')));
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
        for (const ac of inflightApprovals.values()) ac.abort('disconnected');
        inflightApprovals.clear();
        if (!closed && !stopping) {
          void stopChildGracefully(proc, { graceMs: 250, forcedExitMs: 5_000 }).catch(() => {});
        }
        const suffix = disconnectSuffix();
        for (const p of pending.values()) {
          if (p.timer) clearTimeout(p.timer);
          p.onRejectSync?.();
          p.reject(new Error(`Muse CLI disconnected${suffix}`));
        }
        pending.clear();
        if (activeTurn) {
          const turn = activeTurn;
          activeTurn = null;
          turn.reject(new Error(`Muse CLI exited before turn completed${suffix}`));
        }
      }
    };

    void drainStream(proc.stderr, stderrRing, streamAbort.signal);
    void readLoop();

    try {
      const mcpServersConfig = isReadOnlySession ? undefined : buildMuseMcpServersConfig(sessionOpts.mcpServers);
      // Mandatory MSP initialize handshake before session/resume or session/start
      const initResult = asRecord(await request('initialize', {
        clientInfo: { name: 'goodvibes', title: 'GoodVibes', version: '4.3.0' },
        capabilities: {
          requestedCapabilities: mcpServersConfig ? ['sessionMcp'] : [],
        },
      }));
      const grantedCapabilities = Array.isArray(initResult?.['grantedCapabilities'])
        ? initResult['grantedCapabilities'].filter((c): c is string => typeof c === 'string')
        : [];
      const mcpConfig = mcpServersConfig && grantedCapabilities.includes('sessionMcp')
        ? { mcpServers: mcpServersConfig }
        : undefined;
      // ALWAYS enforce permissionProfile: ':ask-me', approvalMode: 'promptUnmatched', disableSandbox: false
      const cleanModel = sessionOpts.model ? normalizeMuseModelId(sessionOpts.model) : undefined;
      let started: Record<string, unknown> | null = null;
      let resumed = false;
      if (sessionOpts.resumeSessionId) {
        try {
          const rawResumed = await request('session/resume', {
            sessionId: sessionOpts.resumeSessionId,
            workspaceRoot: sessionOpts.cwd,
            ...(extraWorkspaceRoots.length > 0 ? { workspaceRoots: allWorkspaceRoots } : {}),
            cwd: sessionOpts.cwd,
            ...(mcpConfig !== undefined ? { config: mcpConfig } : {}),
            permissionProfile: ':ask-me',
            approvalMode: 'promptUnmatched',
            disableSandbox: false,
            ...(cleanModel ? { providerId: 'meta', modelId: cleanModel, model: cleanModel } : {}),
          });
          // Any non-throwing JSON-RPC result (including `null` or `true`) confirms session/resume succeeded
          started = asRecord(rawResumed);
          resumed = true;
        } catch (err) {
          if (closed || stopping || disconnected) throw err;
          started = null;
          resumed = false;
        }
      }
      if (!resumed) {
        started = asRecord(await request('session/start', {
          workspaceRoot: sessionOpts.cwd,
          ...(extraWorkspaceRoots.length > 0 ? { workspaceRoots: allWorkspaceRoots } : {}),
          cwd: sessionOpts.cwd,
          ...(mcpConfig !== undefined ? { config: mcpConfig } : {}),
          permissionProfile: ':ask-me',
          approvalMode: 'promptUnmatched',
          disableSandbox: false,
          ...(cleanModel ? { providerId: 'meta', modelId: cleanModel, model: cleanModel } : {}),
        }));
      } else {
        // Resumed session already retains its history on the agent; avoid duplicating handoff context on Turn 1
        handoffPrefix = '';
      }
      museSessionId = (started ? extractParamSessionId(started) : undefined)
        ?? (resumed ? sessionOpts.resumeSessionId : undefined)
        ?? sessionOpts.sessionId;
      if (resumed) {
        // Fail closed: never allow a resumed session to run with stale permissive approval state.
        await request(
          'session/setApprovalMode',
          { sessionId: museSessionId, mode: 'promptUnmatched', approvalMode: 'promptUnmatched' },
          5_000,
        );
        // If session/resume explicitly reported a different model than requested, align it via session/setModel
        const startedSessionRec = asRecord(started?.['session']);
        const rawReportedModel =
          typeof started?.['modelId'] === 'string'
            ? started['modelId']
            : typeof started?.['model'] === 'string'
              ? started['model']
              : typeof startedSessionRec?.['modelId'] === 'string'
                ? startedSessionRec['modelId']
                : typeof startedSessionRec?.['model'] === 'string'
                  ? startedSessionRec['model']
                  : undefined;
        const reportedNormalized = rawReportedModel ? normalizeMuseModelId(rawReportedModel) : undefined;
        if (cleanModel && reportedNormalized && reportedNormalized !== cleanModel) {
          await request(
            'session/setModel',
            { sessionId: museSessionId, model: { modelId: cleanModel, providerId: 'meta' } },
            5_000,
          ).catch((err) => {
            if (closed || stopping || disconnected) throw err;
          });
        }
      }
      if (disconnected) {
        throw new Error(`Muse CLI disconnected during startup${disconnectSuffix()}`);
      }
    } catch (err) {
      closed = true;
      sessionAbort.abort();
      streamAbort.abort();
      await stopChildGracefully(proc, { graceMs: 250, forcedExitMs: 5_000 });
      throw err;
    }

    let completedTurns = 0;
    let activeTurnId: string | undefined;
    let stopPromise: Promise<void> | null = null;

    return {
      driverId: 'muse',
      sessionId: sessionOpts.sessionId,
      sendTurn: async (prompt: string, callbacks: DriverTurnCallbacks, signal: AbortSignal): Promise<DriverTurnResult> => {
        if (closed || stopping || disconnected) {
          throw new Error(
            disconnected && !closed && !stopping
              ? `Muse CLI disconnected${disconnectSuffix()}`
              : `Muse session "${sessionOpts.sessionId}" is already closed`,
          );
        }
        if (activeTurn) {
          throw new Error(`Muse session "${sessionOpts.sessionId}" already has a turn in flight`);
        }
        if (typeof sessionOpts.maxTurns === 'number' && sessionOpts.maxTurns > 0 && completedTurns >= sessionOpts.maxTurns) {
          throw new Error(`Muse session reached maxTurns limit (${sessionOpts.maxTurns})`);
        }
        if (signal.aborted) {
          return { content: '', cancelled: true };
        }
        if (pendingContainmentWarning) {
          const warnText = pendingContainmentWarning;
          pendingContainmentWarning = undefined;
          const warnCallId = `sandbox-warning-muse-${Date.now()}`;
          const warnTs = Date.now();
          callbacks.onToolCall({
            callId: warnCallId,
            toolName: 'sandbox_warning',
            status: 'done',
            label: 'Unconfined launch (muse): running without OS sandbox',
            detail: warnText,
            startedAt: warnTs,
            finishedAt: warnTs,
          });
          callbacks.onToolResult(warnCallId, 'done', warnText);
        }
        return new Promise<DriverTurnResult>((resolve, reject) => {
          let abortRequested = false;
          let turnStartSettled = false;
          let countedAbortedStart = false;
          let turnStartRpcId: number | undefined;
          let trackedAsUntrackedAbort = false;
          let hardCancelTimer: ReturnType<typeof setTimeout> | null = null;
          let cancelFallbackTimer: ReturnType<typeof setTimeout> | null = null;
          const cleanup = (): void => {
            signal.removeEventListener('abort', onAbort);
            if (activeTurnInterruptFn === onAbort) {
              activeTurnInterruptFn = null;
            }
            if (cancelFallbackTimer) {
              clearTimeout(cancelFallbackTimer);
              cancelFallbackTimer = null;
            }
          };
          let hardCancelTimerBucket: 'pending-start' | 'untracked' | 'turn-id' | null = null;
          let hardCancelTimerTurnId: string | undefined;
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
              // Bound hung-cancel teardown (matching AcpAgentDriver): if Muse ignores turn/interrupt
              // and neither settles turn/start nor emits turn/completed within 5s, evict the wedged child
              // so Turn 2+ never wedges for 10 minutes or blackholes approvals.
              evictWedgedChild('Muse CLI hung after turn/interrupt', turnStartRpcId);
            }, 5_000);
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
          const turnAbort = new AbortController();
          const myTurn: ActiveTurn = {
            callbacks,
            signal,
            turnAbort,
            output: '',
            outputTruncated: false,
            resolve: (r) => { if (!r.cancelled) completedTurns += 1; activeTurnId = undefined; turnAbort.abort('turn-ended'); cleanup(); resolve(r); },
            reject: (e) => { activeTurnId = undefined; turnAbort.abort('turn-ended'); cleanup(); reject(e); },
          };
          const onAbort = (): void => {
            if (abortRequested) return;
            abortRequested = true;
            turnAbort.abort('turn-interrupted');
            if (activeTurnInterruptFn === onAbort) {
              activeTurnInterruptFn = null;
            }
            for (const ac of inflightApprovals.values()) ac.abort('turn-aborted');
            inflightApprovals.clear();
            const targetTurnId = activeTurnId;
            void request(
              'turn/interrupt',
              { sessionId: museSessionId, ...(targetTurnId ? { turnId: targetTurnId } : {}) },
              2_000,
            ).catch(() => {});
            if (!cancelFallbackTimer) {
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
                  clearTurnTracking();
                  myTurn.resolve({ content: myTurn.output, cancelled: true });
                }
              }, 2_000);
              unrefTimer(cancelFallbackTimer);
            }
          };
          clearTurnTracking();
          activeTurn = myTurn;
          activeTurnInterruptFn = onAbort;
          signal.addEventListener('abort', onAbort, { once: true });
          const effectivePrompt = handoffPrefix ? `${handoffPrefix}${prompt}` : prompt;
          handoffPrefix = '';
          const clearAbortedStartCounter = (): void => {
            turnStartSettled = true;
            if (countedAbortedStart) {
              countedAbortedStart = false;
              pendingAbortedTurnStarts = Math.max(0, pendingAbortedTurnStarts - 1);
            }
          };
          void request(
            'turn/start',
            {
              sessionId: museSessionId,
              input: [{ type: 'text', text: effectivePrompt }],
              displayText: effectivePrompt,
              workspaceRoots: allWorkspaceRoots,
              ifBusy: 'reject',
              prompt: effectivePrompt,
              ...(sessionOpts.reasoningEffort && sessionOpts.reasoningEffort !== 'none'
                ? { reasoningEffort: sessionOpts.reasoningEffort }
                : {}),
            },
            600_000,
            {
              onAssignedId: (rpcId) => {
                turnStartRpcId = rpcId;
              },
              onResolveSync: (res) => {
                clearAbortedStartCounter();
                const r = asRecord(res);
                const t = asRecord(r?.['turn']);
                const startedTurnId = typeof r?.['turnId'] === 'string'
                  ? r['turnId']
                  : typeof t?.['id'] === 'string'
                    ? t['id']
                    : undefined;
                if (activeTurn !== myTurn) {
                  if (abortRequested) {
                    if (startedTurnId) {
                      if (trackedAsUntrackedAbort) {
                        trackedAsUntrackedAbort = false;
                        untrackedAbortedTurns = Math.max(0, untrackedAbortedTurns - 1);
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
                    }
                    // Target Turn 1 specifically by `turnId` so we interrupt late-acked Turn 1
                    // even if Turn 2 has already started, without disturbing Turn 2!
                    if (startedTurnId && startedTurnId !== activeTurnId) {
                      void request('turn/interrupt', { sessionId: museSessionId, turnId: startedTurnId }, 2_000).catch(() => {});
                    }
                  }
                  return;
                }
                if (startedTurnId) activeTurnId = startedTurnId;
                if (abortRequested) {
                  // Do NOT mark `startedTurnId` in `abortedTurnIds` while `myTurn` is still activeTurn:
                  // doing so would self-drop `turn/completed`, forcing a 2s hang and losing final usage.
                  // (`cancelFallbackTimer` marks it only if the 2s fallback detaches `myTurn`.)
                  void request('turn/interrupt', { sessionId: museSessionId, ...(startedTurnId ? { turnId: startedTurnId } : {}) }, 2_000).catch(() => {});
                }
              },
              onRejectSync: () => {
                clearAbortedStartCounter();
                // If an aborted turn/start itself rejected, Muse never started it and no turn/completed
                // will arrive — release untracked abort state and its hard-cancel timer immediately.
                if (abortRequested && activeTurn !== myTurn) {
                  if (trackedAsUntrackedAbort) {
                    trackedAsUntrackedAbort = false;
                    untrackedAbortedTurns = Math.max(0, untrackedAbortedTurns - 1);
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
              ? `Muse CLI disconnected${disconnectSuffix()}`
              : `Muse session "${sessionOpts.sessionId}" is closed`,
          );
        }
        if (pendingAbortedTurnStarts > 0 || activeAbortedTurnIds.size > 0 || untrackedAbortedTurns > 0) {
          throw new Error(`Cannot steer Muse session "${sessionOpts.sessionId}" while aborted turn is draining`);
        }
        if (!activeTurn) {
          throw new Error(`Cannot steer Muse session "${sessionOpts.sessionId}": no active turn in flight`);
        }
        await request('turn/steer', {
          sessionId: museSessionId,
          ...(activeTurnId ? { expectedTurnId: activeTurnId } : {}),
          input: [{ type: 'text', text: prompt }],
          prompt,
        });
      },
      rollback: async (turns: number): Promise<boolean> => {
        if (closed || stopping || disconnected) {
          throw new Error(
            disconnected && !closed && !stopping
              ? `Muse CLI disconnected${disconnectSuffix()}`
              : `Muse session "${sessionOpts.sessionId}" is closed`,
          );
        }
        if (activeTurn || pendingAbortedTurnStarts > 0 || activeAbortedTurnIds.size > 0 || untrackedAbortedTurns > 0) {
          throw new Error(`Muse session "${sessionOpts.sessionId}" cannot roll back while a turn is in flight`);
        }
        if (!Number.isFinite(turns)) {
          throw new Error(`Invalid rollback turn count: ${turns}`);
        }
        const requested = Math.floor(turns);
        if (requested <= 0) return true;
        const ok = await executeMuseRollback({
          sessionId: museSessionId,
          turns: requested,
          request: (m, p, t) => request(m, p, t),
          isDisconnected: () => closed || stopping || disconnected,
        });
        if (ok) {
          completedTurns = Math.max(0, completedTurns - requested);
        }
        return ok;
      },
      setModel: async (model: string) => {
        if (closed || stopping || disconnected) {
          throw new Error(
            disconnected && !closed && !stopping
              ? `Muse CLI disconnected${disconnectSuffix()}`
              : `Muse session "${sessionOpts.sessionId}" is closed`,
          );
        }
        assertDriverModelCompatible('muse', model);
        const cleanModel = normalizeMuseModelId(model);
        if (!cleanModel) return;
        await request('session/setModel', {
          sessionId: museSessionId,
          model: { modelId: cleanModel, providerId: 'meta' },
        });
      },
      interrupt: async () => {
        if (closed || stopping || disconnected) {
          throw new Error(
            disconnected && !closed && !stopping
              ? `Muse CLI disconnected${disconnectSuffix()}`
              : `Muse session "${sessionOpts.sessionId}" is closed`,
          );
        }
        activeTurnInterruptFn?.();
      },
      stop: async () => {
        if (stopPromise) return stopPromise;
        stopPromise = (async () => {
          if (closed) return;
          stopping = true;
          activeTurnInterruptFn = null;
          clearAllHardCancelTimers();
          sessionAbort.abort();
          for (const ac of inflightApprovals.values()) {
            try { ac.abort(); } catch { /* ignore */ }
          }
          inflightApprovals.clear();
          await stopChildGracefully(proc, {
            cancel: async () => {
              if (!disconnected) {
                await request('turn/interrupt', { sessionId: museSessionId }, 1_000, { allowWhileStopping: true }).catch(() => {});
              }
            },
            graceMs: 250,
            forcedExitMs: 5_000,
          });
          closed = true;
          streamAbort.abort();
          for (const p of pending.values()) {
            if (p.timer) clearTimeout(p.timer);
            p.reject(new Error('Muse session stopped'));
          }
          pending.clear();
          if (activeTurn) {
            const turn = activeTurn;
            activeTurn = null;
            turn.reject(new Error('Muse session stopped'));
          }
        })();
        return stopPromise;
      },
    };
  }
}
