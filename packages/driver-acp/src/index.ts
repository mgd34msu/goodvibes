import { randomUUID } from 'node:crypto';
import type { DriverId, DriverStatusRecord, RiskClass } from '@goodvibes/contracts';
import type { TurnInputParty } from '@goodvibes/policy';
import {
  buildAcpHarnessEnv,
  buildClaudeHarnessEnv,
  collectPreservedSecretEnvKeys,
  createStderrRingBuffer,
  drainStream,
  extractHarnessApprovalTargets,
  formatHandoffPrefix,
  isPausedAntigravityArgv,
  NdjsonLineBuffer,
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
  readonly extraRwBinds?: readonly string[] | undefined;
  /** Optional explicit dangerous-env allowlist forwarded to `spawnContainedProcess` (e.g. verified Linux system CA `SSL_CERT_FILE`). */
  readonly allowDangerousEnvKeys?: readonly string[] | undefined;
  readonly buildEnv?: ((baseEnv: NodeJS.ProcessEnv, partyEnv: Record<string, string>) => Record<string, string>) | undefined;
  readonly spawnImpl?: AcpSpawnFn | undefined;
  readonly spawnContainedImpl?: typeof spawnContainedProcess | undefined;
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
    const cmd = this.resolveCommand();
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
      !this.options.spawnImpl
      && !this.options.spawnContainedImpl
      && cmd.length > 0
      && isPausedAntigravityArgv(cmd, baseEnv, sessionOpts.cwd)
    ) {
      throw new AcpHostError(
        'spawn',
        `Refusing to spawn paused Antigravity command "${cmd.join(' ').slice(0, 120)}" via ACP until Google clarifies its Terms of Service and Acceptable Use Policy.`,
      );
    }

    let proc: AcpSubprocessLike;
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
        const mergedRwBinds = this.options.extraRwBinds
          ? [...new Set([...binds.extraRwBinds, ...this.options.extraRwBinds])]
          : binds.extraRwBinds;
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
        const handle = spawnContained(cmd, {
          cwd: sessionOpts.cwd,
          env: baseEnv,
          ...(allowedSecretEnvKeys.length > 0 ? { allowSecretEnvKeys: allowedSecretEnvKeys } : {}),
          ...(allowedDangerousEnvKeys.length > 0 ? { allowDangerousEnvKeys: allowedDangerousEnvKeys } : {}),
          sandboxPolicy: effectiveSandboxPolicy,
          boundary: requireOsContainment ? 'required' : 'host-allowed',
          isolateNetwork: false,
          extraRoBinds: binds.extraRoBinds,
          extraRwBinds: mergedRwBinds,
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
    const streamAbort = new AbortController();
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

            // 1. Deterministic runner ceiling check (tools + canonicalized writeScope) BEFORE asking owner/Jev.
            //    Pass the original `acpKind` so `runnerCeilingRefusal` enforces the CAPABILITY UNION of
            //    `acpKind` AND any smuggled command/write payloads in `rawInputUnknown` (never kind replacement).
            const ceilingRefusal = this.options.runnerCeiling
              ? runnerCeilingRefusal(this.options.runnerCeiling, {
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

            // 2. Driver-layer read-only & non-owner enforcement (even when caller bypasses approval router)
            const driverHardDeny =
              (isNonOwnerSession && (effectiveRiskClass !== 'read' || Boolean(unverifiableReason)))
              || (isPlanMode && ((effectiveRiskClass !== 'read' && effectiveRiskClass !== 'exec') || Boolean(unverifiableReason)));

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
                kind: (effectiveRiskClass === 'exec'
                  ? 'command'
                  : (lowerAcpKind === 'edit' || lowerAcpKind === 'delete' || lowerAcpKind === 'move' || carriesWritePayload)
                    ? 'file-change'
                    : 'tool') as 'command' | 'file-change' | 'tool',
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
        clientInfo: { name: 'GoodVibes', version: '4.0.0' },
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
      const isReadOnlySession = isPlanMode || isNonOwnerSession;
      const agentCaps = asRecord(initResult?.['agentCapabilities']);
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

      // Attempt session/load or session/resume when resumeSessionId is supplied (honoring
      // agentCapabilities.loadSession and JSON-RPC `result: null`); fall back cleanly to session/new.
      let sessionCreated: Record<string, unknown> | null = null;
      let resumedExisting = false;
      if (sessionOpts.resumeSessionId) {
        const agentCaps = asRecord(initResult?.['agentCapabilities']);
        const supportsLoadSession = agentCaps?.['loadSession'] === true;
        const sessionCaps = asRecord(agentCaps?.['sessionCapabilities']);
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
                (hardCancelKillTimer as unknown as { unref?: () => void }).unref?.();
              }
              turnSettled = true;
              resolveCancelFallback({ content: activeOutput, cancelled: true });
            }, 2_000);
            (cancelFallbackTimer as unknown as { unref?: () => void }).unref?.();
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
