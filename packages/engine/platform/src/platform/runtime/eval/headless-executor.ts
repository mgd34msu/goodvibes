/**
 * The real session behind a task suite: each task's instruction runs as one
 * headless `goodvibes run --output json` in the task's directory, so the eval
 * exercises the shipped program (provider, tools, gate, turn loop) and the
 * task's own verification script decides pass or fail. The run's documented
 * exit codes say whether it finished (docs/exit-codes.md): 0 finished; 124 the
 * timeout stopped it; anything else failed, with the reason from its output.
 */
import { spawn } from 'node:child_process';
import type { TaskSessionExecutor, TaskSessionTelemetry } from './task-suite.js';

function numField(obj: Record<string, unknown> | undefined, ...keys: string[]): number | undefined {
  if (!obj) return undefined;
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'number' && Number.isFinite(val)) return val;
  }
  return undefined;
}

function extractTelemetry(result: Record<string, unknown> | undefined): TaskSessionTelemetry | undefined {
  if (!result) return undefined;
  const usageRaw = result['usage'];
  const usage = usageRaw !== null && typeof usageRaw === 'object' && !Array.isArray(usageRaw)
    ? (usageRaw as Record<string, unknown>)
    : undefined;
  const inputTokens = numField(usage, 'inputTokens', 'input_tokens', 'promptTokens') ?? numField(result, 'inputTokens');
  const outputTokens = numField(usage, 'outputTokens', 'output_tokens', 'completionTokens') ?? numField(result, 'outputTokens');
  const cachedInputTokens = numField(usage, 'cachedInputTokens', 'cacheReadTokens', 'cache_read_input_tokens') ?? numField(result, 'cachedInputTokens');
  const costUsdCents = numField(usage, 'costUsdCents', 'cost_usd_cents') ?? numField(result, 'costUsdCents');
  const costUsd = numField(usage, 'costUsd', 'cost_usd', 'cost')
    ?? numField(result, 'costUsd', 'cost')
    ?? (costUsdCents !== undefined ? costUsdCents / 100 : undefined);
  const turns = numField(result, 'turns', 'turnCount') ?? numField(usage, 'modelCalls', 'turns', 'turnCount');
  const toolCalls = numField(result, 'toolCalls', 'toolCallCount') ?? numField(usage, 'toolCalls', 'toolCallCount');
  if (
    inputTokens === undefined
    && outputTokens === undefined
    && cachedInputTokens === undefined
    && costUsd === undefined
    && turns === undefined
    && toolCalls === undefined
  ) {
    return undefined;
  }
  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
    ...(costUsd !== undefined ? { costUsd } : {}),
    ...(turns !== undefined ? { turns } : {}),
    ...(toolCalls !== undefined ? { toolCalls } : {}),
  };
}

export interface HeadlessRunExecutorOptions {
  /** The program and leading arguments to run; defaults to `goodvibes` on PATH. */
  readonly command?: readonly string[] | undefined;
  /** Per-task limit when the task names none, in ms. */
  readonly defaultTimeoutMs?: number | undefined;
  /** Environment for the run; defaults to this process's. */
  readonly env?: NodeJS.ProcessEnv | undefined;
}

const DEFAULT_TIMEOUT_MS = 5 * 60_000;

/**
 * The last JSON object the run printed, even if leading logs or trailing
 * non-JSON text surround it. Runs in O(N) time with a single forward pass.
 */
function lastJson(stdout: string): Record<string, unknown> | undefined {
  const text = stdout.trim();
  if (!text) return undefined;
  // Fast path: stdout is a single JSON object.
  if (text.startsWith('{') && text.endsWith('}')) {
    try {
      const whole: unknown = JSON.parse(text);
      if (whole !== null && typeof whole === 'object' && !Array.isArray(whole)) {
        return whole as Record<string, unknown>;
      }
    } catch {
      // Fall through to span scanner (e.g. two adjacent JSON objects or trailing braces).
    }
  }
  const spans: Array<[number, number]> = [];
  const openStack: number[] = [];
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inString) {
      if (ch === '\n' || ch === '\r') {
        // Valid JSON strings cannot contain raw unescaped line breaks; recover from stray quotes in logs.
        inString = false;
        escaped = false;
      } else if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      if (openStack.length > 0) inString = true;
    } else if (ch === '{') {
      openStack.push(i);
    } else if (ch === '}') {
      const start = openStack.pop();
      if (start !== undefined) {
        spans.push([start, i + 1]);
      }
    }
  }
  // Parse balanced `{...}` spans from last to first (outer object always closes after its nested objects).
  for (let idx = spans.length - 1; idx >= 0 && spans.length - idx <= 32; idx--) {
    const [start, end] = spans[idx]!;
    try {
      const value: unknown = JSON.parse(text.slice(start, end));
      if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
        return value as Record<string, unknown>;
      }
    } catch {
      // Non-JSON braced block (e.g. JS/log snippet); check earlier candidate.
    }
  }
  return undefined;
}

/** A task executor that runs each instruction through the headless `goodvibes run`. */
export function createHeadlessRunExecutor(options: HeadlessRunExecutorOptions = {}): TaskSessionExecutor {
  const [program, ...lead] = options.command && options.command.length > 0 ? options.command : ['goodvibes'];
  return (ctx) => new Promise((resolve) => {
    const timeoutMs = ctx.timeoutMs ?? options.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS;
    const args = [...lead, 'run', '--output', 'json', '--timeout', `${Math.max(1, Math.ceil(timeoutMs / 1000))}s`, '--', ctx.instruction];
    if (ctx.signal?.aborted) {
      resolve({ completed: false, summary: 'stopped by the owner' });
      return;
    }
    // The owner stopping the suite ends the run with SIGTERM, which it answers by stopping its turn.
    const child = spawn(program!, args, {
      cwd: ctx.taskDir,
      env: options.env ?? process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      ...(ctx.signal ? { signal: ctx.signal, killSignal: 'SIGTERM' as const } : {}),
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
    // The run stops itself at --timeout; this only ends a run that ignored it.
    const backstop = setTimeout(() => child.kill('SIGKILL'), timeoutMs + 30_000);
    child.on('error', (error) => {
      // An abort reports here as well; the run's own end is awaited on 'close'.
      if (ctx.signal?.aborted) return;
      clearTimeout(backstop);
      resolve({ completed: false, summary: `could not start ${program}: ${error.message}` });
    });
    child.on('close', (code, signal) => {
      clearTimeout(backstop);
      if (ctx.signal?.aborted) {
        resolve({ completed: false, summary: 'stopped by the owner' });
        return;
      }
      const result = lastJson(stdout);
      const telemetry = extractTelemetry(result);
      const reported = result?.['stopReason'];
      const stopReason = typeof reported === 'string' ? reported : undefined;
      if (code === 0) {
        resolve({ completed: true, ...(stopReason ? { summary: stopReason } : {}), ...(telemetry ? { telemetry } : {}) });
        return;
      }
      const why = code === 124 ? `the run reached its ${timeoutMs} ms limit`
        : signal ? `the run was stopped (${signal})`
          : `the run exited ${code}${stopReason ? ` (${stopReason})` : ''}`;
      const detail = stderr.trim().split('\n').at(-1);
      resolve({ completed: false, summary: detail ? `${why}: ${detail}` : why, ...(telemetry ? { telemetry } : {}) });
    });
  });
}
