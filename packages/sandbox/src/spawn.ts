import { mkdtempSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  bubblewrapTrials,
  type ContainmentCapabilities,
  ContainmentUnavailableError,
  type ContainmentResourceLimits,
  detectBubblewrapPath,
  detectContainmentCapabilities,
  detectLandlockBackend,
  detectSeatbeltPath,
  isBubblewrapKnown,
  type SandboxBackend,
  setAfterEndStarter,
  setBackendSyncProbeRunner,
  type Tried,
} from './backends.ts';
import {
  buildSanitizedEnv,
  isDangerousEnvKey,
  SANDBOX_TLS_OVERRIDE_ENV_KEYS,
  SECRET_ENV_PATTERN,
  stripDynamicLinkerEnv,
} from './env.ts';
import { removeTreeSync } from './fs-safety.ts';
import { quote } from './git-filters.ts';
import { isWithoutSystemGitSettings } from './git-identity.ts';
import { listenForPushes } from './git-pushes.ts';
import type { GitPush } from './git-reports.ts';
import { detectLinuxCgroupAvailability, scopeTry } from './linux-cgroup.ts';
import { LongOutput, type WholeOutput } from './long-output.ts';
import { startExpendable, watchMemory } from './memory-shortage.ts';
import { assertSafeWorkspaceDir, assertWithinAnyWorkspace, assertWithinWorkspace, isPathAtOrInside, startIn } from './paths.ts';
import { Progress, STUCK_AFTER_MS } from './progress.ts';
import { assertLeadsWhereAdded } from './project-places.ts';
import { temporaryPath } from './session-folder.ts';
import { endToldPrograms, processesOfGroups, type SayWaiting } from './told-to-end.ts';
import { wrapContainedCommand } from './wrap.ts';

// Register the sole Bun.spawnSync probe runner used by backend detection (`backends.ts`)
// so direct `Bun.spawn` / `Bun.spawnSync` calls in `@goodvibes/sandbox` remain confined to `spawn.ts`.
setBackendSyncProbeRunner((cmd, options) => {
  const res = Bun.spawnSync([...cmd], {
    stdout: options.stdout,
    stderr: options.stderr,
  });
  return {
    exitCode: res.exitCode,
    stdout: res.stdout instanceof Uint8Array ? res.stdout : new Uint8Array(),
    ...(res.stderr instanceof Uint8Array ? { stderr: res.stderr } : {}),
  };
});

/** Ends by itself in a moment, or is ended once it has hung for as long as any other program may. */
async function tryBeside(argv: readonly string[]): Promise<Tried> {
  const trial = Bun.spawn([...argv], { stdin: 'ignore', stdout: 'ignore', stderr: 'pipe' });
  const end = (): void => { trial.kill('SIGKILL'); };
  process.once('exit', end);
  const progress = new Progress(STUCK_AFTER_MS);
  let look: ReturnType<typeof setInterval> | undefined;
  const hung = new Promise<undefined>((resolve) => {
    look = setInterval(() => {
      if (progress.isStuck(0, undefined, () => false)) resolve(undefined);
    }, progress.lookEveryMs);
    unrefTimer(look);
  });
  try {
    const ended = Promise.all([trial.exited, new Response(trial.stderr).text()]).then(([exitCode, stderr]): Tried => ({ exitCode, stderr }));
    return await Promise.race([ended, hung]);
  } finally {
    clearInterval(look);
    process.off('exit', end);
    end();
  }
}

async function runTrials(): Promise<void> {
  const trials = bubblewrapTrials();
  for (let next = trials.next(); !next.done;) {
    next = trials.next(await tryBeside(next.value).catch((err: unknown): Tried => ({ exitCode: -1, stderr: err instanceof Error ? err.message : String(err) })));
  }
}

let runningTrials: Promise<void> | undefined;

/**
 * Settles once it is known what confines programs here, which is found out beside everything else, once. Undefined when it
 * is known. For everybody who starts a program in the sandbox, or asks whether there is one, and can wait.
 */
export function untilSandboxIsKnown(): Promise<void> | undefined {
  if (isBubblewrapKnown()) return undefined;
  return runningTrials ??= runTrials().finally(() => { runningTrials = undefined; });
}

/** For those who can't wait: asking for the sandbox now would hold up everything until the trials are over. */
export const isSandboxBeingTried = (): boolean => runningTrials !== undefined;

