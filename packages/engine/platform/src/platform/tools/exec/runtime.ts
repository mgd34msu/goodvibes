import { assertCurrentExecInvocation, captureCurrentExecWorkspaceConstraint } from '../registry-execution-proof.js';
import { isAnyCapturedExecTool, isCapturedExecTool, registerCapturedExecTool } from '../shared/captured-tool-bindings.js';
import { isInvocationAdmitted, isYoloExecution } from '../../gate/execution-context.js';
import { currentExternalOperationSource } from '../../permissions/external-operation-scope.js';
import { assertProjectionCurrent, captureProjectionStructure, projectionFunction, projectionProperty } from '../input-projection.js';
import { capturedExecUnsupportedOptions, runCapturedCommand, type CapturedExecAuthority } from './captured-exec.js';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import type { Tool } from '../../types/tools.js';
import { canonicalProspectivePath, landingPath } from '../../utils/path-safety.js';
import { EXEC_TOOL_SCHEMA, execCommandText, type ExecInput, type ExecCommandInput, type ExecVerbosity } from './schema.js';
import type { OverflowHandler } from '../shared/overflow.js';
import type { ProcessManager } from '../shared/process-manager.js';
import { executeFileOperations } from './file-ops.js';
import { DEFAULT_VALIDATOR_TIMEOUT_MS, validatorCommand, type ValidatorRunner } from '../shared/validators.js';
import { formatResult } from './result-format.js';
import type { FeatureFlagManager } from '../../runtime/feature-flags/index.js';
import { sleep } from '../../utils/concurrency.js';
import { summarizeError } from '../../utils/error-display.js';
import {
  resolveCredentialEnvScrub,
  type CredentialEnvScrubConfig,
  type ResolvedCredentialEnvScrub,
} from './credential-env.js';
import type { ExecSandboxRuntime } from './sandbox.js';
import type { ExecInteractionRuntime } from './interactive.js';
import { containmentForTurn, type ExecContainmentRequirement } from './containment.js';
import type { ExecRunPolicy } from './policy.js';
import {
  DEFAULT_TIMEOUT_MS,
  normalizeExecInput,
  requireWorkingDirectory,
} from './runtime-helpers.js';
import type { ForegroundProcessControls } from './runtime-foreground.js';
import { executeResolvedCommand, executeResolvedCommands } from './runtime-dispatch.js';

export { computeRetryDelay, isRetryableExecResult, type ExecRetryCategory } from './runtime-retry.js';
export { isCapturedExecTool, isAnyCapturedExecTool };

const decodeCmd = execCommandText;

function realOrResolved(path: string): string {
  const resolved = resolve(path);
  try { return canonicalProspectivePath(resolved); } catch { return resolved; }
}

