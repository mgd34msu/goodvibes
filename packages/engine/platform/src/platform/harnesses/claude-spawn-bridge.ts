/**
 * Bridges GoodVibes's `spawnContained` into `@anthropic-ai/claude-agent-sdk`'s
 * `SpawnedProcess` interface for `spawnClaudeCodeProcess`.
 *
 * Follows T3 Code's `ClaudeAdapterV2` pattern:
 * - Always points the SDK at the user's installed `claude` CLI binary via
 *   `pathToClaudeCodeExecutable` + `spawnClaudeCodeProcess`.
 * - Routes every spawn through `spawnContained` (satisfying GoodVibes's
 *   containment architecture gate with zero raw process spawns).
 * - Honors the SDK's late-abort `options.signal` without killing ahead of stdin
 *   EOF graceful shutdown.
 * - Captures bounded stderr tail via `onStderr` for crisp startup diagnostics.
 */
import { EventEmitter } from 'node:events';
import { Readable, Writable } from 'node:stream';
import type { SpawnOptions as ClaudeSdkSpawnOptions, SpawnedProcess as ClaudeSdkSpawnedProcess } from '@anthropic-ai/claude-agent-sdk';
import { spawnContained, type ContainedProcess } from '../runtime/sandbox/contained-spawn.js';

export interface ClaudeContainedSpawnBridgeOptions {
  readonly cwd: string;
  readonly onStderr?: ((chunk: string) => void) | undefined;
  readonly spawnImpl?: ((
    cmd: string[],
    opts: { readonly cwd: string; readonly env: Record<string, string | undefined> },
  ) => ContainedProcess | Bun.Subprocess) | undefined;
}

/**
 * Create a `@anthropic-ai/claude-agent-sdk` `spawnClaudeCodeProcess` callback
 * backed by `spawnContained` (or an injected test double).
 */
