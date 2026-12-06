/**
 * Shared helpers, input normalization, environment assembly, output truncation,
 * expectation checking, and progress-file management for the exec tool runtime.
 */
import { lstatSync, mkdirSync, writeFileSync } from 'node:fs';
import { appendFile, rm } from 'node:fs/promises';
import { join, resolve, isAbsolute } from 'node:path';
import { randomUUID } from 'node:crypto';
import { logger } from '../../utils/logger.js';
import { summarizeError } from '../../utils/error-display.js';
import { resolveWritablePath } from '../../utils/path-safety.js';
import { turnWritesNoFile } from './containment.js';
import type { OverflowHandler } from '../shared/overflow.js';
import { DEFAULT_CEILING_TOKENS } from '../../runtime/tools/output-policy.js';
import type { ExecInput, ExecCommandInput, ExecCommandResult } from './schema.js';
import { MAX_CAPTURE_CHARS } from './captured-exec.js';
import {
  appendCapped as appendCappedWithLimit,
  createCappedSink as createCappedSinkWithLimit,
  type CappedSink,
  type CaptureSink,
} from './command-end.js';
import { SANDBOX_RUNTIME_BIN } from './sandbox-runtimes.js';
import { stripDynamicLinkerEnv } from '../../runtime/sandbox/backend.js';
import { withModelCommandMark } from './model-command-mark.js';
import { scrubCredentialEnv, type ResolvedCredentialEnvScrub } from './credential-env.js';
import type { ExecSandboxPlan } from './sandbox.js';
import { SANDBOX_EGRESS_GATEWAY_PREFIX, SANDBOX_EGRESS_SOCKET_PATH } from './egress-proxy.js';

export const DEFAULT_TIMEOUT_MS = 0;
export const PROGRESS_AUTO_THRESHOLD_MS = 30_000;
export const OVERFLOW_SUBDIR = ['.goodvibes', '.overflow'] as const;
export const MAX_PARALLEL_EXEC_COMMANDS = 3;

/**
 * Grace window for draining a killed child's stdout/stderr after a
 * timeout/abort stop before returning regardless. Kept well under the
 * cancellation-latency budget the cooperative-cancellation tests assert
 * (< 5s).
 */
export const POST_STOP_DRAIN_GRACE_MS = 500;

export type { CaptureSink, CappedSink };

export function appendCapped(sink: CaptureSink, chunk: string): void {
  appendCappedWithLimit(sink, chunk, MAX_CAPTURE_CHARS);
}

export function createCappedSink(maxChars: number = MAX_CAPTURE_CHARS, tailWindowChars = 8_000): CappedSink {
  return createCappedSinkWithLimit(maxChars, tailWindowChars);
}

/**
 * Resolve the effective working directory for an exec call.
 *
 * An explicit `working_dir` on the input always wins. Otherwise falls back to
 * `defaultWorkingDirectory`, the session/tool-context working directory,
 * threaded in by the caller (see createExecTool), so a model that omits
 * working_dir still runs in a sensible place instead of failing outright
 * after the user has already approved the call (the approval card's
 * "Directory" line is sourced from the same session working directory
 * independently of this arg, so it was already showing the truth the whole
 * time, see permissions/prompt.ts on the TUI side). Throws only when
 * neither is available, which should not happen in practice since every
 * tool-registration path supplies a defaultWorkingDirectory.
 */
export function requireWorkingDirectory(input: ExecInput, defaultWorkingDirectory?: string): string {
  const defaultDir = defaultWorkingDirectory?.trim();
  const explicit = input.working_dir?.trim();
  if (explicit) {
    if (isAbsolute(explicit)) return explicit;
    return defaultDir ? resolve(defaultDir, explicit) : resolve(explicit);
  }
  if (defaultDir) {
    return isAbsolute(defaultDir) ? defaultDir : resolve(defaultDir);
  }
  throw new Error('exec requires an explicit working_dir');
}

