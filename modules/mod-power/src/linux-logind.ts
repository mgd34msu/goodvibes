/**
 * Linux `org.freedesktop.login1.Manager` (logind) power seam.
 *
 * - Inhibitors: spawns `systemd-inhibit` (unprivileged logind D-Bus client)
 *   strictly through `@goodvibes/sandbox`'s `spawnContainedProcess` +
 *   `buildPowerChildEnv` (preserving ONLY non-secret D-Bus/locale vars, NEVER
 *   leaking daemon secrets) and tears down via `stopPowerChildGracefully`.
 * - Per-class probing (`idle`, `sleep`, `handle-lid-switch`) so partial polkit
 *   grants (e.g. `idle`+`sleep` granted while `handle-lid-switch` denied) are
 *   reported honestly.
 * - Sleep-edge watching: supports `dbus-monitor`, `gdbus monitor`, and
 *   `busctl monitor` on `org.freedesktop.login1.Manager.PrepareForSleep`.
 * - Battery/AC detection: safely inspects `/sys/class/power_supply/*`.
 * - Orphan reaper: cleans up stamped inhibitor/watcher children from crashed
 *   prior owners without touching live owners or unrelated processes.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  defaultPowerChildSpawner,
  defaultPowerCommandRunner,
  defaultWhich,
  pidIsAlive,
  sanitizeInhibitText,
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
  PowerInhibitMode,
  PowerPlatformSeam,
  PowerSourceKind,
  PowerTimerApi,
} from './types.ts';

/** Default grace window for an inhibitor child to prove it was not refused by polkit/logind. */
const DEFAULT_START_PROBE_MS = 300;

const OWNER_PID_STAMP = /\[owner-pid (\d+)\]/;
const SLEEP_WATCH_OWNER_PID = /GoodvibesSleepWatchOwner(\d+)/;

export type LinuxMonitorTool = 'dbus-monitor' | 'gdbus' | 'busctl';

export interface LinuxPowerCapabilities {
  readonly systemdInhibitPath: string | null;
  readonly dbusMonitorPath: string | null;
  readonly gdbusPath: string | null;
  readonly busctlPath: string | null;
  readonly monitorTool: LinuxMonitorTool | null;
  readonly monitorPath: string | null;
}

/** Probe available Linux D-Bus / logind helper binaries via `whichFn`. */
export function detectLinuxPowerCapabilities(whichFn: WhichFn = defaultWhich): LinuxPowerCapabilities {
  const systemdInhibitPath = whichFn('systemd-inhibit');
  const dbusMonitorPath = whichFn('dbus-monitor');
  const gdbusPath = whichFn('gdbus');
  const busctlPath = whichFn('busctl');

  let monitorTool: LinuxMonitorTool | null = null;
  let monitorPath: string | null = null;
  if (dbusMonitorPath) {
    monitorTool = 'dbus-monitor';
    monitorPath = dbusMonitorPath;
  } else if (gdbusPath) {
    monitorTool = 'gdbus';
    monitorPath = gdbusPath;
  } else if (busctlPath) {
    monitorTool = 'busctl';
    monitorPath = busctlPath;
  }

  return {
    systemdInhibitPath,
    dbusMonitorPath,
    gdbusPath,
    busctlPath,
    monitorTool,
    monitorPath,
  };
}

/** Build stamped `--who` metadata so crashed inhibitor children can be safely reaped. */
export function stampLinuxWho(who: string, ownerPid: number): string {
  const cleanWho = sanitizeInhibitText(who, 'GoodVibes', 64);
  return `${cleanWho} [owner-pid ${ownerPid}]`;
}

/** Inert dbus-monitor match rule encoding our owning PID for orphan detection. */
export function linuxSleepWatchOwnerMatchRule(ownerPid: number): string {
  return `type='signal',interface='org.goodvibes.SleepWatch',member='GoodvibesSleepWatchOwner${ownerPid}'`;
}

/** Build exact `systemd-inhibit` argv for one inhibitor class. */
export function linuxInhibitChildArgs(
  cls: PowerInhibitClass,
  who: string,
  why: string,
  mode: PowerInhibitMode = 'block',
): string[] {
  const safeWhy = sanitizeInhibitText(why, 'GoodVibes active work', 120);
  return [
    `--what=${cls}`,
    `--who=${who}`,
    `--why=${safeWhy}`,
    `--mode=${mode}`,
    '--no-ask-password',
    'sleep',
    'infinity',
  ];
}

