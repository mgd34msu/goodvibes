import { randomUUID } from 'node:crypto';
import type { DriverId, DriverStatusRecord, RiskClass } from '@goodvibes/contracts';
import type { TurnInputParty } from '@goodvibes/policy';
import {
  buildAcpHarnessEnv,
  buildClaudeHarnessEnv,
  collectPreservedSecretEnvKeys,
  createStderrRingBuffer,
  drainStream,
  evaluateReadOnlyWorkspaceRootDeny,
  extractHarnessApprovalTargets,
  formatHandoffPrefix,
  isPathWithinAnyBindRoot,
  isPausedAntigravityArgv,
  NdjsonLineBuffer,
  partitionWorkspaceBinds,
  redactLocalText,
  resolveEffectiveHarnessRiskClass,
  resolveHarnessBinary,
  resolveHarnessSandboxBinds,
  sanitizeMcpServers,
  type AgentDriver,
  type DriverApprovalRequest,
  type DriverSession,
  type DriverSessionOptions,
  type DriverTurnCallbacks,
  type DriverTurnResult,
  type DriverUsageLimits,
  type DriverUsageWindow,
} from '@goodvibes/driver-core';
import { spawnContainedProcess, stopChildGracefully, type SpawnSandboxPolicy } from '@goodvibes/sandbox';
import { acpChildEnvironment, acpConnectionParty } from './connection-party.ts';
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
import { hasRawInputCommandPayload, hasRawInputWritePayload, runnerCeilingRefusal, type AcpRunnerCeilingTask } from './runner-ceiling.ts';
import { acpToolOutput, mergeAcpToolCall, type AcpToolCallState } from './tool-display.ts';
import { unrefTimer } from '@goodvibes/contracts';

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
  hasRawInputCommandPayload,
  hasRawInputWritePayload,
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
export {
  DynamicAcpRegistry,
  FIRST_PARTY_ACP_ADAPTERS,
  MAX_ACP_REGISTRY_ENTRIES,
  MAX_ACP_REGISTRY_MANIFEST_BYTES,
  type AcpAdapterCapabilitiesHint,
  type AcpRegistryAgentDescriptor,
  type AcpRegistryEntryInput,
  type AcpRegistryFetchResult,
  type AcpRegistryRejectedEntry,
  type DynamicAcpLaunchOptions,
  type DynamicAcpRegistryOptions,
} from './registry.ts';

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
  /** CLI flag used to forward `additionalWorkspaceRoots` (default: `'--add-dir'`; set `false` to disable CLI flag injection). */
  readonly addDirFlag?: string | false | undefined;
  readonly extraEnv?: Record<string, string> | undefined;
  readonly extraStripEnv?: readonly string[] | undefined;
  readonly extraRoBinds?: readonly string[] | undefined;
  readonly extraRwBinds?: readonly string[] | undefined;
  /** Optional explicit dangerous-env allowlist forwarded to `spawnContainedProcess` (e.g. verified Linux system CA `SSL_CERT_FILE`). */
  readonly allowDangerousEnvKeys?: readonly string[] | undefined;
  readonly buildEnv?: ((baseEnv: NodeJS.ProcessEnv, partyEnv: Record<string, string>) => Record<string, string>) | undefined;
  readonly spawnImpl?: AcpSpawnFn | undefined;
  readonly spawnContainedImpl?: typeof spawnContainedProcess | undefined;
  readonly onContainmentFallback?: ((warning: string) => void) | undefined;
  readonly sandboxPolicy?: SpawnSandboxPolicy | undefined;
  /** Require OS sandbox containment fail-closed on ACP child process launch (e.g. from ManagedPolicy or exposed sessions). */
  readonly requireOsContainment?: boolean | (() => boolean) | undefined;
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

const MAX_ACP_ERROR_CHARS = 512;

function sanitizeDriverErrorText(raw: unknown): string {
  const str = raw instanceof Error ? raw.message : String(raw ?? '');
  const redacted = redactLocalText(str).trim();
  return redacted.length <= MAX_ACP_ERROR_CHARS ? redacted : `${redacted.slice(0, MAX_ACP_ERROR_CHARS - 3)}...`;
}

function normalizeAcpUsageLimits(driverId: DriverId, raw: unknown): DriverUsageLimits | undefined {
  const rec = asRecord(raw);
  if (!rec) return undefined;
  const rawWindows = Array.isArray(rec['windows']) ? rec['windows'] : [];
  const windows: DriverUsageWindow[] = [];
  for (const item of rawWindows) {
    const w = asRecord(item);
    if (!w) continue;
    const label = typeof w['label'] === 'string' && w['label'].trim() ? w['label'].trim() : undefined;
    const usedRaw = typeof w['usedPct'] === 'number'
      ? w['usedPct']
      : typeof w['usedPercent'] === 'number'
        ? w['usedPercent']
        : typeof w['utilization'] === 'number'
          ? (w['utilization'] <= 1 ? w['utilization'] * 100 : w['utilization'])
          : undefined;
    if (!label || usedRaw === undefined || !Number.isFinite(usedRaw)) continue;
    const usedPct = Math.max(0, Math.min(100, Math.round(usedRaw)));
    const durationMinutes = typeof w['durationMinutes'] === 'number' && Number.isFinite(w['durationMinutes']) && w['durationMinutes'] > 0
      ? Math.round(w['durationMinutes'])
      : undefined;
    const resetsAt = typeof w['resetsAt'] === 'string' && w['resetsAt'].trim()
      ? w['resetsAt'].trim()
      : undefined;
    windows.push({
      label,
      usedPct,
      ...(durationMinutes !== undefined ? { durationMinutes } : {}),
      ...(resetsAt !== undefined ? { resetsAt } : {}),
    });
  }
  const available = rec['available'] === true || windows.length > 0;
  if (!available) return undefined;
  const tier = typeof rec['tier'] === 'string' && rec['tier'].trim() ? rec['tier'].trim() : undefined;
  const summary = typeof rec['summary'] === 'string' && rec['summary'].trim()
    ? redactLocalText(rec['summary'].trim()).slice(0, 240)
    : windows.length > 0
      ? windows.map((w) => `${w.label}: ${w.usedPct}%`).join(' · ')
      : undefined;
  return {
    driverId,
    available: true,
    ...(rec['partial'] === true ? { partial: true } : {}),
    ...(tier ? { tier } : {}),
    ...(summary ? { summary } : {}),
    windows,
  };
}