/** All that programs are confined and limited with here. The tries run at the same time. */
export async function detectWhatConfines(): Promise<ContainmentCapabilities & { readonly linuxCgroup: boolean }> {
  const systemdRun = process.platform === 'linux' ? Bun.which('systemd-run') : null;
  const scope = systemdRun === null ? undefined : Bun.spawn(scopeTry(systemdRun), { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' });
  await untilSandboxIsKnown();
  const capabilities = detectContainmentCapabilities();
  const exitCode = await scope?.exited;
  const { available } = detectLinuxCgroupAvailability(exitCode === undefined ? undefined : { runProbe: () => ({ exitCode, stdout: new Uint8Array() }) });
  return { ...capabilities, linuxCgroup: available };
}

/** Kept, because their input ends when they are forgotten. */
const forAfterEnd: Bun.Subprocess[] = [];
setAfterEndStarter((cmd) => {
  // In a session of its own, so that a Ctrl+C in the terminal doesn't end it first.
  const proc = Bun.spawn([...cmd], { cwd: '/', env: { PATH: process.env['PATH'] ?? '/usr/bin:/bin' }, stdin: 'pipe', stdout: 'ignore', stderr: 'ignore', detached: true });
  proc.unref();
  forAfterEnd.push(proc);
});

/**
 * Safely unref a Node/Bun timer handle without `as unknown as` double-casts.
 * Kept local to `@goodvibes/sandbox` so this leaf spine package remains zero-dependency.
 */
export function unrefTimer(timer: unknown): void {
  if (
    typeof timer === 'object'
    && timer !== null
    && 'unref' in timer
    && typeof timer.unref === 'function'
  ) {
    timer.unref();
  }
}

export interface ContainedRunOptions {
  readonly cwd: string;
  readonly workspaceRoot?: string | undefined;
  readonly additionalWorkspaceRoots?: readonly string[] | undefined;
  readonly extraRoBinds?: readonly string[] | undefined;
  readonly extraRwBinds?: readonly string[] | undefined;
  readonly readOnlyCwd?: boolean | undefined;
  /** For programs of others, such as plugins: nothing of the repository around their folder is shown to them. */
  readonly ownFolderOnly?: boolean | undefined;
  /** `argv` begins with `bun` and is a program of GoodVibes: see `wrapContainedCommand`. */
  readonly isOwnBun?: boolean | undefined;
  /** For the agent's own commands: see `wrapContainedCommand`. */
  readonly sessionFolder?: string | undefined;
  /** For programs of others: a folder to use as their home folder, see `wrapContainedCommand`. */
  readonly homeFolder?: string | undefined;
  readonly env?: Record<string, string | undefined> | undefined;
  /** When true, use `options.env` as the complete environment (after dynamic-linker stripping) instead of merging over `process.env`. */
  readonly replaceEnv?: boolean | undefined;
  /** `env` is the complete environment: pass it on unchanged. */
  readonly exactEnv?: boolean | undefined;
  readonly allowSecretEnvKeys?: readonly string[] | undefined;
  /**
   * Explicit dangerous-env allowlist for trusted internal callers (e.g. `@goodvibes/vcs-git`
   * setting `GIT_INDEX_FILE` to an isolated temporary checkpoint index). Matched case-insensitively
   * ONLY against explicit `options.env` values — never re-opens ambient `process.env` injection.
   */
  readonly allowDangerousEnvKeys?: readonly string[] | undefined;
  readonly timeoutMs?: number | undefined;
  /** For whoever reads the output with a program: what comes after so many bytes is lost, and `truncated` says so. */
  readonly maxOutputBytes?: number | undefined;
  /**
   * For whoever reads the output with their eyes, instead of `maxOutputBytes`: `stdout` and `stderr` have the beginning and
   * the end of a longer output, with a line between them that says what is missing. All of it is in a file in `folder`.
   */
  readonly longOutput?: { readonly shown: number; readonly folder?: string | undefined } | undefined;
  /**
   * Gets what the command writes, as it comes. Then `stdout` stays empty, and there is no limit to it. The command goes on
   * no faster than what this returns.
   */
  readonly onOutput?: ((piece: Uint8Array) => Promise<void> | void) | undefined;
  /** The same for what it writes as errors, and `stderr`. */
  readonly onErrorOutput?: ((piece: Uint8Array) => Promise<void> | void) | undefined;
  /** What the command reads. Nothing without it. */
  readonly input?: Uint8Array | undefined;
  readonly signal?: AbortSignal | undefined;
  /** Gets the number of the process once it runs. */
  readonly onStart?: ((pid: number) => void) | undefined;
  /** The folder of the session, for `pushes` of the result: see `listenForPushes`. */
  readonly pushesOf?: string | undefined;
  readonly boundary?: 'required' | 'host-allowed' | undefined;
  readonly isolateNetwork?: boolean | undefined;
  readonly useBubblewrap?: boolean | undefined;
  readonly resourceLimits?: ContainmentResourceLimits | undefined;
  /** Then `startExpendable` is not for it. */
  readonly typedByUser?: boolean | undefined;
}

export interface ContainedRunResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly aborted: boolean;
  /** It failed, and while it ran the system has ended a program because there was no memory left. `OUT_OF_MEMORY` says so. */
  readonly outOfMemory?: boolean | undefined;
  readonly truncated: boolean;
  /** With `longOutput`, when `stdout` or `stderr` isn't all of it. */
  readonly wholeStdout?: WholeOutput | undefined;
  readonly wholeStderr?: WholeOutput | undefined;
  readonly durationMs: number;
  readonly sandboxedWithBwrap: boolean;
  readonly sandboxBackend?: SandboxBackend | undefined;
  readonly containmentStatus?: 'active' | 'unavailable' | 'host' | undefined;
  readonly containmentWarning?: string | undefined;
  /** What to know about files the command newly made in the home folder, such as a name that was already taken. */
  readonly newFileNotes?: readonly string[] | undefined;
  /** With `pushesOf`, what every Git of the command has pushed, a moment later. */
  readonly pushes?: Promise<readonly GitPush[]> | undefined;
}

/** The entries of `env` that have a value, for callers that pass a complete environment. */
function definedEnv(env: Readonly<Record<string, string | undefined>> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env ?? {})) {
    if (v !== undefined) out[k] = v;
  }
  return out;
}

