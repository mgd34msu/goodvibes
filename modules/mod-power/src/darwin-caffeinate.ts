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
import {
  defaultPowerChildSpawner,
  defaultPowerCommandRunner,
  defaultWhich,
  pidIsAlive,
  stopPowerChildGracefully,
  trackInhibitorChild,
  type OrphanReaperDeps,
  type PowerChildHandle,
  type PowerChildSpawner,
  type PowerCommandRunner,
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

export const CAFFEINATE_PATH = '/usr/bin/caffeinate';
export const LOG_PATH = '/usr/bin/log';
export const PMSET_PATH = '/usr/bin/pmset';
export const PS_PATH = '/bin/ps';

const DEFAULT_START_PROBE_MS = 300;
const SLEEP_WATCH_OWNER_PID = /GoodvibesSleepWatchOwner(\d+)/;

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
export function darwinSleepWatchArgs(ownerPid: number): string[] {
  const predicate = 'process == "kernel"'
    + ' AND (eventMessage BEGINSWITH "System " OR eventMessage BEGINSWITH "PMRD: System ")'
    + ` AND NOT (eventMessage == "GoodvibesSleepWatchOwner${ownerPid}")`;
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

async function listDarwinProcesses(
  runCommand: PowerCommandRunner,
  env?: Readonly<Record<string, string | undefined>>,
  cwd?: string,
): Promise<ReadonlyArray<{ pid: number; args: string }>> {
  try {
    const res = await runCommand([PS_PATH, '-axww', '-o', 'pid=,args='], {
      timeoutMs: 5_000,
      maxOutputBytes: 512 * 1024,
      env,
      cwd,
    });
    if (res.exitCode !== 0) return [];
    const rows: Array<{ pid: number; args: string }> = [];
    for (const line of res.stdout.split('\n')) {
      const match = /^\s*(\d+)\s+(.+)$/.exec(line);
      if (match) rows.push({ pid: Number(match[1]), args: match[2]! });
    }
    return rows;
  } catch {
    return [];
  }
}

/**
 * Reap orphaned macOS `log stream` watchers whose stamped owner PID is dead.
 * (`caffeinate -w <pid>` exits automatically on owner death.)
 */
export async function reapOrphanedDarwinSleepWatchers(
  deps: OrphanReaperDeps = {},
  runCommand: PowerCommandRunner = defaultPowerCommandRunner,
  options?: {
    readonly env?: Readonly<Record<string, string | undefined>> | undefined;
    readonly cwd?: string | undefined;
  },
): Promise<number> {
  const listProcesses = deps.listProcesses ?? (() => listDarwinProcesses(runCommand, options?.env, options?.cwd));
  const isAlive = deps.isAlive ?? pidIsAlive;
  const kill = deps.kill ?? ((pid: number) => { process.kill(pid, 'SIGTERM'); });
  const selfPid = deps.selfPid ?? process.pid;

  let rows: ReadonlyArray<{ pid: number; args: string }>;
  try {
    rows = await listProcesses();
  } catch {
    return 0;
  }

  let reaped = 0;
  for (const row of rows) {
    if (row.pid === selfPid || row.pid <= 1) continue;
    if (!row.args.includes('log') || !row.args.includes('stream')) continue;
    const match = SLEEP_WATCH_OWNER_PID.exec(row.args);
    if (!match) continue;
    const ownerPid = Number(match[1]);
    if (ownerPid === selfPid || isAlive(ownerPid)) continue;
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
    (timer as unknown as { unref?: () => void }).unref?.();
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
      return reapOrphanedDarwinSleepWatchers(options.reaper, runCommand, {
        env: options.env,
        cwd: options.cwd,
      });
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
          untrack();
          for (const cb of lostCallbacks.splice(0)) {
            try { cb(); } catch { /* isolate */ }
          }
        },
        () => {
          if (released || lost) return;
          lost = true;
          untrack();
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
          untrack();
          releasePromise = stopPowerChildGracefully(child).catch(() => undefined);
          return releasePromise;
        },
        releaseNow: () => {
          if (released) return;
          released = true;
          lostCallbacks.length = 0;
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

    onPrepareForSleep(callback, onWatcherOff): () => void {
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

      return watchSleepEdge({
        label: 'log stream',
        onWatcherOff,
        maxRestarts: options.maxMonitorRestarts,
        restartBackoffMs: options.monitorRestartBackoffMs,
        timers: options.timers,
        spawnWatcher: () => spawnMonitor(
          resolvedLog,
          darwinSleepWatchArgs(process.pid),
          {
            env: options.env,
            cwd: options.cwd,
            stdout: 'pipe',
            stderr: 'ignore',
          },
        ),
        createLineHandler: () => (line: string) => {
          const sleeping = darwinSleepEdgeFromLogLine(line);
          if (sleeping === null) return;
          callback(sleeping, 'log-stream');
        },
      });
    },
  };
}
