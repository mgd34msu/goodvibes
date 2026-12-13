import { describe, expect, test } from 'bun:test';
import {
  PowerManager,
  type PowerInhibitClass,
  type PowerInhibitHandle,
  type PowerPlatformSeam,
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
  };
}

interface ControllableHandle extends PowerInhibitHandle {
  readonly id: number;
  readonly who: string;
  readonly simulateLost: () => void;
}

function createLossTestableSeam(initialPower: PowerSourceKind = 'ac') {
  const powerSource = initialPower;
  const activeHandles = new Set<ControllableHandle>();
  const createdHandles: ControllableHandle[] = [];
  let seq = 0;

  const seam: PowerPlatformSeam = {
    platform: 'fake-loss-seam',
    isAvailable: async () => true,
    readPowerSource: async () => powerSource,
    inhibit: async (req) => {
      const id = ++seq;
      const lossListeners = new Set<() => void>();
      const handle: ControllableHandle = {
        id,
        who: req.who,
        backend: 'systemd-inhibit',
        grantedClasses: [...req.classes] as readonly PowerInhibitClass[],
        deniedClasses: [],
        release: async () => {
          activeHandles.delete(handle);
        },
        releaseNow: () => {
          activeHandles.delete(handle);
        },
        onLost: (cb) => {
          lossListeners.add(cb);
        },
        simulateLost: () => {
          activeHandles.delete(handle);
          for (const cb of [...lossListeners]) cb();
        },
      };
      activeHandles.add(handle);
      createdHandles.push(handle);
      return handle;
    },
  };

  return {
    seam,
    activeHandles,
    createdHandles,
    latestFor: (who: string) => [...createdHandles].reverse().find((h) => h.who === who),
  };
}

