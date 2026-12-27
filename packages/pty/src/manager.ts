import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { cutAt, lastChars, type SessionEvent, unrefTimer } from '@goodvibes/contracts';
import { redactLocalText } from '@goodvibes/redaction';
import {
  assertSafeWorkspaceDir,
  assertWithinWorkspace,
  buildSanitizedEnv,
  type ContainmentResourceLimits,
  hangUp,
  letFinish,
  type SandboxBackend,
  sshAgentFor,
  startIn,
  withoutService,
  wrapContainedCommand,
} from '@goodvibes/sandbox';
import {
  ALL_SIGNAL_KEYS,
  collectSessionOrphans,
  isLinuxRootPidRecycled,
  isProcessGroupAlive,
  isRootProcessStillSame,
  isSameProcessAlive,
  keysTaken,
  type PosixPsRunner,
  readLinuxProcStat,
  SIGNAL_KEYS,
  signalProcessSubtree,
  signalTrackedProcesses,
  snapshotProcessSubtree,
  type TrackedProcess,
  wrapPipeFallbackWithSetsid,
} from './posix-orphans.ts';
import {
  type EscapeStripState,
  sanitizeTerminalOutput,
  stripDangerousTerminalEscapesStreaming,
} from './sanitizer.ts';

export interface PtyAccessContext {
  /** Authenticated principal identity (e.g. `owner`, `device:<id>`, `session:<id>`). */
  readonly principalId?: string | undefined;
  /** Optional conversation/session binding for session-scoped principals or PTYs. */
  readonly sessionId?: string | undefined;
  /** True only for trusted owner / admin principals allowed to access any unscoped PTY. */
  readonly isAdmin?: boolean | undefined;
  /** Optional registered workspace roots permitted for non-admin callers. */
  readonly allowedWorkspaceRoots?: readonly string[] | undefined;
}

export interface PtySessionInfo {
  readonly ptyId: string;
  /** The apps call it by this, "Shell 2". It keeps the number until it is closed, and then the next one gets it. */
  readonly number?: number | undefined;
  readonly cwd: string;
  readonly shell: string;
  readonly cols: number;
  readonly rows: number;
  readonly running: boolean;
  readonly isNativePty: boolean;
  readonly createdAt: number;
  readonly exitCode?: number | undefined;
  readonly sandboxBackend?: SandboxBackend | undefined;
  readonly containmentStatus?: 'active' | 'unavailable' | 'host' | undefined;
  readonly ownerPrincipalId?: string | undefined;
  readonly sessionId?: string | undefined;
  readonly workspaceRoot?: string | undefined;
}

export interface PtyCreateInput {
  readonly cwd: string;
  readonly shell?: string | undefined;
  readonly cols?: number | undefined;
  readonly rows?: number | undefined;
  readonly forcePipe?: boolean | undefined;
  readonly requireOsContainment?: boolean | undefined;
  readonly useBubblewrap?: boolean | undefined;
  readonly isolateNetwork?: boolean | undefined;
  readonly sessionId?: string | undefined;
  readonly workspaceRoot?: string | undefined;
}

export interface PtyProgram {
  readonly argv: readonly string[];
  /** All of its environment. */
  readonly env: Readonly<Record<string, string>>;
}

export interface PtyProgramRun {
  readonly ptyId: string;
  /** The exit code, once everything the program printed has been read. */
  readonly ended: Promise<number>;
  printed(): string;
  write(text: string): void;
  close(): Promise<void>;
}

const PROGRAM_COLS = 80;
const PROGRAM_ROWS = 24;

export interface PtyManagerOptions {
  /**
   * Enforce OS-level containment (`bwrap` / Seatbelt / Landlock) for every PTY spawned by this manager.
   * Accepts a boolean or a live predicate (e.g. `() => policy.requiresOsContainment()`).
   * When true, `create()` fails closed with `ContainmentUnavailableError` if no OS sandbox backend is available.
   */
  readonly requireOsContainment?: boolean | (() => boolean) | undefined;
  /** Prefer OS sandbox wrapping (`bwrap` / Seatbelt / Landlock) even when containment is not strictly required. */
  readonly useBubblewrap?: boolean | undefined;
  /** Require OS network namespace / sandbox isolation for spawned PTY shells. */
  readonly isolateNetwork?: boolean | undefined;
  /** Optional OS resource limits (Linux cgroup v2) applied to spawned PTYs. */
  readonly resourceLimits?: ContainmentResourceLimits | undefined;
  /** What a contained terminal of the user has as `/tmp`, see `sessionFolder`. */
  readonly commandFolder?: ((sessionId?: string) => string | undefined) | undefined;
  /**
   * Optional live resolver returning the caller's principal/session/workspace context
   * (e.g. backed by `AsyncLocalStorage` in the daemon). When set, every PTY is bound to its
   * owner principal/session/workspace and cross-session / non-admin hijacking is rejected fail-closed.
   */
  readonly resolveCallerContext?: (() => PtyAccessContext | undefined) | undefined;
}

interface BunTerminalLike {
  write(data: string | Uint8Array): void;
  resize(cols: number, rows: number): void;
  close(): void;
}

function isBunTerminalLike(value: unknown): value is BunTerminalLike {
  if (!value || typeof value !== 'object') return false;
  return (
    typeof Reflect.get(value, 'write') === 'function'
    && typeof Reflect.get(value, 'resize') === 'function'
    && typeof Reflect.get(value, 'close') === 'function'
  );
}

interface ActivePty {
  info: PtySessionInfo;
  /** A program runs in it, which GoodVibes started for one purpose. */
  isUnlisted?: boolean | undefined;
  /** A shell that the user opened, not someone they let in. */
  isUsers?: boolean | undefined;
  /** Such a shell without a sandbox around it. It ends as in any other terminal program: what was started with `nohup` goes on. */
  isPlain?: boolean | undefined;
  proc: Bun.Subprocess;
  /** Its shell has been seen to listen to Ctrl+C and the like. */
  isShellUp?: boolean | undefined;
  sandboxedWithBwrap: boolean;
  processesAbove: number;
  terminal?: BunTerminalLike | undefined;
  stdinPipe?: { write(data: string | Uint8Array): unknown; end?: () => unknown } | undefined;
  buffer: string;
  totalChars: number;
  /** Active pipe reader cancellation callbacks so kill/exit can never hang drainPromise. */
  cancelReaders?: Array<() => void> | undefined;
  /** Active pipe drain promise so kill() can await cancellation before resolving. */
  drainPromise?: Promise<unknown> | undefined;
  /** Linux `/proc/<rootPid>/stat` starttime captured at spawn to prevent PID-reuse signaling. */
  rootStartTime?: string | undefined;
  /** True only when `proc.pid` is verified to own its own process group (`setsid` / `pgrp === pid`). */
  isProcessGroupLeader: boolean;
  /** Session orphans snapshotted as soon as `proc.exited` fires (before pipe drain completes). */
  exitOrphans?: TrackedProcess[] | undefined;
  /** Set synchronously as soon as proc.exited resolves (before pipe drain completes). */
  exited: boolean;
  /** Set synchronously at the start of kill() to suppress late output/exit events and archiving. */
  killed: boolean;
}

