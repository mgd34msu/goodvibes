import { readFile } from 'node:fs/promises';
import { bytesIn } from './memory-shortage.ts';
import { ensurePrivateSafeTmpCwd } from './paths.ts';
import { numbersBelow } from './processes.ts';
import { runContained } from './spawn.ts';

const LOOK_MS = 5_000;

/** How much memory a program takes up with all that runs below it, also what of it is in the swap. 0 when the system doesn't say. */
export async function memoryBelow(pid: number): Promise<number> {
  const pids = [pid, ...numbersBelow(pid)];
  if (process.platform === 'linux') {
    const used = await Promise.all(pids.map(async (one) => bytesIn(
      await readFile(`/proc/${one}/status`, 'latin1').catch(() => ''),
      /^(?:VmRSS|VmSwap):\s*(\d+)/gm,
    )));
    return used.reduce((sum, bytes) => sum + bytes, 0);
  }
  if (process.platform !== 'darwin') return 0;
  const { stdout } = await runContained(
    ['/bin/ps', '-o', 'rss=', '-p', pids.join(',')],
    { cwd: ensurePrivateSafeTmpCwd('goodvibes-probe'), env: { LC_ALL: 'C' }, exactEnv: true, timeoutMs: LOOK_MS },
  );
  return bytesIn(stdout, /^\s*(\d+)\s*$/gm);
}
