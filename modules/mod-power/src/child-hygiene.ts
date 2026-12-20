/**
 * Process hygiene and contained subprocess helpers shared across all OS power
 * backends (`linux-logind`, `darwin-caffeinate`, and `sleep-edge-watch`).
 *
 * Security invariants:
 * - Every subprocess goes strictly through `@goodvibes/sandbox`
 *   (`spawnContainedProcess`, `runContained`, `buildSanitizedEnv`,
 *   `stopChildGracefully`) — zero raw `Bun.spawn` or `node:child_process`.
 * - Child environments pass through BOTH `buildSanitizedEnv` AND a strict
 *   non-secret D-Bus/locale allowlist so daemon secrets, API keys, tokens,
 *   and dynamic-linker injection variables NEVER leak to OS power helpers.
 * - Every long-lived child (inhibitor or sleep-edge watcher) is tracked for
 *   deterministic graceful teardown and process-death cleanup so no orphans
 *   pin host sleep or exhaust D-Bus connection quotas.
 */
import { redactLocalText } from '@goodvibes/redaction';
import {
  assertSafeWorkspaceDir,
  buildSanitizedEnv,
  ensurePrivateSafeTmpCwd,
  runContained,
  spawnContainedProcess,
  stopChildGracefully,
  type ContainedProcessHandle,
  type ContainedRunResult,
  type StopChildOptions,
} from '@goodvibes/sandbox';

/** Strictly non-secret environment variables permitted for OS power helpers. */
export const ALLOWED_POWER_CHILD_ENV_KEYS: ReadonlySet<string> = new Set([
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TZ',
  'TMPDIR',
  'TEMP',
  'TMP',
  'TERM',
  'DBUS_SYSTEM_BUS_ADDRESS',
  'DBUS_SESSION_BUS_ADDRESS',
  'XDG_RUNTIME_DIR',
  'XDG_SESSION_ID',
  'XDG_SEAT',
  'GOODVIBES_POWER_OWNER_PID',
  'GOODVIBES_POWER_OWNER_START',
]);

/**
 * Build a minimal, secret-free environment for OS power helper processes.
 * First strips injection and secret vars via `@goodvibes/sandbox`'s
 * `buildSanitizedEnv`, then retains ONLY explicitly allowlisted non-secret
 * system/D-Bus keys (plus any caller-requested non-secret overrides).
 */
export function buildPowerChildEnv(
  baseEnv: Readonly<Record<string, string | undefined>> = process.env,
  overrides?: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const sanitized = buildSanitizedEnv(
    { ...baseEnv },
    overrides ? { ...overrides } : undefined,
  );
  const filtered: Record<string, string> = {};
  for (const [key, value] of Object.entries(sanitized)) {
    if (ALLOWED_POWER_CHILD_ENV_KEYS.has(key)) {
      filtered[key] = value;
    }
  }
  return filtered;
}

/** Resolve a workspace-safe working directory for spawning OS power utilities. */
export function resolveSafePowerCwd(preferredCwd?: string): string {
  const candidates: Array<string | undefined> = [preferredCwd];
  try {
    candidates.push(process.cwd());
  } catch {
    // Deleted or inaccessible process cwd; fall back to private temp cwd.
  }
  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      return assertSafeWorkspaceDir(candidate, 'power helper working directory');
    } catch {
      // Try next safe candidate
    }
  }
  return ensurePrivateSafeTmpCwd('goodvibes-power');
}

/** Unified child process handle used by OS power seams and test stubs. */
export interface PowerChildHandle {
  readonly pid?: number | undefined;
  readonly stdout?: ReadableStream<Uint8Array> | undefined;
  readonly stderr?: ReadableStream<Uint8Array> | undefined;
  readonly stdin?: ContainedProcessHandle['stdin'] | undefined;
  readonly exited: Promise<number>;
  kill(signal?: number | NodeJS.Signals): void;
}

/** Options for spawning an OS power helper child process. */
export interface PowerChildSpawnOptions {
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly stdin?: 'pipe' | 'ignore' | undefined;
  readonly stdout?: 'pipe' | 'ignore' | undefined;
  readonly stderr?: 'pipe' | 'ignore' | undefined;
  readonly cwd?: string | undefined;
}

/** Injectable spawner for power children (inhibitors and sleep-edge monitors). */
export type PowerChildSpawner = (
  command: string,
  args: readonly string[],
  options?: PowerChildSpawnOptions,
) => PowerChildHandle;

