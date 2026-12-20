/**
 * macOS `caffeinate` + `pmset` + unified `log stream` power seam.
 *
 * - Inhibitors: spawns `/usr/bin/caffeinate` (`-i`, `-s`, optional `-d`, and
 *   `-w <ownerPid>` so macOS auto-releases assertions if the parent crashes)
 *   strictly through `@goodvibes/sandbox`'s `spawnContainedProcess` +
 *   `buildPowerChildEnv` and tears down via `stopPowerChildGracefully`.
 * - Honest per-class reporting: `'handle-lid-switch'` is always denied on
 *   unprivileged macOS; `'sleep'` (`-s`) is only honoured by macOS while on AC
 *   power so it is reported granted on AC and honestly denied on battery (while
 *   still passing `-s` so it takes effect automatically once plugged in).
 * - Power source detection: parses `pmset -g ps` via `runContained`.
 * - Sleep-edge watching: reads `log stream --style ndjson` for kernel
 *   `IOPMrootDomain` `System Sleep` / `System Wake` transitions.
 */
import { existsSync } from 'node:fs';
import { basename } from 'node:path';
import {
  defaultPowerChildSpawner,
  defaultPowerCommandRunner,
  defaultWhich,
  isOwnerDeadOrRecycled,
  pidIsOwnedAndAlive,
  stopPowerChildGracefully,
  trackInhibitorChild,
  untrackInhibitorChild,
  type OrphanReaperDeps,
  type PowerChildHandle,
  type PowerChildSpawner,
  type PowerCommandRunner,
  type ProcessListEntry,
  type WhichFn,
} from './child-hygiene.ts';
import { watchSleepEdge } from './sleep-edge-watch.ts';
import type {
  PowerInhibitClass,
  PowerInhibitHandle,
  PowerPlatformSeam,
  PowerSourceKind,
  PowerTimerApi,
} from './types.ts';
import { unrefTimer } from '@goodvibes/contracts';

export const CAFFEINATE_PATH = '/usr/bin/caffeinate';
export const LOG_PATH = '/usr/bin/log';
export const PMSET_PATH = '/usr/bin/pmset';
export const PS_PATH = '/bin/ps';

const DEFAULT_START_PROBE_MS = 300;
const QUOTED_SLEEP_WATCH_OWNER_STAMP = /"GoodvibesSleepWatchOwner(\d+)(?::(\d+))?"/;
const UNQUOTED_SLEEP_WATCH_OWNER_STAMP = /(?:^|[\s=])GoodvibesSleepWatchOwner(\d+)(?::(\d+))?(?:[\s)'";,]|$)/;
const PS_ELAPSED_RE = /^(?:(\d+)-)?(?:(\d{1,2}):)?(\d{1,2}):(\d{2})$/;
const DARWIN_PS_MAX_OUTPUT_BYTES = 2 * 1024 * 1024;
const DARWIN_START_TIME_SKEW_TOLERANCE_SEC = 2;

/**
 * Extract stamped owner PID (and optional start token) from a macOS `log stream`
 * command line. When the predicate uses the quoted `"GoodvibesSleepWatchOwner..."`
 * form, requires the closing `"` so a truncated line can never match a prefix PID.
 */
export function extractDarwinSleepWatchOwner(
  args: string,
): { readonly ownerPid: number; readonly ownerStartTime?: string | undefined } | null {
  if (args.includes('"GoodvibesSleepWatchOwner')) {
    const match = QUOTED_SLEEP_WATCH_OWNER_STAMP.exec(args);
    if (!match) return null;
    const ownerPid = Number(match[1]);
    if (!Number.isInteger(ownerPid) || ownerPid <= 1) return null;
    return {
      ownerPid,
      ...(match[2] !== undefined ? { ownerStartTime: match[2] } : {}),
    };
  }
  const match = UNQUOTED_SLEEP_WATCH_OWNER_STAMP.exec(args);
  if (!match) return null;
  const ownerPid = Number(match[1]);
  if (!Number.isInteger(ownerPid) || ownerPid <= 1) return null;
  return {
    ownerPid,
    ...(match[2] !== undefined ? { ownerStartTime: match[2] } : {}),
  };
}

/** Parse POSIX `ps -o etime=` (`[[dd-]hh:]mm:ss`) into elapsed seconds. */
export function parsePsElapsedSeconds(raw: string): number | null {
  const match = PS_ELAPSED_RE.exec(raw.trim());
  if (!match) return null;
  const days = match[1] !== undefined ? Number(match[1]) : 0;
  const hours = match[2] !== undefined ? Number(match[2]) : 0;
  const minutes = Number(match[3]);
  const seconds = Number(match[4]);
  if (!Number.isFinite(days) || !Number.isFinite(hours) || !Number.isFinite(minutes) || !Number.isFinite(seconds)) {
    return null;
  }
  return (((days * 24) + hours) * 60 + minutes) * 60 + seconds;
}

/** Parse `pmset -g ps` output ("Now drawing from 'AC Power' | 'Battery Power' | 'UPS Power'"). */
export function parsePmsetPowerSource(output: string): PowerSourceKind {
  const match = /Now drawing from '([^']+)'/.exec(output);
  if (!match) return 'unknown';
  if (match[1] === 'AC Power') return 'ac';
  if (match[1] === 'Battery Power') return 'battery';
  if (match[1] === 'UPS Power') return 'ups';
  return 'unknown';
}

