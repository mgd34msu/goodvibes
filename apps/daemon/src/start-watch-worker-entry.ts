/**
 * The thread that ends the program when its start hangs, also when that holds up everything else in it. Whoever keeps the
 * service running starts it again then, and the start counts as failed. It may take any time as long as it gets on.
 */
import { writeSync } from 'node:fs';
import { GOODVIBES_VERSION } from '@goodvibes/contracts/version';
import { bytesMoved, Progress, STUCK_AFTER_MS, waitsForDisk } from '@goodvibes/sandbox/stall-detection';

const progress = new Progress(STUCK_AFTER_MS);

setInterval(() => {
  const { user, system } = process.cpuUsage();
  if (!progress.isStuck((user + system) / 1_000, bytesMoved(process.pid), () => waitsForDisk(process.pid))) return;
  try {
    writeSync(2, `[goodvibes-daemon] The start of GoodVibes ${GOODVIBES_VERSION} hangs: it has not got on for ${STUCK_AFTER_MS / 60_000} minutes. It is ended.\n`);
  } finally {
    process.kill(process.pid, 'SIGKILL');
  }
}, progress.lookEveryMs);
