/** For a service that systemd, launchd or another program keeps running. Loaded before anything large is. */
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { homeHolder } from '@goodvibes/kernel/home-lock';
import { endProgram } from '@goodvibes/sandbox/program-end';
import { CHECK_START_ENV } from './checkout-integrity.ts';

/** A service that ends with this is started again, from the files that are there then. */
export const START_AGAIN = 75;

const LOOK_MS = 1_000;

/** Resolve the canonical GoodVibes v4 state directory (`GOODVIBES_HOME` or `~/.goodvibes/v4`). */
export function resolveGoodVibesV4Home(): string {
  return process.env['GOODVIBES_HOME'] ?? join(homedir(), '.goodvibes', 'v4');
}

/**
 * Determine whether THIS exact daemon process is running under an OS service supervisor
 * (`systemd`, `launchd`, or explicit `GOODVIBES_SUPERVISED=1`) that will automatically
 * relaunch it on `EX_TEMPFAIL` (75).
 *
 * Never trusts inherited `INVOCATION_ID` or `NOTIFY_SOCKET` alone (which leak from
 * systemd-managed terminals/desktop sessions into CLI-started daemons); requires either
 * `GOODVIBES_SUPERVISED=1`, `SYSTEMD_EXEC_PID === String(pid)`, or macOS launchd's exact
 * `dev.goodvibes.daemon` `XPC_SERVICE_NAME`.
 */
export function isDaemonSupervised(
  env: Readonly<Record<string, string | undefined>> = process.env,
  platform: NodeJS.Platform = process.platform,
  pid: number = process.pid,
): boolean {
  if (env['GOODVIBES_SUPERVISED'] === '1') return true;
  const systemdExecPid = env['SYSTEMD_EXEC_PID']?.trim();
  if (systemdExecPid && systemdExecPid === String(pid)) return true;
  if (platform === 'darwin') {
    const xpcName = env['XPC_SERVICE_NAME']?.trim();
    if (xpcName === 'dev.goodvibes.daemon') return true;
  }
  return false;
}

/**
 * Only one GoodVibes can have the data folder, and a command, a window or the desktop app may have started one already.
 * The service would fail then, and be started again and again. It waits here instead until the other one has ended, and
 * then has itself started anew, as an update may have exchanged its programs meanwhile.
 */
export async function waitBehindAnother(dataDir: string): Promise<void> {
  if (!isDaemonSupervised() || process.env[CHECK_START_ENV] === '1') return;
  const other = homeHolder(dataDir);
  if (!other) return;
  process.once('SIGTERM', () => endProgram(0));
  const which = other.pid > 0 ? ` (process ${other.pid})` : '';
  console.error(`Another GoodVibes program${which} uses the data. The background service starts as soon as that has ended.`);
  while (homeHolder(dataDir)) await pause(LOOK_MS);
  endProgram(START_AGAIN);
}
