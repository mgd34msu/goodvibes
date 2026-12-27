/**
 * When the memory runs out, Linux ends the process that takes up most of it. If that is GoodVibes, every reply that is being
 * written ends as well. So each program that GoodVibes starts counts for a little more than GoodVibes itself.
 */
import { readFileSync, writeFileSync } from 'node:fs';

/** What Linux adds to the memory a process takes up, in thousandths of all there is. Every program it starts begins with the same. */
const EXTRA = '/proc/self/oom_score_adj';
const MOST_EXTRA = 1000;
/** GoodVibes may take up more later, while a program still runs. */
const ROOM_TO_GROW = 2;

/** The sum of these lines, in bytes. */
export const bytesIn = (text: string, lines: RegExp): number => [...text.matchAll(lines)].reduce((sum, [, kilobytes]) => sum + Number(kilobytes) * 1024, 0);

/** All the memory there is, or what the service may use at most where that is less. */
function allMemory(): number {
  const text = readFileSync('/proc/meminfo', 'latin1');
  const limit = process.constrainedMemory();
  return limit > 0 && limit < bytesIn(text, /^MemTotal:\s*(\d+)/gm) ? limit : bytesIn(text, /^(?:MemTotal|SwapTotal):\s*(\d+)/gm);
}

/**
 * Starts something that Linux ends before GoodVibes when the memory runs out. No more than needed is added for that, since
 * it would else go before larger programs of the user. For everything but what the user starts.
 */
export function startExpendable<T>(start: () => T): T {
  let own: string | undefined;
  if (process.platform === 'linux') {
    try {
      const extra = readFileSync(EXTRA, 'latin1').trim();
      const used = bytesIn(readFileSync('/proc/self/status', 'latin1'), /^(?:VmRSS|VmSwap):\s*(\d+)/gm);
      const added = Math.ceil((MOST_EXTRA * ROOM_TO_GROW * used) / allMemory());
      writeFileSync(EXTRA, String(Math.min(MOST_EXTRA, Number(extra) + added)));
      own = extra;
    } catch {
      // It starts all the same.
    }
  }
  try {
    return start();
  } finally {
    // Whoever has no special rights may go back to where they began, but not below.
    if (own !== undefined) writeFileSync(EXTRA, own);
  }
}

/** How many processes the kernel has ended so far because the memory ran out. */
function endedForMemory(): number {
  if (process.platform !== 'linux') return 0;
  try {
    return Number(/^oom_kill (\d+)$/m.exec(readFileSync('/proc/vmstat', 'latin1'))?.[1] ?? 0);
  } catch {
    return 0;
  }
}

export const OUT_OF_MEMORY = 'While it ran, the system ran out of memory and killed a program.';

/** Call it when something starts, and what it returns when that has failed: whether the memory ran out meanwhile. */
export function watchMemory(): () => boolean {
  const before = endedForMemory();
  return () => endedForMemory() > before;
}
