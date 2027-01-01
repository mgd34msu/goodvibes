/** How the service was started, and how it is started again. Loaded before anything large is. */
import { spawn as spawnChildProcess, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { existsSync, fstatSync } from 'node:fs';
import { resolve } from 'node:path';
import type { CheckoutPlace } from './checkout-update.ts';
import { OWN_APPIMAGE } from './appimage-path.ts';
import { CHECK_START_ENV, startArgs } from './checkout-integrity.ts';

/** Set for a service that an update has started: the process that starts it again while it stays. */
const UNWATCHED_ENV = 'GOODVIBES_UNWATCHED';

/**
 * Environment variables set by OS service managers (`systemd` / `launchd`) that must be
 * stripped when spawning an unsupervised child daemon from a CLI or relaunching detached.
 */
export const INHERITED_SUPERVISOR_ENV_KEYS = [
  UNWATCHED_ENV,
  'GOODVIBES_SUPERVISED',
  'INVOCATION_ID',
  'NOTIFY_SOCKET',
  'SYSTEMD_EXEC_PID',
  'XPC_SERVICE_NAME',
] as const;

/**
 * Return a copy of `env` with inherited service-supervisor markers stripped so a CLI-spawned
 * or self-relaunched daemon is never misclassified as supervised.
 */
export function stripInheritedSupervisorEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
): NodeJS.ProcessEnv {
  const blocked = new Set<string>(INHERITED_SUPERVISOR_ENV_KEYS);
  const clean: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env)) {
    if (v !== undefined && !blocked.has(k)) {
      clean[k] = v;
    }
  }
  return clean;
}

/**
 * Filter virtual BunFS embedded entrypoints out of `process.argv.slice(1)` so
 * compiled standalone binaries relaunch cleanly without passing `/$bunfs/...` as an arg.
 */
export function resolveDaemonRelaunchArgs(argv: readonly string[] = process.argv): string[] {
  return argv.slice(1).filter((arg) => !arg.startsWith('/$bunfs/') && !arg.startsWith('B:/~BUN/'));
}

/** Whether this process runs from source files, and not as a program of a release. */
function runsFromSource(): boolean {
  return !import.meta.dir.startsWith('/$bunfs/') && !import.meta.dir.startsWith('B:/~BUN/');
}

/** The arguments that start this process again. */
function ownArgs(): string[] {
  const args = resolveDaemonRelaunchArgs();
  return runsFromSource() ? startArgs([...process.execArgv, ...args]) : args;
}

/** What starts this program again, in the version that is in place then. The program itself stays the old one in an AppImage. */
function ownCommand(): readonly [program: string, ...args: string[]] {
  return OWN_APPIMAGE && existsSync(OWN_APPIMAGE.file) ? [OWN_APPIMAGE.file, '--service', ...ownArgs()] : [process.execPath, ...ownArgs()];
}

/** The Git checkout this service runs from. Tests run from one too, and may not have it updated. */
export function ownCheckout(): CheckoutPlace | undefined {
  if (!runsFromSource() || process.env['GOODVIBES_TEST_ISOLATED'] === '1') return undefined;
  return { root: resolve(import.meta.dir, '..', '..', '..'), startCommand: [process.execPath, ...ownArgs()] };
}

/** This start only shows whether the service comes up. */
export function isStartCheck(): boolean {
  return process.env[CHECK_START_ENV] === '1';
}

export interface RelaunchDaemonDetachedOptions {
  readonly executable?: string | undefined;
  readonly args?: readonly string[] | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly cwd?: string | undefined;
  readonly spawnImpl?: ((command: string, args: readonly string[], options: SpawnOptions) => Pick<ChildProcess, 'pid' | 'unref'>) | undefined;
}

export interface RelaunchDaemonDetachedResult {
  readonly ok: boolean;
  readonly pid?: number | undefined;
  readonly reason?: string | undefined;
}

/** The file this service writes to, as that of the desktop app, for the next one. A terminal belongs to whatever comes after this service. */
function ownLog(output: 1 | 2): 'inherit' | 'ignore' {
  try {
    return fstatSync(output).isFile() ? 'inherit' : 'ignore';
  } catch {
    return 'ignore';
  }
}

/** For the log, when an update is installed but the version that is there now does not run. */
export const notStartedAgain = (reason: string): string =>
  `The update is installed, but GoodVibes could not start itself again: ${reason.replace(/\.$/, '')}.`;

/**
 * Spawn the swapped daemon binary detached in its own session (`setsid`) and `unref()` it
 * so an unsupervised daemon can hand over cleanly after releasing its port and SQLite lock.
 */
export function relaunchDaemonDetached(opts?: RelaunchDaemonDetachedOptions): RelaunchDaemonDetachedResult {
  const [ownProgram, ...own] = ownCommand();
  const executable = opts?.executable ?? ownProgram;
  const args = opts?.args !== undefined ? [...opts.args] : own;
  const envSource = opts?.env ?? process.env;
  const spawnFn = opts?.spawnImpl ?? spawnChildProcess;
  if (!executable || !executable.trim()) {
    return { ok: false, reason: 'the place of its program is not known' };
  }
  const cleanEnv = { ...stripInheritedSupervisorEnv(envSource), [UNWATCHED_ENV]: String(process.pid) };
  try {
    const child = spawnFn(executable, args, {
      detached: true,
      stdio: ['ignore', ownLog(1), ownLog(2)],
      env: cleanEnv,
      ...(opts?.cwd ? { cwd: opts.cwd } : {}),
    });
    child.unref();
    return {
      ok: true,
      ...(typeof child.pid === 'number' ? { pid: child.pid } : {}),
    };
  } catch (err) {
    return {
      ok: false,
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}

/** It is not always the parent of this one: an AppImage may run its programs under another process than the one started. */
function isThere(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Starts the version before that was put back, when nobody watches this process who would. */
export function relaunchWhenUnwatched(): void {
  const watcher = process.env[UNWATCHED_ENV];
  if (watcher === undefined || isThere(Number(watcher))) return;
  const { ok, reason } = relaunchDaemonDetached();
  if (!ok) console.error(`[goodvibes-daemon] GoodVibes could not be started again: ${reason}`);
}