const CAFFEINATE_FLAG: Partial<Record<PowerInhibitClass, string>> = {
  idle: '-i',
  sleep: '-s',
};

/**
 * Build exact `caffeinate` argv: class flags (`-i`, `-s`, optional `-d`),
 * followed by `-w <ownerPid>` so macOS releases assertions if the owner exits.
 */
export function caffeinateArgs(
  classes: readonly PowerInhibitClass[],
  ownerPid: number,
  options?: { readonly preventDisplaySleep?: boolean | undefined },
): string[] {
  const flags: string[] = [];
  for (const cls of classes) {
    const flag = CAFFEINATE_FLAG[cls];
    if (flag && !flags.includes(flag)) flags.push(flag);
  }
  if (options?.preventDisplaySleep && !flags.includes('-d')) {
    flags.push('-d');
  }
  return [...flags, '-w', String(ownerPid)];
}

/** Build `log stream` argv for the macOS kernel sleep/wake transition watcher. */
export function darwinSleepWatchArgs(ownerPid: number, ownerStartSec?: number): string[] {
  const ownerTag =
    ownerStartSec !== undefined && Number.isFinite(ownerStartSec) && ownerStartSec >= 0
      ? `GoodvibesSleepWatchOwner${ownerPid}:${Math.floor(ownerStartSec)}`
      : `GoodvibesSleepWatchOwner${ownerPid}`;
  const predicate = 'process == "kernel"'
    + ' AND (eventMessage BEGINSWITH "System " OR eventMessage BEGINSWITH "PMRD: System ")'
    + ` AND NOT (eventMessage == "${ownerTag}")`;
  return ['stream', '--style', 'ndjson', '--predicate', predicate];
}

/**
 * Parse one macOS kernel IOPMrootDomain eventMessage:
 * - `true`: `"System Sleep"` / `"System SafeSleep"` (optionally `"PMRD: "` prefixed)
 * - `false`: `"System Wake"` / `"System SafeSleep Wake"`
 * - `null`: unrelated message
 */
export function darwinSleepEdgeFromMessage(message: string): boolean | null {
  const text = message.trim().replace(/^PMRD:\s*/, '');
  if (/^System (?:SafeSleep )?Wake\b/.test(text)) return false;
  if (/^System (?:Safe)?Sleep\b/.test(text)) return true;
  return null;
}

/** Parse one ndjson line emitted by `log stream --style ndjson`. */
export function darwinSleepEdgeFromLogLine(line: string): boolean | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith('{')) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const eventMessage = (parsed as { readonly eventMessage?: unknown }).eventMessage;
  return typeof eventMessage === 'string' ? darwinSleepEdgeFromMessage(eventMessage) : null;
}

/**
 * Derive a process's wall-clock start epoch (in whole seconds) using macOS `ps -p <pid> -o etime=`.
 * Using `ps etime=` (wall-clock elapsed time including host sleep) instead of `process.uptime()`
 * (which pauses during macOS sleep) ensures stamped sleep-watcher owner timestamps stay aligned
 * with `listDarwinProcesses()` even when `mod-power` is enabled after prior host sleep.
 */