export function normalizeExecInput(input: ExecInput): ExecInput {
  const hasTopLevelWorkingDir = Boolean(input.working_dir?.trim());
  const commandWorkingDir = input.commands[0]?.working_dir?.trim();
  const commandCwd = input.commands[0]?.cwd?.trim();
  const promotedWorkingDir = !hasTopLevelWorkingDir && input.commands.length === 1
    ? commandWorkingDir || commandCwd
    : undefined;
  const commands = input.commands.map((command) => {
    const itemWorkingDir = command.working_dir?.trim();
    const itemCwd = command.cwd?.trim();
    if (itemWorkingDir) {
      if (!hasTopLevelWorkingDir && input.commands.length === 1 && promotedWorkingDir === itemWorkingDir && !itemCwd) {
        return command;
      }
      return { ...command, cwd: itemCwd || itemWorkingDir };
    }
    if (!hasTopLevelWorkingDir && input.commands.length === 1 && promotedWorkingDir === itemCwd) {
      return { ...command, cwd: undefined };
    }
    return command;
  });
  const workingDir = hasTopLevelWorkingDir ? input.working_dir : promotedWorkingDir;
  return { ...input, working_dir: workingDir, commands };
}

/**
 * Each stream's share of the execute result ceiling (the output policy's one
 * owner of ceilings): stdout and stderr of one command together, with room for
 * the result's own fields, stay under it, so a finished command's output is
 * cut and saved once here and not cut again by the policy. Read when a command
 * finishes, not when this module loads: the output policy sits on an import
 * cycle with this module, and in the published build (Node loading the
 * JavaScript) this module can evaluate before the policy's ceilings exist.
 */
export function execStreamMaxChars(): number {
  return Math.floor((DEFAULT_CEILING_TOKENS.execute * 4) * 0.45);
}

export async function truncate(
  overflowHandler: OverflowHandler,
  s: string,
  label: string,
  maxChars: number = execStreamMaxChars(),
): Promise<{ text: string; truncated: boolean }> {
  const result = await overflowHandler.handle(s, { maxChars, label });
  return { text: result.content, truncated: result.overflowRef !== undefined };
}

export function resolveCwd(cwd: string | undefined, workingDirectory: string): string {
  const effective = cwd ?? workingDirectory;
  if (isAbsolute(effective)) return effective;
  return resolve(workingDirectory, effective);
}

export function buildCleanEnv(): Record<string, string> {
  return Object.fromEntries(Object.entries(process.env).filter(([, v]) => v !== undefined)) as Record<string, string>;
}

/**
 * Assemble the credential-scrubbed, sandbox-aware environment for a single
 * non-captured command execution.
 */
export async function buildMergedExecEnv(
  cmdInput: ExecCommandInput,
  scrub: ResolvedCredentialEnvScrub,
  sandboxPlan: ExecSandboxPlan | null,
  sandboxArgvLength: number,
): Promise<{ readonly mergedEnv: Record<string, string>; readonly withheldEnv: string[] }> {
  const egressEnv: Record<string, string> = {};
  if (sandboxPlan?.sandboxed && sandboxPlan.egressProxy) {
    if (sandboxPlan.egressProxy.mode === 'tcp' && sandboxPlan.egressProxy.port !== undefined) {
      const authSegment = sandboxPlan.egressProxy.authToken ? `gv:${sandboxPlan.egressProxy.authToken}@` : '';
      const proxyUrl = `http://${authSegment}127.0.0.1:${sandboxPlan.egressProxy.port}`;
      const gatewayBase = `http://127.0.0.1:${sandboxPlan.egressProxy.port}${SANDBOX_EGRESS_GATEWAY_PREFIX.slice(0, -1)}`;
      egressEnv['HTTP_PROXY'] = proxyUrl;
      egressEnv['HTTPS_PROXY'] = proxyUrl;
      egressEnv['http_proxy'] = proxyUrl;
      egressEnv['https_proxy'] = proxyUrl;
      egressEnv['ALL_PROXY'] = proxyUrl;
      egressEnv['NO_PROXY'] = 'localhost,127.0.0.1,::1';
      egressEnv['no_proxy'] = 'localhost,127.0.0.1,::1';
      egressEnv['GOODVIBES_EGRESS_GATEWAY'] = sandboxPlan.egressProxy.authToken
        ? `${gatewayBase}/${sandboxPlan.egressProxy.authToken}`
        : gatewayBase;
    } else if (sandboxPlan.egressProxy.mode === 'unix') {
      egressEnv['GOODVIBES_EGRESS_SOCKET'] = SANDBOX_EGRESS_SOCKET_PATH;
    }
  }
  // Scrub credential-bearing vars out of the inherited base env, then layer the
  // model-supplied per-command env on top (an explicit per-command opt-in that a
  // withheld var is legitimately wanted). withheld_env reports only names the
  // command did NOT re-provide, by name only, never values.
  const scrubbed = await scrubCredentialEnv(buildCleanEnv(), scrub);
  // Marked last, so the call's own environment cannot clear it: a GoodVibes program it starts knows a model ran it.
  const rawMergedEnv = withModelCommandMark({
    ...scrubbed.env,
    ...(sandboxPlan?.privateTmpDir ? { TMPDIR: sandboxPlan.privateTmpDir, TEMP: sandboxPlan.privateTmpDir, TMP: sandboxPlan.privateTmpDir } : {}),
    ...cmdInput.env,
    ...egressEnv,
  });
  // When spawning through a sandbox wrapper (`bwrap`/`sandbox-exec`), strip dynamic-linker
  // hijack variables so model-supplied `env` (e.g. LD_PRELOAD) cannot hijack the wrapper itself.
  const mergedEnv: Record<string, string> = sandboxArgvLength > 0
    ? Object.fromEntries(
        Object.entries(stripDynamicLinkerEnv(rawMergedEnv)).filter((pair): pair is [string, string] => pair[1] !== undefined),
      )
    : rawMergedEnv;
  if (sandboxPlan?.sandboxed && sandboxPlan.backend === 'bubblewrap' && cmdInput.env?.PATH === undefined) {
    mergedEnv.PATH = `${SANDBOX_RUNTIME_BIN}:${mergedEnv.PATH ?? '/usr/bin:/bin'}`;
  }
  const withheldEnv = scrubbed.withheld.filter((name) => !(cmdInput.env && name in cmdInput.env));
  return { mergedEnv, withheldEnv };
}