/** Build exact monitor argv for `dbus-monitor`, `gdbus`, or `busctl`. */
export function linuxSleepMonitorArgs(tool: LinuxMonitorTool, ownerPid: number): string[] {
  switch (tool) {
    case 'dbus-monitor':
      return [
        '--system',
        "type='signal',interface='org.freedesktop.login1.Manager',member='PrepareForSleep'",
        linuxSleepWatchOwnerMatchRule(ownerPid),
      ];
    case 'gdbus':
      return [
        'monitor',
        '--system',
        '--dest',
        'org.freedesktop.login1',
        '--object-path',
        '/org/freedesktop/login1',
      ];
    case 'busctl':
      return [
        '--system',
        'monitor',
        "--match=type='signal',interface='org.freedesktop.login1.Manager',member='PrepareForSleep'",
        `--match=${linuxSleepWatchOwnerMatchRule(ownerPid)}`,
      ];
  }
}

/**
 * Stateful line parser handling `PrepareForSleep(true|false)` output from all
 * three Linux D-Bus monitor tools (`dbus-monitor`, `gdbus monitor`, `busctl monitor`).
 */
export function createLinuxPrepareForSleepParser(
  onEdge: (sleeping: boolean) => void,
): (line: string) => void {
  let sawSignalHeader = false;
  return (line: string): void => {
    const trimmed = line.trim();
    if (!trimmed) return;

    // 1. Single-line `gdbus monitor` format:
    //    /org/freedesktop/login1: org.freedesktop.login1.Manager.PrepareForSleep (true,)
    const gdbusMatch = /PrepareForSleep\s*\(\s*(true|false)\s*,?\s*\)/i.exec(trimmed);
    if (gdbusMatch) {
      sawSignalHeader = false;
      onEdge(gdbusMatch[1]!.toLowerCase() === 'true');
      return;
    }

    // 2. Header line from `dbus-monitor` (`member=PrepareForSleep`) or `busctl monitor` (`Member=PrepareForSleep`)
    if (/\bmember=PrepareForSleep\b/i.test(trimmed)) {
      sawSignalHeader = true;
      return;
    }

    if (!sawSignalHeader) return;

    // 3. Payload line from `dbus-monitor` (`boolean true`) or `busctl monitor` (`BOOLEAN true;` / `b true`)
    const boolMatch = /\b(?:boolean|b)\s+(true|false)\b/i.exec(trimmed);
    if (boolMatch) {
      sawSignalHeader = false;
      onEdge(boolMatch[1]!.toLowerCase() === 'true');
      return;
    }

    // Reset header state if a different D-Bus signal/message header begins
    if (/^(?:signal|method call|method return|error)\b/i.test(trimmed) || trimmed.startsWith('‣ Type=')) {
      sawSignalHeader = false;
    }
  };
}

/** Read Linux AC / battery status safely from `/sys/class/power_supply/*`. */
export function readLinuxPowerSource(powerSupplyDir = '/sys/class/power_supply'): PowerSourceKind {
  if (!existsSync(powerSupplyDir)) return 'unknown';
  let entries: string[];
  try {
    entries = readdirSync(powerSupplyDir);
  } catch {
    return 'unknown';
  }
  let sawBattery = false;
  let sawUpsOnline = false;
  for (const entry of entries) {
    const entryDir = join(powerSupplyDir, entry);
    try {
      const scope = readFileSync(join(entryDir, 'scope'), 'utf8').trim().toLowerCase();
      if (scope === 'device') continue;
    } catch {
      // Optional sysfs attribute: absent scope defaults to System
    }
    let supplyType = '';
    try {
      supplyType = readFileSync(join(entryDir, 'type'), 'utf8').trim().toLowerCase();
    } catch {
      continue;
    }
    if (supplyType === 'mains' || supplyType === 'usb' || supplyType.startsWith('usb_')) {
      try {
        const online = readFileSync(join(entryDir, 'online'), 'utf8').trim();
        if (online === '1') return 'ac';
      } catch {
        // Ignore unreadable online file
      }
    } else if (supplyType === 'ups') {
      try {
        const online = readFileSync(join(entryDir, 'online'), 'utf8').trim();
        if (online === '1') sawUpsOnline = true;
      } catch {
        // Ignore unreadable online file
      }
    } else if (supplyType === 'battery') {
      sawBattery = true;
    }
  }
  if (sawUpsOnline) return 'ups';
  if (sawBattery) return 'battery';
  return 'unknown';
}

