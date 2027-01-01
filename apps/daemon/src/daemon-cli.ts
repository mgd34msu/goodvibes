import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { harnessSearchPath } from '@goodvibes/driver-core';
import { HomeLockBusyError, HomeLockUnavailableError } from '@goodvibes/kernel';
import { endProgram, endSignals } from '@goodvibes/sandbox';
import { SecretStoreUnreadableError } from '@goodvibes/secrets';
import { BootRollbackTriggeredError } from './boot-rollback.ts';
import { NewerDataError, untilDataMayBeReadable } from './newer-version-data.ts';
import { isStartCheck, notStartedAgain, ownCheckout, relaunchWhenUnwatched } from './relaunch.ts';
import { startWhenThereIsRoom } from './disk-full-startup.ts';
import type { RunningDaemon } from './server.ts';
import type { ServiceStart } from './service-start.ts';
import { adoptUmaskOfShell } from './shell-umask.ts';
import { relaunchUntilItRuns } from './supervised-relaunch.ts';
import { isDaemonSupervised, resolveGoodVibesV4Home, START_AGAIN } from './supervisor-detection.ts';
import { NotStartedError } from './start-failure-reason.ts';

export interface ResolveDaemonWebDistDirOptions {
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly execPath?: string | undefined;
  readonly moduleDir?: string | undefined;
  readonly exists?: ((candidate: string) => boolean) | undefined;
}

/**
 * Resolve the static WebUI bundle directory in strict precedence order:
 * 1. `GOODVIBES_WEB_DIST_DIR`
 * 2. `<dirname(process.execPath)>/web-dist`
 * 3. `<dirname(process.execPath)>/../web-dist`
 * 4. Where the packages of the desktop app have it: `../lib/GoodVibes/web-dist` in the .deb and the AppImage, `../Resources/web-dist` in the app on a Mac
 * 5. Repo checkout `../../web/dist` relative to `apps/daemon/src`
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
    candidates.push(resolve(execDir, '..', 'lib', 'GoodVibes', 'web-dist'));
    candidates.push(resolve(execDir, '..', 'Resources', 'web-dist'));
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
  readonly localUrl: string;
  readonly wsUrl: string;
  readonly webDistDir?: string | undefined;
  readonly signsInByItself: boolean;
  readonly dataDir: string;
}): readonly string[] {
  const lines = [`GoodVibes runs at ${input.url} (${input.wsUrl})`];
  if (input.webDistDir) {
    lines.push(`The web app: ${input.localUrl}. ${input.signsInByItself
      ? 'In a browser on this computer you are signed in; another device connects with a code: goodvibes pair'
      : howToSignIn(input.dataDir)}`);
  }
  return lines;
}

/** For an address at which nobody is signed in by itself. */
export const howToSignIn = (dataDir: string): string =>
  `Every browser connects with a code, on this computer too: goodvibes pair. Or enter the token that stands in ${join(dataDir, 'daemon.json')} there.`;

/**
 * launchd, systemd and the desktop app start the service with a short search path, on which the commands of the agent
 * would find neither Homebrew's programs nor those in the user's own folders. Nor do they know what the person's shell sets
 * for new files. That is looked up while the service starts, and nothing waits for it.
 */
export function setUpAsInTerminal(): void {
  process.env['PATH'] = harnessSearchPath(process.env);
  if (!isStartCheck()) void adoptUmaskOfShell();
}

export async function runDaemonCli(start: ServiceStart | undefined): Promise<void> {
  setUpAsInTerminal();
  const rawPort = process.env['GOODVIBES_PORT'];
  const parsedPort = rawPort !== undefined ? Number.parseInt(rawPort, 10) : Number.NaN;
  const port = Number.isInteger(parsedPort) && parsedPort >= 0 && parsedPort <= 65535 ? parsedPort : 4878;
  const host = process.env['GOODVIBES_HOST'] ?? '127.0.0.1';
  const webDistDir = resolveDaemonWebDistDir();

  let daemon: RunningDaemon | undefined;
  try {
    daemon = await startWhenThereIsRoom({
      host,
      port,
      start,
      checkStartOnly: isStartCheck(),
      checkout: ownCheckout(),
      ...(webDistDir ? { webDistDir } : {}),
      autoUpdate: {
        requestRestart: async () => {
          if (isDaemonSupervised()) {
            // Exit with EX_TEMPFAIL (75) so systemd (`Restart=on-failure`) / launchd relaunches the swapped binary.
            // Set process.exitCode immediately AND keep the timer ref'd so the process never exits 0 after stopDaemon() closes handles.
            process.exitCode = START_AGAIN;
            setTimeout(() => endProgram(START_AGAIN), 50);
            return { ok: true };
          }
          // Unsupervised daemon: release bound port & SQLite homeLock first, then spawn the swapped binary detached and exit 0.
          if (daemon) {
            await daemon.stop();
          }
          const { ok, reason = 'the new version could not be started', whenItRuns } = relaunchUntilItRuns(resolveGoodVibesV4Home());
          if (!ok) return { ok, reason };
          process.exitCode = 0;
          void whenItRuns?.finally(() => endProgram(0));
          return { ok };
        },
        onIncompleteHandover: (reason, stopStarted) => {
          console.error(`[goodvibes-daemon] ${notStartedAgain(reason)}`);
          if (stopStarted) {
            process.exitCode = START_AGAIN;
            setTimeout(() => endProgram(START_AGAIN), 50);
          }
        },
      },
    });
  } catch (err) {
    // Up to there the new version starts, and the service will wait for the key or the file that is missing.
    if (isStartCheck() && err instanceof SecretStoreUnreadableError) endProgram(0);
    if (err instanceof BootRollbackTriggeredError) {
      console.error(`[goodvibes-daemon] ${err.message}`);
      // Non-zero exit (EX_TEMPFAIL) signals systemd (`Restart=on-failure`) / launchd (`KeepAlive`)
      // to relaunch the restored `.previous` binary.
      relaunchWhenUnwatched();
      endProgram(START_AGAIN);
    }
    // Another one was faster. The next start waits for it.
    if (err instanceof HomeLockBusyError && isDaemonSupervised()) endProgram(START_AGAIN);
    if (err instanceof NewerDataError) {
      console.error(`[goodvibes-daemon] ${err.message}`);
      if (isStartCheck() || !isDaemonSupervised()) endProgram(1);
      await untilDataMayBeReadable(resolveGoodVibesV4Home());
      endProgram(START_AGAIN);
    }
    // What a person has to know, without where in the program it has happened.
    if (err instanceof HomeLockBusyError || err instanceof HomeLockUnavailableError || err instanceof NotStartedError) {
      console.error(`[goodvibes-daemon] ${err.message}`);
      endProgram(1);
    }
    throw err;
  }
  if (isStartCheck()) {
    await daemon.stop();
    endProgram(0);
  }

  const { url, localUrl, wsUrl, signsInByItself, dataDir } = daemon;
  for (const line of formatDaemonStartupLines({ url, localUrl, wsUrl, webDistDir, signsInByItself, dataDir })) {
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
  for (const signal of endSignals()) process.on(signal, () => { void shutdown(); });
}