function isInsideRoot(root: string, candidate: string): boolean {
  const realRoot = realOrResolved(root);
  const resolvedCandidate = resolve(candidate);
  const check = (target: string): boolean => {
    const rel = relative(realRoot, target);
    return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`) && !rel.split(sep).includes('..'));
  };
  try {
    return check(canonicalProspectivePath(resolvedCandidate)) && check(landingPath(resolvedCandidate));
  } catch {
    return false;
  }
}

/**
 * A foreground command leads its own process group, so a timeout or cancel
 * reaches what its shell started (a `cmd &`, a build's workers), not only the
 * shell. PTY runs are spawned elsewhere and keep their controlling terminal.
 */
const FOREGROUND_OWNS_GROUP = process.platform !== 'win32';

function spawnForeground(argv: string[], options: Parameters<typeof Bun.spawn>[1]): ReturnType<typeof Bun.spawn> {
  return Bun.spawn(argv, { ...options, detached: FOREGROUND_OWNS_GROUP } as Parameters<typeof Bun.spawn>[1]);
}

function signalForeground(proc: ReturnType<typeof Bun.spawn>, signal: NodeJS.Signals): void {
  if (FOREGROUND_OWNS_GROUP && Number.isSafeInteger(proc.pid) && proc.pid > 1) {
    try { process.kill(-proc.pid, signal); return; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') return;
    }
  }
  proc.kill(signal);
}

async function stopForeground(proc: ReturnType<typeof Bun.spawn>): Promise<void> {
  signalForeground(proc, 'SIGTERM');
  await sleep(200);
  signalForeground(proc, 'SIGKILL');
}

const FOREGROUND_CONTROLS: ForegroundProcessControls = {
  spawn: (argv, cwd, env) => spawnForeground(
    argv,
    { ...(cwd !== undefined ? { cwd } : {}), env, stdout: 'pipe', stderr: 'pipe' } as Parameters<typeof Bun.spawn>[1],
  ),
  stop: stopForeground,
  signal: signalForeground,
};

/** What a composition states about its exec tool. */
export interface ExecToolOptions {
  readonly capturedInput?: CapturedExecAuthority | undefined;
  readonly featureFlags?: Pick<FeatureFlagManager, 'isEnabled'> | null | undefined;
  readonly overflowHandler?: OverflowHandler | undefined;
  /**
   * Default working directory used when a call omits the top-level
   * working_dir (and no single command supplies one to promote). Callers
   * register this tool with the session/project working directory they
   * already have in hand (see tools/index.ts registerAllTools) so the
   * parameter stays genuinely optional for the model instead of a
   * mandatory-in-practice field that fails a call after the user has
   * already approved it.
   */
  readonly defaultWorkingDirectory?: string | undefined;
  /**
   * Credential-bearing env-var scrub applied to every spawned command's
   * environment. Enabled by default (see resolveCredentialEnvScrub). Consumers
   * wire their `permissions.exec.*` config through here; the withheld names are
   * reported on each ExecCommandResult (`withheld_env`) by name only. A function
   * is read at each run, so a changed setting applies to the next command.
   */
  readonly credentialEnvScrub?: CredentialEnvScrubConfig | (() => CredentialEnvScrubConfig) | undefined;
  /**
   * Per-command exec sandbox wiring. When present AND active (gate on,
   * config enabled, host provides a boundary), each foreground command runs
   * inside a bwrap boundary and its result carries sandbox metadata. Omitted or
   * inactive → every command runs the unchanged non-sandboxed path.
   */
  readonly sandbox?: ExecSandboxRuntime | null | undefined;
  /**
   * PTY prompt-answer wiring. When present AND the host has a PTY backend,
   * prompt-prone / explicitly-interactive commands run under a PTY and
   * detected prompts ride the approval machinery through its seam. Omitted
   * or unavailable → every command runs the unchanged pipe-based path.
   */
  readonly interaction?: ExecInteractionRuntime | null | undefined;
  /**
   * Whether this composition REQUIRES the exec boundary (containment.ts).
   * Omitted ⇒ `host-allowed`: no boundary means the command runs on the host
   * with the self-labelling note, exactly as before. A hosted conversational
   * turn passes `required`, so an absent boundary refuses instead.
   */
  readonly containment?: ExecContainmentRequirement | null | undefined;
}

/** A fixed scrub is resolved once; a source is read at each run. */
function scrubSource(config: ExecToolOptions['credentialEnvScrub']): () => ResolvedCredentialEnvScrub {
  if (typeof config === 'function') return () => resolveCredentialEnvScrub(config());
  const fixed = resolveCredentialEnvScrub(config);
  return () => fixed;
}

function prepareExecRun(options: ExecToolOptions): {
  readonly overflowHandler: OverflowHandler;
  readonly featureFlags: Pick<FeatureFlagManager, 'isEnabled'> | null;
  /** The scrub for one run: read from its source when the run starts. */
  readonly credentialEnvScrub: () => ResolvedCredentialEnvScrub;
  readonly policy: ExecRunPolicy;
} {
  if (!options.overflowHandler) {
    throw new Error('createExecTool requires an explicit overflowHandler');
  }
  return {
    overflowHandler: options.overflowHandler,
    featureFlags: options.featureFlags ?? null,
    credentialEnvScrub: scrubSource(options.credentialEnvScrub),
    policy: {
      capturedInput: options.capturedInput ? Object.freeze({ ...options.capturedInput, dependencyInputs: options.capturedInput.dependencyInputs ? Object.freeze([...options.capturedInput.dependencyInputs]) : undefined }) : undefined,
      sandbox: options.sandbox ?? null,
      interaction: options.interaction ?? null,
      containment: options.containment ?? null,
      workspaceRoot: options.defaultWorkingDirectory?.trim() || undefined,
    },
  };
}

const shellWord = (part: string): string => `'${part.replace(/'/g, `'\\''`)}'`;