/** Hands on everything that comes until the end, or until `killSignal`. */
export async function readPieces(
  stream: ReadableStream<Uint8Array>,
  take: (piece: Uint8Array) => Promise<void> | void,
  killSignal?: AbortSignal,
): Promise<void> {
  const reader = stream.getReader();
  const onKill = (): void => {
    void reader.cancel().catch(() => {});
  };
  if (killSignal?.aborted) onKill();
  killSignal?.addEventListener('abort', onKill, { once: true });
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) await take(value);
    }
  } catch {
    // Stream cancelled during forced termination
  } finally {
    killSignal?.removeEventListener('abort', onKill);
    reader.releaseLock();
  }
}

export async function readStreamBounded(
  stream: ReadableStream<Uint8Array> | null | undefined,
  maxBytes: number,
  killSignal?: AbortSignal,
  /** Gets the pieces instead, all of them. */
  onPiece?: (piece: Uint8Array) => Promise<void> | void,
): Promise<{ text: string; truncated: boolean }> {
  if (!stream) return { text: '', truncated: false };
  if (onPiece) {
    await readPieces(stream, onPiece, killSignal);
    return { text: '', truncated: false };
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
  await readPieces(stream, (piece) => {
    const kept = piece.subarray(0, maxBytes - total);
    if (kept.byteLength > 0) chunks.push(kept);
    total += kept.byteLength;
    if (kept.byteLength < piece.byteLength) truncated = true;
  }, killSignal);
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { text: new TextDecoder().decode(combined), truncated };
}

/** A process that was started with `detached: true`, so that it leads a process group of its own from the start. */
interface OwnGroupProcess {
  readonly pid: number;
  readonly exitCode: number | null;
  readonly signalCode: number | NodeJS.Signals | null;
  kill(signal?: number | NodeJS.Signals): void;
}

const ENDING_SIGNALS: ReadonlySet<number | NodeJS.Signals> = new Set(['SIGHUP', 'SIGINT', 'SIGQUIT', 'SIGTERM'] as const);

function signalGroup(pid: number, signal: number | NodeJS.Signals): boolean {
  if (process.platform === 'win32' || pid <= 0) return false;
  try {
    return process.kill(-pid, signal);
  } catch {
    return false;
  }
}

function isProcess(pid: number): boolean {
  try {
    return process.kill(pid, 0);
  } catch (err) {
    return !(err instanceof Error && 'code' in err && err.code === 'ESRCH');
  }
}

/**
 * Sends a signal to a command and to everything in its process group, or to what is left of the group when the command
 * itself has ended. A sandbox of bubblewrap has always ended at once with bubblewrap itself. While it is still being set
 * up it can't do that yet and ignores every signal but SIGKILL, so it gets that one too.
 */
export function signalCommand(proc: OwnGroupProcess, signal: number | NodeJS.Signals, sandboxedWithBwrap: boolean): void {
  if (proc.exitCode !== null || proc.signalCode !== null) {
    // While something is left in the group, no other process gets the number of the one that has ended.
    if (!isProcess(proc.pid)) signalGroup(proc.pid, signal);
    return;
  }
  signalGroup(proc.pid, signal);
  if (sandboxedWithBwrap && ENDING_SIGNALS.has(signal)) signalGroup(proc.pid, 'SIGKILL');
  try {
    proc.kill(signal);
  } catch {
    // It has ended.
  }
}

/** How long a command has to end by itself. */
const COMMAND_GRACE_MS = 1_500;
/** How long the system may take to clear away a command that was killed. */
const KILLED_MS = 1_000;
const LOOK_AGAIN_MS = 10;

interface EndOptions {
  readonly sandboxedWithBwrap: boolean;
  readonly onForced?: (() => void) | undefined;
}

/** Those that were told to end and were not ended by force yet. */
const endingCommands = new Map<OwnGroupProcess, EndOptions>();
/** How many times GoodVibes ends in this process: then a command has as long as it works. */
let ends = 0;

/**
 * Ends a command with everything in its process group: gently first, and after 1.5 s by force. Then `onForced` is called,
 * since something that has left the group may still hold its output open.
 */
export function endCommand(proc: OwnGroupProcess, options: EndOptions): void {
  signalCommand(proc, 'SIGTERM', options.sandboxedWithBwrap);
  endingCommands.set(proc, options);
  unrefTimer(setTimeout(() => {
    if (ends === 0 || !isThere(proc)) endByForce(proc);
  }, COMMAND_GRACE_MS));
}

function endByForce(proc: OwnGroupProcess): void {
  const options = endingCommands.get(proc);
  if (!options) return;
  endingCommands.delete(proc);
  signalCommand(proc, 'SIGKILL', options.sandboxedWithBwrap);
  options.onForced?.();
}

const isThere = (proc: OwnGroupProcess): boolean => (process.platform === 'win32' ? proc.exitCode === null : signalGroup(proc.pid, 0));

/** Commands that were told to end, and have their process group for themselves, are not told again. */
export function endingGroups(): ReadonlySet<number> {
  return new Set([...endingCommands.keys()].map(({ pid }) => pid));
}

/**
 * For when GoodVibes itself ends: from now on a command that is told to end has as long as it goes on working, and one
 * that does nothing is ended by force. The function it returns is called once nothing more is told to end, and settles
 * when all have ended. One that hangs in the system is not waited for.
 */
export function letCommandsFinish(say: SayWaiting): () => Promise<void> {
  ends += 1;
  const allTold = new AbortController();
  const forced: OwnGroupProcess[] = [];
  const ended = endToldPrograms({
    left: async () => {
      const there = [...endingCommands.keys()].filter(isThere);
      return there.length > 0 ? processesOfGroups(there.map(({ pid }) => pid)) : new Map();
    },
    kill: (programs) => {
      for (const proc of [...endingCommands.keys()].filter(({ pid }) => programs.has(pid))) {
        forced.push(proc);
        endByForce(proc);
      }
    },
    say,
    allTold: allTold.signal,
  });
  // Awaited only at the end. Until then, a failure must not end GoodVibes while that still stores what it has.
  ended.catch(() => {});
  return async () => {
    allTold.abort();
    await ended;
    ends -= 1;
    for (const proc of [...endingCommands.keys()].filter((one) => !isThere(one))) endingCommands.delete(proc);
    for (const giveUpAt = Date.now() + KILLED_MS; Date.now() < giveUpAt && forced.some(isThere);) {
      await new Promise((resolve) => setTimeout(resolve, LOOK_AGAIN_MS));
    }
  };
}

/**
 * Run a subprocess through GoodVibes's contained execution layer:
 * - enforces workspace root containment when provided
 * - strips ambient secret environment variables unless explicitly allowlisted
 * - wraps with Linux `bwrap` or macOS Seatbelt (`sandbox-exec`) when requested and available
 * - enforces bounded output capture, timeout, and clean AbortSignal termination
 */
export async function runContained(
  argv: readonly string[],
  options: ContainedRunOptions,
): Promise<ContainedRunResult> {
  if (argv.length === 0) throw new Error('runContained requires a non-empty argv');
  const { workspaceRoot, additionalWorkspaceRoots = [] } = options;
  if (workspaceRoot) assertSafeWorkspaceDir(workspaceRoot, 'workspace root');
  const cwd = !workspaceRoot
    ? assertSafeWorkspaceDir(options.cwd, 'command working directory')
    : additionalWorkspaceRoots.length > 0
      ? assertWithinAnyWorkspace([workspaceRoot, ...additionalWorkspaceRoots], options.cwd).resolvedPath
      : assertWithinWorkspace(workspaceRoot, options.cwd);
  const maxBytes = options.maxOutputBytes ?? 256 * 1024;
  const startedAt = Date.now();

  const wantsSandbox = Boolean(options.useBubblewrap || options.boundary === 'required' || options.isolateNetwork);
  if (wantsSandbox) await untilSandboxIsKnown();
  const needsPrivateTmp =
    wantsSandbox
    && (
      (process.platform === 'darwin' && detectSeatbeltPath() !== null)
      || (process.platform === 'linux' && detectBubblewrapPath() === null && detectLandlockBackend() !== null)
    );
  const madeTmpDir = needsPrivateTmp && !options.sessionFolder ? mkdtempSync(join(tmpdir(), 'gv-sb-')) : undefined;
  const privateTmpDir = needsPrivateTmp && options.sessionFolder ? join(options.sessionFolder, 'tmp') : madeTmpDir;
  const tmp = needsPrivateTmp && options.sessionFolder ? temporaryPath(options.sessionFolder) : madeTmpDir;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  let release: (() => readonly string[]) | undefined;
  let hearPushes: ReturnType<typeof listenForPushes>;

  try {
    const given = {
      ...options.env,
      ...(tmp ? { TMPDIR: tmp, TEMP: tmp, TMP: tmp } : {}),
      // Without the others, a program looks for its folders in its home folder.
      ...(options.homeFolder
        ? { HOME: options.homeFolder, XDG_CONFIG_HOME: undefined, XDG_DATA_HOME: undefined, XDG_CACHE_HOME: undefined, XDG_STATE_HOME: undefined }
        : {}),
    };
    const env = options.exactEnv
      ? definedEnv(given)
      : options.replaceEnv
        ? stripDynamicLinkerEnv(given, options.allowDangerousEnvKeys)
        : buildSanitizedEnv(process.env, given, options.allowSecretEnvKeys, options.allowDangerousEnvKeys);

    const wrapped = wrapContainedCommand(argv, {
      cwd,
      isCheckedCwd: true,
      withoutSystemGitSettings: isWithoutSystemGitSettings(env),
      useBubblewrap: options.useBubblewrap,
      boundary: options.boundary,
      isolateNetwork: options.isolateNetwork,
      privateTmpDir,
      extraRoBinds: options.extraRoBinds,
      extraRwBinds: options.extraRwBinds,
      readOnlyCwd: options.readOnlyCwd,
      ownFolderOnly: options.ownFolderOnly,
      isOwnBun: options.isOwnBun,
      sessionFolder: options.sessionFolder,
      homeFolder: options.homeFolder,
      isDetached: true,
      resourceLimits: options.resourceLimits,
    });
    const { cmd, sandboxedWithBwrap, sandboxBackend, containmentStatus, containmentWarning } = wrapped;
    release = wrapped.release;
    hearPushes = listenForPushes(wrapped, options.pushesOf, env);

    let timedOut = false;
    let aborted = false;

    const hasRunOut = watchMemory();
    const start = () => Bun.spawn(cmd, {
      cwd,
      env,
      stdin: options.input ?? 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
      detached: true,
    });
    const proc = startIn(cwd, () => (options.typedByUser ? start() : startExpendable(start)));

    const readerKillController = new AbortController();
    let isEnding = false;
    const terminateProcess = (): void => {
      if (isEnding) return;
      isEnding = true;
      endCommand(proc, { sandboxedWithBwrap, onForced: () => readerKillController.abort() });
    };

    onAbort = (): void => {
      aborted = true;
      terminateProcess();
    };
    if (options.signal) {
      if (options.signal.aborted) onAbort();
      else options.signal.addEventListener('abort', onAbort, { once: true });
    }

    if (options.timeoutMs && options.timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        terminateProcess();
      }, options.timeoutMs);
    }
    options.onStart?.(proc.pid);

    const { longOutput } = options;
    const readOutput = async (
      stream: ReadableStream<Uint8Array>,
      onPiece: ((piece: Uint8Array) => Promise<void> | void) | undefined,
    ): Promise<{ text: string; truncated: boolean; whole?: WholeOutput | undefined }> => {
      if (!longOutput || onPiece) return readStreamBounded(stream, maxBytes, readerKillController.signal, onPiece);
      const { shown, folder } = longOutput;
      const output = new LongOutput(shown, folder === undefined ? undefined : { folder, shownAs: sandboxedWithBwrap ? '/tmp' : folder });
      await readPieces(stream, (piece) => output.add(piece), readerKillController.signal);
      await output.finish();
      return { text: output.text(), truncated: output.whole !== undefined, whole: output.whole };
    };
    const [stdoutRes, stderrRes, exitCode] = await Promise.all([
      readOutput(proc.stdout, options.onOutput),
      readOutput(proc.stderr, options.onErrorOutput),
      proc.exited,
    ]);
    const newFileNotes = release?.() ?? [];
    const pushes = hearPushes?.();
    hearPushes = undefined;
    return {
      exitCode,
      stdout: stdoutRes.text,
      stderr: stderrRes.text,
      timedOut,
      aborted,
      ...(exitCode !== 0 && hasRunOut() ? { outOfMemory: true } : {}),
      truncated: stdoutRes.truncated || stderrRes.truncated,
      ...(stdoutRes.whole ? { wholeStdout: stdoutRes.whole } : {}),
      ...(stderrRes.whole ? { wholeStderr: stderrRes.whole } : {}),
      durationMs: Date.now() - startedAt,
      sandboxedWithBwrap,
      sandboxBackend,
      containmentStatus,
      ...(containmentWarning !== undefined ? { containmentWarning } : {}),
      ...(newFileNotes.length > 0 ? { newFileNotes } : {}),
      ...(pushes ? { pushes } : {}),
    };
  } finally {
    release?.();
    void hearPushes?.();
    if (timer) clearTimeout(timer);
    if (onAbort) options.signal?.removeEventListener('abort', onAbort);
    if (madeTmpDir) {
      try { removeTreeSync(madeTmpDir); } catch { /* ignore cleanup errors */ }
    }
  }
}