interface ExitedPtySnapshot {
  readonly info: PtySessionInfo;
  readonly isUnlisted?: boolean | undefined;
  readonly buffer: string;
  readonly totalChars: number;
}

interface KillingPtyEntry {
  readonly promise: Promise<void>;
  readonly info: PtySessionInfo;
}

const ALLOWED_SHELL_BASENAMES = new Set(['sh', 'bash', 'zsh', 'fish', 'dash', 'ash', 'ksh', 'nu', 'pwsh']);
const BUSYBOX_SH_ALIASES = new Set(['sh', 'ash']);
/** The user can open as many terminals as the computer carries. */
const MAX_OPEN_WITH_FEWER_RIGHTS = 4;
/** The system keeps the columns and the rows of a terminal in 16 bits each. */
const MAX_KERNEL_SIZE = 65_535;
const HAS_ENDED = 'This terminal has ended.';
const MAX_EXITED_PTY_SNAPSHOTS = 32;
const MAX_EMIT_CHUNK_CHARS = 16 * 1024;
const DRAIN_AFTER_EXIT_TIMEOUT_MS = 2_000;
const KILL_GRACE_MS = 1_500;
const KILL_HARD_WAIT_MS = 3_000;

const SAFE_PTY_ENV_ALLOWLIST = new Set([
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'TERM',
  'COLORTERM',
  'LANG',
  'TMPDIR',
  'TMP',
  'TEMP',
  'TZ',
  'EDITOR',
  'VISUAL',
  'PAGER',
  'PWD',
  'SHLVL',
  'HOSTNAME',
  'OSTYPE',
  'DISPLAY',
  'WAYLAND_DISPLAY',
  'NO_COLOR',
  'FORCE_COLOR',
  'CLICOLOR',
  'CLICOLOR_FORCE',
]);
const SAFE_PTY_ENV_PREFIXES = ['LC_', 'XDG_'] as const;
const URL_EMBEDDED_CREDENTIAL_RE = /[a-z][a-z0-9+.-]*:\/\/[^:@/\s]+:[^@/\s]+@/i;

const TRUSTED_SHELL_PREFIXES = [
  '/bin/',
  '/usr/bin/',
  '/usr/local/bin/',
  '/opt/homebrew/bin/',
  '/run/current-system/sw/bin/',
  '/nix/store/',
];

const runPosixPsSync: PosixPsRunner = (argv) => {
  try {
    const res = Bun.spawnSync([...argv], {
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'ignore',
    });
    return {
      exitCode: res.exitCode,
      stdout: res.stdout instanceof Uint8Array ? res.stdout : new Uint8Array(),
    };
  } catch {
    return null;
  }
};

/**
 * What was typed, without Ctrl+C, Ctrl+\ and Ctrl+Z where they would end the terminal with everything in it: when nothing but
 * bubblewrap is in front, and until the shell has begun to listen to them. There is nothing yet then that they could be meant for.
 */
function withoutKeysTooEarly(entry: ActivePty, data: string): string {
  if (entry.isUnlisted || (entry.isShellUp && !entry.sandboxedWithBwrap)) return data;
  const hasKeys = Object.keys(SIGNAL_KEYS).some((key) => data.includes(key));
  if (entry.isShellUp && !hasKeys) return data;
  const { pid } = entry.proc;
  const stat = readLinuxProcStat(pid);
  if (stat?.inFront === undefined) return data;
  const isSandboxInFront = entry.sandboxedWithBwrap && stat.inFront === stat.pgrp;
  const taken = isSandboxInFront ? 0 : entry.isShellUp ? ALL_SIGNAL_KEYS : keysTaken(pid, stat.inFront, entry.info.shell);
  if (taken === ALL_SIGNAL_KEYS) entry.isShellUp = true;
  return hasKeys ? data.replace(/[\u0003\u001c\u001a]/g, (key) => ((taken & (SIGNAL_KEYS[key] ?? 0)) === 0 ? '' : key)) : data;
}

function isPromiseLike(val: unknown): val is PromiseLike<unknown> {
  return val !== null && typeof val === 'object' && 'then' in val && typeof (val as { then?: unknown }).then === 'function';
}

function buildSafePtyEnv(
  baseEnv: Record<string, string | undefined>,
  overrides: Record<string, string | undefined>,
  extraSecrets?: readonly string[],
): Record<string, string> {
  const sanitized = buildSanitizedEnv(baseEnv);
  const filteredBase: Record<string, string> = {};
  const nonTrivialSecrets = (extraSecrets ?? []).filter((s) => s.length >= 6);
  for (const [k, v] of Object.entries(sanitized)) {
    const upper = k.toUpperCase();
    const allowed =
      SAFE_PTY_ENV_ALLOWLIST.has(upper)
      || SAFE_PTY_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix));
    if (!allowed) continue;
    if (URL_EMBEDDED_CREDENTIAL_RE.test(v)) continue;
    if (nonTrivialSecrets.some((sec) => v.includes(sec))) continue;
    if (redactLocalText(v, extraSecrets) !== v) continue;
    filteredBase[k] = v;
  }
  return buildSanitizedEnv(filteredBase, overrides);
}

function validatePtyCwd(rawCwd: string): string {
  const trimmed = rawCwd.trim();
  if (!trimmed) {
    throw new Error('A terminal needs a folder to be opened in.');
  }
  const resolved = resolve(trimmed);
  return assertSafeWorkspaceDir(resolved, 'the folder of a terminal');
}

/** The size as it was asked for, since the window goes on with its own: with another one here, lines break in the wrong places. */
function checkedSize(value: number | undefined, fallback: number, label: string): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new Error(`A terminal can't have ${String(value)} ${label}.`);
  }
  return Math.max(1, Math.min(MAX_KERNEL_SIZE, Math.floor(value)));
}

