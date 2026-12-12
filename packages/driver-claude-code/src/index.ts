import { randomUUID } from 'node:crypto';
import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DriverStatusRecord } from '@goodvibes/contracts';
import {
  assertDriverModelCompatible,
  buildClaudeHarnessEnv,
  createStderrRingBuffer,
  drainStream,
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
  normalizeClaudeUsageLimits,
  probeClaudeCapabilities,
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

export function buildClaudeCodeArgs(opts: {
  readonly model?: string | undefined;
  readonly resumeSessionId?: string | undefined;
  readonly permissionMode?: 'default' | 'plan' | undefined;
  readonly reasoningEffort?: string | undefined;
  readonly maxTurns?: number | undefined;
  readonly mcpConfigPath?: string | undefined;
}): string[] {
  const args = [
    '--input-format', 'stream-json',
    '--output-format', 'stream-json',
    '--verbose',
    '--include-partial-messages',
    '--permission-prompt-tool', 'stdio',
    '--settings', DISABLE_ATTRIBUTION_SETTINGS,
  ];
  if (opts.model) args.push('--model', opts.model.replace(/^anthropic\//i, ''));
  if (opts.resumeSessionId) args.push('--resume', opts.resumeSessionId);
  // NEVER pass bypassPermissions — GoodVibes always enforces policy via stdio permission bridging
  if (opts.permissionMode) args.push('--permission-mode', opts.permissionMode);
  if (opts.reasoningEffort && opts.reasoningEffort !== 'none') {
    const effort = opts.reasoningEffort === 'max' ? 'high' : opts.reasoningEffort;
    args.push('--effort', effort);
  }
  if (typeof opts.maxTurns === 'number' && Number.isFinite(opts.maxTurns) && opts.maxTurns > 0) {
    args.push('--max-turns', String(Math.floor(opts.maxTurns)));
  }
  if (opts.mcpConfigPath) {
    args.push('--mcp-config', opts.mcpConfigPath);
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
    });
  }

  private configDirForProfile(profileId?: string): string | undefined {
    return this.options.configDir ?? resolveClaudeProfileDir(this.options.stateDir, profileId);
  }

  async authStatus(opts?: { readonly profileId?: string | undefined }): Promise<DriverAuthStatus> {
    return checkClaudeAuthStatus({
      binaryPath: this.options.binaryPath,
      claudeConfigDir: this.configDirForProfile(opts?.profileId),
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
      claudeConfigDir: this.configDirForProfile(opts?.profileId),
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
        const home = homedir();
        const cfgDir = this.options.configDir ?? (home ? join(home, '.claude') : '');
        authenticated = Boolean(
          (cfgDir && (existsSync(join(cfgDir, '.credentials.json')) || existsSync(join(cfgDir, 'settings.json'))))
          || (home && existsSync(join(home, '.claude.json'))),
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
    const caps = await probeClaudeCapabilities({
      binaryPath: this.options.binaryPath,
      claudeConfigDir: this.configDirForProfile(opts?.profileId),
      env: this.options.env,
      spawnImpl: this.options.spawnImpl,
    });
    if (caps.models.length > 0) return caps.models;
    return [
      { id: 'anthropic/claude-opus-4-1', displayName: 'Claude Opus 4.1', providerId: 'anthropic' },
      { id: 'anthropic/claude-sonnet-4', displayName: 'Claude Sonnet 4', providerId: 'anthropic' },
    ];
  }

  async probeUsage(opts?: { readonly profileId?: string | undefined }): Promise<DriverUsageLimits> {
    const profileKey = opts?.profileId?.trim() || 'default';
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
    const found = this.options.spawnImpl
      ? (this.options.binaryPath ?? 'claude')
      : resolveHarnessBinary(this.options.binaryPath ?? 'claude', { env: this.options.env });
    if (!found) {
      return {
        driverId: 'claude-code',
        available: false,
        summary: 'Claude Code CLI is not installed',
        windows: [],
      };
    }
    try {
      const caps = await probeClaudeCapabilities({
        binaryPath: found,
        claudeConfigDir: this.configDirForProfile(opts?.profileId),
        env: this.options.env,
        spawnImpl: this.options.spawnImpl,
      });
      if (caps.usage.available) return caps.usage;
    } catch {
      // Fall back to empty summary
    }
    return {
      driverId: 'claude-code',
      available: false,
      summary: 'Quota updates stream automatically during Claude Code turns',
      windows: [],
    };
  }

  async startSession(sessionOpts: DriverSessionOptions): Promise<DriverSession> {
    assertDriverModelCompatible('claude-code', sessionOpts.model);
    const bin = this.options.binaryPath ?? resolveHarnessBinary('claude', { env: this.options.env }) ?? 'claude';
    const effectiveConfigDir = sessionOpts.claudeConfigDir ?? this.configDirForProfile(sessionOpts.profileId);
    const env = buildClaudeCodeEnv(this.options.env ?? process.env, effectiveConfigDir);
    let activeModel = sessionOpts.model;
    let claudeSessionId: string | undefined = sessionOpts.resumeSessionId;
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
      output: string;
      outputTruncated: boolean;
      inputTokens: number;
      outputTokens: number;
      costUsd?: number | undefined;
      seenToolCallIds: Set<string>;
      resolve: (res: DriverTurnResult) => void;
      reject: (err: Error) => void;
    }

    const profileKey = sessionOpts.profileId?.trim() || 'default';

    let activeTurn: ActiveTurn | null = null;
    const stderrRing = createStderrRingBuffer();
    let handoffPrefix = formatHandoffPrefix(sessionOpts);

    const ensureProcess = (): ClaudeSubprocessLike => {
      if (proc) return proc;
      cleanupMcpConfig();
      let mcpConfigPath: string | undefined;
      if (sessionOpts.mcpServers && sessionOpts.mcpServers.length > 0) {
        const servers: Record<string, unknown> = {};
        for (const s of sessionOpts.mcpServers) {
          if (s.command && s.command.length > 0) {
            servers[s.id] = { command: s.command[0], args: s.command.slice(1), ...(s.env ? { env: s.env } : {}) };
          } else if (s.url) {
            servers[s.id] = { type: 'http', url: s.url, ...(s.headers ? { headers: s.headers } : {}) };
          }
        }
        if (Object.keys(servers).length > 0) {
          mcpConfigPath = join(tmpdir(), `goodvibes-claude-mcp-${randomUUID()}.json`);
          writeFileSync(mcpConfigPath, JSON.stringify({ mcpServers: servers }), { encoding: 'utf8', mode: 0o600 });
          mcpConfigFile = mcpConfigPath;
        }
      }
      const args = buildClaudeCodeArgs({
        model: activeModel,
        permissionMode: sessionOpts.permissionMode === 'plan' ? 'plan' : 'default',
        resumeSessionId: claudeSessionId,
        reasoningEffort: sessionOpts.reasoningEffort,
        maxTurns: sessionOpts.maxTurns,
        mcpConfigPath,
      });
      let child: ClaudeSubprocessLike;
      try {
        if (this.options.spawnImpl) {
          child = this.options.spawnImpl([bin, ...args], { cwd: sessionOpts.cwd, env });
        } else {
          const binds = resolveHarnessSandboxBinds('claude-code', { claudeConfigDir: effectiveConfigDir });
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
            throw new Error('Claude Code CLI failed to open stdio pipes');
          }
          child = {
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

    const writeJson = (child: ClaudeSubprocessLike, obj: Record<string, unknown>): void => {
      if (closed) return;
      child.stdin.write(`${JSON.stringify(obj)}\n`);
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
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(raw) as Record<string, unknown>;
      } catch {
        return;
      }
      if (typeof msg['session_id'] === 'string') {
        claudeSessionId = msg['session_id'];
      }
      const type = String(msg['type'] ?? '');

      if (type === 'rate_limit_event') {
        const info = asRecord(msg['rate_limit_info']);
        if (info) {
          const pct = typeof info['utilization'] === 'number' ? Math.round(info['utilization'] * 100) : 0;
          const label = String(info['rateLimitType'] ?? 'session');
          const resetsAt = typeof info['resetsAt'] === 'string' ? info['resetsAt'] : undefined;
          const windows = this.lastRateLimitWindowsByProfile.get(profileKey) ?? [];
          const idx = windows.findIndex((w) => w.label === label);
          const entry: DriverUsageWindow = { label, usedPct: pct, resetsAt };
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
          let unverifiableReason = rawInputUnknown !== undefined && !parsedInput
            ? 'Claude can_use_tool input is not a plain object'
            : undefined;
          let cmd: string | undefined;
          let sawAnyCmdField = false;
          const inspectClaudeCmds = (obj: Record<string, unknown> | undefined): void => {
            if (!obj) return;
            for (const key of ['command', 'cmd', 'script'] as const) {
              if (key in obj && obj[key] !== undefined) {
                sawAnyCmdField = true;
                const val = obj[key];
                if (typeof val === 'string' && val.trim()) {
                  cmd = cmd ?? val.trim();
                } else if (
                  (key === 'command' || key === 'cmd')
                  && Array.isArray(val)
                  && val.length > 0
                  && val.every((el) => typeof el === 'string' && el.trim().length > 0)
                ) {
                  cmd = cmd ?? (val as string[]).join(' ');
                } else {
                  unverifiableReason = unverifiableReason ?? `Claude can_use_tool "${key}" payload is empty or malformed`;
                }
              }
            }
            if ('commands' in obj && obj['commands'] !== undefined) {
              sawAnyCmdField = true;
              const arr = obj['commands'];
              if (Array.isArray(arr) && arr.length > 0 && arr.every((el) => typeof el === 'string' && el.trim().length > 0)) {
                cmd = cmd ?? (arr as string[]).join(' && ');
              } else {
                unverifiableReason = unverifiableReason ?? 'Claude can_use_tool "commands" payload is empty or malformed';
              }
            }
          };
          inspectClaudeCmds(toolInput);
          inspectClaudeCmds(asRecord(toolInput['metadata']) ?? undefined);
          const targetPaths = extractTargetPathsFromToolInput(toolInput);
          const lowerTool = toolName.toLowerCase();
          const isReadOnly = /^(?:read|glob|grep|ls|find|websearch)$/.test(lowerTool);
          const riskClass: 'exec' | 'read' | 'write' =
            lowerTool.includes('bash') || lowerTool.includes('shell') || lowerTool === 'exec' || sawAnyCmdField
              ? 'exec'
              : isReadOnly
                ? 'read'
                : 'write';
          const approvalReq = {
            callId: requestId,
            toolName,
            riskClass,
            kind: (riskClass === 'exec' ? 'command' : targetPaths.length > 0 ? 'file-change' : 'tool') as 'command' | 'file-change' | 'tool',
            summary: cmd
              ? `Claude ${toolName}: ${redactLocalText(cmd).slice(0, 80)}`
              : `Claude ${toolName}${targetPaths[0] ? ` ${targetPaths[0]}` : ''}`,
            command: cmd,
            ...(targetPaths.length > 0 ? { targetPaths } : {}),
            rawInput: toolInput,
            ...(unverifiableReason ? { unverifiableReason } : {}),
          };
          let approved = false;
          if (activeTurn) {
            try {
              approved = activeTurn.callbacks.onApprovalDetailed
                ? (await activeTurn.callbacks.onApprovalDetailed(approvalReq)).approved
                : await activeTurn.callbacks.onApproval(approvalReq);
            } catch {
              approved = false;
            }
          }
          writeJson(child, {
            type: 'control_response',
            response: {
              subtype: 'success',
              request_id: requestId,
              response: approved
                ? { behavior: 'allow', updatedInput: toolInput }
                : { behavior: 'deny', message: 'Denied by GoodVibes policy or operator' },
            },
          });
        }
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
          appendOutput(activeTurn, delta['text']);
          activeTurn.callbacks.onDelta(delta['text']);
        } else if (delta?.['type'] === 'thinking_delta' && typeof delta['thinking'] === 'string') {
          activeTurn.callbacks.onThinkingDelta?.(delta['thinking']);
        }
      } else if (type === 'user') {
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
        const blocks = Array.isArray(message?.['content']) ? message['content'] : [];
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
          } else if (b?.['type'] === 'text' && typeof b['text'] === 'string' && activeTurn.output.length === 0) {
            appendOutput(activeTurn, b['text']);
            activeTurn.callbacks.onDelta(b['text']);
          }
        }
      } else if (type === 'result') {
        const usage = asRecord(msg['usage']);
        if (usage) {
          activeTurn.inputTokens = typeof usage['input_tokens'] === 'number' ? usage['input_tokens'] : activeTurn.inputTokens;
          activeTurn.outputTokens = typeof usage['output_tokens'] === 'number' ? usage['output_tokens'] : activeTurn.outputTokens;
        }
        if (typeof msg['total_cost_usd'] === 'number') {
          activeTurn.costUsd = msg['total_cost_usd'];
        }
        if (typeof msg['result'] === 'string' && activeTurn.output.length === 0) {
          appendOutput(activeTurn, msg['result']);
          activeTurn.callbacks.onDelta(msg['result']);
        }
        const turn = activeTurn;
        activeTurn = null;
        if (msg['is_error'] === true) {
          const errors = Array.isArray(msg['errors']) ? msg['errors'].join('; ') : String(msg['result'] ?? 'Claude turn error');
          const prefix = isRateLimitOrQuotaError(errors) ? 'Claude rate/quota limit reached: ' : '';
          turn.reject(new Error(`${prefix}${errors}`));
        } else {
          turn.callbacks.onUsage?.({
            inputTokens: turn.inputTokens,
            outputTokens: turn.outputTokens,
            costUsd: turn.costUsd,
          });
          turn.resolve({
            content: turn.output,
            cancelled: false,
            usage: {
              inputTokens: turn.inputTokens,
              outputTokens: turn.outputTokens,
              costUsd: turn.costUsd,
            },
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
          if (done) break;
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
        if (signal.aborted) {
          return { content: '', cancelled: true };
        }
        const child = ensureProcess();
        return new Promise<DriverTurnResult>((resolve, reject) => {
          const cleanup = (): void => { signal.removeEventListener('abort', onAbort); };
          const onAbort = (): void => {
            writeJson(child, {
              type: 'control_request',
              request_id: randomUUID(),
              request: { subtype: 'interrupt' },
            });
            if (activeTurn) {
              const turn = activeTurn;
              activeTurn = null;
              turn.resolve({ content: turn.output, cancelled: true });
            }
          };
          activeTurn = {
            callbacks,
            output: '',
            outputTruncated: false,
            inputTokens: 0,
            outputTokens: 0,
            seenToolCallIds: new Set<string>(),
            resolve: (r) => { cleanup(); resolve(r); },
            reject: (e) => { cleanup(); reject(e); },
          };
          signal.addEventListener('abort', onAbort, { once: true });
          const effectivePrompt = handoffPrefix ? `${handoffPrefix}${prompt}` : prompt;
          handoffPrefix = '';
          writeJson(child, {
            type: 'user',
            message: { role: 'user', content: effectivePrompt },
          });
        });
      },
      steer: async (prompt: string) => {
        if (proc) {
          writeJson(proc, { type: 'user', message: { role: 'user', content: prompt } });
        }
      },
      setModel: async (model: string) => {
        assertDriverModelCompatible('claude-code', model);
        activeModel = model;
        if (proc) {
          writeJson(proc, {
            type: 'control_request',
            request_id: randomUUID(),
            request: { subtype: 'set_model', model: model.replace(/^anthropic\//i, '') },
          });
        }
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
        closed = true;
        const target = proc;
        proc = null;
        if (target) {
          await stopChildGracefully(target, { graceMs: 250, forcedExitMs: 5_000 });
        }
        cleanupMcpConfig();
      },
    };
  }
}
