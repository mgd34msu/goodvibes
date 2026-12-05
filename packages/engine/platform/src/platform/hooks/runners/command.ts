/**
 * SECURITY MODEL, TRUST BOUNDARY
 *
 * Hook commands are user-defined and execute with full process privileges
 * via `sh -c <command>`. Shell injection is by design: users author their
 * own hook commands and are responsible for the content of hooks.json.
 *
 * hooks.json is a TRUST BOUNDARY:
 *   - Only hooks.json files that belong to the current user or that the
 *     user has explicitly opted into should be loaded.
 *   - The HookDispatcher refuses to load a file that other users can write.
 *   - Never load hooks.json from untrusted sources (e.g., project
 *     directories you did not create or audit).
 */
import { retainHookWork } from '../live-work.js';
import type { HookDefinition, HookResult, HookEvent } from '../types.js';
import { logger } from '../../utils/logger.js';
import { summarizeError } from '../../utils/error-display.js';
import { hookTimeoutSeconds, type HookExecutionOptions } from '../execution.js';
import { OwnedProcessGroupUnsupportedError, runProcess } from '../../utils/process-runner.js';
import { spawnContained } from '../../runtime/sandbox/contained-spawn.js';

const VALID_HOOK_DECISIONS: ReadonlySet<string> = new Set(['allow', 'deny', 'ask']);

/**
 * Parse a hook runner's text output (stdout, HTTP body, or prompt response) as HookResult JSON.
 * Empty output always succeeds with `{ ok: true }`.
 * When `strictJson` is true (fail-closed or decision points), non-empty output that is not valid
 * JSON, does not parse to a plain object, carries an unrecognized `decision` value, or has a
 * non-boolean `ok` field fails closed with `{ ok: false, error: 'invalid hook JSON response' }`.
 */
export function parseHookJsonResponse(raw: string, strictJson: boolean): HookResult {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: true };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return strictJson ? { ok: false, error: 'invalid hook JSON response' } : { ok: true };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return strictJson ? { ok: false, error: 'invalid hook JSON response' } : { ok: true };
  }
  const record = parsed as Record<string, unknown>;
  const decisionInvalid = record['decision'] !== undefined
    && (typeof record['decision'] !== 'string' || !VALID_HOOK_DECISIONS.has(record['decision']));
  if (decisionInvalid && strictJson) {
    return { ok: false, error: 'invalid hook JSON response' };
  }
  if (record['ok'] !== undefined && typeof record['ok'] !== 'boolean' && strictJson) {
    return { ok: false, error: 'invalid hook JSON response' };
  }
  const result = parsed as HookResult;
  const normalized: HookResult = {
    ...result,
    ok: typeof record['ok'] === 'boolean' ? record['ok'] : true,
  };
  if (decisionInvalid) {
    delete normalized.decision;
  }
  return normalized;
}

/**
 * Run a shell command hook.
 * The event JSON is written to stdin; stdout is parsed as HookResult JSON.
 * When `strictJson` is false and stdout is not valid JSON, returns { ok: true } (fire-and-forget semantics).
 * When `strictJson` is true, non-empty invalid JSON or unrecognized decisions fail closed.
 */