/** Injectable short-lived command runner (availability probes, `pmset`, `ps`). */
export type PowerCommandRunner = (
  argv: readonly string[],
  options?: {
    readonly timeoutMs?: number | undefined;
    readonly maxOutputBytes?: number | undefined;
    readonly env?: Readonly<Record<string, string | undefined>> | undefined;
    readonly cwd?: string | undefined;
  },
) => Promise<
  Pick<ContainedRunResult, 'exitCode' | 'stdout' | 'stderr' | 'timedOut'>
  & { readonly truncated?: boolean | undefined }
>;

/** Injectable binary lookup function (default: `Bun.which`). */
export type WhichFn = (binary: string) => string | null;

export function defaultWhich(binary: string): string | null {
  try {
    return Bun.which(binary) ?? null;
  } catch {
    return null;
  }
}

/** Child handles whose `exited` promise has already settled (prevents signaling reaped PIDs). */
const exitedPowerChildren = new WeakSet<PowerChildHandle>();
/** Child handles for which we have already attached an exit observer. */
const observedPowerChildren = new WeakSet<PowerChildHandle>();

/** Idempotently observe `child.exited` so exited handles are recorded in `exitedPowerChildren`. */
export function observePowerChildExit(child: PowerChildHandle): void {
  if (observedPowerChildren.has(child)) return;
  observedPowerChildren.add(child);
  void child.exited.then(
    () => { exitedPowerChildren.add(child); },
    () => { exitedPowerChildren.add(child); },
  );
}

/** True when `child.exited` has already been observed as settled. */
export function isPowerChildExited(child: PowerChildHandle): boolean {
  return exitedPowerChildren.has(child);
}

/**
 * Default contained spawner for OS power utilities (`systemd-inhibit`,
 * `dbus-monitor`, `gdbus`, `busctl`, `caffeinate`, `log`).
 * Uses `spawnContainedProcess` with `sandboxPolicy: 'host'` (so host D-Bus
 * sockets and macOS IOKit Mach ports remain reachable) while enforcing safe
 * cwd validation, setsid process-group isolation, and strict secret-free env.
 */
export function defaultPowerChildSpawner(
  command: string,
  args: readonly string[],
  options?: PowerChildSpawnOptions,
): PowerChildHandle {
  const cleanEnv = buildPowerChildEnv(options?.env ?? process.env);
  const child = spawnContainedProcess([command, ...args], {
    cwd: resolveSafePowerCwd(options?.cwd),
    env: cleanEnv,
    stdin: options?.stdin ?? 'ignore',
    stdout: options?.stdout ?? 'ignore',
    stderr: options?.stderr ?? 'ignore',
    sandboxPolicy: 'host',
  });
  observePowerChildExit(child);
  return child;
}

/**
 * Default contained runner for short-lived power probes (`systemd-inhibit --list`,
 * `pmset -g ps`, `ps`) with strict secret-free environment and bounded output.
 */
export async function defaultPowerCommandRunner(
  argv: readonly string[],
  options?: {
    readonly timeoutMs?: number | undefined;
    readonly maxOutputBytes?: number | undefined;
    readonly env?: Readonly<Record<string, string | undefined>> | undefined;
    readonly cwd?: string | undefined;
  },
): Promise<Pick<ContainedRunResult, 'exitCode' | 'stdout' | 'stderr' | 'timedOut'>> {
  const cleanEnv = buildPowerChildEnv(options?.env ?? process.env);
  const timeoutMs =
    options?.timeoutMs !== undefined && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? Math.floor(options.timeoutMs)
      : 5_000;
  const maxOutputBytes =
    options?.maxOutputBytes !== undefined && Number.isFinite(options.maxOutputBytes) && options.maxOutputBytes > 0
      ? Math.floor(options.maxOutputBytes)
      : 64 * 1024;
  return runContained(argv, {
    cwd: resolveSafePowerCwd(options?.cwd),
    env: cleanEnv,
    replaceEnv: true,
    timeoutMs,
    maxOutputBytes,
    boundary: 'host-allowed',
  });
}

