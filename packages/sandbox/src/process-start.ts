import { readFileSync } from 'node:fs';
import { uptime } from 'node:os';
import { runBackendSyncProbe } from './backends.ts';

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

/** Names a running process for good, in a way that can be written down. */
export function processName(pid: number): string | null {
  const start = processStart(pid);
  return start === null ? null : `${pid}-${start}`;
}

/** Whether the process with this name still runs. More may follow after the name. */
export function isProcessRunning(name: string): boolean {
  const [pid, start] = name.trim().split('-');
  return Boolean(pid && start) && processStart(Number(pid)) === start;
}
