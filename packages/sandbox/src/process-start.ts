import { readdirSync, readFileSync, readlinkSync, statSync } from 'node:fs';
import { uptime } from 'node:os';
import { runBackendSyncProbe } from './backends.ts';
import { realPath } from './paths.ts';

/** Like `Thu Dec 24 13:48:02 2026`. */
function startOnMac(pid: number): string | null {
  const res = runBackendSyncProbe(['/usr/bin/env', '-i', 'LC_ALL=C', 'TZ=UTC', '/bin/ps', '-o', 'lstart=', '-p', String(pid)], { stdout: 'pipe', stderr: 'ignore' });
  return res.exitCode === 0 ? new TextDecoder().decode(res.stdout).trim() || null : null;
}

/** In hundredths of a second since the computer was started. */
function startOnLinux(pid: number): string | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] ?? null;
  } catch {
    return null;
  }
}

/** Start time of a process, so that a reused process number isn't taken for the old one. */
export function processStart(pid: number): string | null {
  return process.platform === 'darwin' ? startOnMac(pid)?.replace(/\W+/g, '') ?? null : startOnLinux(pid);
}

/** The same by the clock as it is set now, up to a second too early. */
export function processStartedAt(pid: number): number | undefined {
  if (pid === process.pid) return performance.timeOrigin;
  const start = process.platform === 'darwin' ? startOnMac(pid) : startOnLinux(pid);
  if (start === null) return undefined;
  return process.platform === 'darwin' ? Date.parse(`${start} UTC`) : Date.now() - uptime() * 1000 + Number(start) * 10;
}

function hasOpen(pid: number, path: string): boolean {
  const files = `/proc/${pid}/fd`;
  try {
    return readdirSync(files).some((fd) => {
      try { return readlinkSync(`${files}/${fd}`) === path; } catch { return false; }
    });
  } catch {
    // It has ended, or it is a program of the system, which doesn't show its files.
    return false;
  }
}

/** On Linux the ones that have locked it for writing, which it keeps a list of. */
function lockersOnLinux(path: string): number[] {
  const { ino } = statSync(path);
  const locks = [...readFileSync('/proc/locks', 'utf8').matchAll(/ WRITE (\d+) \S+:(\d+) /g)];
  // Files on other disks can have the same number.
  return locks.filter(([, , file]) => file === String(ino)).map(([, pid]) => Number(pid)).filter((pid) => hasOpen(pid, path));
}

function openersOnMac(path: string): number[] {
  const res = runBackendSyncProbe(['/usr/sbin/lsof', '-t', path], { stdout: 'pipe', stderr: 'ignore' });
  return new TextDecoder().decode(res.stdout).split('\n').filter(Boolean).map(Number);
}

/** Another process that holds a file nobody opens but to lock it. Undefined when that can't be told. */
export function lockHolder(path: string): number | undefined {
  try {
    const real = realPath(path);
    return (process.platform === 'darwin' ? openersOnMac(real) : lockersOnLinux(real)).find((pid) => pid !== process.pid);
  } catch {
    return undefined;
  }
}

/** Names a running process for good, in a way that can be written down. */
export function processName(pid: number): string | null {
  const start = processStart(pid);
  return start === null ? null : `${pid}-${start}`;
}

let ownName: string | undefined;
/** What this process calls its own folders, or how their names begin. */
export const serviceName = (): string => (ownName ??= processName(process.pid) ?? `${process.pid}-0`);

/** Whether the process with this name still runs. More may follow after the name. */
export function isProcessRunning(name: string): boolean {
  const [pid, start] = name.trim().split('-');
  return Boolean(pid && start) && processStart(Number(pid)) === start;
}
