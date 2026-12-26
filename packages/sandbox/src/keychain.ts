import { ensurePrivateSafeTmpCwd } from './paths.ts';
import {
  type ContainedProcessHandle,
  readStreamBounded,
  spawnContainedProcess,
  unrefTimer,
} from './spawn.ts';

export const KEYCHAIN_ALLOWED_EXECUTABLES: ReadonlySet<string> = new Set([
  'security',
  'secret-tool',
]);

export interface ContainedKeychainCommandOptions {
  readonly stdin?: string | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  /** `Infinity`: as long as it takes, for one that waits for a person. */
  readonly timeoutMs?: number | undefined;
  /** Ends the command. */
  readonly signal?: AbortSignal | undefined;
}

export interface ContainedKeychainCommandResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export type ContainedKeychainCommandRunner = (
  argv: readonly string[],
  options?: ContainedKeychainCommandOptions,
) => Promise<ContainedKeychainCommandResult>;

export interface CreateContainedKeychainRunnerOptions {
  readonly cwd?: string | undefined;
  readonly maxOutputBytes?: number | undefined;
  readonly defaultTimeoutMs?: number | undefined;
  /** Optional process spawner for deterministic testing (defaults to `spawnContainedProcess`). */
  readonly spawnImpl?: typeof spawnContainedProcess | undefined;
}

/**
 * Create a production-ready async OS keychain command runner matching `@goodvibes/secrets`'s
 * `AsyncKeychainCommandRunner` contract:
 * - enforces a strict executable allowlist (`security`, `secret-tool`)
 * - spawns via `spawnContainedProcess` with `sandboxPolicy: 'host'`, `boundary: 'host-allowed'`,
 *   sanitized env (dynamic-linker & ambient secret stripping), and piped stdio
 * - writes secrets over `stdin` only (zeroing the UTF-8 buffer afterward) so key material never enters `argv`
 * - bounds stdout/stderr capture and enforces a per-call timeout with graceful teardown.
 */
export function createContainedKeychainRunner(
  runnerConfig?: CreateContainedKeychainRunnerOptions,
): ContainedKeychainCommandRunner {
  const cwd = runnerConfig?.cwd ?? ensurePrivateSafeTmpCwd('goodvibes-keychain');
  const rawMaxOutput = runnerConfig?.maxOutputBytes ?? 64 * 1024;
  const maxOutputBytes = Math.max(4 * 1024, Math.min(1024 * 1024, Number.isFinite(rawMaxOutput) ? rawMaxOutput : 64 * 1024));
  const rawDefaultTimeout = runnerConfig?.defaultTimeoutMs ?? 10_000;
  const defaultTimeoutMs = Math.max(100, Math.min(60_000, Number.isFinite(rawDefaultTimeout) ? rawDefaultTimeout : 10_000));
  const spawnFn = runnerConfig?.spawnImpl ?? spawnContainedProcess;

  return async (argv, options): Promise<ContainedKeychainCommandResult> => {
    if (argv.length === 0) {
      throw new Error('Keychain command runner requires a non-empty argv');
    }
    const executable = argv[0] ?? '';
    if (
      !executable
      || executable.includes('/')
      || executable.includes('\\')
      || !KEYCHAIN_ALLOWED_EXECUTABLES.has(executable.toLowerCase())
    ) {
      throw new Error(`Refused disallowed keychain executable "${executable.slice(0, 64)}"`);
    }

    const rawTimeout = options?.timeoutMs ?? defaultTimeoutMs;
    const timeoutMs = rawTimeout === Infinity
      ? undefined
      : Math.max(100, Math.min(60_000, Number.isFinite(rawTimeout) ? rawTimeout : defaultTimeoutMs));

    let proc: ContainedProcessHandle;
    try {
      proc = spawnFn(argv, {
        cwd,
        env: options?.env,
        sandboxPolicy: 'host',
        boundary: 'host-allowed',
        stdin: 'pipe',
        stdout: 'pipe',
        stderr: 'pipe',
      });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      const msg = err instanceof Error ? err.message : String(err);
      if (code === 'ENOENT' || /enoent|not found|no such file|executable not found/i.test(msg)) {
        return { exitCode: 127, stdout: '', stderr: msg };
      }
      throw err;
    }

    const readerKillController = new AbortController();
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const end = (): void => {
      try { proc.kill('SIGTERM'); } catch { /* already exited */ }
      killTimer ??= setTimeout(() => {
        try { proc.kill('SIGKILL'); } catch { /* already exited */ }
        readerKillController.abort();
      }, 1_000);
      unrefTimer(killTimer);
    };

    try {
      // Pipe secret payload via stdin only, zeroing the intermediate UTF-8 buffer immediately.
      if (proc.stdin) {
        if (options?.stdin !== undefined && options.stdin.length > 0) {
          const stdinBuf = Buffer.from(options.stdin, 'utf8');
          try {
            proc.stdin.write(stdinBuf);
            proc.stdin.flush?.();
          } finally {
            stdinBuf.fill(0);
          }
        }
        try {
          proc.stdin.end?.();
        } catch {
          // Child may have exited before stdin closed
        }
      }

      if (timeoutMs !== undefined) {
        timer = setTimeout(() => {
          timedOut = true;
          end();
        }, timeoutMs);
        unrefTimer(timer);
      }
      if (options?.signal?.aborted) end();
      options?.signal?.addEventListener('abort', end, { once: true });

      const [stdoutRes, stderrRes, exitCode] = await Promise.all([
        readStreamBounded(proc.stdout, maxOutputBytes, readerKillController.signal),
        readStreamBounded(proc.stderr, maxOutputBytes, readerKillController.signal),
        proc.exited,
      ]);

      if (timedOut) {
        const stderr = stderrRes.text.trim();
        return {
          exitCode: 124,
          stdout: stdoutRes.text,
          stderr: stderr ? `${stderr}\nKeychain command timed out after ${timeoutMs}ms` : `Keychain command timed out after ${timeoutMs}ms`,
        };
      }
      return {
        exitCode,
        stdout: stdoutRes.text,
        stderr: stderrRes.text,
      };
    } finally {
      options?.signal?.removeEventListener('abort', end);
      if (timer) clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
    }
  };
}
