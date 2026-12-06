/**
 * Foreground command runners (standard piped and progress-file-backed) for the
 * exec tool runtime. Process creation is injected from `runtime.ts` so all
 * spawn sites remain inside the reviewed boundary file.
 */
import { logger } from '../../utils/logger.js';
import { summarizeError } from '../../utils/error-display.js';
import type { OverflowHandler } from '../shared/overflow.js';
import type { ProcessManager } from '../shared/process-manager.js';
import { EndMarkReader, leftRunningNote, newEndMark, readToEndMark, withEndMark } from './command-end.js';
import type { ExecCommandInput, ExecCommandResult } from './schema.js';
import {
  POST_STOP_DRAIN_GRACE_MS,
  appendCapped,
  applyExpectations,
  buildCancelledResult,
  buildTimedOutResult,
  drainAfterStop,
  openProgressFile,
  truncate,
  type CaptureSink,
} from './runtime-helpers.js';

export type ForegroundProcess = Parameters<ProcessManager['adoptRunning']>[0]['proc'];

export interface ForegroundProcessControls {
  readonly spawn: (argv: string[], cwd: string | undefined, env: Record<string, string>) => ForegroundProcess;
  readonly stop: (proc: ForegroundProcess) => Promise<void>;
  readonly signal: (proc: ForegroundProcess, signal: NodeJS.Signals) => void;
}

export interface StandardForegroundInput {
  readonly controls: ForegroundProcessControls;
  readonly overflowHandler: OverflowHandler;
  readonly cmdStr: string;
  readonly cmdInput: ExecCommandInput;
  readonly cwd: string | undefined;
  readonly mergedEnv: Record<string, string>;
  readonly timeoutMs: number;
  readonly startTime: number;
  readonly sandboxArgv: string[];
  readonly signal?: AbortSignal | undefined;
  readonly beforeSpawn?: (() => void) | undefined;
  readonly onProgress?: (() => void) | undefined;
}

export async function runStandardForeground(input: StandardForegroundInput): Promise<ExecCommandResult> {
  const {
    controls, overflowHandler, cmdStr, cmdInput, cwd, mergedEnv,
    timeoutMs, startTime, sandboxArgv, signal, beforeSpawn, onProgress,
  } = input;
  beforeSpawn?.();
  // The command is finished when its own process exits: the shell writes an end mark after it (command-end.ts).
  const endMark = newEndMark();
  const proc = controls.spawn([...sandboxArgv, '/bin/sh', '-c', withEndMark(cmdStr, endMark)], cwd, mergedEnv);
  let timedOut = false;
  let cancelled = false;
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  let stopResolve!: () => void;
  const stopSentinel = new Promise<void>((res) => { stopResolve = res; });

  if (timeoutMs > 0) killTimer = setTimeout(async () => {
    if (cancelled) return;
    timedOut = true;
    try {
      await controls.stop(proc);
    } catch (err: unknown) {
      // The process may have already exited before kill.
      logger.debug('[ExecRuntime] kill on timeout failed (process may have exited)', { error: String(err) });
    }
    stopResolve();
  }, timeoutMs);
  killTimer?.unref?.();

  const onAbort = (): void => {
    if (timedOut || cancelled) return;
    cancelled = true;
    clearTimeout(killTimer);
    void (async () => {
      try {
        await controls.stop(proc);
      } catch (err: unknown) {
        logger.debug('[ExecRuntime] kill on cancellation failed (process may have exited)', { error: String(err) });
      }
      stopResolve();
    })();
  };
  if (signal) {
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }

  const releases: Array<() => void> = [];
  const readerAbort = new AbortController();
  try {
    type ProcResult = [string, string, number];
    const stdoutSink: CaptureSink = { text: '', dropped: false };
    const stderrSink: CaptureSink = { text: '', dropped: false };
    // Each stream is read up to the shell's end mark: output a process the command left running writes later is not
    // the command's, and waiting for it would wait as long as it lives (command-end.ts).
    const readOne = (stream: ReadableStream<Uint8Array>, sink: CaptureSink) => readToEndMark(stream, new EndMarkReader(endMark), (chunk) => {
      appendCapped(sink, chunk);
      onProgress?.();
    }, readerAbort.signal).then((release) => { releases.push(release); return sink.text; });
    const procPromise = Promise.all([
      readOne(proc.stdout as ReadableStream<Uint8Array>, stdoutSink),
      readOne(proc.stderr as ReadableStream<Uint8Array>, stderrSink),
      proc.exited,
    ]) as Promise<ProcResult>;

    let procResult: ProcResult | undefined;
    const procSettled = procPromise.then((r) => { procResult = r; });
    procSettled.catch(() => {});
    await Promise.race([
      procSettled,
      stopSentinel,
    ]);

    clearTimeout(killTimer);
    if (signal) signal.removeEventListener('abort', onAbort);
    if (timedOut || cancelled) {
      // Bounded drain: the child is already killed; never block past a short
      // grace window on streams an orphaned grandchild may keep open.
      await drainAfterStop(procPromise, POST_STOP_DRAIN_GRACE_MS);
      for (const release of releases) release();
      readerAbort.abort();
      // What the command printed before it was stopped is kept; it is often
      // the only clue to why it ran long.
      const partialOut = await truncate(overflowHandler, stdoutSink.text, 'stdout');
      const partialErr = await truncate(overflowHandler, stderrSink.text, 'stderr');
      const stopped = timedOut
        ? buildTimedOutResult(cmdStr, cwd, Date.now() - startTime)
        : buildCancelledResult(cmdStr, cwd, Date.now() - startTime);
      return {
        ...stopped,
        stdout: partialOut.text,
        stderr: partialErr.text,
        ...((partialOut.truncated || stdoutSink.dropped) && { stdout_truncated: true }),
        ...((partialErr.truncated || stderrSink.dropped) && { stderr_truncated: true }),
      };
    }

    const [stdoutRaw, stderrRaw, exitCode] = procResult!;
    // Looked for before the streams are let go: a holder is found by the pipe this process still reads.
    const leftRunning = leftRunningNote(proc.pid);
    for (const release of releases) release();
    readerAbort.abort();
    const stdoutResult = await truncate(overflowHandler, stdoutRaw, 'stdout');
    const stderrResult = await truncate(overflowHandler, stderrRaw, 'stderr');
    const duration = Date.now() - startTime;
    const result: ExecCommandResult = {
      cmd: cmdStr,
      exit_code: exitCode,
      stdout: stdoutResult.text,
      stderr: stderrResult.text,
      success: exitCode === 0,
      duration_ms: duration,
      cwd,
      env: cmdInput.env,
      ...(leftRunning ? { left_running: leftRunning } : {}),
      ...((stdoutResult.truncated || stdoutSink.dropped) && { stdout_truncated: true }),
      ...((stderrResult.truncated || stderrSink.dropped) && { stderr_truncated: true }),
    };
    return applyExpectations(result, cmdInput.expect, exitCode);
  } finally {
    clearTimeout(killTimer);
    if (signal) signal.removeEventListener('abort', onAbort);
    for (const release of releases) release();
    readerAbort.abort();
  }
}

