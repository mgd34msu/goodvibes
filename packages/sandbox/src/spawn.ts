import { randomUUID } from 'node:crypto';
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
import { afterAwake } from './thread-cpu-time.ts';
import { countCommand, type EarlyProcess, prepareEarlySandbox, useEarlySandbox } from './prewarmed-sandbox.ts';
import {
  buildSanitizedEnv,
  isDangerousEnvKey,
  SANDBOX_TLS_OVERRIDE_ENV_KEYS,
  SECRET_ENV_PATTERN,
  sshAgentFor,
  stripDynamicLinkerEnv,
} from './env.ts';
import { endCommand, endLeftGroup } from './command-termination.ts';
import { noteLook } from './mac-fork-thread.ts';
import { isWithoutSystemGitSettings } from './git-identity.ts';
import type { ForGit } from './git-sandbox.ts';
import { listenForPushes } from './git-pushes.ts';
import type { GitPush } from './git-reports.ts';
import { openGitServers, type GitServers, type GitServersFor } from './git-servers.ts';
import { ReadsAfterEnd, readOn, type RestOfStream } from './background-output-reader.ts';
import { isEnding as isGoodVibesEnding } from './graceful-shutdown.ts';
import { detectLinuxCgroupAvailability, scopeTry } from './linux-cgroup.ts';
import type { RunFromFile } from './large-command-file.ts';
import { LongOutput, type OutputPlace, type WholeOutput } from './large-output.ts';
import { startExpendable, watchMemory } from './memory-shortage.ts';
import { markerFor, startWithOutputs, type OutputEnd } from './output-pipes.ts';
import { assertSafeWorkspaceDir, assertWithinAnyWorkspace, assertWithinWorkspace, isPathAtOrInside, startIn, type OwnProfile } from './paths.ts';
import type { PrivateFolder } from './private-folder.ts';
import { Progress, STUCK_AFTER_MS } from './stall-detection.ts';
import { assertLeadsWhereAdded } from './project-path-guard.ts';
import { removeIfPossible } from './file-permission-repair.ts';
import { removeWithContents, temporaryPath } from './session-folder.ts';
import { quote } from './shell.ts';
import { hasFinished, markForCommand, signalCommand, startMarked, type ProgramMark } from './process-ownership.ts';
import { QuestionToGit, withAnswers } from './worktree-git.ts';
import { wrapContainedCommand } from './wrap.ts';

