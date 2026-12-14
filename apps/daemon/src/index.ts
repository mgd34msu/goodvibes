import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { BootRollbackTriggeredError } from './boot-rollback.ts';
import { startDaemon } from './server.ts';

const port = Number.parseInt(process.env['GOODVIBES_PORT'] ?? '4878', 10) || 4878;
const host = process.env['GOODVIBES_HOST'] ?? '127.0.0.1';
const webDistCandidate = resolve(import.meta.dir, '../../web/dist');

const webDistDir = existsSync(webDistCandidate) ? webDistCandidate : undefined;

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

console.log(`GoodVibes v4 daemon listening on ${daemon.url} (ws: ${daemon.wsUrl})`);
if (webDistDir) {
  console.log(`WebUI (authenticated): ${daemon.url}/?token=${daemon.token}`);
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
