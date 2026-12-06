/**
 * Per-command and batch execution dispatch for the exec tool runtime:
 * AST guard, sandbox plan resolution, escalation brokering, interactive PTY,
 * until-pattern, progress, standard foreground, background, and retry routing.
 */
import { rmSync } from 'node:fs';
import type { OverflowHandler } from '../shared/overflow.js';
import type { ProcessManager } from '../shared/process-manager.js';
import type { FeatureFlagManager } from '../../runtime/feature-flags/index.js';
import { mapWithConcurrency } from '../../utils/concurrency.js';
import type { ExecCommandInput, ExecCommandResult } from './schema.js';
import { guardExecCommand, formatDenialResponse } from './ast-guard.js';
import { MODEL_COMMAND_MARK } from './model-command-mark.js';
import { withSandboxRuntimes } from './sandbox-runtimes.js';
import { startCapturedBackground } from './captured-exec-background.js';
import { runCapturedCommand } from './captured-exec.js';
import { scrubCredentialEnv, type ResolvedCredentialEnvScrub } from './credential-env.js';
import {
  attachSandboxMeta,
  brokerSandboxEscalation,
  copySandboxNeedsTruth,
  recordSandboxNeedsExecutionTruth,
  resolveRuntimeSandboxPlan,
  type ExecSandboxPlan,
  type SandboxEscalationPermit,
} from './sandbox.js';
import {
  runInteractiveCommand,
  shouldRerunUnderPty,
  shouldRunInteractive,
  terminalRequiredNote,
} from './interactive.js';
import { turnWritesNoFile } from './containment.js';
import {
  backgroundContainmentRefusal,
  containmentRefusal,
  sandboxWorkspaceRefusal,
  type ExecRunPolicy,
} from './policy.js';
import {
  MAX_PARALLEL_EXEC_COMMANDS,
  PROGRESS_AUTO_THRESHOLD_MS,
  applyExpectations,
  buildCancelledResult,
  buildCleanEnv,
  buildMergedExecEnv,
  resolveCwd,
  truncate,
} from './runtime-helpers.js';
import { runWithRetry } from './runtime-retry.js';
import {
  runCommandWithProgress,
  runStandardForeground,
  type ForegroundProcessControls,
} from './runtime-foreground.js';
import { runUntil } from './runtime-until.js';

async function spawnBackground(
  processManager: ProcessManager,
  cmd: string,
  cwd: string | undefined,
  env: Record<string, string> | undefined,
  scrub: ResolvedCredentialEnvScrub,
  signal?: AbortSignal,
  beforeSpawn?: () => void,
): Promise<ExecCommandResult> {
  return processManager.spawn(cmd, cwd, env, { credentialEnvScrub: scrub, beforeSpawn, ...(signal === undefined ? {} : { signal }) });
}

function handleBgSpecialCommand(processManager: ProcessManager, cmd: string): Promise<ExecCommandResult | null> {
  return processManager.handleCommandAsync(cmd);
}