function defaultListLinuxProcesses(): ReadonlyArray<{ pid: number; args: string }> {
  if (!existsSync('/proc')) return [];
  const rows: Array<{ pid: number; args: string }> = [];
  let entries: string[];
  try {
    entries = readdirSync('/proc');
  } catch {
    return [];
  }
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const args = readFileSync(`/proc/${entry}/cmdline`, 'utf8')
        .replace(/\0+$/, '')
        .split('\0')
        .join(' ');
      if (args) rows.push({ pid: Number(entry), args });
    } catch {
      // Process exited between readdir and read
    }
  }
  return rows;
}

function stampedLinuxOwnerPid(args: string, whoPrefix: string): number | null {
  if (
    args.includes('systemd-inhibit')
    && (args.includes(`--who=${whoPrefix} `) || args.includes(`--who=${whoPrefix} [`))
  ) {
    const match = OWNER_PID_STAMP.exec(args);
    if (match) return Number(match[1]);
  }
  if ((args.includes('dbus-monitor') || args.includes('busctl')) && args.includes('PrepareForSleep')) {
    const match = SLEEP_WATCH_OWNER_PID.exec(args);
    if (match) return Number(match[1]);
  }
  return null;
}

/**
 * Kill stamped GoodVibes-owned `systemd-inhibit` and `dbus-monitor` children
 * whose owning PID is dead. Never touches live owners or unrelated processes.
 */
export async function reapOrphanedLinuxPowerChildren(
  whoPrefix = 'GoodVibes',
  deps: OrphanReaperDeps = {},
): Promise<number> {
  const listProcesses = deps.listProcesses ?? defaultListLinuxProcesses;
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
    const ownerPid = stampedLinuxOwnerPid(row.args, whoPrefix);
    if (ownerPid === null || ownerPid === selfPid || isAlive(ownerPid)) continue;
    try {
      kill(row.pid);
      reaped += 1;
    } catch {
      // Child already exited or cannot be signaled
    }
  }
  return reaped;
}

interface ProbedInhibitorChild {
  readonly child: PowerChildHandle;
  readonly untrack: () => void;
}