export function applyExpectations(
  result: ExecCommandResult,
  expect: ExecCommandInput['expect'] | undefined,
  exitCode: number | null,
): ExecCommandResult {
  if (!expect) return result;

  const failures: string[] = [];
  const { exit_code: expCode, stdout_contains, stderr_contains } = expect;

  if (expCode !== undefined && exitCode !== expCode) failures.push(`exit_code: expected ${expCode}, got ${exitCode}`);
  if (stdout_contains !== undefined && !result.stdout.includes(stdout_contains)) failures.push(`stdout_contains: '${stdout_contains}' not found`);
  if (stderr_contains !== undefined && !result.stderr.includes(stderr_contains)) failures.push(`stderr_contains: '${stderr_contains}' not found`);

  if (failures.length > 0) {
    return { ...result, success: false, expectation_error: failures.join('; ') };
  }

  return result;
}

export function buildTimedOutResult(cmdStr: string, cwd: string | undefined, durationMs: number, progressFile?: string): ExecCommandResult {
  return { cmd: cmdStr, exit_code: null, stdout: '', stderr: '', success: false, timed_out: true, duration_ms: durationMs, cwd, ...(progressFile ? { progress_file: progressFile } : {}) };
}

/** Cooperative cancellation: mirrors buildTimedOutResult's shape for the AbortSignal path. */
export function buildCancelledResult(cmdStr: string, cwd: string | undefined, durationMs: number): ExecCommandResult {
  return { cmd: cmdStr, exit_code: null, stdout: '', stderr: '', success: false, cancelled: true, duration_ms: durationMs, cwd };
}

/**
 * Cooperative cancellation: after a timeout/abort kill the
 * child has already been SIGKILL'd, but a grandchild that inherited the
 * stdout/stderr pipe can hold it open, so reading those streams to EOF may
 * never settle. Awaiting the full IO promise unbounded here could therefore
 * block until the grandchild's own duration elapses (observed as a hang under
 * loaded CI). A cancelled/timed-out result never depends on fully-drained
 * content, so bound the wait to a short grace window and return regardless.
 * The still-pending IO promise is defused so it can never surface as an
 * unhandled rejection; the grace timer is unref'd so it cannot keep the event
 * loop (or a test runner) alive.
 */
