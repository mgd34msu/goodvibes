/** What ends with a terminal in which a person works, and what goes on, as with any other terminal program. */
import { readFileSync } from 'node:fs';
import { ignoredOnMac } from './mac-processes.ts';
import { lookAt, numbersBelow, readProcesses, type SeenProcess } from './processes.ts';
import { signalEach } from './process-ownership.ts';
import { endToldPrograms } from './shutdown-wait.ts';

/** `nohup` starts a program like this, and so it goes on when its terminal is closed. */
function ignoresHangup(pid: number): boolean {
  try {
    const ignored = process.platform === 'darwin' ? ignoredOnMac(pid) : parseInt(/^SigIgn:.*(.)$/m.exec(readFileSync(`/proc/${pid}/status`, 'latin1'))?.[1] ?? '', 16);
    return (ignored & 1) === 1;
  } catch {
    return false;
  }
}

/**
 * Those that end when a terminal is closed: its `first` process, and what runs in front, with what that was started from. What
 * runs behind is not among them. The shell has started that with `&` and tells it to end when the shell itself ends, except for
 * what the person has taken off its list with `disown`.
 */
export function endsWithTerminal(seen: readonly SeenProcess[], first: number): SeenProcess[] {
  const byNumber = new Map(seen.map((one) => [one.pid, one]));
  const ends = new Set([first]);
  for (const one of seen) {
    if (!one.isInFront || ignoresHangup(one.pid)) continue;
    for (let at: SeenProcess | undefined = one; at && !ends.has(at.pid); at = byNumber.get(at.parentPid)) ends.add(at.pid);
  }
  return seen.filter(({ pid }) => ends.has(pid));
}

/** Most programs end at once when their terminal is closed. Some, mostly servers, only read their settings again. */
const HEEDS_MS = 1_500;

/**
 * Closes such a terminal. With `close`, its `first` process and what runs in front are told that it is gone. What doesn't end
 * then is told to, and what doesn't heed that either is ended by force.
 */
export async function hangUp(first: number, close: () => void): Promise<void> {
  const seen = await lookAt([first, ...numbersBelow(first)]).catch(() => []);
  // Nothing is in front any more once it is closed.
  const groups = new Set([first, ...endsWithTerminal(seen, first).map(({ groupId }) => groupId)]);
  close();
  const tellAt = Date.now() + HEEDS_MS;
  let isTold = false;
  await endToldPrograms({
    left: async () => {
      const left = (await readProcesses().catch(() => [])).filter(({ pid, sessionId, groupId }) =>
        sessionId === first && groups.has(groupId) && (pid === first || !ignoresHangup(pid)));
      if (left.length === 0) return new Map();
      if (!isTold && Date.now() >= tellAt) {
        isTold = true;
        signalEach(left, 'SIGTERM', 'SIGCONT');
      }
      return new Map([[first, left.map(({ pid }) => pid)]]);
    },
    kill: (programs) => {
      for (const pid of [...programs.values()].flat()) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // It has ended.
        }
      }
    },
  });
}