export async function readDarwinProcessStartEpochSec(
  pid: number,
  runCommand: PowerCommandRunner = defaultPowerCommandRunner,
  options?: {
    readonly env?: Readonly<Record<string, string | undefined>> | undefined;
    readonly cwd?: string | undefined;
    readonly nowFn?: (() => number) | undefined;
  },
): Promise<number | null> {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    const res = await runCommand([PS_PATH, '-p', String(pid), '-o', 'etime='], {
      timeoutMs: 5_000,
      maxOutputBytes: 4096,
      env: options?.env,
      cwd: options?.cwd,
    });
    if (res.exitCode !== 0) return null;
    const elapsed = parsePsElapsedSeconds(res.stdout);
    if (elapsed === null) return null;
    const nowSec = Math.floor((options?.nowFn ? options.nowFn() : Date.now()) / 1000);
    return Math.max(0, nowSec - elapsed);
  } catch {
    return null;
  }
}

async function listDarwinProcesses(
  runCommand: PowerCommandRunner,
  env?: Readonly<Record<string, string | undefined>>,
  cwd?: string,
  nowFn?: () => number,
  onTruncated?: () => void,
): Promise<ReadonlyArray<ProcessListEntry>> {
  try {
    const uid = typeof process.getuid === 'function' ? process.getuid() : undefined;
    const psArgs = uid !== undefined
      ? [PS_PATH, '-u', String(uid), '-ww', '-o', 'pid=,etime=,args=']
      : [PS_PATH, '-axww', '-o', 'pid=,etime=,args='];
    const res = await runCommand(psArgs, {
      timeoutMs: 5_000,
      maxOutputBytes: DARWIN_PS_MAX_OUTPUT_BYTES,
      env,
      cwd,
    });
    if (res.exitCode !== 0) return [];
    const lines = res.stdout.split('\n');
    // If output hit maxOutputBytes, the final line may be cut mid-PID; drop it so
    // a truncated prefix can never be mistaken for a dead owner PID.
    if (res.truncated) {
      lines.pop();
      onTruncated?.();
    }
    const nowSec = Math.floor((nowFn ? nowFn() : Date.now()) / 1000);
    const rows: ProcessListEntry[] = [];
    for (const line of lines) {
      const threeCol = /^\s*(\d+)\s+([0-9:-]+)\s+(.+)$/.exec(line);
      if (threeCol) {
        const elapsed = parsePsElapsedSeconds(threeCol[2]!);
        if (elapsed !== null) {
          const startTime = String(Math.max(0, nowSec - elapsed));
          rows.push({ pid: Number(threeCol[1]), args: threeCol[3]!, startTime });
          continue;
        }
      }
      const twoCol = /^\s*(\d+)\s+(.+)$/.exec(line);
      if (twoCol) rows.push({ pid: Number(twoCol[1]), args: twoCol[2]! });
    }
    return rows;
  } catch {
    return [];
  }
}

/**
 * Reap orphaned macOS `log stream` watchers whose stamped owner PID is dead or
 * recycled (different UID or newer start time).
 * (`caffeinate -w <pid>` exits automatically on owner death.)
 */