export interface ProgressForegroundInput extends StandardForegroundInput {
  readonly workingDirectory: string;
  readonly progressRequested: boolean;
}

export async function runCommandWithProgress(input: ProgressForegroundInput): Promise<ExecCommandResult> {
  const {
    controls, overflowHandler, cmdStr, cmdInput, workingDirectory, cwd,
    mergedEnv, timeoutMs, startTime, sandboxArgv, signal, beforeSpawn,
    onProgress, progressRequested,
  } = input;
  const stdoutSink: CaptureSink = { text: '', dropped: false };
  const stderrSink: CaptureSink = { text: '', dropped: false };
  const withProgressFile = (path: string | undefined): { progress_file?: string } => (path ? { progress_file: path } : {});
  beforeSpawn?.();
  // The command is finished when its own process exits: the shell writes an end mark after it (command-end.ts).
  const endMark = newEndMark();
  const proc = controls.spawn([...sandboxArgv, '/bin/sh', '-c', withEndMark(cmdStr, endMark)], cwd, mergedEnv);
  // Opened only once the command has started: a command that never starts
  // arms no timer and leaves no file. Nothing is read before the readers below.
  const progressFile = openProgressFile(cmdStr, workingDirectory, progressRequested, () => stdoutSink.text);
  let timedOut = false;
  let cancelled = false;
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  let stopResolve!: () => void;
  const stopSentinel = new Promise<void>((res) => { stopResolve = res; });

  if (timeoutMs > 0) killTimer = setTimeout(async () => {
    if (cancelled) return;
    timedOut = true;
    try {
      await controls.stop(proc);
    } catch (err: unknown) {
      logger.debug('[ExecRuntime] kill on streamed timeout failed (process may have exited)', { error: String(err) });
    }
    stopResolve();
  }, timeoutMs);
  killTimer?.unref?.();

  const onAbort = (): void => {
    if (timedOut || cancelled) return;
    cancelled = true;
    clearTimeout(killTimer);
    void (async () => {
      try {
        await controls.stop(proc);
      } catch (err: unknown) {
        logger.debug('[ExecRuntime] kill on cancellation failed (process may have exited)', { error: String(err) });
      }
      stopResolve();
    })();
  };
  if (signal) {
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }

  const warnings: string[] = [];
  const releases: Array<() => void> = [];
  const readerAbort = new AbortController();
  // Each stream is read up to the shell's end mark (or its end, when the shell was stopped): output a process the
  // command left running writes later is not the command's, and waiting for it would wait as long as it lives.
  const readStdout = async (): Promise<void> => {
    try {
      releases.push(await readToEndMark(proc.stdout as ReadableStream<Uint8Array>, new EndMarkReader(endMark), (chunk) => {
        appendCapped(stdoutSink, chunk);
        progressFile.append(chunk);
        onProgress?.();
      }, readerAbort.signal));
    } catch (err: unknown) {
      const warning = `stdout stream read failed: ${summarizeError(err)}`;
      warnings.push(warning);
      logger.warn('[ExecRuntime] stdout stream read ended with error', { error: summarizeError(err) });
    }
  };
  const readStderr = async (): Promise<void> => {
    try {
      releases.push(await readToEndMark(proc.stderr as ReadableStream<Uint8Array>, new EndMarkReader(endMark), (chunk) => {
        appendCapped(stderrSink, chunk);
        onProgress?.();
      }, readerAbort.signal));
    } catch (err: unknown) {
      const warning = `stderr stream read failed: ${summarizeError(err)}`;
      warnings.push(warning);
      logger.warn('[ExecRuntime] stderr stream read ended with error', { error: summarizeError(err) });
    }
  };

  try {
    const ioPromise = Promise.all([readStdout(), readStderr(), proc.exited]);
    ioPromise.catch(() => {});
    await Promise.race([ioPromise, stopSentinel]);
    clearTimeout(killTimer);
    if (signal) signal.removeEventListener('abort', onAbort);

    if (timedOut || cancelled) {
      // Bounded drain: the child is already killed; never block past a short
      // grace window on streams an orphaned grandchild may keep open. stdoutBuf/
      // stderrBuf already hold whatever the background readers captured so far.
      await drainAfterStop(ioPromise, POST_STOP_DRAIN_GRACE_MS);
      for (const release of releases) release();
      readerAbort.abort();
      // A stopped run keeps its progress file (automatic or not) for the caller to read.
      await progressFile.finish(timedOut ? '# Timed out\n' : '# Cancelled\n', true);
      // The same overflow cut a finished run gets: a stopped noisy command is the
      // case where the output is largest.
      const partialOut = await truncate(overflowHandler, stdoutSink.text, 'stdout');
      const partialErr = await truncate(overflowHandler, stderrSink.text, 'stderr');
      return {
        ...(timedOut
          ? buildTimedOutResult(cmdStr, cwd, Date.now() - startTime, progressFile.path)
          : { ...buildCancelledResult(cmdStr, cwd, Date.now() - startTime), ...withProgressFile(progressFile.path) }),
        stdout: partialOut.text,
        stderr: partialErr.text,
        ...((partialOut.truncated || stdoutSink.dropped) && { stdout_truncated: true }),
        ...((partialErr.truncated || stderrSink.dropped) && { stderr_truncated: true }),
      };
    }

    const ioResult = await ioPromise.catch((error) => {
      logger.warn('exec progress command IO collection failed', {
        command: cmdStr,
        error: summarizeError(error),
      });
      warnings.push(`progress command IO collection failed: ${summarizeError(error)}`);
      return [undefined, undefined, undefined] as [void, void, number | undefined];
    });
    const actualExitCode = (ioResult[2] as number | undefined) ?? await proc.exited;
    // Looked for before the streams are let go: a holder is found by the pipe this process still reads.
    const leftRunning = leftRunningNote(proc.pid);
    for (const release of releases) release();
    readerAbort.abort();
    const stdoutResult = await truncate(overflowHandler, stdoutSink.text, 'stdout');
    const stderrResult = await truncate(overflowHandler, stderrSink.text, 'stderr');
    const duration = Date.now() - startTime;
    await progressFile.finish(`# Completed: exit=${actualExitCode} duration=${duration}ms\n`, progressRequested);

    const result: ExecCommandResult = {
      cmd: cmdStr,
      exit_code: actualExitCode,
      stdout: stdoutResult.text,
      stderr: stderrResult.text,
      success: actualExitCode === 0 && warnings.length === 0,
      duration_ms: duration,
      cwd,
      env: cmdInput.env,
      ...(leftRunning ? { left_running: leftRunning } : {}),
      ...withProgressFile(progressFile.path),
      ...(warnings.length > 0 && { warnings }),
      ...((stdoutResult.truncated || stdoutSink.dropped) && { stdout_truncated: true }),
      ...((stderrResult.truncated || stderrSink.dropped) && { stderr_truncated: true }),
    };
    return applyExpectations(result, cmdInput.expect, actualExitCode);
  } finally {
    progressFile.cancel();
    clearTimeout(killTimer);
    if (signal) signal.removeEventListener('abort', onAbort);
    for (const release of releases) release();
    readerAbort.abort();
  }
}