async function runAdmittedCommand(
  controls: ForegroundProcessControls,
  processManager: ProcessManager,
  overflowHandler: OverflowHandler,
  _featureFlags: Pick<FeatureFlagManager, 'isEnabled'> | null,
  cmdStr: string,
  cmdInput: ExecCommandInput,
  workingDirectory: string,
  globalTimeout: number,
  scrub: ResolvedCredentialEnvScrub,
  policy: ExecRunPolicy,
  sandboxPlan: ExecSandboxPlan | null,
  beforeSpawn: () => void,
  signal?: AbortSignal,
  assertOwnerCurrent?: () => void,
  deferPrivateTmpCleanup?: (completion: Promise<unknown>) => void,
): Promise<ExecCommandResult> {
  if (policy.capturedInput) {
    // Preserve the existing trusted exec policy's network decision. Captured
    // filesystem authority neither grants network access nor vetoes a grant.
    const plan = sandboxPlan;
    const scrubbed = await scrubCredentialEnv(buildCleanEnv(), scrub);
    signal?.throwIfAborted();
    scrubbed.env[MODEL_COMMAND_MARK] = '1';
    const withheld = scrubbed.withheld.filter((name) => !(cmdInput.env && name in cmdInput.env));
    const network = !plan || plan.network === 'enabled' ? 'enabled' : 'disabled';
    const interactive = shouldRunInteractive(policy.interaction, cmdInput);
    const result = cmdInput.background || (cmdInput.until && !cmdInput.until.kill_after)
      ? await startCapturedBackground(processManager, policy.capturedInput, cmdStr, cmdInput, workingDirectory, cmdInput.timeout_ms ?? globalTimeout, signal, network, scrubbed.env, beforeSpawn, policy.assertWorkspaceCurrent)
      : await runCapturedCommand(policy.capturedInput, cmdStr, cmdInput, workingDirectory, cmdInput.timeout_ms ?? globalTimeout, signal, network, scrubbed.env, { beforeSpawn, beforePublish: policy.assertCurrent, ...(interactive && policy.interaction ? { interaction: policy.interaction } : {}) });
    if (!result.denied) {
      const out = await truncate(overflowHandler, result.stdout, 'stdout');
      const err = await truncate(overflowHandler, result.stderr, 'stderr');
      result.stdout = out.text; result.stderr = err.text;
      result.stdout_truncated = out.truncated; result.stderr_truncated = err.truncated;
    }
    return withheld.length > 0 ? { ...result, withheld_env: withheld } : result;
  }
  const interaction = policy.interaction;
  // The catastrophic reading is the permission gate's, made before this runtime
  // runs; the exec tool does not read it again.
  const cwd = resolveCwd(cmdInput.cwd, workingDirectory);
  const timeoutMs = cmdInput.timeout_ms ?? globalTimeout;
  const sandboxArgv = sandboxPlan?.sandboxed
    ? [...sandboxPlan.argvPrefix, ...(sandboxPlan.egressProxy?.bridgeArgv ?? [])]
    : [];
  const { mergedEnv, withheldEnv } = await buildMergedExecEnv(cmdInput, scrub, sandboxPlan, sandboxArgv.length);
  const attachWithheld = (result: ExecCommandResult): ExecCommandResult => {
    recordSandboxNeedsExecutionTruth(sandboxPlan, result);
    const tty = !result.pty && !result.success && !result.tty_note ? terminalRequiredNote(result.stderr) : undefined;
    const withMeta = attachSandboxMeta(tty ? { ...result, tty_note: tty } : result, sandboxPlan);
    return withheldEnv.length > 0 ? { ...withMeta, withheld_env: withheldEnv } : withMeta;
  };
  const startTime = Date.now();

  // PTY prompt-answer path: prompt-prone or explicitly-interactive commands
  // run under a PTY nested INSIDE the sandbox argv (the boundary, when active,
  // wraps the PTY allocation). Detected prompts ride the approval machinery
  // via the interaction seam; the runner + detection live in interactive.ts.
  if (shouldRunInteractive(interaction, cmdInput)) {
    const rawPty = await runInteractiveCommand({
      cmdStr, cwd, env: mergedEnv, timeoutMs, startTime, sandboxArgv,
      interaction: interaction!, signal, beforeSpawn,
    });
    const stdoutResult = await truncate(overflowHandler, rawPty.stdout, 'stdout');
    const stderrResult = await truncate(overflowHandler, rawPty.stderr, 'stderr');
    const boundedPty: ExecCommandResult = {
      ...rawPty,
      stdout: stdoutResult.text,
      stderr: stderrResult.text,
      ...(stdoutResult.truncated ? { stdout_truncated: true } : {}),
      ...(stderrResult.truncated ? { stderr_truncated: true } : {}),
    };
    const checkedPty = boundedPty.timed_out || boundedPty.cancelled || boundedPty.denied || boundedPty.prompt_declined
      ? boundedPty
      : applyExpectations(boundedPty, cmdInput.expect, boundedPty.exit_code);
    return attachWithheld(checkedPty);
  }

  // The reading, isolated matcher and child share this invocation's lifetime.
  if (cmdInput.until) {
    return attachWithheld(await runUntil({
      controls,
      processManager,
      overflowHandler,
      cmdStr,
      cmdInput,
      cwd,
      env: mergedEnv,
      timeoutMs,
      startTime,
      sandboxArgv,
      beforeSpawn,
      signal,
      assertOwnerCurrent: assertOwnerCurrent ?? policy.assertCurrent,
      deferPrivateTmpCleanup,
    }));
  }

  const useProgress = !turnWritesNoFile() && (
    cmdInput.progress === true
    || (cmdInput.progress !== false && (timeoutMs === 0 || timeoutMs > PROGRESS_AUTO_THRESHOLD_MS))
  );
  if (useProgress) {
    // An automatic progress file only serves a caller polling a long run: it
    // is created once the run passes the threshold and removed when it ends.
    // One the caller asked for with `progress: true` is created at once and kept.
    return attachWithheld(await runCommandWithProgress({
      controls,
      overflowHandler,
      cmdStr,
      cmdInput,
      workingDirectory,
      cwd,
      mergedEnv,
      timeoutMs,
      startTime,
      sandboxArgv,
      signal,
      beforeSpawn,
      onProgress: policy.onProgress,
      progressRequested: cmdInput.progress === true,
    }));
  }

  return attachWithheld(await runStandardForeground({
    controls,
    overflowHandler,
    cmdStr,
    cmdInput,
    cwd,
    mergedEnv,
    timeoutMs,
    startTime,
    sandboxArgv,
    signal,
    beforeSpawn,
    onProgress: policy.onProgress,
  }));
}