describe('mod-power R2 burn-down regressions', () => {
  test('[P2-2] automatically re-acquires lost OS inhibitor for work & keep-awake while bounding rapid crash loops', async () => {
    const fakeSeam = createLossTestableSeam('ac');
    const fakeTimers = createControllableTimers(1_700_000_000_000);

    const mgr = new PowerManager({
      seam: fakeSeam.seam,
      timers: fakeTimers.timers,
      now: fakeTimers.now,
      enableClockJump: false,
      registerProcessExitHooks: () => () => undefined,
    });
    await mgr.start();

    // 1. Work inhibitor unexpected loss -> automatically re-acquired
    await mgr.setWorkSignal({ signal: 'activeTurns', action: 'increment', id: 'turn-1', reason: 'running turn' });
    const firstWork = fakeSeam.latestFor('GoodVibes work');
    expect(firstWork).toBeDefined();
    expect(mgr.status().work.held).toBe(true);

    firstWork!.simulateLost();
    await mgr.flush();

    const secondWork = fakeSeam.latestFor('GoodVibes work');
    expect(secondWork).toBeDefined();
    expect(secondWork!.id).not.toBe(firstWork!.id);
    expect(mgr.status().work.held).toBe(true);
    expect(fakeSeam.activeHandles.has(secondWork!)).toBe(true);

    // 2. Keep-awake inhibitor unexpected loss -> automatically re-acquired
    await mgr.setKeepAwake(true, { persist: false });
    const firstKa = fakeSeam.latestFor('GoodVibes keep-awake');
    expect(firstKa).toBeDefined();
    expect(mgr.status().keepAwake.held).toBe(true);

    firstKa!.simulateLost();
    await mgr.flush();

    const secondKa = fakeSeam.latestFor('GoodVibes keep-awake');
    expect(secondKa).toBeDefined();
    expect(secondKa!.id).not.toBe(firstKa!.id);
    expect(mgr.status().keepAwake.held).toBe(true);
    expect(fakeSeam.activeHandles.has(secondKa!)).toBe(true);

    // 3. Rapid crash loop is bounded at 3 retries (4th rapid loss stops spinning)
    // We already had 1 rapid work loss above; trigger 2 more rapid losses (total 3 -> still re-acquires)
    fakeTimers.advanceBy(1_000);
    fakeSeam.latestFor('GoodVibes work')!.simulateLost();
    await mgr.flush();
    expect(mgr.status().work.held).toBe(true);

    fakeTimers.advanceBy(1_000);
    fakeSeam.latestFor('GoodVibes work')!.simulateLost();
    await mgr.flush();
    expect(mgr.status().work.held).toBe(true);
    const workCountBeforeCap = fakeSeam.createdHandles.filter((h) => h.who === 'GoodVibes work').length;
    expect(workCountBeforeCap).toBe(4); // initial + 3 re-acquires

    // 4th rapid loss within window -> does NOT re-acquire infinitely
    fakeTimers.advanceBy(1_000);
    fakeSeam.latestFor('GoodVibes work')!.simulateLost();
    await mgr.flush();
    expect(mgr.status().work.held).toBe(false);
    expect(fakeSeam.createdHandles.filter((h) => h.who === 'GoodVibes work').length).toBe(4);

    // 4. Dropping demand resets loss budget so future work recovers cleanly
    await mgr.setWorkSignal({ signal: 'activeTurns', action: 'decrement', id: 'turn-1' });
    await mgr.setWorkSignal({ signal: 'activeTurns', action: 'increment', id: 'turn-2', reason: 'fresh turn' });
    expect(mgr.status().work.held).toBe(true);
    const recoveredWork = fakeSeam.latestFor('GoodVibes work')!;
    recoveredWork.simulateLost();
    await mgr.flush();
    expect(mgr.status().work.held).toBe(true);
    expect(fakeSeam.latestFor('GoodVibes work')!.id).not.toBe(recoveredWork.id);

    await mgr.dispose();
  });

  test('[P3-1] work.capExpiresAt is anchored to earliestUncappedStartedAt instead of workHeldSince', async () => {
    const t0 = 1_700_000_000_000;
    const min = 60_000;
    const fakeSeam = createLossTestableSeam('ac');
    const fakeTimers = createControllableTimers(t0);

    const mgr = new PowerManager({
      seam: fakeSeam.seam,
      timers: fakeTimers.timers,
      now: fakeTimers.now,
      policy: { workInhibitMaxMinutes: 10 },
      enableClockJump: false,
      registerProcessExitHooks: () => () => undefined,
    });
    await mgr.start();

    // Turn A starts at t = 0 with 10m cap -> capExpiresAt === t0 + 10m
    await mgr.setWorkSignal({ signal: 'activeTurns', action: 'increment', id: 'turn-A', reason: 'turn A' });
    expect(mgr.status().work.held).toBe(true);
    expect(mgr.status().work.capExpiresAt).toBe(t0 + 10 * min);

    // Turn B starts at t = 5m -> earliest uncapped is still Turn A (t = 0) -> capExpiresAt === t0 + 10m
    fakeTimers.advanceBy(5 * min);
    await mgr.setWorkSignal({ signal: 'activeTurns', action: 'increment', id: 'turn-B', reason: 'turn B' });
    expect(mgr.status().work.capExpiresAt).toBe(t0 + 10 * min);

    // Advance to t = 10m -> Turn A is capped, Turn B remains uncapped & keeps the SAME live OS inhibitor (no drop/respawn gap!)
    // work.capExpiresAt MUST be t0 + 15m (Turn B start 5m + 10m cap), NOT t0 + 10m (workHeldSince t0 + 10m) or t0 + 20m!
    fakeTimers.advanceBy(5 * min);
    await mgr.flush();
    const midStatus = mgr.status();
    expect(midStatus.work.held).toBe(true);
    expect(midStatus.work.heldSince).toBe(t0);
    expect(fakeSeam.createdHandles.filter((h) => h.who === 'GoodVibes work').length).toBe(1);
    expect(midStatus.work.capExpiresAt).toBe(t0 + 15 * min);
    expect(midStatus.work.capExpiresAt).not.toBe(t0 + 20 * min);

    // Advance to t = 15m -> Turn B is capped too and inhibitor releases
    fakeTimers.advanceBy(5 * min);
    await mgr.flush();
    const endStatus = mgr.status();
    expect(endStatus.work.held).toBe(false);
    expect(endStatus.work.capExpiresAt).toBeNull();

    await mgr.dispose();
  });
});