/**
 * The validator runner of a composition whose exec tool runs on this process:
 * each validator's fixed command (shared/validators.ts) goes through the same
 * path as an exec command, so the sandbox plan, the containment decision, the
 * credential scrub and the working-directory check apply unchanged. A session
 * that requires the boundary and has none gets the containment refusal as the
 * validator's failure; nothing runs on the host.
 */
export function createExecValidatorRunner(processManager: ProcessManager, options: ExecToolOptions): ValidatorRunner {
  const { overflowHandler, featureFlags, credentialEnvScrub, policy } = prepareExecRun(options);
  return async (name, cwd, execution) => {
    execution?.assertCurrent();
    const command = validatorCommand(name).map(shellWord).join(' ');
    const timeoutMs = execution?.timeoutMs ?? DEFAULT_VALIDATOR_TIMEOUT_MS;
    const result = await executeResolvedCommand(FOREGROUND_CONTROLS, processManager, overflowHandler, featureFlags, command,
      { cmd: command, timeout_ms: timeoutMs, progress: false, interactive: false }, cwd, timeoutMs, credentialEnvScrub(),
      { ...policy, ...(execution ? { assertCurrent: execution.assertCurrent } : {}) }, execution?.signal);
    const stopped = result.timed_out ? `Validator '${name}' timed out after ${timeoutMs}ms and was killed`
      : result.cancelled ? `Validator '${name}' was cancelled and killed` : undefined;
    return {
      validator: name,
      passed: result.success,
      exitCode: result.exit_code ?? -1,
      stdout: result.stdout,
      stderr: stopped ? `${stopped}\n${result.stderr}`.trimEnd() : result.stderr,
    };
  };
}

