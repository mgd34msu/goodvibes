import { readFileSync } from 'node:fs';
import { runBackendSyncProbe } from './backends.ts';

/** Start time of a process, so that a reused process number isn't taken for the old one. */
export function processStart(pid: number): string | null {
  if (process.platform === 'darwin') {
    const res = runBackendSyncProbe(['/usr/bin/env', '-i', 'LC_ALL=C', 'TZ=UTC', '/bin/ps', '-o', 'lstart=', '-p', String(pid)], { stdout: 'pipe', stderr: 'ignore' });
    return res.exitCode === 0 ? new TextDecoder().decode(res.stdout).replace(/\W+/g, '') || null : null;
  }
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] ?? null;
  } catch {
    return null;
  }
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