export async function reapOrphanedDarwinSleepWatchers(
  deps: OrphanReaperDeps = {},
  runCommand: PowerCommandRunner = defaultPowerCommandRunner,
  options?: {
    readonly env?: Readonly<Record<string, string | undefined>> | undefined;
    readonly cwd?: string | undefined;
    readonly nowFn?: (() => number) | undefined;
    readonly onSelfStartTime?: ((startSec: number) => void) | undefined;
    readonly onTruncated?: (() => void) | undefined;
  },
): Promise<number> {
  const listProcesses =
    deps.listProcesses
    ?? (() => listDarwinProcesses(runCommand, options?.env, options?.cwd, options?.nowFn, options?.onTruncated));
  const isAlive = deps.isAlive ?? pidIsOwnedAndAlive;
  const kill = deps.kill ?? ((pid: number) => { process.kill(pid, 'SIGTERM'); });
  const selfPid = deps.selfPid ?? process.pid;

  let rows: ReadonlyArray<ProcessListEntry>;
  try {
    rows = await listProcesses();
  } catch {
    return 0;
  }

  const startTimeByPid = new Map<number, string>();
  for (const row of rows) {
    if (row.startTime !== undefined) startTimeByPid.set(row.pid, row.startTime);
  }
  const selfStartRaw = startTimeByPid.get(selfPid);
  if (selfStartRaw !== undefined && /^\d+$/.test(selfStartRaw)) {
    const parsedSelfStart = Number(selfStartRaw);
    if (Number.isFinite(parsedSelfStart) && parsedSelfStart >= 0) {
      options?.onSelfStartTime?.(parsedSelfStart);
    }
  }
  const getStartTime = deps.getProcessStartTime ?? ((pid: number) => startTimeByPid.get(pid) ?? null);

  let reaped = 0;
  for (const row of rows) {
    if (row.pid === selfPid || row.pid <= 1) continue;
    const tokens = row.argv && row.argv.length > 0 ? row.argv : row.args.trim().split(/\s+/);
    const execPath = tokens[0] ?? '';
    const execBase = basename(execPath);
    if ((execPath !== LOG_PATH && execBase !== 'log') || tokens[1] !== 'stream') continue;
    const stamped = extractDarwinSleepWatchOwner(row.args);
    if (!stamped) continue;
    const { ownerPid } = stamped;
    const ownerStartTime = stamped.ownerStartTime ?? row.ownerStartTime;
    const ownerAlive = ownerPid === selfPid || isAlive(ownerPid);
    const liveOwnerStartTime = ownerAlive ? getStartTime(ownerPid) : null;
    if (ownerPid === selfPid) {
      const hasStartEvidence =
        liveOwnerStartTime !== null
        && (ownerStartTime !== undefined || row.startTime !== undefined);
      if (!hasStartEvidence) continue;
    }
    if (!isOwnerDeadOrRecycled({
      ownerPid,
      isAlive: (pid) => pid === selfPid || isAlive(pid),
      ownerStartTime,
      childStartTime: row.startTime,
      liveOwnerStartTime,
      startTimeSkewTolerance: DARWIN_START_TIME_SKEW_TOLERANCE_SEC,
    })) {
      continue;
    }
    try {
      kill(row.pid);
      reaped += 1;
    } catch {
      // Already exited
    }
  }
  return reaped;
}

interface ProbedCaffeinateChild {
  readonly child: PowerChildHandle;
  readonly untrack: () => void;
}

function probeCaffeinateStart(
  spawnFn: () => PowerChildHandle,
  probeMs: number,
  timers?: PowerTimerApi,
): Promise<ProbedCaffeinateChild | null> {
  return new Promise((resolve) => {
    let child: PowerChildHandle;
    try {
      child = spawnFn();
    } catch {
      resolve(null);
      return;
    }
    const untrack = trackInhibitorChild(child);
    let settled = false;
    let exitedEarly = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const settle = (value: ProbedCaffeinateChild | null): void => {
      if (settled) return;
      settled = true;
      if (timer !== null) {
        (timers?.clearTimeout ?? clearTimeout)(timer);
        timer = null;
      }
      resolve(value);
    };

    void child.exited.then(
      () => {
        exitedEarly = true;
        settle(null);
      },
      () => {
        exitedEarly = true;
        settle(null);
      },
    );

    if (probeMs <= 0) {
      queueMicrotask(() => {
        settle(exitedEarly ? null : { child, untrack });
      });
      return;
    }

    timer = (timers?.setTimeout ?? setTimeout)(() => {
      timer = null;
      settle(exitedEarly ? null : { child, untrack });
    }, probeMs);
    unrefTimer(timer);
  });
}