/**
 * Run an interactive owner-initiated TTY command (such as `$EDITOR` or `xdg-open`)
 * with inherited stdio and no shell interpolation.
 */
export function runInteractiveTtyCommand(
  cmd: readonly string[],
  options?: { readonly cwd?: string | undefined; readonly env?: Readonly<Record<string, string | undefined>> | undefined },
): number {
  if (cmd.length === 0 || !cmd[0]?.trim()) {
    throw new Error('Interactive command argv must not be empty');
  }
  const proc = Bun.spawnSync([...cmd], {
    cwd: options?.cwd ?? process.cwd(),
    env: options?.env ? buildSanitizedEnv(options.env) : buildSanitizedEnv(process.env),
    stdin: 'inherit',
    stdout: 'inherit',
    stderr: 'inherit',
  });
  return proc.exitCode ?? 1;
}

let launcher: Bun.Subprocess<'pipe', 'ignore', 'ignore'> | undefined;

/**
 * For a program of the user that is about to run the service in its own process. From then on what this process starts carries
 * the service's mark (see `markWhatIsStarted`), and a browser that carries it doesn't sign in to the web app by itself. So
 * a shell started before is kept, and starts what the user opens.
 */
export function keepLauncher(): void {
  if (process.platform !== 'linux' || launcher) return;
  launcher = Bun.spawn(['/bin/sh', '-c', 'while IFS= read -r line; do (eval "$line") </dev/null >/dev/null 2>&1 & done'], {
    cwd: '/',
    env: buildSanitizedEnv(process.env),
    stdin: 'pipe',
    stdout: 'ignore',
    stderr: 'ignore',
  });
  launcher.unref();
}

