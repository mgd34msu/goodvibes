import { readdirSync, readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { inSessionOnMac, numbersBelow, saysItHelps } from '@goodvibes/sandbox';

export interface LinuxProcStatInfo {
  readonly pgrp?: number | undefined;
  readonly sid?: number | undefined;
  /** The process group in front in its terminal: what Ctrl+C there goes to. */
  readonly inFront?: number | undefined;
  readonly startTime?: string | undefined;
}

export interface TrackedProcess {
  readonly pid: number;
  readonly startTime?: string | undefined;
}

/**
 * Collect descendant PIDs on Linux via `/proc/<pid>/task/*\/children` (bottom-up)
 * so child subtrees spawned inside pipe-fallback shells are terminated cleanly.
 */
function collectLinuxDescendantPids(rootPid: number): number[] {
  if (process.platform !== 'linux' || !Number.isInteger(rootPid) || rootPid <= 1) return [];
  const visited = new Set<number>([rootPid, process.pid]);
  const order: number[] = [];
  const walk = (pid: number): void => {
    let tids: string[];
    try {
      tids = readdirSync(`/proc/${pid}/task`);
    } catch {
      return;
    }
    for (const tid of tids) {
      let raw: string;
      try {
        raw = readFileSync(`/proc/${pid}/task/${tid}/children`, 'utf8');
      } catch {
        continue;
      }
      for (const token of raw.trim().split(/\s+/)) {
        if (!token) continue;
        const childPid = Number.parseInt(token, 10);
        if (!Number.isInteger(childPid) || childPid <= 1 || visited.has(childPid)) continue;
        visited.add(childPid);
        walk(childPid);
        order.push(childPid);
      }
    }
  };
  walk(rootPid);
  return order;
}

export function readLinuxProcStat(pid: number): LinuxProcStatInfo | undefined {
  if (process.platform !== 'linux' || !Number.isInteger(pid) || pid <= 1) return undefined;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const closeIdx = stat.lastIndexOf(')');
    if (closeIdx < 0) return undefined;
    const fields = stat.slice(closeIdx + 1).trim().split(/\s+/);
    // Field 3 (state) is fields[0]; field 5 (pgrp) is fields[2]; field 6 (session) is fields[3]; field 8 (tpgid) is fields[5]; field 22 (starttime) is fields[19].
    const pgrp = Number.parseInt(fields[2] ?? '', 10);
    const sid = Number.parseInt(fields[3] ?? '', 10);
    const inFront = Number.parseInt(fields[5] ?? '', 10);
    const startTime = fields[19] || undefined;
    return {
      ...(Number.isInteger(pgrp) && pgrp > 0 ? { pgrp } : {}),
      ...(Number.isInteger(sid) && sid > 0 ? { sid } : {}),
      ...(Number.isInteger(inFront) && inFront > 0 ? { inFront } : {}),
      ...(startTime !== undefined ? { startTime } : {}),
    };
  } catch {
    return undefined;
  }
}

/** Ctrl+C, Ctrl+\ and Ctrl+Z, each with its signal as a bit, as Linux has them in `/proc`. */
export const SIGNAL_KEYS: Readonly<Record<string, number>> = { '\u0003': 1 << 1, '\u001c': 1 << 2, '\u001a': 1 << 19 };
export const ALL_SIGNAL_KEYS = Object.values(SIGNAL_KEYS).reduce((all, one) => all | one, 0);