function getEtcShells(): Set<string> {
  const out = new Set<string>();
  try {
    if (!existsSync('/etc/shells')) return out;
    for (const line of readFileSync('/etc/shells', 'utf8').split('\n')) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      out.add(trimmed);
      try { out.add(realpathSync(trimmed)); } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
  return out;
}

function validateShell(rawShell?: string): string {
  const explicit = Boolean(rawShell?.trim());
  const candidate = (rawShell?.trim() || process.env['SHELL'] || '/bin/sh').trim();
  const rejectOrFallback = (message: string): string => {
    if (explicit) {
      throw new Error(message);
    }
    return '/bin/sh';
  };
  if (!candidate) return '/bin/sh';
  if (candidate.includes('\0')) {
    return rejectOrFallback('The path of the shell is not valid.');
  }
  // Reject relative paths containing directory separators (e.g. `./sh`, `../bash`)
  if (candidate.includes('/') && !candidate.startsWith('/')) {
    return rejectOrFallback(`Give the whole path of the shell, beginning with "/", instead of "${candidate}".`);
  }
  const base = basename(candidate);
  if (!ALLOWED_SHELL_BASENAMES.has(base)) {
    return rejectOrFallback(`A terminal can't be opened with "${base}", only with ${[...ALLOWED_SHELL_BASENAMES].join(', ')}.`);
  }
  const located = candidate.startsWith('/') ? candidate : Bun.which(candidate);
  if (!located || !existsSync(located)) {
    return rejectOrFallback(`There is no shell "${candidate}".`);
  }
  const normalizedLocated = resolve(located);
  let canonicalLocated: string;
  let realShell: string;
  try {
    const realParent = realpathSync(dirname(normalizedLocated));
    canonicalLocated = join(realParent, basename(normalizedLocated));
    realShell = realpathSync(canonicalLocated);
  } catch {
    return rejectOrFallback(`There is no shell "${candidate}".`);
  }
  const realBase = basename(realShell);
  const etcShells = getEtcShells();
  const inTrustedDir = TRUSTED_SHELL_PREFIXES.some((p) => realShell.startsWith(p));
  const locatedInTrustedDir = TRUSTED_SHELL_PREFIXES.some((p) => canonicalLocated.startsWith(p));
  if (!inTrustedDir && !etcShells.has(canonicalLocated) && !etcShells.has(realShell)) {
    return rejectOrFallback(`The shell "${candidate}" is not in a folder of the system, nor listed in /etc/shells.`);
  }
  // Support BusyBox/Alpine where `/bin/sh` or `/bin/ash` is a symlink to `/bin/busybox`.
  // Preserve the canonicalized `canonicalLocated` (verified inside a trusted directory)
  // so BusyBox dispatches the `sh`/`ash` applet via argv[0] without traversal/TOCTOU risk.
  if (realBase === 'busybox' && BUSYBOX_SH_ALIASES.has(base) && (locatedInTrustedDir || etcShells.has(canonicalLocated))) {
    return canonicalLocated;
  }
  if (!ALLOWED_SHELL_BASENAMES.has(realBase) && !etcShells.has(realShell)) {
    return rejectOrFallback(`A terminal can't be opened with "${realBase}", which "${candidate}" stands for.`);
  }
  return realShell;
}

function findContainingWorkspaceRoot(targetPath: string, roots: readonly string[]): string | undefined {
  for (const root of roots) {
    const trimmed = root.trim();
    if (!trimmed) continue;
    try {
      const safeRoot = assertSafeWorkspaceDir(trimmed, 'allowed workspace root');
      assertWithinWorkspace(safeRoot, targetPath);
      return safeRoot;
    } catch {
      // Try next allowed root
    }
  }
  return undefined;
}

function waitWithTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return new Promise<boolean>((resolveWait) => {
    let settled = false;
    const finish = (completed: boolean): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolveWait(completed);
    };
    timer = setTimeout(() => finish(false), timeoutMs);
    unrefTimer(timer);
    void promise.then(() => finish(true), () => finish(true));
  });
}

async function waitForProcessesToExit(
  procs: readonly TrackedProcess[],
  timeoutMs: number,
): Promise<void> {
  if (procs.length === 0 || !procs.some((p) => isSameProcessAlive(p))) {
    return;
  }
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await new Promise<void>((resolveTick) => {
      const t = setTimeout(resolveTick, 10);
      unrefTimer(t);
    });
    if (!procs.some((p) => isSameProcessAlive(p))) {
      return;
    }
  }
}

export class PtyManager {
  private readonly sessions = new Map<string, ActivePty>();
  private readonly killing = new Map<string, KillingPtyEntry>();
  private readonly exitingCleanups = new Set<Promise<void>>();
  private readonly exitedSessions = new Map<string, ExitedPtySnapshot>();
  private readonly maxBufferChars = 128 * 1024;
  /** One was opened, ended, or was closed. */
  onListChanged: (() => void) | undefined;

  constructor(
    private readonly emitEvent?: (event: SessionEvent) => void,
    private readonly secretValuesProvider?: () => readonly string[],
    private readonly options?: PtyManagerOptions | undefined,
  ) {}

  private resolveCaller(accessContext?: PtyAccessContext): PtyAccessContext | undefined {
    return accessContext ?? this.options?.resolveCallerContext?.();
  }

  private canAccessPty(info: PtySessionInfo, caller: PtyAccessContext | undefined): boolean {
    if (!caller) return true;
    const callerSessionId = caller.sessionId?.trim() || undefined;
    const callerPrincipalId = caller.principalId?.trim() || undefined;
    if (callerSessionId !== undefined) {
      if (info.sessionId !== callerSessionId) return false;
      if (caller.isAdmin === true) return true;
    } else if (caller.isAdmin === true) {
      return true;
    }
    // Non-admin principals must strictly own the PTY (fail closed on unowned/admin PTYs).
    if (!callerPrincipalId || !info.ownerPrincipalId || info.ownerPrincipalId !== callerPrincipalId) {
      return false;
    }
    if (info.sessionId !== undefined && info.sessionId !== callerSessionId) {
      return false;
    }
    if (caller.allowedWorkspaceRoots !== undefined) {
      if (findContainingWorkspaceRoot(info.cwd, caller.allowedWorkspaceRoots) === undefined) {
        return false;
      }
      if (
        info.workspaceRoot !== undefined
        && findContainingWorkspaceRoot(info.workspaceRoot, caller.allowedWorkspaceRoots) === undefined
      ) {
        return false;
      }
    }
    return true;
  }

  private assertPtyAccess(info: PtySessionInfo, caller: PtyAccessContext | undefined): void {
    if (!this.canAccessPty(info, caller)) throw new Error('You have no access to this terminal.');
  }

  private archiveExitedSession(ptyId: string, entry: ActivePty): void {
    this.exitedSessions.delete(ptyId);
    this.exitedSessions.set(ptyId, {
      info: entry.info,
      isUnlisted: entry.isUnlisted,
      buffer: entry.buffer,
      totalChars: entry.totalChars,
    });
    while (this.exitedSessions.size > MAX_EXITED_PTY_SNAPSHOTS) {
      const oldestKey = this.exitedSessions.keys().next().value;
      if (oldestKey === undefined) break;
      this.exitedSessions.delete(oldestKey);
    }
  }