async function runCommand(
  controls: ForegroundProcessControls,
  processManager: ProcessManager,
  overflowHandler: OverflowHandler,
  featureFlags: Pick<FeatureFlagManager, 'isEnabled'> | null,
  cmdStr: string,
  cmdInput: ExecCommandInput,
  workingDirectory: string,
  globalTimeout: number,
  scrub: ResolvedCredentialEnvScrub,
  policy: ExecRunPolicy,
  signal?: AbortSignal,
): Promise<ExecCommandResult> {
  // The command and policy are this call's own values; the signal and the invocation check say whether it is still wanted.
  const assertCurrent = () => { signal?.throwIfAborted(); policy.assertCurrent?.(); };
  const cwd = resolveCwd(cmdInput.cwd, workingDirectory);
  // A turn on someone else's input: its project read-only, none of the owner's writable extras (containment.ts).
  const resolved = await resolveRuntimeSandboxPlan(policy.sandbox, cmdStr, workingDirectory, cwd, {
    signal,
    assertCurrent,
    allocateRunResources: !policy.capturedInput,
  }, !policy.capturedInput && turnWritesNoFile());
  let plan: ExecSandboxPlan | null = resolved;
  let admission: SandboxEscalationPermit | undefined;
  let privateTmpHandedOff = false;
  const deferPrivateTmpCleanup = (completion: Promise<unknown>): void => {
    const tmpDir = plan?.privateTmpDir;
    const egressProxy = plan?.egressProxy ?? resolved?.egressProxy;
    if (!tmpDir && !egressProxy) return;
    privateTmpHandedOff = true;
    const cleanup = (): void => {
      if (tmpDir) {
        try { rmSync(tmpDir, { recursive: true, force: true }); } catch { /* best-effort temp cleanup */ }
      }
      if (egressProxy) {
        void egressProxy.close().catch(() => {});
      }
    };
    void completion.then(cleanup, cleanup);
  };
  try {
    plan = resolved && !policy.capturedInput ? withSandboxRuntimes(resolved, workingDirectory) : resolved;
    if (resolved && plan && plan !== resolved) copySandboxNeedsTruth(resolved, plan);
    assertCurrent();
    if (!policy.capturedInput) {
      const uncontained = containmentRefusal(policy, cmdStr, plan);
      if (uncontained) return attachSandboxMeta(uncontained, plan);
      const outside = sandboxWorkspaceRefusal(policy, cmdStr, plan, workingDirectory);
      if (outside) return attachSandboxMeta(outside, plan);
    }
    const escalation = await brokerSandboxEscalation(policy.sandbox, plan, cmdStr, cwd, { signal, assertCurrent });
    if (escalation && 'deniedEscalations' in escalation) return attachSandboxMeta({
      cmd: cmdStr, exit_code: null, stdout: '', success: false, denied: true,
      stderr: `Sandbox escalation denied: ${escalation.deniedEscalations.join('; ')}`,
    }, plan);
    admission = escalation?.admission;
    let spawned = false;
    const beforeSpawn = () => {
      assertCurrent();
      if (spawned) throw new Error('Exec spawn admission already consumed');
      admission?.claim();
      spawned = true;
    };
    const executionSignal = admission ? AbortSignal.any([admission.signal, ...(signal ? [signal] : [])]) : signal;
    const started = Date.now();
    const result = await runAdmittedCommand(controls, processManager, overflowHandler, featureFlags, cmdStr, cmdInput, workingDirectory, globalTimeout, scrub, policy, plan, beforeSpawn, executionSignal, assertCurrent, deferPrivateTmpCleanup);
    // A piped `sudo`/`doas`/`su` that failed before running anything, only because it needed a terminal,
    // runs once more under the PTY, where its prompt reaches the owner. Any other command is returned
    // with the note to rerun it with interactive: true, never repeated unasked. Not after an escalation:
    // that approval covered one run (so the rerun's spawn guard is the invocation check alone, which is
    // all `beforeSpawn` holds without one). The rerun gets what is left of the command's timeout.
    if (policy.capturedInput || admission || !shouldRerunUnderPty(policy.interaction, cmdInput, result, cmdStr)) return result;
    const budget = cmdInput.timeout_ms ?? globalTimeout;
    const remaining = budget > 0 ? budget - (Date.now() - started) : 0;
    if (budget > 0 && remaining <= 0) return result;
    const rerun = await runAdmittedCommand(controls, processManager, overflowHandler, featureFlags, cmdStr, { ...cmdInput, interactive: true, timeout_ms: remaining }, workingDirectory, globalTimeout, scrub, policy, plan, assertCurrent, executionSignal, assertCurrent, deferPrivateTmpCleanup);
    return { ...rerun, warnings: [...(rerun.warnings ?? []), 'The piped run failed because the command needed a terminal, so it was run again under one.'] };
  } finally {
    admission?.close();
    const tmpDir = plan?.privateTmpDir ?? resolved?.privateTmpDir;
    const egressProxy = plan?.egressProxy ?? resolved?.egressProxy;
    if (!privateTmpHandedOff) {
      if (tmpDir) {
        try { rmSync(tmpDir, { recursive: true, force: true }); } catch { /* best-effort temp cleanup */ }
      }
      if (egressProxy) {
        try { await egressProxy.close(); } catch { /* best-effort proxy cleanup */ }
      }
    }
  }
}