const isHelper = (pid: string): boolean => saysItHelps(readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0'));

/**
 * Which of these keys do no harm on Linux when `front` is in front in a terminal that was started with `root`: while it is still
 * becoming the shell, those that end it aren't among them.
 */
export function keysTaken(root: number, front: number, shell: string): number {
  try {
    const status = readFileSync(`/proc/${front}/status`, 'utf8');
    const about = (name: string): string => new RegExp(`^${name}:\\s*(\\S+)`, 'm').exec(status)?.[1] ?? '';
    // The shell has started something, so it is up.
    if (front !== root && !isHelper(about('PPid'))) return ALL_SIGNAL_KEYS;
    if (isHelper(String(front))) return 0;
    // Another program that was started in place of the shell.
    if (!['sh', basename(shell)].includes(about('Name'))) return ALL_SIGNAL_KEYS;
    const bits = (name: string): number => Number.parseInt(about(name).slice(-8), 16);
    return (bits('SigCgt') | bits('SigIgn')) & ALL_SIGNAL_KEYS;
  } catch {
    // It has just ended.
    return 0;
  }
}

function readLinuxProcStartTime(pid: number): string | undefined {
  return readLinuxProcStat(pid)?.startTime;
}

export function wrapPipeFallbackWithSetsid(
  spawnArgv: readonly string[],
  sandboxedWithBwrap: boolean,
): { readonly argv: readonly string[]; readonly isolatedSession: boolean } {
  if (sandboxedWithBwrap || process.platform === 'win32') {
    return { argv: spawnArgv, isolatedSession: false };
  }
  const setsidBin = Bun.which('setsid');
  if (setsidBin) {
    return {
      argv: process.platform === 'linux' ? [setsidBin, '-w', '--', ...spawnArgv] : [setsidBin, ...spawnArgv],
      isolatedSession: true,
    };
  }
  const perlBin = Bun.which('perl');
  if (perlBin) {
    return {
      argv: [perlBin, '-MPOSIX', '-e', 'POSIX::setsid(); exec { $ARGV[0] } @ARGV or exit 127', '--', ...spawnArgv],
      isolatedSession: true,
    };
  }
  if (process.platform === 'linux') {
    const python3Bin = Bun.which('python3');
    if (python3Bin) {
      return {
        argv: [python3Bin, '-c', 'import os,sys; os.setsid(); os.execvp(sys.argv[1], sys.argv[1:])', ...spawnArgv],
        isolatedSession: true,
      };
    }
  }
  return { argv: spawnArgv, isolatedSession: false };
}

/** All that runs below these processes on macOS, bottom-up. The system says it without `ps`, which everything else would wait for. */
function collectMacDescendants(...pids: readonly number[]): TrackedProcess[] {
  return numbersBelow(...pids.filter((pid) => pid > 1)).toReversed().filter((pid) => pid !== process.pid).map((pid) => ({ pid }));
}

/** All in the session of a terminal on macOS, where each job of its shell has a group of its own, and all below those. */
function collectMacSessionOrphans(sessionLeaderPid: number): TrackedProcess[] {
  const members = inSessionOnMac(sessionLeaderPid).filter((pid) => pid !== sessionLeaderPid);
  return [...collectMacDescendants(...members), ...members.map((pid) => ({ pid }))];
}

/**
 * Collect surviving processes on Linux belonging to a PTY session or process group
 * (`sid === sessionLeaderPid || pgrp === sessionLeaderPid`) whose starttime is >= `leaderStartTime`,
 * enabling safe orphan reaping on both native PTYs and `setsid`-wrapped pipe-fallback shells even
 * after the root shell exits.
 */
function collectLinuxSessionOrphans(sessionLeaderPid: number, leaderStartTime?: string): TrackedProcess[] {
  if (process.platform !== 'linux' || !Number.isInteger(sessionLeaderPid) || sessionLeaderPid <= 1) {
    return [];
  }
  let leaderStartBig: bigint | undefined;
  if (leaderStartTime && /^\d+$/.test(leaderStartTime)) {
    leaderStartBig = BigInt(leaderStartTime);
  }
  let entries: string[];
  try {
    entries = readdirSync('/proc');
  } catch {
    return [];
  }
  const out: TrackedProcess[] = [];
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number.parseInt(name, 10);
    if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid || pid === sessionLeaderPid) continue;
    const st = readLinuxProcStat(pid);
    if (!st || (st.sid !== sessionLeaderPid && st.pgrp !== sessionLeaderPid)) continue;
    if (leaderStartBig !== undefined && st.startTime && /^\d+$/.test(st.startTime)) {
      if (BigInt(st.startTime) < leaderStartBig) continue;
    }
    out.push(st.startTime !== undefined ? { pid, startTime: st.startTime } : { pid });
  }
  return out;
}