export function createExecTool(
  processManager: ProcessManager,
  options: ExecToolOptions = {},
): Tool {
  const { overflowHandler, featureFlags, credentialEnvScrub, policy } = prepareExecRun(options);

  const tool: Tool = {
    definition: {
      name: 'exec',
      activity: { doing: 'Running', did: 'ran', object: 'a command', objects: 'commands' },
      // Sent in full on every model request (see ToolDefinition.core).
      core: true,
      description:
        'Execute shell commands. Supports batch, parallel, background, retry, timeout,'
        + ' expectation-checking, until-pattern, and pre-command file operations.',
      parameters: EXEC_TOOL_SCHEMA,
      sideEffects: ['exec', 'read_fs', 'write_fs'],
      // In a turn on someone else's input its commands run inside the real sandbox boundary or not at all
      // (containmentForTurn, applied at every command and file operation below; a captured run is that boundary). Only
      // where such a boundary exists (a captured run, or the sandbox wired and available on this host) is that turn's
      // command admitted to be decided; with none it is refused at admission, before anyone is asked (gate/classify.ts).
      heldToBoundary: options.capturedInput !== undefined || (options.sandbox?.featureEnabled === true && options.sandbox.availability.available === true),
      concurrency: 'serial',
      supportsProgress: true,
      supportsStreamingOutput: true,
    },

    async execute(args: Record<string, unknown>, opts?: { readonly signal?: AbortSignal | undefined }) {
      let signal: AbortSignal | undefined;
      try {
        const rawYolo = isYoloExecution() && !isInvocationAdmitted('exec', args);
        const rawCallerCurrent = rawYolo && opts !== undefined
          ? projectionFunction<() => void>(projectionProperty(opts, 'assertCurrent')) : undefined;
        if (rawYolo) args = captureProjectionStructure(args);
        const lifecycleSignal = policy.capturedInput?.signal;
        const parentSignal = rawYolo ? currentExternalOperationSource()?.signal : undefined;
        const callerSignal = opts?.signal;
        const signals = [lifecycleSignal, parentSignal, callerSignal].filter((candidate): candidate is AbortSignal => candidate !== undefined);
        signal = signals.length > 1 ? AbortSignal.any(signals) : signals[0];
        signal?.throwIfAborted();
        const assertCurrent = () => {
          signal?.throwIfAborted();
          if (rawYolo) {
            if (!isYoloExecution()) throw new Error('Execution mode changed during raw command invocation');
            assertProjectionCurrent(rawCallerCurrent);
          } else assertCurrentExecInvocation(args, opts);
        };
        assertCurrent();
        const onProgress = opts === undefined ? undefined : projectionFunction<() => void>(projectionProperty(opts, 'onProgress'));
        const executionPolicy = { ...policy, assertCurrent, ...(onProgress ? { onProgress } : {}),
          assertWorkspaceCurrent: rawYolo ? undefined : captureCurrentExecWorkspaceConstraint(args, opts) };
        if (!Array.isArray(args['commands']) || (args['commands'] as unknown[]).length === 0) {
          return { success: false, error: 'commands must be a non-empty array' };
        }
        if (policy.capturedInput) {
          const unsupported = capturedExecUnsupportedOptions(args);
          if (unsupported.length > 0) return {
            success: false,
            error: 'Captured exec does not support stdin/input options; use a shell pipe or an authorized input file.',
            output: JSON.stringify({ denied: true, captured_exec_unsupported_options: unsupported }),
          };
        }
        const input = normalizeExecInput(args as unknown as ExecInput);
        const workingDirectory = requireWorkingDirectory(input, options.defaultWorkingDirectory);
        const verbosity: ExecVerbosity = (input.verbosity as ExecVerbosity) ?? 'standard';
        const globalTimeout = input.timeout_ms ?? DEFAULT_TIMEOUT_MS;
        const failFast = input.fail_fast === true || input.stop_on_error === true;
        const workspaceRoot = resolve(policy.workspaceRoot ?? options.defaultWorkingDirectory ?? process.cwd());
        const resolvedWorkingDir = resolve(workingDirectory);

        // Decoded first: an entry that cannot be read must stop the call before any file operation changes the tree.
        const resolvedCmds: Array<{ cmdStr: string; cmdInput: ExecCommandInput }> = [];
        for (const cmdInput of input.commands) {
          let cmdStr: string;
          try {
            cmdStr = decodeCmd(cmdInput);
          } catch (err) {
            const msg = summarizeError(err);
            return { success: false, error: msg };
          }
          resolvedCmds.push({ cmdStr, cmdInput });
        }

        let fileOperations: Awaited<ReturnType<typeof executeFileOperations>>;
        if (policy.capturedInput && input.file_ops?.length) {
          let capturedOperations: Awaited<ReturnType<typeof executeFileOperations>> | undefined;
          const applied = await runCapturedCommand(policy.capturedInput, ':', {}, workingDirectory, globalTimeout, signal,
            'disabled', {}, { beforeSpawn: assertCurrent, beforePublish: assertCurrent, fileOps: input.file_ops.map((operation) => ({ ...operation,
              source: resolve(resolvedWorkingDir, operation.source),
              ...(operation.destination ? { destination: resolve(resolvedWorkingDir, operation.destination) } : {}),
            })), onFileOperations: (result) => { capturedOperations = result; } });
          if (applied.denied || applied.cancelled || applied.timed_out || !capturedOperations)
            return { success: false, error: applied.stderr || 'Captured file operations did not complete.' };
          fileOperations = capturedOperations;
        } else if (input.file_ops?.length) {
          if (!isInsideRoot(workspaceRoot, resolvedWorkingDir)) {
            return {
              success: false,
              error: `file_ops refused: working_dir '${workingDirectory}' is outside this session's project root '${workspaceRoot}'. Nothing was changed. Use a working_dir inside the project root.`,
            };
          }
          // These operations run on the host with plain file calls, outside the
          // boundary, so a session that requires containment or has the exec sandbox
          // enabled cannot have them.
          const fileOpsContainment = containmentForTurn(policy.containment);
          const sandboxActive = policy.sandbox?.featureEnabled === true && policy.sandbox.config.enabled === true;
          if (fileOpsContainment?.posture === 'required' || sandboxActive) {
            const why = fileOpsContainment?.posture === 'required'
              ? `this session requires containment (${fileOpsContainment.reason})`
              : 'the exec sandbox is enabled';
            return {
              success: false,
              error: `file_ops refused: they run on the host, outside the exec boundary, and ${why}. Nothing was changed. Run the equivalent commands (cp, mv, rm) in the boundary instead.`,
            };
          }
          const resolvedFileOps = input.file_ops.map((operation) => ({
            ...operation,
            source: resolve(resolvedWorkingDir, operation.source),
            ...(operation.destination !== undefined ? { destination: resolve(resolvedWorkingDir, operation.destination) } : {}),
          }));
          fileOperations = await executeFileOperations(resolvedFileOps, workspaceRoot, undefined, assertCurrent);
        } else {
          fileOperations = { fileOpResults: [] };
        }
        const { fileOpResults, fileOpError, fileOpFailedIndex, fileOpWarnings } = fileOperations;
        signal?.throwIfAborted();
        if (fileOpError) {
          const total = input.file_ops?.length ?? 0;
          const applied = fileOpResults.length;
          return {
            success: false,
            error: `${fileOpError} (${applied} of ${total} file_ops applied before it; no commands were run${applied > 0 ? '; the applied operations are listed in output and were not undone' : ''})`,
            // The operations that already happened, so a retry does not repeat them.
            output: JSON.stringify({ file_ops: fileOpResults, failed_op_index: fileOpFailedIndex, commands_run: false }),
            ...(fileOpWarnings && fileOpWarnings.length > 0 ? { warnings: fileOpWarnings } : {}),
          };
        }

        const results = await executeResolvedCommands(
          FOREGROUND_CONTROLS,
          processManager,
          overflowHandler,
          featureFlags,
          resolvedCmds,
          input.parallel === true,
          workingDirectory,
          globalTimeout,
          failFast,
          credentialEnvScrub(),
          executionPolicy,
          signal,
        );
        const formatted = results.map((r) => formatResult(r, verbosity));
        const allSuccess = results.every((r) => r.success);
        const responseData: Record<string, unknown> = formatted.length === 1 ? { ...formatted[0] } : { commands: formatted, total: formatted.length };
        if (fileOpResults.length > 0) responseData.file_ops = fileOpResults;
        if (fileOpWarnings && fileOpWarnings.length > 0) responseData.warnings = fileOpWarnings;

        // Populate a top-level error summary on failure so any consumer keying off
        // `.error` alone (not just `.output`) still gets a coherent signal, the
        // per-command diagnostics remain in `output` in full.
        const failed = results.filter((r) => !r.success);
        const errorSummary = failed.length > 0
          ? `${failed.length} of ${results.length} command(s) failed: `
            + failed.map((r) => `'${r.cmd}'${r.skipped ? ' (skipped)' : ` exit ${r.exit_code}${r.timed_out ? ' (timed out)' : r.cancelled ? ' (cancelled)' : ''}`}`).join('; ')
          : undefined;

        if (signal?.aborted) {
          // Same cancellation markers as before, now with the batch's results.
          responseData.cancelled = true;
          return { success: false, cancelled: true, output: JSON.stringify(responseData), error: 'cancelled by user',
            ...(fileOpWarnings && fileOpWarnings.length > 0 ? { warnings: fileOpWarnings } : {}) };
        }
        return {
          success: allSuccess,
          output: JSON.stringify(responseData),
          ...(errorSummary ? { error: errorSummary } : {}),
          ...(fileOpWarnings && fileOpWarnings.length > 0 ? { warnings: fileOpWarnings } : {}),
        };
      } catch (err) {
        if (signal?.aborted) {
          // Older exec consumers read cancellation from the serialized output.
          // Admission may stop before arguments are read or a command starts,
          // so retain that marker without inventing command or retry facts.
          return { success: false, cancelled: true, output: JSON.stringify({ cancelled: true }), error: 'cancelled by user' };
        }
        const message = summarizeError(err);
        return { success: false, error: message };
      }
    },
  };
  if (policy.capturedInput) registerCapturedExecTool(tool, policy.capturedInput.authority);
  return tool;
}
