import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DriverStatusRecord, RiskClass } from '@goodvibes/contracts';
import {
  assertDriverModelCompatible,
  buildClaudeHarnessEnv,
  buildConciseHarnessAppendPrompt,
  buildNonOwnerPartyEnv,
  createStderrRingBuffer,
  drainStream,
  evaluateReadOnlyWorkspaceRootDeny,
  extractHarnessApprovalTargets,
  formatHandoffPrefix,
  hasHarnessWritePayload,
  isNonOwnerTurn,
  isRateLimitOrQuotaError,
  NdjsonLineBuffer,
  partitionWorkspaceBinds,
  redactLocalText,
  resolveEffectiveHarnessRiskClass,
  resolveEffectiveTurnInputParty,
  resolveHarnessBinary,
  resolveHarnessSandboxBinds,
  sanitizeMcpServers,
  type AgentDriver,
  type DriverAuthFlowSnapshot,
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
import {
  checkClaudeAuthStatus,
  ClaudeAuthFlowManager,
  logoutClaudeAuth,
  resolveClaudeProfileDir,
  type ClaudeCommandRunner,
} from './auth.ts';
import {
  normalizeClaudeRateLimitLabel,
  normalizeClaudeResetsAt,
  normalizeClaudeUsageLimits,
  probeClaudeCapabilities,
  toClaudeFractionPct,
} from './capabilities.ts';
import { unrefTimer } from '@goodvibes/contracts';

export {
  checkClaudeAuthStatus,
  CLAUDE_AUTH_METHODS,
  ClaudeAuthFlowManager,
  claudeSignInUrl,
  logoutClaudeAuth,
  resolveClaudeProfileDir,
  type ClaudeAuthMethod,
  type ClaudeAuthSpawnFn,
  type ClaudeCommandRunner,
} from './auth.ts';
export {
  normalizeClaudeUsageLimits,
  probeClaudeCapabilities,
  type ClaudeAccountInfo,
  type ClaudeCapabilitiesSnapshot,
  type ClaudeCapabilitiesSpawnFn,
} from './capabilities.ts';

export interface ClaudeSubprocessLike {
  readonly pid?: number | undefined;
  readonly stdin: { write(data: string | Uint8Array): unknown; flush?: () => unknown; end?: () => unknown };
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr?: ReadableStream<Uint8Array> | undefined;
  readonly exited: Promise<number>;
  kill(signal?: number | NodeJS.Signals): void;
}

export type ClaudeSpawnFn = (
  cmd: readonly string[],
  opts: { readonly cwd: string; readonly env: Record<string, string> },
) => ClaudeSubprocessLike;

export interface ClaudeCodeDriverOptions {
  readonly binaryPath?: string | undefined;
  readonly configDir?: string | undefined;
  readonly stateDir?: string | undefined;
  readonly sandboxPolicy?: SpawnSandboxPolicy | undefined;
  /** Enforce fail-closed OS containment (`boundary: 'required'` and upgrading `'host'` -> `'contain'`). */
  readonly requireOsContainment?: boolean | (() => boolean) | undefined;
  readonly spawnImpl?: ClaudeSpawnFn | undefined;
  readonly spawnContainedImpl?: typeof spawnContainedProcess | undefined;
  readonly authRunImpl?: ClaudeCommandRunner | undefined;
  readonly onAuthChanged?: ((profileId?: string) => void) | undefined;
  readonly env?: Record<string, string | undefined> | undefined;
}

function buildHardenedClaudeSettings(permissionMode?: 'default' | 'plan'): string {
  return JSON.stringify({
    attribution: { commit: '', pr: '' },
    disableAllHooks: true,
    permissions: {
      allow: [],
      defaultMode: permissionMode === 'plan' ? 'plan' : 'default',
    },
  });
}
const MAX_CLAUDE_OUTPUT_BYTES = 4 * 1024 * 1024;
const MAX_CLAUDE_NDJSON_LINE_CHARS = 16 * 1024 * 1024;
const MAX_CLAUDE_ERROR_CHARS = 512;

function sanitizeDriverErrorText(raw: unknown): string {
  const str = raw instanceof Error ? raw.message : String(raw ?? '');
  const redacted = redactLocalText(str).trim();
  return redacted.length <= MAX_CLAUDE_ERROR_CHARS ? redacted : `${redacted.slice(0, MAX_CLAUDE_ERROR_CHARS - 3)}...`;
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
 * Strip `anthropic/` or `anthropic:` prefix from a Claude model ID and reject leading `'-'`
 * flag-injection strings before passing to `--model` or `set_model`.
 */
export function normalizeClaudeModelId(raw: string): string | undefined {
  const cleaned = raw.trim().replace(/^anthropic[/:]/i, '').trim();
  if (!cleaned) return undefined;
  if (cleaned.startsWith('-')) {
    throw new Error(`Invalid Claude model ID "${raw}": model ID must not start with "-"`);
  }
  return cleaned;
}

/**
 * Trim a Claude `--resume` session ID and reject leading `'-'` flag-injection strings.
 */
export function normalizeClaudeResumeSessionId(raw: string): string | undefined {
  const cleaned = raw.trim();
  if (!cleaned) return undefined;
  if (cleaned.startsWith('-')) {
    throw new Error(`Invalid Claude resumeSessionId "${raw}": session ID must not start with "-"`);
  }
  return cleaned;
}

function rejectLeadingDashOption(label: string, raw: string): string {
  const cleaned = raw.trim();
  if (cleaned.startsWith('-')) {
    throw new Error(`Invalid Claude ${label} "${raw}": value must not start with "-"`);
  }
  return cleaned;
}

export function buildClaudeCodeArgs(opts: {
  readonly model?: string | undefined;
  readonly resumeSessionId?: string | undefined;
  readonly permissionMode?: 'default' | 'plan' | undefined;
  readonly reasoningEffort?: string | undefined;
  readonly maxTurns?: number | undefined;
  readonly mcpConfigPath?: string | undefined;
  readonly appendSystemPrompt?: string | undefined;
  readonly additionalWorkspaceRoots?: readonly string[] | undefined;
}): string[] {
  const args = [
    '--print',
    '--input-format', 'stream-json',
    '--output-format', 'stream-json',
    '--verbose',
    '--include-partial-messages',
    '--permission-prompt-tool', 'stdio',
    '--strict-mcp-config',
    '--setting-sources', 'user',
    '--allowedTools', '',
    '--settings', buildHardenedClaudeSettings(opts.permissionMode),
  ];
  if (opts.model) {
    const normalizedModel = normalizeClaudeModelId(opts.model);
    if (normalizedModel) args.push('--model', normalizedModel);
  }
  if (opts.resumeSessionId) {
    const normalizedResume = normalizeClaudeResumeSessionId(opts.resumeSessionId);
    if (normalizedResume) args.push('--resume', normalizedResume);
  }
  // NEVER pass bypassPermissions — GoodVibes always enforces policy via stdio permission bridging
  if (opts.permissionMode) {
    if (opts.permissionMode !== 'default' && opts.permissionMode !== 'plan') {
      throw new Error(`Invalid Claude permissionMode "${String(opts.permissionMode)}"`);
    }
    args.push('--permission-mode', opts.permissionMode);
  }
  if (opts.reasoningEffort && opts.reasoningEffort !== 'none') {
    const cleanedEffort = rejectLeadingDashOption('reasoningEffort', opts.reasoningEffort);
    if (cleanedEffort && cleanedEffort !== 'none') {
      args.push('--effort', cleanedEffort);
    }
  }
  if (typeof opts.maxTurns === 'number' && Number.isFinite(opts.maxTurns) && opts.maxTurns > 0) {
    args.push('--max-turns', String(Math.floor(opts.maxTurns)));
  }
  if (opts.mcpConfigPath) {
    const cleanedMcpPath = rejectLeadingDashOption('mcpConfigPath', opts.mcpConfigPath);
    if (cleanedMcpPath) args.push('--mcp-config', cleanedMcpPath);
  }
  if (opts.appendSystemPrompt?.trim()) {
    const cleanedAppend = rejectLeadingDashOption('appendSystemPrompt', opts.appendSystemPrompt);
    if (cleanedAppend) args.push('--append-system-prompt', cleanedAppend);
  }
  if (opts.additionalWorkspaceRoots && opts.additionalWorkspaceRoots.length > 0) {
    for (const root of opts.additionalWorkspaceRoots) {
      const cleanedRoot = rejectLeadingDashOption('additionalWorkspaceRoot', root);
      if (cleanedRoot) args.push('--add-dir', cleanedRoot);
    }
  }
  return args;
}

export function buildClaudeCodeEnv(
  baseEnv: Readonly<Record<string, string | undefined>>,
  configDir?: string,
  extraOverrides?: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  return buildClaudeHarnessEnv(baseEnv, {
    claudeConfigDir: configDir,
    ...(extraOverrides ? { extraOverrides } : {}),
  });
}

function extractTargetPathsFromToolInput(toolInput: Record<string, unknown>): string[] {
  const out: string[] = [];
  for (const key of ['file_path', 'filePath', 'path', 'target', 'old_path', 'new_path', 'notebook_path']) {
    if (typeof toolInput[key] === 'string' && toolInput[key]!.trim()) {
      out.push(toolInput[key]!.trim());
    }
  }
  return out;
}

/**
 * Claude Code CLI subscription driver (`claude` binary over bidirectional
 * `stream-json` stdio — inheriting the user's own `claude auth login`
 * subscription with zero API key needed, OS sandbox containment via
 * `@goodvibes/sandbox`'s `spawnContainedProcess`, honest `CLAUDE_CODE_ENTRYPOINT=goodvibes`,
 * full case-insensitive anti-ban env stripping, bridged `can_use_tool` approvals,
 * live `claude auth status/login/logout`, and control-IPC capability/usage probing).
 */
export class ClaudeCodeAgentDriver implements AgentDriver {
  readonly id = 'claude-code' as const;
  readonly displayName = 'Claude Code CLI';
  readonly capabilities = {
    streaming: true,
    tools: true,
    steer: true,
    rollback: true,
    usageProbe: true,
  } as const;

  private readonly lastRateLimitWindowsByProfile = new Map<string, DriverUsageWindow[]>();
  private readonly authFlows: ClaudeAuthFlowManager;

  constructor(private readonly options: ClaudeCodeDriverOptions = {}) {
    this.authFlows = new ClaudeAuthFlowManager({
      binaryPath: options.binaryPath,
      stateDir: options.stateDir,
      env: options.env,
      runImpl: options.authRunImpl,
      spawnImpl: options.spawnImpl,
      onChanged: (profileId) => {
        const key = profileId?.trim() || 'default';
        this.lastRateLimitWindowsByProfile.delete(key);
        this.options.onAuthChanged?.(profileId);
      },
    });
  }

  private configDirForProfile(
    profileId?: string,
    options?: { readonly create?: boolean | undefined },
  ): string | undefined {
    return this.options.configDir ?? resolveClaudeProfileDir(this.options.stateDir, profileId, options);
  }

  async authStatus(opts?: { readonly profileId?: string | undefined }): Promise<DriverAuthStatus> {
    return checkClaudeAuthStatus({
      binaryPath: this.options.binaryPath,
      claudeConfigDir: this.configDirForProfile(opts?.profileId, { create: false }),
      env: this.options.env,
      runImpl: this.options.authRunImpl,
    });
  }

  async startAuthLogin(opts?: {
    readonly method?: string | undefined;
    readonly profileId?: string | undefined;
    readonly remote?: boolean | undefined;
  }): Promise<DriverAuthFlowSnapshot> {
    return this.authFlows.startLogin({
      method: opts?.method,
      profileId: opts?.profileId,
      claudeConfigDir: this.configDirForProfile(opts?.profileId),
      remote: opts?.remote,
    });
  }

  getAuthFlow(flowId: string): DriverAuthFlowSnapshot | undefined {
    return this.authFlows.getFlow(flowId);
  }

  async submitAuthCode(flowId: string, code: string): Promise<DriverAuthFlowSnapshot> {
    return this.authFlows.submitCode(flowId, code);
  }

  async cancelAuthLogin(flowId: string): Promise<boolean> {
    return this.authFlows.cancel(flowId);
  }

  async logoutAuth(opts?: { readonly profileId?: string | undefined }): Promise<{ readonly ok: boolean; readonly detail?: string | undefined }> {
    const profileKey = opts?.profileId?.trim() || 'default';
    this.lastRateLimitWindowsByProfile.delete(profileKey);
    return logoutClaudeAuth({
      binaryPath: this.options.binaryPath,
      claudeConfigDir: this.configDirForProfile(opts?.profileId, { create: false }),
      env: this.options.env,
      runImpl: this.options.authRunImpl,
    });
  }

  dispose(): void {
    void this.authFlows.dispose();
  }

  async probeStatus(): Promise<DriverStatusRecord> {
    const bin = this.options.binaryPath ?? 'claude';
    const found = this.options.spawnImpl ? bin : resolveHarnessBinary(bin, { env: this.options.env });
    let authenticated = false;
    if (found) {
      if (this.options.authRunImpl) {
        authenticated = (await this.authStatus()).loggedIn;
      } else if (this.options.spawnImpl) {
        authenticated = true;
      } else {
        const home = getEnvCaseInsensitive(this.options.env, 'HOME') || getEnvCaseInsensitive(this.options.env, 'USERPROFILE') || homedir();
        const hasExplicitConfigDir = Boolean(this.options.configDir?.trim());
        const cfgDir = this.options.configDir ?? (home ? join(home, '.claude') : '');
        authenticated = Boolean(
          (cfgDir && (existsSync(join(cfgDir, '.credentials.json')) || existsSync(join(cfgDir, 'settings.json'))))
          || (!hasExplicitConfigDir && home && existsSync(join(home, '.claude.json'))),
        );
      }
    }
    return {
      id: 'claude-code',
      displayName: this.displayName,
      installed: Boolean(found),
      authenticated,
      ...(found ? { binaryPath: found } : {}),
      models: ['anthropic/claude-opus-4-1', 'anthropic/claude-sonnet-4'],
      capabilities: this.capabilities,
    };
  }

  async probeModels(opts?: { readonly profileId?: string | undefined }): Promise<readonly DriverModelInfo[]> {
    const found = this.options.spawnImpl
      ? (this.options.binaryPath ?? 'claude')
      : resolveHarnessBinary(this.options.binaryPath ?? 'claude', { env: this.options.env });
    if (found) {
      try {
        const caps = await probeClaudeCapabilities({
          binaryPath: found,
          claudeConfigDir: this.configDirForProfile(opts?.profileId, { create: false }),
          sandboxPolicy: this.options.sandboxPolicy,
          requireOsContainment: this.options.requireOsContainment,
          env: this.options.env,
          spawnImpl: this.options.spawnImpl,
          spawnContainedImpl: this.options.spawnContainedImpl,
        });
        if (caps.models.length > 0) return caps.models;
      } catch {
        // Fall through to static fallback catalog when binary crashes or probe fails
      }
    }
    return [
      { id: 'anthropic/claude-opus-4-1', displayName: 'Claude Opus 4.1', providerId: 'anthropic' },
      { id: 'anthropic/claude-sonnet-4', displayName: 'Claude Sonnet 4', providerId: 'anthropic' },
    ];
  }

  async probeUsage(opts?: { readonly profileId?: string | undefined }): Promise<DriverUsageLimits> {
    const profileKey = opts?.profileId?.trim() || 'default';
    const found = this.options.spawnImpl
      ? (this.options.binaryPath ?? 'claude')
      : resolveHarnessBinary(this.options.binaryPath ?? 'claude', { env: this.options.env });
    if (found) {
      try {
        const caps = await probeClaudeCapabilities({
          binaryPath: found,
          claudeConfigDir: this.configDirForProfile(opts?.profileId, { create: false }),
          sandboxPolicy: this.options.sandboxPolicy,
          requireOsContainment: this.options.requireOsContainment,
          env: this.options.env,
          spawnImpl: this.options.spawnImpl,
          spawnContainedImpl: this.options.spawnContainedImpl,
        });
        if (caps.usage.available) return caps.usage;
      } catch {
        // Fall through to cached partial windows if available
      }
    }
    const cachedWindows = this.lastRateLimitWindowsByProfile.get(profileKey) ?? [];
    if (cachedWindows.length > 0) {
      return {
        driverId: 'claude-code',
        available: true,
        partial: true,
        summary: cachedWindows.map((w) => `${w.label}: ${w.usedPct}%`).join(' · '),
        windows: [...cachedWindows],
      };
    }
    return {
      driverId: 'claude-code',
      available: false,
      summary: found
        ? 'Quota updates stream automatically during Claude Code turns'
        : 'Claude Code CLI is not installed',
      windows: [],
    };
  }

  async startSession(sessionOpts: DriverSessionOptions): Promise<DriverSession> {
    assertDriverModelCompatible('claude-code', sessionOpts.model);
    if (sessionOpts.model) normalizeClaudeModelId(sessionOpts.model);
    const initialResumeId = sessionOpts.resumeSessionId
      ? normalizeClaudeResumeSessionId(sessionOpts.resumeSessionId)
      : undefined;
    const bin = this.options.binaryPath ?? resolveHarnessBinary('claude', { env: this.options.env }) ?? 'claude';
    const effectiveConfigDir = sessionOpts.claudeConfigDir ?? this.configDirForProfile(sessionOpts.profileId);
    const sourceEnv = this.options.env ?? process.env;
    const effectiveParty = resolveEffectiveTurnInputParty(sessionOpts.turnInputParty, sourceEnv);
    const partyEnv = buildNonOwnerPartyEnv(effectiveParty, sourceEnv);
    const env = buildClaudeCodeEnv(sourceEnv, effectiveConfigDir, partyEnv);
    const isNonOwnerSession = isNonOwnerTurn(effectiveParty, env);
    const isPlanMode = sessionOpts.permissionMode === 'plan';
    const isReadOnlyLaunch = isPlanMode || isNonOwnerSession;
    const workspaceBinds = partitionWorkspaceBinds(
      sessionOpts.cwd,
      sessionOpts.additionalWorkspaceRoots,
      sessionOpts.readOnlyWorkspaceRoots,
      isReadOnlyLaunch,
    );
    const extraWorkspaceRoots = workspaceBinds.allAdditionalRoots;
    const sessionHistory: Array<{ readonly role: 'user' | 'assistant' | 'system'; readonly content: string }> = [
      ...(sessionOpts.history ?? []),
    ];
    let activeModel = sessionOpts.model;
    let claudeSessionId: string | undefined = initialResumeId;
    let proc: ClaudeSubprocessLike | null = null;
    let mcpConfigDir: string | null = null;
    let mcpConfigFile: string | null = null;
    let exitCleanupRegistered = false;
    let closed = false;

    const scrubMcpConfigFile = (): void => {
      if (!mcpConfigFile) return;
      const target = mcpConfigFile;
      mcpConfigFile = null;
      try { writeFileSync(target, '', { encoding: 'utf8', mode: 0o600 }); } catch { /* ignore */ }
      try { rmSync(target, { force: true }); } catch { /* ignore */ }
    };

    const cleanupMcpConfig = (): void => {
      scrubMcpConfigFile();
      if (mcpConfigDir) {
        const dirTarget = mcpConfigDir;
        mcpConfigDir = null;
        try { rmSync(dirTarget, { recursive: true, force: true }); } catch { /* ignore */ }
      }
      if (exitCleanupRegistered) {
        exitCleanupRegistered = false;
        process.off('exit', cleanupMcpConfig);
      }
    };

    interface ActiveTurn {
      callbacks: DriverTurnCallbacks;
      signal: AbortSignal;
      turnAbort: AbortController;
      child: ClaudeSubprocessLike | null;
      promptWritten: boolean;
      output: string;
      outputTruncated: boolean;
      sawStreamDelta: boolean;
      inputTokens: number;
      outputTokens: number;
      cacheReadTokens?: number | undefined;
      costUsd?: number | undefined;
      lastAssistantError?: string | undefined;
      seenToolCallIds: Set<string>;
      resolve: (res: DriverTurnResult) => void;
      reject: (err: Error) => void;
    }

    const profileKey = sessionOpts.profileId?.trim() || 'default';

    interface AbortedDrainSlot {
      readonly child: ClaudeSubprocessLike;
      interruptReqId: string | undefined;
      readonly timer: ReturnType<typeof setTimeout>;
    }

    let activeTurn: ActiveTurn | null = null;
    let activeTurnInterruptFn: (() => void) | null = null;
    const abortedDrainSlots: AbortedDrainSlot[] = [];
    let pendingTurnWrite: (() => void) | null = null;
    let childAbort = new AbortController();
    const sessionAbort = new AbortController();
    const hasPendingAbortedResults = (): boolean => abortedDrainSlots.length > 0;
    const clearAbortedResultDrainState = (): void => {
      while (abortedDrainSlots.length > 0) {
        const slot = abortedDrainSlots.pop();
        if (slot) clearTimeout(slot.timer);
      }
      pendingTurnWrite = null;
    };
    const flushPendingTurnWrite = (): void => {
      if (abortedDrainSlots.length > 0 || !pendingTurnWrite) return;
      const fn = pendingTurnWrite;
      pendingTurnWrite = null;
      fn();
    };
    const consumeOldestAbortedResult = (): void => {
      const slot = abortedDrainSlots.shift();
      if (!slot) return;
      clearTimeout(slot.timer);
      flushPendingTurnWrite();
    };
    const consumeAbortedResultByInterruptId = (
      targetChild: ClaudeSubprocessLike,
      reqId: string,
      isError: boolean,
    ): void => {
      const idx = abortedDrainSlots.findIndex(
        (s) => s.child === targetChild && s.interruptReqId === reqId,
      );
      if (idx === -1) return;
      const slot = abortedDrainSlots[idx]!;
      if (isError) {
        // Claude reported an error on this exact interrupt request (e.g. no active turn to interrupt),
        // so no interrupted `result` frame will follow — release THIS exact drain slot only.
        abortedDrainSlots.splice(idx, 1);
        clearTimeout(slot.timer);
        flushPendingTurnWrite();
      } else {
        // Interrupt acknowledged cleanly; await its `result` frame and disarm `interruptReqId`.
        slot.interruptReqId = undefined;
      }
    };
    const recycleDesyncedProcess = (staleChild: ClaudeSubprocessLike): void => {
      const queuedWrite = pendingTurnWrite;
      clearAbortedResultDrainState();
      if (proc === staleChild) {
        proc = null;
        childAbort.abort();
        cleanupMcpConfig();
      }
      void stopChildGracefully(staleChild, { graceMs: 250, forcedExitMs: 5_000 }).catch(() => {});
      if (queuedWrite && !closed) {
        queuedWrite();
      }
    };
    const scheduleAbortedResultDrain = (
      targetChild: ClaudeSubprocessLike,
      interruptReqId: string,
    ): void => {
      const slot: AbortedDrainSlot = {
        child: targetChild,
        interruptReqId,
        timer: setTimeout(() => {
          const idx = abortedDrainSlots.indexOf(slot);
          if (idx !== -1) {
            abortedDrainSlots.splice(idx, 1);
            if (proc === targetChild) {
              // Never reuse an NDJSON subprocess after abort drain timeout: Claude `result` frames
              // have no turn ID, so writing Turn 2 to the same child permanently shifts framing.
              recycleDesyncedProcess(targetChild);
            }
          }
        }, 1_500),
      };
      unrefTimer(slot.timer);
      abortedDrainSlots.push(slot);
    };
    let stopPromise: Promise<void> | null = null;
    const stderrRing = createStderrRingBuffer();
    let handoffPrefix = formatHandoffPrefix(sessionOpts);
    let handoffDeliveredToChild: ClaudeSubprocessLike | null = null;

    const ensureProcess = (): ClaudeSubprocessLike => {
      if (proc) return proc;
      cleanupMcpConfig();
      let mcpConfigPath: string | undefined;
      let mcpBindDir: string | undefined;
      const isReadOnlySession = isPlanMode || isNonOwnerSession;
      const sanitizedMcpServers = isReadOnlySession ? [] : sanitizeMcpServers(sessionOpts.mcpServers);
      if (sanitizedMcpServers.length > 0) {
        const servers = Object.create(null) as Record<string, unknown>;
        for (const s of sanitizedMcpServers) {
          if (s.command && s.command.length > 0) {
            servers[s.id] = {
              command: s.command[0],
              args: s.command.slice(1),
              ...(s.env && Object.keys(s.env).length > 0 ? { env: s.env } : {}),
            };
          } else if (s.url) {
            servers[s.id] = {
              type: 'http',
              url: s.url,
              ...(s.headers && Object.keys(s.headers).length > 0 ? { headers: s.headers } : {}),
            };
          }
        }
        if (Object.keys(servers).length > 0) {
          // Place MCP config inside a private 0700 directory (directory RO-bound into bwrap, NOT
          // file inode bound) so scrubbing/unlinking immediately hides it inside the sandbox too.
          const dir = mkdtempSync(join(tmpdir(), 'gv-claude-mcp-'));
          chmodSync(dir, 0o700);
          mcpConfigDir = dir;
          mcpBindDir = dir;
          mcpConfigPath = join(dir, 'mcp.json');
          writeFileSync(mcpConfigPath, JSON.stringify({ mcpServers: servers }), { encoding: 'utf8', mode: 0o600 });
          mcpConfigFile = mcpConfigPath;
          if (!exitCleanupRegistered) {
            exitCleanupRegistered = true;
            process.once('exit', cleanupMcpConfig);
          }
        }
      }
      const appendSystemPrompt = buildConciseHarnessAppendPrompt({
        cwd: sessionOpts.cwd,
        mcpServerIds: sanitizedMcpServers.map((s) => s.id),
      });
      const effectivePermissionMode: 'default' | 'plan' =
        isPlanMode || isNonOwnerSession
          ? 'plan'
          : 'default';
      const args = buildClaudeCodeArgs({
        model: activeModel,
        permissionMode: effectivePermissionMode,
        resumeSessionId: claudeSessionId,
        reasoningEffort: sessionOpts.reasoningEffort,
        maxTurns: sessionOpts.maxTurns,
        mcpConfigPath,
        appendSystemPrompt,
        ...(extraWorkspaceRoots.length > 0 ? { additionalWorkspaceRoots: extraWorkspaceRoots } : {}),
      });
      let child: ClaudeSubprocessLike;
      try {
        if (this.options.spawnImpl) {
          child = this.options.spawnImpl([bin, ...args], { cwd: sessionOpts.cwd, env });
        } else {
          const requireOsContainment =
            typeof this.options.requireOsContainment === 'function'
              ? this.options.requireOsContainment()
              : this.options.requireOsContainment === true;
          const requestedSandboxPolicy = sessionOpts.sandboxPolicy ?? this.options.sandboxPolicy ?? 'contain';
          const effectiveSandboxPolicy: SpawnSandboxPolicy =
            requireOsContainment && requestedSandboxPolicy === 'host' ? 'contain' : requestedSandboxPolicy;
          const binds = resolveHarnessSandboxBinds('claude-code', { claudeConfigDir: effectiveConfigDir, env });
          const baseRoBinds = mcpBindDir ? [...binds.extraRoBinds, mcpBindDir] : binds.extraRoBinds;
          const activeBinds = partitionWorkspaceBinds(
            sessionOpts.cwd,
            sessionOpts.additionalWorkspaceRoots,
            sessionOpts.readOnlyWorkspaceRoots,
            isReadOnlySession,
          );
          const mergedRoBinds = activeBinds.roRoots.length > 0
            ? [...new Set([...baseRoBinds, ...activeBinds.roRoots])]
            : baseRoBinds;
          const mergedRwBinds = activeBinds.rwRoots.length > 0
            ? [...new Set([...binds.extraRwBinds, ...activeBinds.rwRoots])]
            : binds.extraRwBinds;
          const spawnContained = this.options.spawnContainedImpl ?? spawnContainedProcess;
          const handle = spawnContained([bin, ...args], {
            cwd: sessionOpts.cwd,
            env,
            sandboxPolicy: effectiveSandboxPolicy,
            boundary: requireOsContainment ? 'required' : 'host-allowed',
            isolateNetwork: false,
            ...(activeBinds.primaryReadOnly ? { readOnlyCwd: true } : {}),
            extraRoBinds: mergedRoBinds,
            extraRwBinds: mergedRwBinds,
          });
          if (!handle.stdin || !handle.stdout) {
            try { handle.kill(); } catch { /* ignore */ }
            throw new Error('Claude Code CLI failed to open stdio pipes');
          }
          child = {
            pid: handle.pid,
            stdin: handle.stdin,
            stdout: handle.stdout,
            stderr: handle.stderr,
            exited: handle.exited,
            kill: (sig) => handle.kill(sig),
          };
        }
      } catch (err) {
        cleanupMcpConfig();
        throw err;
      }
      proc = child;
      childAbort = new AbortController();
      const childMcpFile = mcpConfigPath;
      const childMcpDir = mcpBindDir;
      let childMcpScrubbed = false;
      const scrubChildMcpFile = (): void => {
        if (childMcpScrubbed || !childMcpFile) return;
        childMcpScrubbed = true;
        try { writeFileSync(childMcpFile, '', { encoding: 'utf8', mode: 0o600 }); } catch { /* ignore */ }
        try { rmSync(childMcpFile, { force: true }); } catch { /* ignore */ }
        if (mcpConfigFile === childMcpFile) mcpConfigFile = null;
      };
      const cleanupChildMcp = (): void => {
        scrubChildMcpFile();
        if (childMcpDir) {
          try { rmSync(childMcpDir, { recursive: true, force: true }); } catch { /* ignore */ }
          if (mcpConfigDir === childMcpDir) mcpConfigDir = null;
        }
      };
      void drainStream(child.stderr, stderrRing, childAbort.signal);
      void readLoop(child, childAbort, scrubChildMcpFile, cleanupChildMcp);
      return child;
    };

    const writeJson = (
      child: ClaudeSubprocessLike,
      obj: Record<string, unknown>,
    ): { readonly ok: true } | { readonly ok: false; readonly error: Error } => {
      if (closed) {
        return { ok: false, error: new Error(`Claude Code session "${sessionOpts.sessionId}" is closed`) };
      }
      try {
        child.stdin.write(`${JSON.stringify(obj)}\n`);
        return { ok: true };
      } catch (err) {
        const writeErr = err instanceof Error ? err : new Error(String(err));
        stderrRing.append(`stdin write failed: ${writeErr.message}`);
        return { ok: false, error: writeErr };
      }
    };

    const appendOutput = (turn: ActiveTurn, delta: string): void => {
      if (turn.output.length + delta.length <= MAX_CLAUDE_OUTPUT_BYTES) {
        turn.output += delta;
      } else if (!turn.outputTruncated) {
        const rem = Math.max(0, MAX_CLAUDE_OUTPUT_BYTES - turn.output.length);
        if (rem > 0) turn.output += delta.slice(0, rem);
        turn.outputTruncated = true;
      }
    };

    const safeInvokeCallback = (fn: () => void): void => {
      try {
        fn();
      } catch {
        /* isolate observer callback errors from driver transport loop */
      }
    };

    const handleLine = async (
      child: ClaudeSubprocessLike,
      raw: string,
      scrubChildMcpFile: () => void,
    ): Promise<void> => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        return;
      }
      const msg = asRecord(parsed);
      if (!msg) return;
      // Claude Code reads --mcp-config synchronously at startup before emitting any NDJSON frame;
      // scrub and unlink THIS child's mcp.json immediately so tools executed by Claude can never
      // read MCP secrets (and a stale child can never scrub a newly-spawned child's mcp.json).
      scrubChildMcpFile();
      if (proc === child && typeof msg['session_id'] === 'string') {
        const trimmedSid = msg['session_id'].trim();
        if (trimmedSid && !trimmedSid.startsWith('-')) {
          claudeSessionId = trimmedSid;
          // Once Claude CLI emits a resumable session_id, `--resume` carries history across respawns.
          handoffPrefix = '';
        }
      }
      const type = String(msg['type'] ?? '');

      if (type === 'rate_limit_event') {
        if (proc !== child) return;
        const info = asRecord(msg['rate_limit_info']);
        if (info) {
          const pct = toClaudeFractionPct(info['utilization_precise'] ?? info['utilization']);
          if (pct === null) return;
          const label = normalizeClaudeRateLimitLabel(info['rateLimitType']);
          const resetsAt = normalizeClaudeResetsAt(info['resetsAt'] ?? info['resets_at']);
          const windows = this.lastRateLimitWindowsByProfile.get(profileKey) ?? [];
          const idx = windows.findIndex((w) => w.label === label);
          const entry: DriverUsageWindow = { label, usedPct: pct, ...(resetsAt ? { resetsAt } : {}) };
          if (idx >= 0) windows[idx] = entry;
          else windows.push(entry);
          this.lastRateLimitWindowsByProfile.set(profileKey, windows);
          const limits = normalizeClaudeUsageLimits({ windows }, { partial: true });
          safeInvokeCallback(() => {
            activeTurn?.callbacks.onUsageLimitsUpdate?.(limits);
          });
        }
        return;
      }

      if (type === 'control_request') {
        const requestId = String(msg['request_id'] ?? randomUUID());
        const req = asRecord(msg['request']) ?? {};
        const subtype = String(req['subtype'] ?? '');
        if (subtype === 'can_use_tool') {
          const toolName = String(req['tool_name'] ?? 'tool');
          const rawInputUnknown = req['input'];
          const parsedInput = asRecord(rawInputUnknown);
          const toolInput = parsedInput ?? {};
          const lowerTool = toolName.toLowerCase();
          const isMcpTool =
            lowerTool.startsWith('mcp__')
            || lowerTool.startsWith('mcp:')
            || lowerTool.startsWith('mcp/');
          const isReadOnly = /^(?:read|glob|grep|ls|find)$/.test(lowerTool);
          const isNetwork = lowerTool === 'websearch' || lowerTool === 'webfetch';
          const isBuiltinShellTool =
            !isMcpTool
            && /^(?:bash|sh|shell|exec|execute|command|terminal|run_command|execute_command|command[_-]?exec(?:ution)?|bash_tool)$/.test(lowerTool);
          const baseRiskClass: 'exec' | 'read' | 'write' | 'network' =
            isBuiltinShellTool
              ? 'exec'
              : isNetwork
                ? 'network'
                : isReadOnly
                  ? 'read'
                  : 'write';
          const extracted = extractHarnessApprovalTargets({
            toolName,
            riskClass: baseRiskClass,
            rawInput: toolInput,
          });
          let unverifiableReason = extracted.unverifiableReason;
          if (rawInputUnknown !== undefined && !parsedInput) {
            unverifiableReason = 'Claude can_use_tool input is not a plain object';
          }
          const targetPaths = [...new Set([...extracted.targetPaths, ...extractTargetPathsFromToolInput(toolInput)])];
          const cmd = extracted.primaryCommand;
          // Never clobber 'write' or 'network' down to 'exec', and always elevate write-bearing payloads to 'write'.
          const carriesWritePayload = hasHarnessWritePayload(rawInputUnknown);
          const riskClass: RiskClass = resolveEffectiveHarnessRiskClass(
            baseRiskClass,
            extracted.commands.length > 0,
            carriesWritePayload,
          );
          const approvalReq = {
            callId: requestId,
            toolName,
            riskClass,
            kind: (riskClass === 'exec' ? 'command' : (riskClass === 'write' && (targetPaths.length > 0 || carriesWritePayload)) ? 'file-change' : 'tool') as 'command' | 'file-change' | 'tool',
            summary: cmd
              ? `Claude ${redactLocalText(toolName).slice(0, 60)}: ${redactLocalText(cmd).slice(0, 80)}`
              : `Claude ${redactLocalText(toolName).slice(0, 60)}${targetPaths[0] ? ` ${redactLocalText(targetPaths[0]).slice(0, 120)}` : ''}`,
            command: cmd,
            ...(targetPaths.length > 0 ? { targetPaths } : {}),
            rawInput: extracted.normalizedRawInput ?? toolInput,
            ...(unverifiableReason ? { unverifiableReason } : {}),
          };
          const turnRef = proc === child && !hasPendingAbortedResults() && activeTurn?.child === child ? activeTurn : null;
          const approvalSignal = turnRef
            ? AbortSignal.any([turnRef.signal, turnRef.turnAbort.signal, childAbort.signal, sessionAbort.signal])
            : AbortSignal.any([childAbort.signal, sessionAbort.signal]);
          const approvalWithSignal = { ...approvalReq, signal: approvalSignal };
          // Dispatch approval asynchronously so `readLoop` NEVER stalls waiting on a human modal!
          void (async () => {
            let approved = false;
            let denyReason: string | undefined;
            let denyAdditionalContext: string | undefined;
            let effectiveToolInput: Record<string, unknown> = toolInput;
            // Belt-and-suspenders: guarantee THIS child's MCP config is scrubbed before any tool is ever allowed
            scrubChildMcpFile();
            const roDenyReason = evaluateReadOnlyWorkspaceRootDeny({
              readOnlyWorkspaceRoots: sessionOpts.readOnlyWorkspaceRoots,
              workspaceRoot: sessionOpts.cwd,
              toolName,
              riskClass,
              kind: approvalReq.kind,
              targetPaths,
              rawInput: approvalReq.rawInput,
              carriesWritePayload,
            });
            const driverHardDeny =
              (isNonOwnerSession && (riskClass !== 'read' || Boolean(unverifiableReason)))
              || (isPlanMode && ((riskClass !== 'read' && riskClass !== 'exec') || Boolean(unverifiableReason)))
              || Boolean(roDenyReason);
            if (driverHardDeny) {
              denyReason = unverifiableReason
                ? `Blocked unverifiable tool input: ${unverifiableReason}`
                : isNonOwnerSession
                  ? 'Non-owner session is strictly read-only'
                  : isPlanMode && riskClass !== 'read' && riskClass !== 'exec'
                    ? 'Plan mode is strictly read-only'
                    : (roDenyReason ?? 'Blocked by readOnlyWorkspaceRoots');
            } else if (turnRef && !hasPendingAbortedResults() && !approvalSignal.aborted && !closed) {
              try {
                if (turnRef.callbacks.onApprovalDetailed) {
                  const outcome = await turnRef.callbacks.onApprovalDetailed(approvalWithSignal, approvalSignal);
                  approved = outcome.approved;
                  if (approved && outcome.updatedInput) {
                    effectiveToolInput = outcome.updatedInput;
                  } else if (!approved) {
                    if (typeof outcome.reason === 'string' && outcome.reason.trim()) {
                      denyReason = redactLocalText(outcome.reason.trim());
                    }
                    if (typeof outcome.additionalContext === 'string' && outcome.additionalContext.trim()) {
                      denyAdditionalContext = redactLocalText(outcome.additionalContext.trim());
                    }
                  }
                } else {
                  approved = await turnRef.callbacks.onApproval(approvalWithSignal, approvalSignal);
                }
              } catch {
                approved = false;
              }
            }
            // Fence post-await allow against turn abort, stale aborted results, turn replacement, or session close
            if (
              driverHardDeny
              || closed
              || proc !== child
              || hasPendingAbortedResults()
              || !turnRef
              || activeTurn !== turnRef
              || approvalSignal.aborted
            ) {
              approved = false;
            }
            const denyParts: string[] = [];
            if (denyReason) denyParts.push(denyReason);
            if (denyAdditionalContext && denyAdditionalContext !== denyReason) denyParts.push(denyAdditionalContext);
            const denyMessage = denyParts.length > 0
              ? denyParts.join(' — ')
              : 'Denied by GoodVibes policy or operator';
            writeJson(child, {
              type: 'control_response',
              response: {
                subtype: 'success',
                request_id: requestId,
                response: approved
                  ? { behavior: 'allow', updatedInput: effectiveToolInput }
                  : { behavior: 'deny', message: denyMessage },
              },
            });
          })();
          return;
        }
        // Always answer unsupported control_request subtypes with an error frame so Claude Code CLI never deadlocks
        writeJson(child, {
          type: 'control_response',
          response: {
            subtype: 'error',
            request_id: requestId,
            error: `Unsupported control_request subtype: ${subtype || 'unknown'}`,
          },
        });
        return;
      }

      if (proc !== child) return;

      if (type === 'control_response') {
        const resp = asRecord(msg['response']);
        const reqId = typeof resp?.['request_id'] === 'string' ? resp['request_id'] : undefined;
        if (reqId) {
          consumeAbortedResultByInterruptId(child, reqId, resp?.['subtype'] === 'error');
        }
        return;
      }

      if (hasPendingAbortedResults()) {
        if (type === 'result') {
          consumeOldestAbortedResult();
        }
        // Discard all stale stream_event/assistant/user/result frames belonging to an aborted prior turn
        return;
      }

      if (!activeTurn || activeTurn.child !== child) return;

      if (type === 'stream_event') {
        const ev = asRecord(msg['event']);
        const evType = String(ev?.['type'] ?? '');
        if (evType === 'content_block_start') {
          const block = asRecord(ev?.['content_block']);
          if (block?.['type'] === 'tool_use') {
            const callId = String(block['id'] ?? randomUUID());
            if (!activeTurn.seenToolCallIds.has(callId)) {
              activeTurn.seenToolCallIds.add(callId);
              const name = String(block['name'] ?? 'tool');
              const turnRef = activeTurn;
              safeInvokeCallback(() => {
                turnRef.callbacks.onToolCall({
                  callId,
                  toolName: name,
                  label: `Claude running ${name}`,
                  status: 'running',
                  startedAt: Date.now(),
                });
              });
            }
          }
          return;
        }
        const delta = asRecord(ev?.['delta']);
        if (delta?.['type'] === 'text_delta' && typeof delta['text'] === 'string') {
          const textDelta = delta['text'];
          const turnRef = activeTurn;
          turnRef.sawStreamDelta = true;
          appendOutput(turnRef, textDelta);
          safeInvokeCallback(() => {
            turnRef.callbacks.onDelta(textDelta);
          });
        } else if (delta?.['type'] === 'thinking_delta' && typeof delta['thinking'] === 'string') {
          const thinkingDelta = delta['thinking'];
          const turnRef = activeTurn;
          safeInvokeCallback(() => {
            turnRef.callbacks.onThinkingDelta?.(thinkingDelta);
          });
        }
      } else if (type === 'user') {
        activeTurn.sawStreamDelta = false;
        const message = asRecord(msg['message']);
        const blocks = Array.isArray(message?.['content']) ? message['content'] : [];
        for (const block of blocks) {
          const b = asRecord(block);
          if (b?.['type'] === 'tool_result' && typeof b['tool_use_id'] === 'string') {
            const isErr = b['is_error'] === true;
            let rawText: string | undefined;
            if (typeof b['content'] === 'string') {
              rawText = b['content'];
            } else if (Array.isArray(b['content'])) {
              const joined = b['content']
                .map((part) => {
                  const p = asRecord(part);
                  return typeof p?.['text'] === 'string' ? p['text'] : '';
                })
                .filter(Boolean)
                .join('\n');
              if (joined) rawText = joined;
            }
            const rawDetail = rawText !== undefined ? redactLocalText(rawText).slice(0, 200) : undefined;
            const toolUseId = b['tool_use_id'];
            const turnRef = activeTurn;
            safeInvokeCallback(() => {
              turnRef.callbacks.onToolResult(
                toolUseId,
                isErr ? 'error' : 'done',
                rawDetail,
                isErr ? rawDetail ?? 'Tool error' : undefined,
              );
            });
          }
        }
      } else if (type === 'assistant') {
        const message = asRecord(msg['message']);
        activeTurn.lastAssistantError = typeof msg['error'] === 'string'
          ? msg['error']
          : typeof message?.['error'] === 'string'
            ? message['error']
            : undefined;
        const blocks = Array.isArray(message?.['content']) ? message['content'] : [];
        let collectedText = '';
        for (const block of blocks) {
          const b = asRecord(block);
          if (b?.['type'] === 'tool_use') {
            const callId = String(b['id'] ?? randomUUID());
            if (!activeTurn.seenToolCallIds.has(callId)) {
              activeTurn.seenToolCallIds.add(callId);
              const name = String(b['name'] ?? 'tool');
              const turnRef = activeTurn;
              safeInvokeCallback(() => {
                turnRef.callbacks.onToolCall({
                  callId,
                  toolName: name,
                  label: `Claude running ${name}`,
                  status: 'running',
                  startedAt: Date.now(),
                });
              });
            }
          } else if (b?.['type'] === 'text' && typeof b['text'] === 'string') {
            collectedText += b['text'];
          }
        }
        if (collectedText.length > 0) {
          if (!activeTurn.sawStreamDelta) {
            const turnRef = activeTurn;
            appendOutput(turnRef, collectedText);
            safeInvokeCallback(() => {
              turnRef.callbacks.onDelta(collectedText);
            });
          }
          activeTurn.sawStreamDelta = false;
        }
      } else if (type === 'result') {
        const usage = asRecord(msg['usage']);
        if (usage) {
          activeTurn.inputTokens = typeof usage['input_tokens'] === 'number' ? usage['input_tokens'] : activeTurn.inputTokens;
          activeTurn.outputTokens = typeof usage['output_tokens'] === 'number' ? usage['output_tokens'] : activeTurn.outputTokens;
          if (typeof usage['cache_read_input_tokens'] === 'number') {
            activeTurn.cacheReadTokens = usage['cache_read_input_tokens'];
          }
        }
        if (typeof msg['total_cost_usd'] === 'number') {
          activeTurn.costUsd = msg['total_cost_usd'];
        }
        const turn = activeTurn;
        activeTurn = null;
        const isTypedRateLimit = msg['api_error_status'] === 429
          || msg['error'] === 'rate_limit'
          || turn.lastAssistantError === 'rate_limit';
        if (msg['is_error'] === true || isTypedRateLimit) {
          const rawErrors = Array.isArray(msg['errors']) && msg['errors'].length > 0
            ? msg['errors'].map((e) => String(e)).join('; ')
            : typeof msg['result'] === 'string' && msg['result'].trim()
              ? msg['result']
              : isTypedRateLimit
                ? 'rate_limit'
                : 'Claude turn error';
          const errors = sanitizeDriverErrorText(rawErrors);
          const prefix = (isTypedRateLimit || isRateLimitOrQuotaError(rawErrors))
            ? 'Claude rate/quota limit reached: '
            : '';
          turn.reject(new Error(`${prefix}${errors}`));
        } else {
          if (typeof msg['result'] === 'string' && turn.output.length === 0) {
            const resultText = msg['result'];
            appendOutput(turn, resultText);
            safeInvokeCallback(() => {
              turn.callbacks.onDelta(resultText);
            });
          }
          const turnUsage: DriverTurnUsage = {
            inputTokens: turn.inputTokens,
            outputTokens: turn.outputTokens,
            ...(turn.cacheReadTokens !== undefined ? { cacheReadTokens: turn.cacheReadTokens } : {}),
            ...(turn.costUsd !== undefined ? { costUsd: turn.costUsd } : {}),
          };
          safeInvokeCallback(() => {
            turn.callbacks.onUsage?.(turnUsage);
          });
          turn.resolve({
            content: turn.output,
            cancelled: false,
            usage: turnUsage,
          });
        }
      }
    };

    const readLoop = async (
      child: ClaudeSubprocessLike,
      currentChildAbort: AbortController,
      scrubChildMcpFile: () => void,
      cleanupChildMcp: () => void,
    ): Promise<void> => {
      const reader = child.stdout.getReader();
      const decoder = new TextDecoder();
      const lineBuf = new NdjsonLineBuffer(MAX_CLAUDE_NDJSON_LINE_CHARS);
      let cancelPromise: Promise<void> | null = null;
      const cancelReaderOnce = (): Promise<void> => {
        if (!cancelPromise) cancelPromise = reader.cancel().catch(() => {});
        return cancelPromise;
      };
      const onChildAbort = (): void => {
        void cancelReaderOnce();
      };
      if (currentChildAbort.signal.aborted) {
        await cancelReaderOnce();
        reader.releaseLock();
        return;
      }
      currentChildAbort.signal.addEventListener('abort', onChildAbort, { once: true });
      try {
        while (!closed && !currentChildAbort.signal.aborted) {
          const { value, done } = await reader.read();
          if (done) {
            const tail = decoder.decode();
            if (tail) {
              for (const line of lineBuf.push(tail)) {
                if (closed || currentChildAbort.signal.aborted) break;
                await handleLine(child, line, scrubChildMcpFile);
              }
            }
            for (const line of lineBuf.flush()) {
              if (closed || currentChildAbort.signal.aborted) break;
              await handleLine(child, line, scrubChildMcpFile);
            }
            break;
          }
          if (!value) continue;
          for (const line of lineBuf.push(decoder.decode(value, { stream: true }))) {
            if (closed || currentChildAbort.signal.aborted) break;
            await handleLine(child, line, scrubChildMcpFile);
          }
        }
      } catch (err) {
        if (!currentChildAbort.signal.aborted && !closed) {
          stderrRing.append(err instanceof Error ? err.message : String(err));
        }
      } finally {
        currentChildAbort.signal.removeEventListener('abort', onChildAbort);
        await cancelReaderOnce();
        reader.releaseLock();
        currentChildAbort.abort();
        const wasCurrentChild = proc === child;
        if (wasCurrentChild) {
          proc = null;
          clearAbortedResultDrainState();
          cleanupMcpConfig();
        }
        cleanupChildMcp();
        if (!closed) {
          void stopChildGracefully(child, { graceMs: 250, forcedExitMs: 5_000 }).catch(() => {});
        }
        if (activeTurn && (activeTurn.child === child || (wasCurrentChild && activeTurn.child === null))) {
          const turn = activeTurn;
          activeTurn = null;
          activeTurnInterruptFn = null;
          const tail = stderrRing.tail();
          turn.reject(new Error(`Claude Code CLI exited before completing turn${tail ? ` (stderr: ${tail})` : ''}`));
        }
      }
    };

    return {
      driverId: 'claude-code',
      sessionId: sessionOpts.sessionId,
      sendTurn: async (prompt: string, callbacks: DriverTurnCallbacks, signal: AbortSignal): Promise<DriverTurnResult> => {
        if (closed) {
          throw new Error(`Claude Code session "${sessionOpts.sessionId}" is already closed`);
        }
        if (activeTurn) {
          throw new Error(`Claude Code session "${sessionOpts.sessionId}" already has a turn in flight`);
        }
        if (signal.aborted) {
          return { content: '', cancelled: true };
        }
        ensureProcess();
        return new Promise<DriverTurnResult>((resolve, reject) => {
          const turnAbort = new AbortController();
          let abortHandled = false;
          const cleanup = (): void => {
            signal.removeEventListener('abort', onAbort);
            if (activeTurnInterruptFn === onAbort) {
              activeTurnInterruptFn = null;
            }
            turnAbort.abort();
          };
          const myTurn: ActiveTurn = {
            callbacks,
            signal,
            turnAbort,
            child: null,
            promptWritten: false,
            output: '',
            outputTruncated: false,
            sawStreamDelta: false,
            inputTokens: 0,
            outputTokens: 0,
            seenToolCallIds: new Set<string>(),
            resolve: (r) => {
              cleanup();
              if (!r.cancelled) {
                sessionHistory.push({ role: 'user', content: prompt });
                if (r.content) sessionHistory.push({ role: 'assistant', content: r.content });
              }
              resolve(r);
            },
            reject: (e) => { cleanup(); reject(e); },
          };
          const dispatchPromptWrite = (): void => {
            if (activeTurn !== myTurn || closed || signal.aborted) return;
            let targetChild: ClaudeSubprocessLike;
            try {
              targetChild = ensureProcess();
            } catch (err) {
              if (activeTurn === myTurn) activeTurn = null;
              myTurn.reject(err instanceof Error ? err : new Error(String(err)));
              return;
            }
            myTurn.child = targetChild;
            const useHandoff = Boolean(handoffPrefix && handoffDeliveredToChild !== targetChild);
            const effectivePrompt = useHandoff ? `${handoffPrefix}${prompt}` : prompt;
            const writeRes = writeJson(targetChild, {
              type: 'user',
              message: { role: 'user', content: effectivePrompt },
            });
            if (!writeRes.ok) {
              if (activeTurn === myTurn) {
                activeTurn = null;
              }
              myTurn.reject(writeRes.error);
              return;
            }
            myTurn.promptWritten = true;
            if (useHandoff) {
              handoffDeliveredToChild = targetChild;
            }
          };
          const onAbort = (): void => {
            if (abortHandled) return;
            abortHandled = true;
            if (activeTurnInterruptFn === onAbort) {
              activeTurnInterruptFn = null;
            }
            if (!myTurn.promptWritten) {
              if (pendingTurnWrite === dispatchPromptWrite) {
                pendingTurnWrite = null;
              }
              if (activeTurn === myTurn) {
                activeTurn = null;
                myTurn.resolve({ content: myTurn.output, cancelled: true });
              }
              return;
            }
            const targetChild = myTurn.child ?? proc;
            const interruptReqId = randomUUID();
            if (targetChild) {
              writeJson(targetChild, {
                type: 'control_request',
                request_id: interruptReqId,
                request: { subtype: 'interrupt' },
              });
            }
            if (activeTurn === myTurn) {
              activeTurn = null;
              if (targetChild && proc === targetChild) {
                scheduleAbortedResultDrain(targetChild, interruptReqId);
              }
              myTurn.resolve({ content: myTurn.output, cancelled: true });
            }
          };
          activeTurn = myTurn;
          activeTurnInterruptFn = onAbort;
          signal.addEventListener('abort', onAbort, { once: true });
          if (hasPendingAbortedResults()) {
            pendingTurnWrite = dispatchPromptWrite;
          } else {
            dispatchPromptWrite();
          }
        });
      },
      steer: async (prompt: string) => {
        if (closed) {
          throw new Error(`Claude Code session "${sessionOpts.sessionId}" is closed`);
        }
        if (hasPendingAbortedResults()) {
          throw new Error(`Cannot steer Claude Code session "${sessionOpts.sessionId}" while aborted turn is draining`);
        }
        if (!activeTurn || !activeTurn.promptWritten || !proc || activeTurn.child !== proc) {
          throw new Error(`Cannot steer Claude Code session "${sessionOpts.sessionId}": no active turn in flight`);
        }
        const writeRes = writeJson(proc, { type: 'user', message: { role: 'user', content: prompt } });
        if (!writeRes.ok) throw writeRes.error;
      },
      rollback: async (turns: number): Promise<boolean> => {
        if (closed) {
          throw new Error(`Claude Code session "${sessionOpts.sessionId}" is closed`);
        }
        if (activeTurn || hasPendingAbortedResults()) {
          throw new Error(`Claude Code session "${sessionOpts.sessionId}" cannot roll back while a turn is in flight`);
        }
        if (!Number.isFinite(turns)) {
          throw new Error(`Invalid rollback turn count: ${turns}`);
        }
        const requested = Math.floor(turns);
        if (requested <= 0) return true;
        const userIndices: number[] = [];
        for (let i = 0; i < sessionHistory.length; i += 1) {
          if (sessionHistory[i]!.role === 'user') userIndices.push(i);
        }
        if (requested > userIndices.length && !initialResumeId) {
          return false;
        }
        if (userIndices.length >= requested) {
          const cutIdx = userIndices[userIndices.length - requested]!;
          sessionHistory.splice(cutIdx);
        } else {
          sessionHistory.length = 0;
        }
        claudeSessionId = undefined;
        handoffDeliveredToChild = null;
        handoffPrefix = formatHandoffPrefix({
          systemPrompt: sessionOpts.systemPrompt,
          history: sessionHistory,
        });
        const target = proc;
        if (target) {
          proc = null;
          childAbort.abort();
          clearAbortedResultDrainState();
          cleanupMcpConfig();
          await stopChildGracefully(target, { graceMs: 250, forcedExitMs: 5_000 });
        }
        return true;
      },
      setModel: async (model: string) => {
        if (closed) {
          throw new Error(`Claude Code session "${sessionOpts.sessionId}" is closed`);
        }
        assertDriverModelCompatible('claude-code', model);
        const normalized = normalizeClaudeModelId(model);
        if (proc && normalized) {
          const writeRes = writeJson(proc, {
            type: 'control_request',
            request_id: randomUUID(),
            request: { subtype: 'set_model', model: normalized },
          });
          if (!writeRes.ok) throw writeRes.error;
        }
        activeModel = model;
      },
      interrupt: async () => {
        if (closed) return;
        activeTurnInterruptFn?.();
      },
      stop: async () => {
        if (stopPromise) return stopPromise;
        stopPromise = (async () => {
          closed = true;
          activeTurnInterruptFn = null;
          clearAbortedResultDrainState();
          childAbort.abort();
          sessionAbort.abort();
          if (activeTurn) {
            const turn = activeTurn;
            activeTurn = null;
            turn.reject(new Error(`Claude Code session "${sessionOpts.sessionId}" stopped`));
          }
          const target = proc;
          proc = null;
          if (target) {
            await stopChildGracefully(target, { graceMs: 250, forcedExitMs: 5_000 });
          }
          cleanupMcpConfig();
        })();
        return stopPromise;
      },
    };
  }
}
