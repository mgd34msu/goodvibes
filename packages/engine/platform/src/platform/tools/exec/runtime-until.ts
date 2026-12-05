/**
 * Pattern-triggered foreground execution (`until.pattern`) with optional
 * background handoff to ProcessManager. Process creation is injected from
 * `runtime.ts` so all spawn sites remain inside the reviewed boundary file.
 */
import type { OverflowHandler } from '../shared/overflow.js';
import type { ProcessManager } from '../shared/process-manager.js';
import { createSafeRegex } from '../../utils/safe-regex.js';
import { UNTIL_PATTERN_WINDOW_CHARS } from './captured-exec.js';
import { EndMarkReader, newEndMark, withEndMark } from './command-end.js';
import type { ExecCommandInput, ExecCommandResult } from './schema.js';
import {
  appendCapped,
  buildTimedOutResult,
  truncate,
  type CaptureSink,
} from './runtime-helpers.js';
import type { ForegroundProcess, ForegroundProcessControls } from './runtime-foreground.js';

export interface RunUntilInput {
  readonly controls: ForegroundProcessControls;
  readonly processManager: ProcessManager;
  readonly overflowHandler: OverflowHandler;
  readonly cmdStr: string;
  readonly cmdInput: ExecCommandInput;
  readonly cwd: string | undefined;
  readonly env: Record<string, string>;
  readonly timeoutMs: number;
  readonly startTime: number;
  readonly sandboxArgv: string[];
  readonly beforeSpawn?: (() => void) | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly assertOwnerCurrent?: (() => void) | undefined;
  readonly deferPrivateTmpCleanup?: ((completion: Promise<unknown>) => void) | undefined;
}

/**
 * Runs a command until its output matches `until.pattern`. With `kill_after`
 * the command is stopped at the match; without it the running command is
 * handed to the process manager at the match, as a background job, and the
 * call returns at once with its `process_id`, `pid` and the output up to the
 * match: the same promotion the captured path makes.
 */