// Register the sole Bun.spawnSync probe runner used by backend detection (`backends.ts`)
// so direct `Bun.spawn` / `Bun.spawnSync` calls in `@goodvibes/sandbox` remain confined to `spawn.ts`.
setBackendSyncProbeRunner((cmd, options) => {
  const res = Bun.spawnSync([...cmd], {
    stdio: ['ignore', options.stdout, options.stderr],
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
  /** `cwd` is a folder that GoodVibes has just made for this, such as one from `makeWorkFolder`. No program may start in GoodVibes' own folder otherwise. */
  readonly isWorkFolder?: boolean | undefined;
  readonly workspaceRoot?: string | undefined;
  readonly additionalWorkspaceRoots?: readonly string[] | undefined;
  readonly extraRoBinds?: readonly string[] | undefined;
  readonly extraRwBinds?: readonly string[] | undefined;
  readonly readOnlyCwd?: boolean | undefined;
  /** For programs of others, such as plugins: nothing of the repository around their folder is shown to them. */
  readonly ownFolderOnly?: boolean | undefined;
  /** `argv` begins with `bun` and is a program of GoodVibes: see `wrapContainedCommand`. */
  readonly isOwnBun?: boolean | undefined;
  /** For a script as the last word of `argv`: see `wrapContainedCommand`. */
  readonly runFromFile?: RunFromFile | undefined;
  /** For the agent's own commands: see `wrapContainedCommand`. */
  readonly sessionFolder?: string | undefined;
  /** For programs of others: a folder to use as their home folder, see `wrapContainedCommand`. */
  readonly homeFolder?: string | undefined;
  /** For a command that starts no other program by its name. */
  readonly noOtherPrograms?: boolean | undefined;
  /** For what GoodVibes itself looks at processes with. */
  readonly isLook?: boolean | undefined;
  /** A folder of GoodVibes' own in place of the home folder and `XDG_CONFIG_HOME`: a program finds its settings there. */
  readonly settingsFolder?: string | undefined;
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
  readonly longOutput?: {
    readonly shown: number;
    readonly folder?: string | undefined;
    /** Gets what gives the output there is so far, in about so many bytes, while the command still runs. */
    readonly onBegun?: ((soFar: (bytes: number) => string) => void) | undefined;
  } | undefined;
  /**
   * Gets what the command writes, as it comes. Then `stdout` stays empty, and there is no limit to it. The command goes on
   * no faster than what this returns.
   */
  readonly onOutput?: ((piece: Uint8Array) => Promise<void> | void) | undefined;
  /** The same for what it writes as errors, and `stderr`. */
  readonly onErrorOutput?: ((piece: Uint8Array) => Promise<void> | void) | undefined;
  /**
   * The result doesn't wait for what the command leaves running with the same outputs. What that writes later goes into a file in
   * this folder, and `newFileNotes` says so. It is that of `longOutput` where there is one. Without both, for a program that
   * GoodVibes reads itself, everything is waited for.
   */
  readonly laterOutput?: { readonly folder?: string | undefined } | undefined;
  /** What the command reads. Nothing without it. */
  readonly input?: Uint8Array | undefined;
  readonly signal?: AbortSignal | undefined;
  /** Gets the number of the process once it runs. */
  readonly onStart?: ((pid: number) => void) | undefined;
  /** The folder of the session, for `pushes` of the result: see `listenForPushes`. */
  readonly pushesOf?: string | undefined;
  /** What the command may reach with the sign-in of the person, in a sandbox with a network. */
  readonly gitServers?: GitServersFor | undefined;
  readonly boundary?: 'required' | 'host-allowed' | undefined;
  readonly isolateNetwork?: boolean | undefined;
  readonly useBubblewrap?: boolean | undefined;
  readonly resourceLimits?: ContainmentResourceLimits | undefined;
  /** Then `startExpendable` is not for it. */
  readonly typedByUser?: boolean | undefined;
  readonly forGit?: ForGit | undefined;
  /** What starts the command, instead of this process itself. It gets the command behind its own arguments, and `env` is what both will have. */
  readonly around?: ((env: Readonly<Record<string, string>>) => readonly string[]) | undefined;
  /** For a command that begins with what a `StartAround` has as its `start`: the one that it has as well. */
  readonly endMark?: string | undefined;
  /** The id the caller has for the command already, for what it has started to be found by. */
  readonly id?: string | undefined;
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
  /**
   * What to know about files the command newly made in the home folder, such as a name that was already taken, about errors that
   * come from what is closed to it, and about what it has left running.
   */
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

/** What an early sandbox says when nothing runs in it any more, see `EarlyStart`: `text`, and behind it the exit code. */
interface ToldEnd {
  readonly text: string;
  readonly onCode: (exitCode: number) => void;
}

const CODE_LENGTH = 3;

/**
 * What stands before `endMark`, and `behind` it. Until it has come and `more` bytes behind it, that is undefined, and what could be the
 * beginning of the mark is `held`.
 */
function splitAtMark(bytes: Buffer, endMark: Buffer, more: number): { readonly before: Buffer; readonly held: Buffer; readonly behind?: Buffer | undefined } {
  const at = bytes.indexOf(endMark);
  if (at >= 0) {
    const [before, behind] = [bytes.subarray(0, at), bytes.subarray(at + endMark.byteLength)];
    return behind.byteLength < more ? { before, held: bytes.subarray(at) } : { before, held: Buffer.alloc(0), behind };
  }
  let length = Math.min(endMark.byteLength - 1, bytes.byteLength);
  while (length > 0 && !bytes.subarray(-length).equals(endMark.subarray(0, length))) length -= 1;
  const cut = bytes.byteLength - length;
  return { before: bytes.subarray(0, cut), held: bytes.subarray(cut) };
}

/** Reads what nobody wants any more, for a program is ended when it writes into a pipe that nobody reads. */
async function passOver(reader: { read(): Promise<{ readonly done?: boolean | undefined }> }): Promise<void> {
  try {
    while (!(await reader.read()).done);
  } catch {
    // It has ended.
  }
}

/**
 * Hands on everything that comes until the end, or until `killSignal`. With `endMark` everything before that, see `StartAround`:
 * something that the program has left running can keep the stream open for as long as it runs. With `ended` everything that was
 * written until that settles, and what is returned then reads on, see `ReadsAfterEnd`.
 */
export async function readPieces(
  stream: ReadableStream<Uint8Array>,
  take: (piece: Uint8Array) => Promise<void> | void,
  killSignal?: AbortSignal,
  endMark?: string | ToldEnd,
  ended?: Promise<unknown>,
): Promise<RestOfStream | undefined> {
  const reader = stream.getReader();
  const onKill = (): void => {
    void reader.cancel().catch(() => {});
  };
  if (killSignal?.aborted) onKill();
  killSignal?.addEventListener('abort', onKill, { once: true });
  const toldEnd = typeof endMark === 'object' ? endMark : undefined;
  const givenMark = endMark === undefined ? undefined : Buffer.from(typeof endMark === 'object' ? endMark.text : endMark);
  let held = Buffer.alloc(0);
  let isOver = false;
  const reads = ended && new ReadsAfterEnd(ended, givenMark ? undefined : markerFor(stream));
  let rest: RestOfStream | undefined;
  const readRest = (first: () => ReturnType<typeof reader.read>, behind?: Buffer): RestOfStream => async (takeRest) => {
    try {
      if (behind && behind.byteLength > 0) await takeRest(behind);
      for (let one = await first(); !one.done; one = await reader.read()) if (one.value) await takeRest(one.value);
    } catch {
      // It has ended.
    }
  };
  try {
    while (!isOver) {
      const next = reader.read();
      if (reads && !(await reads.isOfCommand(next))) {
        rest = readRest(() => next);
        break;
      }
      const { value, done } = await next;
      if (done) break;
      if (!value) continue;
      const mark = givenMark ?? reads?.mark;
      if (!mark) {
        await take(value);
        continue;
      }
      const piece = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
      const { before, held: kept, behind } = splitAtMark(held.byteLength > 0 ? Buffer.concat([held, piece]) : piece, mark, toldEnd ? CODE_LENGTH : 0);
      isOver = behind !== undefined;
      held = Buffer.from(kept);
      if (before.byteLength > 0) await take(before);
      if (behind) toldEnd?.onCode(Number(behind.toString('latin1', 0, CODE_LENGTH)));
      if (behind && !givenMark) rest = readRest(() => reader.read(), behind);
    }
    if (held.byteLength > 0) await take(held);
  } catch {
    // Stream cancelled during forced termination
  } finally {
    reads?.stop();
    killSignal?.removeEventListener('abort', onKill);
    if (isOver && !rest) void passOver(reader);
    else if (!rest) reader.releaseLock();
  }
  return rest;
}

export async function readStreamBounded(
  stream: ReadableStream<Uint8Array> | null | undefined,
  maxBytes: number,
  killSignal?: AbortSignal,
  /** Gets the pieces instead, all of them. */
  onPiece?: (piece: Uint8Array) => Promise<void> | void,
  /** Both as for `readPieces`, which gives the `rest`. */
  endMark?: string | ToldEnd,
  ended?: Promise<unknown>,
): Promise<{ text: string; truncated: boolean; rest?: RestOfStream | undefined }> {
  if (!stream) return { text: '', truncated: false };
  if (onPiece) return { text: '', truncated: false, rest: await readPieces(stream, onPiece, killSignal, endMark, ended) };
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
  const rest = await readPieces(stream, (piece) => {
    const kept = piece.subarray(0, maxBytes - total);
    if (kept.byteLength > 0) chunks.push(kept);
    total += kept.byteLength;
    if (kept.byteLength < piece.byteLength) truncated = true;
  }, killSignal, endMark, ended);
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { text: new TextDecoder().decode(combined), truncated, rest };
}

/** Deletes the temporary folder of a program that has ended, which can have left thousands of files in it: everything else goes on. */
export async function removeTemporary(folder: string): Promise<void> {
  // Then nothing else has to go on, and nothing would finish it any more.
  if (isGoodVibesEnding()) removeIfPossible(folder);
  else await removeWithContents(folder).catch(() => {});
}

const startEarlySandbox = (cmd: readonly string[]): EarlyProcess =>
  startWithOutputs((stdout, stderr) => startExpendable(() => Bun.spawn([...cmd], { cwd: '/', env: {}, stdio: ['pipe', stdout, stderr], detached: true })));

/**
 * For whoever prepares a command for the sandbox and can wait. What Git has to be asked about the folders first, it is asked beside
 * everything else, and `prepare` begins anew with the answer: so it leaves nothing behind when it throws. Without this, everything
 * waits for Git. When `signal` ends the question, the command is prepared as if Git couldn't say it.
 */
export async function afterAskingGit<T>(prepare: () => T, signal?: AbortSignal): Promise<T> {
  const answers = new Map<string, boolean>();
  for (;;) {
    let question: QuestionToGit;
    try {
      return withAnswers(answers, prepare);
    } catch (err) {
      if (!(err instanceof QuestionToGit)) throw err;
      question = err;
    }
    const { exitCode, stdout } = await runContained(['git', ...question.args], {
      cwd: '/', isWorkFolder: true, signal, replaceEnv: true, env: { PATH: process.env['PATH'] ?? '/usr/bin:/bin', HOME: '/' }, boundary: 'host-allowed', maxOutputBytes: 1,
    }).catch(() => ({ exitCode: -1, stdout: '' }));
    answers.set(question.about, question.answered(exitCode, stdout !== ''));
  }
}

/**
 * The same for whoever can wait now, but not in the moment the program starts, which is in the sandbox with these folders. GoodVibes
 * then knows what Git says about them, unless its index has changed again by the start.
 */
export async function askGitBeforehand(
  { cwd, extraRwBinds, extraRoBinds, readOnlyCwd, sessionFolder }: Pick<ContainedProcessOptions, 'cwd' | 'extraRwBinds' | 'extraRoBinds' | 'readOnlyCwd' | 'sessionFolder'>,
  signal?: AbortSignal,
): Promise<void> {
  await untilSandboxIsKnown();
  const ask = () => wrapContainedCommand([], { cwd, extraRwBinds, extraRoBinds, readOnlyCwd, sessionFolder, useBubblewrap: true, isOnlyToAsk: true });
  // Whatever is wrong with the folders, the start says it.
  await afterAskingGit(ask, signal).catch(() => {});
}

/** In bubblewrap a command has a `/tmp` of its own and doesn't see the temporary folder of the person, which can be anywhere. */
function useTmpOfSandbox(env: Record<string, string | undefined>): void {
  for (const name of ['TMPDIR', 'TEMP', 'TMP']) {
    if (env[name] !== undefined && env[name] === process.env[name]) env[name] = '/tmp';
  }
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
  const root = workspaceRoot ? assertSafeWorkspaceDir(workspaceRoot, 'workspace root') : undefined;
  const cwd = options.isWorkFolder
    ? options.cwd
    : !workspaceRoot || root === undefined
      ? assertSafeWorkspaceDir(options.cwd, 'command working directory')
      : additionalWorkspaceRoots.length > 0
        ? assertWithinAnyWorkspace([workspaceRoot, ...additionalWorkspaceRoots], options.cwd).resolvedPath
        // Most commands run there.
        : options.cwd === workspaceRoot ? root : assertWithinWorkspace(workspaceRoot, options.cwd);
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
  let callOffLimit: (() => void) | undefined;
  let onAbort: (() => void) | undefined;
  let release: (() => readonly string[]) | undefined;
  let hearPushes: ReturnType<typeof listenForPushes>;
  let servers: GitServers | undefined;

  try {
    if (options.gitServers && wantsSandbox && !options.isolateNetwork) servers = await openGitServers(options.gitServers);
    const given = {
      ...options.env,
      ...(tmp ? { TMPDIR: tmp, TEMP: tmp, TMP: tmp } : {}),
      // Without the others, a program looks for its folders in its home folder.
      ...(options.homeFolder
        ? { HOME: options.homeFolder, XDG_CONFIG_HOME: undefined, XDG_DATA_HOME: undefined, XDG_CACHE_HOME: undefined, XDG_STATE_HOME: undefined }
        : {}),
      ...(options.settingsFolder ? { HOME: options.settingsFolder, XDG_CONFIG_HOME: options.settingsFolder } : {}),
    };
    const env = options.exactEnv
      ? definedEnv(given)
      : options.replaceEnv
        ? stripDynamicLinkerEnv(given, options.allowDangerousEnvKeys)
        : buildSanitizedEnv(process.env, given, options.allowSecretEnvKeys, options.allowDangerousEnvKeys);

    const wrap = () => wrapContainedCommand(argv, {
      cwd,
      isCheckedCwd: true,
      namedCwd: options.cwd,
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
      runFromFile: options.runFromFile,
      sessionFolder: options.sessionFolder,
      homeFolder: options.homeFolder,
      settingsFolder: options.settingsFolder,
      serversFolder: servers?.folder,
      noOtherPrograms: options.noOtherPrograms,
      forGit: options.forGit,
      isDetached: true,
      resourceLimits: options.resourceLimits,
      id: options.id,
    });
    const wrapped = wantsSandbox ? await afterAskingGit(wrap, options.signal) : wrap();
    const { cmd, sandboxedWithBwrap, processesAbove, sandboxBackend, containmentStatus, containmentWarning } = wrapped;
    release = wrapped.release;
    hearPushes = listenForPushes(wrapped, options.pushesOf, env);
    servers?.addTo(env, wrapped);
    if (sandboxedWithBwrap && !options.sessionFolder) useTmpOfSandbox(env);

    let timedOut = false;
    let aborted = false;

    const mark = options.exactEnv ? {} : markForCommand({ ...wrapped, id: wrapped.id ?? options.id });
    const keys = options.exactEnv || options.replaceEnv ? {} : sshAgentFor(containmentStatus);
    const all = { ...keys, ...env, ...mark };
    const around = options.around?.(all) ?? [];
    const start = (out: OutputEnd, err: OutputEnd) => startMarked(mark, containmentStatus === 'active', (descriptors) => Bun.spawn([...around, ...cmd], {
      cwd,
      env: all,
      stdio: [options.input ?? 'ignore', out, err, ...descriptors],
      detached: true,
    }));
    // Only the agent's commands come one after the other.
    const early = options.sessionFolder && !options.input && !options.typedByUser && !options.around && options.endMark === undefined ? wrapped.early : undefined;
    const lastWord = randomUUID();
    const ready = early && useEarlySandbox(early, cwd, all, lastWord);
    const { proc, stdout, stderr } = ready
      ?? startWithOutputs((out, err) => startIn(cwd, () => (options.typedByUser ? start(out, err) : startExpendable(() => start(out, err)))));
    // From here on it runs beside what is done here.
    const hasRunOut = watchMemory();
    if (options.isLook) noteLook(proc.pid);
    if (early) countCommand();
    const told = Promise.withResolvers<number>();
    // When nothing of the command runs any more. The process of the sandbox ends when the kernel has taken down its mounts as well.
    const ended = ready ? Promise.race([told.promise, proc.exited]) : proc.exited;
    const endMarks = ready ? [lastWord, { text: lastWord, onCode: told.resolve }] as const : [options.endMark, options.endMark] as const;
    void proc.exited.finally(() => {
      hasFinished(mark);
      servers?.end();
    });
    // After one that was stopped, GoodVibes itself may be about to end.
    if (early) void ended.finally(() => { prepareEarlySandbox(early, aborted ? undefined : startEarlySandbox); });

    const readerKillController = new AbortController();
    let isEnding = false;
    const terminateProcess = (): void => {
      if (isEnding) return;
      isEnding = true;
      endCommand({ proc, sandboxedWithBwrap, processesAbove, mark }, () => readerKillController.abort());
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
      callOffLimit = afterAwake(options.timeoutMs, () => {
        timedOut = true;
        terminateProcess();
      });
    }
    options.onStart?.(proc.pid);

    const { longOutput, laterOutput = longOutput } = options;
    const endedByItself = laterOutput && proc.exited.then(() => (isEnding ? new Promise<void>(() => {}) : undefined));
    const placeIn = (folder: string | undefined): OutputPlace | undefined => (folder === undefined ? undefined : { folder, shownAs: sandboxedWithBwrap ? '/tmp' : folder });
    const outputs: LongOutput[] = [];
    longOutput?.onBegun?.((bytes) => outputs.map((output) => output.text(bytes)).filter(Boolean).join('\n'));
    const readOutput = async (
      stream: ReadableStream<Uint8Array>,
      onPiece: ((piece: Uint8Array) => Promise<void> | void) | undefined,
      endMark: string | ToldEnd | undefined,
    ): Promise<{ text: string; truncated: boolean; whole?: WholeOutput | undefined; rest?: RestOfStream | undefined }> => {
      if (!longOutput || onPiece) return readStreamBounded(stream, maxBytes, readerKillController.signal, onPiece, endMark, endedByItself);
      const output = new LongOutput(longOutput.shown, placeIn(longOutput.folder));
      outputs.push(output);
      const rest = await readPieces(stream, (piece) => output.add(piece), readerKillController.signal, endMark, endedByItself);
      await output.finish();
      return { text: output.text(), truncated: output.whole !== undefined, whole: output.whole, rest };
    };
    const [stdoutRes, stderrRes, exitCode] = await Promise.all([
      readOutput(stdout, options.onOutput, endMarks[0]),
      readOutput(stderr, options.onErrorOutput, endMarks[1]),
      ended,
    ]);
    const said = `${stdoutRes.text}\n${stderrRes.text}`;
    const newFileNotes = [...((await wrapped.releaseInSteps?.()) ?? []), ...(wrapped.explain?.(said) ?? []), ...(servers?.notes(said) ?? [])];
    const rests = [stdoutRes.rest, stderrRes.rest].filter((rest) => rest !== undefined);
    if (rests.length > 0) {
      const words = readOn(rests, isEnding ? undefined : placeIn(laterOutput?.folder));
      if (!isEnding) newFileNotes.push(await words);
    }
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
    servers?.end();
    callOffLimit?.();
    if (onAbort) options.signal?.removeEventListener('abort', onAbort);
    if (madeTmpDir) await removeTemporary(madeTmpDir);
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
  /** For scripts of the person, which open their outputs by name too, see `startWithOutputs`. Both have to be read, or cancelled. */
  readonly hasOutputsByName?: boolean | undefined;
  /** `'contain'` (default) wraps with OS `bwrap`/Seatbelt via `wrapContainedCommand`; `'host'` runs directly with sanitized env. */
  readonly sandboxPolicy?: SpawnSandboxPolicy | undefined;
  readonly boundary?: 'host-allowed' | 'required' | undefined;
  readonly isolateNetwork?: boolean | undefined;
  readonly extraRoBinds?: readonly string[] | undefined;
  readonly extraRwBinds?: readonly string[] | undefined;
  /** See `wrapContainedCommand`. */
  readonly ownProfile?: OwnProfile | undefined;
  readonly readOnlyCwd?: boolean | undefined;
  /** For the agent's own commands: see `wrapContainedCommand`. */
  readonly sessionFolder?: string | undefined;
  /** For a command that starts no other program by its name, such as Git runs of GoodVibes itself. */
  readonly noOtherPrograms?: boolean | undefined;
  readonly forGit?: ForGit | undefined;
  /** What starts the sandbox, instead of this process itself. It gets the command behind its own arguments. */
  readonly around?: readonly string[] | undefined;
  /** Only with `sandboxPolicy: 'contain'`: what the command leaves running goes on in every sandbox, see `wrapContainedCommand`. */
  readonly thoseLeft?: Pick<PrivateFolder, 'forThoseLeft' | 'isLater'> | undefined;
  readonly resourceLimits?: ContainmentResourceLimits | undefined;
  /**
   * Only with `sandboxPolicy: 'host'`: a command that is given `argv` behind its own arguments and in the
   * end replaces itself with it, so the process keeps its number. It leads a process group, and finds as
   * descriptor 3 a pipe whose other end only this process holds. `mark` is already in `env`; what comes
   * with it from `startMarked` stands behind that pipe.
   */
  readonly launcher?: { readonly argv: readonly string[]; readonly mark: ProgramMark } | undefined;
  /** Only with `sandboxPolicy: 'contain'`: the id the caller has for the command already, for what it has started to be found by. */
  readonly id?: string | undefined;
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
 * The input of a program. When the program ends in the middle of a write, the promise of that write rejects, mostly
 * where nobody waits for it, and a rejection that nobody takes ends GoodVibes. Whoever awaits the write still hears of it.
 */
export function inputOf(stdin: NonNullable<ContainedProcessHandle['stdin']>): NonNullable<ContainedProcessHandle['stdin']> {
  const taken = (written: unknown): unknown => {
    if (written instanceof Promise) written.catch(() => {});
    return written;
  };
  return {
    write: (data) => taken(stdin.write(data)),
    flush: () => taken(stdin.flush?.()),
    end: () => taken(stdin.end?.()),
  };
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
          namedCwd: options.cwd,
          withoutSystemGitSettings: isWithoutSystemGitSettings(cleanEnv),
          useBubblewrap: true,
          boundary: options.boundary ?? 'host-allowed',
          isolateNetwork: options.isolateNetwork ?? false,
          privateTmpDir,
          extraRoBinds: options.extraRoBinds,
          extraRwBinds: options.extraRwBinds,
          ownProfile: options.ownProfile,
          readOnlyCwd: options.readOnlyCwd,
          sessionFolder: options.sessionFolder,
          temporaryFolder,
          noOtherPrograms: options.noOtherPrograms,
          forGit: options.forGit,
          isDetached: true,
          resourceLimits: options.resourceLimits,
          thoseLeft: options.thoseLeft?.forThoseLeft(),
          id: options.id,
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
    if (wrapped.sandboxedWithBwrap && !options.sessionFolder) useTmpOfSandbox(cleanEnv);
    if (wrapped.containmentStatus === 'unavailable' && wrapped.containmentWarning) {
      if (options.onContainmentFallback) {
        options.onContainmentFallback(wrapped.containmentWarning);
      } else {
        console.warn(`[goodvibes:sandbox] ${wrapped.containmentWarning}`);
      }
    }

    const launcher = useSandbox ? undefined : options.launcher;
    // Whoever starts something on the host has its own way to end what that has started.
    const mark = useSandbox && !options.exactEnv ? markForCommand({ ...wrapped, id: wrapped.id ?? options.id }) : {};
    const keys = useSandbox && !options.exactEnv ? sshAgentFor(wrapped.containmentStatus) : {};
    const start = (stdout: OutputEnd | 'ignore', stderr: OutputEnd | 'ignore') => startIn(safeCwd, () => startExpendable(() => (launcher
      ? startMarked(launcher.mark, false, (descriptors) => Bun.spawn([...launcher.argv, ...wrapped.cmd], {
          cwd: safeCwd,
          env: cleanEnv,
          stdio: [options.stdin ?? 'pipe', stdout, stderr, 'pipe', ...descriptors],
          detached: true,
        }))
      : startMarked(mark, wrapped.containmentStatus === 'active', (descriptors) => Bun.spawn([...(options.around ?? []), ...wrapped.cmd], {
          cwd: safeCwd,
          env: { ...keys, ...cleanEnv, ...mark },
          stdio: [options.stdin ?? 'pipe', stdout, stderr, ...descriptors],
          detached: true,
        })))));
    const byName = options.hasOutputsByName ? startWithOutputs(start) : undefined;
    const proc = byName?.proc ?? start(options.stdout ?? 'pipe', options.stderr ?? 'pipe');
    const readable = (output: typeof proc.stdout): ReadableStream<Uint8Array> | undefined => (output instanceof ReadableStream ? output : undefined);

    const { sandboxedWithBwrap, processesAbove } = wrapped;
    // `launcher` stands above it too, but only without a sandbox.
    const command = { proc, sandboxedWithBwrap, processesAbove, mark };
    const withLauncher = launcher ? { ...command, mark: launcher.mark } : command;
    let procExited = false;
    const isProcExited = (): boolean => procExited || proc.exitCode !== null || proc.signalCode !== null;
    let handle!: ContainedProcessHandle;
    const exited = proc.exited.finally(async () => {
      procExited = true;
      exitedContainedProcesses.add(handle);
      hasFinished(mark);
      if (!options.thoseLeft?.isLater(wrapped)) for (const note of (await wrapped.releaseInSteps?.()) ?? []) console.warn(`[goodvibes:sandbox] ${note}`);
      if (madeTmpDir) await removeTemporary(madeTmpDir);
    });

    handle = {
      pid: proc.pid,
      stdin: options.stdin === 'ignore' || !proc.stdin ? undefined : inputOf(proc.stdin),
      stdout: byName?.stdout ?? readable(proc.stdout),
      stderr: byName?.stderr ?? readable(proc.stderr),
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
        if (!isProcExited()) signalCommand(withLauncher, sig ?? 'SIGTERM');
      },
    };
    liveContainedProcessCheck.set(handle, isProcExited);
    endersOfLeftGroups.set(handle, (graceIsOver, withGroup) => {
      if (withGroup) void graceIsOver.then(() => signalCommand(command, 'SIGKILL'));
      return endLeftGroup(command, graceIsOver);
    });
    return handle;
  } catch (err) {
    release?.();
    if (madeTmpDir) removeIfPossible(madeTmpDir);
    throw err;
  }
}

const exitedContainedProcesses = new WeakSet<object>();
const liveContainedProcessCheck = new WeakMap<object, () => boolean>();
const endersOfLeftGroups = new WeakMap<object, (graceIsOver: Promise<unknown>, withGroup: boolean) => Promise<void>>();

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
  /** What is left of its process group after `graceMs` is ended by force, also when the child itself has ended by then. */
  readonly withGroup?: boolean | undefined;
}

/**
 * Deterministic graceful child teardown matching `main`'s `stopAcpChild`:
 * 1. Observe any already-settled `child.exited` (never signaling a reaped / PID-reusable child)
 * 2. Optional protocol cancel (bounded by `graceMs`)
 * 3. Close stdin + send `SIGTERM` + wait up to `graceMs` (default 250ms)
 * 4. Escalate to `SIGKILL` + wait up to `forcedExitMs` (default 5000ms)
 *
 * What a sandboxed child has started outside its process group ends in the same two steps, without being waited for.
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
    // What was started here signals its group itself. Being told twice, many programs drop everything.
    if (checkSyncExited === undefined && process.platform !== 'win32' && typeof child.pid === 'number' && child.pid > 0) {
      try { process.kill(-child.pid, sig); } catch { /* ignore if not pgid leader */ }
    }
    try { child.kill(sig); } catch { /* ignore */ }
  };

  const graceIsOver = new Promise<void>((resolve) => { unrefTimer(setTimeout(resolve, graceMs)); });
  void endersOfLeftGroups.get(child)?.(graceIsOver, options?.withGroup === true).catch(() => {});
  signalChild('SIGTERM');
  if (await waitWithTimer(graceMs)) return;

  signalChild('SIGKILL');
  await waitWithTimer(forcedExitMs);
}
