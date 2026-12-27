import { readFile } from 'node:fs/promises';
import { bytesIn } from './memory-shortage.ts';
import { askMac, numbersBelow } from './processes.ts';

/** How much memory a program takes up with all that runs below it, also what of it is in the swap. 0 for one that has ended. */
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
  return bytesIn(await askMac(['/bin/ps', '-o', 'rss=', '-p', pids.join(',')]), /^\s*(\d+)\s*$/gm);
}
