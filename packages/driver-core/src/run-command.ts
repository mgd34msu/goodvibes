import { homedir } from 'node:os';
import { lastChars, unrefTimer } from '@goodvibes/contracts';
import { processorTime, spawnContainedProcess, stopChildGracefully } from '@goodvibes/sandbox';
import { resolveSafeProbeCwd } from './env.ts';
import { watchReceived } from './received-bytes.ts';

/** How long output may still arrive after the command has ended: something it started can hold it open. */
const LATE_OUTPUT_MS = 1_000;
const STOP_GRACE_MS = 5_000;
const KEPT_OUTPUT = 64 * 1024;

export interface CommandOptions {
  /** The command's complete environment. */
  readonly env: Readonly<Record<string, string>>;
  /** The home folder when absent. */
  readonly cwd?: string | undefined;
  readonly timeoutMs?: number | undefined;
  /** Ends it when it has done nothing for this long. A command that works may take any time. */
  readonly stuckAfterMs?: number | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly onLine?: ((line: string) => void) | undefined;
  /** How much it has received over the network so far, on a system that tells. */
  readonly onReceived?: ((bytes: number) => void) | undefined;
}

export interface CommandResult {
  readonly exitCode: number;
  /** The end of what it wrote. */
  readonly stdout: string;
  readonly stderr: string;
  /** Why it was ended before it was done. */
  readonly stopped?: 'timeout' | 'cancelled' | undefined;
}

export type CommandRunner = (argv: readonly string[], options: CommandOptions) => Promise<CommandResult>;

/** A program that only waits wakes up now and then, too. One that reads or writes uses far more than this. */
const WORKING_SHARE = 1 / 600;

/** Calls `onStuck` when a process has used next to no processor time for so long. Returns how to end the watch. */
function watchWork(pid: number, stuckAfterMs: number, onStuck: () => void): () => void {
  let usedBefore = 0;
  let since = performance.now();
  const timer = setInterval(() => {
    void processorTime(pid).catch(() => undefined).then((used = usedBefore) => {
      const now = performance.now();
      if (used - usedBefore >= stuckAfterMs * WORKING_SHARE) {
        usedBefore = used;
        since = now;
      } else if (now - since >= stuckAfterMs) {
        onStuck();
      }
    });
  }, stuckAfterMs / 20);
  unrefTimer(timer);
  return () => clearInterval(timer);
}

class Output {
  text = '';
  private line = '';

  constructor(private readonly onLine: ((line: string) => void) | undefined) {}

  async read(stream: ReadableStream<Uint8Array> | undefined): Promise<void> {
    if (!stream) return;
    const decoder = new TextDecoder();
    const reader = stream.getReader();
    while (true) {
      const { value, done } = await reader.read();
      this.add(done ? `${decoder.decode()}\n` : decoder.decode(value, { stream: true }));
      if (done) return;
    }
  }

  private add(part: string): void {
    this.text = lastChars(this.text + part, KEPT_OUTPUT);
    if (!this.onLine) return;
    // A progress bar begins its line anew with a carriage return.
    const lines = `${this.line}${part}`.split(/[\r\n]+/);
    this.line = lastChars(lines.pop() ?? '', KEPT_OUTPUT);
    for (const line of lines) if (line.trim()) this.onLine(line.trim());
  }
}

/**
 * Runs a command of the user's system, such as a package manager, as in their terminal but without
 * one: nothing can be typed into it. Throws when it cannot be started.
 */
export const runCommand: CommandRunner = async (argv, options) => {
  if (options.signal?.aborted) return { exitCode: -1, stdout: '', stderr: '', stopped: 'cancelled' };
  const child = spawnContainedProcess(argv, {
    cwd: options.cwd ?? resolveSafeProbeCwd(options.env['HOME'] ?? homedir()),
    env: options.env,
    exactEnv: true,
    isolateNetwork: false,
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
    sandboxPolicy: 'host',
    boundary: 'host-allowed',
  });
  let stopped: CommandResult['stopped'];
  const stop = (why: 'timeout' | 'cancelled'): void => {
    stopped ??= why;
    void stopChildGracefully(child, { graceMs: STOP_GRACE_MS });
  };
  const cancel = (): void => stop('cancelled');
  options.signal?.addEventListener('abort', cancel, { once: true });
  const timer = options.timeoutMs === undefined ? undefined : setTimeout(() => stop('timeout'), options.timeoutMs);
  if (timer) unrefTimer(timer);
  const endWatch = options.stuckAfterMs === undefined ? undefined : watchWork(child.pid, options.stuckAfterMs, () => stop('timeout'));
  const endCount = options.onReceived && watchReceived(child.pid, options.onReceived);
  const stdout = new Output(options.onLine);
  const stderr = new Output(options.onLine);
  const read = Promise.all([stdout.read(child.stdout), stderr.read(child.stderr)]).catch(() => {});
  let late: ReturnType<typeof setTimeout> | undefined;
  try {
    const exitCode = await child.exited;
    await Promise.race([read, new Promise((resolve) => { late = setTimeout(resolve, LATE_OUTPUT_MS); })]);
    return { exitCode, stdout: stdout.text, stderr: stderr.text, ...(stopped ? { stopped } : {}) };
  } finally {
    clearTimeout(late);
    clearTimeout(timer);
    endWatch?.();
    endCount?.();
    options.signal?.removeEventListener('abort', cancel);
  }
};
