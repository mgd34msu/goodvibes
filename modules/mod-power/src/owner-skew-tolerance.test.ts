import { describe, expect, test } from 'bun:test';
import {
  darwinSleepWatchArgs,
  isOwnerDeadOrRecycled,
  reapOrphanedDarwinSleepWatchers,
} from './index.ts';

describe('mod-power ownerStartTime skew tolerance and macOS orphan reaper', () => {
  test('isOwnerDeadOrRecycled applies startTimeSkewTolerance consistently to ownerStartTime while keeping tolerance=0 exact', () => {
    // Tolerance = 2 (macOS ps etime= truncation jitter): +/- 1s and +/- 2s are live, +/- 3s is recycled
    expect(isOwnerDeadOrRecycled({
      ownerPid: 4242,
      isAlive: () => true,
      ownerStartTime: '1700000000',
      liveOwnerStartTime: '1700000001',
      startTimeSkewTolerance: 2,
    })).toBe(false);

    expect(isOwnerDeadOrRecycled({
      ownerPid: 4242,
      isAlive: () => true,
      ownerStartTime: '1700000000',
      liveOwnerStartTime: '1699999998',
      startTimeSkewTolerance: 2,
    })).toBe(false);

    expect(isOwnerDeadOrRecycled({
      ownerPid: 4242,
      isAlive: () => true,
      ownerStartTime: '1700000000',
      liveOwnerStartTime: '1700000003',
      startTimeSkewTolerance: 2,
    })).toBe(true);

    expect(isOwnerDeadOrRecycled({
      ownerPid: 4242,
      isAlive: () => true,
      ownerStartTime: '1700000000',
      liveOwnerStartTime: '1699999997',
      startTimeSkewTolerance: 2,
    })).toBe(true);

    // Tolerance = 0 (Linux /proc/<pid>/stat exact tick comparison): even 1-tick mismatch is recycled
    expect(isOwnerDeadOrRecycled({
      ownerPid: 4242,
      isAlive: () => true,
      ownerStartTime: '1700000000',
      liveOwnerStartTime: '1700000001',
      startTimeSkewTolerance: 0,
    })).toBe(true);

    expect(isOwnerDeadOrRecycled({
      ownerPid: 4242,
      isAlive: () => true,
      ownerStartTime: '1700000000',
      liveOwnerStartTime: '1700000001',
    })).toBe(true);
  });

  test('reapOrphanedDarwinSleepWatchers spares live sibling log stream watcher with +/-1..2s ps etime skew and reaps recycled PID', async () => {
    const killed: number[] = [];
    const siblingArgs = `/usr/bin/log ${darwinSleepWatchArgs(5001, 1_700_000_000).join(' ')}`;
    const recycledArgs = `/usr/bin/log ${darwinSleepWatchArgs(5002, 1_700_000_000).join(' ')}`;

    const reaped = await reapOrphanedDarwinSleepWatchers({
      selfPid: 99_999,
      listProcesses: async () => [
        // Live sibling daemon whose reconstructed ps etime startTime differs by +1s
        { pid: 5001, args: '/usr/local/bin/goodvibes', startTime: '1700000001' },
        { pid: 6001, args: siblingArgs, startTime: '1700000001' },
        // Recycled PID whose live startTime is 10s later (> 2s tolerance)
        { pid: 5002, args: '/usr/bin/other-proc', startTime: '1700000010' },
        { pid: 6002, args: recycledArgs, startTime: '1700000001' },
      ],
      isAlive: (pid) => pid === 5001 || pid === 5002,
      kill: (pid) => { killed.push(pid); },
    });

    expect(reaped).toBe(1);
    expect(killed).toEqual([6002]);
  });
});