/**
 * Launch a detached owner-initiated desktop helper (such as `xdg-open` / `open` for `--open`)
 * with ignored stdio and `unref()` so it never blocks or gets killed after a short timeout.
 */
export function launchDetachedCommand(
  cmd: readonly string[],
  options?: { readonly cwd?: string | undefined; readonly env?: Readonly<Record<string, string | undefined>> | undefined },
): void {
  if (cmd.length === 0 || !cmd[0]?.trim()) return;
  const line = `cd ${quote(options?.cwd ?? process.cwd())} && exec ${cmd.map(quote).join(' ')}`;
  if (launcher?.exitCode === null && !options?.env && !line.includes('\n')) {
    void launcher.stdin.write(`${line}\n`);
    void launcher.stdin.flush();
    return;
  }
  const proc = Bun.spawn([...cmd], {
    cwd: options?.cwd ?? process.cwd(),
    env: options?.env ? buildSanitizedEnv(options.env) : buildSanitizedEnv(process.env),
    stdin: 'ignore',
    stdout: 'ignore',
    stderr: 'ignore',
  });
  proc.unref();
}

// ---------------------------------------------------------------------------
// Long-Running Contained Process Spawning & Graceful Teardown (CLI Harnesses / ACP)
// ---------------------------------------------------------------------------

