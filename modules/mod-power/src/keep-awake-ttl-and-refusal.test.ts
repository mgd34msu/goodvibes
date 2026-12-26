import { describe, expect, test } from 'bun:test';
import {
  PowerManager,
  SleepEdgeCoordinator,
  createClockJumpSleepDetector,
  type PowerInhibitClass,
  type PowerInhibitHandle,
  type PowerInhibitStatus,
  type PowerPlatformSeam,
  type PowerTimerApi,
} from './index.ts';

function createControllableTimers(initialNow = 1_700_000_000_000) {
  let currentNow = initialNow;
  let nextId = 1;
  const tasks = new Map<number, { readonly id: number; readonly runAt: number; readonly cb: () => void; cleared: boolean }>();

  const timers: PowerTimerApi = {
    setTimeout: ((cb: () => void, ms?: number) => {
      const id = nextId++;
      tasks.set(id, { id, runAt: currentNow + Math.max(0, ms ?? 0), cb, cleared: false });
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
    pendingCount: () => tasks.size,
    advanceBy: (ms: number) => {
      const target = currentNow + ms;
      while (true) {
        const due = [...tasks.values()]
          .filter((t) => !t.cleared && t.runAt <= target)
          .sort((a, b) => a.runAt - b.runAt || a.id - b.id)[0];
        if (!due) break;
        currentNow = Math.max(currentNow, due.runAt);
        tasks.delete(due.id);
        due.cb();
      }
      currentNow = target;
    },
  };
}

function createCountingSeam(hooks: {
  readonly onInhibit?: () => void;
  readonly onRelease?: () => void;
  readonly refuse?: boolean;
  readonly throwOnInhibit?: boolean;
} = {}): PowerPlatformSeam {
  return {
    platform: hooks.refuse ? 'unavailable (no inhibitor)' : 'linux-logind',
    isAvailable: async () => !hooks.refuse,
    readPowerSource: async () => 'ac',
    inhibit: async (input) => {
      hooks.onInhibit?.();
      if (hooks.throwOnInhibit) {
        throw new Error('inhibit failed');
      }
      if (hooks.refuse) {
        return null;
      }
      const grantedClasses: readonly PowerInhibitClass[] = [...input.classes];
      const handle: PowerInhibitHandle = {
        backend: 'systemd-inhibit',
        grantedClasses,
        deniedClasses: [],
        release: async () => {
          hooks.onRelease?.();
        },
      };
      return handle;
    },
    onPrepareForSleep: () => () => undefined,
  };
}

describe('mod-power', () => {
  test('OS-seam keep-awake releases inhibitor handle and clears active state when lease TTL expires (even if status() is polled at boundary)', async () => {
    const fakeTimers = createControllableTimers(1_700_000_000_000);
    let releaseCount = 0;
    let inhibitCount = 0;
    const emitted: PowerInhibitStatus[] = [];

    const pm = new PowerManager({
      seam: createCountingSeam({
        onInhibit: () => {
          inhibitCount += 1;
        },
        onRelease: () => {
          releaseCount += 1;
        },
      }),
      now: fakeTimers.now,
      timers: fakeTimers.timers,
      enableClockJump: false,
      onStateChanged: (st) => {
        emitted.push(st);
      },
    });
    await pm.start();

    await pm.acquireKeepAwake({ reason: 'Short job', leaseId: 'lease-short', ttlMs: 2_000 });
    await pm.acquireKeepAwake({ reason: 'Long job', leaseId: 'lease-long', ttlMs: 5_000 });
    expect(inhibitCount).toBe(1);
    expect(releaseCount).toBe(0);
    expect(pm.status().active).toBe(true);
    expect(pm.listKeepAwakeLeases()).toHaveLength(2);

    // Advance 2s -> lease-short expires, lease-long still active -> handle stays alive
    fakeTimers.advanceBy(2_000);
    await pm.flush();
    expect(releaseCount).toBe(0);
    expect(pm.status().active).toBe(true);
    expect(pm.listKeepAwakeLeases().map((l) => l.id)).toEqual(['lease-long']);

    // Advance clock to exact expiry of lease-long and poll status() BEFORE timer fires:
    // status() must NOT cancel the expiry timer or swallow onExpired!
    // Pending timers: lease-long expiry timer + powerSourcePollTimer (2 total).
    fakeTimers.setNow(1_700_000_005_000);
    expect(pm.status().leases).toHaveLength(0);
    expect(fakeTimers.pendingCount()).toBe(2);

    // Fire due timer -> OS handle MUST be released, active MUST become false, and powerSourcePollTimer cleared
    fakeTimers.advanceBy(0);
    await pm.flush();
    expect(releaseCount).toBe(1);
    expect(pm.status().active).toBe(false);
    expect(pm.listKeepAwakeLeases()).toHaveLength(0);
    expect(fakeTimers.pendingCount()).toBe(0);
    expect(emitted.at(-1)?.active).toBe(false);

    await pm.dispose();
  });

  test('OS-seam keep-awake normalizes/trims leaseId consistently across acquireKeepAwake() and releaseKeepAwake()', async () => {
    let releaseCount = 0;
    const pm = new PowerManager({
      seam: createCountingSeam({
        onRelease: () => {
          releaseCount += 1;
        },
      }),
      enableClockJump: false,
    });
    await pm.start();

    // Untrimmed leaseId acquired, released with trimmed ID
    await pm.acquireKeepAwake({ reason: 'Spaced job', leaseId: '  spaced-id  ' });
    expect(pm.status().active).toBe(true);
    expect(pm.listKeepAwakeLeases().map((l) => l.id)).toEqual(['spaced-id']);

    const afterRelease = await pm.releaseKeepAwake({ leaseId: 'spaced-id' });
    expect(afterRelease.released).toBe(1);
    expect(afterRelease.status.active).toBe(false);
    expect(releaseCount).toBe(1);
    expect(pm.listKeepAwakeLeases()).toHaveLength(0);

    // Whitespace-only leaseId normalizes to 'operator:manual'
    await pm.acquireKeepAwake({ reason: 'Blank id job', leaseId: '   ' });
    expect(pm.status().active).toBe(true);
    expect(pm.listKeepAwakeLeases().map((l) => l.id)).toEqual(['operator:manual']);

    const afterManualRelease = await pm.releaseKeepAwake({ leaseId: '  operator:manual  ' });
    expect(afterManualRelease.released).toBe(1);
    expect(afterManualRelease.status.active).toBe(false);
    expect(releaseCount).toBe(2);

    // Two overlapping trimmed leases: releasing first preserves handle, releasing second releases handle
    await pm.acquireKeepAwake({ reason: 'Job A', leaseId: '  a  ' });
    await pm.acquireKeepAwake({ reason: 'Job B', leaseId: 'b' });
    expect((await pm.releaseKeepAwake({ leaseId: 'a' })).status.active).toBe(true);
    expect(releaseCount).toBe(2);
    expect((await pm.releaseKeepAwake({ leaseId: '  b  ' })).status.active).toBe(false);
    expect(releaseCount).toBe(3);

    await pm.dispose();
  });

  test('OS-seam refusal or throwing inhibit() reports honest refused state and cleans up timers on dispose()', async () => {
    const fakeTimers = createControllableTimers(1_700_000_000_000);

    // (a) Unavailable / refused seam
    const nonePm = new PowerManager({
      seam: createCountingSeam({ refuse: true }),
      now: fakeTimers.now,
      timers: fakeTimers.timers,
      enableClockJump: false,
    });
    await nonePm.start();

    const refused = await nonePm.acquireKeepAwake({
      reason: 'Unsupported host',
      leaseId: '  refused-lease  ',
      ttlMs: 10_000,
    });
    expect(refused.status.active).toBe(false);
    expect(refused.status.backend).toBe('none');
    expect(refused.status.keepAwake.state).toBe('refused');
    expect(refused.status.keepAwake.note).toContain("can't keep this computer awake");
    await nonePm.dispose();
    expect(fakeTimers.pendingCount()).toBe(0);

    // (b) seam.inhibit() rejects asynchronously -> isolated cleanly, active remains false
    const throwingPm = new PowerManager({
      seam: createCountingSeam({ throwOnInhibit: true }),
      now: fakeTimers.now,
      timers: fakeTimers.timers,
      enableClockJump: false,
    });
    await throwingPm.start();

    const afterThrow = await throwingPm.acquireKeepAwake({
      reason: 'Boom',
      leaseId: '  throw-lease  ',
      ttlMs: 10_000,
    });
    expect(afterThrow.status.active).toBe(false);
    expect(afterThrow.status.keepAwake.state).toBe('refused');
    await throwingPm.dispose();
    expect(fakeTimers.pendingCount()).toBe(0);
  });

  test('[Symmetry] non-finite numeric options in clock-jump detector and SleepEdgeCoordinator fall back to finite defaults', () => {
    const fakeTimers = createControllableTimers(1_700_000_000_000);
    let monoNs = 0n;
    const wakes: number[] = [];

    const detector = createClockJumpSleepDetector({
      intervalMs: Number.NaN,
      jumpThresholdMs: Number.NaN,
      now: fakeTimers.now,
      hrtimeNs: () => monoNs,
      timers: fakeTimers.timers,
      onWake: (ev) => wakes.push(ev.timestamp),
    });

    // With sanitized defaults (5s interval, 15s threshold), a 20s wall jump with 0 monotonic progress triggers wake
    fakeTimers.setNow(1_700_000_020_000);
    const ev = detector.checkNow();
    expect(ev?.kind).toBe('wake');
    expect(wakes).toHaveLength(1);
    detector.stop();

    const coord = new SleepEdgeCoordinator({
      maxListeners: Number.NaN,
      maxHistory: Number.NaN,
      debounceMs: Number.NaN,
      now: fakeTimers.now,
    });
    const unsub = coord.subscribe({});
    expect(coord.getHistory(Number.NaN)).toEqual([]);
    unsub();
  });
});
