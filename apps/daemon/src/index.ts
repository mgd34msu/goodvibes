import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { BootRollbackTriggeredError } from './boot-rollback.ts';
import { startDaemon } from './server.ts';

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

async function runDaemonCli(): Promise<void> {
  const rawPort = process.env['GOODVIBES_PORT'];
  const parsedPort = rawPort !== undefined ? Number.parseInt(rawPort, 10) : Number.NaN;
  const port = Number.isInteger(parsedPort) && parsedPort >= 0 && parsedPort <= 65535 ? parsedPort : 4878;
  const host = process.env['GOODVIBES_HOST'] ?? '127.0.0.1';
  const webDistDir = resolveDaemonWebDistDir();

  let daemon;
  try {
    daemon = await startDaemon({
      host,
      port,
      ...(webDistDir ? { webDistDir } : {}),
      autoUpdate: {
        requestRestart: async () => {
          // Exit with EX_TEMPFAIL (75) so systemd (`Restart=on-failure`) / launchd relaunches the swapped binary.
          // Set process.exitCode immediately AND keep the timer ref'd so the process never exits 0 after stopDaemon() closes handles.
          process.exitCode = 75;
          setTimeout(() => process.exit(75), 50);
          return { ok: true };
        },
        onIncompleteHandover: (reason, stopStarted) => {
          console.error(`[goodvibes-daemon] Auto-update handover incomplete: ${reason}`);
          if (stopStarted) {
            process.exitCode = 75;
            setTimeout(() => process.exit(75), 50);
          }
        },
      },
    });
  } catch (err) {
    if (err instanceof BootRollbackTriggeredError) {
      console.error(`[goodvibes-daemon] ${err.message}`);
      // Non-zero exit (EX_TEMPFAIL) signals systemd (`Restart=on-failure`) / launchd (`SuccessfulExit: false`)
      // to immediately relaunch the restored `.previous` binary.
      process.exit(75);
    }
    throw err;
  }

  for (const line of formatDaemonStartupLines({ url: daemon.url, wsUrl: daemon.wsUrl, webDistDir })) {
    console.log(line);
  }

  let shutdownPromise: Promise<void> | null = null;
  const shutdown = (): Promise<void> => {
    if (shutdownPromise) return shutdownPromise;
    shutdownPromise = (async () => {
      await daemon.stop();
      if (process.exitCode === undefined || process.exitCode === 0) {
        process.exit(0);
      }
    })();
    return shutdownPromise;
  };
  process.on('SIGINT', () => { void shutdown(); });
  process.on('SIGTERM', () => { void shutdown(); });
}

if (import.meta.main) {
  await runDaemonCli();
}
