import { describe, expect, test } from 'bun:test';
import {
  stopPowerChildGracefully,
  trackInhibitorChild,
  trackSleepWatcher,
  type PowerChildHandle,
} from './child-hygiene.ts';
import {
  createDarwinCaffeinateSeam,
  extractDarwinSleepWatchOwner,
  readDarwinProcessStartEpochSec,
  reapOrphanedDarwinSleepWatchers,
} from './darwin-caffeinate.ts';
import { createLinuxLogindSeam } from './linux-logind.ts';

function createTrackedStubChild(pid: number, alreadyExited = false): {
  readonly handle: PowerChildHandle;
  readonly kills: Array<number | NodeJS.Signals | undefined>;
  readonly exit: (code?: number) => void;
} {
  let resolveExit!: (code: number) => void;
  const exited = alreadyExited
    ? Promise.resolve(0)
    : new Promise<number>((res) => { resolveExit = res; });
  const kills: Array<number | NodeJS.Signals | undefined> = [];
  const handle: PowerChildHandle = {
    pid,
    exited,
    kill(signal?: number | NodeJS.Signals): void {
      kills.push(signal);
      if (!alreadyExited) {
        resolveExit(0);
      }
    },
  };
  return {
    handle,
    kills,
    exit(code = 0): void {
      if (!alreadyExited) resolveExit(code);
    },
  };
}

async function flushMicrotasks(turns = 8): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