export function createClaudeContainedSpawnBridge(
  bridgeOptions: ClaudeContainedSpawnBridgeOptions,
): (options: ClaudeSdkSpawnOptions) => ClaudeSdkSpawnedProcess {
  return (spawnOptions: ClaudeSdkSpawnOptions): ClaudeSdkSpawnedProcess => {
    const cwd = spawnOptions.cwd ?? bridgeOptions.cwd;
    const cmd = [spawnOptions.command, ...spawnOptions.args];
    const child = bridgeOptions.spawnImpl
      ? bridgeOptions.spawnImpl(cmd, { cwd, env: spawnOptions.env })
      : spawnContained({
          argv: cmd,
          cwd,
          env: spawnOptions.env,
          stdin: 'pipe',
          stdout: 'pipe',
          stderr: 'pipe',
          origin: 'project',
          sandboxPolicy: 'host',
          containment: {
            boundary: 'host-allowed',
            network: 'on',
            writable: [cwd],
            reason: 'Official Claude Code CLI binary launched via T3-parity Agent SDK transport',
          },
        });

    const emitter = new EventEmitter();
    let killed = false;
    let exitCode: number | null = null;
    let signalCode: NodeJS.Signals | null = null;
    let exitEmitted = false;

    const stdinSink = child.stdin as import('bun').FileSink | null | undefined;
    const stdin = new Writable({
      write(chunk: Buffer | string, _encoding, callback) {
        if (!stdinSink) {
          callback(new Error('Claude Code CLI stdin is not available'));
          return;
        }
        try {
          const written = stdinSink.write(chunk);
          if (written && typeof (written as PromiseLike<number>).then === 'function') {
            Promise.resolve(written).then(
              () => callback(),
              (err) => callback(err instanceof Error ? err : new Error(String(err))),
            );
          } else {
            callback();
          }
        } catch (err) {
          callback(err instanceof Error ? err : new Error(String(err)));
        }
      },
      final(callback) {
        try {
          const ended = stdinSink?.end();
          if (ended && typeof (ended as PromiseLike<number>).then === 'function') {
            Promise.resolve(ended).then(
              () => callback(),
              (err) => callback(err instanceof Error ? err : new Error(String(err))),
            );
          } else {
            callback();
          }
        } catch (err) {
          callback(err instanceof Error ? err : new Error(String(err)));
        }
      },
    });

    const stdout = new Readable({
      read() {
        // Pushed asynchronously from Bun ReadableStream reader below.
      },
    });

    const emitExitOnce = (code: number | null, signal: NodeJS.Signals | null): void => {
      if (exitEmitted) return;
      exitEmitted = true;
      exitCode = code;
      signalCode = signal;
      emitter.emit('exit', code, signal);
    };

    let stdoutReader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    let stderrReader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    const rawStdout = child.stdout as ReadableStream<Uint8Array> | null | undefined;
    const stdoutDone: Promise<void> = rawStdout
      ? (async () => {
          const reader = rawStdout.getReader();
          stdoutReader = reader;
          try {
            for (;;) {
              const { done, value } = await reader.read();
              if (done) break;
              if (value && value.byteLength > 0) {
                stdout.push(Buffer.from(value));
              }
            }
          } catch {
            // Stream closed during child shutdown.
          } finally {
            stdoutReader = null;
            try { reader.releaseLock(); } catch { /* ignore */ }
            stdout.push(null);
          }
        })()
      : (stdout.push(null), Promise.resolve());

    const rawStderr = child.stderr as ReadableStream<Uint8Array> | null | undefined;
    const stderrDone: Promise<void> = rawStderr
      ? (async () => {
          const reader = rawStderr.getReader();
          stderrReader = reader;
          const decoder = new TextDecoder();
          try {
            for (;;) {
              const { done, value } = await reader.read();
              if (done) break;
              if (value && value.byteLength > 0) {
                const text = decoder.decode(value, { stream: true });
                if (text) bridgeOptions.onStderr?.(text);
              }
            }
            const tail = decoder.decode();
            if (tail) bridgeOptions.onStderr?.(tail);
          } catch {
            // Stream closed during child shutdown.
          } finally {
            stderrReader = null;
            try { reader.releaseLock(); } catch { /* ignore */ }
          }
        })()
      : Promise.resolve();

    const killChild = (signal: NodeJS.Signals = 'SIGTERM'): boolean => {
      if (exitEmitted) return false;
      killed = true;
      try {
        child.kill(signal);
        return true;
      } catch {
        return false;
      }
    };

    const onAbort = (): void => {
      killChild('SIGTERM');
    };
    if (spawnOptions.signal) {
      if (spawnOptions.signal.aborted) {
        onAbort();
      } else {
        spawnOptions.signal.addEventListener('abort', onAbort, { once: true });
      }
    }

    void child.exited.then(
      async (code) => {
        spawnOptions.signal?.removeEventListener('abort', onAbort);
        // Bound drain wait so a grandchild inheriting stdout/stderr never hangs
        // exit emission or ClaudeHarnessSession.stop().
        let graceTimer: ReturnType<typeof setTimeout> | null = null;
        await Promise.race([
          Promise.allSettled([stdoutDone, stderrDone]),
          new Promise<void>((resolve) => {
            graceTimer = setTimeout(() => {
              void stdoutReader?.cancel().catch(() => {});
              void stderrReader?.cancel().catch(() => {});
              resolve();
            }, 250);
            (graceTimer as unknown as { unref?: () => void }).unref?.();
          }),
        ]);
        if (graceTimer) clearTimeout(graceTimer);
        const rawSig = typeof child.signalCode === 'string'
          ? (child.signalCode as NodeJS.Signals)
          : null;
        emitExitOnce(typeof code === 'number' ? code : null, rawSig);
      },
      (err) => {
        spawnOptions.signal?.removeEventListener('abort', onAbort);
        emitter.emit('error', err instanceof Error ? err : new Error(String(err)));
        emitExitOnce(null, null);
      },
    );

    const handle: ClaudeSdkSpawnedProcess = {
      stdin,
      stdout,
      get killed(): boolean {
        return killed;
      },
      get exitCode(): number | null {
        return exitCode;
      },
      get signalCode(): NodeJS.Signals | null {
        return signalCode;
      },
      kill: killChild,
      on: emitter.on.bind(emitter) as ClaudeSdkSpawnedProcess['on'],
      once: emitter.once.bind(emitter) as ClaudeSdkSpawnedProcess['once'],
      off: emitter.off.bind(emitter) as ClaudeSdkSpawnedProcess['off'],
    };
    return handle;
  };
}