export async function executeResolvedCommand(
  controls: ForegroundProcessControls,
  processManager: ProcessManager,
  overflowHandler: OverflowHandler,
  featureFlags: Pick<FeatureFlagManager, 'isEnabled'> | null,
  cmdStr: string,
  cmdInput: ExecCommandInput,
  workingDirectory: string,
  globalTimeout: number,
  scrub: ResolvedCredentialEnvScrub,
  policy: ExecRunPolicy,
  signal?: AbortSignal,
): Promise<ExecCommandResult> {
  // Everything below is judged HERE, and not inside runCommand: foreground,
  // retried, interactive, and detached paths all pass through this single gate.
  signal?.throwIfAborted();
  const guardResult = await guardExecCommand(cmdStr, featureFlags, signal);
  if (!guardResult.allowed) {
    const denial = formatDenialResponse(guardResult, cmdStr);
    return {
      cmd: cmdStr,
      exit_code: null,
      stdout: '',
      stderr: denial.denial_reason as string ?? 'Command denied by policy',
      success: false,
      denied: true,
      denial_detail: denial,
    };
  }

  policy.assertCurrent?.();
  const runOnce = () => runCommand(controls, processManager, overflowHandler, featureFlags, cmdStr, cmdInput, workingDirectory, globalTimeout, scrub, policy, signal);
  // A captured command never reaches the host ProcessManager's special commands.
  if (policy.capturedInput) {
    const backgroundResult = await processManager.handleOwnedBoundaryCommand(cmdStr, policy.capturedInput.authority);
    if (backgroundResult) return backgroundResult;
    return cmdInput.background ? runOnce() : runWithRetry(cmdStr, cmdInput, runOnce, signal);
  }
  const bgSpecial = await handleBgSpecialCommand(processManager, cmdStr);
  if (bgSpecial) return bgSpecial;
  if (cmdInput.background) {
    // Background processes intentionally outlive this tool call and are not
    // sandboxed; a composition requiring containment refuses them here (policy.ts).
    const uncontainable = backgroundContainmentRefusal(policy, cmdStr);
    if (uncontainable) return uncontainable;
    return spawnBackground(processManager, cmdStr, resolveCwd(cmdInput.cwd, workingDirectory), cmdInput.env, scrub, signal, policy.assertCurrent);
  }
  return runWithRetry(cmdStr, cmdInput, runOnce, signal);
}

