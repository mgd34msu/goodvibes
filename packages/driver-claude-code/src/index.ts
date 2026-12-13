import { randomUUID } from 'node:crypto';
import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DriverStatusRecord } from '@goodvibes/contracts';
import {
  assertDriverModelCompatible,
  buildClaudeHarnessEnv,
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
  readonly spawnImpl?: ClaudeSpawnFn | undefined;
  readonly authRunImpl?: ClaudeCommandRunner | undefined;
  readonly onAuthChanged?: ((profileId?: string) => void) | undefined;
  readonly env?: Record<string, string | undefined> | undefined;
}

const DISABLE_ATTRIBUTION_SETTINGS = JSON.stringify({
  attribution: { commit: '', pr: '' },
});
const MAX_CLAUDE_OUTPUT_BYTES = 64 * 1024;
const MAX_CLAUDE_NDJSON_LINE_CHARS = 16 * 1024 * 1024;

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

export function buildClaudeCodeArgs(opts: {
  readonly model?: string | undefined;
  readonly resumeSessionId?: string | undefined;
  readonly permissionMode?: 'default' | 'plan' | undefined;
  readonly reasoningEffort?: string | undefined;
  readonly maxTurns?: number | undefined;
  readonly mcpConfigPath?: string | undefined;
  readonly appendSystemPrompt?: string | undefined;
}): string[] {
  const args = [
    '--print',
    '--input-format', 'stream-json',
    '--output-format', 'stream-json',
    '--verbose',
    '--include-partial-messages',
    '--permission-prompt-tool', 'stdio',
    '--strict-mcp-config',
    '--settings', DISABLE_ATTRIBUTION_SETTINGS,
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
  if (opts.permissionMode) args.push('--permission-mode', opts.permissionMode);
  if (opts.reasoningEffort && opts.reasoningEffort !== 'none') {
    args.push('--effort', opts.reasoningEffort);
  }
  if (typeof opts.maxTurns === 'number' && Number.isFinite(opts.maxTurns) && opts.maxTurns > 0) {
    args.push('--max-turns', String(Math.floor(opts.maxTurns)));
  }
  if (opts.mcpConfigPath) {
    args.push('--mcp-config', opts.mcpConfigPath);
  }
  if (opts.appendSystemPrompt?.trim()) {
    args.push('--append-system-prompt', opts.appendSystemPrompt.trim());
  }
  return args;
}

export function buildClaudeCodeEnv(
  baseEnv: Readonly<Record<string, string | undefined>>,
  configDir?: string,
): Record<string, string> {
  return buildClaudeHarnessEnv(baseEnv, { claudeConfigDir: configDir });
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
    rollback: false,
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
          env: this.options.env,
          spawnImpl: this.options.spawnImpl,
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
          env: this.options.env,
          spawnImpl: this.options.spawnImpl,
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
    const env = buildClaudeCodeEnv(this.options.env ?? process.env, effectiveConfigDir);
    let activeModel = sessionOpts.model;
    let claudeSessionId: string | undefined = initialResumeId;
    let proc: ClaudeSubprocessLike | null = null;
    let mcpConfigFile: string | null = null;
    let closed = false;

    const cleanupMcpConfig = (): void => {
      if (mcpConfigFile) {
        try { rmSync(mcpConfigFile, { force: true }); } catch { /* ignore */ }
        mcpConfigFile = null;
      }
    };

    interface ActiveTurn {
      callbacks: DriverTurnCallbacks;
      signal: AbortSignal;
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

    let activeTurn: ActiveTurn | null = null;
    let pendingAbortedResults = 0;
    const sessionAbort = new AbortController();
    let stopPromise: Promise<void> | null = null;
    const stderrRing = createStderrRingBuffer();
    let handoffPrefix = formatHandoffPrefix(sessionOpts);

    const ensureProcess = (): ClaudeSubprocessLike => {
      if (proc) return proc;
      cleanupMcpConfig();
      let mcpConfigPath: string | undefined;
      if (sessionOpts.mcpServers && sessionOpts.mcpServers.length > 0) {
        const forbiddenMcpKeys = new Set(['__proto__', 'constructor', 'prototype']);
        const servers = Object.create(null) as Record<string, unknown>;
        for (const s of sessionOpts.mcpServers) {
          const id = s.id.trim();
          if (!id || forbiddenMcpKeys.has(id)) continue;
          if (s.command && s.command.length > 0) {
            servers[id] = { command: s.command[0], args: s.command.slice(1), ...(s.env ? { env: s.env } : {}) };
          } else if (s.url) {
            servers[id] = { type: 'http', url: s.url, ...(s.headers ? { headers: s.headers } : {}) };
          }
        }
        if (Object.keys(servers).length > 0) {
          mcpConfigPath = join(tmpdir(), `goodvibes-claude-mcp-${randomUUID()}.json`);
          writeFileSync(mcpConfigPath, JSON.stringify({ mcpServers: servers }), { encoding: 'utf8', mode: 0o600 });
          mcpConfigFile = mcpConfigPath;
        }
      }
      const appendSystemPrompt = buildConciseHarnessAppendPrompt({
        cwd: sessionOpts.cwd,
        mcpServerIds: sessionOpts.mcpServers?.map((s) => s.id),
      });
      const args = buildClaudeCodeArgs({
        model: activeModel,
        permissionMode: sessionOpts.permissionMode === 'plan' ? 'plan' : 'default',
        resumeSessionId: claudeSessionId,
        reasoningEffort: sessionOpts.reasoningEffort,
        maxTurns: sessionOpts.maxTurns,
        mcpConfigPath,
        appendSystemPrompt,
      });
      let child: ClaudeSubprocessLike;
      try {
        if (this.options.spawnImpl) {
          child = this.options.spawnImpl([bin, ...args], { cwd: sessionOpts.cwd, env });
        } else {
          const binds = resolveHarnessSandboxBinds('claude-code', { claudeConfigDir: effectiveConfigDir, env });
          const handle = spawnContainedProcess([bin, ...args], {
            cwd: sessionOpts.cwd,
            env,
            sandboxPolicy: sessionOpts.sandboxPolicy ?? this.options.sandboxPolicy ?? 'contain',
            boundary: 'host-allowed',
            isolateNetwork: false,
            extraRoBinds: mcpConfigPath ? [...binds.extraRoBinds, mcpConfigPath] : binds.extraRoBinds,
            extraRwBinds: binds.extraRwBinds,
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
      void drainStream(child.stderr, stderrRing);
      void readLoop(child);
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

    const handleLine = async (child: ClaudeSubprocessLike, raw: string): Promise<void> => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        return;
      }
      const msg = asRecord(parsed);
      if (!msg) return;
      if (typeof msg['session_id'] === 'string') {
        const trimmedSid = msg['session_id'].trim();
        if (trimmedSid && !trimmedSid.startsWith('-')) {
          claudeSessionId = trimmedSid;
        }
      }
      const type = String(msg['type'] ?? '');

      if (type === 'rate_limit_event') {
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
          activeTurn?.callbacks.onUsageLimitsUpdate?.(
            normalizeClaudeUsageLimits({ windows }, { partial: true }),
          );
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
          const isReadOnly = /^(?:read|glob|grep|ls|find)$/.test(lowerTool);
          const isNetwork = lowerTool === 'websearch' || lowerTool === 'webfetch';
          const baseRiskClass: 'exec' | 'read' | 'write' | 'network' =
            lowerTool.includes('bash') || lowerTool.includes('shell') || lowerTool === 'exec'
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
          const riskClass: 'exec' | 'read' | 'write' | 'network' = extracted.commands.length > 0 ? 'exec' : baseRiskClass;
          const approvalReq = {
            callId: requestId,
            toolName,
            riskClass,
            kind: (riskClass === 'exec' ? 'command' : (riskClass === 'write' && targetPaths.length > 0) ? 'file-change' : 'tool') as 'command' | 'file-change' | 'tool',
            summary: cmd
              ? `Claude ${toolName}: ${redactLocalText(cmd).slice(0, 80)}`
              : `Claude ${toolName}${targetPaths[0] ? ` ${targetPaths[0]}` : ''}`,
            command: cmd,
            ...(targetPaths.length > 0 ? { targetPaths } : {}),
            rawInput: toolInput,
            ...(unverifiableReason ? { unverifiableReason } : {}),
          };
          const turnRef = pendingAbortedResults > 0 ? null : activeTurn;
          const approvalSignal = turnRef
            ? AbortSignal.any([turnRef.signal, sessionAbort.signal])
            : sessionAbort.signal;
          const approvalWithSignal = { ...approvalReq, signal: approvalSignal };
          // Dispatch approval asynchronously so `readLoop` NEVER stalls waiting on a human modal!
          void (async () => {
            let approved = false;
            let denyReason: string | undefined;
            let denyAdditionalContext: string | undefined;
            let effectiveToolInput: Record<string, unknown> = toolInput;
            if (turnRef && pendingAbortedResults === 0 && !approvalSignal.aborted && !closed) {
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
            if (closed || pendingAbortedResults > 0 || !turnRef || activeTurn !== turnRef || approvalSignal.aborted) {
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
        }
        return;
      }

      if (pendingAbortedResults > 0) {
        if (type === 'result') {
          pendingAbortedResults -= 1;
        }
        // Discard all stale stream_event/assistant/user/result frames belonging to an aborted prior turn
        return;
      }

      if (!activeTurn) return;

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
              activeTurn.callbacks.onToolCall({
                callId,
                toolName: name,
                label: `Claude running ${name}`,
                status: 'running',
                startedAt: Date.now(),
              });
            }
          }
          return;
        }
        const delta = asRecord(ev?.['delta']);
        if (delta?.['type'] === 'text_delta' && typeof delta['text'] === 'string') {
          activeTurn.sawStreamDelta = true;
          appendOutput(activeTurn, delta['text']);
          activeTurn.callbacks.onDelta(delta['text']);
        } else if (delta?.['type'] === 'thinking_delta' && typeof delta['thinking'] === 'string') {
          activeTurn.callbacks.onThinkingDelta?.(delta['thinking']);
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
            activeTurn.callbacks.onToolResult(
              b['tool_use_id'],
              isErr ? 'error' : 'done',
              rawDetail,
              isErr ? rawDetail ?? 'Tool error' : undefined,
            );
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
              activeTurn.callbacks.onToolCall({
                callId,
                toolName: name,
                label: `Claude running ${name}`,
                status: 'running',
                startedAt: Date.now(),
              });
            }
          } else if (b?.['type'] === 'text' && typeof b['text'] === 'string') {
            collectedText += b['text'];
          }
        }
        if (collectedText.length > 0) {
          if (!activeTurn.sawStreamDelta) {
            appendOutput(activeTurn, collectedText);
            activeTurn.callbacks.onDelta(collectedText);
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
          const errors = Array.isArray(msg['errors']) && msg['errors'].length > 0
            ? msg['errors'].join('; ')
            : typeof msg['result'] === 'string' && msg['result'].trim()
              ? msg['result']
              : isTypedRateLimit
                ? 'rate_limit'
                : 'Claude turn error';
          const prefix = (isTypedRateLimit || isRateLimitOrQuotaError(errors))
            ? 'Claude rate/quota limit reached: '
            : '';
          turn.reject(new Error(`${prefix}${errors}`));
        } else {
          if (typeof msg['result'] === 'string' && turn.output.length === 0) {
            appendOutput(turn, msg['result']);
            turn.callbacks.onDelta(msg['result']);
          }
          const turnUsage: DriverTurnUsage = {
            inputTokens: turn.inputTokens,
            outputTokens: turn.outputTokens,
            ...(turn.cacheReadTokens !== undefined ? { cacheReadTokens: turn.cacheReadTokens } : {}),
            ...(turn.costUsd !== undefined ? { costUsd: turn.costUsd } : {}),
          };
          turn.callbacks.onUsage?.(turnUsage);
          turn.resolve({
            content: turn.output,
            cancelled: false,
            usage: turnUsage,
          });
        }
      }
    };

    const readLoop = async (child: ClaudeSubprocessLike): Promise<void> => {
      const reader = child.stdout.getReader();
      const decoder = new TextDecoder();
      const lineBuf = new NdjsonLineBuffer(MAX_CLAUDE_NDJSON_LINE_CHARS);
      try {
        while (!closed) {
          const { value, done } = await reader.read();
          if (done) {
            const tail = decoder.decode();
            if (tail) {
              for (const line of lineBuf.push(tail)) {
                await handleLine(child, line);
              }
            }
            for (const line of lineBuf.flush()) {
              await handleLine(child, line);
            }
            break;
          }
          if (!value) continue;
          for (const line of lineBuf.push(decoder.decode(value, { stream: true }))) {
            await handleLine(child, line);
          }
        }
      } catch (err) {
        stderrRing.append(err instanceof Error ? err.message : String(err));
      } finally {
        reader.releaseLock();
        if (proc === child) {
          proc = null;
          pendingAbortedResults = 0;
          cleanupMcpConfig();
        }
        if (activeTurn) {
          const turn = activeTurn;
          activeTurn = null;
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
        const child = ensureProcess();
        return new Promise<DriverTurnResult>((resolve, reject) => {
          const cleanup = (): void => { signal.removeEventListener('abort', onAbort); };
          const myTurn: ActiveTurn = {
            callbacks,
            signal,
            output: '',
            outputTruncated: false,
            sawStreamDelta: false,
            inputTokens: 0,
            outputTokens: 0,
            seenToolCallIds: new Set<string>(),
            resolve: (r) => { cleanup(); resolve(r); },
            reject: (e) => { cleanup(); reject(e); },
          };
          const onAbort = (): void => {
            writeJson(child, {
              type: 'control_request',
              request_id: randomUUID(),
              request: { subtype: 'interrupt' },
            });
            if (activeTurn === myTurn) {
              activeTurn = null;
              pendingAbortedResults += 1;
              myTurn.resolve({ content: myTurn.output, cancelled: true });
            }
          };
          activeTurn = myTurn;
          signal.addEventListener('abort', onAbort, { once: true });
          const effectivePrompt = handoffPrefix ? `${handoffPrefix}${prompt}` : prompt;
          const writeRes = writeJson(child, {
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
          handoffPrefix = '';
        });
      },
      steer: async (prompt: string) => {
        if (closed) {
          throw new Error(`Claude Code session "${sessionOpts.sessionId}" is closed`);
        }
        if (proc) {
          const writeRes = writeJson(proc, { type: 'user', message: { role: 'user', content: prompt } });
          if (!writeRes.ok) throw writeRes.error;
        }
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
        if (proc) {
          writeJson(proc, {
            type: 'control_request',
            request_id: randomUUID(),
            request: { subtype: 'interrupt' },
          });
        }
      },
      stop: async () => {
        if (stopPromise) return stopPromise;
        stopPromise = (async () => {
          closed = true;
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
