import { randomUUID } from 'node:crypto';
import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DriverStatusRecord } from '@goodvibes/contracts';
import {
  assertDriverModelCompatible,
  createStderrRingBuffer,
  drainStream,
  formatHandoffPrefix,
  NdjsonLineBuffer,
  redactLocalText,
  sanitizeSubscriptionCliEnv,
  type AgentDriver,
  type DriverSession,
  type DriverSessionOptions,
  type DriverTurnCallbacks,
  type DriverTurnResult,
  type DriverUsageLimits,
  type DriverUsageWindow,
} from '@goodvibes/driver-core';

export interface ClaudeSubprocessLike {
  readonly stdin: { write(data: string | Uint8Array): number | Promise<number> };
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
  readonly spawnImpl?: ClaudeSpawnFn | undefined;
  readonly env?: Record<string, string | undefined> | undefined;
}

const DISABLE_ATTRIBUTION_SETTINGS = JSON.stringify({
  attribution: { commit: '', pr: '' },
});

function defaultSpawn(cmd: readonly string[], opts: { readonly cwd: string; readonly env: Record<string, string> }): ClaudeSubprocessLike {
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

export function buildClaudeCodeArgs(opts: {
  readonly model?: string | undefined;
  readonly resumeSessionId?: string | undefined;
  readonly permissionMode?: 'default' | 'plan' | undefined;
  readonly reasoningEffort?: string | undefined;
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
  if (opts.permissionMode) args.push('--permission-mode', opts.permissionMode);
  if (opts.reasoningEffort && opts.reasoningEffort !== 'none') {
    const effort = opts.reasoningEffort === 'max' ? 'high' : opts.reasoningEffort;
    args.push('--effort', effort);
  }
  if (opts.mcpConfigPath) {
    args.push('--mcp-config', opts.mcpConfigPath);
  }
  return args;
}

export function buildClaudeCodeEnv(
  baseEnv: Record<string, string | undefined>,
  configDir?: string,
): Record<string, string> {
  const overrides: Record<string, string> = {
    CLAUDE_CODE_ENTRYPOINT: 'goodvibes',
    DISABLE_AUTOUPDATER: '1',
  };
  if (configDir) overrides['CLAUDE_CONFIG_DIR'] = configDir;
  return sanitizeSubscriptionCliEnv(
    baseEnv,
    ['CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_OAUTH_TOKEN'],
    overrides,
  );
}

/**
 * Claude Code CLI subscription driver (`claude` binary over bidirectional
 * `stream-json` stdio — inheriting the user's own `claude auth login`
 * subscription with zero API key needed, honest `CLAUDE_CODE_ENTRYPOINT=goodvibes`,
 * ambient API key / proxy stripping, and bridged `can_use_tool` approvals).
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

  private lastRateLimitWindows: DriverUsageWindow[] = [];

  constructor(private readonly options: ClaudeCodeDriverOptions = {}) {}

  async probeStatus(): Promise<DriverStatusRecord> {
    const bin = this.options.binaryPath ?? 'claude';
    const found = this.options.spawnImpl ? bin : Bun.which(bin);
    const home = homedir();
    const cfgDir = this.options.configDir ?? (home ? join(home, '.claude') : '');
    const hasAuthPresence = Boolean(
      this.options.spawnImpl
      || (cfgDir && (existsSync(join(cfgDir, '.credentials.json')) || existsSync(join(cfgDir, 'settings.json'))))
      || (home && existsSync(join(home, '.claude.json'))),
    );
    return {
      id: 'claude-code',
      displayName: this.displayName,
      installed: Boolean(found),
      authenticated: Boolean(found) && hasAuthPresence,
      ...(found ? { binaryPath: found } : {}),
      models: ['anthropic/claude-opus-4-1', 'anthropic/claude-sonnet-4'],
      capabilities: this.capabilities,
    };
  }

  async probeUsage(): Promise<DriverUsageLimits> {
    return {
      driverId: 'claude-code',
      available: this.lastRateLimitWindows.length > 0,
      summary: this.lastRateLimitWindows.length > 0
        ? this.lastRateLimitWindows.map((w) => `${w.label}: ${w.usedPct}%`).join(' · ')
        : 'Quota updates stream automatically during Claude Code turns',
      windows: [...this.lastRateLimitWindows],
    };
  }

  async startSession(sessionOpts: DriverSessionOptions): Promise<DriverSession> {
    assertDriverModelCompatible('claude-code', sessionOpts.model);
    const bin = this.options.binaryPath ?? 'claude';
    const env = buildClaudeCodeEnv(this.options.env ?? process.env, this.options.configDir);
    const spawnImpl = this.options.spawnImpl ?? defaultSpawn;
    let activeModel = sessionOpts.model;
    let claudeSessionId: string | undefined;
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
      inputTokens: number;
      outputTokens: number;
      costUsd?: number | undefined;
      resolve: (res: DriverTurnResult) => void;
      reject: (err: Error) => void;
    }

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
            servers[s.id] = { type: 'http', url: s.url };
          }
        }
        if (Object.keys(servers).length > 0) {
          // Write MCP config (which may contain server env secrets) to a mode-0600 file
          // rather than exposing secrets via CLI argv (`ps` / `/proc/pid/cmdline`).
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
        mcpConfigPath,
      });
      let child: ClaudeSubprocessLike;
      try {
        child = spawnImpl([bin, ...args], { cwd: sessionOpts.cwd, env });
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
      child.stdin.write(`${JSON.stringify(obj)}\n`);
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
          const idx = this.lastRateLimitWindows.findIndex((w) => w.label === label);
          const entry: DriverUsageWindow = { label, usedPct: pct, resetsAt };
          if (idx >= 0) this.lastRateLimitWindows[idx] = entry;
          else this.lastRateLimitWindows.push(entry);
        }
        return;
      }

      if (type === 'control_request') {
        const requestId = String(msg['request_id'] ?? randomUUID());
        const req = asRecord(msg['request']) ?? {};
        const subtype = String(req['subtype'] ?? '');
        if (subtype === 'can_use_tool') {
          const toolName = String(req['tool_name'] ?? 'tool');
          const toolInput = asRecord(req['input']) ?? {};
          const cmd = typeof toolInput['command'] === 'string' ? toolInput['command'] : undefined;
          const filePath = typeof toolInput['file_path'] === 'string' ? toolInput['file_path'] : undefined;
          const approved = activeTurn
            ? await activeTurn.callbacks.onApproval({
                callId: requestId,
                toolName,
                riskClass: toolName.toLowerCase().includes('bash') ? 'exec' : 'write',
                summary: cmd ? `Claude ${toolName}: ${redactLocalText(cmd).slice(0, 80)}` : `Claude ${toolName}${filePath ? ` ${filePath}` : ''}`,
                command: cmd,
                targetPaths: filePath ? [filePath] : undefined,
              })
            : false;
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
        const delta = asRecord(ev?.['delta']);
        if (delta?.['type'] === 'text_delta' && typeof delta['text'] === 'string') {
          activeTurn.output += delta['text'];
          activeTurn.callbacks.onDelta(delta['text']);
        } else if (delta?.['type'] === 'thinking_delta' && typeof delta['thinking'] === 'string') {
          activeTurn.callbacks.onThinkingDelta?.(delta['thinking']);
        }
      } else if (type === 'user') {
        // Track completed tool_result blocks so tool cards transition cleanly from running -> done/error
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
            const name = String(b['name'] ?? 'tool');
            activeTurn.callbacks.onToolCall({
              callId,
              toolName: name,
              label: `Claude running ${name}`,
              status: 'running',
              startedAt: Date.now(),
            });
          } else if (b?.['type'] === 'text' && typeof b['text'] === 'string' && activeTurn.output.length === 0) {
            activeTurn.output += b['text'];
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
          activeTurn.output = msg['result'];
          activeTurn.callbacks.onDelta(msg['result']);
        }
        const turn = activeTurn;
        activeTurn = null;
        if (msg['is_error'] === true) {
          const errors = Array.isArray(msg['errors']) ? msg['errors'].join('; ') : String(msg['result'] ?? 'Claude turn error');
          turn.reject(new Error(errors));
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
      const lineBuf = new NdjsonLineBuffer();
      try {
        while (!closed) {
          const { value, done } = await reader.read();
          if (done) break;
          if (!value) continue;
          for (const line of lineBuf.push(decoder.decode(value, { stream: true }))) {
            await handleLine(child, line);
          }
        }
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
            inputTokens: 0,
            outputTokens: 0,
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
        if (proc) {
          try { proc.kill('SIGTERM'); } catch { /* exited */ }
          proc = null;
        }
        cleanupMcpConfig();
      },
    };
  }
}