export type SpawnSandboxPolicy = 'contain' | 'host';

export interface ContainedProcessOptions {
  readonly cwd: string;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  /** `env` is the complete environment: pass it on unchanged. */
  readonly exactEnv?: boolean | undefined;
  /** Ambient secret env keys explicitly permitted through `buildSanitizedEnv` (default: none). */
  readonly allowSecretEnvKeys?: readonly string[] | undefined;
  /** Explicit dangerous-env allowlist honored ONLY when `options.env` is supplied (never from ambient `process.env`). */
  readonly allowDangerousEnvKeys?: readonly string[] | undefined;
  readonly stdin?: 'pipe' | 'ignore' | undefined;
  readonly stdout?: 'pipe' | 'ignore' | undefined;
  readonly stderr?: 'pipe' | 'ignore' | undefined;
  /** `'contain'` (default) wraps with OS `bwrap`/Seatbelt via `wrapContainedCommand`; `'host'` runs directly with sanitized env. */
  readonly sandboxPolicy?: SpawnSandboxPolicy | undefined;
  readonly boundary?: 'host-allowed' | 'required' | undefined;
  readonly isolateNetwork?: boolean | undefined;
  readonly extraRoBinds?: readonly string[] | undefined;
  readonly extraRwBinds?: readonly string[] | undefined;
  readonly readOnlyCwd?: boolean | undefined;
  /** For the agent's own commands: see `wrapContainedCommand`. */
  readonly sessionFolder?: string | undefined;
  /** For a command that starts no other program by its name, such as Git runs of GoodVibes itself. */
  readonly noOtherPrograms?: boolean | undefined;
  readonly resourceLimits?: ContainmentResourceLimits | undefined;
  /**
   * Only with `sandboxPolicy: 'host'`: a command that is given `argv` behind its own arguments and in the
   * end replaces itself with it, so the process keeps its number. It leads a process group, and finds as
   * descriptor 3 a pipe whose other end only this process holds.
   */
  readonly launcher?: readonly string[] | undefined;
  /** Optional observer invoked when `sandboxPolicy: 'contain'` cannot activate OS containment and falls back under `boundary: 'host-allowed'`. */
  readonly onContainmentFallback?: ((warning: string) => void) | undefined;
}

export interface ContainedProcessHandle {
  readonly pid: number;
  readonly stdin?: { write(data: string | Uint8Array): unknown; flush?: () => unknown; end?: () => unknown } | undefined;
  readonly stdout?: ReadableStream<Uint8Array> | undefined;
  readonly stderr?: ReadableStream<Uint8Array> | undefined;
  readonly exited: Promise<number>;
  readonly sandboxBackend: SandboxBackend;
  readonly sandboxedWithBwrap: boolean;
  readonly wrappedCmd: readonly string[];
  /** Explicit containment posture: `'active'` (bwrap/seatbelt), `'unavailable'` (`sandboxPolicy: 'contain'` fell back to host), or `'host'`. */
  readonly containmentStatus: 'active' | 'unavailable' | 'host';
  /** Populated whenever `containmentStatus === 'unavailable'`. */
  readonly containmentWarning?: string | undefined;
  /** Writes a line into the pipe the `launcher` was given. */
  readonly tellLauncher?: ((line: string) => void) | undefined;
  kill(signal?: number | NodeJS.Signals): void;
}

/**
 * Single canonical long-running subprocess launcher used by ALL external CLI harnesses
 * (`claude-code`, `codex`, `opencode`, `muse`, `acp`) and local plugins:
 * - enforces `assertSafeWorkspaceDir(cwd)`
 * - strips ambient secret env vars (`*_API_KEY`, `*_TOKEN`, `*_SECRET`, etc.) and dynamic-linker / injection vars via `buildSanitizedEnv` unless explicitly allowlisted
 * - wraps via `wrapContainedCommand` (`bwrap` / Seatbelt) whenever `sandboxPolicy !== 'host'`
 * - allocates and cleans up a private Seatbelt `TMPDIR` on macOS.
 */