/** Gracefully stop a power child process (`SIGTERM` -> grace -> `SIGKILL`). */
export async function stopPowerChildGracefully(
  child: PowerChildHandle,
  options?: StopChildOptions,
): Promise<void> {
  if (exitedPowerChildren.has(child)) {
    return;
  }
  const alreadyObserved = observedPowerChildren.has(child);
  observePowerChildExit(child);
  if (!alreadyObserved) {
    // For untracked children whose `child.exited` may ALREADY be resolved before this call,
    // probe via a two-microtask race before invoking `stopChildGracefully()` so an already-reaped
    // PID is NEVER signaled via synchronous `process.kill(-pid, 'SIGTERM')`.
    const ALREADY_EXITED = Symbol('already-exited');
    const probe = await Promise.race([
      child.exited.then(() => ALREADY_EXITED, () => ALREADY_EXITED),
      Promise.resolve().then(() => Promise.resolve(undefined)),
    ]);
    if (probe === ALREADY_EXITED || exitedPowerChildren.has(child)) {
      exitedPowerChildren.add(child);
      return;
    }
  }
  const graceMs =
    options?.graceMs !== undefined && Number.isFinite(options.graceMs) && options.graceMs >= 0
      ? Math.floor(options.graceMs)
      : 250;
  const forcedExitMs =
    options?.forcedExitMs !== undefined && Number.isFinite(options.forcedExitMs) && options.forcedExitMs >= 0
      ? Math.floor(options.forcedExitMs)
      : 2_000;
  await stopChildGracefully(child, {
    graceMs,
    forcedExitMs,
    ...(options?.cancel ? { cancel: options.cancel } : {}),
  });
}

export interface ProcessListEntry {
  readonly pid: number;
  readonly args: string;
  readonly argv?: readonly string[] | undefined;
  readonly ownerPidEnv?: number | undefined;
  /** Stamped owner start token (Linux `/proc/<pid>/stat` starttime ticks or macOS start epoch). */
  readonly ownerStartTime?: string | undefined;
  /** Process start token for `pid` itself (numeric ticks/seconds when available). */
  readonly startTime?: string | undefined;
}

/** Injectable process-table seams so orphan reapers are fixture-testable. */
export interface OrphanReaperDeps {
  readonly listProcesses?: (() => Promise<ReadonlyArray<ProcessListEntry>> | ReadonlyArray<ProcessListEntry>) | undefined;
  readonly isAlive?: ((pid: number) => boolean) | undefined;
  /** Optional lookup returning the current start token of `pid` for PID-recycling detection. */
  readonly getProcessStartTime?: ((pid: number) => string | null) | undefined;
  readonly kill?: ((pid: number) => void) | undefined;
  readonly selfPid?: number | undefined;
}

/** True when `pid` names a live process (`EPERM` means alive, owned by another user). */
export function pidIsAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * True when `pid` names a live process owned by the current user.
 * Treats `EPERM` as `false` because a different-UID process cannot be the
 * same-UID GoodVibes parent daemon that spawned a power child.
 */
export function pidIsOwnedAndAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Decide whether a power child's stamped owner is dead or its PID was recycled:
 * 1. `!isAlive(ownerPid)` -> dead (or different-UID under `pidIsOwnedAndAlive`).
 * 2. Stamped `ownerStartTime` mismatches live `liveOwnerStartTime` (outside
 *    `startTimeSkewTolerance` when tolerance > 0 and both are decimal integers) -> recycled PID.
 * 3. Numeric `liveOwnerStartTime > childStartTime + startTimeSkewTolerance` -> current
 *    holder of `ownerPid` started after the child -> recycled PID.
 */
export function isOwnerDeadOrRecycled(input: {
  readonly ownerPid: number;
  readonly isAlive: (pid: number) => boolean;
  readonly ownerStartTime?: string | undefined;
  readonly childStartTime?: string | undefined;
  readonly liveOwnerStartTime?: string | null | undefined;
  readonly startTimeSkewTolerance?: number | undefined;
}): boolean {
  if (!input.isAlive(input.ownerPid)) return true;
  const liveStart = input.liveOwnerStartTime;
  if (liveStart !== undefined && liveStart !== null) {
    const tolerance = BigInt(Math.max(0, Math.floor(input.startTimeSkewTolerance ?? 0)));
    if (input.ownerStartTime !== undefined && input.ownerStartTime !== liveStart) {
      if (
        tolerance > 0n
        && /^\d+$/.test(input.ownerStartTime)
        && /^\d+$/.test(liveStart)
      ) {
        try {
          const stamped = BigInt(input.ownerStartTime);
          const live = BigInt(liveStart);
          const diff = live >= stamped ? live - stamped : stamped - live;
          if (diff > tolerance) {
            return true;
          }
        } catch {
          return true;
        }
      } else {
        return true;
      }
    }
    if (
      input.childStartTime !== undefined
      && /^\d+$/.test(input.childStartTime)
      && /^\d+$/.test(liveStart)
    ) {
      try {
        if (BigInt(liveStart) > BigInt(input.childStartTime) + tolerance) {
          return true;
        }
      } catch {
        // Ignore unparseable values
      }
    }
  }
  return false;
}