function probeSpawnedInhibitor(
  spawnFn: () => PowerChildHandle,
  probeMs: number,
  timers?: PowerTimerApi,
): Promise<ProbedInhibitorChild | null> {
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

    const settle = (value: ProbedInhibitorChild | null): void => {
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

export interface LinuxLogindSeamOptions {
  readonly who?: string | undefined;
  readonly whichFn?: WhichFn | undefined;
  readonly spawnInhibitor?: PowerChildSpawner | undefined;
  readonly spawnMonitor?: PowerChildSpawner | undefined;
  readonly runCommand?: PowerCommandRunner | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly cwd?: string | undefined;
  readonly powerSupplyDir?: string | undefined;
  readonly reaper?: OrphanReaperDeps | undefined;
  readonly startProbeMs?: number | undefined;
  readonly monitorTool?: LinuxMonitorTool | undefined;
  readonly maxMonitorRestarts?: number | undefined;
  readonly monitorRestartBackoffMs?: number | undefined;
  readonly timers?: PowerTimerApi | undefined;
}

export function createLinuxLogindSeam(options: LinuxLogindSeamOptions = {}): PowerPlatformSeam {
  const whoPrefix = sanitizeInhibitText(options.who ?? 'GoodVibes', 'GoodVibes', 48);
  const whichFn = options.whichFn ?? defaultWhich;
  const spawnInhibitor = options.spawnInhibitor ?? defaultPowerChildSpawner;
  const spawnMonitor = options.spawnMonitor ?? defaultPowerChildSpawner;
  const runCommand = options.runCommand ?? defaultPowerCommandRunner;
  const probeMs =
    options.startProbeMs !== undefined && Number.isFinite(options.startProbeMs) && options.startProbeMs >= 0
      ? Math.floor(options.startProbeMs)
      : DEFAULT_START_PROBE_MS;

  return {
    platform: 'linux-logind',

    async isAvailable(): Promise<boolean> {
      const caps = detectLinuxPowerCapabilities(whichFn);
      if (!caps.systemdInhibitPath) return false;
      try {
        const res = await runCommand(
          [caps.systemdInhibitPath, '--list', '--no-legend', '--no-ask-password'],
          { timeoutMs: 5_000, env: options.env, cwd: options.cwd },
        );
        return res.exitCode === 0 && !res.timedOut;
      } catch {
        return false;
      }
    },

    async reapOrphans(): Promise<number> {
      return reapOrphanedLinuxPowerChildren(whoPrefix, options.reaper);
    },

    async readPowerSource(): Promise<PowerSourceKind> {
      return readLinuxPowerSource(options.powerSupplyDir);
    },

    async inhibit(input): Promise<PowerInhibitHandle | null> {
      const caps = detectLinuxPowerCapabilities(whichFn);
      const binPath = caps.systemdInhibitPath;
      if (!binPath) return null;

      const mode: PowerInhibitMode = input.mode ?? 'block';
      const children: Array<{ readonly cls: PowerInhibitClass; readonly child: PowerChildHandle; readonly untrack: () => void }> = [];
      const granted: PowerInhibitClass[] = [];
      const denied: PowerInhibitClass[] = [];

      const rawLabel = sanitizeInhibitText(input.who, whoPrefix, 48);
      const effectiveLabel =
        rawLabel === whoPrefix || rawLabel.startsWith(`${whoPrefix} `)
          ? rawLabel
          : whoPrefix;
      const stampedWho = stampLinuxWho(effectiveLabel, process.pid);
      const uniqueClasses = [...new Set(input.classes)];

      for (const cls of uniqueClasses) {
        const args = linuxInhibitChildArgs(cls, stampedWho, input.why, mode);
        const probed = await probeSpawnedInhibitor(
          () => spawnInhibitor(binPath, args, {
            env: options.env,
            cwd: options.cwd,
            stdout: 'ignore',
            stderr: 'ignore',
          }),
          probeMs,
          options.timers,
        );
        if (probed) {
          children.push({ cls, child: probed.child, untrack: probed.untrack });
          granted.push(cls);
        } else {
          denied.push(cls);
        }
      }

      if (granted.length === 0) return null;

      let released = false;
      let releasePromise: Promise<void> | null = null;
      let lost = false;
      const lostCallbacks: Array<() => void> = [];

      const killAllSync = (): void => {
        for (const item of children) {
          item.untrack();
        }
      };

      const stopAllGracefully = async (): Promise<void> => {
        await Promise.all(
          children.map(async (item) => {
            item.untrack();
            await stopPowerChildGracefully(item.child).catch(() => undefined);
          }),
        );
      };

      const markLost = (): void => {
        if (released || lost) return;
        lost = true;
        void stopAllGracefully().catch(() => undefined);
        for (const cb of lostCallbacks.splice(0)) {
          try { cb(); } catch { /* isolate */ }
        }
      };

      for (const item of children) {
        void item.child.exited.then(markLost, markLost);
      }

      return {
        backend: 'systemd-inhibit',
        grantedClasses: granted,
        deniedClasses: denied,
        release: () => {
          if (releasePromise) return releasePromise;
          if (released) return Promise.resolve();
          released = true;
          lostCallbacks.length = 0;
          releasePromise = stopAllGracefully();
          return releasePromise;
        },
        releaseNow: () => {
          if (released) return;
          released = true;
          lostCallbacks.length = 0;
          killAllSync();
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
      const caps = detectLinuxPowerCapabilities(whichFn);
      let tool: LinuxMonitorTool | null = options.monitorTool ?? caps.monitorTool;
      let binPath: string | null = null;
      if (tool === 'dbus-monitor') binPath = caps.dbusMonitorPath;
      else if (tool === 'gdbus') binPath = caps.gdbusPath;
      else if (tool === 'busctl') binPath = caps.busctlPath;

      if (!tool || !binPath) {
        tool = caps.monitorTool;
        binPath = caps.monitorPath;
      }

      if (!tool || !binPath) {
        try {
          onWatcherOff?.(
            'No Linux D-Bus monitor tool (dbus-monitor, gdbus, or busctl) found; falling back to clock-jump wake detection.',
          );
        } catch {
          // isolate
        }
        return () => undefined;
      }

      const resolvedTool = tool;
      const resolvedBin = binPath;
      return watchSleepEdge({
        label: resolvedTool,
        onWatcherOff,
        maxRestarts: options.maxMonitorRestarts,
        restartBackoffMs: options.monitorRestartBackoffMs,
        timers: options.timers,
        spawnWatcher: () => spawnMonitor(
          resolvedBin,
          linuxSleepMonitorArgs(resolvedTool, process.pid),
          {
            env: options.env,
            cwd: options.cwd,
            stdout: 'pipe',
            stderr: 'ignore',
          },
        ),
        createLineHandler: () => createLinuxPrepareForSleepParser((sleeping) => {
          callback(sleeping, 'dbus');
        }),
      });
    },
  };
}