export async function executeResolvedCommands(
  controls: ForegroundProcessControls,
  processManager: ProcessManager,
  overflowHandler: OverflowHandler,
  featureFlags: Pick<FeatureFlagManager, 'isEnabled'> | null,
  resolvedCmds: Array<{ cmdStr: string; cmdInput: ExecCommandInput }>,
  parallel: boolean,
  workingDirectory: string,
  globalTimeout: number,
  failFast: boolean,
  scrub: ResolvedCredentialEnvScrub,
  policy: ExecRunPolicy,
  signal?: AbortSignal,
): Promise<ExecCommandResult[]> {
  const skipped = (cmdStr: string, reason: string): ExecCommandResult => ({ cmd: cmdStr, exit_code: null, stdout: '', stderr: '', success: false, skipped: true, skipped_reason: reason });
  // A cancel settles the command it interrupts as cancelled and leaves every
  // finished command's result in place; nothing already done is dropped.
  const runOne = async (cmdStr: string, cmdInput: ExecCommandInput): Promise<ExecCommandResult> => {
    if (signal?.aborted) return skipped(cmdStr, 'cancelled');
    const startedAt = Date.now();
    try {
      return await executeResolvedCommand(controls, processManager, overflowHandler, featureFlags, cmdStr, cmdInput, workingDirectory, globalTimeout, scrub, policy, signal);
    } catch (error) {
      if (!signal?.aborted) throw error;
      return buildCancelledResult(cmdStr, undefined, Date.now() - startedAt);
    }
  };
  if (parallel) {
    return mapWithConcurrency(
      resolvedCmds,
      MAX_PARALLEL_EXEC_COMMANDS,
      ({ cmdStr, cmdInput }) => runOne(cmdStr, cmdInput),
    );
  }

  const results: ExecCommandResult[] = [];
  let stoppedBy: string | undefined;
  for (const { cmdStr, cmdInput } of resolvedCmds) {
    if (signal?.aborted) {
      results.push(skipped(cmdStr, 'cancelled'));
      continue;
    }
    if (stoppedBy !== undefined) {
      results.push(skipped(cmdStr, `earlier command failed: ${stoppedBy}`));
      continue;
    }

    const result = await runOne(cmdStr, cmdInput);
    results.push(result);
    if (failFast && !result.success) {
      stoppedBy = cmdStr;
    }
  }

  return results;
}