function isAcpMethodUnsupportedError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /method not found|-32601|not supported|unsupported|not implemented|unknown method/i.test(msg);
}

/**
 * Full Agent Client Protocol (ACP) stdio NDJSON JSON-RPC 2.0 client driver:
 * - Spawns through `@goodvibes/sandbox`'s `spawnContainedProcess` (OS `bwrap`/Seatbelt containment)
 * - Enforces `AcpPermissionWire` synchronous pre-write fence & deterministic `runnerCeilingRefusal`
 * - Validates permission options strictly via `wellFormedPermissionOptions` + `permissionOutcomeFor`
 * - Supports `initialize` (15s timeout), optional `authenticate`, `session/resume` fallback to `session/new`,
 *   `session/set_config_option` (`model` + `thought_level`) + fallback `session/set_model`,
 *   capability-negotiated `session/steer`, `session/rollback`, and `session/usage` / `usage/probe`,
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
    steer: true,
    rollback: true,
    usageProbe: true,
  } as const;

  private lastUsageLimits: DriverUsageLimits | undefined;
  private activeUsageProbers = new Set<() => Promise<DriverUsageLimits | undefined>>();

  constructor(private readonly options: AcpDriverOptions = {}) {
    this.id = options.id ?? 'acp';
    this.displayName = options.displayName ?? 'ACP Agent';
    this.e2eTestingPaused = options.e2eTestingPaused;
    this.testingNote = options.testingNote;
  }

  async probeUsage(): Promise<DriverUsageLimits> {
    for (const prober of [...this.activeUsageProbers].reverse()) {
      try {
        const live = await prober();
        if (live?.available) {
          this.lastUsageLimits = live;
          return live;
        }
      } catch {
        // Fall through to cached or unavailable fallback
      }
    }
    if (this.lastUsageLimits?.available) {
      return this.lastUsageLimits;
    }
    return {
      driverId: this.id,
      available: false,
      summary: `${this.displayName} does not advertise usage probe capability`,
      windows: [],
    };
  }

  protected resolveCommand(): readonly string[] {
    if (this.options.command && this.options.command.length > 0) {
      return this.options.command;
    }
    const fromEnv =
      parseAcpAgentCommandEnv(process.env['ACP_AGENT_CMD'])
      ?? parseAcpAgentCommandEnv(process.env['GOODVIBES_ACP_COMMAND']);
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
    const baseCmd = this.resolveCommand();
    const rawCombinedAdditional = [
      ...(sessionOpts.additionalWorkspaceRoots ?? []),
      ...(this.options.runnerCeiling?.workingDirectories ?? []),
    ];
    const combinedReadOnlyRoots = [
      ...(sessionOpts.readOnlyWorkspaceRoots ?? []),
      ...(this.options.runnerCeiling?.readOnlyWorkspaceRoots ?? []),
    ];
    const initialWorkspaceBinds = partitionWorkspaceBinds(
      sessionOpts.cwd,
      rawCombinedAdditional,
      combinedReadOnlyRoots.length > 0 ? combinedReadOnlyRoots : undefined,
      sessionOpts.permissionMode === 'plan',
    );
    const extraWorkspaceRoots = initialWorkspaceBinds.allAdditionalRoots;
    const addDirFlag = this.options.addDirFlag === undefined ? '--add-dir' : this.options.addDirFlag;
    const cmd: readonly string[] =
      extraWorkspaceRoots.length > 0 && addDirFlag !== false
        ? [...baseCmd, ...extraWorkspaceRoots.flatMap((dir) => [addDirFlag, dir])]
        : baseCmd;
    const inheritedParty = acpConnectionParty(process.env);
    const extraEnvParty = this.options.extraEnv
      ? acpConnectionParty(this.options.extraEnv)
      : { party: 'owner' as const };
    const effectiveParty: TurnInputParty | undefined =
      sessionOpts.turnInputParty?.party === 'other'
        ? sessionOpts.turnInputParty
        : inheritedParty.party === 'other'
          ? inheritedParty
          : extraEnvParty.party === 'other'
            ? extraEnvParty
            : sessionOpts.turnInputParty;
    const partyEnv = effectiveParty
      ? acpChildEnvironment(effectiveParty, this.options.extraEnv ?? {})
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
      // Never allow extraStripEnv to strip non-owner confinement marker
      stripUpper.delete('GOODVIBES_ACP_STARTED_FOR');
      for (const k of Object.keys(baseEnv)) {
        if (stripUpper.has(k.toUpperCase())) delete baseEnv[k];
      }
    }
    if (partyEnv['GOODVIBES_ACP_STARTED_FOR']) {
      const hasMarkerInBase = Object.keys(baseEnv).some((k) => k.toUpperCase() === 'GOODVIBES_ACP_STARTED_FOR');
      if (!hasMarkerInBase) {
        baseEnv['GOODVIBES_ACP_STARTED_FOR'] = partyEnv['GOODVIBES_ACP_STARTED_FOR'];
      }
    }
    const isNonOwnerSession =
      effectiveParty?.party === 'other'
      || acpConnectionParty(baseEnv).party === 'other';
    const isPlanMode = sessionOpts.permissionMode === 'plan';
    if (
      this.id !== 'antigravity'
      && !this.options.spawnImpl
      && !this.options.spawnContainedImpl
      && cmd.length > 0
      && isPausedAntigravityArgv(cmd, baseEnv, sessionOpts.cwd)
    ) {
      throw new AcpHostError(
        'spawn',
        `Refusing to spawn Antigravity command "${cmd.join(' ').slice(0, 120)}" via generic ACP driver; use the dedicated Antigravity driver instead.`,
      );
    }

    let proc: AcpSubprocessLike;
    let pendingContainmentWarning: string | undefined;
    try {
      if (this.options.spawnImpl) {
        proc = this.options.spawnImpl(cmd, { cwd: sessionOpts.cwd, env: baseEnv });
      } else {
        const requireOsContainment =
          typeof this.options.requireOsContainment === 'function'
            ? this.options.requireOsContainment()
            : this.options.requireOsContainment === true;
        const requestedSandboxPolicy = sessionOpts.sandboxPolicy ?? this.options.sandboxPolicy ?? 'contain';
        const effectiveSandboxPolicy: SpawnSandboxPolicy =
          requireOsContainment && requestedSandboxPolicy === 'host' ? 'contain' : requestedSandboxPolicy;
        const binds = resolveHarnessSandboxBinds(this.id, { env: baseEnv, claudeConfigDir: sessionOpts.claudeConfigDir });
        const isReadOnlyLaunch = isPlanMode || isNonOwnerSession;
        const activeBinds = partitionWorkspaceBinds(
          sessionOpts.cwd,
          rawCombinedAdditional,
          combinedReadOnlyRoots.length > 0 ? combinedReadOnlyRoots : undefined,
          isReadOnlyLaunch,
        );
        const roGuardRoots = [...combinedReadOnlyRoots, ...activeBinds.roRoots];
        const optionRwBinds: string[] = [];
        const movedRoBinds: string[] = [];
        for (const rwEntry of this.options.extraRwBinds ?? []) {
          if (roGuardRoots.length > 0 && isPathWithinAnyBindRoot(rwEntry, roGuardRoots, sessionOpts.cwd)) {
            movedRoBinds.push(rwEntry);
          } else {
            optionRwBinds.push(rwEntry);
          }
        }
        const mergedRoBinds = [
          ...new Set([
            ...binds.extraRoBinds,
            ...(this.options.extraRoBinds ?? []),
            ...(this.options.runnerCeiling?.extraRoBinds ?? []),
            ...activeBinds.roRoots,
            ...movedRoBinds,
          ]),
        ];
        const baseRwBinds = optionRwBinds.length > 0
          ? [...new Set([...binds.extraRwBinds, ...optionRwBinds])]
          : binds.extraRwBinds;
        const mergedRwBinds = activeBinds.rwRoots.length > 0
          ? [...new Set([...baseRwBinds, ...activeBinds.rwRoots])]
          : baseRwBinds;
        const allowedSecretEnvKeys = collectPreservedSecretEnvKeys(baseEnv);
        const VERIFIED_LINUX_CA_BUNDLES = new Set([
          '/etc/ssl/certs/ca-certificates.crt',
          '/etc/pki/tls/certs/ca-bundle.crt',
          '/etc/ssl/ca-bundle.pem',
        ]);
        const sslCertEntries = Object.entries(baseEnv).filter(([k]) => k.toUpperCase() === 'SSL_CERT_FILE');
        const allSslCertsVerified =
          sslCertEntries.length > 0
          && sslCertEntries.every(([, v]) => typeof v === 'string' && VERIFIED_LINUX_CA_BUNDLES.has(v.trim()));
        if (allSslCertsVerified && (sslCertEntries.length > 1 || sslCertEntries[0]?.[0] !== 'SSL_CERT_FILE')) {
          const verifiedVal = sslCertEntries[0]![1]!.trim();
          for (const [k] of sslCertEntries) delete baseEnv[k];
          baseEnv['SSL_CERT_FILE'] = verifiedVal;
        }
        const allowedDangerousEnvKeys = (this.options.allowDangerousEnvKeys ?? []).filter((k) => {
          const upper = k.trim().toUpperCase();
          if (!upper) return false;
          if (upper === 'SSL_CERT_FILE') {
            return allSslCertsVerified;
          }
          return true;
        });
        const spawnContained = this.options.spawnContainedImpl ?? spawnContainedProcess;
        let fallbackNotified = false;
        const notifyFallback = (warning: string): void => {
          if (fallbackNotified) return;
          fallbackNotified = true;
          pendingContainmentWarning = warning;
          if (this.options.onContainmentFallback) {
            this.options.onContainmentFallback(warning);
          } else {
            console.warn(`[goodvibes:${this.id}] ${warning}`);
          }
        };
        const handle = spawnContained(cmd, {
          cwd: sessionOpts.cwd,
          env: baseEnv,
          ...(allowedSecretEnvKeys.length > 0 ? { allowSecretEnvKeys: allowedSecretEnvKeys } : {}),
          ...(allowedDangerousEnvKeys.length > 0 ? { allowDangerousEnvKeys: allowedDangerousEnvKeys } : {}),
          sandboxPolicy: effectiveSandboxPolicy,
          boundary: requireOsContainment ? 'required' : 'host-allowed',
          isolateNetwork: false,
          ...(activeBinds.primaryReadOnly ? { readOnlyCwd: true } : {}),
          extraRoBinds: mergedRoBinds,
          extraRwBinds: mergedRwBinds,
          onContainmentFallback: notifyFallback,
        });
        if (handle.containmentStatus === 'unavailable' && handle.containmentWarning) {
          notifyFallback(handle.containmentWarning);
        }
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
    const streamAbort = new AbortController();
    let nextId = 1;
    let closed = false;
    let stopping = false;
    let disconnected = false;
    let acpSessionId = '';
    const pending = new Map<number, PendingReq>();
    let activeCallbacks: DriverTurnCallbacks | null = null;
    const activeToolCalls = new Map<string, AcpToolCallState>();
    let activeTurnSignal: AbortSignal | null = null;
    let activeOutput = '';
    let outputTruncated = false;
    let pendingAbortedPrompts = 0;
    const abortedPromptDrainWaiters = new Set<() => void>();
    const notifyAbortedPromptDrainWaiters = (): void => {
      if (pendingAbortedPrompts > 0 && !disconnected && !closed && !stopping) return;
      for (const wake of abortedPromptDrainWaiters) wake();
      abortedPromptDrainWaiters.clear();
    };
    const waitForAbortedPromptsDrain = (signal: AbortSignal): Promise<void> => {
      if (pendingAbortedPrompts <= 0 || disconnected || closed || stopping || signal.aborted) {
        return Promise.resolve();
      }
      return new Promise<void>((resolveWait) => {
        const done = (): void => {
          abortedPromptDrainWaiters.delete(done);
          signal.removeEventListener('abort', done);
          resolveWait();
        };
        abortedPromptDrainWaiters.add(done);
        signal.addEventListener('abort', done, { once: true });
      });
    };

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
      onAssignedId?: (rpcId: number) => void,
    ): Promise<unknown> => {
      if (closed || disconnected || (stopping && !allowWhileStopping)) {
        onSettle?.();
        if (disconnected && !closed && !stopping) {
          return Promise.reject(new AcpHostError('session', `ACP driver "${this.id}" disconnected${disconnectSuffix()}`));
        }
        return Promise.reject(new AcpHostError('session', `ACP session "${sessionOpts.sessionId}" is closed`));
      }
      const id = nextId++;
      onAssignedId?.(id);
      return new Promise<unknown>((resolve, reject) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        if (timeoutMs && timeoutMs > 0) {
          timer = setTimeout(() => {
            if (pending.delete(id)) {
              onSettle?.();
              reject(new Error(`ACP request "${method}" timed out after ${timeoutMs}ms`));
            }
          }, timeoutMs);
          unrefTimer(timer);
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
        const toolCall = asRecord(params['toolCall']);
        const toolCallId = typeof toolCall?.['toolCallId'] === 'string' && toolCall['toolCallId'].trim()
          ? toolCall['toolCallId'].trim()
          : undefined;
        const reqSessionId = typeof params['sessionId'] === 'string' && params['sessionId'].trim()
          ? params['sessionId'].trim()
          : undefined;
        const isForeignSession = Boolean(reqSessionId && acpSessionId && reqSessionId !== acpSessionId);
        // Observe synchronously BEFORE any sessionId return or await so duplicate rpcIds with mismatched
        // sessionId still trip AcpPermissionWire's single-incarnation fence and invalidate any prior ask,
        // while foreign-session toolCallIds cannot cancel our own session's live permission ask.
        const permHandle = permissionWire.observeIncoming(id, isForeignSession ? undefined : toolCallId);
        if (isForeignSession) {
          const cancelledResp: AcpPermissionResponseResult = { outcome: { outcome: 'cancelled' } };
          permHandle.bindDecision(cancelledResp, () => !closed && !stopping);
          permHandle.write(writeMsg, cancelledResp);
          return;
        }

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
            const rawInput = asRecord(rawInputUnknown) ?? undefined;
            const baseRiskClass = mapAcpKindToRiskClass(acpKind);
            const extracted = extractHarnessApprovalTargets({
              toolName: title,
              riskClass: baseRiskClass,
              acpKind,
              rawInput,
            });
            const carriesWritePayload = hasRawInputWritePayload(rawInputUnknown);
            const hasCommands = extracted.commands.length > 0 || hasRawInputCommandPayload(rawInputUnknown);
            const lowerAcpKind = (acpKind ?? '').trim().toLowerCase();
            // Never clobber write/network/admin or write-carrying payloads down to 'exec':
            // PolicyGate fast-paths read-only 'exec' commands in Plan mode, Jev-decides, and
            // skips direct-path inspection in `detectRunByItselfMutation` when effectiveRiskClass === 'exec'.
            const effectiveRiskClass: RiskClass = resolveEffectiveHarnessRiskClass(
              baseRiskClass,
              hasCommands,
              carriesWritePayload,
              { acpKind },
            );

            // 1. Deterministic runner ceiling check (tools + canonicalized writeScope + readOnlyWorkspaceRoots) BEFORE asking owner/Jev.
            //    Pass the original `acpKind` so `runnerCeilingRefusal` enforces the CAPABILITY UNION of
            //    `acpKind` AND any smuggled command/write payloads in `rawInputUnknown` (never kind replacement).
            const effectiveRunnerCeiling: AcpRunnerCeilingTask | undefined =
              this.options.runnerCeiling && combinedReadOnlyRoots.length === 0
                ? this.options.runnerCeiling
                : (this.options.runnerCeiling || combinedReadOnlyRoots.length > 0)
                  ? {
                      workingDirectory: this.options.runnerCeiling?.workingDirectory ?? sessionOpts.cwd,
                      ...(this.options.runnerCeiling?.workingDirectories
                        ? { workingDirectories: this.options.runnerCeiling.workingDirectories }
                        : {}),
                      ...(this.options.runnerCeiling?.tools ? { tools: this.options.runnerCeiling.tools } : {}),
                      ...(this.options.runnerCeiling?.writeScope ? { writeScope: this.options.runnerCeiling.writeScope } : {}),
                      ...(combinedReadOnlyRoots.length > 0 ? { readOnlyWorkspaceRoots: combinedReadOnlyRoots } : {}),
                      ...(this.options.runnerCeiling?.extraRoBinds
                        ? { extraRoBinds: this.options.runnerCeiling.extraRoBinds }
                        : {}),
                    }
                  : undefined;
            const ceilingRefusal = effectiveRunnerCeiling
              ? runnerCeilingRefusal(effectiveRunnerCeiling, {
                kind: acpKind,
                title,
                locations: locationsUnknown as readonly unknown[] | undefined,
                rawInput: rawInputUnknown,
              })
              : null;

            let unverifiableReason = extracted.unverifiableReason;
            if (rawInputUnknown !== undefined && !rawInput) {
              unverifiableReason = 'ACP toolCall.rawInput is not a plain object';
            }
            const targetPaths: string[] = [...extracted.targetPaths];
            if (locationsUnknown !== undefined && locationsUnknown !== null) {
              if (!Array.isArray(locationsUnknown)) {
                unverifiableReason ??= 'ACP toolCall.locations must be an array';
              } else {
                for (const loc of locationsUnknown) {
                  if (typeof loc === 'string') {
                    const trimmedLoc = loc.trim();
                    if (!trimmedLoc) {
                      unverifiableReason ??= 'Empty string entry in ACP toolCall.locations';
                    } else if (!targetPaths.includes(trimmedLoc)) {
                      targetPaths.push(trimmedLoc);
                    }
                  } else {
                    const lr = asRecord(loc);
                    if (!lr) {
                      unverifiableReason ??= 'Malformed non-object entry in ACP toolCall.locations';
                      continue;
                    }
                    let foundAny = false;
                    if ('path' in lr && lr['path'] !== undefined) {
                      if (typeof lr['path'] !== 'string' || !lr['path'].trim()) {
                        unverifiableReason ??= 'Malformed location.path in ACP toolCall.locations';
                      } else {
                        const lp = lr['path'].trim();
                        if (!targetPaths.includes(lp)) targetPaths.push(lp);
                        foundAny = true;
                      }
                    }
                    if ('uri' in lr && lr['uri'] !== undefined) {
                      if (typeof lr['uri'] !== 'string' || !lr['uri'].trim()) {
                        unverifiableReason ??= 'Malformed location.uri in ACP toolCall.locations';
                      } else {
                        const lu = lr['uri'].trim();
                        if (!targetPaths.includes(lu)) targetPaths.push(lu);
                        foundAny = true;
                      }
                    }
                    if (!foundAny) {
                      unverifiableReason ??= 'Unverifiable entry lacking path/uri in ACP toolCall.locations';
                    }
                  }
                }
              }
            }

            const approvalKind: 'command' | 'file-change' | 'tool' =
              effectiveRiskClass === 'exec'
                ? 'command'
                : (lowerAcpKind === 'edit' || lowerAcpKind === 'delete' || lowerAcpKind === 'move' || carriesWritePayload)
                  ? 'file-change'
                  : 'tool';
            const roDenyReason = evaluateReadOnlyWorkspaceRootDeny({
              readOnlyWorkspaceRoots: combinedReadOnlyRoots,
              workspaceRoot: sessionOpts.cwd,
              toolName: title,
              riskClass: effectiveRiskClass,
              kind: approvalKind,
              acpKind,
              targetPaths,
              rawInput: extracted.normalizedRawInput ?? rawInput,
              carriesWritePayload,
            });

            // 2. Driver-layer read-only & non-owner enforcement (even when caller bypasses approval router)
            const driverHardDeny =
              (isNonOwnerSession && (effectiveRiskClass !== 'read' || Boolean(unverifiableReason)))
              || (isPlanMode && ((effectiveRiskClass !== 'read' && effectiveRiskClass !== 'exec') || Boolean(unverifiableReason)))
              || Boolean(roDenyReason);

            if (ceilingRefusal || driverHardDeny) {
              response = permissionOutcomeFor(optionsList, { approved: false, scope: 'once' });
            } else if (!expectedCallbacks) {
              response = { outcome: { outcome: 'cancelled' } };
            } else {
              const callId = toolCallId ?? randomUUID();
              const approvalReq: DriverApprovalRequest = {
                callId,
                toolName: title,
                riskClass: effectiveRiskClass,
                summary: redactLocalText(`ACP ${title}`),
                kind: approvalKind,
                acpKind,
                command: extracted.primaryCommand,
                ...(targetPaths.length > 0 ? { targetPaths } : {}),
                rawInput: extracted.normalizedRawInput ?? rawInput,
                ...(unverifiableReason ? { unverifiableReason } : {}),
                signal: effectiveSignal,
              };
              const detailed = expectedCallbacks.onApprovalDetailed
                ? await expectedCallbacks.onApprovalDetailed(approvalReq, effectiveSignal)
                : { approved: await expectedCallbacks.onApproval(approvalReq, effectiveSignal), scope: 'once' as const };
              response = effectiveSignal.aborted || closed || stopping || activeCallbacks !== expectedCallbacks
                ? { outcome: { outcome: 'cancelled' } }
                : permissionOutcomeFor(optionsList, {
                    approved: detailed.approved,
                    scope: detailed.approved ? 'once' : detailed.scope,
                  });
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
      if (method === 'session/usage' || method === 'usage/update' || method === 'usage/changed') {
        const parsedLimits = normalizeAcpUsageLimits(this.id, params);
        if (parsedLimits) {
          this.lastUsageLimits = parsedLimits;
          activeCallbacks?.onUsageLimitsUpdate?.(parsedLimits);
        }
        return;
      }
      if (pendingAbortedPrompts > 0 || method !== 'session/update' || !activeCallbacks) return;
      const notifSessionId = typeof params['sessionId'] === 'string' && params['sessionId'].trim()
        ? params['sessionId'].trim()
        : undefined;
      if (notifSessionId && acpSessionId && notifSessionId !== acpSessionId) return;
      const update = asRecord(params['update']) ?? params;
      const kind = String(update['sessionUpdate'] ?? update['type'] ?? '');
      if (kind === 'usage_update' || kind === 'rate_limit') {
        const parsedLimits = normalizeAcpUsageLimits(this.id, update);
        if (parsedLimits) {
          this.lastUsageLimits = parsedLimits;
          activeCallbacks.onUsageLimitsUpdate?.(parsedLimits);
        }
        return;
      }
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
        const call = mergeAcpToolCall(activeToolCalls.get(callId), update);
        const { title } = call;
        const status = String(update['status'] ?? 'in_progress').trim().toLowerCase();
        const extractedDetail = extractAcpPlainText(update['error'])
          || extractAcpPlainText(call.content)
          || extractAcpPlainText(call.rawOutput);
        const detailText = extractedDetail ? redactLocalText(extractedDetail).slice(0, 200) : undefined;
        if (status === 'completed') {
          activeCallbacks.onToolResult(callId, 'done', detailText ?? title, undefined, acpToolOutput(call, sessionOpts.cwd));
        } else if (status === 'failed' || status === 'error') {
          activeCallbacks.onToolResult(callId, 'error', detailText ?? title, detailText ?? 'Tool failed', acpToolOutput(call, sessionOpts.cwd));
        } else if (status === 'cancelled' || status === 'canceled' || status === 'declined' || status === 'aborted') {
          activeCallbacks.onToolResult(callId, 'cancelled', detailText ?? title);
        } else {
          activeToolCalls.set(callId, call);
          activeCallbacks.onToolCall({
            callId,
            toolName: call.kind,
            label: title,
            status: 'running',
            startedAt: call.startedAt,
          });
          return;
        }
        activeToolCalls.delete(callId);
      }
    };

    const readLoop = async (): Promise<void> => {
      const reader = proc.stdout.getReader();
      const decoder = new TextDecoder();
      const lineBuf = new NdjsonLineBuffer(MAX_ACP_NDJSON_LINE_CHARS);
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
          try {
            handleNotification(method, asRecord(msg['params']) ?? {});
          } catch {
            // Isolate UI/observer callback errors so they cannot tear down the ACP transport readLoop
          }
        } else if (typeof id === 'number') {
          const p = pending.get(id);
          if (p) {
            pending.delete(id);
            if (p.timer) clearTimeout(p.timer);
            const err = asRecord(msg['error']);
            p.onSettle?.();
            if (err) p.reject(new Error(sanitizeDriverErrorText(err['message'] ?? 'ACP error')));
            else p.resolve(msg['result']);
          }
        }
      };
      let readLoopErrored = false;
      try {
        while (!closed && !streamAbort.signal.aborted) {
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
        if (!streamAbort.signal.aborted && !closed && !stopping) {
          readLoopErrored = true;
          stderrRing.append(err instanceof Error ? err.message : String(err));
        }
      } finally {
        streamAbort.signal.removeEventListener('abort', onStreamAbort);
        disconnected = true;
        await cancelReaderOnce();
        reader.releaseLock();
        streamAbort.abort();
        permissionWire.dispose('ACP process stdout closed');
        if (readLoopErrored && !closed && !stopping) {
          void stopChildGracefully(proc, { graceMs: ACP_CHILD_GRACE_MS, forcedExitMs: ACP_CHILD_FORCED_EXIT_MS }).catch(() => {});
        }
        const suffix = disconnectSuffix();
        for (const p of pending.values()) {
          if (p.timer) clearTimeout(p.timer);
          p.onSettle?.();
          p.reject(new Error(`ACP driver "${this.id}" exited${suffix}`));
        }
        pending.clear();
        notifyAbortedPromptDrainWaiters();
      }
    };

    let handoffPrefix = formatHandoffPrefix(sessionOpts);
    void drainStream(proc.stderr, stderrRing, streamAbort.signal);
    void readLoop();

    const cleanupOnStartupError = async (): Promise<void> => {
      closed = true;
      streamAbort.abort();
      permissionWire.dispose('ACP startup failed');
      await stopChildGracefully(proc, { graceMs: ACP_CHILD_GRACE_MS, forcedExitMs: ACP_CHILD_FORCED_EXIT_MS });
    };

    let initResult: Record<string, unknown> | null = null;
    try {
      initResult = asRecord(await request('initialize', {
        protocolVersion: ACP_PROTOCOL_VERSION,
        clientInfo: { name: 'GoodVibes', version: '4.2.6' },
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

    let supportsSteer = false;
    let supportsRollback = false;
    let supportsUsageProbe = false;
    try {
      const isReadOnlySession = isPlanMode || isNonOwnerSession;
      const agentCaps = asRecord(initResult?.['agentCapabilities']);
      const sessionCaps = asRecord(agentCaps?.['sessionCapabilities']);
      const capEnabled = (val: unknown): boolean => val === true || asRecord(val) !== null;
      supportsSteer = capEnabled(agentCaps?.['steer']) || capEnabled(sessionCaps?.['steer']);
      supportsRollback = capEnabled(agentCaps?.['rollback']) || capEnabled(sessionCaps?.['rollback']);
      supportsUsageProbe =
        capEnabled(agentCaps?.['usage'])
        || capEnabled(agentCaps?.['usageProbe'])
        || capEnabled(sessionCaps?.['usage'])
        || capEnabled(sessionCaps?.['usageProbe']);
      const mcpCaps = asRecord(agentCaps?.['mcpCapabilities']);
      const supportsHttpMcp = mcpCaps?.['http'] !== false;
      const acpMcpServers: Array<Record<string, unknown>> = [];
      if (!isReadOnlySession) {
        for (const s of sanitizeMcpServers(sessionOpts.mcpServers)) {
          if (s.url) {
            if (!supportsHttpMcp) continue;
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
      }

      const multiRootParams = extraWorkspaceRoots.length > 0
        ? {
            workingDirectories: [sessionOpts.cwd, ...extraWorkspaceRoots],
            additionalWorkingDirectories: extraWorkspaceRoots,
          }
        : {};

      // Attempt session/load or session/resume when resumeSessionId is supplied (honoring
      // agentCapabilities.loadSession and JSON-RPC `result: null`); fall back cleanly to session/new.
      let sessionCreated: Record<string, unknown> | null = null;
      let resumedExisting = false;
      if (sessionOpts.resumeSessionId) {
        const supportsLoadSession = agentCaps?.['loadSession'] === true;
        const supportsResumeSession = sessionCaps ? Object.hasOwn(sessionCaps, 'resume') : false;
        const resumeMethods: readonly ('session/load' | 'session/resume')[] =
          supportsLoadSession && !supportsResumeSession
            ? ['session/load', 'session/resume']
            : ['session/resume', 'session/load'];
        for (const resumeMethod of resumeMethods) {
          try {
            const rawResumed = await request(resumeMethod, {
              sessionId: sessionOpts.resumeSessionId,
              cwd: sessionOpts.cwd,
              mcpServers: acpMcpServers,
              ...multiRootParams,
            }, handshakeTimeoutMs);
            sessionCreated = asRecord(rawResumed);
            resumedExisting = true;
            break;
          } catch (err) {
            if (closed || stopping || disconnected) throw err;
            sessionCreated = null;
          }
        }
      }
      if (!resumedExisting) {
        sessionCreated = asRecord(await request('session/new', {
          cwd: sessionOpts.cwd,
          mcpServers: acpMcpServers,
          ...multiRootParams,
        }, handshakeTimeoutMs));
      } else {
        // Resumed/loaded session already retains its history on the agent; avoid duplicating handoff text
        handoffPrefix = '';
      }
      const createdSessionId =
        typeof sessionCreated?.['sessionId'] === 'string' && sessionCreated['sessionId'].trim()
          ? sessionCreated['sessionId'].trim()
          : undefined;
      acpSessionId = createdSessionId ?? (resumedExisting ? sessionOpts.resumeSessionId! : sessionOpts.sessionId);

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
    let activeTurnInterruptFn: (() => void) | null = null;

    const sessionUsageProber = async (): Promise<DriverUsageLimits | undefined> => {
      if (closed || stopping || disconnected || !supportsUsageProbe) return undefined;
      try {
        const raw = await request('session/usage', { sessionId: acpSessionId }, handshakeTimeoutMs);
        return normalizeAcpUsageLimits(this.id, raw);
      } catch (err) {
        if (closed || stopping || disconnected) return undefined;
        if (!isAcpMethodUnsupportedError(err)) throw err;
        try {
          const rawFallback = await request('usage/probe', { sessionId: acpSessionId }, handshakeTimeoutMs);
          return normalizeAcpUsageLimits(this.id, rawFallback);
        } catch (fallbackErr) {
          if (isAcpMethodUnsupportedError(fallbackErr)) return undefined;
          throw fallbackErr;
        }
      }
    };
    if (supportsUsageProbe) {
      this.activeUsageProbers.add(sessionUsageProber);
    }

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
        if (sessionOpts.maxTurns !== undefined && sessionOpts.maxTurns > 0 && turnsCompleted >= sessionOpts.maxTurns) {
          throw new AcpHostError('prompt', `ACP session "${sessionOpts.sessionId}" reached maxTurns (${sessionOpts.maxTurns})`);
        }
        if (signal.aborted) {
          return { content: '', cancelled: true };
        }
        if (pendingContainmentWarning) {
          const warnText = pendingContainmentWarning;
          pendingContainmentWarning = undefined;
          const warnCallId = `sandbox-warning-${this.id}-${Date.now()}`;
          const warnTs = Date.now();
          callbacks.onToolCall({
            callId: warnCallId,
            toolName: 'sandbox_warning',
            status: 'done',
            label: `Unconfined launch (${this.id}): running without OS sandbox`,
            detail: warnText,
            startedAt: warnTs,
            finishedAt: warnTs,
          });
          callbacks.onToolResult(warnCallId, 'done', warnText);
        }
        // Block new turns until any previously cancelled `session/prompt` settles (or is force-killed),
        // preventing single-flight rejection ("A prompt is already active") and dropped updates/permissions.
        if (pendingAbortedPrompts > 0) {
          await waitForAbortedPromptsDrain(signal);
          if (signal.aborted) {
            return { content: '', cancelled: true };
          }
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
        }
        turnInFlight = true;
        const turnInterruptAbort = new AbortController();
        const effectiveTurnSignal = AbortSignal.any([signal, turnInterruptAbort.signal]);
        activeCallbacks = callbacks;
        activeToolCalls.clear();
        activeTurnSignal = effectiveTurnSignal;
        activeOutput = '';
        outputTruncated = false;
        let cancelFallbackTimer: ReturnType<typeof setTimeout> | null = null;
        let hardCancelKillTimer: ReturnType<typeof setTimeout> | null = null;
        let promptRpcId: number | undefined;
        let promptSettled = false;
        let countedAbortedPrompt = false;
        let turnSettled = false;
        let abortHandled = false;
        let resolveCancelFallback!: (res: DriverTurnResult) => void;
        const cancelFallbackPromise = new Promise<DriverTurnResult>((r) => { resolveCancelFallback = r; });
        const clearHardCancelKillTimer = (): void => {
          if (hardCancelKillTimer) {
            clearTimeout(hardCancelKillTimer);
            hardCancelKillTimer = null;
          }
        };
        const onAbort = (): void => {
          if (abortHandled) return;
          abortHandled = true;
          turnInterruptAbort.abort();
          permissionWire.cancelAllPending('ACP turn aborted');
          writeMsg({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: acpSessionId } });
          if (!cancelFallbackTimer) {
            cancelFallbackTimer = setTimeout(() => {
              if (!promptSettled && !countedAbortedPrompt) {
                countedAbortedPrompt = true;
                pendingAbortedPrompts += 1;
                // Bound hung-cancel teardown: if the child still ignores `session/cancel`,
                // evict the leaked RPC entry and terminate the wedged child so the session never wedges forever.
                hardCancelKillTimer = setTimeout(() => {
                  hardCancelKillTimer = null;
                  if (promptSettled) return;
                  if (promptRpcId !== undefined) {
                    const leaked = pending.get(promptRpcId);
                    if (leaked) {
                      pending.delete(promptRpcId);
                      if (leaked.timer) clearTimeout(leaked.timer);
                      leaked.onSettle?.();
                      leaked.reject(new AcpHostError('prompt', `ACP driver "${this.id}" hung after session/cancel`));
                    }
                  }
                  disconnected = true;
                  streamAbort.abort();
                  permissionWire.dispose('ACP process hung after session/cancel');
                  notifyAbortedPromptDrainWaiters();
                  if (!closed && !stopping) {
                    void stopChildGracefully(proc, { graceMs: ACP_CHILD_GRACE_MS, forcedExitMs: ACP_CHILD_FORCED_EXIT_MS }).catch(() => {});
                  }
                }, 5_000);
                unrefTimer(hardCancelKillTimer);
              }
              turnSettled = true;
              resolveCancelFallback({ content: activeOutput, cancelled: true });
            }, 2_000);
            unrefTimer(cancelFallbackTimer);
          }
        };
        activeTurnInterruptFn = onAbort;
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
              clearHardCancelKillTimer();
              if (countedAbortedPrompt) {
                countedAbortedPrompt = false;
                pendingAbortedPrompts = Math.max(0, pendingAbortedPrompts - 1);
                notifyAbortedPromptDrainWaiters();
              }
            },
            false,
            (rpcId) => {
              promptRpcId = rpcId;
            },
          ).then(
            (rawRes) => {
              const res = asRecord(rawRes);
              const stopReason = String(res?.['stopReason'] ?? 'end_turn');
              const usage = mapAcpUsage(res?.['usage']);
              if (usage && !turnSettled && !effectiveTurnSignal.aborted) {
                try { callbacks.onUsage?.(usage); } catch { /* isolate observer callback error */ }
              }
              turnSettled = true;
              return {
                content: activeOutput,
                cancelled: effectiveTurnSignal.aborted || stopReason === 'cancelled',
                ...(usage ? { usage } : {}),
              } as DriverTurnResult;
            },
            (err) => {
              if (effectiveTurnSignal.aborted && !disconnected && !closed && !stopping) {
                turnSettled = true;
                return { content: activeOutput, cancelled: true } as DriverTurnResult;
              }
              throw err;
            },
          );
          // Prevent unhandled rejection if `cancelFallbackPromise` wins the race and child disconnects later
          promptPromise.catch(() => {});
          const result = await Promise.race([promptPromise, cancelFallbackPromise]);
          if (!result.cancelled) {
            turnsCompleted += 1;
          }
          return result;
        } finally {
          if (cancelFallbackTimer) {
            clearTimeout(cancelFallbackTimer);
            cancelFallbackTimer = null;
          }
          if (activeTurnInterruptFn === onAbort) {
            activeTurnInterruptFn = null;
          }
          signal.removeEventListener('abort', onAbort);
          turnInterruptAbort.abort();
          permissionWire.cancelAllPending('ACP turn ended');
          activeCallbacks = null;
          activeTurnSignal = null;
          turnInFlight = false;
        }
      },
      steer: async (prompt: string) => {
        if (closed || stopping || disconnected) {
          throw new AcpHostError(
            'prompt',
            disconnected && !closed && !stopping
              ? `ACP driver "${this.id}" disconnected${disconnectSuffix()}`
              : `ACP session "${sessionOpts.sessionId}" is closed`,
          );
        }
        if (pendingAbortedPrompts > 0) {
          throw new AcpHostError(
            'prompt',
            `Cannot steer ACP session "${sessionOpts.sessionId}" while aborted turn is draining`,
          );
        }
        if (!turnInFlight) {
          throw new AcpHostError(
            'prompt',
            `Cannot steer ACP session "${sessionOpts.sessionId}": no active turn in flight`,
          );
        }
        const trimmed = prompt.trim();
        if (!trimmed) {
          throw new AcpHostError('prompt', 'Steer message cannot be empty');
        }
        if (!supportsSteer) {
          throw new AcpHostError(
            'prompt',
            `ACP agent "${this.displayName}" does not advertise steer capability`,
          );
        }
        await request(
          'session/steer',
          {
            sessionId: acpSessionId,
            prompt: [{ type: 'text', text: trimmed }],
          },
          handshakeTimeoutMs,
        );
      },
      rollback: async (turns: number): Promise<boolean> => {
        if (closed || stopping || disconnected) {
          throw new AcpHostError(
            'session',
            disconnected && !closed && !stopping
              ? `ACP driver "${this.id}" disconnected${disconnectSuffix()}`
              : `ACP session "${sessionOpts.sessionId}" is closed`,
          );
        }
        if (turnInFlight || pendingAbortedPrompts > 0) {
          throw new AcpHostError(
            'session',
            `ACP session "${sessionOpts.sessionId}" cannot roll back while a turn is in flight`,
          );
        }
        if (!Number.isFinite(turns)) {
          throw new AcpHostError('session', `Invalid rollback turn count: ${turns}`);
        }
        const requested = Math.floor(turns);
        if (requested <= 0) return true;
        if (!supportsRollback) {
          return false;
        }
        try {
          const rawRes = await request(
            'session/rollback',
            { sessionId: acpSessionId, turns: requested },
            handshakeTimeoutMs,
          );
          const rec = asRecord(rawRes);
          if (rec && rec['ok'] === false) {
            return false;
          }
          turnsCompleted = Math.max(0, turnsCompleted - requested);
          return true;
        } catch (err) {
          if (closed || stopping || disconnected) throw err;
          if (isAcpMethodUnsupportedError(err)) return false;
          throw err;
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
        if (activeTurnInterruptFn) {
          activeTurnInterruptFn();
        } else {
          permissionWire.cancelAllPending('ACP turn interrupted');
          writeMsg({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: acpSessionId } });
        }
      },
      stop: async () => {
        if (stopPromise) return stopPromise;
        stopPromise = (async () => {
          if (closed) return;
          stopping = true;
          this.activeUsageProbers.delete(sessionUsageProber);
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
          streamAbort.abort();
          notifyAbortedPromptDrainWaiters();
          for (const p of pending.values()) {
            if (p.timer) clearTimeout(p.timer);
            p.onSettle?.();
            p.reject(new AcpHostError('session', `ACP session "${sessionOpts.sessionId}" stopped`));
          }
          pending.clear();
        })();
        return stopPromise;
      },
    };
  }
}