  private safeEmitEvent(event: SessionEvent): void {
    if (!this.emitEvent) return;
    try {
      this.emitEvent(event);
    } catch {
      // Isolate event sink / listener errors so PTY FDs, slots, and orphan cleanup never leak.
    }
  }

  private emitBoundedChunks(ptyId: string, prevTotalChars: number, emittedChunk: string): void {
    if (!emittedChunk || !this.emitEvent) return;
    if (emittedChunk.length <= MAX_EMIT_CHUNK_CHARS) {
      this.safeEmitEvent({ type: 'pty.output', ptyId, chunk: emittedChunk, offset: prevTotalChars + emittedChunk.length });
      return;
    }
    let currentOffset = prevTotalChars;
    let pos = 0;
    while (pos < emittedChunk.length) {
      const end = cutAt(emittedChunk, Math.min(pos + MAX_EMIT_CHUNK_CHARS, emittedChunk.length));
      const slice = emittedChunk.slice(pos, end);
      currentOffset += slice.length;
      this.safeEmitEvent({ type: 'pty.output', ptyId, chunk: slice, offset: currentOffset });
      pos = end;
    }
  }

  create(input: PtyCreateInput, accessContext?: PtyAccessContext): PtySessionInfo {
    return this.open(input, accessContext).info;
  }

  /** The first process of every terminal in which the user themselves works. */
  usersTerminals(): readonly number[] {
    return [...this.sessions.values()].flatMap(({ isUsers, exited, proc }) => isUsers && !exited ? [proc.pid] : []);
  }

  /**
   * Runs one program of GoodVibes' own choice in a terminal instead of a shell. The terminal is not
   * among the listed ones: it belongs to whoever opened it, and ends with the program.
   */
  runProgram(program: PtyProgram & { readonly cwd: string }): PtyProgramRun {
    const { cwd, ...run } = program;
    const { info, ended } = this.open({ cwd, cols: PROGRAM_COLS, rows: PROGRAM_ROWS }, undefined, run);
    const own: PtyAccessContext = { isAdmin: true };
    return {
      ptyId: info.ptyId,
      ended,
      printed: () => this.readBuffer(info.ptyId, own),
      write: (text) => this.write(info.ptyId, text, own),
      close: () => this.kill(info.ptyId, own),
    };
  }