export async function drainAfterStop(io: Promise<unknown>, graceMs: number): Promise<void> {
  const settled = io.then(() => undefined, () => undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const grace = new Promise<void>((resolveGrace) => {
    timer = setTimeout(resolveGrace, graceMs);
    timer.unref?.();
  });
  await Promise.race([settled, grace]);
  if (timer) clearTimeout(timer);
}

function getProgressDirectory(workingDirectory: string): string {
  return join(workingDirectory, ...OVERFLOW_SUBDIR);
}

function getProgressFilePath(workingDirectory: string, id: string): string {
  return join(getProgressDirectory(workingDirectory), `${id}-progress.txt`);
}

function isSymlinkPath(candidate: string): boolean {
  try {
    return lstatSync(candidate).isSymbolicLink();
  } catch {
    return false;
  }
}

function assertSafeProgressDir(workingDirectory: string): void {
  const gvDir = join(workingDirectory, OVERFLOW_SUBDIR[0]);
  const overflowDir = getProgressDirectory(workingDirectory);
  if (isSymlinkPath(gvDir) || isSymlinkPath(overflowDir)) {
    throw new Error('Refused to write exec progress file through a symbolic link');
  }
}

function resolveSafeProgressFilePath(workingDirectory: string, id: string): string {
  assertSafeProgressDir(workingDirectory);
  const candidate = getProgressFilePath(workingDirectory, id);
  if (isSymlinkPath(candidate)) {
    throw new Error('Refused to write exec progress file through a symbolic link');
  }
  return resolveWritablePath(candidate, workingDirectory);
}

export interface ProgressFile {
  /** The file, once it exists; undefined before an automatic file is due or when it could not be created. */
  readonly path: string | undefined;
  append(chunk: string): void;
  /** Disarms the automatic-creation timer synchronously; safe to call multiple times or after finish. */
  cancel(): void;
  /** Writes the closing line, waits for queued appends, and removes an automatic file. */
  finish(line: string, keep: boolean): Promise<void>;
}

const NOOP_PROGRESS_FILE: ProgressFile = {
  get path() { return undefined; },
  append() {},
  cancel() {},
  async finish() {},
};

/**
 * The progress file of one command. One the caller asked for (`progress: true`)
 * is created when the command starts; an automatic one only once the command
 * has run past PROGRESS_AUTO_THRESHOLD_MS, seeded with the output captured so
 * far, so a command that finishes sooner touches no file. Appends are queued
 * asynchronously, never a synchronous write per output chunk. A directory that
 * cannot be written costs the caller the progress file, never the command.
 */
export function openProgressFile(cmdStr: string, workingDirectory: string, requested: boolean, outputSoFar: () => string): ProgressFile {
  if (turnWritesNoFile()) return NOOP_PROGRESS_FILE;
  let path: string | undefined;
  let queue: Promise<void> = Promise.resolve();
  const startedAt = new Date().toISOString();
  const create = (): void => {
    if (turnWritesNoFile()) return;
    try {
      const filePath = resolveSafeProgressFilePath(workingDirectory, `${Date.now()}-${randomUUID().slice(0, 8)}`);
      mkdirSync(getProgressDirectory(workingDirectory), { recursive: true, mode: 0o700 });
      assertSafeProgressDir(workingDirectory);
      writeFileSync(filePath, `# Progress: ${cmdStr}\n# Started: ${startedAt}\n${outputSoFar()}`, { encoding: 'utf-8', mode: 0o600 });
      path = filePath;
    } catch (err) {
      logger.warn('exec progress file: could not create it; running without one', { error: summarizeError(err) });
    }
  };
  const enqueue = (write: (filePath: string) => Promise<void>): void => {
    const filePath = path;
    if (filePath === undefined) return;
    queue = queue.then(() => write(filePath)).catch((err: unknown) => {
      logger.warn('exec progress file: write failed', { path: filePath, error: summarizeError(err) });
    });
  };
  let autoTimer: ReturnType<typeof setTimeout> | undefined;
  if (requested) create();
  else {
    autoTimer = setTimeout(create, PROGRESS_AUTO_THRESHOLD_MS);
    autoTimer.unref?.();
  }
  return {
    get path() { return path; },
    append: (chunk) => enqueue((filePath) => appendFile(filePath, chunk)),
    cancel: () => { clearTimeout(autoTimer); },
    async finish(line, keep) {
      clearTimeout(autoTimer);
      enqueue((filePath) => appendFile(filePath, line));
      if (!keep) enqueue((filePath) => rm(filePath, { force: true }));
      await queue;
      if (!keep) path = undefined;
    },
  };
}
