import { describe, expect, test } from 'bun:test';
import {
  PowerManager,
  type PowerInhibitClass,
  type PowerInhibitHandle,
  type PowerInhibitMode,
  type PowerInhibitStatus,
  type PowerPlatformSeam,
  type PowerTimerApi,
} from './index.ts';

interface ScheduledTimer {
  readonly id: number;
  readonly fn: () => void;
  readonly delayMs: number;
  cleared: boolean;
}

function createFakeTimers(): {
  readonly timers: PowerTimerApi;
  readonly scheduled: ScheduledTimer[];
  fireAllActive: () => number;
  activeCount: () => number;
} {
  let nextId = 1;
  const scheduled: ScheduledTimer[] = [];
  const timers: PowerTimerApi = {
    setTimeout: ((fn: () => void, delayMs?: number) => {
      const entry: ScheduledTimer = {
        id: nextId++,
        fn,
        delayMs: delayMs ?? 0,
        cleared: false,
      };
      scheduled.push(entry);
      return entry as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout,
    clearTimeout: ((handle: ReturnType<typeof setTimeout> | undefined) => {
      const entry = handle as unknown as ScheduledTimer | undefined;
      if (entry) entry.cleared = true;
    }) as typeof clearTimeout,
  };
  return {
    timers,
    scheduled,
    fireAllActive: () => {
      const pending = scheduled.filter((t) => !t.cleared);
      for (const t of pending) {
        t.cleared = true;
        t.fn();
      }
      return pending.length;
    },
    activeCount: () => scheduled.filter((t) => !t.cleared).length,
  };
}

describe('mod-power R8 burn-down regressions', () => {
  test('[P3-2] releaseAllHoldsNow() invokes releaseNow() on both handles and resets *HandleMode cleanly', async () => {
    const fixedNow = 1_700_000_000_000;
    const inhibitCalls: Array<{ readonly who: string; readonly mode: PowerInhibitMode }> = [];
    let workReleaseNowCount = 0;
    let keepAwakeReleaseNowCount = 0;

    const seam: PowerPlatformSeam = {
      platform: 'linux-logind',
      isAvailable: async () => true,
      readPowerSource: async () => 'ac',
      inhibit: async (options) => {
        const mode: PowerInhibitMode = options.mode ?? 'block';
        inhibitCalls.push({ who: options.who, mode });
        const grantedClasses: readonly PowerInhibitClass[] = [...options.classes];
        const isWork = options.who.includes('work');
        const handle: PowerInhibitHandle = {
          backend: 'systemd-inhibit',
          grantedClasses,
          deniedClasses: [],
          release: async () => undefined,
          releaseNow: () => {
            if (isWork) workReleaseNowCount += 1;
            else keepAwakeReleaseNowCount += 1;
          },
        };
        return handle;
      },
      onPrepareForSleep: () => () => undefined,
    };

    const pmSeam = new PowerManager({
      seam,
      policy: { mode: 'while-active', inhibitMode: 'block' },
      now: () => fixedNow,
      enableClockJump: false,
    });
    await pmSeam.start();

    await pmSeam.setWorkSignal({ signal: 'activeTurns', action: 'set', count: 1, reason: 'agent turn' });
    await pmSeam.acquireKeepAwake({ leaseId: 'remote-1', reason: 'remote session', ttlMs: 60_000 });
    expect(pmSeam.status().work.held).toBe(true);
    expect(pmSeam.status().keepAwake.held).toBe(true);
    expect(inhibitCalls).toEqual([
      { who: 'GoodVibes work', mode: 'block' },
      { who: 'GoodVibes keep-awake', mode: 'block' },
    ]);

    pmSeam.releaseAllHoldsNow();
    expect(workReleaseNowCount).toBe(1);
    expect(keepAwakeReleaseNowCount).toBe(1);
    expect(pmSeam.status().work.held).toBe(false);
    expect(pmSeam.status().keepAwake.held).toBe(false);
    expect(pmSeam.listKeepAwakeLeases()).toHaveLength(1);

    // Reconcile after switching inhibitMode to 'delay' re-acquires cleanly in 'delay' mode
    await pmSeam.setPolicy({ inhibitMode: 'delay' });
    expect(pmSeam.status().work.held).toBe(true);
    expect(pmSeam.status().keepAwake.held).toBe(true);
    expect(inhibitCalls).toEqual([
      { who: 'GoodVibes work', mode: 'block' },
      { who: 'GoodVibes keep-awake', mode: 'block' },
      { who: 'GoodVibes work', mode: 'delay' },
      { who: 'GoodVibes keep-awake', mode: 'delay' },
    ]);

    await pmSeam.dispose();
  });

  test('[P3-3] acquiring a new keep-awake lease at expiry boundary of another lease reuses live OS handle with zero release/re-inhibit or active:false flicker', async () => {
    let nowMs = 10_000;
    const fake = createFakeTimers();
    let inhibitCount = 0;
    let releaseCount = 0;
    const emitted: PowerInhibitStatus[] = [];

    const seam: PowerPlatformSeam = {
      platform: 'linux-logind',
      isAvailable: async () => true,
      readPowerSource: async () => 'ac',
      inhibit: async (options) => {
        inhibitCount += 1;
        return {
          backend: 'systemd-inhibit',
          grantedClasses: [...options.classes],
          deniedClasses: [],
          release: async () => {
            releaseCount += 1;
          },
        };
      },
      onPrepareForSleep: () => () => undefined,
    };

    const pm = new PowerManager({
      seam,
      now: () => nowMs,
      timers: fake.timers,
      enableClockJump: false,
      onStateChanged: (st) => {
        emitted.push(st);
      },
    });
    await pm.start();

    // 1. Acquire lease-a at t=10_000 (ttl=5_000 -> expires at t=15_000)
    const first = await pm.acquireKeepAwake({ reason: 'Job A', leaseId: 'lease-a', ttlMs: 5_000 });
    expect(first.status.active).toBe(true);
    expect(first.status.reason).toBe('Job A');
    expect(inhibitCount).toBe(1);
    expect(releaseCount).toBe(0);

    // 2. Advance clock right to expiry boundary (t=15_000) and acquire lease-b
    nowMs = 15_000;
    emitted.length = 0;
    const second = await pm.acquireKeepAwake({ reason: 'Job B', leaseId: 'lease-b', ttlMs: 5_000 });
    await pm.flush();

    // Handle #1 MUST be reused cleanly: ZERO releases, ZERO re-inhibits, ZERO active:false flicker!
    expect(inhibitCount).toBe(1);
    expect(releaseCount).toBe(0);
    expect(emitted.some((st) => st.active === false)).toBe(false);
    expect(second.status.active).toBe(true);
    expect(second.status.reason).toBe('Job B');
    expect(second.status.leases.map((l) => l.id)).toEqual(['lease-b']);

    // 3. Multi-lease boundary: add lease-d (ttl=10_000 -> expires at t=25_000), advance to t=20_000 (lease-b expires),
    //    acquire lease-e -> still ZERO release/re-inhibit and ZERO active:false flicker
    await pm.acquireKeepAwake({ reason: 'Job D', leaseId: 'lease-d', ttlMs: 10_000 });
    nowMs = 20_000;
    emitted.length = 0;
    const fifth = await pm.acquireKeepAwake({ reason: 'Job E', leaseId: 'lease-e', ttlMs: 10_000 });
    await pm.flush();
    expect(inhibitCount).toBe(1);
    expect(releaseCount).toBe(0);
    expect(emitted.some((st) => st.active === false)).toBe(false);
    expect(fifth.status.active).toBe(true);
    expect(fifth.status.reason).toBe('Job E');
    expect(fifth.status.leases.map((l) => l.id)).toEqual(['lease-d', 'lease-e']);

    // 4. Inverse check: when ALL remaining leases expire via timer with NO replacement,
    //    handle IS released and active:false IS emitted cleanly!
    nowMs = 30_000;
    emitted.length = 0;
    fake.fireAllActive();
    await pm.flush();

    expect(releaseCount).toBe(1);
    expect(pm.status().active).toBe(false);
    expect(pm.status().reason).toBeUndefined();
    expect(pm.status().acquiredAt).toBeUndefined();
    expect(pm.status().leases).toEqual([]);
    expect(emitted.at(-1)?.active).toBe(false);

    await pm.dispose();
  });
});