  private open(
    input: PtyCreateInput,
    accessContext?: PtyAccessContext,
    program?: PtyProgram,
  ): { readonly info: PtySessionInfo; readonly ended: Promise<number> } {
    const caller = this.resolveCaller(accessContext);
    const requestedSessionId = input.sessionId?.trim() || undefined;
    const callerSessionId = caller?.sessionId?.trim() || undefined;
    const ownerPrincipalId = caller?.principalId?.trim() || undefined;
    const isNonAdminCaller = caller !== undefined && caller.isAdmin !== true;
    const isUsers = !program && !isNonAdminCaller && callerSessionId === undefined;

    if (isNonAdminCaller && !ownerPrincipalId) {
      throw new Error('You have to sign in before you can open a terminal.');
    }
    if (callerSessionId !== undefined && requestedSessionId !== undefined && requestedSessionId !== callerSessionId) {
      throw new Error('You have access to another conversation than the one this terminal is for.');
    }
    if (isNonAdminCaller && callerSessionId === undefined && requestedSessionId !== undefined) {
      throw new Error('You have no access to the conversation this terminal is for.');
    }
    const boundSessionId = callerSessionId ?? (isNonAdminCaller ? undefined : requestedSessionId);

    if (isNonAdminCaller) {
      const open = [...this.sessions.values(), ...this.killing.values()].map(({ info }) => info);
      const own = open.filter((info) => info.ownerPrincipalId === ownerPrincipalId);
      const inConversation = boundSessionId === undefined ? [] : open.filter((info) => info.sessionId === boundSessionId);
      if (Math.max(own.length, inConversation.length) >= MAX_OPEN_WITH_FEWER_RIGHTS) {
        throw new Error(`You can have ${MAX_OPEN_WITH_FEWER_RIGHTS} terminals open at once. Close one of them first.`);
      }
    }

    const ptyId = `pty_${randomUUID().slice(0, 10)}`;
    const cwd = validatePtyCwd(input.cwd);
    const command = program ? program.argv : [validateShell(input.shell)];
    const shell = command[0] ?? '';
    const cols = checkedSize(input.cols, 120, 'columns');
    const rows = checkedSize(input.rows, 32, 'rows');

    let boundWorkspaceRoot: string | undefined;
    if (input.workspaceRoot !== undefined && input.workspaceRoot.trim().length > 0) {
      const safeWsRoot = assertSafeWorkspaceDir(input.workspaceRoot, 'the project of a terminal');
      assertWithinWorkspace(safeWsRoot, cwd);
      boundWorkspaceRoot = safeWsRoot;
    }
    if (caller && caller.isAdmin !== true && caller.allowedWorkspaceRoots !== undefined) {
      const matchedRoot = findContainingWorkspaceRoot(cwd, caller.allowedWorkspaceRoots);
      if (matchedRoot === undefined) {
        throw new Error(`The folder "${cwd}" is outside the projects you have access to.`);
      }
      if (
        boundWorkspaceRoot !== undefined
        && findContainingWorkspaceRoot(boundWorkspaceRoot, caller.allowedWorkspaceRoots) === undefined
      ) {
        throw new Error(`The folder "${boundWorkspaceRoot}" is outside the projects you have access to.`);
      }
      boundWorkspaceRoot ??= matchedRoot;
    }
    boundWorkspaceRoot ??= cwd;

    const managerRequiresContainment =
      typeof this.options?.requireOsContainment === 'function'
        ? Boolean(this.options.requireOsContainment())
        : Boolean(this.options?.requireOsContainment);
    // Monotonic containment: per-call options may tighten containment, never weaken policy/manager containment.
    const requireContainment = managerRequiresContainment || Boolean(input.requireOsContainment);
    const isolateNetwork = Boolean(this.options?.isolateNetwork) || Boolean(input.isolateNetwork);
    const useBubblewrap =
      requireContainment
      || isolateNetwork
      || Boolean(this.options?.useBubblewrap)
      || Boolean(input.useBubblewrap);

    // Always route through wrapContainedCommand; fails closed with ContainmentUnavailableError
    // whenever boundary === 'required' and no OS sandbox backend (bwrap/seatbelt/landlock/windows-appcontainer/windows-job) is available.
    const wrap = (hasOwnTerminal: boolean) => wrapContainedCommand(command, {
      cwd,
      isCheckedCwd: true,
      useBubblewrap,
      boundary: requireContainment ? 'required' : 'host-allowed',
      isolateNetwork,
      sessionFolder: useBubblewrap && !isNonAdminCaller ? this.options?.commandFolder?.(boundSessionId) : undefined,
      hasOwnTerminal,
      resourceLimits: this.options?.resourceLimits,
    });
    let wrapped = wrap(!input.forcePipe);
    const isPlain = isUsers && wrapped.containmentStatus !== 'active';
    const argvOf = (cmd: readonly string[]): readonly string[] => (isPlain ? withoutService(cmd, 'Terminal in GoodVibes') : cmd);

    // Without a size: many programs would keep to it, whatever size the window gets later. A real terminal tells them its own.
    const terminalEnv = { TERM: 'xterm-256color', COLUMNS: undefined, LINES: undefined };
    const env: Record<string, string | undefined> = program
      ? { ...program.env, ...terminalEnv }
      : buildSafePtyEnv(process.env, { ...(isNonAdminCaller ? {} : sshAgentFor(wrapped.containmentStatus)), ...terminalEnv }, this.secretValuesProvider?.());
    const pipeEnv = { ...env, COLUMNS: String(cols), LINES: String(rows) };

    // An escape sequence cut off at the end of a stream stays in its state and is never sent on.
    const emitDecoded = (entry: ActivePty, decoded: string, escapeState: EscapeStripState): void => {
      if (!decoded || entry.killed) return;
      const chunk = stripDangerousTerminalEscapesStreaming(escapeState, decoded);
      if (!chunk) return;
      const prevTotal = entry.totalChars;
      entry.buffer = lastChars(entry.buffer + chunk, this.maxBufferChars);
      entry.totalChars += chunk.length;
      this.emitBoundedChunks(ptyId, prevTotal, chunk);
    };
    const nativeEscapeState: EscapeStripState = {};

    let entry!: ActivePty;
    let isNativePty = false;
    let drainPromise: Promise<unknown> | undefined;
    let nativeDecoder: TextDecoder | undefined;

    const taken = new Set(this.listed().map(({ info }) => info.number));
    let number = 1;
    while (taken.has(number)) number += 1;
    const ownershipFields = {
      ...(program ? {} : { number }),
      ...(ownerPrincipalId !== undefined ? { ownerPrincipalId } : {}),
      ...(boundSessionId !== undefined ? { sessionId: boundSessionId } : {}),
      ...(boundWorkspaceRoot !== undefined ? { workspaceRoot: boundWorkspaceRoot } : {}),
    };

    const spawnPipeFallback = (): void => {
      if (!input.forcePipe) {
        wrapped.release?.();
        wrapped = wrap(false);
      }
      // Wrap non-bwrap POSIX pipe-fallback shells in a new session (`setsid`, or `perl`/`python3`
      // `POSIX::setsid()` / `os.setsid()` fallback on macOS/BSD and minimal Linux hosts) so they own
      // a dedicated session/process group and background children can be safely reaped on exit/kill.
      const wrappedPipe = wrapPipeFallbackWithSetsid(argvOf(wrapped.cmd), wrapped.sandboxedWithBwrap);
      const startPipe = () => {
        try {
          return startIn(cwd, () => Bun.spawn([...wrappedPipe.argv], { cwd, env: pipeEnv, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' }));
        } catch (err) {
          wrapped.release?.();
          throw err;
        }
      };
      const proc = startPipe();
      const rootStat = typeof proc.pid === 'number' && proc.pid > 1 ? readLinuxProcStat(proc.pid) : undefined;
      const isProcessGroupLeader =
        typeof proc.pid === 'number'
        && proc.pid > 1
        && proc.pid !== process.pid
        && (wrappedPipe.isolatedSession || rootStat?.pgrp === proc.pid);
      const cancelReaders: Array<() => void> = [];
      entry = {
        info: {
          ptyId,
          cwd,
          shell,
          cols,
          rows,
          running: true,
          isNativePty: false,
          createdAt: Date.now(),
          sandboxBackend: wrapped.sandboxBackend,
          containmentStatus: wrapped.containmentStatus,
          ...ownershipFields,
        },
        proc,
        sandboxedWithBwrap: wrapped.sandboxedWithBwrap,
        processesAbove: wrapped.processesAbove,
        stdinPipe: proc.stdin,
        buffer: '',
        totalChars: 0,
        cancelReaders,
        ...(rootStat?.startTime !== undefined ? { rootStartTime: rootStat.startTime } : {}),
        isProcessGroupLeader,
        exited: false,
        killed: false,
      };
      const pump = async (stream: ReadableStream<Uint8Array>): Promise<void> => {
        const reader = stream.getReader();
        const streamDecoder = new TextDecoder();
        // Dedicated per-stream escape state so stdout/stderr interleaving never corrupts either stream.
        const streamEscapeState: EscapeStripState = {};
        let cancelled = false;
        cancelReaders.push(() => {
          cancelled = true;
          try { void reader.cancel().catch(() => {}); } catch { /* ignore */ }
        });
        try {
          while (!cancelled) {
            const { value, done } = await reader.read();
            if (done || cancelled) break;
            if (value) {
              const decoded = streamDecoder.decode(value, { stream: true });
              emitDecoded(entry, decoded, streamEscapeState);
            }
          }
          if (!cancelled) {
            const tail = streamDecoder.decode();
            if (tail) {
              emitDecoded(entry, tail, streamEscapeState);
            }
          }
        } catch {
          // Stream closed or cancelled during teardown
        } finally {
          try { reader.releaseLock(); } catch { /* already released */ }
        }
      };
      drainPromise = Promise.allSettled([pump(proc.stdout), pump(proc.stderr)]);
      entry.drainPromise = drainPromise;
    };

    if (input.forcePipe) {
      spawnPipeFallback();
    } else {
      let nativeProc: Bun.Subprocess | undefined;
      try {
        // Use Bun 1.3+ real kernel PTY (`/dev/pts/N`) with live resize & interactive signals
        const ptyDecoder = new TextDecoder();
        nativeDecoder = ptyDecoder;
        const proc = Bun.spawn([...argvOf(wrapped.cmd)], {
          cwd,
          env,
          terminal: {
            cols,
            rows,
            data(_term: unknown, chunk: Uint8Array) {
              if (!entry || entry.killed) return;
              try {
                const decoded = ptyDecoder.decode(chunk, { stream: true });
                emitDecoded(entry, decoded, nativeEscapeState);
              } catch {
                // Isolate callback errors so native PTY stream never crashes the host process.
              }
            },
          },
        } as Parameters<typeof Bun.spawn>[1]);
        nativeProc = proc;
        const rawTerm: unknown = Reflect.get(proc, 'terminal');
        const term = isBunTerminalLike(rawTerm) ? rawTerm : undefined;
        if (!term) {
          // Native PTY handle unavailable — terminate unusable process and fall back to contained pipe mode
          const failedStat = typeof proc.pid === 'number' && proc.pid > 1 ? readLinuxProcStat(proc.pid) : undefined;
          signalProcessSubtree(
            proc,
            'SIGKILL',
            {
              rootStartTime: failedStat?.startTime,
              rootAliveAndSame: isRootProcessStillSame(proc, failedStat?.startTime, false),
              isProcessGroupLeader: typeof proc.pid === 'number' && proc.pid > 1 && proc.pid !== process.pid && failedStat?.pgrp === proc.pid,
            },
            runPosixPsSync,
          );
          nativeProc = undefined;
          nativeDecoder = undefined;
          spawnPipeFallback();
        } else {
          isNativePty = true;
          const rootStat = typeof proc.pid === 'number' && proc.pid > 1 ? readLinuxProcStat(proc.pid) : undefined;
          entry = {
            info: {
              ptyId,
              cwd,
              shell,
              cols,
              rows,
              running: true,
              isNativePty,
              createdAt: Date.now(),
              sandboxBackend: wrapped.sandboxBackend,
              containmentStatus: wrapped.containmentStatus,
              ...ownershipFields,
            },
            proc,
            sandboxedWithBwrap: wrapped.sandboxedWithBwrap,
            processesAbove: wrapped.processesAbove,
            terminal: term,
            buffer: '',
            totalChars: 0,
            ...(rootStat?.startTime !== undefined ? { rootStartTime: rootStat.startTime } : {}),
            isProcessGroupLeader: true,
            exited: false,
            killed: false,
          };
        }
      } catch {
        if (nativeProc) {
          const failedStat = typeof nativeProc.pid === 'number' && nativeProc.pid > 1 ? readLinuxProcStat(nativeProc.pid) : undefined;
          signalProcessSubtree(
            nativeProc,
            'SIGKILL',
            {
              rootStartTime: failedStat?.startTime,
              rootAliveAndSame: isRootProcessStillSame(nativeProc, failedStat?.startTime, false),
              isProcessGroupLeader: typeof nativeProc.pid === 'number' && nativeProc.pid > 1 && nativeProc.pid !== process.pid && failedStat?.pgrp === nativeProc.pid,
            },
            runPosixPsSync,
          );
        }
        nativeDecoder = undefined;
        spawnPipeFallback();
      }
    }

    if (program) entry.isUnlisted = true;
    entry.isUsers = isUsers;
    entry.isPlain = isPlain;
    this.sessions.set(ptyId, entry);
    if (!program) this.onListChanged?.();
    const onProcessExited = async (code: number): Promise<void> => {
      for (const note of wrapped.release?.() ?? []) console.warn(`[goodvibes:sandbox] ${note}`);
      // Immediately mark exited and non-running before awaiting pipe drain so concurrent write()/resize()
      // cannot write to a dead pipe during the drain window.
      entry.exited = true;
      entry.info = { ...entry.info, running: false, exitCode: code };
      try {
        const endRes = entry.stdinPipe?.end?.();
        if (isPromiseLike(endRes)) {
          void Promise.resolve(endRes).catch(() => {});
        }
      } catch { /* ignore */ }
      const rootPid = entry.proc.pid;
      // Snapshot session/PGID orphans immediately upon exit (before pipe drain timeout) so
      // both normal-exit cleanup and a concurrent kill() see them with verified starttimes.
      if (
        !entry.isPlain
        && !isLinuxRootPidRecycled(rootPid, entry.rootStartTime)
        && entry.isProcessGroupLeader
        && typeof rootPid === 'number'
        && rootPid > 1
      ) {
        const earlyOrphans = collectSessionOrphans(rootPid, runPosixPsSync, entry.rootStartTime);
        if (earlyOrphans.length > 0) {
          entry.exitOrphans = earlyOrphans;
        }
      }
      try {
        if (entry.killed) {
          return;
        }
        if (drainPromise) {
          const drained = await waitWithTimeout(drainPromise, DRAIN_AFTER_EXIT_TIMEOUT_MS);
          if (!drained && entry.cancelReaders) {
            for (const cancel of entry.cancelReaders) {
              cancel();
            }
            await waitWithTimeout(drainPromise, 250);
          }
        }
        if (entry.killed) {
          return;
        }
        if (nativeDecoder) {
          try {
            const tail = nativeDecoder.decode();
            if (tail) emitDecoded(entry, tail, nativeEscapeState);
          } catch { /* ignore */ }
        }
      } finally {
        entry.info = { ...entry.info, running: false, exitCode: code };
        try { entry.terminal?.close(); } catch { /* already closed */ }
        if (!entry.killed) {
          if (!entry.isPlain) this.reapOrphans(entry);
          if (this.sessions.has(ptyId)) {
            this.archiveExitedSession(ptyId, entry);
            this.sessions.delete(ptyId);
            if (!program) this.onListChanged?.();
          }
          this.safeEmitEvent({ type: 'pty.exited', ptyId, exitCode: code });
        }
      }
    };
    const ended = entry.proc.exited.catch(() => -1).then(async (code) => {
      await onProcessExited(code).catch(() => {});
      return code;
    });
    return { info: entry.info, ended };
  }

  /**
   * Reap any orphaned background descendants that outlived a normal shell exit — on both
   * native PTYs and setsid-wrapped pipe-fallback shells (Linux and macOS/BSD).
   */
  private reapOrphans(entry: ActivePty): void {
    const rootPid = entry.proc.pid;
    const orphanMap = new Map<number, TrackedProcess>();
    if (entry.exitOrphans) {
      for (const item of entry.exitOrphans) {
        orphanMap.set(item.pid, item);
      }
    }
    const scan = (): void => {
      if (
        !isLinuxRootPidRecycled(rootPid, entry.rootStartTime)
        && entry.isProcessGroupLeader
        && typeof rootPid === 'number'
        && rootPid > 1
      ) {
        for (const item of collectSessionOrphans(rootPid, runPosixPsSync, entry.rootStartTime)) {
          if (!orphanMap.has(item.pid)) orphanMap.set(item.pid, item);
        }
      }
      for (const existing of [...orphanMap.values()]) {
        if (isSameProcessAlive(existing)) {
          for (const desc of snapshotProcessSubtree(existing.pid, runPosixPsSync, existing.startTime)) {
            if (!orphanMap.has(desc.pid)) orphanMap.set(desc.pid, desc);
          }
        }
      }
    };
    scan();
    const initialOrphans = [...orphanMap.values()];
    if (initialOrphans.length === 0) return;
    void this.finishLater((async () => {
      signalTrackedProcesses(initialOrphans, 'SIGTERM');
      const deadline = Date.now() + 250;
      while (Date.now() < deadline && initialOrphans.some((o) => isSameProcessAlive(o))) {
        await new Promise<void>((r) => {
          const t = setTimeout(r, 25);
          unrefTimer(t);
        });
      }
      // Re-scan after the SIGTERM grace window in case an orphan trapped SIGTERM and
      // spawned a new child before exiting.
      scan();
      const finalOrphans = [...orphanMap.values()];
      if (finalOrphans.some((o) => isSameProcessAlive(o))) {
        signalTrackedProcesses(finalOrphans, 'SIGKILL');
        await waitForProcessesToExit(finalOrphans, 250);
      }
    })());
  }

  /** For the end of what a terminal has left, which only `killAll` waits for. */
  private finishLater(ending: Promise<void>): Promise<void> {
    const ended = ending.catch(() => {}).finally(() => { this.exitingCleanups.delete(ended); });
    this.exitingCleanups.add(ended);
    return ended;
  }

  getSessionInfo(ptyId: string, accessContext?: PtyAccessContext): PtySessionInfo | undefined {
    const caller = this.resolveCaller(accessContext);
    const entry = this.sessions.get(ptyId)?.info ?? this.exitedSessions.get(ptyId)?.info;
    if (!entry) return undefined;
    this.assertPtyAccess(entry, caller);
    return entry;
  }

  write(ptyId: string, data: string, accessContext?: PtyAccessContext): PtySessionInfo {
    const caller = this.resolveCaller(accessContext);
    const entry = this.sessions.get(ptyId);
    if (!entry) throw new Error(HAS_ENDED);
    this.assertPtyAccess(entry.info, caller);
    if (!entry.info.running || entry.exited || entry.killed) throw new Error(HAS_ENDED);
    if (entry.terminal) {
      try {
        entry.terminal.write(withoutKeysTooEarly(entry, data));
      } catch (err) {
        throw new Error(`The terminal did not take that: ${err instanceof Error ? err.message : String(err)}`);
      }
    } else if (entry.stdinPipe) {
      try {
        const res = entry.stdinPipe.write(data);
        if (isPromiseLike(res)) {
          void Promise.resolve(res).catch(() => {});
        }
      } catch (err) {
        throw new Error(`The terminal did not take that: ${err instanceof Error ? err.message : String(err)}`);
      }
    } else {
      throw new Error(HAS_ENDED);
    }
    return entry.info;
  }

  resize(ptyId: string, cols: number, rows: number, accessContext?: PtyAccessContext): PtySessionInfo {
    const caller = this.resolveCaller(accessContext);
    const entry = this.sessions.get(ptyId);
    if (!entry) throw new Error(HAS_ENDED);
    this.assertPtyAccess(entry.info, caller);
    const safeCols = checkedSize(cols, entry.info.cols, 'columns');
    const safeRows = checkedSize(rows, entry.info.rows, 'rows');
    if (entry.terminal && entry.info.running && !entry.exited && !entry.killed) {
      try { entry.terminal.resize(safeCols, safeRows); } catch { /* exited */ }
    }
    entry.info = { ...entry.info, cols: safeCols, rows: safeRows };
    return entry.info;
  }

  readBuffer(ptyId: string, accessContext?: PtyAccessContext): string {
    const caller = this.resolveCaller(accessContext);
    const entry = this.sessions.get(ptyId) ?? this.exitedSessions.get(ptyId);
    if (entry) {
      this.assertPtyAccess(entry.info, caller);
    }
    return sanitizeTerminalOutput(entry?.buffer ?? '');
  }

  readBufferSnapshot(
    ptyId: string,
    accessContext?: PtyAccessContext,
  ): { readonly buffer: string; readonly vtBuffer: string; readonly totalChars: number } {
    const caller = this.resolveCaller(accessContext);
    const entry = this.sessions.get(ptyId) ?? this.exitedSessions.get(ptyId);
    if (entry) {
      this.assertPtyAccess(entry.info, caller);
    }
    const raw = entry?.buffer ?? '';
    return {
      buffer: sanitizeTerminalOutput(raw),
      vtBuffer: stripDangerousTerminalEscapesStreaming({}, raw),
      totalChars: entry?.totalChars ?? 0,
    };
  }

  private listed(): readonly { readonly info: PtySessionInfo }[] {
    return [...this.exitedSessions.values(), ...this.sessions.values()].filter((s) => !s.isUnlisted);
  }

  /** The open ones and those that ended, as long as nobody has closed them. */
  list(accessContext?: PtyAccessContext): PtySessionInfo[] {
    const caller = this.resolveCaller(accessContext);
    return this.listed().map((s) => s.info)
      .filter((info) => this.canAccessPty(info, caller))
      .sort((a, b) => a.createdAt - b.createdAt);
  }

  async kill(ptyId: string, accessContext?: PtyAccessContext): Promise<void> {
    const caller = this.resolveCaller(accessContext);
    const activeEntry = this.sessions.get(ptyId);
    const inflightKill = this.killing.get(ptyId);
    const exitedEntry = this.exitedSessions.get(ptyId);
    const known = activeEntry ?? inflightKill ?? exitedEntry;
    if (known) this.assertPtyAccess(known.info, caller);

    if (inflightKill) {
      await inflightKill.promise;
      return;
    }
    this.exitedSessions.delete(ptyId);
    const entry = this.sessions.get(ptyId);
    this.onListChanged?.();
    if (!entry) return;
    // Mark killed synchronously so concurrent write(), pump(), and proc.exited callbacks
    // immediately suppress all output, exit events, and archiving.
    entry.killed = true;
    entry.info = { ...entry.info, running: false };
    this.sessions.delete(ptyId);

    const closePipes = (): void => {
      try {
        const endRes = entry.stdinPipe?.end?.();
        if (isPromiseLike(endRes)) {
          void Promise.resolve(endRes).catch(() => {});
        }
      } catch { /* ignore */ }
      if (entry.cancelReaders) {
        for (const cancel of entry.cancelReaders) {
          cancel();
        }
      }
    };
    const closeAll = (): void => {
      closePipes();
      try { entry.terminal?.close(); } catch { /* already closed */ }
    };

    const killPromise = (async () => {
      // When GoodVibes itself ends, what runs in it has as long as it goes on working, and can write to it until then.
      const { proc, sandboxedWithBwrap, processesAbove, isPlain } = entry;
      const told = letFinish({ proc, sandboxedWithBwrap, processesAbove, mark: {}, isTerminal: true, isPlain, onEnd: closeAll });
      if (told) return told;
      if (isPlain) {
        const allEnded = this.finishLater(hangUp(proc.pid, () => {
          if (entry.terminal) return closeAll();
          // Only when a real terminal closes does the system tell what is in it. Pipes stay open for its last words: a
          // program that writes to one nobody reads breaks off.
          if (!entry.isProcessGroupLeader) return;
          try { process.kill(-proc.pid, 'SIGHUP'); } catch { /* already exited */ }
        }).finally(closeAll));
        // What ran in front may need longer than the shell. The terminal is gone without it.
        return Promise.race([allEnded, proc.exited.then(() => {}, () => {})]);
      }
      closePipes();
      const rootPid = entry.proc.pid;
      const rootAliveBefore = isRootProcessStillSame(entry.proc, entry.rootStartTime, entry.exited);
      const rootPidRecycledBefore = isLinuxRootPidRecycled(rootPid, entry.rootStartTime);
      // Snapshot descendant PIDs + Linux starttimes BEFORE SIGTERM while rootPid is still
      // verified to be the original process, plus any same-session/PGID processes.
      const trackedMap = new Map<number, TrackedProcess>();
      if (entry.exitOrphans) {
        for (const item of entry.exitOrphans) {
          trackedMap.set(item.pid, item);
        }
      }
      if (rootAliveBefore && typeof rootPid === 'number' && rootPid > 1) {
        for (const item of snapshotProcessSubtree(rootPid, runPosixPsSync, entry.rootStartTime)) {
          trackedMap.set(item.pid, item);
        }
      }
      if (!rootPidRecycledBefore && entry.isProcessGroupLeader && typeof rootPid === 'number' && rootPid > 1) {
        for (const item of collectSessionOrphans(rootPid, runPosixPsSync, entry.rootStartTime)) {
          if (!trackedMap.has(item.pid)) trackedMap.set(item.pid, item);
        }
      }
      const trackedDescendants = [...trackedMap.values()];
      signalProcessSubtree(
        entry.proc,
        'SIGTERM',
        {
          extraTracked: trackedDescendants,
          rootStartTime: entry.rootStartTime,
          rootAliveAndSame: rootAliveBefore,
          isProcessGroupLeader: entry.isProcessGroupLeader,
        },
        runPosixPsSync,
      );
      const exitedGracefully = rootAliveBefore
        ? await waitWithTimeout(entry.proc.exited.catch(() => 0), KILL_GRACE_MS)
        : true;

      // Only re-scan `/proc/<rootPid>` or signal `-rootPid` if rootPid has NOT exited and its
      // starttime still matches (eliminating PID-reuse kill hazards after reaping).
      // HOWEVER, always re-scan session/PGID orphans (with PID-reuse starttime checks) and
      // descendants of any still-live tracked children even when the root exited during the
      // SIGTERM grace period (e.g. a shell that traps SIGTERM, forks a background child, and exits).
      const rootAliveAfter = !exitedGracefully && isRootProcessStillSame(entry.proc, entry.rootStartTime, entry.exited);
      const rootPidRecycledAfter = isLinuxRootPidRecycled(rootPid, entry.rootStartTime);
      if (rootAliveAfter && typeof rootPid === 'number' && rootPid > 1) {
        for (const item of snapshotProcessSubtree(rootPid, runPosixPsSync, entry.rootStartTime)) {
          if (!trackedMap.has(item.pid)) trackedMap.set(item.pid, item);
        }
      }
      if (!rootPidRecycledAfter && entry.isProcessGroupLeader && typeof rootPid === 'number' && rootPid > 1) {
        for (const item of collectSessionOrphans(rootPid, runPosixPsSync, entry.rootStartTime)) {
          if (!trackedMap.has(item.pid)) trackedMap.set(item.pid, item);
        }
      }
      for (const existing of [...trackedMap.values()]) {
        if (isSameProcessAlive(existing)) {
          for (const desc of snapshotProcessSubtree(existing.pid, runPosixPsSync, existing.startTime)) {
            if (!trackedMap.has(desc.pid)) trackedMap.set(desc.pid, desc);
          }
        }
      }
      const allTracked = [...trackedMap.values()];
      const anyDescendantAlive = allTracked.some((desc) => isSameProcessAlive(desc));
      const pgidAlive = rootAliveAfter && entry.isProcessGroupLeader && typeof rootPid === 'number' && isProcessGroupAlive(rootPid);

      if (rootAliveAfter || anyDescendantAlive || pgidAlive) {
        signalProcessSubtree(
          entry.proc,
          'SIGKILL',
          {
            extraTracked: allTracked,
            rootStartTime: entry.rootStartTime,
            rootAliveAndSame: rootAliveAfter,
            isProcessGroupLeader: entry.isProcessGroupLeader,
          },
          runPosixPsSync,
        );
        if (rootAliveAfter) {
          await waitWithTimeout(entry.proc.exited.catch(() => 0), KILL_HARD_WAIT_MS);
        }
        if (allTracked.length > 0) {
          await waitForProcessesToExit(allTracked, 250);
        }
        // Final straggler sweep in case a child forked during SIGKILL dispatch
        if (
          !isLinuxRootPidRecycled(rootPid, entry.rootStartTime)
          && entry.isProcessGroupLeader
          && typeof rootPid === 'number'
          && rootPid > 1
        ) {
          const stragglers = collectSessionOrphans(rootPid, runPosixPsSync, entry.rootStartTime)
            .filter((p) => isSameProcessAlive(p));
          if (stragglers.length > 0) {
            signalTrackedProcesses(stragglers, 'SIGKILL');
            await waitForProcessesToExit(stragglers, 250);
          }
        }
      }
      if (entry.drainPromise) {
        await waitWithTimeout(entry.drainPromise, 250);
      }
      try { entry.terminal?.close(); } catch { /* already closed */ }
      entry.info = { ...entry.info, running: false };
      this.exitedSessions.delete(ptyId);
    })();

    this.killing.set(ptyId, {
      promise: killPromise,
      info: entry.info,
    });
    try {
      await killPromise;
    } finally {
      this.killing.delete(ptyId);
    }
  }

  async killAll(): Promise<void> {
    const activeIds = [...this.sessions.keys()];
    const inflight = [...this.killing.values()].map((k) => k.promise);
    await Promise.all([
      ...activeIds.map((id) => this.kill(id, { isAdmin: true })),
      ...inflight,
    ]);
    await Promise.all(this.exitingCleanups);
    this.exitedSessions.clear();
  }
}
