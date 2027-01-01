import { existsSync, readFileSync } from 'node:fs';
import { runBackendSyncProbe } from './backends.ts';

/** Whether systemd gives a program of this user a group of its own, with which it can be ended together with all it has started. */
export interface LinuxCgroupCapability {
  readonly available: boolean;
  readonly systemdRunPath: string | null;
}

/** Shows whether systemd starts something in a group of its own. */
export const scopeTry = (systemdRunPath: string): string[] => [systemdRunPath, '--user', '--scope', '--quiet', '--', 'true'];

const hasGroups = (): boolean => {
  try {
    return readFileSync('/sys/fs/cgroup/cgroup.controllers', 'utf8').trim() !== '';
  } catch {
    return false;
  }
};

const succeeds = (systemdRunPath: string): boolean => {
  try {
    return runBackendSyncProbe(scopeTry(systemdRunPath), { stdout: 'ignore', stderr: 'ignore' }).exitCode === 0;
  } catch {
    return false;
  }
};

let known: LinuxCgroupCapability | undefined;

/** Found out once. `worked` is what came of `scopeTry`, for a caller that has tried it already. */
export function detectLinuxCgroupAvailability(worked?: boolean): LinuxCgroupCapability {
  if (known) return known;
  const systemdRunPath = process.platform === 'linux' ? Bun.which('systemd-run') : null;
  const available = systemdRunPath !== null && existsSync(systemdRunPath) && hasGroups() && (worked ?? succeeds(systemdRunPath));
  return known = { available, systemdRunPath };
}
