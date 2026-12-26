import { spawn as spawnChildProcess, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { harnessSearchPath } from '@goodvibes/driver-core';
import { endProgram } from '@goodvibes/sandbox';
import { BootRollbackTriggeredError } from './boot-rollback.ts';
import type { CheckoutPlace } from './checkout-update.ts';
import { startDaemon, type RunningDaemon } from './server.ts';
import { CHECK_START_ENV } from './whole-checkout.ts';

export interface ResolveDaemonWebDistDirOptions {
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly execPath?: string | undefined;
  readonly moduleDir?: string | undefined;
  readonly exists?: ((candidate: string) => boolean) | undefined;
}

/** Set for a service that an update has started. Nobody is there who would start it again. */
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

/** The arguments that start this process again. Bun's own come first: without them it would read `.env` files. */
function ownArgs(): string[] {
  return [...(runsFromSource() ? process.execArgv : []), ...resolveDaemonRelaunchArgs()];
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

/**
 * Spawn the swapped daemon binary detached in its own session (`setsid`) and `unref()` it
 * so an unsupervised daemon can hand over cleanly after releasing its port and SQLite lock.
 */
export function relaunchDaemonDetached(opts?: RelaunchDaemonDetachedOptions): RelaunchDaemonDetachedResult {
  const executable = opts?.executable ?? process.execPath;
  const args = opts?.args !== undefined ? [...opts.args] : ownArgs();
  const envSource = opts?.env ?? process.env;
  const spawnFn = opts?.spawnImpl ?? spawnChildProcess;
  if (!executable || !executable.trim()) {
    return { ok: false, reason: 'Daemon executable path is empty' };
  }
  const cleanEnv = { ...stripInheritedSupervisorEnv(envSource), [UNWATCHED_ENV]: '1' };
  try {
    const child = spawnFn(executable, args, {
      detached: true,
      stdio: 'ignore',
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

/** Starts the version before that was put back, when nobody watches this process who would. */
export function relaunchWhenUnwatched(): void {
  if (process.env[UNWATCHED_ENV] !== '1') return;
  const { ok, reason } = relaunchDaemonDetached();
  if (!ok) console.error(`[goodvibes-daemon] GoodVibes could not be started again: ${reason}`);
}

/**
 * Resolve the static WebUI bundle directory in strict precedence order:
 * 1. `GOODVIBES_WEB_DIST_DIR`
 * 2. `<dirname(process.execPath)>/web-dist`
 * 3. `<dirname(process.execPath)>/../web-dist`
 * 4. Repo checkout `../../web/dist` relative to `apps/daemon/src`
 */
export function resolveDaemonWebDistDir(opts?: ResolveDaemonWebDistDirOptions): string | undefined {
  const env = opts?.env ?? process.env;
  const execPath = opts?.execPath ?? process.execPath;
  const moduleDir = opts?.moduleDir ?? import.meta.dir;
  const exists = opts?.exists ?? existsSync;

  const candidates: string[] = [];
  const envDir = env['GOODVIBES_WEB_DIST_DIR']?.trim();
  if (envDir) {
    candidates.push(resolve(envDir));
  }
  if (execPath && execPath.trim().length > 0) {
    const execDir = dirname(resolve(execPath));
    candidates.push(resolve(execDir, 'web-dist'));
    candidates.push(resolve(execDir, '..', 'web-dist'));
  }
  candidates.push(resolve(moduleDir, '../../web/dist'));

  for (const candidate of candidates) {
    if (exists(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

/**
 * Format daemon startup stdout lines without ever emitting bearer tokens or `?token=` URLs.
 */
export function formatDaemonStartupLines(input: {
  readonly url: string;
  readonly wsUrl: string;
  readonly webDistDir?: string | undefined;
}): readonly string[] {
  const lines = [`GoodVibes v4 daemon listening on ${input.url} (ws: ${input.wsUrl})`];
  if (input.webDistDir) {
    lines.push(
      `WebUI: ${input.url} (local loopback browsers auto-login; API/non-loopback clients read ~/.goodvibes/v4/daemon.json)`,
    );
  }
  return lines;
}

/**
 * launchd, systemd and the desktop app start the service with a short search path, on which the commands of the agent
 * would find neither Homebrew's programs nor those in the user's own folders.
 */
export function completeSearchPath(): void {
  process.env['PATH'] = harnessSearchPath(process.env);
}

export async function runDaemonCli(): Promise<void> {
  completeSearchPath();
  const rawPort = process.env['GOODVIBES_PORT'];
  const parsedPort = rawPort !== undefined ? Number.parseInt(rawPort, 10) : Number.NaN;
  const port = Number.isInteger(parsedPort) && parsedPort >= 0 && parsedPort <= 65535 ? parsedPort : 4878;
  const host = process.env['GOODVIBES_HOST'] ?? '127.0.0.1';
  const webDistDir = resolveDaemonWebDistDir();

  let daemon: RunningDaemon | undefined;
  try {
    daemon = await startDaemon({
      host,
      port,
      checkStartOnly: isStartCheck(),
      checkout: ownCheckout(),
      ...(webDistDir ? { webDistDir } : {}),
      autoUpdate: {
        requestRestart: async () => {
          if (isDaemonSupervised()) {
            // Exit with EX_TEMPFAIL (75) so systemd (`Restart=on-failure`) / launchd relaunches the swapped binary.
            // Set process.exitCode immediately AND keep the timer ref'd so the process never exits 0 after stopDaemon() closes handles.
            process.exitCode = 75;
            setTimeout(() => endProgram(75), 50);
            return { ok: true };
          }
          // Unsupervised daemon: release bound port & SQLite homeLock first, then spawn the swapped binary detached and exit 0.
          if (daemon) {
            await daemon.stop();
          }
          const relaunched = relaunchDaemonDetached();
          if (!relaunched.ok) {
            return { ok: false, reason: relaunched.reason ?? 'Failed to relaunch updated daemon binary' };
          }
          process.exitCode = 0;
          setTimeout(() => endProgram(0), 50);
          return { ok: true };
        },
        onIncompleteHandover: (reason, stopStarted) => {
          console.error(`[goodvibes-daemon] Auto-update handover incomplete: ${reason}`);
          if (stopStarted) {
            process.exitCode = 75;
            setTimeout(() => endProgram(75), 50);
          }
        },
      },
    });
  } catch (err) {
    if (err instanceof BootRollbackTriggeredError) {
      console.error(`[goodvibes-daemon] ${err.message}`);
      // Non-zero exit (EX_TEMPFAIL) signals systemd (`Restart=on-failure`) / launchd (`KeepAlive`)
      // to relaunch the restored `.previous` binary.
      relaunchWhenUnwatched();
      endProgram(75);
    }
    throw err;
  }
  if (isStartCheck()) {
    await daemon.stop();
    endProgram(0);
  }

  for (const line of formatDaemonStartupLines({ url: daemon.url, wsUrl: daemon.wsUrl, webDistDir })) {
    console.log(line);
  }

  let shutdownPromise: Promise<void> | null = null;
  const shutdown = (): Promise<void> => {
    if (shutdownPromise) return shutdownPromise;
    shutdownPromise = (async () => {
      await daemon?.stop();
      if (process.exitCode === undefined || process.exitCode === 0) {
        endProgram(0);
      }
    })();
    return shutdownPromise;
  };
  process.on('SIGINT', () => { void shutdown(); });
  process.on('SIGTERM', () => { void shutdown(); });
}