/** Close a power child's piped stdin (if any) without throwing. */
export function closePowerChildStdin(child: PowerChildHandle): void {
  const stdin = child.stdin;
  if (!stdin || typeof stdin !== 'object') return;
  if ('end' in stdin && typeof stdin.end === 'function') {
    try {
      void stdin.end();
    } catch {
      // already closed
    }
  }
}

/** Redact secrets and normalize text passed to OS inhibitor metadata (`--who`, `--why`). */
export function sanitizeInhibitText(raw: string, fallback: string, maxLen = 120): string {
  const redacted = redactLocalText(raw);
  const cleaned = redacted
    .replace(/[\r\n\t\0]+/g, ' ')
    .replace(/[^\x20-\x7E]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen)
    .trim();
  return cleaned || fallback;
}

/** Live sleep-edge watcher children spawned in this process. */
const liveSleepWatchers = new Set<PowerChildHandle>();
/** Live OS inhibitor children spawned in this process. */
const liveInhibitors = new Set<PowerChildHandle>();

/** Synchronously signal every live sleep-edge watcher child (safe inside `'exit'`). */
export function stopAllSleepWatchers(): void {
  for (const child of liveSleepWatchers) {
    if (exitedPowerChildren.has(child)) continue;
    try {
      child.kill('SIGTERM');
    } catch {
      // already exited
    }
  }
  liveSleepWatchers.clear();
}

/** Synchronously signal every live inhibitor and watcher child (safe inside `'exit'`). */
export function stopAllPowerChildren(): void {
  for (const child of liveInhibitors) {
    closePowerChildStdin(child);
    if (exitedPowerChildren.has(child)) continue;
    try {
      child.kill('SIGTERM');
    } catch {
      // already exited
    }
  }
  liveInhibitors.clear();
  stopAllSleepWatchers();
}

/** Remove an inhibitor child from process-death tracking without sending an additional signal. */
export function untrackInhibitorChild(child: PowerChildHandle): void {
  liveInhibitors.delete(child);
}

/** Remove a sleep-edge watcher child from process-death tracking without sending an additional signal. */
export function untrackSleepWatcher(child: PowerChildHandle): void {
  liveSleepWatchers.delete(child);
}

/** Register an inhibitor child for process-death cleanup and auto-deregister on exit. */
export function trackInhibitorChild(child: PowerChildHandle): () => void {
  observePowerChildExit(child);
  liveInhibitors.add(child);
  void child.exited.then(
    () => {
      exitedPowerChildren.add(child);
      closePowerChildStdin(child);
      liveInhibitors.delete(child);
    },
    () => {
      exitedPowerChildren.add(child);
      closePowerChildStdin(child);
      liveInhibitors.delete(child);
    },
  );
  return () => {
    liveInhibitors.delete(child);
    closePowerChildStdin(child);
    if (exitedPowerChildren.has(child)) return;
    try {
      child.kill('SIGTERM');
    } catch {
      // already gone
    }
  };
}

/** Register a sleep-edge watcher child for process-death cleanup and return stop function. */
export function trackSleepWatcher(child: PowerChildHandle): () => void {
  observePowerChildExit(child);
  liveSleepWatchers.add(child);
  void child.exited.then(
    () => {
      exitedPowerChildren.add(child);
      liveSleepWatchers.delete(child);
    },
    () => {
      exitedPowerChildren.add(child);
      liveSleepWatchers.delete(child);
    },
  );
  return () => {
    liveSleepWatchers.delete(child);
    if (exitedPowerChildren.has(child)) return;
    try {
      child.kill('SIGTERM');
    } catch {
      // already gone
    }
  };
}

/** Maximum bytes buffered for a single stdout line before discarding excess bytes. */
const DEFAULT_MAX_LINE_BYTES = 16 * 1024;

/**
 * Consume a child's `ReadableStream<Uint8Array>` line-by-line with bounded
 * per-line memory usage. Returns a synchronous `cancel()` function that halts
 * reading and releases the stream reader cleanly.
 */