export function spawnContainedProcess(
  argv: readonly string[],
  options: ContainedProcessOptions,
): ContainedProcessHandle {
  if (argv.length === 0 || !argv[0]?.trim()) {
    throw new Error('spawnContainedProcess requires a non-empty argv');
  }
  const safeCwd = assertSafeWorkspaceDir(options.cwd, 'harness working directory');
  const policy: SpawnSandboxPolicy = options.sandboxPolicy ?? 'contain';
  const useSandbox = policy === 'contain';
  assertLeadsWhereAdded(options.cwd, safeCwd, useSandbox);
  if (!useSandbox && (options.boundary === 'required' || options.isolateNetwork === true)) {
    throw new ContainmentUnavailableError(
      'Cannot satisfy boundary="required" or isolateNetwork=true when sandboxPolicy="host".',
    );
  }

  const needsPrivateTmp =
    useSandbox
    && (
      (process.platform === 'darwin' && detectSeatbeltPath() !== null)
      || (process.platform === 'linux' && detectBubblewrapPath() === null && detectLandlockBackend() !== null)
    );
  const madeTmpDir = needsPrivateTmp && !options.sessionFolder ? mkdtempSync(join(tmpdir(), 'gv-sb-proc-')) : undefined;
  const privateTmpDir = needsPrivateTmp && options.sessionFolder ? join(options.sessionFolder, 'tmp') : madeTmpDir;
  let release: (() => readonly string[]) | undefined;

  try {
    let explicitDangerousOverrides: Record<string, string | undefined> | undefined;
    if (options.env && options.allowDangerousEnvKeys && options.allowDangerousEnvKeys.length > 0) {
      const allowSecret = new Set(options.allowSecretEnvKeys ?? []);
      const allowDangerous = new Set(options.allowDangerousEnvKeys.map((k) => k.trim().toUpperCase()).filter(Boolean));
      for (const [k, v] of Object.entries(options.env)) {
        if (v === undefined) continue;
        const upper = k.toUpperCase();
        if (!(isDangerousEnvKey(k) || SANDBOX_TLS_OVERRIDE_ENV_KEYS.has(upper)) || !allowDangerous.has(upper)) continue;
        if (!allowSecret.has(k) && SECRET_ENV_PATTERN.test(k)) continue;
        explicitDangerousOverrides ??= {};
        explicitDangerousOverrides[k] = v;
      }
    }
    const cleanEnv = options.exactEnv
      ? definedEnv(options.env)
      : buildSanitizedEnv(
          options.env ? { ...options.env } : process.env,
          explicitDangerousOverrides,
          options.allowSecretEnvKeys,
          explicitDangerousOverrides ? options.allowDangerousEnvKeys : undefined,
        );
    // Or the caller has made a temporary folder for this program alone.
    const chosenTmp = options.exactEnv && options.sessionFolder ? cleanEnv['TMPDIR'] : undefined;
    const writable = options.sessionFolder ? [safeCwd, join(options.sessionFolder, 'tmp'), ...(options.extraRwBinds ?? [])] : [];
    const temporaryFolder = chosenTmp && writable.some((place) => isPathAtOrInside(chosenTmp, place)) ? chosenTmp : undefined;
    const tmp = needsPrivateTmp && !temporaryFolder && options.sessionFolder ? temporaryPath(options.sessionFolder) : madeTmpDir;
    if (tmp) {
      cleanEnv['TMPDIR'] = tmp;
      cleanEnv['TEMP'] = tmp;
      cleanEnv['TMP'] = tmp;
    }

    const wrapped = useSandbox
      ? wrapContainedCommand(argv, {
          cwd: safeCwd,
          isCheckedCwd: true,
          withoutSystemGitSettings: isWithoutSystemGitSettings(cleanEnv),
          useBubblewrap: true,
          boundary: options.boundary ?? 'host-allowed',
          isolateNetwork: options.isolateNetwork ?? false,
          privateTmpDir,
          extraRoBinds: options.extraRoBinds,
          extraRwBinds: options.extraRwBinds,
          readOnlyCwd: options.readOnlyCwd,
          sessionFolder: options.sessionFolder,
          temporaryFolder,
          noOtherPrograms: options.noOtherPrograms,
          isDetached: true,
          resourceLimits: options.resourceLimits,
        })
      : wrapContainedCommand(argv, {
          cwd: safeCwd,
          useBubblewrap: false,
          boundary: 'host-allowed',
          isolateNetwork: false,
          readOnlyCwd: options.readOnlyCwd,
          resourceLimits: options.resourceLimits,
        });
    release = wrapped.release;
    if (wrapped.containmentStatus === 'unavailable' && wrapped.containmentWarning) {
      if (options.onContainmentFallback) {
        options.onContainmentFallback(wrapped.containmentWarning);
      } else {
        console.warn(`[goodvibes:sandbox] ${wrapped.containmentWarning}`);
      }
    }

    const launcher = useSandbox ? undefined : options.launcher;
    const proc = startIn(safeCwd, () => startExpendable(() => (launcher
      ? Bun.spawn([...launcher, ...wrapped.cmd], {
          cwd: safeCwd,
          env: cleanEnv,
          stdio: [options.stdin ?? 'pipe', options.stdout ?? 'pipe', options.stderr ?? 'pipe', 'pipe'],
          detached: true,
        })
      : Bun.spawn(wrapped.cmd, {
          cwd: safeCwd,
          env: cleanEnv,
          stdin: options.stdin ?? 'pipe',
          stdout: options.stdout ?? 'pipe',
          stderr: options.stderr ?? 'pipe',
          detached: true,
        }))));

    let procExited = false;
    const isProcExited = (): boolean => procExited || proc.exitCode !== null || proc.signalCode !== null;
    let handle!: ContainedProcessHandle;
    const exited = proc.exited.finally(() => {
      procExited = true;
      exitedContainedProcesses.add(handle);
      for (const note of release?.() ?? []) console.warn(`[goodvibes:sandbox] ${note}`);
      if (madeTmpDir) {
        try { removeTreeSync(madeTmpDir); } catch { /* ignore */ }
      }
    });

    handle = {
      pid: proc.pid,
      stdin: options.stdin === 'ignore' ? undefined : proc.stdin,
      stdout: options.stdout === 'ignore' ? undefined : proc.stdout,
      stderr: options.stderr === 'ignore' ? undefined : proc.stderr,
      exited,
      sandboxBackend: wrapped.sandboxBackend,
      sandboxedWithBwrap: wrapped.sandboxedWithBwrap,
      wrappedCmd: wrapped.cmd,
      containmentStatus: wrapped.containmentStatus,
      ...(wrapped.containmentWarning !== undefined ? { containmentWarning: wrapped.containmentWarning } : {}),
      ...(launcher
        ? {
            tellLauncher: (line: string) => {
              // Never closed here: Bun 1.3 closes the descriptor with the process object, and by then the
              // number could be another file's.
              const pipe = proc.stdio[3];
              if (typeof pipe !== 'number') return;
              try {
                writeSync(pipe, `${line}\n`);
              } catch {
                // Nobody reads it any more.
              }
            },
          }
        : {}),
      kill: (sig?: number | NodeJS.Signals) => {
        if (!isProcExited()) signalCommand(proc, sig ?? 'SIGTERM', wrapped.sandboxedWithBwrap);
      },
    };
    liveContainedProcessCheck.set(handle, isProcExited);
    return handle;
  } catch (err) {
    release?.();
    if (madeTmpDir) {
      try { removeTreeSync(madeTmpDir); } catch { /* ignore */ }
    }
    throw err;
  }
}

