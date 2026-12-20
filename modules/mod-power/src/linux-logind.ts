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
import { basename, join } from 'node:path';
import {
  closePowerChildStdin,
  defaultPowerChildSpawner,
  defaultPowerCommandRunner,
  defaultWhich,
  isOwnerDeadOrRecycled,
  pidIsOwnedAndAlive,
  sanitizeInhibitText,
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
  PowerInhibitMode,
  PowerPlatformSeam,
  PowerSourceKind,
  PowerTimerApi,
} from './types.ts';
import { unrefTimer } from '@goodvibes/contracts';

/** Default grace window for an inhibitor child to prove it was not refused by polkit/logind. */
const DEFAULT_START_PROBE_MS = 300;

const OWNER_PID_STAMP = /\[owner-pid (\d+)\]/;
const SLEEP_WATCH_OWNER_PID = /GoodvibesSleepWatchOwner(\d+)(?:['"\s;,)]|$)/;
const LOGIN1_SIGNAL_MATCH =
  "type='signal',sender='org.freedesktop.login1',path='/org/freedesktop/login1',interface='org.freedesktop.login1.Manager',member='PrepareForSleep'";

export type LinuxMonitorTool = 'dbus-monitor' | 'gdbus' | 'busctl';

export interface LinuxPowerCapabilities {
  readonly systemdInhibitPath: string | null;
  readonly dbusMonitorPath: string | null;
  readonly gdbusPath: string | null;
  readonly busctlPath: string | null;
  readonly monitorTool: LinuxMonitorTool | null;
  readonly monitorPath: string | null;
}

function resolveEffectiveUid(explicitUid?: number | undefined): number | undefined {
  if (explicitUid !== undefined && Number.isInteger(explicitUid) && explicitUid >= 0) {
    return explicitUid;
  }
  if (typeof process.geteuid === 'function') return process.geteuid();
  if (typeof process.getuid === 'function') return process.getuid();
  return undefined;
}

/**
 * Probe available Linux D-Bus / logind helper binaries via `whichFn`.
 * Note: `busctl --system monitor` invokes `org.freedesktop.DBus.Monitoring.BecomeMonitor`,
 * which is restricted to root (`uid === 0`) under standard Linux D-Bus policy, so `busctl`
 * is only auto-selected when running as root.
 */
export function detectLinuxPowerCapabilities(
  whichFn: WhichFn = defaultWhich,
  options?: { readonly uid?: number | undefined },
): LinuxPowerCapabilities {
  const systemdInhibitPath = whichFn('systemd-inhibit');
  const dbusMonitorPath = whichFn('dbus-monitor');
  const gdbusPath = whichFn('gdbus');
  const busctlPath = whichFn('busctl');
  const effectiveUid = resolveEffectiveUid(options?.uid);

  let monitorTool: LinuxMonitorTool | null = null;
  let monitorPath: string | null = null;
  if (dbusMonitorPath) {
    monitorTool = 'dbus-monitor';
    monitorPath = dbusMonitorPath;
  } else if (gdbusPath) {
    monitorTool = 'gdbus';
    monitorPath = gdbusPath;
  } else if (busctlPath && effectiveUid === 0) {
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

/**
 * Legacy helper returning a login1-pinned inert match rule encoding an owning PID.
 * `linuxSleepMonitorArgs` no longer subscribes to this rule (owner identity is passed
 * via `GOODVIBES_POWER_OWNER_PID` / `GOODVIBES_POWER_OWNER_START` in child env), and
 * pinning `sender='org.freedesktop.login1'` ensures unprivileged local users cannot
 * emit matching signals even if this helper is invoked directly.
 */
export function linuxSleepWatchOwnerMatchRule(ownerPid: number): string {
  return `type='signal',sender='org.freedesktop.login1',path='/org/freedesktop/login1',interface='org.goodvibes.SleepWatch',member='GoodvibesSleepWatchOwner${ownerPid}'`;
}

/**
 * Build exact `systemd-inhibit` argv for one inhibitor class.
 * Runs `cat` with piped stdin (rather than `sleep infinity` with ignored stdin) so that
 * if the parent daemon is terminated by `SIGKILL`/OOM, the kernel immediately closes the
 * pipe write-end, `cat` observes EOF and exits, and `systemd-inhibit` releases the
 * logind inhibitor lock immediately.
 */
export function linuxInhibitChildArgs(
  cls: PowerInhibitClass,
  who: string,
  why: string,
  mode: PowerInhibitMode = 'block',
  options?: { readonly noAskPassword?: boolean | undefined },
): string[] {
  const safeWhy = sanitizeInhibitText(why, 'GoodVibes active work', 120);
  const args = [
    `--what=${cls}`,
    `--who=${who}`,
    `--why=${safeWhy}`,
    `--mode=${mode}`,
  ];
  if (options?.noAskPassword !== false) {
    args.push('--no-ask-password');
  }
  args.push('cat');
  return args;
}

/**
 * Build exact monitor argv for `dbus-monitor`, `gdbus`, or `busctl`.
 * Subscribes exclusively to `org.freedesktop.login1` `PrepareForSleep` signals so
 * unprivileged local users cannot inject spoofed signals into the monitor stream.
 */
export function linuxSleepMonitorArgs(tool: LinuxMonitorTool, _ownerPid: number): string[] {
  switch (tool) {
    case 'dbus-monitor':
      return [
        '--system',
        LOGIN1_SIGNAL_MATCH,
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
        `--match=${LOGIN1_SIGNAL_MATCH}`,
      ];
  }
}

/**
 * Strict fail-closed stateful line parser handling `PrepareForSleep(true|false)` output
 * from all three Linux D-Bus monitor tools (`dbus-monitor`, `gdbus monitor`, `busctl monitor`).
 * Requires exact `/org/freedesktop/login1` object path (when present in headers, always
 * required for `gdbus`) and exact `org.freedesktop.login1.Manager` interface, and rejects
 * indented/quoted string body lines so embedded newlines cannot spoof sleep transitions.
 */
export function createLinuxPrepareForSleepParser(
  onEdge: (sleeping: boolean) => void,
): (line: string) => void {
  let sawSignalHeader = false;
  let inBusctlNonSignal = false;
  return (line: string): void => {
    const trimmed = line.trim();
    if (!trimmed) return;

    // 1. Single-line `gdbus monitor` format (must start at column 0 with exact path & interface):
    //    /org/freedesktop/login1: org.freedesktop.login1.Manager.PrepareForSleep (true,)
    const gdbusMatch =
      /^\/org\/freedesktop\/login1:\s+org\.freedesktop\.login1\.Manager\.PrepareForSleep\s*\(\s*(true|false)\s*,?\s*\)$/.exec(line);
    if (gdbusMatch) {
      sawSignalHeader = false;
      inBusctlNonSignal = false;
      onEdge(gdbusMatch[1]!.toLowerCase() === 'true');
      return;
    }

    // 2a. `busctl monitor` message start marker (`‣ Type=signal ...`)
    if (trimmed.startsWith('‣ Type=')) {
      sawSignalHeader = false;
      inBusctlNonSignal = !/^‣\s+Type=signal\b/.test(trimmed);
      return;
    }

    // 2b. `dbus-monitor` header line (must begin at column 0 with `signal ` and require exact interface + member)
    if (/^signal\s+/.test(line)) {
      inBusctlNonSignal = false;
      const hasIface = /\binterface=org\.freedesktop\.login1\.Manager(?:;|\s|$)/.test(line);
      const hasMember = /\bmember=PrepareForSleep(?:\s|$)/.test(line);
      const pathMatch = /\bpath=([^\s;]+)/.exec(line);
      const pathOk = !pathMatch || pathMatch[1] === '/org/freedesktop/login1';
      sawSignalHeader = hasIface && hasMember && pathOk;
      return;
    }

    // Reset state on any other column-0 `dbus-monitor` message header
    if (/^(?:method call|method return|error)\s+/i.test(line)) {
      sawSignalHeader = false;
      inBusctlNonSignal = false;
      return;
    }

    // 2c. `busctl monitor` metadata line (`  [Sender=...] [Path=/org/freedesktop/login1] Interface=org.freedesktop.login1.Manager  Member=PrepareForSleep`)
    if (/^\s+(?:Sender=\S+\s+)?(?:Path=(\S+)\s+)?Interface=org\.freedesktop\.login1\.Manager\s+Member=PrepareForSleep(?:\s|$)/.test(line)) {
      const pathMatch = /\bPath=(\S+)/.exec(line);
      const pathOk = !pathMatch || pathMatch[1] === '/org/freedesktop/login1';
      sawSignalHeader = !inBusctlNonSignal && pathOk;
      return;
    }

    if (!sawSignalHeader) return;

    // 3. Indented boolean payload line from `dbus-monitor` (`   boolean true`) or `busctl monitor` (`          BOOLEAN true;` / `  b true`)
    const boolMatch = /^\s+(?:boolean\s+(true|false)|BOOLEAN\s+(true|false);|b\s+(true|false))\s*$/.exec(line);
    if (boolMatch) {
      sawSignalHeader = false;
      const rawBool = boolMatch[1] ?? boolMatch[2] ?? boolMatch[3]!;
      onEdge(rawBool.toLowerCase() === 'true');
      return;
    }

    if (trimmed === '};') {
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

function readProcOwnerEnv(pidEntry: string): {
  readonly ownerPidEnv?: number | undefined;
  readonly ownerStartTime?: string | undefined;
} {
  let ownerPidEnv: number | undefined;
  let ownerStartTime: string | undefined;
  try {
    const raw = readFileSync(`/proc/${pidEntry}/environ`, 'utf8');
    for (const pair of raw.split('\0')) {
      if (pair.startsWith('GOODVIBES_POWER_OWNER_PID=')) {
        const num = Number(pair.slice('GOODVIBES_POWER_OWNER_PID='.length).trim());
        if (Number.isInteger(num) && num > 1) ownerPidEnv = num;
      } else if (pair.startsWith('GOODVIBES_POWER_OWNER_START=')) {
        const val = pair.slice('GOODVIBES_POWER_OWNER_START='.length).trim();
        if (/^\d+$/.test(val)) ownerStartTime = val;
      }
    }
  } catch {
    // Unreadable or exited process
  }
  return {
    ...(ownerPidEnv !== undefined ? { ownerPidEnv } : {}),
    ...(ownerStartTime !== undefined ? { ownerStartTime } : {}),
  };
}

/** Read field 22 (`starttime`, monotonic clock ticks since boot) from `/proc/<pid>/stat`. */
export function readLinuxProcessStartTime(pid: number): string | null {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const closeParen = stat.lastIndexOf(')');
    if (closeParen === -1) return null;
    const fields = stat.slice(closeParen + 1).trim().split(/\s+/);
    // After ')': fields[0] = state (field 3), ..., fields[19] = starttime (field 22)
    const starttime = fields[19];
    return starttime !== undefined && /^\d+$/.test(starttime) ? starttime : null;
  } catch {
    return null;
  }
}

const LINUX_POWER_CHILD_EXECS: ReadonlySet<string> = new Set([
  'systemd-inhibit',
  'dbus-monitor',
  'gdbus',
  'busctl',
]);

function defaultListLinuxProcesses(): ReadonlyArray<ProcessListEntry> {
  if (!existsSync('/proc')) return [];
  const rows: ProcessListEntry[] = [];
  let entries: string[];
  try {
    entries = readdirSync('/proc');
  } catch {
    return [];
  }
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const raw = readFileSync(`/proc/${entry}/cmdline`, 'utf8').replace(/\0+$/, '');
      if (!raw) continue;
      const argv = raw.split('\0').filter((part) => part.length > 0);
      if (argv.length === 0) continue;
      const args = argv.join(' ');
      const execName = basename(argv[0] ?? '');
      const pid = Number(entry);
      const isPowerChild = LINUX_POWER_CHILD_EXECS.has(execName);
      const envMeta = isPowerChild ? readProcOwnerEnv(entry) : {};
      const startTime = isPowerChild ? (readLinuxProcessStartTime(pid) ?? undefined) : undefined;
      rows.push({
        pid,
        args,
        argv,
        ...(envMeta.ownerPidEnv !== undefined ? { ownerPidEnv: envMeta.ownerPidEnv } : {}),
        ...(envMeta.ownerStartTime !== undefined ? { ownerStartTime: envMeta.ownerStartTime } : {}),
        ...(startTime !== undefined ? { startTime } : {}),
      });
    } catch {
      // Process exited between readdir and read
    }
  }
  return rows;
}

function extractArgv0Basename(row: ProcessListEntry): string {
  if (row.argv && row.argv.length > 0) {
    return basename(row.argv[0] ?? '');
  }
  const firstToken = row.args.trim().split(/\s+/)[0] ?? '';
  return basename(firstToken);
}

function stampedLinuxOwnerPid(row: ProcessListEntry, whoPrefix: string): number | null {
  const execName = extractArgv0Basename(row);
  const args = row.args;
  if (execName === 'systemd-inhibit') {
    const hasMatchingWho = row.argv
      ? row.argv.some((a) => a.startsWith(`--who=${whoPrefix} `) || a.startsWith(`--who=${whoPrefix} [`))
      : (args.includes(`--who=${whoPrefix} `) || args.includes(`--who=${whoPrefix} [`));
    if (hasMatchingWho) {
      if (row.ownerPidEnv !== undefined) return row.ownerPidEnv;
      const match = OWNER_PID_STAMP.exec(args);
      if (match) return Number(match[1]);
    }
    return null;
  }
  if (execName === 'dbus-monitor' || execName === 'busctl') {
    const hasSystem = row.argv ? row.argv.includes('--system') : /(?:^|\s)--system(?:\s|$)/.test(args);
    if (hasSystem && args.includes('PrepareForSleep')) {
      if (row.ownerPidEnv !== undefined) return row.ownerPidEnv;
      const match = SLEEP_WATCH_OWNER_PID.exec(args);
      if (match) return Number(match[1]);
    }
    return null;
  }
  if (execName === 'gdbus') {
    const tokens = row.argv ?? args.trim().split(/\s+/);
    const isLogin1Monitor =
      tokens[1] === 'monitor'
      && tokens.includes('--system')
      && tokens.includes('org.freedesktop.login1')
      && tokens.includes('/org/freedesktop/login1');
    if (isLogin1Monitor) {
      if (row.ownerPidEnv !== undefined) return row.ownerPidEnv;
      const match = SLEEP_WATCH_OWNER_PID.exec(args);
      if (match) return Number(match[1]);
    }
    return null;
  }
  return null;
}

function readLinuxProcessGroupId(pid: number): number | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const closeParen = stat.lastIndexOf(')');
    if (closeParen === -1) return null;
    const fields = stat.slice(closeParen + 1).trim().split(/\s+/);
    // After ')': fields[0] = state, fields[1] = ppid, fields[2] = pgrp
    const pgrp = Number(fields[2]);
    return Number.isInteger(pgrp) && pgrp > 1 ? pgrp : null;
  } catch {
    return null;
  }
}

function defaultKillLinuxOrphan(pid: number): void {
  // Inhibitors spawned via `setsid` (`systemd-inhibit ... cat` or legacy `sleep infinity`)
  // are process-group leaders (pgid === pid). Signal the entire process group so
  // child commands are terminated alongside `systemd-inhibit` rather than reparenting to PID 1.
  const pgid = readLinuxProcessGroupId(pid);
  if (pgid === pid) {
    try {
      process.kill(-pid, 'SIGTERM');
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'ESRCH') {
        throw err;
      }
    }
  }
  process.kill(pid, 'SIGTERM');
}

/**
 * Kill stamped GoodVibes-owned `systemd-inhibit`, `dbus-monitor`, `busctl`, and `gdbus`
 * children whose owning PID is dead or recycled (different UID or mismatched/newer
 * `/proc/<pid>/stat` starttime). Matches strictly on `argv[0]` executable basename
 * so unrelated same-user processes are never signaled.
 */
export async function reapOrphanedLinuxPowerChildren(
  whoPrefix = 'GoodVibes',
  deps: OrphanReaperDeps = {},
): Promise<number> {
  const listProcesses = deps.listProcesses ?? defaultListLinuxProcesses;
  const isAlive = deps.isAlive ?? pidIsOwnedAndAlive;
  const kill = deps.kill ?? defaultKillLinuxOrphan;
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
  const getStartTime = deps.getProcessStartTime ?? (
    deps.listProcesses
      ? ((pid: number) => startTimeByPid.get(pid) ?? null)
      : ((pid: number) => startTimeByPid.get(pid) ?? readLinuxProcessStartTime(pid))
  );

  let reaped = 0;
  for (const row of rows) {
    if (row.pid === selfPid || row.pid <= 1) continue;
    const ownerPid = stampedLinuxOwnerPid(row, whoPrefix);
    if (ownerPid === null) continue;
    const ownerAlive = ownerPid === selfPid || isAlive(ownerPid);
    const liveOwnerStartTime = ownerAlive ? getStartTime(ownerPid) : null;
    if (ownerPid === selfPid) {
      const hasStartEvidence =
        liveOwnerStartTime !== null
        && (row.ownerStartTime !== undefined || row.startTime !== undefined);
      if (!hasStartEvidence) continue;
    }
    if (!isOwnerDeadOrRecycled({
      ownerPid,
      isAlive: (pid) => pid === selfPid || isAlive(pid),
      ownerStartTime: row.ownerStartTime,
      childStartTime: row.startTime,
      liveOwnerStartTime,
    })) {
      continue;
    }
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
        closePowerChildStdin(child);
        settle(null);
      },
      () => {
        exitedEarly = true;
        closePowerChildStdin(child);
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
  readonly uid?: number | undefined;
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

  let probedBinPath: string | null = null;
  let supportsNoAskPassword: boolean | null = null;

  const probeSystemdInhibit = async (binPath: string): Promise<{ readonly available: boolean; readonly noAskPassword: boolean }> => {
    try {
      const withFlag = await runCommand(
        [binPath, '--list', '--no-legend', '--no-ask-password'],
        { timeoutMs: 5_000, env: options.env, cwd: options.cwd },
      );
      if (withFlag.exitCode === 0 && !withFlag.timedOut) {
        probedBinPath = binPath;
        supportsNoAskPassword = true;
        return { available: true, noAskPassword: true };
      }
      if (!withFlag.timedOut) {
        const withoutFlag = await runCommand(
          [binPath, '--list', '--no-legend'],
          { timeoutMs: 5_000, env: options.env, cwd: options.cwd },
        );
        if (withoutFlag.exitCode === 0 && !withoutFlag.timedOut) {
          probedBinPath = binPath;
          supportsNoAskPassword = false;
          return { available: true, noAskPassword: false };
        }
      }
      return { available: false, noAskPassword: supportsNoAskPassword ?? true };
    } catch {
      return { available: false, noAskPassword: supportsNoAskPassword ?? true };
    }
  };

  return {
    platform: 'linux-logind',

    async isAvailable(): Promise<boolean> {
      const caps = detectLinuxPowerCapabilities(whichFn);
      if (!caps.systemdInhibitPath) return false;
      const probed = await probeSystemdInhibit(caps.systemdInhibitPath);
      return probed.available;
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

      let useNoAskPassword = probedBinPath === binPath && supportsNoAskPassword !== null
        ? supportsNoAskPassword
        : true;
      let probedInThisCall = probedBinPath === binPath && supportsNoAskPassword !== null;

      const mode: PowerInhibitMode = input.mode ?? 'block';
      const children: Array<{
        readonly cls: PowerInhibitClass;
        readonly child: PowerChildHandle;
        readonly untrack: () => void;
        exited: boolean;
      }> = [];
      const granted: PowerInhibitClass[] = [];
      const denied: PowerInhibitClass[] = [];

      const rawLabel = sanitizeInhibitText(input.who, whoPrefix, 48);
      const effectiveLabel =
        rawLabel === whoPrefix || rawLabel.startsWith(`${whoPrefix} `)
          ? rawLabel
          : whoPrefix;
      const stampedWho = stampLinuxWho(effectiveLabel, process.pid);
      const ownerStart = readLinuxProcessStartTime(process.pid);
      const childEnv: Record<string, string | undefined> = {
        ...(options.env ?? process.env),
        GOODVIBES_POWER_OWNER_PID: String(process.pid),
        ...(ownerStart !== null ? { GOODVIBES_POWER_OWNER_START: ownerStart } : {}),
      };
      const uniqueClasses = [...new Set(input.classes)];

      const spawnClass = (cls: PowerInhibitClass, noAskPassword: boolean): Promise<ProbedInhibitorChild | null> => {
        const args = linuxInhibitChildArgs(cls, stampedWho, input.why, mode, { noAskPassword });
        return probeSpawnedInhibitor(
          () => spawnInhibitor(binPath, args, {
            env: childEnv,
            cwd: options.cwd,
            stdin: 'pipe',
            stdout: 'ignore',
            stderr: 'ignore',
          }),
          probeMs,
          options.timers,
        );
      };

      for (const cls of uniqueClasses) {
        let probed = await spawnClass(cls, useNoAskPassword);
        if (!probed && useNoAskPassword && !probedInThisCall) {
          probedInThisCall = true;
          const capability = await probeSystemdInhibit(binPath);
          if (capability.available && !capability.noAskPassword) {
            useNoAskPassword = false;
            probed = await spawnClass(cls, false);
          }
        }
        if (probed) {
          children.push({ cls, child: probed.child, untrack: probed.untrack, exited: false });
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
          if (item.exited) {
            closePowerChildStdin(item.child);
            untrackInhibitorChild(item.child);
          } else {
            item.untrack();
          }
        }
      };

      const stopAllGracefully = async (): Promise<void> => {
        await Promise.all(
          children.map(async (item) => {
            try {
              if (!item.exited) {
                await stopPowerChildGracefully(item.child).catch(() => undefined);
              }
            } finally {
              closePowerChildStdin(item.child);
              untrackInhibitorChild(item.child);
            }
          }),
        );
      };

      const markLost = (): void => {
        if (released || lost) return;
        lost = true;
        releasePromise ??= stopAllGracefully().catch(() => undefined);
        for (const cb of lostCallbacks.splice(0)) {
          try { cb(); } catch { /* isolate */ }
        }
      };

      for (const item of children) {
        const onItemExited = (): void => {
          item.exited = true;
          closePowerChildStdin(item.child);
          untrackInhibitorChild(item.child);
          markLost();
        };
        void item.child.exited.then(onItemExited, onItemExited);
      }

      return {
        backend: 'systemd-inhibit',
        grantedClasses: granted,
        deniedClasses: denied,
        release: () => {
          if (releasePromise) {
            released = true;
            lostCallbacks.length = 0;
            return releasePromise;
          }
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

    onPrepareForSleep(callback, onWatcherOff): () => void | Promise<void> {
      const caps = detectLinuxPowerCapabilities(whichFn, { uid: options.uid });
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
          const reason = caps.busctlPath
            ? 'Only busctl is installed, which requires root privileges (D-Bus BecomeMonitor) on standard Linux systems; install dbus-monitor or gdbus for before-sleep notifications. Falling back to clock-jump wake detection.'
            : 'No Linux D-Bus monitor tool (dbus-monitor or gdbus) found; falling back to clock-jump wake detection.';
          onWatcherOff?.(reason);
        } catch {
          // isolate
        }
        return () => undefined;
      }

      const resolvedTool = tool;
      const resolvedBin = binPath;
      const ownerStart = readLinuxProcessStartTime(process.pid);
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
            env: {
              ...(options.env ?? process.env),
              GOODVIBES_POWER_OWNER_PID: String(process.pid),
              ...(ownerStart !== null ? { GOODVIBES_POWER_OWNER_START: ownerStart } : {}),
            },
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