export function readStdoutLinesBounded(
  stream: ReadableStream<Uint8Array> | undefined,
  onLine: (line: string) => void,
  options?: { readonly maxLineBytes?: number | undefined; readonly onEnd?: (() => void) | undefined },
): () => void {
  if (!stream) {
    return () => undefined;
  }
  const maxLineBytes =
    options?.maxLineBytes !== undefined && Number.isFinite(options.maxLineBytes) && options.maxLineBytes > 0
      ? Math.max(256, Math.floor(options.maxLineBytes))
      : DEFAULT_MAX_LINE_BYTES;
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let cancelled = false;
  let pending = '';
  let droppingOversizeLine = false;

  const emitSafe = (line: string): void => {
    if (cancelled) return;
    try {
      onLine(line);
    } catch {
      // Isolate consumer errors so stream teardown remains clean
    }
  };

  void (async () => {
    try {
      while (!cancelled) {
        const { value, done } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        const text = decoder.decode(value, { stream: true });
        if (!text) continue;

        let cursor = 0;
        while (cursor < text.length) {
          const nlIdx = text.indexOf('\n', cursor);
          if (nlIdx === -1) {
            const slice = text.slice(cursor);
            if (!droppingOversizeLine) {
              if (pending.length + slice.length > maxLineBytes) {
                pending += slice.slice(0, Math.max(0, maxLineBytes - pending.length));
                droppingOversizeLine = true;
              } else {
                pending += slice;
              }
            }
            break;
          }
          const segment = text.slice(cursor, nlIdx);
          cursor = nlIdx + 1;
          if (!droppingOversizeLine) {
            if (pending.length + segment.length > maxLineBytes) {
              pending += segment.slice(0, Math.max(0, maxLineBytes - pending.length));
            } else {
              pending += segment;
            }
          }
          const line = pending.endsWith('\r') ? pending.slice(0, -1) : pending;
          pending = '';
          droppingOversizeLine = false;
          emitSafe(line);
        }
      }
      const flushed = decoder.decode();
      if (!cancelled && !droppingOversizeLine && flushed) {
        if (pending.length + flushed.length <= maxLineBytes) {
          pending += flushed;
        }
      }
      if (!cancelled && pending.length > 0) {
        const tail = pending.endsWith('\r') ? pending.slice(0, -1) : pending;
        pending = '';
        emitSafe(tail);
      }
    } catch {
      // Broken pipe or cancelled stream during teardown
    } finally {
      try { reader.releaseLock(); } catch { /* ignore */ }
      if (!cancelled) {
        try { options?.onEnd?.(); } catch { /* ignore */ }
      }
    }
  })();

  return () => {
    if (cancelled) return;
    cancelled = true;
    pending = '';
    void reader.cancel().catch(() => undefined);
  };
}

/** Narrow slice of `process` used by process-death hooks (injectable for tests). */
export type PowerExitProcess = Pick<NodeJS.Process, 'on' | 'removeListener' | 'listeners' | 'kill' | 'pid'>;

const DEATH_SIGNALS: readonly NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP'];

interface ProcessDeathHooks {
  readonly cleanups: Set<() => void>;
  readonly uninstall: () => void;
}

const processDeathHooks = new WeakMap<PowerExitProcess, ProcessDeathHooks>();

function installProcessDeathHooks(proc: PowerExitProcess): ProcessDeathHooks {
  const cleanups = new Set<() => void>();
  const runAll = (): void => {
    for (const cleanup of [...cleanups]) {
      try {
        cleanup();
      } catch {
        // Never throw from process-exit cleanup
      }
    }
    stopAllPowerChildren();
  };
  proc.on('exit', runAll);
  const signalHandlers = new Map<NodeJS.Signals, () => void>();
  for (const signal of DEATH_SIGNALS) {
    const handler = (): void => {
      if (proc.listeners(signal).some((listener) => listener !== handler)) return;
      runAll();
      proc.removeListener(signal, handler);
      proc.kill(proc.pid, signal);
    };
    signalHandlers.set(signal, handler);
    proc.on(signal, handler);
  }
  return {
    cleanups,
    uninstall: () => {
      proc.removeListener('exit', runAll);
      for (const [signal, handler] of signalHandlers) {
        proc.removeListener(signal, handler);
      }
    },
  };
}

/**
 * Shared process-death hook registry: ensures one `'exit'` and one
 * `SIGINT`/`SIGTERM`/`SIGHUP` handler per process releases every live inhibitor
 * and stops every sleep-edge watcher if the host process exits without `dispose()`.
 */
export function defaultRegisterProcessExitHooks(
  cleanup: () => void,
  proc: PowerExitProcess = process,
): () => void {
  let hooks = processDeathHooks.get(proc);
  if (!hooks) {
    hooks = installProcessDeathHooks(proc);
    processDeathHooks.set(proc, hooks);
  }
  const registered = hooks;
  registered.cleanups.add(cleanup);
  return () => {
    registered.cleanups.delete(cleanup);
    if (registered.cleanups.size > 0 || processDeathHooks.get(proc) !== registered) return;
    registered.uninstall();
    processDeathHooks.delete(proc);
  };
}
