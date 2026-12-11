import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { BootRollbackTriggeredError } from './boot-rollback.ts';
import { startDaemon } from './server.ts';

const port = Number.parseInt(process.env['GOODVIBES_PORT'] ?? '4878', 10) || 4878;
const host = process.env['GOODVIBES_HOST'] ?? '127.0.0.1';
const webDistCandidate = resolve(import.meta.dir, '../../web/dist');

let daemon;
try {
  daemon = await startDaemon({
    host,
    port,
    webDistDir: existsSync(webDistCandidate) ? webDistCandidate : undefined,
  });
} catch (err) {
  if (err instanceof BootRollbackTriggeredError) {
    console.error(`[goodvibes-daemon] ${err.message}`);
    process.exit(0);
  }
  throw err;
}

console.log(`GoodVibes v4 daemon listening on ${daemon.url} (ws: ${daemon.wsUrl})`);

const shutdown = async (): Promise<void> => {
  await daemon.stop();
  process.exit(0);
};
process.on('SIGINT', () => { void shutdown(); });
process.on('SIGTERM', () => { void shutdown(); });