const exitedContainedProcesses = new WeakSet<object>();
const liveContainedProcessCheck = new WeakMap<object, () => boolean>();

function hasSyncChildExitStatus(child: object): boolean {
  const rec = child as { readonly exitCode?: unknown; readonly signalCode?: unknown };
  return (
    typeof rec.exitCode === 'number'
    || (typeof rec.signalCode === 'string' && rec.signalCode.length > 0)
    || typeof rec.signalCode === 'number'
  );
}

export interface StopChildOptions {
  readonly cancel?: (() => Promise<void> | void) | undefined;
  readonly graceMs?: number | undefined;
  readonly forcedExitMs?: number | undefined;
}

/**
 * Deterministic graceful child teardown matching `main`'s `stopAcpChild`:
 * 1. Observe any already-settled `child.exited` (never signaling a reaped / PID-reusable child)
 * 2. Optional protocol cancel (bounded by `graceMs`)
 * 3. Close stdin + send `SIGTERM` + wait up to `graceMs` (default 250ms)
 * 4. Escalate to `SIGKILL` + wait up to `forcedExitMs` (default 5000ms)
 */
export async function stopChildGracefully(
  child: Pick<ContainedProcessHandle, 'kill'> & {
    readonly exited: Promise<unknown>;
    readonly pid?: number | undefined;
    readonly stdin?: ContainedProcessHandle['stdin'] | undefined;
  },
  options?: StopChildOptions,
): Promise<void> {
  const graceMs = Math.max(10, options?.graceMs ?? 250);
  const forcedExitMs = Math.max(50, options?.forcedExitMs ?? 5_000);

  const checkSyncExited = liveContainedProcessCheck.get(child);
  let exited = exitedContainedProcesses.has(child) || (checkSyncExited?.() ?? false) || hasSyncChildExitStatus(child);
  const markExited = (): void => {
    exited = true;
    exitedContainedProcesses.add(child);
  };
  const exitDone = child.exited.then(markExited, markExited);
  const isExited = (): boolean => (
    exited
    || exitedContainedProcesses.has(child)
    || (checkSyncExited?.() ?? false)
    || hasSyncChildExitStatus(child)
  );

  // Flush queued microtasks before sending any OS signal so an already-resolved
  // `child.exited` promise is observed before `process.kill(-pid, ...)` can fire
  // against an already-reaped (and potentially OS-recycled) PID.
  if (!isExited()) {
    await Promise.race([
      exitDone,
      Promise.resolve().then(() => undefined),
    ]);
  }
  if (isExited()) {
    try { child.stdin?.end?.(); } catch { /* ignore */ }
    return;
  }

  const waitWithTimer = async (ms: number): Promise<boolean> => {
    if (isExited()) return true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        exitDone,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, ms);
          unrefTimer(timer);
        }),
      ]);
      return isExited();
    } finally {
      if (timer) clearTimeout(timer);
    }
  };

  if (options?.cancel && !isExited()) {
    try {
      let cancelTimer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        Promise.resolve(options.cancel()).catch(() => {}),
        new Promise<void>((resolve) => {
          cancelTimer = setTimeout(resolve, graceMs);
          unrefTimer(cancelTimer);
        }),
      ]).finally(() => {
        if (cancelTimer) clearTimeout(cancelTimer);
      });
    } catch {
      // Ignore cancel errors during teardown
    }
  }

  try { child.stdin?.end?.(); } catch { /* ignore */ }
  if (isExited()) return;

  const signalChild = (sig: NodeJS.Signals): void => {
    if (isExited()) return;
    if (process.platform !== 'win32' && typeof child.pid === 'number' && child.pid > 0) {
      try { process.kill(-child.pid, sig); } catch { /* ignore if not pgid leader */ }
    }
    try { child.kill(sig); } catch { /* ignore */ }
  };

  signalChild('SIGTERM');
  if (await waitWithTimer(graceMs)) return;

  signalChild('SIGKILL');
  await waitWithTimer(forcedExitMs);
}