export async function runUntil(input: RunUntilInput): Promise<ExecCommandResult> {
  const {
    controls, processManager, overflowHandler, cmdStr, cmdInput, cwd, env,
    timeoutMs, startTime, sandboxArgv, beforeSpawn, signal, assertOwnerCurrent,
    deferPrivateTmpCleanup,
  } = input;
  const until = cmdInput.until!;
  const deadline = new AbortController();
  const active = signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal;
  const current = () => { active.throwIfAborted(); assertOwnerCurrent?.(); };
  let proc: ForegroundProcess | undefined;
  const readers = new Set<ReadableStreamDefaultReader<Uint8Array>>();
  // A stop reaches the command's whole group; the closing cleanup after a
  // natural exit leaves anything the command deliberately left running.
  const stop = (afterExit = false) => {
    try { if (proc && (!afterExit || proc.exitCode === null)) controls.signal(proc, 'SIGKILL'); } catch { /* Already exited. */ }
    for (const reader of readers) void reader.cancel().catch(() => {});
  };
  const commandTimer = timeoutMs > 0 ? setTimeout(() => deadline.abort(), Math.max(0, timeoutMs - (Date.now() - startTime))) : undefined;
  let untilTimer: ReturnType<typeof setTimeout> | undefined;
  const onStop = () => stop();
  active.addEventListener('abort', onStop, { once: true });
  let streams: Promise<void[]> | undefined;
  const stdoutSink: CaptureSink = { text: '', dropped: false };
  const stderrSink: CaptureSink = { text: '', dropped: false };
  let matched = false;
  // Set at a match without kill_after: from then on each reader forwards the
  // child's bytes, unread, to the stream the process manager drains.
  const relay: {
    handoff?: {
      readonly stdout: WritableStreamDefaultWriter<Uint8Array>;
      readonly stderr: WritableStreamDefaultWriter<Uint8Array>;
      readonly readable: { readonly stdout: ReadableStream<Uint8Array>; readonly stderr: ReadableStream<Uint8Array> };
    } | undefined;
  } = {};
  let handedOff!: () => void;
  const handoffReady = new Promise<void>((resolveReady) => { handedOff = resolveReady; });
  // Once the manager owns the child, this call neither stops nor waits for it.
  let adopted = false;
  const startHandoff = (): void => {
    if (relay.handoff) return;
    const out = new TransformStream<Uint8Array, Uint8Array>();
    const err = new TransformStream<Uint8Array, Uint8Array>();
    relay.handoff = { stdout: out.writable.getWriter(), stderr: err.writable.getWriter(), readable: { stdout: out.readable, stderr: err.readable } };
    handedOff();
  };
  try {
    current();
    await using pattern = await createSafeRegex(until.pattern, '', { operation: 'exec until pattern', signal: active, assertCurrent: current });
    current(); beforeSpawn?.();
    // The command is finished when its own process exits: the shell writes an end mark after it (command-end.ts).
    const endMark = newEndMark();
    proc = controls.spawn([...sandboxArgv, '/bin/sh', '-c', withEndMark(cmdStr, endMark)], cwd, env);
    const untilTimeout = until.timeout_ms ?? timeoutMs;
    if (untilTimeout > 0) untilTimer = setTimeout(() => { if (!matched) deadline.abort(); }, untilTimeout);
    const encoder = new TextEncoder();
    const readStream = async (stream: ReadableStream<Uint8Array>, isStderr: boolean): Promise<void> => {
      const decoder = new TextDecoder();
      // Each stream ends at the shell's end mark: a process the command left running keeps the pipe open, and what
      // it writes later is not the command's (handed-off jobs included).
      const mark = new EndMarkReader(endMark);
      const reader = stream.getReader(); readers.add(reader);
      try {
        while (true) {
          if (!relay.handoff) current();
          const { done, value } = await reader.read();
          const forward = relay.handoff?.[isStderr ? 'stderr' : 'stdout'];
          if (forward) {
            // Backpressure reaches the child through the manager's reads, as for any background job.
            if (done) {
              const tail = mark.take(decoder.decode()) + mark.flush();
              if (tail) await forward.write(encoder.encode(tail));
              await forward.close(); break;
            }
            const text = mark.take(decoder.decode(value, { stream: true }));
            if (text) await forward.write(encoder.encode(text));
            if (mark.found) { await forward.close(); void reader.cancel().catch(() => {}); break; }
            continue;
          }
          current();
          if (done) {
            const tail = mark.take(decoder.decode()) + mark.flush();
            if (tail) appendCapped(isStderr ? stderrSink : stdoutSink, tail);
            break;
          }
          const chunk = mark.take(decoder.decode(value, { stream: true }));
          appendCapped(isStderr ? stderrSink : stdoutSink, chunk);
          if (!matched) {
            // A test still running when the other stream matched and handed off settles as no match.
            const hit = await pattern.test((stdoutSink.text.slice(-UNTIL_PATTERN_WINDOW_CHARS) + stderrSink.text.slice(-UNTIL_PATTERN_WINDOW_CHARS)).slice(-UNTIL_PATTERN_WINDOW_CHARS))
              .catch((error: unknown) => { if (relay.handoff) return false; throw error; });
            if (hit && !matched) {
              current(); matched = true; clearTimeout(untilTimer);
              if (until.kill_after) stop();
              else startHandoff();
            }
          }
          // The command's own process wrote its end mark: what follows is not its output.
          if (mark.found) { void reader.cancel().catch(() => {}); break; }
        }
      } catch (error) {
        const handoff = relay.handoff;
        if (!handoff) { stop(); throw error; }
        // After the handoff the manager owns the child: a forwarding failure
        // (its reader was released at the child's exit) ends this reader only.
        void handoff[isStderr ? 'stderr' : 'stdout'].abort(error).catch(() => {});
        void reader.cancel().catch(() => {});
      }
      finally { readers.delete(reader); reader.releaseLock(); }
    };
    streams = Promise.all([
      readStream(proc.stdout as ReadableStream<Uint8Array>, false),
      readStream(proc.stderr as ReadableStream<Uint8Array>, true),
    ]);
    const finished = Promise.all([streams, proc.exited]);
    const first = await Promise.race([handoffReady.then(() => undefined), finished.then(([, code]) => ({ code }))]);
    const handoff = relay.handoff;
    if (first === undefined && handoff) {
      // The pattern matched and the command keeps running: it becomes a background job.
      void finished.catch(() => {});
      clearTimeout(commandTimer); clearTimeout(untilTimer);
      active.removeEventListener('abort', onStop);
      let adoptedJob: ReturnType<ProcessManager['adoptRunning']>;
      try {
        current(); pattern.assertCurrent();
        adoptedJob = processManager.adoptRunning({
          proc, cmd: cmdStr, stdout: handoff.readable.stdout, stderr: handoff.readable.stderr,
          stdoutSoFar: stdoutSink.text, stderrSoFar: stderrSink.text,
        });
      } catch (error) {
        // Not adopted: release the forwarding readers, so the stop below ends them.
        void handoff.readable.stdout.cancel(error).catch(() => {});
        void handoff.readable.stderr.cancel(error).catch(() => {});
        throw error;
      }
      adopted = true;
      if (deferPrivateTmpCleanup) {
        let completion: Promise<unknown> = proc.exited;
        try {
          completion = processManager.captureProcessLifetime(adoptedJob).completion;
        } catch {
          // Fall back to proc.exited if a test ProcessManager stub does not track lifetimes.
        }
        deferPrivateTmpCleanup(completion);
      }
      const stdoutResult = await truncate(overflowHandler, stdoutSink.text, 'stdout');
      const stderrResult = await truncate(overflowHandler, stderrSink.text, 'stderr');
      return {
        cmd: cmdStr, exit_code: null, stdout: stdoutResult.text, stderr: stderrResult.text,
        success: true, duration_ms: Date.now() - startTime, cwd, process_id: adoptedJob.process_id, pid: adoptedJob.pid,
        ...((stdoutResult.truncated || stdoutSink.dropped) && { stdout_truncated: true }),
        ...((stderrResult.truncated || stderrSink.dropped) && { stderr_truncated: true }),
      };
    }
    const [, exitCode] = await finished;
    current(); pattern.assertCurrent();
    const stdoutResult = await truncate(overflowHandler, stdoutSink.text, 'stdout');
    const stderrResult = await truncate(overflowHandler, stderrSink.text, 'stderr');
    current(); pattern.assertCurrent();
    return {
      cmd: cmdStr, exit_code: exitCode, stdout: stdoutResult.text, stderr: stderrResult.text,
      success: matched, duration_ms: Date.now() - startTime, cwd,
      ...((stdoutResult.truncated || stdoutSink.dropped) && { stdout_truncated: true }),
      ...((stderrResult.truncated || stderrSink.dropped) && { stderr_truncated: true }),
    };
  } catch (error) {
    // The wait ran out (until.timeout_ms or the command's timeout): that is a
    // result with what was printed, not a failure of the call. A cancel by the
    // caller's own signal keeps propagating.
    if (!deadline.signal.aborted || signal?.aborted) throw error;
    stop();
    const stdoutResult = await truncate(overflowHandler, stdoutSink.text, 'stdout');
    const stderrResult = await truncate(overflowHandler, stderrSink.text, 'stderr');
    return {
      ...buildTimedOutResult(cmdStr, cwd, Date.now() - startTime),
      stdout: stdoutResult.text, stderr: stderrResult.text,
      ...((stdoutResult.truncated || stdoutSink.dropped) && { stdout_truncated: true }),
      ...((stderrResult.truncated || stderrSink.dropped) && { stderr_truncated: true }),
    };
  } finally {
    clearTimeout(commandTimer); clearTimeout(untilTimer);
    active.removeEventListener('abort', onStop);
    if (!adopted) {
      stop(true);
      await streams?.catch(() => {});
      await proc?.exited.catch(() => {});
    }
  }
}