export function snapshotProcessSubtree(rootPid: number, expectedRootStartTime?: string): TrackedProcess[] {
  if (process.platform === 'linux') {
    if (expectedRootStartTime !== undefined && readLinuxProcStartTime(rootPid) !== expectedRootStartTime) {
      return [];
    }
    const pids = collectLinuxDescendantPids(rootPid);
    return pids.map((pid) => {
      const startTime = readLinuxProcStartTime(pid);
      return startTime !== undefined ? { pid, startTime } : { pid };
    });
  }
  return process.platform === 'darwin' ? collectMacDescendants(rootPid) : [];
}

export function collectSessionOrphans(sessionLeaderPid: number, leaderStartTime?: string): TrackedProcess[] {
  if (process.platform === 'linux') {
    return collectLinuxSessionOrphans(sessionLeaderPid, leaderStartTime);
  }
  return process.platform === 'darwin' ? collectMacSessionOrphans(sessionLeaderPid) : [];
}

export function isLinuxRootPidRecycled(rootPid: number | undefined, rootStartTime: string | undefined): boolean {
  if (process.platform !== 'linux' || typeof rootPid !== 'number' || rootPid <= 1 || rootStartTime === undefined) {
    return false;
  }
  const currentStart = readLinuxProcStartTime(rootPid);
  return currentStart !== undefined && currentStart !== rootStartTime;
}

export function isSameProcessAlive(procInfo: TrackedProcess): boolean {
  if (procInfo.pid <= 1 || procInfo.pid === process.pid) return false;
  if (process.platform === 'linux' && procInfo.startTime !== undefined) {
    const currentStart = readLinuxProcStartTime(procInfo.pid);
    if (currentStart !== procInfo.startTime) return false;
  }
  try {
    process.kill(procInfo.pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export function isRootProcessStillSame(
  proc: Bun.Subprocess,
  rootStartTime: string | undefined,
  exited: boolean,
): boolean {
  if (exited) return false;
  const pid = proc.pid;
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 1 || pid === process.pid) {
    return false;
  }
  if (process.platform === 'linux' && rootStartTime !== undefined) {
    return readLinuxProcStartTime(pid) === rootStartTime;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export function isProcessGroupAlive(pgid: number): boolean {
  if (process.platform === 'win32' || !Number.isInteger(pgid) || pgid <= 1 || pgid === process.pid) {
    return false;
  }
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export function signalTrackedProcesses(tracked: readonly TrackedProcess[], signal: NodeJS.Signals): void {
  for (const desc of tracked) {
    if (!isSameProcessAlive(desc)) continue;
    try { process.kill(desc.pid, signal); } catch { /* already exited */ }
  }
}

export interface SignalSubtreeOptions {
  readonly extraTracked?: readonly TrackedProcess[] | undefined;
  readonly rootStartTime?: string | undefined;
  readonly rootAliveAndSame: boolean;
  readonly isProcessGroupLeader: boolean;
}

export function signalProcessSubtree(
  proc: Bun.Subprocess,
  signal: NodeJS.Signals,
  opts: SignalSubtreeOptions,
): void {
  const pid = proc.pid;
  if (process.platform !== 'win32' && typeof pid === 'number' && pid > 1) {
    const merged = new Map<number, TrackedProcess>();
    if (opts.extraTracked) {
      for (const item of opts.extraTracked) {
        merged.set(item.pid, item);
      }
    }
    if (opts.rootAliveAndSame) {
      for (const item of snapshotProcessSubtree(pid, opts.rootStartTime)) {
        if (!merged.has(item.pid)) {
          merged.set(item.pid, item);
        }
      }
    }
    // Terminate verified descendants first (bottom-up) so pipe-mode grandchildren cannot hold pipes open
    signalTrackedProcesses([...merged.values()], signal);
    // Signal the entire process group ONLY when the root process is still the original live
    // process group leader (never after rootPid exited/reaped to eliminate PID-reuse hazard).
    if (opts.rootAliveAndSame && opts.isProcessGroupLeader && pid !== process.pid) {
      const liveStat = process.platform === 'linux' ? readLinuxProcStat(pid) : undefined;
      if (process.platform !== 'linux' || liveStat?.pgrp === pid) {
        try { process.kill(-pid, signal); } catch { /* ignore if not pgid leader */ }
      }
    }
  }
  if (opts.rootAliveAndSame) {
    try { proc.kill(signal); } catch { /* already exited */ }
  }
}