export interface DarwinCaffeinateSeamOptions {
  readonly caffeinatePath?: string | undefined;
  readonly logPath?: string | undefined;
  readonly pmsetPath?: string | undefined;
  readonly whichFn?: WhichFn | undefined;
  readonly fileExists?: ((path: string) => boolean) | undefined;
  readonly spawnInhibitor?: PowerChildSpawner | undefined;
  readonly spawnMonitor?: PowerChildSpawner | undefined;
  readonly runCommand?: PowerCommandRunner | undefined;
  readonly readPowerSource?: (() => Promise<PowerSourceKind>) | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly cwd?: string | undefined;
  readonly reaper?: OrphanReaperDeps | undefined;
  readonly readOwnerStartSec?: (() => number | null) | undefined;
  readonly nowFn?: (() => number) | undefined;
  readonly startProbeMs?: number | undefined;
  readonly maxMonitorRestarts?: number | undefined;
  readonly monitorRestartBackoffMs?: number | undefined;
  readonly timers?: PowerTimerApi | undefined;
}

export function createDarwinCaffeinateSeam(
  options: DarwinCaffeinateSeamOptions = {},
): PowerPlatformSeam {
  const caffeinateBin = options.caffeinatePath ?? CAFFEINATE_PATH;
  const logBin = options.logPath ?? LOG_PATH;
  const pmsetBin = options.pmsetPath ?? PMSET_PATH;
  const fileExists = options.fileExists ?? existsSync;
  const whichFn = options.whichFn ?? defaultWhich;
  const spawnInhibitor = options.spawnInhibitor ?? defaultPowerChildSpawner;
  const spawnMonitor = options.spawnMonitor ?? defaultPowerChildSpawner;
  const runCommand = options.runCommand ?? defaultPowerCommandRunner;
  const nowFn = options.nowFn ?? Date.now;
  let cachedOwnerStartSec: number | null = null;
  const probeMs =
    options.startProbeMs !== undefined && Number.isFinite(options.startProbeMs) && options.startProbeMs >= 0
      ? Math.floor(options.startProbeMs)
      : DEFAULT_START_PROBE_MS;

  const resolveBin = (fixedPath: string, name: string): string | null => {
    if (fileExists(fixedPath)) return fixedPath;
    return whichFn(name);
  };

  const readPowerSourceImpl = options.readPowerSource ?? (async (): Promise<PowerSourceKind> => {
    const resolvedPmset = resolveBin(pmsetBin, 'pmset');
    if (!resolvedPmset) return 'unknown';
    try {
      const res = await runCommand([resolvedPmset, '-g', 'ps'], {
        timeoutMs: 5_000,
        env: options.env,
        cwd: options.cwd,
      });
      return res.exitCode === 0 ? parsePmsetPowerSource(res.stdout) : 'unknown';
    } catch {
      return 'unknown';
    }
  });

  return {
    platform: 'darwin-caffeinate',

    async isAvailable(): Promise<boolean> {
      return resolveBin(caffeinateBin, 'caffeinate') !== null;
    },

    async reapOrphans(): Promise<number> {
      let observedSelfStart = false;
      let wasTruncated = false;
      const reaped = await reapOrphanedDarwinSleepWatchers(options.reaper, runCommand, {
        env: options.env,
        cwd: options.cwd,
        nowFn,
        onSelfStartTime: (startSec) => {
          cachedOwnerStartSec = startSec;
          observedSelfStart = true;
        },
        onTruncated: () => {
          wasTruncated = true;
        },
      });
      if (!observedSelfStart && wasTruncated && !options.reaper?.listProcesses) {
        const selfPid = options.reaper?.selfPid ?? process.pid;
        const directStart = await readDarwinProcessStartEpochSec(selfPid, runCommand, {
          env: options.env,
          cwd: options.cwd,
          nowFn,
        });
        if (directStart !== null) {
          cachedOwnerStartSec = directStart;
        }
      }
      return reaped;
    },

    async readPowerSource(): Promise<PowerSourceKind> {
      return readPowerSourceImpl();
    },

    async inhibit(input): Promise<PowerInhibitHandle | null> {
      const resolvedCaffeinate = resolveBin(caffeinateBin, 'caffeinate');
      if (!resolvedCaffeinate) return null;

      const granted: PowerInhibitClass[] = [];
      const denied: PowerInhibitClass[] = [];
      const held: PowerInhibitClass[] = [];

      let cachedSource: PowerSourceKind | null = null;
      const getSource = async (): Promise<PowerSourceKind> => {
        if (cachedSource === null) cachedSource = await readPowerSourceImpl();
        return cachedSource;
      };

      const uniqueClasses = [...new Set(input.classes)];
      for (const cls of uniqueClasses) {
        if (!CAFFEINATE_FLAG[cls]) {
          denied.push(cls);
          continue;
        }
        held.push(cls);
        if (cls === 'sleep' && (await getSource()) !== 'ac') {
          denied.push(cls);
        } else {
          granted.push(cls);
        }
      }

      if (granted.length === 0) return null;

      const args = caffeinateArgs(held, process.pid, {
        preventDisplaySleep: input.preventDisplaySleep,
      });

      const probed = await probeCaffeinateStart(
        () => spawnInhibitor(resolvedCaffeinate, args, {
          env: options.env,
          cwd: options.cwd,
          stdout: 'ignore',
          stderr: 'ignore',
        }),
        probeMs,
        options.timers,
      );
      if (!probed) return null;

      const { child, untrack } = probed;
      let released = false;
      let releasePromise: Promise<void> | null = null;
      let lost = false;
      const lostCallbacks: Array<() => void> = [];

      void child.exited.then(
        () => {
          if (released || lost) return;
          lost = true;
          untrackInhibitorChild(child);
          for (const cb of lostCallbacks.splice(0)) {
            try { cb(); } catch { /* isolate */ }
          }
        },
        () => {
          if (released || lost) return;
          lost = true;
          untrackInhibitorChild(child);
          for (const cb of lostCallbacks.splice(0)) {
            try { cb(); } catch { /* isolate */ }
          }
        },
      );

      return {
        backend: 'caffeinate',
        grantedClasses: granted,
        deniedClasses: denied,
        release: () => {
          if (releasePromise) return releasePromise;
          if (released) return Promise.resolve();
          released = true;
          lostCallbacks.length = 0;
          if (lost) {
            untrackInhibitorChild(child);
            releasePromise = Promise.resolve();
            return releasePromise;
          }
          releasePromise = stopPowerChildGracefully(child)
            .catch(() => undefined)
            .finally(() => {
              untrackInhibitorChild(child);
            });
          return releasePromise;
        },
        releaseNow: () => {
          if (released) return;
          released = true;
          lostCallbacks.length = 0;
          if (lost) {
            untrackInhibitorChild(child);
            return;
          }
          untrack();
        },
        onLost: (callback) => {
          if (released) return;
          if (lost) {
            try {
              callback();
            } catch {
              // isolate
            }
            return;
          }
          lostCallbacks.push(callback);
        },
      };
    },

    onPrepareForSleep(callback, onWatcherOff): () => void | Promise<void> {
      const resolvedLog = resolveBin(logBin, 'log');
      if (!resolvedLog) {
        try {
          onWatcherOff?.(
            'macOS /usr/bin/log unavailable; falling back to clock-jump wake detection.',
          );
        } catch {
          // isolate
        }
        return () => undefined;
      }

      // Prefer the ps(1) etime=-derived owner start epoch (cached from reapOrphans() or
      // injected via readOwnerStartSec) so host sleep pauses in process.uptime() never drift
      // the stamped owner start epoch relative to listDarwinProcesses().
      const injectedStartSec = options.readOwnerStartSec?.();
      const ownerStartSec =
        injectedStartSec !== undefined && injectedStartSec !== null && Number.isFinite(injectedStartSec) && injectedStartSec >= 0
          ? Math.floor(injectedStartSec)
          : cachedOwnerStartSec !== null
            ? cachedOwnerStartSec
            : Math.max(0, Math.floor(nowFn() / 1000 - process.uptime()));

      return watchSleepEdge({
        label: 'log stream',
        onWatcherOff,
        maxRestarts: options.maxMonitorRestarts,
        restartBackoffMs: options.monitorRestartBackoffMs,
        timers: options.timers,
        spawnWatcher: () => {
          return spawnMonitor(
            resolvedLog,
            darwinSleepWatchArgs(process.pid, ownerStartSec),
            {
              env: options.env,
              cwd: options.cwd,
              stdout: 'pipe',
              stderr: 'ignore',
            },
          );
        },
        createLineHandler: () => (line: string) => {
          const sleeping = darwinSleepEdgeFromLogLine(line);
          if (sleeping === null) return;
          callback(sleeping, 'log-stream');
        },
      });
    },
  };
}
