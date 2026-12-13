import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  KeepAwakeLeaseStore,
  PowerManager,
  SleepEdgeCoordinator,
  readLinuxPowerSource,
  type PowerInhibitClass,
  type PowerInhibitHandle,
  type PowerPlatformSeam,
  type PowerSleepEdgeEvent,
  type PowerSourceKind,
  type PowerTimerApi,
} from './index.ts';

interface ScheduledTask {
  readonly id: number;
  readonly runAt: number;
  readonly delayMs: number;
  readonly callback: () => void;
  cleared: boolean;
}

function createControllableTimers(initialNow = 1_700_000_000_000) {
  let currentNow = initialNow;
  let nextId = 1;
  const tasks = new Map<number, ScheduledTask>();

  const timers: PowerTimerApi = {
    setTimeout: ((cb: () => void, ms?: number) => {
      const id = nextId++;
      const delayMs = Math.max(0, ms ?? 0);
      tasks.set(id, {
        id,
        runAt: currentNow + delayMs,
        delayMs,
        callback: cb,
        cleared: false,
      });
      return { id, unref() {} } as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout,
    clearTimeout: ((handle: ReturnType<typeof setTimeout> | undefined) => {
      const id = (handle as unknown as { id?: number } | undefined)?.id;
      if (id !== undefined) {
        const t = tasks.get(id);
        if (t) {
          t.cleared = true;
          tasks.delete(id);
        }
      }
    }) as typeof clearTimeout,
  };

  return {
    timers,
    now: () => currentNow,
    setNow: (ms: number) => {
      currentNow = ms;
    },
    advanceBy: (ms: number) => {
      const target = currentNow + ms;
      while (true) {
        const due = [...tasks.values()]
          .filter((t) => !t.cleared && t.runAt <= target)
          .sort((a, b) => a.runAt - b.runAt || a.id - b.id)[0];
        if (!due) break;
        currentNow = Math.max(currentNow, due.runAt);
        tasks.delete(due.id);
        due.callback();
      }
      currentNow = target;
    },
    /** Fire the earliest scheduled timer right now without advancing `currentNow` (simulates early wakeup / backward NTP step). */
    fireEarliestNow: () => {
      const next = [...tasks.values()]
        .filter((t) => !t.cleared)
        .sort((a, b) => a.runAt - b.runAt || a.id - b.id)[0];
      if (!next) return false;
      tasks.delete(next.id);
      next.callback();
      return true;
    },
    pendingTasks: () => [...tasks.values()].filter((t) => !t.cleared),
  };
}

function createFakeSeam(initialPower: PowerSourceKind = 'ac') {
  let powerSource = initialPower;
  let releaseCount = 0;
  const activeHandles = new Set<PowerInhibitHandle>();
  let inhibitCount = 0;

  const seam: PowerPlatformSeam = {
    platform: 'fake-seam',
    isAvailable: async () => true,
    readPowerSource: async () => powerSource,
    inhibit: async (req) => {
      inhibitCount += 1;
      const handle: PowerInhibitHandle = {
        backend: 'systemd-inhibit',
        grantedClasses: [...req.classes] as readonly PowerInhibitClass[],
        deniedClasses: [],
        release: async () => {
          if (activeHandles.delete(handle)) releaseCount += 1;
        },
        releaseNow: () => {
          if (activeHandles.delete(handle)) releaseCount += 1;
        },
      };
      activeHandles.add(handle);
      return handle;
    },
  };

  return {
    seam,
    setPowerSource: (p: PowerSourceKind) => {
      powerSource = p;
    },
    activeHandles,
    getInhibitCount: () => inhibitCount,
    getReleaseCount: () => releaseCount,
  };
}

describe('mod-power R1 burn-down regressions', () => {
  test('[P1-3] work cap releases OS inhibitor for activeTurns, does not re-acquire, sets capExpired, and recovers on drain or fresh work', async () => {
    const fakeSeam = createFakeSeam('ac');
    const fakeTimers = createControllableTimers(1_700_000_000_000);

    const mgr = new PowerManager({
      seam: fakeSeam.seam,
      timers: fakeTimers.timers,
      now: fakeTimers.now,
      policy: { workInhibitMaxMinutes: 10 },
      enableClockJump: false,
      registerProcessExitHooks: () => () => undefined,
    });
    await mgr.start();

    // Start an anonymous activeTurns signal
    await mgr.setWorkSignal({ signal: 'activeTurns', action: 'set', count: 1, reason: 'stuck agent turn' });
    expect(mgr.status().work.held).toBe(true);
    expect(mgr.status().work.capExpired).toBe(false);
    expect(fakeSeam.activeHandles.size).toBe(1);
    expect(fakeSeam.getInhibitCount()).toBe(1);

    // Advance past 10m cap -> releases OS inhibitor and does NOT immediately re-acquire!
    fakeTimers.advanceBy(10 * 60_000);
    await mgr.flush();

    const cappedStatus = mgr.status();
    expect(cappedStatus.work.held).toBe(false);
    expect(cappedStatus.work.capExpired).toBe(true);
    expect(cappedStatus.active).toBe(false);
    expect(fakeSeam.activeHandles.size).toBe(0);
    expect(fakeSeam.getInhibitCount()).toBe(1);
    expect(fakeSeam.getReleaseCount()).toBe(1);

    // Draining activeTurns clears capExpired
    await mgr.setWorkSignal({ signal: 'activeTurns', action: 'decrement' });
    expect(mgr.status().work.capExpired).toBe(false);

    // Keyed work signal also caps cleanly after workInhibitMaxMinutes
    await mgr.setWorkSignal({ signal: 'activeClusterWork', action: 'increment', id: 'job-1', reason: 'stuck cluster job' });
    expect(mgr.status().work.held).toBe(true);
    expect(fakeSeam.getInhibitCount()).toBe(2);

    fakeTimers.advanceBy(10 * 60_000);
    await mgr.flush();
    expect(mgr.status().work.held).toBe(false);
    expect(mgr.status().work.capExpired).toBe(true);
    expect(fakeSeam.getInhibitCount()).toBe(2);

    // A fresh increment on a new key re-acquires for fresh work
    await mgr.setWorkSignal({ signal: 'activeClusterWork', action: 'increment', id: 'job-2', reason: 'fresh cluster job' });
    expect(mgr.status().work.held).toBe(true);
    expect(fakeSeam.getInhibitCount()).toBe(3);

    await mgr.dispose();
  });

  test('[P1-4] KeepAwakeLeaseStore re-arms expiry timer on early wakeup or backward clock step and expires lease once now >= expiresAt', () => {
    const fakeTimers = createControllableTimers(1_700_000_000_000);
    const expiredBatches: Array<readonly string[]> = [];

    const store = new KeepAwakeLeaseStore({
      now: fakeTimers.now,
      timers: fakeTimers.timers,
      onExpired: (ids) => {
        expiredBatches.push(ids);
      },
    });

    const lease = store.acquire({ leaseId: 'early-1', ttlMs: 10_000 });
    expect(lease.expiresAt).toBe(1_700_000_010_000);
    expect(fakeTimers.pendingTasks()).toHaveLength(1);

    // Simulate backward clock step (-5s) + early timer firing before expiresAt
    fakeTimers.setNow(1_699_999_995_000);
    expect(fakeTimers.fireEarliestNow()).toBe(true);

    // Lease MUST still exist, onExpired MUST NOT have fired, and timer MUST have re-armed with remaining >= 1ms
    expect(store.list()).toHaveLength(1);
    expect(expiredBatches).toHaveLength(0);
    const rearmed = fakeTimers.pendingTasks();
    expect(rearmed).toHaveLength(1);
    expect(rearmed[0]!.delayMs).toBe(15_000);

    // Advance past expiresAt -> re-armed timer fires and expires the lease
    fakeTimers.advanceBy(15_000);
    expect(store.list()).toHaveLength(0);
    expect(expiredBatches).toEqual([['early-1']]);
    expect(fakeTimers.pendingTasks()).toHaveLength(0);

    store.dispose();
  });

  test('[P1-5] SleepEdgeCoordinator attaches jumpMs on OS wake (both delayed and back-to-back with clock jump) without double-emitting', async () => {
    let wallMs = 1_700_000_000_000;
    let monoNs = 0n;
    const fakeTimers = createControllableTimers(wallMs);
    let sleepCb: ((sleeping: boolean, source?: 'dbus' | 'log-stream') => void) | undefined;

    const coord = new SleepEdgeCoordinator({
      seam: {
        onPrepareForSleep: (cb) => {
          sleepCb = cb;
          return () => {
            sleepCb = undefined;
          };
        },
      },
      enableClockJump: true,
      clockJumpIntervalMs: 5_000,
      clockJumpThresholdMs: 15_000,
      debounceMs: 2_000,
      now: () => wallMs,
      hrtimeNs: () => monoNs,
      timers: fakeTimers.timers,
    });

    const wakeEvents: PowerSleepEdgeEvent[] = [];
    coord.subscribe({
      onWake: (ev) => {
        wakeEvents.push(ev);
      },
    });
    coord.start();

    // Case 1: PrepareForSleep(true) -> advance wall clock 600_000ms -> PrepareForSleep(false)
    sleepCb!(true, 'dbus');
    wallMs += 600_000;
    sleepCb!(false, 'dbus');
    await coord.flush();

    expect(wakeEvents).toHaveLength(1);
    expect(wakeEvents[0]).toEqual({
      kind: 'wake',
      timestamp: 1_700_000_600_000,
      source: 'dbus',
      jumpMs: 600_000,
    });

    // Next clock-jump sample right after OS wake must NOT double-emit
    expect(coord.checkClockJumpNow()).toBeNull();
    expect(wakeEvents).toHaveLength(1);

    // Case 2: Wall/monotonic jump happens BEFORE back-to-back PrepareForSleep(true) + PrepareForSleep(false)
    wallMs += 300_000; // mono stays paused -> 300_000ms divergence
    sleepCb!(true, 'dbus');
    sleepCb!(false, 'dbus');
    await coord.flush();

    expect(wakeEvents).toHaveLength(2);
    expect(wakeEvents[1]).toEqual({
      kind: 'wake',
      timestamp: 1_700_000_900_000,
      source: 'dbus',
      jumpMs: 300_000,
    });
    expect(coord.checkClockJumpNow()).toBeNull();

    coord.stop();
  });

  test('[P2-7] synchronous onWatcherOff during onPrepareForSleep leaves osWatcherActive === false', () => {
    const coord = new SleepEdgeCoordinator({
      seam: {
        onPrepareForSleep: (_cb, onWatcherOff) => {
          onWatcherOff?.('No D-Bus monitor binary installed');
          return () => {};
        },
      },
      enableClockJump: false,
    });

    coord.start();
    const st = coord.getStatus();
    expect(st.osWatcherActive).toBe(false);
    expect(st.watching).toBe(false);
    expect(st.note).toBe('No D-Bus monitor binary installed');
    coord.stop();
  });

  test('[P3-1] readLinuxPowerSource skips scope=Device peripheral batteries and keeps scope=System / absent scope batteries', () => {
    const root = mkdtempSync(join(tmpdir(), 'gv-power-sysfs-'));
    try {
      // Desktop with wireless mouse battery (scope=Device) and no Mains -> 'unknown', NOT 'battery'
      const mouseOnlyDir = join(root, 'mouse-only');
      const mouseBatt = join(mouseOnlyDir, 'hidpp_battery_0');
      mkdirSync(mouseBatt, { recursive: true });
      writeFileSync(join(mouseBatt, 'type'), 'Battery\n');
      writeFileSync(join(mouseBatt, 'scope'), 'Device\n');
      expect(readLinuxPowerSource(mouseOnlyDir)).toBe('unknown');

      // Laptop with explicit scope=System -> 'battery'
      const sysBattDir = join(root, 'sys-batt');
      const bat0 = join(sysBattDir, 'BAT0');
      mkdirSync(bat0, { recursive: true });
      writeFileSync(join(bat0, 'type'), 'Battery\n');
      writeFileSync(join(bat0, 'scope'), 'System\n');
      expect(readLinuxPowerSource(sysBattDir)).toBe('battery');

      // Laptop with absent scope file -> 'battery'
      const absentScopeDir = join(root, 'absent-scope');
      const bat1 = join(absentScopeDir, 'BAT1');
      mkdirSync(bat1, { recursive: true });
      writeFileSync(join(bat1, 'type'), 'Battery\n');
      expect(readLinuxPowerSource(absentScopeDir)).toBe('battery');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('[P3-2] honest keepAwake.state on mode=off and battery pause, releaseKeepAwake({ all: false }) no-op, and clamped/re-armed workInhibitMaxMinutes', async () => {
    const fakeSeam = createFakeSeam('ac');
    const fakeTimers = createControllableTimers(1_700_000_000_000);

    const mgr = new PowerManager({
      seam: fakeSeam.seam,
      timers: fakeTimers.timers,
      now: fakeTimers.now,
      policy: { workInhibitMaxMinutes: 99_999 },
      enableClockJump: false,
      registerProcessExitHooks: () => () => undefined,
    });
    await mgr.start();

    // 1. Clamping workInhibitMaxMinutes to 1..1440
    expect(mgr.getPolicy().workInhibitMaxMinutes).toBe(1_440);
    await mgr.setPolicy({ workInhibitMaxMinutes: 0 });
    expect(mgr.getPolicy().workInhibitMaxMinutes).toBe(1);
    await mgr.setPolicy({ workInhibitMaxMinutes: 180 });
    expect(mgr.getPolicy().workInhibitMaxMinutes).toBe(180);

    // 2. Re-arming workCapTimer inside setPolicy while workHandle is held
    await mgr.setWorkSignal({ signal: 'activeTurns', action: 'set', count: 1 });
    expect(mgr.status().work.held).toBe(true);
    fakeTimers.advanceBy(2 * 60_000);
    await mgr.setPolicy({ workInhibitMaxMinutes: 5 });
    // Only 3 more minutes remain (2m already elapsed out of new 5m cap)
    fakeTimers.advanceBy(3 * 60_000);
    await mgr.flush();
    expect(mgr.status().work.held).toBe(false);
    expect(mgr.status().work.capExpired).toBe(true);

    // Clear work
    await mgr.setWorkSignal({ signal: 'activeTurns', action: 'set', count: 0 });

    // 3. releaseKeepAwake({ all: false }) without leaseId must NOT clear active leases
    await mgr.acquireKeepAwake({ leaseId: 'l1', ttlMs: 60_000 });
    await mgr.acquireKeepAwake({ leaseId: 'l2', ttlMs: 60_000 });
    const noopRes = await mgr.releaseKeepAwake({ all: false });
    expect(noopRes.released).toBe(0);
    expect(mgr.listKeepAwakeLeases()).toHaveLength(2);

    // 4. Battery pause reports keepAwake.state === 'paused' (NOT 'refused')
    fakeSeam.setPowerSource('battery');
    await mgr.setPolicy({ allowOnBattery: false });
    const battSt = mgr.status();
    expect(battSt.blockedByBattery).toBe(true);
    expect(battSt.keepAwake.state).toBe('paused');
    expect(battSt.keepAwake.state).not.toBe('refused');

    // 5. mode === 'off' gates keepAwakeActiveDemand and reports keepAwake.state === 'off' (NOT 'refused')
    fakeSeam.setPowerSource('ac');
    await mgr.setPolicy({ mode: 'off' });
    const offSt = mgr.status();
    expect(offSt.keepAwake.enabled).toBe(false);
    expect(offSt.keepAwake.state).toBe('off');
    expect(offSt.keepAwake.state).not.toBe('refused');

    await mgr.dispose();
  });
});
