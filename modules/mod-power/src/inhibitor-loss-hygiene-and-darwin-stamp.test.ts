import { describe, expect, test } from 'bun:test';
import {
  PowerManager,
  createDarwinCaffeinateSeam,
  createLinuxLogindSeam,
  extractDarwinSleepWatchOwner,
  reapOrphanedDarwinSleepWatchers,
  type PowerChildHandle,
} from './index.ts';

interface ControllablePowerChild {
  readonly handle: PowerChildHandle;
  readonly kills: Array<NodeJS.Signals | undefined>;
  readonly stdinEndCalls: () => number;
  readonly resolveExit: (code: number) => void;
}

function createControllablePowerChild(pid: number, autoExitOnKill = false): ControllablePowerChild {
  let resolveExitFn!: (code: number) => void;
  const exited = new Promise<number>((res) => {
    resolveExitFn = res;
  });
  let endCalls = 0;
  const kills: Array<NodeJS.Signals | undefined> = [];
  let exitedFlag = false;

  const resolveExit = (code: number): void => {
    if (exitedFlag) return;
    exitedFlag = true;
    resolveExitFn(code);
  };

  const handle: PowerChildHandle = {
    pid,
    exited,
    stdin: {
      write: () => 0,
      end: () => {
        endCalls += 1;
      },
    },
    kill: (signal?: NodeJS.Signals) => {
      kills.push(signal);
      if (autoExitOnKill) {
        resolveExit(0);
      }
    },
  };

  return {
    handle,
    kills,
    stdinEndCalls: () => endCalls,
    resolveExit,
  };
}

async function flushMicrotasks(turns = 10): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