export async function run(
  hook: HookDefinition,
  event: HookEvent,
  options?: HookExecutionOptions & { readonly strictJson?: boolean | undefined },
  cwd?: string,
  strictJson?: boolean,
): Promise<HookResult> {
  const command = hook.command;
  if (!command) {
    return { ok: false, error: 'command hook missing "command" field' };
  }

  const strict = strictJson ?? options?.strictJson ?? false;
  const timeoutSeconds = hookTimeoutSeconds(hook, 'command');
  const timeoutMs = timeoutSeconds * 1000;
  const eventJson = JSON.stringify(event);

  try {
    if (options !== undefined) {
      const result = await runProcess({
        args: ['/bin/sh', '-c', command],
        // In the project whose hooks file it came from (the dispatcher's project), not wherever this process started.
        ...(cwd === undefined ? {} : { cwd }),
        stdin: eventJson,
        timeoutMs,
        ...(options.signal === undefined ? {} : { signal: options.signal }),
        ownedProcessGroup: true,
      });
      options.signal?.throwIfAborted();
      if (result.timedOut) return { ok: false, error: `command hook timed out after ${timeoutSeconds}s` };
      if (result.exitCode !== 0) {
        return {
          ok: false,
          error: `command exited with code ${result.exitCode}${result.stderr ? ': ' + result.stderr.slice(0, 200) : ''}`,
        };
      }
      return parseHookJsonResponse(result.stdout, strict);
    }
    // Its own process group, so a deadline stops the shell and anything it
    // started, which would otherwise keep the output pipes open.
    const groupLeader = process.platform !== 'win32';
    const effectiveCwd = cwd ?? process.cwd();
    const proc = spawnContained({
      argv: ['/bin/sh', '-c', command],
      cwd: effectiveCwd,
      env: process.env,
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'pipe',
      detached: groupLeader,
      origin: 'project',
      sandboxPolicy: 'host',
      containment: {
        boundary: 'host-allowed',
        network: 'on',
        writable: [effectiveCwd],
        reason: 'owner-authored command hook',
      },
    }).child;

    // Write event JSON to stdin then close
    const encoder = new TextEncoder();
    const stdinSink = proc.stdin as import('bun').FileSink;
    stdinSink.write(encoder.encode(eventJson));
    stdinSink.end();

    // The deadline covers the output drain as well as the shell's exit: a
    // grandchild holding a pipe past the shell's own exit is still the hook
    // running.
    let timedOut = false;
    const timer = timeoutMs > 0 ? setTimeout(() => {
      timedOut = true;
      killHookProcess(proc, command, 'timeout', groupLeader);
    }, timeoutMs) : undefined;
    timer?.unref?.();

    // Start draining stdout/stderr concurrently with the exit wait. If we only
    // read after exit, a hook that writes more than the OS pipe buffer (~64KB)
    // blocks on write, the child never exits and `await retainHookWork(proc.exited)` deadlocks
    // until the timeout kills it, discarding the hook's intended output.
    const stdoutPromise = retainHookWork(new Response(proc.stdout as ReadableStream<Uint8Array>).text());
    const stderrPromise = retainHookWork(new Response(proc.stderr as ReadableStream<Uint8Array>).text());

    let exitCode: number;
    let stdout: string;
    let stderr: string;
    try {
      exitCode = await retainHookWork(proc.exited);
      [stdout, stderr] = await Promise.all([stdoutPromise, stderrPromise]);
      clearTimeout(timer);
    } catch (err) {
      clearTimeout(timer);
      killHookProcess(proc, command, 'spawn error', groupLeader);
      // We're abandoning the drains on this path; settle them with a no-op
      // catch so a stream rejection can't surface as an unhandled rejection.
      void stdoutPromise.catch(() => {});
      void stderrPromise.catch(() => {});
      throw err;
    }

    if (timedOut) {
      return { ok: false, error: `command hook timed out after ${timeoutSeconds}s` };
    }

    if (exitCode !== 0) {
      logger.error('command hook exited with non-zero code', {
        command,
        exitCode,
        stderr: stderr.slice(0, 500),
      });
      return {
        ok: false,
        error: `command exited with code ${exitCode}${stderr ? ': ' + stderr.slice(0, 200) : ''}`,
      };
    }

    return parseHookJsonResponse(stdout, strict);
  } catch (err) {
    const message = summarizeError(err);
    const code = err instanceof OwnedProcessGroupUnsupportedError ? err.code : undefined;
    logger.error('command hook error', { command, error: message, ...(code === undefined ? {} : { code }) });
    return { ok: false, error: message, ...(code === undefined ? {} : { code }) };
  }
}

function killHookProcess(proc: Bun.Subprocess, command: string, reason: string, groupLeader: boolean): void {
  try {
    if (groupLeader && proc.pid > 0) process.kill(-proc.pid, 'SIGKILL');
  } catch {
    // The group is already gone; the direct kill below is then a no-op.
  }
  try {
    proc.kill();
  } catch (error) {
    logger.debug('command hook kill failed; process may already be exited', {
      command,
      reason,
      error: summarizeError(error),
    });
  }
}