describe('Power child reaped-PID signal safety and macOS ps-clock owner alignment', () => {
  test('never signals already-reaped PIDs across stopPowerChildGracefully, trackers, darwin caffeinate, and linux systemd-inhibit', async () => {
    // Spy on process.kill to ensure no raw process.kill(-pid, ...) fires for any reaped child PID
    const rawKilledPids: number[] = [];
    const origProcessKill = process.kill;
    process.kill = ((pid: number, _sig?: string | number) => {
      rawKilledPids.push(pid);
      return true;
    }) as typeof process.kill;

    try {
      // 1. Untracked child whose `exited` is ALREADY resolved before stopPowerChildGracefully()
      const untrackedDead = createTrackedStubChild(91001, true);
      await stopPowerChildGracefully(untrackedDead.handle);
      expect(untrackedDead.kills).toEqual([]);
      expect(rawKilledPids).not.toContain(-91001);
      expect(rawKilledPids).not.toContain(91001);

      // 2. Tracked inhibitor & sleep watcher cleanup closures after child.exited settles
      const trackedInhibitor = createTrackedStubChild(91002);
      const untrackInhib = trackInhibitorChild(trackedInhibitor.handle);
      trackedInhibitor.exit(1);
      await flushMicrotasks();
      untrackInhib();
      await stopPowerChildGracefully(trackedInhibitor.handle);
      expect(trackedInhibitor.kills).toEqual([]);

      const trackedWatcher = createTrackedStubChild(91003);
      const untrackWatch = trackSleepWatcher(trackedWatcher.handle);
      trackedWatcher.exit(1);
      await flushMicrotasks();
      untrackWatch();
      await stopPowerChildGracefully(trackedWatcher.handle);
      expect(trackedWatcher.kills).toEqual([]);

      // 3. Darwin caffeinate handle release() / releaseNow() after unexpected child exit sends ZERO signals
      const darwinChild = createTrackedStubChild(91004);
      const darwinSeam = createDarwinCaffeinateSeam({
        whichFn: (bin) => (bin === 'caffeinate' ? '/usr/bin/caffeinate' : null),
        readPowerSource: async () => 'ac',
        startProbeMs: 0,
        spawnInhibitor: () => darwinChild.handle,
      });
      const darwinHandle = await darwinSeam.inhibit({
        classes: ['idle'],
        who: 'GoodVibes',
        why: 'test',
      });
      expect(darwinHandle).not.toBeNull();
      darwinChild.exit(1);
      await flushMicrotasks();
      await darwinHandle!.release();
      darwinHandle!.releaseNow?.();
      expect(darwinChild.kills).toEqual([]);
      expect(rawKilledPids).not.toContain(-91004);
      expect(rawKilledPids).not.toContain(91004);

      // 4. Linux multi-class systemd-inhibit: child 0 exits -> markLost signals ONLY live child 1, NEVER dead child 0
      const linuxChildren = [createTrackedStubChild(91005), createTrackedStubChild(91006)];
      let spawnIdx = 0;
      const linuxSeam = createLinuxLogindSeam({
        whichFn: (bin) => (bin === 'systemd-inhibit' ? '/usr/bin/systemd-inhibit' : null),
        startProbeMs: 0,
        spawnInhibitor: () => linuxChildren[spawnIdx++]!.handle,
      });
      const linuxHandle = await linuxSeam.inhibit({
        classes: ['idle', 'sleep'],
        who: 'GoodVibes',
        why: 'multi-class test',
      });
      expect(linuxHandle).not.toBeNull();
      linuxChildren[0]!.exit(1);
      await flushMicrotasks();
      expect(linuxChildren[0]!.kills).toEqual([]);
      expect(rawKilledPids).not.toContain(-91005);
      expect(rawKilledPids).not.toContain(91005);
      expect(linuxChildren[1]!.kills).toContain('SIGTERM');
      await linuxHandle!.release();
    } finally {
      process.kill = origProcessKill;
    }
  });

  test('macOS sleep watcher aligns ownerStartSec with ps etime= across host sleep and avoids false-positive orphan reaping', async () => {
    const fixedNowMs = 1_750_000_000_000;
    const fixedNowSec = Math.floor(fixedNowMs / 1000);
    // Simulate a daemon whose wall-clock ps etime= is 02:00 (120s, e.g. including 115s of Mac sleep),
    // which is far earlier than `Date.now()/1000 - process.uptime()`.
    const psOwnerStartSec = fixedNowSec - 120;

    let capturedLogArgs: readonly string[] = [];
    const watcherChild = createTrackedStubChild(92001);

    const seam = createDarwinCaffeinateSeam({
      whichFn: (bin) => (bin === 'log' || bin === 'caffeinate' ? `/usr/bin/${bin}` : null),
      nowFn: () => fixedNowMs,
      runCommand: async () => ({
        exitCode: 0,
        stdout: `${process.pid} 02:00 /usr/local/bin/goodvibes daemon\n`,
        stderr: '',
        timedOut: false,
      }),
      spawnMonitor: (_bin, args) => {
        capturedLogArgs = [...args];
        return watcherChild.handle;
      },
    });

    // PowerManager.start() runs reapOrphans() before starting sleepEdge -> primes cachedOwnerStartSec from ps etime=
    await seam.reapOrphans?.();
    const stopWatch = seam.onPrepareForSleep!(() => {});
    expect(capturedLogArgs.length).toBeGreaterThan(0);

    const logCmdline = `/usr/bin/log ${capturedLogArgs.join(' ')}`;
    const parsed = extractDarwinSleepWatchOwner(logCmdline);
    expect(parsed).not.toBeNull();
    expect(parsed!.ownerPid).toBe(process.pid);
    expect(parsed!.ownerStartTime).toBe(String(psOwnerStartSec));

    // A sibling daemon running reapOrphanedDarwinSleepWatchers() using ps etime= MUST SPARE this live watcher!
    const killed: number[] = [];
    const reaped = await reapOrphanedDarwinSleepWatchers({
      selfPid: process.pid + 1000,
      listProcesses: async () => [
        { pid: process.pid, args: '/usr/local/bin/goodvibes daemon', startTime: String(psOwnerStartSec) },
        { pid: 92001, args: logCmdline, startTime: String(fixedNowSec) },
      ],
      isAlive: (pid) => pid === process.pid,
      kill: (pid) => { killed.push(pid); },
    });
    expect(reaped).toBe(0);
    expect(killed).toEqual([]);

    // Also verify readDarwinProcessStartEpochSec helper directly
    const directEpoch = await readDarwinProcessStartEpochSec(
      4242,
      async () => ({ exitCode: 0, stdout: '  01-02:03:04 \n', stderr: '', timedOut: false }),
      { nowFn: () => fixedNowMs },
    );
    expect(directEpoch).toBe(fixedNowSec - (86400 + 7200 + 180 + 4));

    await stopWatch();
  });
});