describe('mod-power inhibitor loss teardown, stdin FD hygiene, and macOS ownerStartSec stamping', () => {
  test('Linux partial inhibitor loss deduplicates sibling teardown and PowerManager.stop() awaits complete sibling exit before unregistering exit hooks', async () => {
    const spawned: ControllablePowerChild[] = [];
    let nextPid = 7100;

    const seam = createLinuxLogindSeam({
      whichFn: (bin) => (bin === 'systemd-inhibit' ? '/usr/bin/systemd-inhibit' : null),
      runCommand: async () => ({ exitCode: 0, stdout: '', stderr: '', timedOut: false }),
      startProbeMs: 0,
      spawnInhibitor: () => {
        const child = createControllablePowerChild(nextPid++, false);
        spawned.push(child);
        return child.handle;
      },
    });

    let exitHooksUnregistered = false;
    const pm = new PowerManager({
      seam,
      policy: { mode: 'while-active', inhibitMode: 'block', allowOnBattery: true },
      enableClockJump: false,
      registerProcessExitHooks: () => () => {
        exitHooksUnregistered = true;
      },
    });

    await pm.start();
    await pm.setWorkSignal({ signal: 'activeTurns', action: 'set', count: 1, reason: 'multi-class test' });

    // Multi-class inhibitor spawns at least 2 children (idle + sleep)
    expect(spawned.length).toBeGreaterThanOrEqual(2);
    const childA = spawned[0]!;
    const childB = spawned[1]!;

    // First child exits unexpectedly -> markLost triggers graceful sibling teardown of childB
    childA.resolveExit(1);
    await flushMicrotasks();

    // Sibling childB received SIGTERM, but has NOT exited yet
    expect(childB.kills).toContain('SIGTERM');

    // Immediately call PowerManager.stop() while sibling teardown is still in flight
    let stopCompleted = false;
    const stopP = pm.stop().then(() => {
      stopCompleted = true;
    });
    await flushMicrotasks();

    // stop() MUST wait for sibling childB teardown to finish, and exit hooks MUST stay registered until then!
    expect(stopCompleted).toBe(false);
    expect(exitHooksUnregistered).toBe(false);

    // Calling stop() / dispose() concurrently also waits without sending duplicate SIGTERMs
    const killsBefore = childB.kills.length;
    const disposeP = pm.dispose();
    await flushMicrotasks();
    expect(childB.kills.length).toBe(killsBefore);
    expect(stopCompleted).toBe(false);

    // Once sibling childB finishes exiting, stop() and dispose() settle and exit hooks unregister cleanly
    childB.resolveExit(0);
    await Promise.all([stopP, disposeP]);
    expect(stopCompleted).toBe(true);
    expect(exitHooksUnregistered).toBe(true);
  });

  test('Linux handle.release() reuses markLost teardown promise without duplicate stopAllGracefully', async () => {
    const spawned: ControllablePowerChild[] = [];
    let nextPid = 7200;

    const seam = createLinuxLogindSeam({
      whichFn: (bin) => (bin === 'systemd-inhibit' ? '/usr/bin/systemd-inhibit' : null),
      runCommand: async () => ({ exitCode: 0, stdout: '', stderr: '', timedOut: false }),
      startProbeMs: 0,
      spawnInhibitor: () => {
        const child = createControllablePowerChild(nextPid++, false);
        spawned.push(child);
        return child.handle;
      },
    });

    const handle = await seam.inhibit({
      classes: ['idle', 'sleep'],
      who: 'GoodVibes test',
      why: 'dedup release',
      mode: 'block',
    });
    expect(handle).not.toBeNull();
    expect(spawned).toHaveLength(2);

    // Child 0 exits unexpectedly -> starts single teardown of sibling child 1
    spawned[0]!.resolveExit(1);
    await flushMicrotasks();
    expect(spawned[1]!.kills).toEqual(['SIGTERM']);

    // Calling handle.release() returns the SAME in-flight promise without a second SIGTERM
    let released = false;
    const relP = handle!.release().then(() => { released = true; });
    await flushMicrotasks();
    expect(released).toBe(false);
    expect(spawned[1]!.kills).toEqual(['SIGTERM']);

    spawned[1]!.resolveExit(0);
    await relP;
    expect(released).toBe(true);
  });

  test('Linux systemd-inhibit explicitly closes parent stdin pipe FD on both early probe exit and unexpected later exit', async () => {
    const earlyChild = createControllablePowerChild(7301, false);
    const liveChild = createControllablePowerChild(7302, false);
    let callIdx = 0;

    const seam = createLinuxLogindSeam({
      whichFn: (bin) => (bin === 'systemd-inhibit' ? '/usr/bin/systemd-inhibit' : null),
      runCommand: async () => ({ exitCode: 0, stdout: '', stderr: '', timedOut: false }),
      startProbeMs: 50,
      spawnInhibitor: () => {
        callIdx += 1;
        if (callIdx === 1) {
          // Simulate immediate polkit denial exit during start probe
          queueMicrotask(() => earlyChild.resolveExit(1));
          return earlyChild.handle;
        }
        return liveChild.handle;
      },
    });

    const handle = await seam.inhibit({
      classes: ['handle-lid-switch', 'idle'],
      who: 'GoodVibes test',
      why: 'fd hygiene',
      mode: 'block',
    });
    expect(handle).not.toBeNull();
    expect(handle!.deniedClasses).toEqual(['handle-lid-switch']);
    expect(handle!.grantedClasses).toEqual(['idle']);

    // Early-exited child's parent stdin pipe FD MUST already be closed
    expect(earlyChild.stdinEndCalls()).toBeGreaterThanOrEqual(1);

    // Unexpected post-probe exit of liveChild MUST also close parent stdin pipe FD
    expect(liveChild.stdinEndCalls()).toBe(0);
    liveChild.resolveExit(137);
    await flushMicrotasks();
    expect(liveChild.stdinEndCalls()).toBeGreaterThanOrEqual(1);
  });

  test('macOS onPrepareForSleep embeds ownerStartSec in log stream predicate for deterministic PID-recycling detection', async () => {
    let capturedArgs: readonly string[] = [];
    const watcherChild = createControllablePowerChild(7401, true);

    const seam = createDarwinCaffeinateSeam({
      whichFn: (bin) => (bin === 'log' ? '/usr/bin/log' : null),
      spawnMonitor: (_bin, args) => {
        capturedArgs = [...args];
        return watcherChild.handle;
      },
    });

    const expectedStartSec = Math.max(0, Math.floor(Date.now() / 1000 - process.uptime()));
    expect(seam.onPrepareForSleep).toBeDefined();
    const stopWatch = seam.onPrepareForSleep!(() => {});
    expect(capturedArgs.length).toBeGreaterThan(0);

    const joined = `/usr/bin/log ${capturedArgs.join(' ')}`;
    const parsed = extractDarwinSleepWatchOwner(joined);
    expect(parsed).not.toBeNull();
    expect(parsed!.ownerPid).toBe(process.pid);
    expect(parsed!.ownerStartTime).toBeDefined();
    const stampedSec = Number(parsed!.ownerStartTime);
    expect(Math.abs(stampedSec - expectedStartSec)).toBeLessThanOrEqual(2);

    // Verify orphan reaper detects a recycled PID even when ps falls back to 2-column output (no child startTime)
    const killed: number[] = [];
    const oldStampArgs = joined.replace(
      `GoodvibesSleepWatchOwner${process.pid}:${parsed!.ownerStartTime}`,
      'GoodvibesSleepWatchOwner8888:1700000000',
    );
    const reaped = await reapOrphanedDarwinSleepWatchers({
      selfPid: 99999,
      listProcesses: async () => [
        { pid: 8888, args: '/usr/bin/other-proc', startTime: '1700000100' },
        // Deliberately omit child `startTime` (2-column ps fallback) so detection relies on embedded ownerStartSec
        { pid: 7402, args: oldStampArgs },
      ],
      isAlive: (pid) => pid === 8888,
      kill: (pid) => { killed.push(pid); },
    });
    expect(reaped).toBe(1);
    expect(killed).toEqual([7402]);

    await stopWatch();
  });
});
