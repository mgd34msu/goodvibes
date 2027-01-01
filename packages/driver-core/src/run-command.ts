import { homedir } from 'node:os';
import { lastChars, unrefTimer } from '@goodvibes/contracts';
import { bytesMoved, processorTime, Progress, spawnContainedProcess, stopChildGracefully, Unanswered, waitsForDisk } from '@goodvibes/sandbox';
import { resolveSafeProbeCwd } from './env.ts';
import { watchReceived } from './network-receive-watch.ts';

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
  /** Ends it when it has not got on for this long. A command that works may take any time. */
  readonly stuckAfterMs?: number | undefined;
  /** Ends it when it has written nothing for this long. For one that waits for a server and says how far it is. */
  readonly silentAfterMs?: number | undefined;
  /** Ends it when all it has done for this long is to wait for an answer. For one that fetches something and doesn't say how far it is. */
  readonly unansweredAfterMs?: number | undefined;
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

/** Looks at a process again and again, and calls `onOver` once there is no more sense in waiting for it. Returns how to end that. */
function watch(pid: number, lookEveryMs: number, isOver: (processorMs: number) => boolean, onOver: () => void): () => void {
  const timer = setInterval(() => {
    void processorTime(pid).catch(() => undefined).then((used = 0) => {
      if (isOver(used)) onOver();
    });
  }, lookEveryMs);
  unrefTimer(timer);
  return () => clearInterval(timer);
}

function watchWork(pid: number, stuckAfterMs: number, onStuck: () => void): () => void {
  const progress = new Progress(stuckAfterMs);
  return watch(pid, progress.lookEveryMs, (used) => progress.isStuck(used, bytesMoved(pid), () => waitsForDisk(pid)), onStuck);
}

function watchAnswers(pid: number, unansweredAfterMs: number, onUnanswered: () => void): () => void {
  const waiting = new Unanswered(pid, unansweredAfterMs);
  return watch(pid, waiting.lookEveryMs, (used) => waiting.isUnanswered(used), onUnanswered);
}

class Output {
  text = '';
  private line = '';

  constructor(
    private readonly onLine: ((line: string) => void) | undefined,
    private readonly onOutput: () => void,
  ) {}

  async read(stream: ReadableStream<Uint8Array> | undefined): Promise<void> {
    if (!stream) return;
    const decoder = new TextDecoder();
    const reader = stream.getReader();
    while (true) {
      const { value, done } = await reader.read();
      this.add(done ? `${decoder.decode()}\n` : decoder.decode(value, { stream: true }));
      if (done) return;
      this.onOutput();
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
  const endWaiting = options.unansweredAfterMs === undefined ? undefined : watchAnswers(child.pid, options.unansweredAfterMs, () => stop('timeout'));
  const endCount = options.onReceived && watchReceived(child.pid, options.onReceived);
  const silence = options.silentAfterMs === undefined ? undefined : setTimeout(() => stop('timeout'), options.silentAfterMs);
  if (silence) unrefTimer(silence);
  const listenOn = (): void => { silence?.refresh(); };
  const stdout = new Output(options.onLine, listenOn);
  const stderr = new Output(options.onLine, listenOn);
  const read = Promise.all([stdout.read(child.stdout), stderr.read(child.stderr)]).catch(() => {});
  let late: ReturnType<typeof setTimeout> | undefined;
  try {
    const exitCode = await child.exited;
    await Promise.race([read, new Promise((resolve) => { late = setTimeout(resolve, LATE_OUTPUT_MS); })]);
    return { exitCode, stdout: stdout.text, stderr: stderr.text, ...(stopped ? { stopped } : {}) };
  } finally {
    clearTimeout(late);
    clearTimeout(timer);
    clearTimeout(silence);
    endWatch?.();
    endWaiting?.();
    endCount?.();
    options.signal?.removeEventListener('abort', cancel);
  }
};
